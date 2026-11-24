/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/types.ts.
 *
 * Changed for Plovent: `apiHost` is required; `personProfiles`,
 * `capturePageleave` and `web` are new; `capturePageview` also takes
 * posthog-js's `'history_change'` and URL-component options;
 * `remoteConfigLoader: false` turns off the default remote config request;
 * `bootstrap` takes the visitor a server chose; and consent is handled as
 * posthog-js handles it (`cookielessMode`, `respectDnt`), or as Plovent does
 * (`consent`), with its state and changes public (`getConsent`, `onConsent`).
 * The client is a `BrowserClient`, as browser-next's is from commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a.
 */

import type {
	AnalyticsConfiguration,
	AnalyticsOptions,
	AutomaticAnalyticsOptions,
	LoadStrategy,
} from "./analytics-options.ts";
import type {
	ApiResponse,
	CaptureOptions,
	Disposable,
	EventPropertyContext,
	Extension,
	ExtensionToken,
	Listener,
	RemoteConfig,
	SendRequestInit,
	SessionContext,
} from "./common/index.ts";
import type { BrowserClient, GroupInfo, IdentifyInfo } from "./browser-client.ts";
import type {
	CaptureMode,
	ConsentChoice,
	ConsentSetting,
	ConsentStatus,
	CookielessMode,
	OptInOptions,
	PrivacySignal,
} from "./consent.ts";
import type { CapturePageview } from "./web/history.ts";
import type { WebContextOptions } from "./web/web.ts";

export interface StorageLike {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
	/** Observe external changes when the adapter can provide prompt notification. */
	subscribe?(key: string, listener: () => void): Disposable;
}

export interface BrowserNavigator {
	readonly userAgent?: string;
	readonly webdriver?: boolean;
	/** The visitor's languages, most preferred first: empty only in a browser a program drives. */
	readonly languages?: readonly string[];
	/** User-Agent Client Hints, where the browser has them: its brands. */
	readonly userAgentData?: { readonly brands?: ReadonlyArray<{ readonly brand: string }> };
	readonly onLine?: boolean;
	/** Global Privacy Control: the visitor's browser asks sites not to sell or share their data. */
	readonly globalPrivacyControl?: boolean;
	/** Do Not Track, `"1"` where the visitor turned it on. */
	readonly doNotTrack?: string | null;
	sendBeacon?(url: string, data?: BodyInit | null): boolean;
}

export type BrowserFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type NewSessionReason = "idleTimeout" | "maxLength" | "reset";

export interface NewSessionInfo extends SessionContext {
	readonly reason: NewSessionReason;
}

