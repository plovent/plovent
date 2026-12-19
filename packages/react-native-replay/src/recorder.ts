/*
 * Session replay on a device: this package's native module takes masked
 * screenshots of the app, as PostHog's mobile SDKs take them, and this
 * decides when, and sends them to `/s/` as those SDKs send theirs:
 * `$snapshot` events with `$snapshot_source` "mobile" and the session's id
 * as their window's. `@plovent/react-native` loads it where the app has this
 * package (index.ts), as an extension of its client, and it finds the module
 * on Expo's global (`globalThis.expo.modules.PloventReplay`). An app without
 * the package carries none of it, its JavaScript included.
 *
 * What is recorded is decided as `@plovent/browser`'s replay decides it,
 * from its own modules, ported from posthog-js (MIT, (c) PostHog Inc.):
 * remote config's `sessionRecording` (resolveReplayConfig), and its sample
 * rate, linked flag, event triggers, URL triggers and blocklist, matched
 * against the screen's name, and minimum duration (V1RecordingStrategy), or
 * version 2's trigger groups, each with its own (V2TriggerGroupStrategy).
 * Sending is its `SnapshotSender`, retries and quota pauses included.
 *
 * Differences from posthog-react-native with its replay plugin, which
 * records through posthog-ios and posthog-android:
 * - Nothing is recorded until the person may be remembered: a launch
 *   counted before their yes (`consent`'s "launch" mode) records nothing,
 *   and a no stops it and drops what it held, unsent.
 * - A screen name counts for URL triggers and the blocklist, where
 *   posthog-ios matches no URL triggers.
 * - A trigger group's condition on a property of the app or device
 *   (`$os_name`, `$app_version` and the rest) that a screen's match, or an
 *   event without it, can't answer is answered by the app's own, as the
 *   browser's are by the page's; posthog-react-native matches a screen
 *   against the group's conditions with no event properties, so such a
 *   condition never holds there. Its person conditions read the person's
 *   properties as flags evaluate with them, the app's included, as there.
 */

import {
	type Client,
	type DeepReadonly,
	type Disposable,
	decodeSamplingDecision,
	EVENT_TRIGGER_ACTIVATED_SESSION,
	EventTriggerMatching,
	type Extension,
	type ExtensionToken,
	encodeSamplingDecision,
	type FeatureFlags,
	type FlagVariants,
	LinkedFlagMatching,
	PERSON_PROPERTIES_KEY,
	type RecordingStrategy,
	type RemoteConfigResult,
	type ReplayConfig,
	registerForSession,
	resolveReplayConfig,
	SAMPLE_RATE_KEY,
	SAMPLED_KEY,
	SESSION_RECORDING_START_REASON,
	type SessionRecordingStatus,
	SnapshotSender,
	type StartReason,
	sessionProperties,
	type TriggerHost,
	type TriggerType,
	trackPersonProperties,
	URL_TRIGGER_ACTIVATED_SESSION,
	URLTriggerMatching,
	V1RecordingStrategy,
	V2TriggerGroupStrategy,
} from "./core.ts";

/** The native module's protocol this client speaks: a module that says another is left alone. */
export const REPLAY_PROTOCOL = 1;

/** What the native module takes when it starts, as posthog-react-native's replay plugin takes it. */
export interface NativeReplayOptions {
	maskAllTextInputs: boolean;
	maskAllImages: boolean;
	maskAllSandboxedViews: boolean;
	captureTouches: boolean;
	throttleDelayMs: number;
	screenshotScale?: number;
	debug: boolean;
}

/** `@plovent/react-native-replay`'s module, as Expo gives it to JavaScript. */
export interface ReplayModuleLike {
	readonly protocol?: unknown;
	start(options: NativeReplayOptions): void;
	stop(): void;
	/** The next frame opens a session: its meta record first. */
	newSession(): void;
	setScreenName(name: string | null): void;
	addListener(
		event: "onRecords",
		listener: (payload: { records?: unknown }) => void,
	): { remove(): void };
}

/** The replay module on Expo's global, where the app has one this client can drive. */
export function findReplayModule(scope: unknown): ReplayModuleLike | undefined {
	try {
		const module = (scope as { expo?: { modules?: Record<string, unknown> } } | undefined)?.expo
			?.modules?.PloventReplay as Partial<ReplayModuleLike> | undefined;
		if (
			module?.protocol !== REPLAY_PROTOCOL ||
			typeof module.start !== "function" ||
			typeof module.stop !== "function" ||
			typeof module.newSession !== "function" ||
			typeof module.setScreenName !== "function" ||
			typeof module.addListener !== "function"
		) {
			return undefined;
		}
		return module as ReplayModuleLike;
	} catch {
		return undefined;
	}
}

