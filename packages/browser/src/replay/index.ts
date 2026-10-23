/*
 * Session replay for `@plovent/browser`: an extension that records a session
 * with rrweb when the project records, and sends it to Plovent's `/s/`.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/replay/session-recording.ts
 * (`SessionRecording`): it waits for remote config, loads the recorder only
 * when a session is to be recorded, and drives it.
 *
 * Changed for Plovent: an extension of `@plovent/browser`'s client rather
 * than part of posthog-js's instance; the recorder is a chunk of this package
 * loaded with a dynamic import, not a script from the asset host; remote
 * config is the client's own, read as it arrives each page, not persisted
 * with a time to live; and recording starts the moment consent allows it,
 * and stops, sending nothing more, the moment it is withdrawn, as the client
 * says (`onConsentChange`). Nothing is recorded while the client captures
 * cookieless, as posthog-js has no recorder in cookieless mode: what was
 * recorded under the visitor is discarded unsent when capture turns
 * cookieless, and the tab's held recording removed when they say no. Nothing here imports rrweb: a page pays for the
 * recorder only when it records, and for each of the recorder's optional
 * parts (console logs, network capture, JSON-LD, trigger groups) only when
 * its recording uses it (parts.ts): they load in parallel with the recorder,
 * before rrweb starts.
 */

import type { BrowserClient } from "../browser-client.ts";
import type {
	Client,
	Disposable,
	EventPropertyContext,
	Extension,
	ExtensionToken,
	RemoteConfigResult,
} from "../common/index.ts";
import type { DeepReadonly } from "../common/index.ts";
import {
	type Recorder,
	type RecorderModule,
	type RecordingOverrides,
	type ReplayConfig,
	resolveReplayConfig,
	type SessionRecordingStatus,
	type SessionReplayOptions,
} from "./config.ts";
import { type PartName, partsFor, RecorderParts, REQUIRED_PARTS } from "./parts.ts";
import {
	isReplayDebugEvent,
	PERSON_PROPERTIES_KEY,
	pendingBufferStorageKey,
	REPLAY_DEBUG_PROPERTIES_INTERVAL_MS,
	REQUIRED_REPLAY_PROPERTIES,
	registerForSession,
	SDK_DEBUG_RECORDING_SCRIPT_NOT_LOADED,
	sessionProperties,
} from "./session-props.ts";

export type {
	RecordingOverrides,
	SessionRecordingStatus,
	SessionReplayOptions,
	UrlPattern,
} from "./config.ts";

/** The replay extension's stable name. */
export const SessionReplay = "session-replay" as ExtensionToken<SessionReplayExtension>;

export interface SessionReplayExtension extends Extension {
	/** Whether this session is being recorded, and if not, why. */
	readonly status: SessionRecordingStatus;
	/** Whether rrweb is recording. */
	readonly started: boolean;
	/**
	 * Records again after `stopRecording()`, when the project records. With
	 * `{ sampling: true }`, this session is recorded whatever its sample; with
	 * `linked_flag`, `url_trigger` or `event_trigger`, whatever those say; and
	 * with `true`, whatever any of them says, as posthog-js's
	 * `startSessionRecording` takes them.
	 */
	startRecording(overrides?: RecordingOverrides | true): void;
	/** Stops recording, sending what it holds, until `startRecording()`. */
	stopRecording(): void;
	/** Adds a custom event to the recording, as rrweb's `addCustomEvent`; false when nothing is recording. */
	addCustomEvent(tag: string, payload: unknown): boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The recorder chunk, imported the first time a session is recorded. */
const importRecorder = (): Promise<RecorderModule> => import("./recorder.ts");

const everVisible = (): boolean => {
	try {
		const document = globalThis.document;
		if (!document?.visibilityState || document.visibilityState === "visible") {
			return true;
		}
		const entries = globalThis.performance?.getEntriesByType?.("visibility-state");
		return !entries?.length || entries.some((entry) => entry.name === "visible");
	} catch {
		return true;
	}
};

/**
 * Session replay: install it with `createPostHog({ extensions: [sessionReplay()] })`.
 * It records once remote config says the project records (`SESSION_RECORDING`
 * on the deployment), masking every input by default.
 */
export const sessionReplay = (options: SessionReplayOptions = {}): SessionReplayExtension =>
	new SessionReplayController(options);

class SessionReplayController implements SessionReplayExtension {
	readonly name = SessionReplay;

	private _client: Client | undefined;
	private _disposables: Disposable[] = [];
	private _config: ReplayConfig | false | undefined;
	private _recorder: Recorder | undefined;
	// the recorder's optional parts, loaded as recordings need them
	private readonly _parts: RecorderParts;
	private _loading: Promise<void> | undefined;
	private _loadFailed = false;
	private _stoppedByUser = false;
	// what startRecording overrode before the recorder could take it
	private _overrides: RecordingOverrides = {};
	private _disposed = false;
	// the debugging properties beyond the required ones wait this long between events
	private _debugPropertiesPausedUntil = 0;
	private _documentWasEverVisible = everVisible();

