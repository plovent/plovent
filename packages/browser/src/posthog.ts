/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/posthog.ts.
 *
 * Changed for Plovent:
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
 *
 * Consent is handled as posthog-js handles it, from its packages/browser
 * (Apache-2.0, (c) PostHog Inc.) at commit
 * 9a196f9143d4434a3f3c650a374c367240c33dff, where browser-next does not:
 * cookieless mode (`cookielessMode`), its sentinel visitor, and the switch to
 * and from it as the visitor answers (`opt_in_capturing`,
 * `opt_out_capturing`, `_enterCookielessMode` and `_syncCookielessIdentity`
 * in posthog-core.ts), `$opt_in`, and Do Not Track and Global Privacy
 * Control (`respectDnt`). And as Plovent does (`consent`): asked only where
 * the visitor's country requires it, held until the client knows. See
 * consent.ts.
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
import { botSignals } from "./bot-signals.ts";
import { captureFailure, EMPTY_CAPTURE_SUMMARY } from "./capture-summary.ts";
import {
	type CaptureMode,
	captureModeOf,
	type ConsentChoice,
	type ConsentSetting,
	type ConsentStatus,
	consentCookieStore,
	COOKIELESS_PROPERTY,
	type CookielessMode,
	cookielessContext,
	STRICT_PROPERTIES,
	type OptInOptions,
	type PrivacySignal,
	privacySignal,
	readConsentSetting,
	readCookielessMode,
	remoteConsentOf,
} from "./consent.ts";
import { COOKIELESS_CARRIED_EVENT } from "./sentinel.ts";
import {
	COUNT_ID_PROPERTY,
	countIdKept,
	forgetCountId,
	keptCountId,
	newCountId,
} from "./cookie/count.ts";
import type {
	ApiResponse,
	CapturedEventInfo,
	CaptureOptions,
	Client,
	ConsentChange,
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
	BootstrapOption,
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
/** What a client holds while it waits for the deployment's word: more ends the wait. */
const MAX_HELD = 100;
/**
 * How long a client waits for the deployment's word (remote config's
 * `consent`: whether this visitor must be asked, and how they are counted
 * before they answer) before it goes on without it, as for a visitor it
 * cannot place: what it held is sent then, a late word still heard.
 */
export const WORD_WAIT_MS = 3000;
const NO_SESSION: SessionContext = Object.freeze({
	sessionId: "",
	windowId: "",
	sessionStartTimestamp: 0,
});
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
const CLIENT_RATE_LIMIT_WARNING = "$$client_ingestion_warning";

const isNonEmptyString = (value: unknown): value is string =>
	typeof value === "string" && value.trim().length > 0;
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const normalizeHost = (host: string): string => host.replace(/\/+$/, "");

/** What `read` gives, or nothing where it throws: a page's options may be anything. */
const attempt = <T>(read: () => T): T | undefined => {
	try {
		return read();
	} catch {
		return undefined;
	}
};

/**
 * The configured API origin, or '' when there is none or it is not an http(s)
 * URL. There is deliberately no default: this client never sends to a host it
 * was not given.
 */
const resolveApiHost = (value: unknown): string =>
	(typeof value === "string" &&
		attempt(() => {
			const host = normalizeHost(value.trim());
			return /^https?:$/.test(new URL(host).protocol) ? host : "";
		})) ||
	"";
const PERSON_PROFILES = ["identified_only", "always", "never"] as const;
const readBoolean = (value: unknown): boolean | undefined =>
	typeof value === "boolean" ? value : undefined;
const ALWAYS_COOKIELESS =
	'Consent opt in/out is not valid with cookielessMode: "always" and is ignored.';

const isValidDistinctId = (value: unknown): value is string =>
	isNonEmptyString(value) &&
	!["$posthog_cookieless", "distinct_id", "distinctid", "undefined", "null"].includes(
		value.toLowerCase(),
	);

/**
 * The visitor a server chose for this page (`bootstrap`): a valid distinct id,
 * and whether it is an identified one. Anything else is no bootstrap.
 */
const readBootstrap = (read: () => unknown): BootstrapIdentity | undefined =>
	attempt(() => {
		const value = read();
		return isRecord(value) && isValidDistinctId(value.distinctId)
			? { distinctId: value.distinctId, isIdentified: value.isIdentified === true }
			: undefined;
	});

/**
 * The bootstrap option as the state reads it: a function stays one, read
 * only once state may be kept on the device, so a cookie it reads is read
 * only then.
 */
const bootstrapSource = (
	value: unknown,
): BootstrapIdentity | (() => BootstrapIdentity | undefined) | undefined =>
	typeof value === "function"
		? () => readBootstrap(value as () => BootstrapOption | null | undefined)
		: readBootstrap(() => value);

/** A page's bootstrap that says whether consent is required for the visitor, as `@plovent/worker` writes it. */
const bootstrapRequired = (value: unknown): boolean | undefined =>
	attempt(() => {
		const consent = isRecord(value) ? value.consent : undefined;
		return isRecord(consent) ? readBoolean(consent.required) : undefined;
	});

/**
 * A page's bootstrap that says how the visitor is counted before they answer
 * (`consent.count`, as remote config says it), where the site's server
 * decided it: the page then waits for no one to say.
 */
const bootstrapCount = (value: unknown): "hash" | "cookie" | "pages" | "none" | undefined =>
	attempt(() =>
		isRecord(value) && isRecord(value.consent)
			? remoteConsentOf({ consent: { required: true, count: value.consent.count } })?.count
			: undefined,
	);

/**
 * A page's bootstrap that says which way the project counts before an answer
 * (`consent.before_answer`, as remote config says it), where the site's
 * server read it from the feed it keeps.
 */
const bootstrapBeforeAnswer = (value: unknown): "hash" | "by_country" | undefined =>
	attempt(() =>
		isRecord(value) && isRecord(value.consent)
			? remoteConsentOf({
					consent: { required: true, before_answer: value.consent.before_answer },
				})?.beforeAnswer
			: undefined,
	);

const deepFreeze = <T>(value: T): T => {
	if (value && typeof value === "object") {
		Object.values(value as Record<string, unknown>).forEach(deepFreeze);
		Object.freeze(value);
	}
	return value;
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
	/** The sealed visit a carried visitor's flags came back with (API.md §5.46). */
	private readonly _carryPublisher: Publisher<void>;
	private readonly _consentPublisher: Publisher<ConsentChange>;
	private readonly _consentStatusPublisher: Publisher<ConsentStatus>;
	/** Every publisher above, disposed together at shutdown. */
	private readonly _publishers: Disposable[] = [];
	// what consent last allowed, so that extensions hear of a change once
	private _consentAllowsCapture: boolean | undefined;
	private _consentCookieless: boolean | undefined;
	// the status listeners last heard, so that they hear of a change once
	private _lastConsentStatus: ConsentStatus | undefined;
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

	// Consent handling: posthog-js's cookieless mode, and Plovent's `consent`.
	private readonly _consentSetting: ConsentSetting | undefined;
	private readonly _cookielessMode: CookielessMode | undefined;
	/** Whether this client handles consent: cookieless before a yes, and after a no. */
	private readonly _consentManaged: boolean;
	private readonly _optOutByDefault: boolean;
	private readonly _signal: PrivacySignal | undefined;
	private readonly _browserNavigator: BrowserNavigator | undefined;
	/** What the page shows of a program driving it (`bot-signals.ts`), read at the first event. */
	private _botSignals: string[] | undefined;
	/** Whether consent is required for this visitor: undefined until the client hears. */
	private _required: boolean | undefined;
	/** Who said so: the setting, the page's server, or the deployment, which has the last word. */
	private _requiredFrom: "setting" | "page" | "remote" | undefined;
	/** What the browser's privacy signal means where consent is required, as the deployment said: unknown until it does. */
	private _signalRule: "count" | "refuse" | undefined;
	/** The ad platforms to ask about, as the deployment named them: none until it does. */
	private _adPartners: readonly string[] = [];
	// Whether advertising is an opt-out where the visitor is (remote config's `advertising_opt_out`).
	private _adOptOut = false;
	/** Whether an experiment keeps this visit before an answer, as the deployment said (`consent.visit`). */
	private _visitKept = false;
	/** How the visitor is counted before an answer, as the deployment said (`consent.count`): unknown until it does. */
	private _countMode: "hash" | "cookie" | "pages" | "none" | undefined;
	/**
	 * Which way the project counts before an answer, as the deployment or the
	 * page's bootstrap said (`consent.before_answer`): unknown until one does,
	 * and then as by country, where nothing read of the device is sent.
	 */
	private _beforeAnswer: "hash" | "by_country" | undefined;
	/** The count cookie's id at a yes, for the request that carries the visit it counted. */
	private _carriedCountId: string | undefined;
	/**
	 * The id a visitor not yet answered is counted by, once the deployment has said the count
	 * cookie counts them (API.md §5.46): drawn once for the page, and kept in the cookie, or in
	 * memory alone where the page keeps no cookie. Never drawn, nor sent, before that word.
	 */
	private _drawnCountId: string | undefined;
	/**
	 * Whether the client waits to hear how the visitor is counted before it sends what could be
	 * counted by the count cookie (API.md §5.46): Plovent handles consent, the word is still to
	 * come, and the site's server set no count cookie on the page. Until the word, or the wait's end.
	 */
	private _countAwaited = false;
	private _country: string | null | undefined;
	private _mode: CaptureMode = "full";
	private _syncingMode = false;
	private _resyncMode = false;
	/** Set once extensions are installed: the initial pageview waits for them. */
	_ready = false;
	private _optingIn = false;
	/** What was asked of the client while it waited for the deployment's word, in order. */
	private _held: Array<() => void> = [];
	private _decided: Promise<void> | undefined;
	private _resolveDecided: (() => void) | undefined;
	/** What ends the wait without the word: the page hidden or left, and its time run out. */
	private _stopWait: (() => void) | undefined;

	static create(options: CorePostHogOptions, capture: CaptureSink): PostHogBrowserClient {
		return new PostHogBrowserClient(options, capture);
	}

	private constructor(options: CorePostHogOptions, capture: CaptureSink) {
		// An unavailable token disables capture and requests.
		const projectToken = attempt(() => options.projectToken) ?? "";
		this.projectToken = projectToken;
		this._capturePageview = !!(options.capturePageview ?? true);
		const personProfiles = attempt(() => options.personProfiles);
		this._personProfiles = PERSON_PROFILES.includes(personProfiles as PersonProfiles)
			? (personProfiles as PersonProfiles)
			: "identified_only";
		this.logger = createLogger("[plovent]", options.debug ?? false);
		if (!projectToken) {
			this.logger.error("A project token is required");
		}
		const apiHost = resolveApiHost(attempt(() => options.apiHost));
		if (!apiHost) {
			// Said whether or not `debug` is on: nothing is sent until it is fixed.
			globalThis.console?.error?.(
				"[plovent] apiHost is required: the URL of your Plovent deployment, such as https://ingest.example.com. Nothing will be captured or sent.",
			);
		}
		this.initialPersonProperties =
			attempt(() =>
				deepFreeze(
					JSON.parse(JSON.stringify(options.initialPersonProperties ?? {})) as Record<
						string,
						unknown
					>,
				),
			) ?? Object.freeze({});
		const publisher = <T>(what: string): Publisher<T> => {
			const created = new Publisher<T>((error) =>
				this.logger.error(`A ${what} listener failed`, error),
			);
			this._publishers.push(created);
			return created;
		};
		this._remoteConfigPublisher = publisher("remote configuration");
		this._eventPublisher = publisher("event");
		this._identifyPublisher = publisher("identify");
		this._groupPublisher = publisher("group");
		this._resetPublisher = publisher("reset");
		this._carryPublisher = publisher("carry");
		this._newSessionPublisher = publisher("session");
		this._consentPublisher = publisher("consent");
		this._consentStatusPublisher = publisher("consent");

		const browserNavigator: BrowserNavigator | undefined =
			options.navigator === false ? undefined : (options.navigator ?? globalThis.navigator);
		this._browserNavigator = browserNavigator;
		const browserFetch: BrowserFetch | undefined =
			options.fetch === false ? undefined : (options.fetch ?? globalThis.fetch?.bind(globalThis));
		this._blocked =
			!projectToken ||
			!apiHost ||
			(!(options.disableBotDetection ?? false) &&
				isLikelyBot(browserNavigator, options.blockedUserAgents ?? []));

		const requestedStorage: StorageLike | undefined =
			options.storage === false ? undefined : (options.storage ?? getDefaultStorage());
		const storage = this._blocked ? undefined : requestedStorage;

		this._consentSetting = readConsentSetting(() => options.consent);
		this._cookielessMode = readCookielessMode(() => options.cookielessMode);
		this._consentManaged = this._consentSetting !== undefined || this._cookielessMode !== undefined;
		this._optOutByDefault = readBoolean(attempt(() => options.optOutByDefault)) ?? false;
		const respectDnt =
			readBoolean(attempt(() => options.respectDnt)) ?? this._consentSetting !== undefined;
		// Global Privacy Control is a no wherever Plovent's consent handling is on.
		this._signal = privacySignal(browserNavigator, {
			gpc: respectDnt || this._consentSetting !== undefined,
			dnt: respectDnt,
		});
		this._signalRule = remoteConsentOf(options.remoteConfig)?.signal;
		this._adPartners = remoteConsentOf(options.remoteConfig)?.partners ?? [];
		this._adOptOut = remoteConsentOf(options.remoteConfig)?.adOptOut ?? false;
		this._visitKept = remoteConsentOf(options.remoteConfig)?.visit ?? false;
		this._countMode =
			remoteConsentOf(options.remoteConfig)?.count ??
			bootstrapCount(attempt(() => options.bootstrap));
		this._beforeAnswer =
			remoteConsentOf(options.remoteConfig)?.beforeAnswer ??
			bootstrapBeforeAnswer(attempt(() => options.bootstrap));
		if (this._consentSetting === "required" || this._consentSetting === "none") {
			this._required = this._consentSetting === "required";
			this._requiredFrom = "setting";
		} else if (this._consentSetting === "auto") {
			const remote = remoteConsentOf(options.remoteConfig);
			const page =
				readBoolean(attempt(() => options.consentRequired)) ??
				bootstrapRequired(attempt(() => options.bootstrap));
			if (remote) {
				this._required = remote.required;
				this._country = remote.country;
				this._requiredFrom = "remote";
			} else if (page !== undefined) {
				this._required = page;
				this._requiredFrom = "page";
			}
		}
		const consentPersistence =
			attempt(() => options.consentPersistence) ?? (this._consentSetting ? "cookie" : "storage");
		const consentStorage =
			this._blocked || options.storage === false
				? undefined
				: consentPersistence === "cookie"
					? consentCookieStore()
					: consentPersistence === "storage"
						? storage
						: consentPersistence;

		this._state = new BrowserState({
			projectToken,
			storage,
			persistenceKey: options.persistenceKey,
			consentPersistenceName: options.consentPersistenceName,
			consentStorage,
			// A client handling consent decides what no answer means itself.
			optOutByDefault: this._consentManaged ? false : this._optOutByDefault,
			windowStorageFactory:
				!this._blocked && options.storage === undefined && requestedStorage !== undefined
					? getDefaultSessionStorage
					: undefined,
			// From the decision itself, which is written before it is applied.
			onConsentChange: (consent) => {
				this._syncMode(consent);
			},
			bootstrap: bootstrapSource(attempt(() => options.bootstrap)),
			// A client handling consent keeps nothing on the device until it may.
			persist: !this._consentManaged,
		});
		this._mode = this._computeMode();
		if (this._mode === "full" && this._state.cookieless) {
			this._state.persist();
		}
		this._consentAllowsCapture = this._mode === "full" || this._mode === "cookieless";
		this._consentCookieless = this._cookielessNow();
		this._consentObservation = this._observeConsent(
			consentStorage,
			!this._blocked &&
				options.storage === undefined &&
				requestedStorage !== undefined &&
				consentStorage === storage,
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
		// How a visitor not yet answered is counted is the deployment's to say: where it has not,
		// and will, what could be counted by the count cookie waits for it. A count cookie the
		// site's server set on the page has placed them already.
		this._countAwaited =
			this._countsUnanswered() &&
			this._countMode === undefined &&
			this._remoteConfigLoader !== undefined &&
			this._remoteConfig === undefined &&
			keptCountId(projectToken) === undefined;
		if (this._holding(this._mode)) {
			this._startWaiting();
		}
		this._lastConsentStatus = this._consentStatus();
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
		// A cookieless visitor has no device, as posthog-js's `$device_id: null` says.
		return this._state.cookieless ? undefined : this._state.deviceId;
	}

	get groups(): Record<string, string> {
		this._state.prepare();
		return this._state.groups;
	}

	get session(): SessionContext {
		this._state.prepare();
		// A cookieless visitor's session is the deployment's to give.
		return this._state.cookieless ? NO_SESSION : this._state.session;
	}

	/** Activity at `timestamp` that is not an event, counted towards the session as an event's is. */
	touchSession(timestamp: number = Date.now()): SessionContext {
		if (this._state.cookieless) {
			return NO_SESSION;
		}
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
			this._capturing() &&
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
			if (this._waits()) {
				// When it happened, not when the client heard whether it may keep the visitor.
				options = {
					...options,
					uuid: options.uuid ?? createId(),
					timestamp: options.timestamp ?? new Date(),
				};
				await this._decided;
			}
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
		if (this._waits()) {
			if (!isNonEmptyString(event) || this._closing || this._disposed) {
				return false;
			}
			// Held as it was asked: its time, its id, and its properties as they were.
			const held: CaptureOptions = {
				...options,
				uuid: options.uuid ?? createId(),
				timestamp: options.timestamp ?? new Date(),
			};
			const heldProperties = properties ? { ...properties } : null;
			return this._hold(() => {
				this._capture(event, heldProperties, held, skipRateLimit);
			});
		}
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
			!this._capturing() ||
			!this._state.prepare()
		) {
			return undefined;
		}
		const cookieless = this._mode === "cookieless";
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

		// The session first, so that producers see the one this event will carry. A
		// cookieless event has none: the deployment gives it one.
		const preparedSession = cookieless ? undefined : this._state.prepareSessionForEvent();
		const session = preparedSession?.context ?? NO_SESSION;
		// A session a recording's input started is new for its first event too: it says why.
		const touched =
			!cookieless && this._touchedSession?.sessionId === session.sessionId
				? this._touchedSession
				: undefined;
		const newSessionReason = preparedSession?.reason ?? touched?.reason;
		const context: EventPropertyContext = {
			event,
			uuid,
			// A hostile or invalid timestamp is now, as the event's own is.
			timestamp:
				attempt(() => (Number.isFinite(timestamp?.getTime()) ? timestamp : undefined)) ??
				new Date(),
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
			// The visitor's answer about advertising, once they gave one, which the conversions
			// destinations read (API.md §5.63): never a yes where they said no to measuring.
			const advertising = this._state.advertising;
			if (advertising && !Object.hasOwn(callerProperties, "ad_consent")) {
				callerProperties["ad_consent"] = advertising === "granted" && this._choiceOf() !== "denied";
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
		// A cookieless event names no device, session or window: posthog-js's
		// sentinel and `$cookieless_mode` tell the deployment to count it by a
		// daily hash of the page's host, user agent and time zone, which go too.
		// Where the visitor is counted by the count cookie before they answer, its id (API.md §5.46).
		const counted = cookieless ? this._countId() : undefined;
		const identity: Record<string, unknown> = cookieless
			? { [COOKIELESS_PROPERTY]: true, ...(counted ? { [COUNT_ID_PROPERTY]: counted } : {}) }
			: { $device_id: deviceId, $session_id: session.sessionId, $window_id: session.windowId };
		const hashed = cookieless
			? cookielessContext(this._browserNavigator, this._readsNoDevice())
			: {};
		for (const [key, value] of Object.entries(hashed)) {
			if (messageProperties[key] === undefined) messageProperties[key] = value;
			if (observedProperties[key] === undefined) observedProperties[key] = value;
		}
		// Before a yes where Plovent asks for one, or may: nothing the page read of the device.
		// posthog-js's own `cookielessMode` sends what it hashes, as posthog-js does.
		if (cookieless && this._readsNoDevice()) {
			for (const key of STRICT_PROPERTIES) {
				delete messageProperties[key];
				delete observedProperties[key];
			}
		}
		// Sent only where the page shows any: the deployment's bot filter weighs them (API.md §4.9).
		this._botSignals ??= botSignals(this._browserNavigator);
		const signals = this._botSignals.length > 0 ? { $bot_signals: [...this._botSignals] } : {};
		Object.assign(messageProperties, {
			token: this.projectToken,
			distinct_id: distinctId,
			$groups: groups,
			...identity,
			...signals,
			$lib: LIBRARY_NAME,
			$lib_version: version,
		});
		Object.assign(observedProperties, {
			token: this.projectToken,
			distinct_id: distinctId,
			$groups: { ...groups },
			...identity,
			...signals,
			$lib: LIBRARY_NAME,
			$lib_version: version,
		});

		const message: AnalyticsMessage = {
			uuid,
			event,
			distinct_id: distinctId,
			properties: messageProperties,
			timestamp: attempt(() => (timestamp ?? new Date()).toISOString()) ?? new Date().toISOString(),
		};
		let bytes: number;
		try {
			bytes = new Blob([JSON.stringify(message)]).size;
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
		if (preparedSession && !this._state.sessionAdmitted(preparedSession)) {
			if (!immediate) {
				capture?.discardQueued(message);
			}
			return undefined;
		}
		if (preparedSession) {
			// The session's first event has said why it is new; a later one is in a session no longer new.
			this._touchedSession = undefined;
			if (preparedSession.reason) {
				this._newSessionPublisher.publish({ ...session, reason: preparedSession.reason });
			}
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
		if (this._waits()) {
			return this._holdAsync(() => this.identify(distinctId, set, setOnce));
		}
		this._state.prepare();
		if (!this._requirePersonProcessing("identify")) {
			return;
		}
		const previousDistinctId = this._state.distinctId;
		const wasIdentified = this._state.isIdentified;
		const captureOptions: CaptureOptions = {
			...(set ? { set } : {}),
			...(setOnce ? { setOnce } : {}),
		};
		const hasPersonProperties = !!set || !!setOnce;
		const same = distinctId === previousDistinctId;
		// The same person again, with nothing new to say of them, is nothing.
		if (same && wasIdentified && !hasPersonProperties) {
			return;
		}
		if (!same || !wasIdentified) {
			this._state.identify(distinctId);
		}
		this._identifyPublisher.publish({
			distinctId,
			previousDistinctId,
			wasIdentified,
			set,
			setOnce,
		});
		if (same && !wasIdentified) {
			this.capture("$set", null, { set: set ?? {}, setOnce: setOnce ?? {} });
		} else if (!wasIdentified) {
			this.capture("$identify", { $anon_distinct_id: previousDistinctId }, captureOptions);
		} else if (hasPersonProperties) {
			this.capture("$set", null, captureOptions);
		}
	}

	async group(type: string, key: string, properties?: Record<string, unknown>): Promise<void> {
		if (!isNonEmptyString(type) || !isNonEmptyString(key) || this._closing || this._disposed) {
			return;
		}
		if (this._waits()) {
			return this._holdAsync(() => this.group(type, key, properties));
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
		if (this._waits()) {
			this._hold(() => this.reset());
			return;
		}
		this._state.prepare();
		this._state.reset();
		this._resetPublisher.publish(undefined);
	}

	async flush(): Promise<void> {
		await this._captureSink?.flush();
	}

	optIn(options?: OptInOptions): void {
		if (this._disposed) {
			return;
		}
		if (this._cookielessMode === "always") {
			this.logger.warn(ALWAYS_COOKIELESS);
			return;
		}
		// The answer about advertising first, so that whoever hears of the yes hears it too.
		const advertising = attempt(() => options?.advertising);
		if (typeof advertising === "boolean") {
			this._state.setAdvertising(advertising);
		}
		this._optingIn = true;
		try {
			// Another tab hears of the yes by the answer's own write: the visitor the yes keeps is
			// kept first, for that tab to take up, so every open tab goes on as one visitor.
			if (
				this._consentManaged &&
				this._state.cookieless &&
				this._computeMode("granted") === "full"
			) {
				this._state.seedVisitor();
			}
			if (this._state.optIn()) {
				this._dispatchConsentChange();
			}
			this._syncMode();
		} finally {
			// Kept still where the yes keeps a visitor, whose switch, deferred while another
			// change is applied, reads it back then; else not kept without one.
			if (this._computeMode() !== "full") {
				this._state.dropSeed();
			}
			this._optingIn = false;
		}
		// posthog-js's `$opt_in`, under the visitor the yes keeps.
		if (this._consentManaged) {
			let name: unknown = "$opt_in";
			let properties: Record<string, unknown> | null = null;
			try {
				if (options && "captureEventName" in options) name = options.captureEventName;
				properties = options?.captureProperties ?? null;
			} catch {
				// Unreadable options record the yes as posthog-js does.
			}
			if (isNonEmptyString(name)) {
				this.capture(name, properties);
			}
		}
		this._startInitialPageview();
	}

	optOut(): void {
		if (this._disposed) {
			return;
		}
		if (this._cookielessMode === "always") {
			this.logger.warn(ALWAYS_COOKIELESS);
			return;
		}
		// A no to measuring is a no to advertising too, where Plovent asks about it, and to any
		// answer about it kept from before: the deployment may not have named the partners yet.
		if (
			this._consentSetting !== undefined &&
			(this._adPartners.length > 0 || this._state.advertising !== undefined)
		) {
			// A yes to advertising withdrawn by a visitor the deployment keeps a person of: the last
			// thing captured under the yes is the no itself, so that their last answer as the
			// deployment keeps it (API.md §5.63) is the no, and what the site's own servers report of
			// them after, an order say, is held to it. Nothing else is captured for a no.
			const withdraws =
				this._state.advertising === "granted" &&
				this._syncMode() === "full" &&
				this._hasPersonProcessing();
			this._state.setAdvertising(false);
			if (withdraws) {
				this._capture("$set", null, { set: { $ad_consent: false } });
			}
		}
		if (this._state.optOut()) {
			this._dispatchConsentChange();
		}
		this._syncMode();
		// Cookieless from now on: the page is counted, if it was not yet.
		if (this._consentManaged) {
			this._startInitialPageview();
		}
	}

	hasOptedOut(): boolean {
		return this._consentManaged
			? this._choiceOf() === "denied"
			: this._signal !== undefined || this._state.consent === "denied";
	}

	resetConsent(): void {
		if (this._disposed) {
			return;
		}
		this._state.clearConsent();
		this._dispatchConsentChange();
		this._syncMode();
	}

	setAdvertisingConsent(granted: boolean): void {
		// Only an answer: anything else a page passes changes nothing.
		if (this._disposed || typeof granted !== "boolean") {
			return;
		}
		this._state.setAdvertising(granted);
		this._dispatchConsentChange();
		this._syncMode();
	}

	getConsent(): ConsentStatus {
		this._syncMode();
		return this._consentStatus();
	}

	/** The consent status as the client last settled it. */
	private _consentStatus(): ConsentStatus {
		const mode = this._mode;
		const choice = this._choiceOf();
		const required = !this._consentManaged
			? false
			: this._cookielessMode === "always"
				? false
				: this._consentSetting
					? this._required
					: true;
		return Object.freeze({
			choice,
			signal: choice === "denied" ? this._signal : undefined,
			required,
			country: this._country,
			mode,
			ask: !this._blocked && choice === "pending" && required === true,
			advertising: choice === "denied" ? choice : (this._state.advertising ?? "pending"),
			advertisingPartners: this._adPartners,
			advertisingOptOut: this._adOptOut,
			visit: this._visitKept,
		});
	}

	onConsent(listener: (status: ConsentStatus) => void): Disposable {
		if (this._disposed) {
			return { dispose() {} };
		}
		return this._consentStatusPublisher.listener(listener);
	}

	/** The visitor's answer: their browser's signal, else theirs as kept, else pending. */
	private _choiceOf(consent?: "implicit" | "granted" | "denied"): ConsentChoice {
		if (this._signal) {
			return "denied";
		}
		const state = consent ?? this._state.consent;
		return state === "implicit" ? "pending" : state;
	}

	/** How the client captures, from its policy, the answer and whether consent is required. */
	private _computeMode(consent?: "implicit" | "granted" | "denied"): CaptureMode {
		if (this._blocked) {
			return "off";
		}
		if (!this._consentManaged) {
			const optedOut =
				consent === undefined ? this.hasOptedOut() : consent === "denied" || !!this._signal;
			return optedOut ? "off" : "full";
		}
		return captureModeOf(
			{
				setting: this._consentSetting,
				cookieless: this._cookielessMode,
				optOutByDefault: this._optOutByDefault,
				signal: this._signalRule,
			},
			this._choiceOf(consent),
			this._required,
			// A no that is only the browser's signal, the visitor's own answer not a no.
			this._signal !== undefined && (consent ?? this._state.consent) !== "denied",
		);
	}

	/**
	 * The mode as the answer now stands, read back from where it is kept (in
	 * another tab too), and the switch to it where it changed. `consent` is a
	 * decision being applied, which reading back could precede.
	 */
	private _syncMode(consent?: "implicit" | "granted" | "denied"): CaptureMode {
		if (this._disposed) {
			return "off";
		}
		if (this._syncingMode) {
			// A change while one is being applied is applied once it has been.
			this._resyncMode = true;
			return this._mode;
		}
		this._syncingMode = true;
		try {
			let next = this._computeMode(consent);
			for (let round = 0; round < 3; round++) {
				this._resyncMode = false;
				if (next !== this._mode) {
					this._transition(next);
				} else {
					this._publishConsentStatus();
				}
				if (!this._resyncMode) break;
				next = this._computeMode();
			}
			// An answer ends the count cookie (API.md §5.46).
			this._settleCountCookie();
		} finally {
			this._syncingMode = false;
		}
		return this._mode;
	}

	/** Whether events are captured now, with the device's storage or cookieless. */
	private _capturing(): boolean {
		const mode = this._syncMode();
		return mode === "full" || mode === "cookieless";
	}

	/** Whether nothing is kept on the device now: cookieless, or waiting to hear. */
	private _cookielessNow(): boolean {
		return this._consentManaged && this._mode !== "full";
	}

	/**
	 * Whether a visitor's count before they answer is Plovent's to keep at all
	 * (API.md §5.46): its consent handling is on, the site keeps something
	 * (not `cookielessMode: "always"`), and the visitor has not answered,
	 * themselves or by their browser's privacy signal.
	 */
	private _countsUnanswered(): boolean {
		return (
			!this._blocked &&
			this._consentSetting !== undefined &&
			this._cookielessMode !== "always" &&
			this._choiceOf() === "pending"
		);
	}

	/**
	 * Whether the visitor is counted by the count cookie now (API.md §5.46,
	 * `consent.count`): Plovent's consent handling captures them cookieless,
	 * as one who has not answered, where the deployment says the cookie
	 * counts them; never after an answer, theirs or their browser's privacy
	 * signal, nor where the site keeps nothing at all (`cookielessMode:
	 * "always"`).
	 */
	private _keepsCount(): boolean {
		return this._countsUnanswered() && this._countMode === "cookie" && this._mode === "cookieless";
	}

	/**
	 * Whether what is asked of the client waits for the deployment's word
	 * (API.md §5.46): whether this visitor must be asked (`waiting`), or,
	 * for one captured cookieless who has not answered, how they are counted
	 * (`_countAwaited`), so that their first events and `/flags` request
	 * carry the count cookie's id where it counts them, and nothing that
	 * links them before the deployment says so. Until the word, or the
	 * wait's end (`WORD_WAIT_MS`, the page hidden or left, a shutdown).
	 */
	private _holding(mode: CaptureMode): boolean {
		return (
			mode === "waiting" ||
			(mode === "cookieless" && this._countAwaited && this._countsUnanswered())
		);
	}

	/**
	 * Whether what is asked now waits for the deployment's word (`_holding`),
	 * the wait begun where none is under way: one that an answer ended, then
	 * taken back, before the word came.
	 */
	private _waits(): boolean {
		if (this._closing || !this._holding(this._syncMode())) return false;
		if (!this._resolveDecided) this._startWaiting();
		return this._holding(this._mode);
	}

	/**
	 * The id a visitor who has not answered is counted by (API.md §5.46):
	 * where the deployment says the count cookie counts them, the cookie's,
	 * one the site's server set winning, else one drawn now and kept in it
	 * (or in memory alone, where the page keeps no cookie). Before it says,
	 * only one the site's server set on the page, which has placed them:
	 * nothing is drawn, so nothing that links the visitor leaves the page
	 * before the deployment has answered. None where it counts them otherwise.
	 */
	private _unansweredCountId(): string | undefined {
		if (this._keepsCount()) {
			const drawn = (this._drawnCountId ??= newCountId());
			return countIdKept(this.projectToken, drawn) ?? drawn;
		}
		return this._countsUnanswered() && this._countMode === undefined && this._mode !== "full"
			? keptCountId(this.projectToken)
			: undefined;
	}

	/**
	 * The count cookie's id a cookieless event carries: while the visitor has
	 * not answered, the one they are counted by (`_unansweredCountId`); for
	 * the visit carried at a yes, the one it had. None after a no.
	 */
	private _countId(): string | undefined {
		if (this._blocked || this._consentSetting === undefined) return undefined;
		const choice = this._choiceOf();
		if (choice === "pending") return this._unansweredCountId();
		return choice === "granted"
			? (keptCountId(this.projectToken) ?? this._carriedCountId)
			: undefined;
	}

	/**
	 * The deployment's word on how the visitor is counted, had or given up
	 * on: where it counts them by the count cookie, the cookie is kept now,
	 * so what was held for the word carries its id; where it says otherwise,
	 * no id is theirs to be counted by, and a count cookie the page holds,
	 * the site's server's, is removed.
	 */
	private _heardCount(): void {
		if (this._countMode === "cookie") {
			if (this._keepsCount()) this._unansweredCountId();
			return;
		}
		this._drawnCountId = undefined;
		if (this._countMode !== undefined && this._countsUnanswered()) {
			forgetCountId(this.projectToken);
		}
	}

	/**
	 * The count cookie removed once the visitor answers: at a no, with
	 * nothing remembered; at a yes, its id (or the one held in memory, where
	 * the page keeps no cookie) remembered for the request that carries the
	 * visit it counted (`cookieless_carry`), until that is done.
	 */
	private _settleCountCookie(): void {
		if (this._blocked || this._consentSetting === undefined) return;
		const choice = this._choiceOf();
		if (choice === "pending") return;
		const kept = keptCountId(this.projectToken);
		const counted = kept ?? this._drawnCountId;
		this._drawnCountId = undefined;
		if (choice === "granted") {
			if (counted && this._state.carry?.pending === true) this._carriedCountId = counted;
			if (this._state.carry?.pending !== true) this._carriedCountId = undefined;
		} else {
			this._carriedCountId = undefined;
		}
		if (kept) forgetCountId(this.projectToken);
	}

	/**
	 * Whether what is sent cookieless names nothing the page reads of the
	 * device (`STRICT_PROPERTIES`): where Plovent asks for consent, or may,
	 * and the project counts by country before an answer. Where the
	 * deployment, or the page's bootstrap, says it counts as PostHog's
	 * cookieless mode does (`before_answer: "hash"`, API.md §5.46), what
	 * PostHog's sends is sent. Until either says, nothing is.
	 */
	private _readsNoDevice(): boolean {
		return (
			this._consentSetting !== undefined &&
			this._required !== false &&
			this._beforeAnswer !== "hash"
		);
	}

	/**
	 * Switches how the client captures. Leaving full capture forgets what was
	 * kept on the device and drops what was queued under the visitor, as
	 * posthog-js's `_enterCookielessMode` does; reaching it reads the visitor
	 * back from the device, carrying over who they were identified as.
	 */
	private _transition(next: CaptureMode): void {
		const previous = this._mode;
		// An answer while the client waited to hear how a cookieless visitor is counted: what was
		// held was asked of that visitor, and goes as theirs, cookieless and with no id, before
		// anything of the answer applies. Never under the visitor a yes keeps, who said yes after it.
		if (previous === "cookieless" && this._countAwaited) {
			this._countAwaited = false;
			this._runHeld();
		}
		// A yes on a cookieless visit, with no visitor kept to read back: the new one is carried
		// from the visit (API.md §5.46), and the visit, still cookieless, says so, so that it is
		// counted as the identity it became rather than as a visit day as well.
		const carrying =
			this._consentManaged &&
			previous === "cookieless" &&
			next === "full" &&
			this._state.cookieless &&
			!this._state.hasStoredVisitor();
		if (carrying) {
			this._capture(COOKIELESS_CARRIED_EVENT, null, {}, true);
		}
		this._mode = next;
		const leavingFull = previous === "full" && next !== "full";
		// What was captured under a yes still goes after a no, as posthog-js sends it; what was
		// captured where no yes was needed, until the deployment said one was, does not. Without
		// consent handling an opt-out stops everything, as browser-next does.
		if (leavingFull && (!this._consentManaged || this._choiceOf() !== "denied")) {
			this._immediateAuthority = {};
			this._captureSink?.purge();
		}
		let carried: string | undefined;
		if (this._consentManaged) {
			if (next === "full") {
				if (this._state.cookieless) {
					carried = this._state.isIdentified ? this._state.distinctId : undefined;
					this._state.persist({ carry: carrying });
				}
			} else if (!this._state.cookieless) {
				this._state.toMemory(leavingFull);
			}
		}
		this._publishConsentChange(leavingFull && this._consentManaged, carrying);
		this._publishConsentStatus();
		if (!this._holding(next)) {
			this._settleWaiting();
		}
		// The page is counted once it may be, after extensions are installed; a
		// yes counts it after its `$opt_in`, as posthog-js does.
		if (
			this._consentManaged &&
			(next === "full" || next === "cookieless") &&
			this._ready &&
			!this._optingIn
		) {
			this._startInitialPageview();
		}
		if (carried && carried !== this._state.distinctId) {
			void this.identify(carried);
		}
	}

	private _publishConsentChange(forget: boolean, carried = false): void {
		const canCapture =
			(this._mode === "full" || this._mode === "cookieless") &&
			!this._closing &&
			!this._disposed &&
			!this._blocked;
		const cookieless = this._cookielessNow();
		if (
			canCapture === this._consentAllowsCapture &&
			cookieless === this._consentCookieless &&
			!forget
		) {
			return;
		}
		this._consentAllowsCapture = canCapture;
		this._consentCookieless = cookieless;
		// Remote config refused while capture was not allowed is asked for again now it is.
		if (canCapture && this._latestRemoteConfigResult?.ok === false) {
			this._remoteConfigPromise = undefined;
			void this.getRemoteConfig();
		}
		this._consentPublisher.publish(
			this._consentManaged
				? { canCapture, cookieless, forget, ...(carried ? { carried: true } : {}) }
				: { canCapture },
		);
	}

	private _publishConsentStatus(): void {
		const last = this._lastConsentStatus;
		if (last === undefined) {
			return;
		}
		const status = this._consentStatus();
		if (
			status.choice !== last.choice ||
			status.mode !== last.mode ||
			status.required !== last.required ||
			status.country !== last.country ||
			status.signal !== last.signal ||
			status.ask !== last.ask ||
			status.advertising !== last.advertising ||
			status.advertisingPartners.join("\n") !== last.advertisingPartners.join("\n") ||
			status.advertisingOptOut !== last.advertisingOptOut ||
			status.visit !== last.visit
		) {
			this._lastConsentStatus = status;
			this._consentStatusPublisher.publish(status);
		}
	}

	/**
	 * Holds what is asked while the client waits for the deployment's word.
	 * More than it holds ends the wait, as its time running out does: nothing
	 * asked is dropped for it.
	 */
	private _hold(action: () => void): boolean {
		if (this._held.length >= MAX_HELD) {
			this._endWait();
			if (this._holding(this._mode)) {
				this.logger.warn(
					"Dropped a call made while waiting to hear whether this visitor must be asked for consent",
				);
				return false;
			}
			action();
			return true;
		}
		this._held.push(action);
		return true;
	}

	private _holdAsync(action: () => Promise<void>): Promise<void> {
		return new Promise<void>((resolve) => {
			if (!this._hold(() => void action().then(resolve, resolve))) {
				resolve();
			}
		});
	}

	/**
	 * Waits for the deployment's word, whether consent is required and how
	 * the visitor is counted before they answer: remote config is asked for
	 * now, and where it has not answered in `WORD_WAIT_MS`, or the page is
	 * hidden or left first, the client goes on without it (`_endWait`), as
	 * for a visitor Plovent cannot place, who is asked and counted with no
	 * id; a word that comes later is still heard. Where nothing more will be
	 * heard, no loader or a config given already, which is never asked for
	 * again, what is in hand decides at once: a config with no word on
	 * consent as one that could not be had.
	 */
	private _startWaiting(): void {
		this._decided = new Promise<void>((resolve) => {
			this._resolveDecided = resolve;
		});
		if (!this._remoteConfigLoader || this._remoteConfig !== undefined) {
			this._decideRequired(this._remoteConfig);
			return;
		}
		const end = (): void => this._endWait();
		const onHidden = (): void => {
			if (globalThis.document?.visibilityState === "hidden") end();
		};
		// Before the delivery's own, so what was held is among what a page left sends.
		// oxlint-disable-next-line posthog-js/no-add-event-listener
		globalThis.addEventListener?.("pagehide", end, { capture: true });
		// oxlint-disable-next-line posthog-js/no-add-event-listener
		globalThis.document?.addEventListener?.("visibilitychange", onHidden, { capture: true });
		const timer = setTimeout(end, WORD_WAIT_MS);
		this._stopWait = () => {
			clearTimeout(timer);
			globalThis.removeEventListener?.("pagehide", end, { capture: true });
			globalThis.document?.removeEventListener?.("visibilitychange", onHidden, { capture: true });
		};
		void this.getRemoteConfig();
	}

	/** The wait ended without the deployment's word: decided as for a visitor it cannot place. */
	private _endWait(): void {
		if (!this._disposed && this._holding(this._mode)) {
			this._decideRequired(undefined);
		}
	}

	/**
	 * Whether consent is required, from the deployment: unknown is required, as
	 * a visitor it cannot place is. And what the browser's privacy signal means
	 * where it is: unknown is counted, as the deployment still keeps nothing
	 * the project refuses.
	 */
	private _decideRequired(config: unknown): void {
		const remote = remoteConsentOf(config);
		const rule = this._signalRule;
		this._signalRule = remote?.signal ?? rule ?? "count";
		if (remote) {
			this._adPartners = remote.partners;
			this._adOptOut = remote.adOptOut;
			this._visitKept = remote.visit;
			this._countMode = remote.count;
			this._beforeAnswer = remote.beforeAnswer;
		}
		// The word is had, or given up on: nothing waits for how the visitor is counted any more.
		this._countAwaited = false;
		if (this._consentSetting !== "auto") {
			if (this._signal !== undefined && this._signalRule !== rule) this._syncMode();
			else this._publishConsentStatus();
			this._heardCount();
			if (!this._holding(this._mode)) this._settleWaiting();
			return;
		}
		if (remote) {
			if (this._requiredFrom === "page" && this._required !== remote.required) {
				// A configuration to fix, so said whether or not `debug` is on.
				try {
					globalThis.console?.warn?.(
						"[plovent]",
						"The site's server and the deployment disagree on whether this visitor must be asked for consent; the deployment's answer stands. Give the site's server the project's countries (capture.consent.countries).",
					);
				} catch {
					// Logging must not affect the host application.
				}
			}
			this._required = remote.required;
			this._country = remote.country;
			this._requiredFrom = "remote";
		} else if (this._required === undefined) {
			this._required = true;
			this._requiredFrom = "remote";
		}
		this._syncMode();
		this._heardCount();
		if (!this._holding(this._mode)) this._settleWaiting();
	}

	/** The wait is over: what was held is done in order, and whatever awaited it goes on. */
	private _settleWaiting(): void {
		this._stopWait?.();
		this._stopWait = undefined;
		const resolve = this._resolveDecided;
		this._resolveDecided = undefined;
		resolve?.();
		this._runHeld();
	}

	/** What was held, done in order where the client captures; dropped where it captures nothing. */
	private _runHeld(): void {
		const held = this._held;
		this._held = [];
		if (this._mode !== "full" && this._mode !== "cookieless") {
			return;
		}
		for (const action of held) {
			try {
				action();
			} catch (error) {
				this.logger.error("A call held for consent failed", error);
			}
		}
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
			// Remote config is asked while the client waits to hear about consent.
			() => !this._closing && !this._disposed && !this._blocked && this._syncMode() !== "off",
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
					clearTimeout(timeout);
					resolve(undefined);
				};
				this._cancelRemoteConfigWait = cancelWait;
				timeout = setTimeout(cancelWait, this._remoteConfigTimeoutMs);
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
					// Whether this visitor must be asked, before extensions hear the rest.
					this._decideRequired(remoteConfig);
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
					this._decideRequired(undefined);
					this._remoteConfigPublisher.publish(this._latestRemoteConfigResult);
					return undefined;
				})
				.finally(() => {
					clearTimeout(timeout);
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
			// What waited for the deployment's word goes without it, as when the page is left:
			// nothing held is lost to a shutdown.
			this._endWait();
			const captureFlush = this._captureSink?.flush("shutdown") ?? Promise.resolve();
			this._closing = true;
			this._removePageviewListener();
			this._consentObservation.dispose();
			this._cancelRemoteConfigWait?.();
			// Nothing more is held: what waits still goes on, and finds the client closing.
			this._stopWait?.();
			this._stopWait = undefined;
			this._held = [];
			this._resolveDecided?.();
			this._resolveDecided = undefined;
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
		let timer: ReturnType<typeof setTimeout> | undefined;
		let timedOut = false;
		const timeout = new Promise<void>((resolve) => {
			timer = setTimeout(() => {
				timedOut = true;
				resolve();
			}, timeoutMs);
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
			for (const publisher of this._publishers) {
				publisher.dispose();
			}
			this._dynamicEventProperties.splice(0);
			await Promise.race([cleanup, timeout]);
			if (timedOut) {
				this.logger.warn(`PostHog shutdown stopped waiting for cleanup after ${timeoutMs}ms`);
			}
		} catch (error) {
			this.logger.error("PostHog shutdown failed", error);
		} finally {
			clearTimeout(timer);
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

		const document = globalThis.document;
		const visibility = document?.visibilityState;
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
				// oxlint-disable-next-line posthog-js/no-add-event-listener
				document.addEventListener("visibilitychange", listener);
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
		this._pageviewListener?.[0].removeEventListener("visibilitychange", this._pageviewListener[1]);
		this._pageviewListener = undefined;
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
				this._syncMode();
			}
		};
		const listeners: Array<[EventTarget | undefined, string, (event: Event) => void]> = [];
		// An answer kept in a cookie changes in another tab without an event: it is read
		// again whenever this tab is shown, and on each capture.
		if (this._consentManaged) {
			listeners.push([
				globalThis.document,
				"visibilitychange",
				() => {
					if (globalThis.document?.visibilityState === "visible") {
						refresh();
					}
				},
			]);
		}
		if (observeNativeStorage) {
			listeners.push([
				globalThis,
				"storage",
				(event) => {
					const { storageArea, key, newValue } = event as StorageEvent;
					if (
						storageArea === storage &&
						(key === null || key === this._state.consentKey) &&
						!this._disposed
					) {
						this._state.observeConsent(newValue);
					}
				},
			]);
		}
		// Another client on the page, which said so with an event of its own.
		listeners.push([
			globalThis,
			CONSENT_CHANGE_EVENT,
			(event) => {
				if ((event as CustomEvent<unknown>).detail === this._state.consentKey) {
					refresh();
				}
			},
		]);
		for (const [target, event, listener] of listeners) {
			// oxlint-disable-next-line posthog-js/no-add-event-listener
			target?.addEventListener?.(event, listener);
		}
		let adapter: Disposable | undefined;
		try {
			adapter = storage.subscribe?.(this._state.consentKey, refresh);
		} catch {
			// Plain and failing adapters fall back to fresh reads.
		}
		return {
			dispose: () => {
				for (const [target, event, listener] of listeners.splice(0)) {
					target?.removeEventListener?.(event, listener);
				}
				try {
					adapter?.dispose();
				} catch {
					// Adapter cleanup is best effort.
				}
				adapter = undefined;
			},
		};
	}

	private _dispatchConsentChange(): void {
		globalThis.dispatchEvent?.(
			new CustomEvent(CONSENT_CHANGE_EVENT, { detail: this._state.consentKey }),
		);
	}

	private _createExtensionClient(extensionName: string): BrowserClient {
		const host = this;
		const client: Record<string, unknown> = {
			get persistent() {
				return host._state.persistent;
			},
			get cookieless() {
				return host._consentManaged && host._syncMode() !== "full";
			},
			get cookielessStrict() {
				return host._consentManaged && host._syncMode() !== "full" && host._readsNoDevice();
			},
			// Of the visitor the state holds, so never of a cookieless one, as their requests name none.
			get returning() {
				return host._state.returning;
			},
			get cookielessCarry() {
				const carry = host._state.carry;
				return carry
					? { pending: carry.pending === true, token: carry.token, strict: host._readsNoDevice() }
					: undefined;
			},
			get keepsVisit() {
				if (host._consentSetting === undefined || host._cookielessMode === "always") return false;
				if (host._mode !== "cookieless") return false;
				// Only before an answer: their own no keeps nothing, whatever `cookielessMode:
				// "on_reject"` counts after it, nor does their browser's, which the banner says keeps nothing.
				return host._choiceOf() === "pending";
			},
			get carriesLinks() {
				if (host._mode !== "cookieless") return false;
				// Nothing kept on the device: wherever the site keeps nothing, or before an answer.
				if (host._cookielessMode === "always") return true;
				if (host._consentSetting === undefined) return false;
				return host._choiceOf() === "pending";
			},
			get countId() {
				// While counted by it, and for the request carrying the visit it counted at a yes.
				if (host._choiceOf() === "pending") return host._unansweredCountId();
				if (host._state.carry?.pending === true) return host._carriedCountId;
				return undefined;
			},
			get placing() {
				return host._waits() ? host._decided : undefined;
			},
			setCookielessCarry: (token: string | undefined) => {
				host._state.carried(token);
				// The visit is carried, or cannot be: its count cookie's id is done with.
				host._carriedCountId = undefined;
				if (token) host._carryPublisher.publish(undefined);
			},
			onCookielessCarry: host._carryPublisher.listener,
			isIngestionEndpoint: (url: string) => host._isIngestionEndpoint(url),
			onRemoteConfig: host.onRemoteConfig,
			onEvent: host.onEvent,
			onIdentify: host.onIdentify,
			onGroup: host.onGroup,
			onReset: host.onReset,
			onConsentChange: host._consentPublisher.listener,
			kv: this._state.keyValueStore(
				extensionName,
				() => !this._closing && !this._disposed && this._state.prepare(),
			),
			logger: this.logger.createLogger(extensionName),
		};
		// Read from the client each time, and called through it, so it sees what the client does now.
		for (const name of [
			"distinctId",
			"anonymousId",
			"deviceId",
			"library",
			"initialPersonProperties",
			"groups",
			"session",
			"canCapture",
			"projectToken",
		] as const) {
			Object.defineProperty(client, name, { enumerable: true, get: () => host[name] });
		}
		for (const name of [
			"touchSession",
			"capture",
			"registerDynamicEventProperties",
			"getExtension",
			"sendRequest",
		] as const) {
			client[name] = (...args: unknown[]) =>
				(host[name] as (...args: unknown[]) => unknown)(...args);
		}
		return client as unknown as BrowserClient;
	}

	_canDeliver(): boolean {
		// After a no, nothing more is captured, but what was captured under the yes still goes,
		// as it was lawfully collected and posthog-js sends it (`_transition`).
		return (
			!this._disposed &&
			!this._blocked &&
			(this._capturing() || (this._consentManaged && this._choiceOf() === "denied"))
		);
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
	client._ready = true;
	client._startInitialPageview();
	return client;
};
