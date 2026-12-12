/*
 * Consent: how the visitor's answer, their browser's privacy signals and the
 * place they are in decide how the client captures.
 *
 * - **full**: the visitor's identity and session kept on the device, as
 *   before consent handling existed.
 * - **cookieless**: PostHog's cookieless mode. Nothing is kept on the device,
 *   and events carry posthog-js's sentinel as their distinct id with
 *   `$cookieless_mode: true`, so the deployment counts them by a daily hash of
 *   who sent them (API.md §5.46). Where consent is required, or not known not
 *   to be, an event names nothing the page reads of the device: no screen,
 *   viewport or time zone (`STRICT_PROPERTIES`).
 * - **off**: nothing is captured: with Plovent's consent handling, a visitor
 *   who said no. A browser's own no (Global Privacy Control, Do Not Track)
 *   is cookieless instead: nothing kept and nothing asked, but counted as a
 *   visitor who has not answered is. Global Privacy Control is an opt-out of
 *   selling and sharing (California's CCPA, and the states that follow it),
 *   not of a site counting its own visits.
 * - **waiting**: the client does not yet know whether this visitor must be
 *   asked (`consent: "auto"` before remote config says), so it holds what is
 *   captured, stores nothing, and decides once it knows.
 *
 * Ported from posthog-js (Apache-2.0, (c) PostHog Inc.), commit
 * 9a196f9143d4434a3f3c650a374c367240c33dff: Global Privacy Control and Do
 * Not Track as a "no" (`_getDnt` in packages/browser/src/consent.ts, whose
 * values are @posthog/core's `isYesLike`), the sentinel and the property
 * (constants.ts), and the modes of `cookieless_mode` (`_inCookielessMode`,
 * `is_capturing` and `_is_persistence_disabled` in posthog-core.ts).
 *
 * Plovent's own: `consent`, which asks only where the visitor's country
 * requires it, and the answer kept in a first-party cookie, which the site's
 * own server reads (`@plovent/worker`).
 *
 * **Advertising** is a second answer, apart from the first: whether the
 * visitor's visits may be shared with the ad platforms the project sends
 * conversions to. Plovent's banner asks it only where the deployment says
 * the project has any (remote config's `consent.advertising`), unticked
 * until the visitor ticks it, and keeps it beside the first under the
 * consent key with `_ads` (`ADVERTISING_SUFFIX`), `1` or `0`. A no to
 * measuring is a no to advertising too. Once answered, every event says it,
 * `ad_consent: true` or `false`, which the conversions destinations read
 * (API.md §5.63); where it was never asked, events say nothing of it.
 */

import {
	type CookieJar,
	chooseCookieDomain,
	cookieValue,
	isCrossDomainCookie,
} from "./cookie/domain.ts";
import type { BrowserNavigator, StorageLike } from "./types.ts";

export { COOKIELESS_PROPERTY, COOKIELESS_SENTINEL } from "./sentinel.ts";

/** Plovent's consent handling: where the visitor is asked before anything is kept on their device. */
export type ConsentSetting = "auto" | "required" | "none";
/** posthog-js's `cookieless_mode`. */
export type CookielessMode = "always" | "on_reject";
/** The visitor's answer, or `pending` while they have given none. */
export type ConsentChoice = "granted" | "denied" | "pending";
/** How the client captures: see the top of this file. */
export type CaptureMode = "full" | "cookieless" | "off" | "waiting";
/** A browser's own "no": Global Privacy Control, or Do Not Track. */
export type PrivacySignal = "gpc" | "dnt";