export interface PostHogOptions {
	/** Project token. */
	projectToken: string;
	/**
	 * The origin of your Plovent deployment, such as
	 * `https://ingest.example.com`. Required: there is no default, and without
	 * it the client captures and sends nothing.
	 */
	apiHost: string;
	/** Origin used for requests targeting feature flags. Defaults to `apiHost`. */
	flagsHost?: string;
	/** Origin used for requests targeting static assets. Defaults to `apiHost`. */
	assetsHost?: string;
	/** Storage implementation. Pass `false` to keep all state in memory. */
	storage?: StorageLike | false;
	/** Override the storage key. */
	persistenceKey?: string;
	/** Override the consent key verbatim. Defaults to `__ph_opt_in_out_<projectToken>`. */
	consentPersistenceName?: string;
	/**
	 * Where the visitor's answer is kept: `"cookie"`, a first-party cookie of
	 * the consent key that the site's own server reads too (the default with
	 * `consent`); `"storage"`, the `storage` option's (the default otherwise);
	 * or a storage of its own. Only the answer is kept there.
	 */
	consentPersistence?: "cookie" | "storage" | StorageLike;
	/**
	 * Plovent's consent handling, off unless set. Before a visitor's yes,
	 * nothing is kept on their device: events are sent cookieless, posthog-js's
	 * cookieless mode, and Plovent counts them by a daily hash it cannot
	 * reverse. On a yes the client keeps the visitor on the device from then
	 * on; on a no it captures nothing more, not even cookieless, and forgets
	 * what it kept.
	 *
	 * - `"auto"`: ask where the visitor's country requires it, as the
	 *   deployment's remote config says (`consent.required`), by default the
	 *   EU, the EEA, the UK and Switzerland. Elsewhere the visitor is captured
	 *   as without consent handling, and may opt out. Until the client knows,
	 *   it holds what is captured and keeps nothing.
	 * - `"required"`: ask everyone.
	 * - `"none"`: ask no one; an opt-out still stops capture.
	 *
	 * Global Privacy Control, and Do Not Track unless `respectDnt` is false,
	 * is the browser's own no: nothing is kept on the device and the visitor
	 * is not asked, but they are still counted cookieless, as one who has not
	 * answered is, unless the project takes the signal as a no where consent
	 * is asked (`consent_privacy_signal: "refuse"`, which remote config
	 * carries): there nothing is sent, and what is captured is held until the
	 * deployment says. The answer is kept in a cookie (`consentPersistence`).
	 * `optOutByDefault` is not needed with it; `cookielessMode: "on_reject"`
	 * counts a visitor's own no cookieless, and `cookielessMode: "always"`
	 * still makes every event cookieless.
	 */
	consent?: ConsentSetting;
	/**
	 * Whether consent is required for this visitor, where the page already
	 * knows: the server that rendered it decided, as `@plovent/worker` writes
	 * it into the page's bootstrap. The client starts with it rather than
	 * waiting for remote config, which still corrects it. For `consent: "auto"`.
	 */
	consentRequired?: boolean;
	/**
	 * posthog-js's `cookieless_mode`. `"always"`: nothing is ever kept on the
	 * device, and every event is cookieless; the visitor's answer is ignored.
	 * `"on_reject"`: cookieless after the visitor says no, and before they
	 * answer with `optOutByDefault`; without it, nothing is captured until
	 * they answer. A yes captures with the device's storage.
	 */
	cookielessMode?: CookielessMode;
	/**
	 * posthog-js's `respect_dnt`: Do Not Track and Global Privacy Control
	 * count as a no. Default: on with `consent`, where Global Privacy Control
	 * counts whatever this says; off otherwise, as posthog-js has it.
	 */
	respectDnt?: boolean;
	/** Fetch implementation. Pass `false` to disable network requests. */
	fetch?: BrowserFetch | false;
	/** Navigator implementation. Pass `false` to disable navigator capabilities. */
	navigator?: BrowserNavigator | false;
	/** Start with capture disabled until `optIn()` runs. */
	optOutByDefault?: boolean;
	/**
	 * Capture one initial `$pageview` after configured extensions install. With
	 * the web context installed, `'history_change'` (the default of the full
	 * client) also captures a `$pageview` whenever a single-page app changes the
	 * URL's path, and `{ path, search, hash }` chooses which URL changes do.
	 * The delivery-free core defaults to `true`.
	 */
	capturePageview?: CapturePageview;
	/**
	 * posthog-js's `person_profiles`. `identified_only` (the default): an
	 * anonymous visitor's events create no person until they are identified or
	 * join a group. `always`: every event does. `never`: none does, and
	 * `identify()` is ignored.
	 */
	personProfiles?: PersonProfiles;
	/** Initial person properties exposed to feature-evaluation extensions. */
	initialPersonProperties?: Record<string, unknown>;
	/**
	 * The visitor a server that rendered the page chose, so that what it
	 * evaluated for them (flags, say) is what this client finds: posthog-js's
	 * `bootstrap.distinctID` and `isIdentifiedID`. It is taken on a first
	 * visit only, when this client has no visitor of its own and posthog-js
	 * left none: a returning visitor is never replaced. The page's
	 * `__PLOVENT_BOOTSTRAP__` (a `FlagsBootstrap`) can be given as it is; one
	 * without a distinct id is ignored.
	 */
	bootstrap?: BootstrapOption | (() => BootstrapOption | null | undefined) | null | undefined;
	/** Disable the default user-agent bot filter. */
	disableBotDetection?: boolean;
	/** Add blocked user-agent fragments to the default bot filter. */
	blockedUserAgents?: readonly string[];
	/** Enable SDK diagnostic logs. */
	debug?: boolean;
	/** Supply initial remote configuration without a request. */
	remoteConfig?: RemoteConfig;
	/**
	 * Load remote configuration when an extension first requests it. By
	 * default it is fetched from `/array/<project token>/config` on `apiHost`
	 * unless `remoteConfig` is given; `false` fetches nothing.
	 */
	remoteConfigLoader?: (() => Promise<RemoteConfig | undefined>) | false;
	/** Stop waiting for remote configuration after this duration. */
	remoteConfigTimeoutMs?: number;
	/**
	 * Automatic first-party analytics delivery, part of the client and attached as it is set up.
	 * Pass `false` to retain events without delivery.
	 */
	analytics?: AnalyticsConfiguration;
	/** Install extensions before the factory resolves. A preinstalled analytics extension satisfies delivery. */
	extensions?: readonly Extension[];
	/**
	 * Capture `$pageleave` when the page is hidden for good. The default,
	 * `'if_capture_pageview'`, does whenever pageviews are captured.
	 */
	capturePageleave?: boolean | "if_capture_pageview";
	/**
	 * The page, device and campaign context every event carries, and
	 * single-page-app pageviews and `$pageleave`, as posthog-js has them.
	 * Pass `false` to leave all of it out. A preinstalled `web` extension
	 * takes its place.
	 */
	web?: false | WebContextOptions;
}