	constructor(private readonly _options: SessionReplayOptions) {
		this._parts = new RecorderParts(_options.loadParts);
	}

	get status(): SessionRecordingStatus {
		if (this._config === undefined) {
			return this._options.enabled === false ? "disabled" : "awaiting_config";
		}
		if (this._config === false || this._options.enabled === false || this._stoppedByUser) {
			return "disabled";
		}
		if (this._recorder?.isStarted) {
			return this._recorder.status;
		}
		return this._loading ? "lazy_loading" : "disabled";
	}

	get started(): boolean {
		return !!this._recorder?.isStarted;
	}

	setup(client: Client): void {
		this._client = client;
		const onVisibility = (): void => {
			if (globalThis.document?.visibilityState === "visible") {
				this._documentWasEverVisible = true;
			}
		};
		try {
			globalThis.document?.addEventListener("visibilitychange", onVisibility);
			this._disposables.push({
				dispose: () => globalThis.document?.removeEventListener("visibilitychange", onVisibility),
			});
		} catch {
			// Visibility history only decides whether a held recording ships on unload.
		}
		this._disposables.push(
			client.registerDynamicEventProperties((context) => this._eventProperties(client, context)),
		);
		this._trackPersonProperties(client as Partial<BrowserClient> & Client);
		// Events flow only while capture is allowed, so the first one after consent starts recording,
		// where the client cannot say when consent changes.
		this._disposables.push(client.onEvent(() => this._startIfEnabled()));
		if (client.onConsentChange) {
			this._disposables.push(
				client.onConsentChange(({ canCapture, cookieless, forget }) => {
					if (forget) {
						this._forgetHeldRecording(client);
					}
					if (cookieless) {
						// Recorded under the visitor, it must not go out as anyone else's: dropped unsent.
						this._recorder?.discard();
					} else if (canCapture) {
						this._startIfEnabled();
					} else {
						// nothing more is sent: a flush finds capture refused and clears what it holds
						this._recorder?.stop();
					}
				}),
			);
		}
		this._disposables.push(client.onRemoteConfig((result) => this._onRemoteConfig(result)));
	}

	dispose(): void {
		this._disposed = true;
		for (const disposable of this._disposables.splice(0)) {
			try {
				disposable.dispose();
			} catch {
				// Cleanup is best effort.
			}
		}
		try {
			this._recorder?.stop();
		} catch (error) {
			this._client?.logger.error("could not stop the recorder", error);
		}
	}

	startRecording(overrides?: RecordingOverrides | true): void {
		this._stoppedByUser = false;
		const all = overrides === true;
		const asked: RecordingOverrides = {
			sampling: all || !!(overrides as RecordingOverrides | undefined)?.sampling,
			linked_flag: all || !!(overrides as RecordingOverrides | undefined)?.linked_flag,
			url_trigger: all || !!(overrides as RecordingOverrides | undefined)?.url_trigger,
			event_trigger: all || !!(overrides as RecordingOverrides | undefined)?.event_trigger,
		};
		const overriding = Object.entries(asked).filter(([, on]) => on);
		for (const [name] of overriding) {
			this._overrides[name as keyof RecordingOverrides] = true;
		}
		if (overriding.length > 0) {
			// the session can have rotated while nothing was recorded: overrides are the next one's
			this._client?.touchSession?.();
		}
		this._startIfEnabled();
		this._applyOverrides();
	}

	stopRecording(): void {
		this._stoppedByUser = true;
		this._recorder?.stop();
	}

	addCustomEvent(tag: string, payload: unknown): boolean {
		return this._recorder?.isStarted ? this._recorder.addCustomEvent(tag, payload) : false;
	}

	/** Removes the recording the tab held for its next page, which may no longer be kept. */
	private _forgetHeldRecording(client: Client): void {
		if (this._options.sessionStorage === false) {
			return;
		}
		try {
			(this._options.sessionStorage ?? globalThis.sessionStorage)?.removeItem(
				pendingBufferStorageKey(client.projectToken),
			);
		} catch {
			// What cannot be removed is refused by the next page: its session differs.
		}
	}

	private _onRemoteConfig(result: DeepReadonly<RemoteConfigResult>): void {
		const client = this._client;
		if (!client || this._disposed) {
			return;
		}
		// A failed fetch and a response without a sessionRecording key behave the same:
		// no fresh server config arrived, so what was known stands.
		if (!result.ok || !isRecord(result.config) || !("sessionRecording" in result.config)) {
			return;
		}
		const config = resolveReplayConfig(
			result.config.sessionRecording,
			this._options,
			client.logger,
			result.config.capturePerformance,
		);
		this._config = config;
		if (config === false) {
			this._recorder?.discard();
			return;
		}
		this._startIfEnabled();
	}