/** The visitor's consent, as the client sees it now. */
export interface ConsentStatus {
	/**
	 * The visitor's answer: `granted`, `denied`, or `pending` while they have
	 * given none. A browser's Global Privacy Control, and Do Not Track where
	 * it is respected, is a `denied`.
	 */
	readonly choice: ConsentChoice;
	/** The browser signal a `denied` is, where it is one rather than the visitor's own answer. */
	readonly signal: PrivacySignal | undefined;
	/**
	 * Whether this visitor must agree before anything is kept on their device:
	 * the setting's, or for `consent: "auto"` the deployment's for their
	 * country. Undefined while the client waits to hear.
	 */
	readonly required: boolean | undefined;
	/** The visitor's country as the deployment placed them, ISO 3166-1 alpha-2; null where it could not. */
	readonly country: string | null | undefined;
	/** How the client captures now. */
	readonly mode: CaptureMode;
	/**
	 * Whether to ask the visitor now: they have not answered, their browser has
	 * not, and consent is required for them. What `<plovent-consent>` shows on.
	 */
	readonly ask: boolean;
	/**
	 * The visitor's answer about advertising: whether their visits may be
	 * shared with the site's advertising partners, to measure its ads.
	 * `pending` until they answer it (the banner's second choice,
	 * `optIn({ advertising })`, or `setAdvertisingConsent`); `denied` wherever
	 * `choice` is, a no to measuring being a no to advertising too.
	 */
	readonly advertising: ConsentChoice;
	/**
	 * The ad platforms the project sends conversions to, as the deployment
	 * names them (remote config's `consent.advertising_partners`), such as
	 * `["Google Ads", "Meta"]`: where there is any, the banner asks about
	 * advertising too. Empty until the deployment says, and where it has none.
	 */
	readonly advertisingPartners: readonly string[];
	/**
	 * Whether, in the visitor's country, advertising is an opt-out (remote
	 * config's `consent.advertising_opt_out`: Switzerland, where the law asks
	 * only that the visitor may refuse): the banner then shows the question
	 * ticked, and an untouched answer is a yes. False until the deployment
	 * says, and elsewhere.
	 */
	readonly advertisingOptOut: boolean;
	/**
	 * Whether a running experiment keeps this visitor's variants for their
	 * visit before they answer, in a session cookie holding nothing else
	 * (remote config's `consent.visit`, API.md §5.46, `visits`): what the
	 * banner's question then says. False until the deployment says.
	 */
	readonly visit: boolean;
}

/** What is added to the consent key to keep the answer about advertising beside the first: `__ph_opt_in_out_<token>_ads`. */
export const ADVERTISING_SUFFIX = "_ads";

/** What `optIn` captures: posthog-js's `opt_in_capturing` options. */
export interface OptInOptions {
	/** The event that records the yes. Default `$opt_in`; `false` captures none. */
	captureEventName?: string | false | null;
	/** Properties for that event. */
	captureProperties?: Record<string, unknown>;
	/**
	 * The visitor's answer about advertising, given with the yes, as the
	 * banner's Accept gives its second choice: `true` to share their visits
	 * with the site's advertising partners, `false` not to. Left out, the
	 * answer about advertising stays as it was.
	 */
	advertising?: boolean;
}

const CONSENT_SETTINGS: readonly ConsentSetting[] = ["auto", "required", "none"];
const COOKIELESS_MODES: readonly CookielessMode[] = ["always", "on_reject"];

/** One of `values`, as `read` gives it, else undefined, as where it throws. */
const oneOf =
	<T>(values: readonly T[]) =>
	(read: () => unknown): T | undefined => {
		try {
			const value = read();
			return values.includes(value as T) ? (value as T) : undefined;
		} catch {
			return undefined;
		}
	};

export const readConsentSetting = oneOf(CONSENT_SETTINGS);

export const readCookielessMode = oneOf(COOKIELESS_MODES);

/** @posthog/core's `isYesLike`: `true`, `1`, `"1"`, `"true"` and `"yes"`, a string's case aside. */
export const isYesLike = (value: unknown): boolean => {
	const normalized = typeof value === "string" ? value.trim().toLowerCase() : value;
	return (
		normalized === true ||
		normalized === 1 ||
		normalized === "1" ||
		normalized === "true" ||
		normalized === "yes"
	);
};

interface SignalSources {
	readonly globalPrivacyControl?: unknown;
	readonly doNotTrack?: unknown;
	readonly msDoNotTrack?: unknown;
}

/**
 * The browser's own "no", where it says one: Global Privacy Control
 * (`navigator.globalPrivacyControl`) when `gpc` is respected, and Do Not
 * Track (`navigator.doNotTrack`, `msDoNotTrack`, `window.doNotTrack`) when
 * `dnt` is, as posthog-js's `respect_dnt` reads them.
 */
export function privacySignal(
	navigator: BrowserNavigator | undefined,
	respect: { readonly gpc: boolean; readonly dnt: boolean },
): PrivacySignal | undefined {
	try {
		const sources = (navigator ?? {}) as SignalSources;
		if (respect.gpc && isYesLike(sources.globalPrivacyControl)) {
			return "gpc";
		}
		if (
			respect.dnt &&
			[
				sources.doNotTrack,
				sources.msDoNotTrack,
				(globalThis as { doNotTrack?: unknown }).doNotTrack,
			].some(isYesLike)
		) {
			return "dnt";
		}
	} catch {
		// A hostile navigator says nothing.
	}
	return undefined;
}

