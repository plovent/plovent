/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/types.ts.
 *
 * Changed for plovent: `apiHost` is required; `personProfiles`,
 * `capturePageleave` and `web` are new; `capturePageview` also takes
 * posthog-js's `'history_change'` and URL-component options;
 * `remoteConfigLoader: false` turns off the default remote config request; and
 * `bootstrap` takes the visitor a server chose. The client is a
 * `BrowserClient`, as browser-next's is from commit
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
	readonly onLine?: boolean;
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
	 * The origin of your plovent deployment, such as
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
	bootstrap?:
		| { readonly distinctId?: string | undefined; readonly isIdentified?: boolean | undefined }
		| null
		| undefined;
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
	 * Automatic first-party analytics delivery. Defaults to lazy loading after the first admitted event.
	 * Pass `false` to retain events without automatically loading delivery.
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
	optIn(): void;
	optOut(): void;
	hasOptedOut(): boolean;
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