/** Session replay's options; each as posthog-react-native's replay plugin has it by default. */
export interface PloventReplayOptions {
	/** Text fields, and React Native's text, masked: on unless false. */
	maskAllTextInputs?: boolean;
	/** Images masked, but for symbols and the app's own assets: on unless false. */
	maskAllImages?: boolean;
	/** Views drawn by another process, such as the system's pickers: masked unless false. */
	maskAllSandboxedViews?: boolean;
	/** Where the person touches the screen: recorded unless false. */
	captureTouches?: boolean;
	/** The least time between screenshots: 1000 milliseconds unless set. */
	throttleDelayMs?: number;
	/** Screenshots at this share of the screen's pixels, 0.1 to 1; one pixel a point unless set. */
	screenshotScale?: number;
}

/** posthog-ios's records, as `$snapshot_data` carries them. */
interface MobileRecord {
	readonly type: number;
	readonly timestamp: number;
	readonly data?: unknown;
}

const META = 4;
const TOUCH = 3;

/** A `$snapshot` event's worth at most, as posthog-js sends one. */
export const MAX_BATCH_BYTES = 1024 * 1024 * 0.9;
/** How long records wait to go out with those that follow. */
export const FLUSH_DELAY_MS = 2000;
/** What waits for a trigger: the last minute's frames, as posthog-js keeps a minute while triggers pend. */
export const PENDING_WINDOW_MS = 60_000;
/** What may be held for a minimum duration or a trigger before the oldest frames go. */
export const HELD_BYTES_CAP = 8 * 1024 * 1024;
/** Touches keep the session alive at most this often. */
const TOUCH_INTERVAL_MS = 1000;

const FEATURE_FLAGS = "featureFlags" as ExtensionToken<FeatureFlags>;

/**
 * What `@plovent/react-native` names every event with of the app and device
 * (its app.ts), which a trigger group's condition may ask of a screen.
 */
const APP_PROPERTIES = [
	"$app_build",
	"$app_name",
	"$app_namespace",
	"$app_version",
	"$device_manufacturer",
	"$device_name",
	"$device_type",
	"$is_emulator",
	"$locale",
	"$os_name",
	"$os_version",
	"$screen_height",
	"$screen_width",
	"$timezone",
] as const;

/** Of those, what it gives its flags as the person's (its client.ts, as posthog-react-native). */
const FLAG_APP_PROPERTIES = [
	"$app_version",
	"$app_build",
	"$app_namespace",
	"$os_name",
	"$os_version",
	"$device_type",
] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isMobileRecord = (value: unknown): value is MobileRecord =>
	isRecord(value) && typeof value.type === "number" && typeof value.timestamp === "number";

interface Buffer {
	sessionId: string;
	distinctId: string;
	data: MobileRecord[];
	sizes: number[];
	size: number;
}

/** What the recorder asks of the client beyond the core's. */
export interface DeviceReplayGates {
	/** Whether the person may be remembered: consent's "full" mode. */
	remembers(): boolean;
	/** The screen the app last named. */
	screenName(): string | undefined;
	debug: boolean;
}

export class DeviceReplay implements Extension {
	readonly name = "device-replay";

	private _client: Client | undefined;
	private _sender: SnapshotSender | undefined;
	private _config: ReplayConfig | false | undefined;
	private _strategyConfig: ReplayConfig | undefined;
	private _strategy: RecordingStrategy | undefined;
	private _host: TriggerHost | undefined;
	private _url: URLTriggerMatching | undefined;
	private _event: EventTriggerMatching | undefined;
	private _linkedFlag: LinkedFlagMatching | undefined;
	private _eventHook: Disposable | undefined;
	private _sessionId = "";
	private _sessionStart = 0;
	private _running = false;
	private _awaitingMeta = false;
	private _stoppedByApp = false;
	private _disposed = false;
	/** What the app named its last event with, of its own (APP_PROPERTIES). */
	private _appProperties: Record<string, unknown> = {};
	private _lastTouch = 0;
	private _flushTimer: ReturnType<typeof setTimeout> | undefined;
	private _buffer: Buffer | undefined;
	private readonly _disposables: Disposable[] = [];