export interface ConsentPolicy {
	readonly setting: ConsentSetting | undefined;
	readonly cookieless: CookielessMode | undefined;
	readonly optOutByDefault: boolean;
	/**
	 * What the browser's privacy signal means where consent is required, the
	 * project's (`consent_privacy_signal`, remote config's `consent.rule`):
	 * counted cookieless, or a no; undefined until the deployment says.
	 */
	readonly signal?: "count" | "refuse" | undefined;
}

/**
 * What a cookieless event leaves out where consent is required: what the
 * page reads of the device, which EU regulators count as access to it
 * (ePrivacy Art. 5(3); the EDPB's Guidelines 2/2023; the DSK's OH Digitale
 * Dienste ¶24): the screen, the viewport, the time zone, the user agent,
 * the language and the browser's client hints. The deployment hashes the
 * day by the project's time zone instead, and names the browser from the
 * request's own `User-Agent`.
 */
export const STRICT_PROPERTIES: readonly string[] = [
	"$screen_height",
	"$screen_width",
	"$viewport_height",
	"$viewport_width",
	"$timezone",
	"$timezone_offset",
	"$raw_user_agent",
	"$browser_language",
	"$browser_language_prefix",
	"$browser_hints",
];

/**
 * How a consent-handling client captures, from its policy, the visitor's
 * answer, and whether consent is required for them (undefined while
 * unknown). posthog-js's `cookieless_mode` without `consent`: `always` is
 * cookieless whatever the answer; `on_reject` is cookieless after a no, and
 * while unanswered with `optOutByDefault`, else captures nothing until the
 * visitor answers. With `consent`: a yes is full, the visitor's own no
 * captures nothing (unless `cookielessMode: "on_reject"` asks for cookieless
 * after it), a no that is only their browser's signal (`signalOnly`) is
 * cookieless, unless the project takes it as a no where consent is required
 * (`policy.signal`), which waits to hear it there; and no answer yet
 * cookieless where consent is required and full where it is not.
 */
export function captureModeOf(
	policy: ConsentPolicy,
	choice: ConsentChoice,
	required: boolean | undefined,
	signalOnly = false,
): CaptureMode {
	if (policy.cookieless === "always") {
		return "cookieless";
	}
	if (choice === "granted") {
		return "full";
	}
	if (choice === "denied") {
		// The visitor's own no is counted no more, where Plovent asks: only posthog-js's `on_reject`
		// asks otherwise. Their browser's signal alone keeps nothing, asks nothing, and counts them,
		// unless the project takes it as a no where consent is required: until it says, nothing goes.
		if (policy.setting === undefined || policy.cookieless === "on_reject") return "cookieless";
		if (!signalOnly) return "off";
		if (required === false || policy.signal === "count") return "cookieless";
		return policy.signal === "refuse" && required ? "off" : "waiting";
	}
	if (policy.setting !== undefined) {
		return required === undefined ? "waiting" : required ? "cookieless" : "full";
	}
	return policy.optOutByDefault ? "cookieless" : "off";
}

export interface ConsentCookieOptions {
	/** The cookie jar: the page's `document` by default. */
	readonly jar?: CookieJar | undefined;
	/** The page's hostname, for the shared domain: `location.hostname` by default. */
	readonly hostname?: string | undefined;
	/** Share the cookie with the site's subdomains. Default: as the identity cookie, posthog-js's `cross_subdomain_cookie`. */
	readonly crossSubdomain?: boolean | undefined;
	/** Days the cookie lasts. Default 365, posthog-js's `cookie_expiration`. */
	readonly days?: number | undefined;
	/** Mark it `Secure`. Default: on an https page. */
	readonly secure?: boolean | undefined;
}

const pageDocument = (): CookieJar | undefined => {
	const document = (globalThis as { document?: { cookie?: unknown } }).document;
	return typeof document?.cookie === "string" ? (document as CookieJar) : undefined;
};

const pageLocation = (): { hostname?: string; protocol?: string } | undefined =>
	(globalThis as { location?: { hostname?: string; protocol?: string } }).location;

/**
 * The visitor's answer kept in a first-party cookie, as posthog-js keeps it
 * with `opt_out_capturing_persistence_type: 'cookie'`: `1` or `0` under the
 * consent key, `SameSite=Lax`, a year, `Secure` on https, and shared across
 * the site's subdomains as posthog-js's cookies are. A strictly necessary
 * cookie: it holds the answer and nothing else, and the site's own server
 * reads it on a page's first request, before any script runs.
 */