	private _startIfEnabled(): void {
		const client = this._client;
		const config = this._config;
		if (
			!client ||
			this._disposed ||
			!config ||
			this._options.enabled === false ||
			this._stoppedByUser ||
			this._recorder?.isStarted ||
			this._loadFailed ||
			!client.canCapture ||
			client.cookieless
		) {
			return;
		}
		// rrweb needs a DOM and the browser features it records with.
		if (
			typeof globalThis.document === "undefined" ||
			typeof globalThis.MutationObserver !== "function"
		) {
			return;
		}
		const parts = partsFor(config, this._options);
		if (this._recorder && this._parts.settled(parts)) {
			this._recorder.start(config);
			this._applyOverrides();
			return;
		}
		if (this._loading) {
			return;
		}
		const load = this._options.loadRecorder ?? importRecorder;
		this._loading = Promise.all([this._recorder ? undefined : load(), this._parts.load(parts)])
			.then(([module, failed]) => {
				if (this._disposed) {
					return;
				}
				this._partsFailed(client, failed);
				if (module) {
					this._recorder ??= module.createRecorder(
						client,
						this._options,
						this._documentWasEverVisible,
						this._parts,
					);
				}
			})
			.catch((error: unknown) => {
				// most often a content blocker or a failed chunk request
				this._loadFailed = true;
				registerForSession(client.kv, client.session.sessionId, {
					[SDK_DEBUG_RECORDING_SCRIPT_NOT_LOADED]: true,
				});
				client.logger.error("could not load the session recorder", error);
			})
			.finally(() => {
				this._loading = undefined;
				this._startIfEnabled();
			});
	}

	/**
	 * A part that did not load: left out of the recording, but for one that
	 * decides what is recorded (trigger groups), without which nothing is.
	 */
	private _partsFailed(client: Client, failed: readonly PartName[]): void {
		for (const name of failed) {
			if (REQUIRED_PARTS.has(name)) {
				throw new Error(`the recorder's ${name} part did not load`);
			}
			client.logger.warn(`the recorder's ${name} part did not load: recording without it`);
		}
	}

	/** What startRecording overrode, once a recorder is recording to take it. */
	private _applyOverrides(): void {
		const recorder = this._recorder;
		if (!recorder?.isStarted) {
			return;
		}
		const { sampling, linked_flag, url_trigger, event_trigger } = this._overrides;
		this._overrides = {};
		if (sampling) {
			recorder.overrideSampling();
		}
		if (linked_flag) {
			recorder.overrideLinkedFlag();
		}
		if (url_trigger) {
			recorder.overrideTrigger("url");
		}
		if (event_trigger) {
			recorder.overrideTrigger("event");
		}
	}

	/**
	 * What an event carries of the recording, as posthog-js gives it: its
	 * status and the session's properties on every event, and the rest of its
	 * debugging properties on the SDK's own events, at most every 30 seconds.
	 */
	private _eventProperties(client: Client, context: EventPropertyContext): Record<string, unknown> {
		const properties: Record<string, unknown> = {
			...sessionProperties(client.kv, context.sessionId),
			...this._recorder?.sdkDebugProperties,
			$recording_status: this.status,
		};
		const now = Date.now();
		const withDebug = isReplayDebugEvent(context.event) && now >= this._debugPropertiesPausedUntil;
		if (withDebug) {
			this._debugPropertiesPausedUntil = now + REPLAY_DEBUG_PROPERTIES_INTERVAL_MS;
		}
		for (const [key, value] of Object.entries(properties)) {
			const optional = key.startsWith("$sdk_debug_") && !REQUIRED_REPLAY_PROPERTIES.has(key);
			if (value === undefined || (optional && !withDebug)) {
				delete properties[key];
			}
		}
		return properties;
	}

	/**
	 * The person's properties, as the flags extension keeps them for flags, for
	 * a trigger group's person conditions: those the client started with, and
	 * what identifying sets since; a reset forgets them.
	 */
	private _trackPersonProperties(client: Partial<BrowserClient> & Client): void {
		const merge = (
			set?: Readonly<Record<string, unknown>>,
			setOnce?: Readonly<Record<string, unknown>>,
		) => {
			const kept = client.kv.get<Record<string, unknown>>(PERSON_PROPERTIES_KEY) ?? {};
			const once: Record<string, unknown> = {};
			for (const [key, value] of Object.entries(setOnce ?? {})) {
				if (!(key in kept)) {
					once[key] = value;
				}
			}
			client.kv.set(PERSON_PROPERTIES_KEY, { ...kept, ...once, ...set });
		};
		try {
			if (Object.keys(client.initialPersonProperties).length > 0) {
				merge(client.initialPersonProperties as Record<string, unknown>);
			}
			if (client.onIdentify) {
				this._disposables.push(
					client.onIdentify(({ set, setOnce }) => {
						if (set || setOnce) {
							merge(set as Record<string, unknown>, setOnce as Record<string, unknown>);
						}
					}),
				);
			}
			if (client.onReset) {
				this._disposables.push(client.onReset(() => client.kv.remove(PERSON_PROPERTIES_KEY)));
			}
		} catch (error) {
			client.logger.warn("could not keep the person's properties for recording triggers", error);
		}
	}
}