	constructor(
		private readonly _native: ReplayModuleLike,
		private readonly _options: PloventReplayOptions,
		private readonly _gates: DeviceReplayGates,
	) {}

	/** Whether this session is being recorded, and if not, why, as posthog-js says. */
	get status(): SessionRecordingStatus {
		if (this._config === undefined) return "awaiting_config";
		if (this._config === false || this._stoppedByApp || !this._strategy) return "disabled";
		return this._strategy.getStatus({
			sessionId: this._sessionId,
			isSampled: decodeSamplingDecision(this._client?.kv.get(SAMPLED_KEY), this._sessionId),
			rrwebError: false,
			urlTriggerMatching: this._url as URLTriggerMatching,
			eventTriggerMatching: this._event as EventTriggerMatching,
			linkedFlagMatching: this._linkedFlag as LinkedFlagMatching,
		});
	}

	/** Whether the native module is taking screenshots. */
	get started(): boolean {
		return this._running;
	}

	setup(client: Client): void {
		this._client = client;
		this._sender = new SnapshotSender(client, () => (this._config ? this._config.endpoint : "/s/"));
		const host: TriggerHost = {
			get: (key) => client.kv.get(key),
			set: (values) => client.kv.set(values),
			remove: (keys) => client.kv.remove(keys),
			registerForSession: (properties) =>
				registerForSession(client.kv, this._sessionId, properties),
			currentUrl: () => this._gates.screenName(),
			onFeatureFlags: (callback) => this._onFeatureFlags(callback),
			personProperties: () => this._personProperties(client),
			logger: client.logger,
		};
		this._host = host;
		this._url = new URLTriggerMatching(host);
		this._event = new EventTriggerMatching(host);
		this._linkedFlag = new LinkedFlagMatching(host);

		const subscription = this._native.addListener("onRecords", (payload) =>
			this._onRecords(payload?.records),
		);
		this._disposables.push({ dispose: () => subscription.remove() });
		this._disposables.push(client.onRemoteConfig((result) => this._onRemoteConfig(result)));
		this._disposables.push(...trackPersonProperties(client));
		// An event can start a session, or follow consent the client did not announce.
		this._disposables.push(
			client.onEvent((event) => {
				this._rememberAppProperties(event.properties);
				this.refresh();
			}),
		);
		if (client.onConsentChange) {
			this._disposables.push(client.onConsentChange(() => this.refresh()));
		}
		this._disposables.push(
			client.registerDynamicEventProperties((context) => ({
				...sessionProperties(client.kv, context.sessionId),
				$recording_status: this.status,
			})),
		);
	}

	dispose(): void {
		this._disposed = true;
		this._stopNative();
		this._flush();
		this._eventHook?.dispose();
		this._strategy?.stop();
		for (const disposable of this._disposables.splice(0)) {
			try {
				disposable.dispose();
			} catch {
				// Cleanup is best effort.
			}
		}
		this._sender?.dispose();
	}

	/**
	 * Records again after `stop()`, when the project records; with `true`,
	 * this session whatever its sample, linked flag and triggers say, as
	 * posthog-js's `startSessionRecording(true)`.
	 */
	start(override = false): void {
		this._stoppedByApp = false;
		this.refresh();
		if (!override || !this._strategy || !this._client) return;
		this._client.kv.set({
			[SAMPLED_KEY]: encodeSamplingDecision(this._sessionId, true),
			[SAMPLE_RATE_KEY]: null,
		});
		if (this._linkedFlag) this._linkedFlag.linkedFlagSeen = true;
		this._activateTrigger("url");
		this._activateTrigger("event");
		this._reportStarted("sampling_overridden");
		this.refresh();
	}

	/** Stops recording, sending what it holds, until `start()`. */
	stop(): void {
		this._stoppedByApp = true;
		this._stopNative();
		this._flush();
	}

	/** The screen the app named: the meta record's `href`, and what URL triggers match. */
	setScreen(name: string | undefined): void {
		if (this._running) {
			try {
				this._native.setScreenName(name ?? null);
			} catch (error) {
				this._client?.logger.warn("could not name the screen for the recording", error);
			}
		}
		this._checkUrlTriggers();
	}

	/** Sends what is held now, as the app goes to the background. */
	flush(): void {
		this._flush();
	}

