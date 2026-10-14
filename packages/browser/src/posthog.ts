/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/posthog.ts.
 *
 * Changed for plovent:
 * - `apiHost` is required; there is no default host. Without one, or with one
 *   that is not an http(s) URL, the client says so on the console and sends
 *   nothing.
 * - The library is `plovent-browser`.
 * - Property producers are told which event they are building (its name,
 *   uuid, timestamp and session), so that a producer can add what only some
 *   events carry — a `$pageview`'s title, say. The session is settled before
 *   they run, so they see the one the event will carry.
 * - posthog-js's `person_profiles`, as `personProfiles`, `identified_only` by
 *   default: an anonymous visitor's events say `$process_person_profile:
 *   false` until they are identified or join a group. An event may say
 *   otherwise for itself.
 * - Remote configuration is loaded from `/array/<project token>/config` unless
 *   the integrator supplies it or a loader, or passes `remoteConfigLoader: false`.
 * - A server that rendered the page can hand over the visitor it chose
 *   (`bootstrap`), which a first visit starts as.
 *
 * Extensions hear identify, group and reset (`onIdentify`, `onGroup`,
 * `onReset`), as posthog-js browser-next has them from commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a.
 */

import { createAnalyticsExtension } from "./analytics-buffer.ts";
import type { BrowserClient, GroupInfo, IdentifyInfo } from "./browser-client.ts";
import {
	type AnalyticsMessage,
	type CaptureSink,
	isAnalyticsExtension,
	MAX_ANALYTICS_BYTES,
} from "./analytics-internal.ts";
import { isLikelyBot } from "./bot-filter.ts";
import { captureFailure, EMPTY_CAPTURE_SUMMARY } from "./capture-summary.ts";
import type {
	ApiResponse,
	CapturedEventInfo,
	CaptureOptions,
	Client,
	Disposable,
	EventPropertyContext,
	Extension,
	ExtensionToken,
	RemoteConfig,
	RemoteConfigResult,
	SendRequestInit,
	SessionContext,
} from "./common/index.ts";
import { Publisher } from "./common/pubsub.ts";
import { ExtensionRegistry } from "./extensions/registry.ts";
import { createId } from "./id.ts";
import { createLogger } from "./logger.ts";
import { ClientRateLimiter } from "./rate-limiter.ts";
import { type RequestRuntime, sendRequest } from "./request.ts";
import {
	type BootstrapIdentity,
	BrowserState,
	getDefaultSessionStorage,
	getDefaultStorage,
} from "./state.ts";
import type {
	BrowserFetch,
	BrowserNavigator,
	CaptureSummary,
	CorePostHogOptions,
	NewSessionInfo,
	NewSessionReason,
	PersonProfiles,
	PostHog,
	StorageLike,
} from "./types.ts";
import { LIBRARY_NAME, version } from "./version.ts";

const CONSENT_CHANGE_EVENT = "__posthog_browser_consent_change__";
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
const CLIENT_RATE_LIMIT_WARNING = "$$client_ingestion_warning";

const isNonEmptyString = (value: unknown): value is string =>
	typeof value === "string" && value.trim().length > 0;
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const normalizeHost = (host: string): string => {
	let end = host.length;
	while (end > 0 && host.charCodeAt(end - 1) === 47) {
		end--;
	}
	return end === host.length ? host : host.slice(0, end);
};
/**
 * The configured API origin, or '' when there is none or it is not an http(s)
 * URL. There is deliberately no default: this client never sends to a host it
 * was not given.
 */
const resolveApiHost = (read: () => unknown): string => {
	try {
		const value = read();
		if (typeof value !== "string" || !value.trim()) {
			return "";
		}
		const host = normalizeHost(value.trim());
		const protocol = new URL(host).protocol;
		return protocol === "https:" || protocol === "http:" ? host : "";
	} catch {
		return "";
	}
};
const reportMissingApiHost = (): void => {
	try {
		globalThis.console?.error?.(
			"[plovent] apiHost is required: the URL of your plovent deployment, such as https://ingest.example.com. Nothing will be captured or sent.",
		);
	} catch {
		// Logging must not affect the host application.
	}
};
const PERSON_PROFILES = ["identified_only", "always", "never"] as const;
const readPersonProfiles = (read: () => unknown): PersonProfiles => {
	try {
		const value = read();
		return PERSON_PROFILES.includes(value as PersonProfiles)
			? (value as PersonProfiles)
			: "identified_only";
	} catch {
		return "identified_only";
	}
};
const eventDate = (timestamp: Date | undefined): Date => {
	try {
		if (timestamp instanceof Date && Number.isFinite(timestamp.getTime())) {
			return timestamp;
		}
	} catch {
		// A hostile timestamp falls back to now, as eventTimestamp does.
	}
	return new Date();
};

const isValidDistinctId = (value: unknown): value is string =>
	isNonEmptyString(value) &&
	!["$posthog_cookieless", "distinct_id", "distinctid", "undefined", "null"].includes(
		value.toLowerCase(),
	);

/**
 * The visitor a server chose for this page (`bootstrap`): a valid distinct id,
 * and whether it is an identified one. Anything else is no bootstrap.
 */
const readBootstrap = (read: () => unknown): BootstrapIdentity | undefined => {
	try {
		const value = read();
		if (!isRecord(value) || !isValidDistinctId(value.distinctId)) {
			return undefined;
		}
		return { distinctId: value.distinctId, isIdentified: value.isIdentified === true };
	} catch {
		return undefined;
	}
};

const deepFreeze = <T>(value: T): T => {
	if (value && typeof value === "object") {
		Object.values(value as Record<string, unknown>).forEach(deepFreeze);
		Object.freeze(value);
	}
	return value;
};

const getDefaultFetch = (): BrowserFetch | undefined => {
	try {
		return globalThis.fetch?.bind(globalThis);
	} catch {
		return undefined;
	}
};

const getDefaultNavigator = (): BrowserNavigator | undefined => {
	try {
		return globalThis.navigator;
	} catch {
		return undefined;
	}
};

const eventTimestamp = (timestamp: Date | undefined): string => {
	try {
		return (timestamp ?? new Date()).toISOString();
	} catch {
		return new Date().toISOString();
	}
};

const utf8Bytes = (value: string): number => {
	let bytes = 0;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < 0x80) {
			bytes++;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff && value.charCodeAt(index + 1) >= 0xdc00) {
			bytes += 4;
			index++;
		} else {
			bytes += 3;
		}
	}
	return bytes;
};

/** Module-private client; the top-level factory owns its initialization. */
class PostHogBrowserClient implements PostHog {
	readonly logger: Client["logger"];
	readonly kv: Client["kv"];
	readonly library = Object.freeze({ name: LIBRARY_NAME, version });
	readonly initialPersonProperties: Readonly<Record<string, unknown>>;
	readonly onRemoteConfig: Client["onRemoteConfig"];
	readonly onEvent: Client["onEvent"];
	readonly onNewSession: PostHog["onNewSession"];
	readonly onIdentify: BrowserClient["onIdentify"];
	readonly onGroup: BrowserClient["onGroup"];
	readonly onReset: BrowserClient["onReset"];
	readonly projectToken: string;

	private readonly _remoteConfigPublisher: Publisher<RemoteConfigResult>;
	private readonly _eventPublisher: Publisher<CapturedEventInfo>;
	private readonly _newSessionPublisher: Publisher<NewSessionInfo>;
	private readonly _identifyPublisher: Publisher<IdentifyInfo>;
	private readonly _groupPublisher: Publisher<GroupInfo>;
	private readonly _resetPublisher: Publisher<void>;
	private readonly _consentPublisher: Publisher<{ readonly canCapture: boolean }>;
	// what consent last allowed, so that extensions hear of a change once
	private _consentAllowsCapture: boolean | undefined;
	// why a session that activity other than an event started is new, which its first event carries
	private _touchedSession:
		| { readonly sessionId: string; readonly reason: NewSessionReason }
		| undefined;
	readonly _registry: ExtensionRegistry;
	readonly _requestRuntime: RequestRuntime;
	_captureSink: CaptureSink | undefined;
	private readonly _dynamicEventProperties: Array<
		(context: EventPropertyContext) => Record<string, unknown>
	> = [];
	private readonly _rateLimiter = new ClientRateLimiter();
	private readonly _state: BrowserState;
	private readonly _consentObservation: Disposable;
	private readonly _blocked: boolean;
	private readonly _capturePageview: boolean;
	private readonly _personProfiles: PersonProfiles;
	private readonly _remoteConfigLoader: (() => Promise<RemoteConfig | undefined>) | undefined;
	private readonly _remoteConfigTimeoutMs: number;
	private _remoteConfig: RemoteConfig | undefined;
	private _latestRemoteConfigResult: RemoteConfigResult | undefined;
	private _remoteConfigPromise: Promise<RemoteConfig | undefined> | undefined;
	private _cancelRemoteConfigWait: (() => void) | undefined;
	private _immediateAuthority = {};
	private _closing = false;
	private _disposed = false;
	private _shutdownPromise: Promise<void> | undefined;
	private _initialPageviewPending = true;
	private _pageviewListener: [Document, EventListener] | undefined;

	static create(options: CorePostHogOptions, capture: CaptureSink): PostHogBrowserClient {
		return new PostHogBrowserClient(options, capture);
	}

	private constructor(options: CorePostHogOptions, capture: CaptureSink) {
		let projectToken = "";
		try {
			projectToken = options.projectToken ?? "";
		} catch {
			// An unavailable token disables capture and requests.
		}
		this.projectToken = projectToken;
		this._capturePageview = !!(options.capturePageview ?? true);
		this._personProfiles = readPersonProfiles(() => options.personProfiles);
		this.logger = createLogger("[plovent]", options.debug ?? false);
		if (!projectToken) {
			this.logger.error("A project token is required");
		}
		const apiHost = resolveApiHost(() => options.apiHost);
		if (!apiHost) {
			reportMissingApiHost();
		}
		const initialPersonProperties = options.initialPersonProperties;
		try {
			this.initialPersonProperties = initialPersonProperties
				? deepFreeze(JSON.parse(JSON.stringify(initialPersonProperties)) as Record<string, unknown>)
				: Object.freeze({});
		} catch {
			this.initialPersonProperties = Object.freeze({});
		}
		this._remoteConfigPublisher = new Publisher((error) =>
			this.logger.error("A remote configuration listener failed", error),
		);
		this._eventPublisher = new Publisher((error) =>
			this.logger.error("An event listener failed", error),
		);
		this._identifyPublisher = new Publisher((error) =>
			this.logger.error("An identify listener failed", error),
		);
		this._groupPublisher = new Publisher((error) =>
			this.logger.error("A group listener failed", error),
		);
		this._resetPublisher = new Publisher((error) =>
			this.logger.error("A reset listener failed", error),
		);
		this._newSessionPublisher = new Publisher((error) =>
			this.logger.error("A session listener failed", error),
		);
		this._consentPublisher = new Publisher((error) =>
			this.logger.error("A consent listener failed", error),
		);

		const browserNavigator: BrowserNavigator | undefined =
			options.navigator === false ? undefined : (options.navigator ?? getDefaultNavigator());
		const browserFetch: BrowserFetch | undefined =
			options.fetch === false ? undefined : (options.fetch ?? getDefaultFetch());
		this._blocked =
			!projectToken ||
			!apiHost ||
			(!(options.disableBotDetection ?? false) &&
				isLikelyBot(browserNavigator, options.blockedUserAgents ?? []));

		const requestedStorage: StorageLike | undefined =
			options.storage === false ? undefined : (options.storage ?? getDefaultStorage());
		const storage = this._blocked ? undefined : requestedStorage;
		this._state = new BrowserState(
			projectToken,
			storage,
			options.persistenceKey,
			options.consentPersistenceName,
			options.optOutByDefault ?? false,
			!this._blocked && options.storage === undefined && requestedStorage !== undefined
				? getDefaultSessionStorage
				: undefined,
			(consent) => {
				if (consent === "denied") {
					this._immediateAuthority = {};
					this._captureSink?.purge();
				}
				// From the decision itself: reading consent back here would read storage the
				// decision has not been written to yet. Once a change of whether capture is allowed.
				const canCapture =
					consent !== "denied" && !this._closing && !this._disposed && !this._blocked;
				if (canCapture !== this._consentAllowsCapture) {
					this._consentAllowsCapture = canCapture;
					// Remote config refused while capture was not allowed is asked for again now it is.
					if (canCapture && this._latestRemoteConfigResult?.ok === false) {
						this._remoteConfigPromise = undefined;
						void this.getRemoteConfig();
					}
					this._consentPublisher.publish({ canCapture });
				}
			},
			readBootstrap(() => options.bootstrap),
		);
		this._consentAllowsCapture = !this._blocked && this._state.consent !== "denied";
		this._consentObservation = this._observeConsent(
			storage,
			!this._blocked && options.storage === undefined && requestedStorage !== undefined,
		);
		this._requestRuntime = [
			{
				api: apiHost,
				flags: normalizeHost(options.flagsHost ?? apiHost),
				assets: normalizeHost(options.assetsHost ?? apiHost),
			},
			projectToken,
			browserFetch,
			browserNavigator,
		];
		this._remoteConfig = options.remoteConfig;
		const remoteConfigLoader = options.remoteConfigLoader;
		this._remoteConfigLoader =
			remoteConfigLoader === false
				? undefined
				: (remoteConfigLoader ??
					(this._remoteConfig === undefined ? () => this._loadRemoteConfig() : undefined));
		this._remoteConfigTimeoutMs =
			options.remoteConfigTimeoutMs === undefined || !Number.isFinite(options.remoteConfigTimeoutMs)
				? 10_000
				: Math.max(0, options.remoteConfigTimeoutMs);

		this.kv = this._state.keyValueStore(
			"core",
			() => !this._closing && !this._disposed && this._state.prepare(),
		);
		this._latestRemoteConfigResult = this._remoteConfig
			? { ok: true, config: this._remoteConfig }
			: undefined;
		this.onRemoteConfig = (handler) => {
			if (this._closing || this._disposed) {
				return { dispose() {} };
			}
			const subscription = this._remoteConfigPublisher.listener(handler);
			if (this._latestRemoteConfigResult) {
				try {
					handler(this._latestRemoteConfigResult);
				} catch (error) {
					this.logger.error("A remote configuration listener failed", error);
				}
			} else if (!this._closing && !this._disposed) {
				void this.getRemoteConfig();
			}
			return subscription;
		};
		this.onEvent = this._eventPublisher.listener;
		this.onIdentify = this._identifyPublisher.listener;
		this.onGroup = this._groupPublisher.listener;
		this.onReset = this._resetPublisher.listener;
		this.onNewSession = this._newSessionPublisher.listener;
		this._registry = new ExtensionRegistry(
			(extensionName) => this._createExtensionClient(extensionName),
			this.logger,
		);
		this._captureSink = capture;
	}

	get distinctId(): string {
		this._state.prepare();
		return this._state.distinctId;
	}

	get anonymousId(): string {
		this._state.prepare();
		return this._state.anonymousId;
	}

	get deviceId(): string | undefined {
		this._state.prepare();
		return this._state.deviceId;
	}

	get groups(): Record<string, string> {
		this._state.prepare();
		return this._state.groups;
	}

	get session(): SessionContext {
		this._state.prepare();
		return this._state.session;
	}

	/** Activity at `timestamp` that is not an event, counted towards the session as an event's is. */
	touchSession(timestamp: number = Date.now()): SessionContext {
		if (this._closing || this._disposed || !this._state.prepare()) {
			return this._state.session;
		}
		const prepared = this._state.prepareSessionForEvent(timestamp);
		if (!this._state.sessionAdmitted(prepared)) {
			return this._state.session;
		}
		if (prepared.reason) {
			this._touchedSession = { sessionId: prepared.context.sessionId, reason: prepared.reason };
			this._newSessionPublisher.publish({ ...prepared.context, reason: prepared.reason });
		}
		return prepared.context;
	}

	get canCapture(): boolean {
		return (
			!this._closing &&
			!this._disposed &&
			!this._blocked &&
			!this.hasOptedOut() &&
			this._state.prepare()
		);
	}

	capture(
		event: string,
		properties: Record<string, unknown> | null = null,
		options: CaptureOptions = {},
	): void {
		this._capture(event, properties, options);
	}

	async captureImmediate(
		event: string,
		properties: Record<string, unknown> | null = null,
		options: CaptureOptions = {},
	): Promise<CaptureSummary> {
		try {
			const authority = this._immediateAuthority;
			const message = this._admitCapture(event, properties, options, false, true);
			if (!message) {
				return EMPTY_CAPTURE_SUMMARY;
			}

			const capture = this._captureSink;
			if (!capture) {
				return captureFailure(new Error("Immediate analytics delivery is unavailable"));
			}
			return await capture.deliverImmediate(message, () => this._immediateAuthority === authority);
		} catch (error) {
			return captureFailure(error);
		}
	}

	private _capture(
		event: string,
		properties: Record<string, unknown> | null = null,
		options: CaptureOptions = {},
		skipRateLimit = false,
	): boolean {
		return this._admitCapture(event, properties, options, skipRateLimit, false) !== undefined;
	}

	private _admitCapture(
		event: string,
		properties: Record<string, unknown> | null,
		options: CaptureOptions,
		skipRateLimit: boolean,
		immediate: boolean,
	): AnalyticsMessage | undefined {
		if (
			!isNonEmptyString(event) ||
			this._closing ||
			this._disposed ||
			this._blocked ||
			this.hasOptedOut() ||
			!this._state.prepare()
		) {
			return undefined;
		}
		if (!skipRateLimit) {
			const rateLimit = this._rateLimiter.consume();
			if (!rateLimit.allowed) {
				if (rateLimit.reportDropped !== undefined) {
					const warning = `${rateLimit.reportDropped} event(s) dropped since the last warning. Client limit is 10 events per second with a burst of 100.`;
					this.logger.warn(`PostHog client rate limited: ${warning}`);
					if (
						this._capture(
							CLIENT_RATE_LIMIT_WARNING,
							{ $$client_ingestion_warning_message: `posthog-js client rate limited: ${warning}` },
							{},
							true,
						)
					) {
						this._rateLimiter.reported();
					}
				}
				return undefined;
			}
		}

		let uuid: string;
		let timestamp: Date | undefined;
		let set: Record<string, unknown> | undefined;
		let setOnce: Record<string, unknown> | undefined;
		try {
			set = options.set;
			setOnce = options.setOnce;
			uuid = options.uuid ?? createId();
			timestamp = options.timestamp;
		} catch (error) {
			this.logger.error("Event properties are not JSON-serializable", error);
			return undefined;
		}

		// The session first, so that producers see the one this event will carry.
		const preparedSession = this._state.prepareSessionForEvent();
		const session = preparedSession.context;
		// A session a recording's input started is new for its first event too: it says why.
		const touched =
			this._touchedSession?.sessionId === session.sessionId ? this._touchedSession : undefined;
		const newSessionReason = preparedSession.reason ?? touched?.reason;
		const context: EventPropertyContext = {
			event,
			uuid,
			timestamp: eventDate(timestamp),
			sessionId: session.sessionId,
			windowId: session.windowId,
			...(newSessionReason ? { newSessionReason } : {}),
		};
		const dynamicProperties: Record<string, unknown> = {};
		for (const producer of this._dynamicEventProperties.slice()) {
			try {
				Object.assign(dynamicProperties, producer(context));
			} catch (error) {
				this.logger.error("An event property producer failed", error);
			}
		}

		let messageProperties: Record<string, unknown>;
		let observedProperties: Record<string, unknown>;
		try {
			const callerProperties: Record<string, unknown> = {
				...dynamicProperties,
				...(properties ?? {}),
			};
			if (set) {
				callerProperties["$set"] = set;
			}
			if (setOnce) {
				callerProperties["$set_once"] = setOnce;
			}
			// posthog-js's person profiles. Only `false` is sent: without it,
			// Capture V1 processes a person anyway. An event may say otherwise.
			if (
				!Object.hasOwn(callerProperties, "$process_person_profile") &&
				!this._hasPersonProcessing()
			) {
				callerProperties["$process_person_profile"] = false;
			}
			const serializedProperties = JSON.stringify(callerProperties);
			const parsedMessageProperties: unknown = JSON.parse(
				serializedProperties,
				function (this: unknown, _key: string, value: unknown) {
					return value === null && !Array.isArray(this) ? undefined : value;
				},
			);
			const parsedObservedProperties: unknown = JSON.parse(serializedProperties);
			if (!isRecord(parsedMessageProperties) || !isRecord(parsedObservedProperties)) {
				throw new Error("Event properties must serialize to an object");
			}
			messageProperties = parsedMessageProperties;
			observedProperties = parsedObservedProperties;
		} catch (error) {
			this.logger.error("Event properties are not JSON-serializable", error);
			return undefined;
		}

		const distinctId = this._state.distinctId;
		const deviceId = this._state.deviceId;
		const groups = this._state.groups;
		Object.assign(messageProperties, {
			token: this.projectToken,
			distinct_id: distinctId,
			$device_id: deviceId,
			$groups: groups,
			$session_id: session.sessionId,
			$window_id: session.windowId,
			$lib: LIBRARY_NAME,
			$lib_version: version,
		});
		Object.assign(observedProperties, {
			token: this.projectToken,
			distinct_id: distinctId,
			$device_id: deviceId,
			$groups: { ...groups },
			$session_id: session.sessionId,
			$window_id: session.windowId,
			$lib: LIBRARY_NAME,
			$lib_version: version,
		});

		const message: AnalyticsMessage = {
			uuid,
			event,
			distinct_id: distinctId,
			properties: messageProperties,
			timestamp: eventTimestamp(timestamp),
		};
		let bytes: number;
		try {
			bytes = utf8Bytes(JSON.stringify(message));
		} catch (error) {
			this.logger.error("The finalized event could not be measured", error);
			return undefined;
		}

		const capture = this._captureSink;
		if (immediate ? bytes > MAX_ANALYTICS_BYTES : !capture?.enqueue(message, bytes)) {
			if (bytes > MAX_ANALYTICS_BYTES) {
				this.logger.warn(
					`Event "${event}" (${bytes} bytes) exceeds the local analytics limit and was dropped`,
				);
			}
			return undefined;
		}
		if (!this._state.sessionAdmitted(preparedSession)) {
			if (!immediate) {
				capture?.discardQueued(message);
			}
			return undefined;
		}
		// The session's first event has said why it is new; a later one is in a session no longer new.
		this._touchedSession = undefined;
		if (preparedSession.reason) {
			this._newSessionPublisher.publish({ ...session, reason: preparedSession.reason });
		}
		this._eventPublisher.publish(deepFreeze({ event, properties: observedProperties }));
		if (!immediate) {
			capture?.admitted();
		}
		return message;
	}

	async identify(
		distinctId: string,
		set?: Record<string, unknown>,
		setOnce?: Record<string, unknown>,
	): Promise<void> {
		if (!isValidDistinctId(distinctId) || this._closing || this._disposed) {
			return;
		}
		this._state.prepare();
		if (!this._requirePersonProcessing("identify")) {
			return;
		}
		const previousDistinctId = this._state.distinctId;
		const wasIdentified = this._state.isIdentified;
		const captureOptions: CaptureOptions = {};
		if (set) {
			captureOptions.set = set;
		}
		if (setOnce) {
			captureOptions.setOnce = setOnce;
		}
		const hasPersonProperties = !!set || !!setOnce;

		if (distinctId === previousDistinctId) {
			if (!wasIdentified) {
				this._state.identify(distinctId);
				this._identifyPublisher.publish({
					distinctId,
					previousDistinctId,
					wasIdentified,
					set,
					setOnce,
				});
				this.capture("$set", null, { set: set ?? {}, setOnce: setOnce ?? {} });
			} else if (hasPersonProperties) {
				this._identifyPublisher.publish({
					distinctId,
					previousDistinctId,
					wasIdentified,
					set,
					setOnce,
				});
				this.capture("$set", null, captureOptions);
			}
			return;
		}

		this._state.identify(distinctId);
		this._identifyPublisher.publish({
			distinctId,
			previousDistinctId,
			wasIdentified,
			set,
			setOnce,
		});
		if (!wasIdentified) {
			this.capture("$identify", { $anon_distinct_id: previousDistinctId }, captureOptions);
		} else if (hasPersonProperties) {
			this.capture("$set", null, captureOptions);
		}
	}

	async group(type: string, key: string, properties?: Record<string, unknown>): Promise<void> {
		if (!isNonEmptyString(type) || !isNonEmptyString(key) || this._closing || this._disposed) {
			return;
		}

		this._state.prepare();
		const changed = this._state.group(type, key);
		if (!changed && !properties) {
			return;
		}
		// Flags hear of the group whether or not its person is processed.
		this._groupPublisher.publish({ type, key, changed, properties });
		if (!this._hasPersonProcessing()) {
			return;
		}
		this.capture("$groupidentify", {
			$group_type: type,
			$group_key: key,
			...(properties ? { $group_set: properties } : {}),
		});
	}

	reset(): void {
		if (this._closing || this._disposed) {
			return;
		}
		this._state.prepare();
		this._state.reset();
		this._resetPublisher.publish(undefined);
	}

	async flush(): Promise<void> {
		await this._captureSink?.flush();
	}

	optIn(): void {
		if (this._disposed) {
			return;
		}
		if (this._state.optIn()) {
			this._dispatchConsentChange();
		}
		this._startInitialPageview();
	}

	optOut(): void {
		if (!this._disposed && this._state.optOut()) {
			this._dispatchConsentChange();
		}
	}

	hasOptedOut(): boolean {
		return this._state.consent === "denied";
	}

	/**
	 * posthog-js's `_hasPersonProcessing`: whether this visitor's events
	 * should create and update a person. posthog-js also remembers a flag
	 * (`$epp`) for the calls that turn it on without identifying — alias,
	 * `createPersonProfile` and the like — which this client does not have:
	 * here only identify and group do, and both are remembered already.
	 */
	private _hasPersonProcessing(): boolean {
		if (this._personProfiles === "never") {
			return false;
		}
		if (this._personProfiles === "always") {
			return true;
		}
		return this._state.isIdentified || Object.keys(this._state.groups).length > 0;
	}

	/** posthog-js's `_requirePersonProcessing`: false, and says why, when persons are off. */
	private _requirePersonProcessing(functionName: string): boolean {
		if (this._personProfiles === "never") {
			this.logger.error(
				`${functionName} was called, but personProfiles is set to "never". This call will be ignored.`,
			);
			return false;
		}
		return true;
	}

	private async _loadRemoteConfig(): Promise<RemoteConfig | undefined> {
		const response = await this.sendRequest(
			`/array/${encodeURIComponent(this.projectToken)}/config`,
		);
		const config = response.json;
		return response.statusCode === 200 &&
			isRecord(config) &&
			Array.isArray(config.supportedCompression)
			? (config as RemoteConfig)
			: undefined;
	}

	registerDynamicEventProperties(
		producer: (context: EventPropertyContext) => Record<string, unknown>,
	): Disposable {
		if (this._disposed) {
			return { dispose() {} };
		}

		this._dynamicEventProperties.push(producer);
		let active = true;

		return {
			dispose: () => {
				if (!active) {
					return;
				}
				active = false;
				const index = this._dynamicEventProperties.indexOf(producer);
				if (index !== -1) {
					this._dynamicEventProperties.splice(index, 1);
				}
			},
		};
	}

	sendRequest(path: string, init?: SendRequestInit): Promise<ApiResponse> {
		return sendRequest(
			this._requestRuntime,
			path,
			init,
			() => !this._closing && !this._disposed && !this._blocked && !this.hasOptedOut(),
		);
	}

	async getRemoteConfig(): Promise<RemoteConfig | undefined> {
		if (this._closing || this._disposed) {
			return undefined;
		}
		const loader = this._remoteConfigLoader;
		if (this._remoteConfig !== undefined || !loader) {
			return this._remoteConfig;
		}

		if (!this._remoteConfigPromise) {
			let timeout: ReturnType<typeof setTimeout> | undefined;
			let invalidated = false;
			let cancelWait: (() => void) | undefined;
			const timeoutResult = new Promise<undefined>((resolve) => {
				cancelWait = () => {
					if (timeout !== undefined) {
						try {
							globalThis.clearTimeout(timeout);
						} catch {
							// Resolving the wait remains authoritative.
						}
						timeout = undefined;
					}
					resolve(undefined);
				};
				this._cancelRemoteConfigWait = cancelWait;
				try {
					timeout = globalThis.setTimeout(cancelWait, this._remoteConfigTimeoutMs);
				} catch {
					cancelWait();
				}
			});
			this._remoteConfigPromise = Promise.race([
				Promise.resolve().then(() => {
					if (this._closing || this._disposed) {
						invalidated = true;
						return undefined;
					}
					return loader();
				}),
				timeoutResult,
			])
				.then((remoteConfig) => {
					if (this._closing || this._disposed) {
						invalidated = true;
						return undefined;
					}
					this._latestRemoteConfigResult = remoteConfig
						? { ok: true, config: remoteConfig }
						: { ok: false };
					if (remoteConfig) {
						this._remoteConfig = remoteConfig;
					}
					this._remoteConfigPublisher.publish(this._latestRemoteConfigResult);
					return remoteConfig;
				})
				.catch((error: unknown) => {
					if (this._closing || this._disposed) {
						invalidated = true;
						return undefined;
					}
					this.logger.error("Remote configuration failed", error);
					this._latestRemoteConfigResult = { ok: false };
					this._remoteConfigPublisher.publish(this._latestRemoteConfigResult);
					return undefined;
				})
				.finally(() => {
					if (timeout !== undefined) {
						try {
							globalThis.clearTimeout(timeout);
						} catch {
							// Promise settlement remains authoritative.
						}
					}
					if (this._cancelRemoteConfigWait === cancelWait) {
						this._cancelRemoteConfigWait = undefined;
					}
					if (invalidated) {
						this._remoteConfigPromise = undefined;
					}
				});
		}

		return this._remoteConfigPromise;
	}

	getExtension<T extends Extension>(token: ExtensionToken<T>): T | undefined;
	getExtension<T extends Extension = Extension>(name: string): T | undefined;
	getExtension<T extends Extension = Extension>(name: string): T | undefined {
		return this._registry.get<T>(name);
	}

	shutdown(shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<void> {
		if (!this._shutdownPromise) {
			const captureFlush = this._captureSink?.flush("shutdown") ?? Promise.resolve();
			this._closing = true;
			this._removePageviewListener();
			try {
				this._consentObservation.dispose();
			} catch {
				// Fresh consent reads remain authoritative while delivery finishes.
			}
			try {
				this._cancelRemoteConfigWait?.();
			} catch {
				// Shutdown remains bounded when timer cleanup is hostile.
			}
			this._shutdownPromise = this._shutdown(shutdownTimeoutMs, captureFlush);
		}
		return this._shutdownPromise;
	}

	dispose(): Promise<void> {
		return this.shutdown();
	}

	private async _shutdown(shutdownTimeoutMs: number, captureFlush: Promise<void>): Promise<void> {
		const timeoutMs = Math.max(
			0,
			Math.floor(
				Number.isFinite(shutdownTimeoutMs) ? shutdownTimeoutMs : DEFAULT_SHUTDOWN_TIMEOUT_MS,
			),
		);
		let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
		let timedOut = false;
		const timeout = new Promise<void>((resolve) => {
			try {
				timer = globalThis.setTimeout(() => {
					timedOut = true;
					resolve();
				}, timeoutMs);
			} catch {
				timedOut = true;
				resolve();
			}
		});

		try {
			await Promise.race([
				captureFlush.catch((error) => this.logger.error("Event flush failed", error)),
				timeout,
			]);

			this._disposed = true;
			try {
				this._state.dispose();
			} catch (error) {
				this.logger.error("Failed to dispose browser state", error);
			}

			this._captureSink = undefined;
			const cleanup = this._registry
				.dispose()
				.catch((error) => this.logger.error("Failed to dispose extensions", error));
			this._remoteConfigPublisher.dispose();
			this._eventPublisher.dispose();
			this._identifyPublisher.dispose();
			this._groupPublisher.dispose();
			this._resetPublisher.dispose();
			this._newSessionPublisher.dispose();
			this._consentPublisher.dispose();
			this._dynamicEventProperties.splice(0);
			await Promise.race([cleanup, timeout]);
			if (timedOut) {
				this.logger.warn(`PostHog shutdown stopped waiting for cleanup after ${timeoutMs}ms`);
			}
		} catch (error) {
			this.logger.error("PostHog shutdown failed", error);
		} finally {
			if (timer !== undefined) {
				try {
					globalThis.clearTimeout(timer);
				} catch {
					// Detached cleanup remains inert after disposal.
				}
			}
		}
	}

	_startInitialPageview(): void {
		if (
			!this._capturePageview ||
			!this._initialPageviewPending ||
			this._closing ||
			this._disposed
		) {
			return;
		}

		let document: Document | undefined;
		let visibility: DocumentVisibilityState | undefined;
		try {
			document = globalThis.document;
			visibility = document?.visibilityState;
		} catch {
			this._removePageviewListener();
			this._initialPageviewPending = false;
			return;
		}
		if (!document || visibility === undefined) {
			this._removePageviewListener();
			this._initialPageviewPending = false;
			return;
		}
		if (visibility !== "visible") {
			if (this._pageviewListener?.[0] !== document) {
				this._removePageviewListener();
			}
			if (!this._pageviewListener) {
				const listener = (): void => this._startInitialPageview();
				this._pageviewListener = [document, listener];
				try {
					// oxlint-disable-next-line posthog-js/no-add-event-listener
					document.addEventListener("visibilitychange", listener);
				} catch {
					this._removePageviewListener();
					this._initialPageviewPending = false;
					return;
				}
			}
			return;
		}

		this._removePageviewListener();
		this._initialPageviewPending = false;
		if (!this._capture("$pageview")) {
			this._initialPageviewPending = !this._disposed && !this._blocked;
		}
	}

	private _removePageviewListener(): void {
		const listener = this._pageviewListener;
		this._pageviewListener = undefined;
		if (listener) {
			try {
				listener[0].removeEventListener("visibilitychange", listener[1]);
			} catch {
				// Listener cleanup is best effort.
			}
		}
	}

	private _observeConsent(
		storage: StorageLike | undefined,
		observeNativeStorage: boolean,
	): Disposable {
		if (!storage) {
			return { dispose() {} };
		}
		const refresh = (): void => {
			if (!this._disposed) {
				this._state.refreshConsent();
			}
		};
		const storageListener = (event: Event): void => {
			try {
				const storageEvent = event as StorageEvent;
				if (
					storageEvent.storageArea === storage &&
					(storageEvent.key === null || storageEvent.key === this._state.consentKey)
				) {
					if (!this._disposed) {
						this._state.observeConsent(storageEvent.newValue);
					}
				}
			} catch {
				// Malformed browser events do not change consent.
			}
		};
		const localListener = (event: Event): void => {
			try {
				if ((event as CustomEvent<unknown>).detail === this._state.consentKey) {
					refresh();
				}
			} catch {
				// Malformed SDK events do not change consent.
			}
		};
		let adapter: Disposable | undefined;
		let storageListening = false;
		let localListening = false;
		if (observeNativeStorage) {
			try {
				// oxlint-disable-next-line posthog-js/no-add-event-listener
				globalThis.addEventListener("storage", storageListener);
				storageListening = true;
			} catch {
				// Fresh reads remain authoritative when event observation is unavailable.
			}
		}
		try {
			// oxlint-disable-next-line posthog-js/no-add-event-listener
			globalThis.addEventListener(CONSENT_CHANGE_EVENT, localListener);
			localListening = true;
		} catch {
			// Fresh reads remain authoritative when event observation is unavailable.
		}
		try {
			adapter = storage?.subscribe?.(this._state.consentKey, refresh);
		} catch {
			// Plain and failing adapters fall back to fresh reads.
		}
		return {
			dispose: () => {
				if (storageListening) {
					try {
						globalThis.removeEventListener("storage", storageListener);
					} catch {
						// Listener cleanup is best effort.
					}
					storageListening = false;
				}
				if (localListening) {
					try {
						globalThis.removeEventListener(CONSENT_CHANGE_EVENT, localListener);
					} catch {
						// Listener cleanup is best effort.
					}
					localListening = false;
				}
				try {
					adapter?.dispose();
				} catch {
					// Adapter cleanup is best effort.
				}
			},
		};
	}

	private _dispatchConsentChange(): void {
		try {
			globalThis.dispatchEvent(
				new CustomEvent(CONSENT_CHANGE_EVENT, { detail: this._state.consentKey }),
			);
		} catch {
			// Fresh reads remain authoritative when same-document notification is unavailable.
		}
	}

	private _createExtensionClient(extensionName: string): BrowserClient {
		const host = this;
		const logger = this.logger.createLogger(extensionName);
		const kv = this._state.keyValueStore(
			extensionName,
			() => !this._closing && !this._disposed && this._state.prepare(),
		);

		return {
			get distinctId() {
				return host.distinctId;
			},
			get anonymousId() {
				return host.anonymousId;
			},
			get deviceId() {
				return host.deviceId;
			},
			get library() {
				return host.library;
			},
			get initialPersonProperties() {
				return host.initialPersonProperties;
			},
			get groups() {
				return host.groups;
			},
			get session() {
				return host.session;
			},
			touchSession: (timestamp) => host.touchSession(timestamp),
			get canCapture() {
				return host.canCapture;
			},
			get persistent() {
				return host._state.persistent;
			},
			capture: (event, properties, options) => host.capture(event, properties, options),
			registerDynamicEventProperties: (producer) => host.registerDynamicEventProperties(producer),
			getExtension: (name) => host.getExtension(name),
			get projectToken() {
				return host.projectToken;
			},
			sendRequest: (path, init) => host.sendRequest(path, init),
			isIngestionEndpoint: (url) => host._isIngestionEndpoint(url),
			onRemoteConfig: host.onRemoteConfig,
			onEvent: host.onEvent,
			onIdentify: host.onIdentify,
			onGroup: host.onGroup,
			onReset: host.onReset,
			onConsentChange: host._consentPublisher.listener,
			kv,
			logger,
		};
	}

	_canDeliver(): boolean {
		return !this._disposed && !this._blocked && !this.hasOptedOut();
	}

	/** Whether a URL is under one of the configured hosts, each with its path. */
	_isIngestionEndpoint(url: string): boolean {
		return Object.values(this._requestRuntime[0]).some(
			(base) =>
				!!base && (url === base || url.startsWith(`${base}/`) || url.startsWith(`${base}?`)),
		);
	}
}

export const createPostHogCore = async (
	options: CorePostHogOptions,
	configured: readonly Extension[] = options?.extensions ?? [],
): Promise<PostHog> => {
	const analytics = configured.find(isAnalyticsExtension) ?? createAnalyticsExtension();
	const extensions = configured.filter((extension) => extension !== analytics);
	const client = PostHogBrowserClient.create(options ?? { projectToken: "" }, analytics);
	let analyticsReady = false;
	try {
		await client._registry.install(analytics);
		analytics.initialize({
			runtime: client._requestRuntime,
			canRetry: () => client._canDeliver(),
			reportFailure: (error) => client.logger.error("Event delivery failed", error),
			reportWarning: (message) => client.logger.warn(message),
			onAvailable: () => client._startInitialPageview(),
		});
		analyticsReady = true;
	} catch (error) {
		client._captureSink = undefined;
		try {
			await client._registry.rollback(analytics);
		} catch (cleanupError) {
			client.logger.error(`Failed to dispose disabled extension "${analytics.name}"`, cleanupError);
		}
		client.logger.error(`Failed to install configured extension "${analytics.name}"`, error);
	}
	for (const extension of extensions) {
		try {
			await client._registry.install(extension);
		} catch (error) {
			client.logger.error(`Failed to install configured extension "${extension.name}"`, error);
		}
	}
	if (analyticsReady) {
		await analytics.start();
	}
	client._startInitialPageview();
	return client;
};