/**
 * The visitor a server chose: its distinct id, and whether it is an
 * identified one. Given as a function, it is read only once the client may
 * keep the visitor on the device, so a cookie it reads is read then.
 */
export interface BootstrapOption {
	readonly distinctId?: string | undefined;
	readonly isIdentified?: boolean | undefined;
}

/** Options for the delivery-free `@plovent/browser/core` entrypoint. */
export type CorePostHogOptions = Omit<PostHogOptions, "analytics" | "capturePageleave" | "web">;

/** posthog-js's `person_profiles`. */
export type PersonProfiles = "identified_only" | "always" | "never";

/** Capture V1's terminal verdict for one reported event. */
export type CaptureOutcomeStatus = "ok" | "warning" | "drop" | "retry";

/** A backend-reported Capture V1 event verdict. */
export interface CaptureOutcome {
	readonly result: CaptureOutcomeStatus;
	readonly details?: string;
}

/** Terminal outcome of an immediate Capture V1 operation. */
export interface CaptureSummary {
	/** Number of finalized events handed to the sender; zero if its summary is unavailable. */
	readonly submitted: number;
	/** Submitted events without an `ok` or `warning` verdict. */
	readonly notPersisted: number;
	/** Whether every submitted event received an `ok` or `warning` verdict and no operation error occurred. */
	readonly allPersisted: boolean;
	/** Backend-reported outcomes keyed by event UUID. Missing outcomes count as not persisted. */
	readonly results: Readonly<Record<string, CaptureOutcome>>;
	/** Operation-level failure, with any known partial results retained. Errors always set `allPersisted` to false. */
	readonly error?: Error;
}

export interface PostHog extends BrowserClient, Disposable {
	readonly onNewSession: Listener<NewSessionInfo>;
	/** Sends one finalized event inline. Resolves with an outcome or `summary.error` instead of rejecting. */
	captureImmediate(
		event: string,
		properties?: Record<string, unknown> | null,
		options?: CaptureOptions,
	): Promise<CaptureSummary>;
	identify(
		distinctId: string,
		set?: Record<string, unknown>,
		setOnce?: Record<string, unknown>,
	): Promise<void>;
	group(type: string, key: string, properties?: Record<string, unknown>): Promise<void>;
	reset(): void;
	flush(): Promise<void>;
	shutdown(shutdownTimeoutMs?: number): Promise<void>;
	dispose(): Promise<void>;
	/**
	 * The visitor says yes: they are kept on the device from now on. With
	 * consent handling (`consent`, `cookielessMode`), an `$opt_in` event
	 * records it, as posthog-js's `opt_in_capturing` does. `advertising`
	 * answers the banner's second question with it, as its Accept does.
	 */
	optIn(options?: OptInOptions): void;
	/**
	 * The visitor says no: nothing more is captured, and with consent handling
	 * what was kept on the device is forgotten. Only posthog-js's
	 * `cookielessMode: "on_reject"` goes on counting them, cookieless. With
	 * Plovent's (`consent`), it is a no to advertising too.
	 */
	optOut(): void;
	/**
	 * Plovent's: the visitor's answer about advertising alone, whether their
	 * visits may be shared with the site's advertising partners to measure
	 * its ads (`getConsent().advertising`), as a site's own consent tool
	 * hears it. Kept beside their answer, in the same place; every event
	 * after says it (`ad_consent`). It is no yes while they have said no to
	 * measuring: events say `ad_consent: false` until they say yes to that.
	 */
	setAdvertisingConsent(granted: boolean): void;
	/** Whether the visitor said no, or their browser did for them (`respectDnt`). */
	hasOptedOut(): boolean;
	/** Plovent's: the visitor's consent, as the client sees it now. */
	getConsent(): ConsentStatus;
	/** Plovent's: told whenever `getConsent()` changes. Does not replay. */
	onConsent(listener: (status: ConsentStatus) => void): Disposable;
	/**
	 * Forgets the visitor's answer, as posthog-js's `clear_opt_in_out_capturing`
	 * does: they are asked again where consent is required.
	 */
	resetConsent(): void;
	getExtension<T extends Extension>(token: ExtensionToken<T>): T | undefined;
	getExtension<T extends Extension = Extension>(name: string): T | undefined;
	getRemoteConfig(): Promise<RemoteConfig | undefined>;
}

export type {
	AnalyticsConfiguration,
	AnalyticsOptions,
	ApiResponse,
	AutomaticAnalyticsOptions,
	BrowserClient,
	CaptureMode,
	ConsentChoice,
	ConsentSetting,
	ConsentStatus,
	CookielessMode,
	OptInOptions,
	PrivacySignal,
	CaptureOptions,
	CapturePageview,
	Disposable,
	EventPropertyContext,
	Extension,
	GroupInfo,
	IdentifyInfo,
	LoadStrategy,
	RemoteConfig,
	SendRequestInit,
	SessionContext,
	WebContextOptions,
};