	/** Starts or stops the native module as what decides recording now says. */
	refresh(): void {
		const client = this._client;
		const config = this._config;
		if (!client || this._disposed) return;
		if (!this._gates.remembers() || !client.canCapture || client.cookieless) {
			// Recorded under a person who may not be remembered, or no longer: nothing more goes.
			this._stopNative();
			this._buffer = undefined;
			this._clearFlushTimer();
			return;
		}
		if (!config || this._stoppedByApp) {
			this._stopNative();
			return;
		}
		const session = this._currentSession(client);
		if (
			!this._strategy ||
			this._strategyConfig !== config ||
			session.sessionId !== this._sessionId
		) {
			this._beginSession(client, config, session);
		}
		const status = this.status;
		if (status === "disabled") {
			this._stopNative();
			this._buffer = undefined;
			return;
		}
		this._startNative();
	}

	private _onRemoteConfig(result: DeepReadonly<RemoteConfigResult>): void {
		const client = this._client;
		if (!client || this._disposed) return;
		// A failed fetch, or an answer without the key, leaves what was known.
		if (!result.ok || !isRecord(result.config) || !("sessionRecording" in result.config)) return;
		const config = resolveReplayConfig(result.config.sessionRecording, {}, client.logger);
		this._config = config;
		if (config === false) {
			this._stopNative();
			this._buffer = undefined;
			return;
		}
		this.refresh();
	}

	private _currentSession(client: Client): { sessionId: string; sessionStartTimestamp: number } {
		const session = client.session;
		if (session.sessionId || !client.touchSession) return session;
		return client.touchSession(Date.now());
	}

	private _beginSession(
		client: Client,
		config: ReplayConfig,
		session: { sessionId: string; sessionStartTimestamp: number },
	): void {
		const rotated = this._strategy !== undefined && session.sessionId !== this._sessionId;
		if (rotated) {
			// What the last session held goes out as that session's.
			this._flush();
			this._buffer = undefined;
		}
		const first = this._strategy === undefined;
		this._sessionId = session.sessionId;
		this._sessionStart = session.sessionStartTimestamp;
		this._strategyConfig = config;
		this._strategy?.stop();
		this._eventHook?.dispose();
		const activated = () => {
			this._flush();
			this.refresh();
		};
		const strategy: RecordingStrategy =
			config.version === 2 && config.triggerGroups.length > 0
				? new V2TriggerGroupStrategy(
						this._host as TriggerHost,
						this._url as URLTriggerMatching,
						(reason, payload) => this._reportStarted(reason, payload),
						// A phone's recording has no custom records: the decision goes to the debug log.
						(tag, payload) => client.logger.info(`recording: ${tag}`, payload),
						activated,
						() => this._ownProperties(client),
					)
				: new V1RecordingStrategy(
						this._host as TriggerHost,
						this._url as URLTriggerMatching,
						this._event as EventTriggerMatching,
						this._linkedFlag as LinkedFlagMatching,
						(reason, payload) => this._reportStarted(reason, payload),
						activated,
						() => this._strategyConfig,
						() => this._variantKeys(),
					);
		this._strategy = strategy;
		strategy.onRemoteConfig(config);
		this._eventHook = strategy.setupEventTriggerListeners(
			client.onEvent,
			this._sessionId,
			(type, detail) => this._activateTrigger(type, detail),
		);
		strategy.makeSamplingDecisions(this._sessionId);
		this._checkUrlTriggers();
		if (rotated && this._running) {
			this._native.newSession();
			this._awaitingMeta = true;
			this._reportStarted("session_id_changed");
		} else if (first && this.status === "active") {
			this._reportStarted("recording_initialized");
		}
	}

	private _startNative(): void {
		if (this._running) return;
		const options = this._options;
		try {
			// Each start opens with a meta record and a whole frame.
			this._native.newSession();
			this._native.start({
				maskAllTextInputs: options.maskAllTextInputs !== false,
				maskAllImages: options.maskAllImages !== false,
				maskAllSandboxedViews: options.maskAllSandboxedViews !== false,
				captureTouches: options.captureTouches !== false,
				throttleDelayMs: options.throttleDelayMs ?? 1000,
				...(options.screenshotScale === undefined
					? {}
					: { screenshotScale: options.screenshotScale }),
				debug: this._gates.debug,
			});
			this._native.setScreenName(this._gates.screenName() ?? null);
			this._running = true;
			this._awaitingMeta = true;
		} catch (error) {
			this._client?.logger.error("could not start recording", error);
		}
	}

	private _stopNative(): void {
		if (!this._running) return;
		this._running = false;
		try {
			this._native.stop();
		} catch (error) {
			this._client?.logger.warn("could not stop recording", error);
		}
	}