export function consentCookieStore(options: ConsentCookieOptions = {}): StorageLike {
	const jar = (): CookieJar | undefined => options.jar ?? pageDocument();
	const hostname = (): string => options.hostname ?? pageLocation()?.hostname ?? "";
	const domain = (cookies: CookieJar): string =>
		chooseCookieDomain(
			hostname(),
			options.crossSubdomain ?? isCrossDomainCookie(hostname()),
			cookies,
		);
	return {
		getItem: (key) => cookieValue(jar()?.cookie, key) ?? null,
		setItem: (key, value) => {
			const cookies = jar();
			if (!cookies) {
				throw new Error("No cookie jar to keep the answer in");
			}
			const days = options.days ?? 365;
			const expires = new Date(Date.now() + days * 86_400_000).toUTCString();
			const secure = options.secure ?? pageLocation()?.protocol === "https:";
			cookies.cookie = `${key}=${encodeURIComponent(value)}; expires=${expires}; SameSite=Lax; path=/${domain(cookies)}${secure ? "; secure" : ""}`;
		},
		removeItem: (key) => {
			const cookies = jar();
			if (!cookies || cookieValue(cookies.cookie, key) === undefined) {
				return;
			}
			cookies.cookie = `${key}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax; path=/${domain(cookies)}`;
		},
	};
}

/**
 * The deployment's word on consent for this visitor, from remote config's
 * `consent`: whether they must be asked, by their country; what their
 * browser's privacy signal means where they must be, the project's rule's
 * `signal`, counted where a deployment from before says none; and the ad
 * platforms to ask about (`partners`), where it says the project sends to
 * any (`advertising`): none where a deployment from before says nothing.
 * And which way the project counts before an answer (`beforeAnswer`):
 * `hash`, as PostHog's cookieless mode does, where the page sends what it
 * read of the device; anything else, a deployment from before among it, as
 * by country, where it sends none of it.
 */
export function remoteConsentOf(config: unknown):
	| {
			required: boolean;
			country: string | null;
			signal: "count" | "refuse";
			partners: string[];
			adOptOut: boolean;
			visit: boolean;
			count: "hash" | "cookie" | "pages" | "none" | undefined;
			beforeAnswer: "hash" | "by_country" | undefined;
	  }
	| undefined {
	if (typeof config !== "object" || config === null) {
		return undefined;
	}
	const consent = (config as { consent?: unknown }).consent;
	if (typeof consent !== "object" || consent === null) {
		return undefined;
	}
	const {
		required,
		country,
		rule,
		advertising,
		advertising_partners,
		advertising_opt_out,
		visit,
		count,
		before_answer,
	} = consent as {
		required?: unknown;
		country?: unknown;
		rule?: { signal?: unknown } | null;
		advertising?: unknown;
		advertising_partners?: unknown;
		advertising_opt_out?: unknown;
		visit?: unknown;
		count?: unknown;
		before_answer?: unknown;
	};
	if (typeof required !== "boolean") {
		return undefined;
	}
	return {
		required,
		country: typeof country === "string" && /^[A-Z]{2}$/.test(country) ? country : null,
		signal: rule?.signal === "refuse" ? "refuse" : "count",
		// Names a sentence can hold: a few, each short.
		partners:
			advertising === true && Array.isArray(advertising_partners)
				? advertising_partners
						.filter(
							(name): name is string =>
								typeof name === "string" && name.trim() !== "" && name.length <= 60,
						)
						.slice(0, 8)
				: [],
		adOptOut: advertising === true && advertising_opt_out === true,
		visit: visit === true,
		count:
			count === "hash" || count === "cookie" || count === "pages" || count === "none"
				? count
				: undefined,
		beforeAnswer:
			before_answer === "hash" || before_answer === "by_country" ? before_answer : undefined,
	};
}

/**
 * The page's host, user agent and time zone: what the deployment hashes a
 * cookieless visitor by. With `readsNoDevice`, where consent is asked and
 * not yet given, the host alone: nothing is read of the device, and the
 * deployment takes the user agent from the request.
 */
export function cookielessContext(
	navigator: BrowserNavigator | undefined,
	readsNoDevice = false,
): Record<string, string> {
	const context: Record<string, string> = {};
	try {
		const host = (globalThis as { location?: { host?: string } }).location?.host;
		if (host) context.$host = host;
	} catch {
		// No page, no host.
	}
	if (readsNoDevice) return context;
	try {
		const userAgent = navigator?.userAgent;
		if (userAgent) {
			context.$raw_user_agent =
				userAgent.length > 1000 ? `${userAgent.substring(0, 997)}...` : userAgent;
		}
	} catch {
		// The deployment falls back to the request's User-Agent.
	}
	try {
		const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
		if (timezone) context.$timezone = timezone;
	} catch {
		// The deployment falls back to the project's time zone.
	}
	return context;
}