	private _onRecords(records: unknown): void {
		const client = this._client;
		if (!client || !this._running || !Array.isArray(records)) return;
		for (const record of records) {
			if (!isMobileRecord(record)) continue;
			if (record.type === TOUCH) this._touch(client, record.timestamp);
		}
		// A touch after the session went idle starts the next one, which these records open.
		if (client.session.sessionId !== this._sessionId) {
			this.refresh();
			if (!this._running) return;
		}
		const status = this.status;
		if (status === "disabled" || status === "paused") return;
		for (const record of records) {
			if (!isMobileRecord(record)) continue;
			if (this._awaitingMeta) {
				if (record.type !== META) continue;
				this._awaitingMeta = false;
			}
			this._append(client, record);
		}
		if (status === "buffering") {
			this._trim(PENDING_WINDOW_MS);
			return;
		}
		if (this._isBelowMinimumDuration()) {
			this._trim(Number.POSITIVE_INFINITY);
			return;
		}
		if ((this._buffer?.size ?? 0) >= MAX_BATCH_BYTES) this._flush();
		else this._scheduleFlush();
	}

	private _touch(client: Client, timestamp: number): void {
		if (!client.touchSession || timestamp - this._lastTouch < TOUCH_INTERVAL_MS) return;
		this._lastTouch = timestamp;
		client.touchSession(timestamp);
	}

	private _append(client: Client, record: MobileRecord): void {
		let size: number;
		try {
			size = JSON.stringify(record).length;
		} catch {
			return;
		}
		const buffer = (this._buffer ??= {
			sessionId: this._sessionId,
			distinctId: client.distinctId,
			data: [],
			sizes: [],
			size: 0,
		});
		buffer.data.push(record);
		buffer.sizes.push(size);
		buffer.size += size;
	}

	/**
	 * Drops the oldest frames: those older than `windowMs` before the newest,
	 * and more while the buffer is past its cap. Each frame is whole, so what
	 * is left plays from its first, with the last meta record before it kept.
	 */
	private _trim(windowMs: number): void {
		const buffer = this._buffer;
		if (!buffer || buffer.data.length === 0) return;
		const newest = buffer.data[buffer.data.length - 1]?.timestamp ?? 0;
		let cut = 0;
		let size = buffer.size;
		let meta: number | undefined;
		while (cut < buffer.data.length - 1) {
			const record = buffer.data[cut] as MobileRecord;
			const tooOld = newest - record.timestamp > windowMs;
			if (!tooOld && size <= HELD_BYTES_CAP) break;
			if (record.type === META) meta = cut;
			size -= buffer.sizes[cut] ?? 0;
			cut++;
		}
		if (cut === 0) return;
		const keptMeta = meta !== undefined && buffer.data[cut]?.type !== META ? meta : undefined;
		const data = buffer.data.slice(cut);
		const sizes = buffer.sizes.slice(cut);
		if (keptMeta !== undefined) {
			data.unshift(buffer.data[keptMeta] as MobileRecord);
			sizes.unshift(buffer.sizes[keptMeta] ?? 0);
		}
		buffer.data = data;
		buffer.sizes = sizes;
		buffer.size = sizes.reduce((sum, value) => sum + value, 0);
	}

	private _isBelowMinimumDuration(): boolean {
		const minimum = this._strategy?.getMinimumDuration(this._sessionId);
		if (typeof minimum !== "number") return false;
		const newest = this._buffer?.data[this._buffer.data.length - 1]?.timestamp;
		if (typeof newest !== "number") return false;
		const duration = newest - this._sessionStart;
		return duration >= 0 && duration < minimum;
	}

	private _scheduleFlush(): void {
		if (this._flushTimer !== undefined) return;
		this._flushTimer = setTimeout(() => {
			this._flushTimer = undefined;
			this._flush();
		}, FLUSH_DELAY_MS);
	}

	private _clearFlushTimer(): void {
		if (this._flushTimer === undefined) return;
		clearTimeout(this._flushTimer);
		this._flushTimer = undefined;
	}

	private _flush(): void {
		this._clearFlushTimer();
		const client = this._client;
		const buffer = this._buffer;
		if (!client || !buffer || buffer.data.length === 0) return;
		if (!this._gates.remembers() || !client.canCapture || client.cookieless) {
			this._buffer = undefined;
			return;
		}
		this._strategy?.ensureSamplingDecision(this._sessionId);
		const status = this.status;
		if (status !== "active" && status !== "sampled") return;
		if (this._isBelowMinimumDuration()) return;
		this._buffer = undefined;
		const variants = this._variantKeys();
		let data: MobileRecord[] = [];
		let size = 0;
		const send = () => {
			if (data.length === 0) return;
			this._sender?.send({
				sessionId: buffer.sessionId,
				windowId: buffer.sessionId,
				distinctId: buffer.distinctId,
				data,
				size,
				properties: {
					$snapshot_source: "mobile",
					...(variants && Object.keys(variants).length > 0 ? { $feature_variants: variants } : {}),
				},
			});
			data = [];
			size = 0;
		};
		buffer.data.forEach((record, at) => {
			const bytes = buffer.sizes[at] ?? 0;
			if (data.length > 0 && size + bytes > MAX_BATCH_BYTES) send();
			data.push(record);
			size += bytes;
		});
		send();
	}

	private _checkUrlTriggers(): void {
		const strategy = this._strategy;
		const url = this._url;
		if (!strategy || !url) return;
		strategy.checkUrlTriggers(
			this._sessionId,
			() => {
				url.urlBlocked = true;
				this._buffer = undefined;
			},
			() => {
				url.urlBlocked = false;
				if (this._running) {
					this._native.newSession();
					this._awaitingMeta = true;
				}
			},
			(type, detail) => this._activateTrigger(type, detail),
		);
	}

	private _activateTrigger(type: TriggerType, detail?: string): void {
		const client = this._client;
		const strategy = this._strategy;
		if (!client || !strategy?.hasPendingTriggers(this._sessionId)) return;
		client.kv.set(
			type === "url" ? URL_TRIGGER_ACTIVATED_SESSION : EVENT_TRIGGER_ACTIVATED_SESSION,
			this._sessionId,
		);
		strategy.updateActiveTriggers(this._sessionId);
		this._reportStarted(`${type}_trigger_matched`, {
			[type === "url" ? "matchedUrl" : "matchedEvent"]: detail,
		});
		this._flush();
		this.refresh();
	}

	private _reportStarted(reason: StartReason, payload?: Record<string, unknown>): void {
		const client = this._client;
		if (!client) return;
		registerForSession(client.kv, this._sessionId, { [SESSION_RECORDING_START_REASON]: reason });
		client.logger.info(`recording: ${reason.replace(/_/gu, " ")}`, payload);
	}

	private _rememberAppProperties(properties: DeepReadonly<Record<string, unknown>>): void {
		const kept: Record<string, unknown> = {};
		for (const key of APP_PROPERTIES) {
			const value = properties[key];
			if (value !== undefined && value !== null) kept[key] = value;
		}
		if (Object.keys(kept).length > 0) this._appProperties = kept;
	}

	/**
	 * What the app names its events with of its own: from its last event, and
	 * before one, what the client gave its flags at launch.
	 */
	private _ownProperties(client: Client): Record<string, unknown> {
		return {
			...(client.initialPersonProperties as Record<string, unknown>),
			...this._appProperties,
		};
	}

	/**
	 * The person's properties as flags evaluate with them: the app's that
	 * `@plovent/react-native` gives its flags, under what the app set.
	 */
	private _personProperties(client: Client): Record<string, unknown> {
		const own = this._ownProperties(client);
		const app: Record<string, unknown> = {};
		for (const key of FLAG_APP_PROPERTIES) {
			if (own[key] !== undefined) app[key] = own[key];
		}
		return { ...app, ...client.kv.get<Record<string, unknown>>(PERSON_PROPERTIES_KEY) };
	}

	private _onFeatureFlags(callback: (variants: FlagVariants) => void): () => void {
		const flags = this._client?.getExtension(FEATURE_FLAGS);
		if (!flags) return () => {};
		const subscription = flags.onFeatureFlags((results) => {
			const variants: FlagVariants = {};
			for (const result of results) variants[result.key] = result.variant ?? result.enabled;
			callback(variants);
		});
		return () => subscription.dispose();
	}

	private _variantKeys(): Record<string, string> | undefined {
		const flags = this._client?.getExtension(FEATURE_FLAGS);
		if (!flags) return undefined;
		const keys: Record<string, string> = {};
		try {
			for (const result of flags.getAllFeatureFlags()) {
				if (result.variantKey && result.reason?.code !== "preview") {
					keys[result.key] = result.variantKey;
				}
			}
		} catch {
			return undefined;
		}
		return keys;
	}
}
