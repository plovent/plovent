/**
 * A page view's properties, worked out from the page's request on a server
 * rather than from the page itself: for a site whose pages run no script,
 * whose server records each view (`@plovent/worker`'s `pageviews`). They are
 * the web context's own (`getEventProperties` and the tab's), named as it
 * names them, so a view recorded either way counts the same:
 *
 * - **The page:** `$current_url`, `$host`, `$pathname`, and its `title` where
 *   the server read it from the HTML.
 * - **Where the visitor came from:** `$referrer` and `$referring_domain`
 *   (`$direct` for neither), the URL's campaign parameters, and a search
 *   engine's keyword, as the tab's properties have them.
 * - **The browser, system and device**, from the user agent alone:
 *   `$browser`, `$browser_version`, `$os`, `$os_version`, `$device`,
 *   `$device_type`, an in-app browser's app, and `$raw_user_agent`.
 * - **The language** the browser asked for first (`Accept-Language`), and the
 *   time zone where the server placed the visitor.
 *
 * Left out, as only the page knows them: the screen and viewport, the
 * scroll, the previous page, and `navigator.vendor` and client hints, without
 * which a few browsers are told apart less well (desktop Brave reads as
 * Chrome). A cookie's click id (LinkedIn's `li_fat_id`) is not read either,
 * as the client reads none while capture is cookieless.
 *
 * And what a page's beacon (`@plovent/browser/beacon`) reports, read for the
 * server that records its views and the site's own events (`readBeacon`):
 * the site's own, or the deployment; the page's own screen, viewport and
 * time zone among it.
 */

import { CAMPAIGN_PARAMS } from "./event-properties.ts";
import { getQueryParam } from "./request-utils.ts";
import { userAgentProperties } from "./user-agent-properties.ts";

export {
	BROWSER_HINTS,
	type BrowserHints,
	USER_AGENT_PROPERTIES,
	userAgentProperties,
} from "./user-agent-properties.ts";

/** What a server knows of a page view from the page's request. */
export interface PageRequest {
	/** The page's URL, as requested. */
	readonly url: string;
	/** The `Referer` header, where the browser sent one. */
	readonly referrer?: string | null | undefined;
	/** The `User-Agent` header. */
	readonly userAgent?: string | null | undefined;
	/** The `Accept-Language` header. */
	readonly acceptLanguage?: string | null | undefined;
	/** The visitor's time zone, where the server placed them (Cloudflare's `request.cf.timezone`). */
	readonly timezone?: string | null | undefined;
	/** The page's title, where its HTML was read. */
	readonly title?: string | null | undefined;
}

const DIRECT = "$direct";

/**
 * A request's user agent, no more of it than a page sends as its
 * `$raw_user_agent`: whole up to 1,000 characters, else its first 997 and
 * `...`, as posthog-js cuts one and the deployment reads one. A browser's is
 * a few hundred; a request's is whatever its sender cared to send, and the
 * patterns that name a browser start again at each name they find in it: its
 * length squared, seconds of a site's own Worker for a hundred thousand.
 */
const cutUserAgent = (userAgent: string): string =>
	userAgent.length > 1000 ? `${userAgent.substring(0, 997)}...` : userAgent;

/**
 * The search engines whose referrers name a keyword, as the web context reads
 * them (`getSearchEngine`), its unescaped dots kept so both match the same.
 */
const SEARCH_ENGINES: ReadonlyArray<readonly [RegExp, string]> = [
	[/^https?:\/\/(.*)google.([^/?]*)/u, "google"],
	[/^https?:\/\/(.*)bing.com/u, "bing"],
	[/^https?:\/\/(.*)yahoo.com/u, "yahoo"],
	[/^https?:\/\/(.*)duckduckgo.com/u, "duckduckgo"],
];

/** The first language a browser asks for, as `navigator.language` names it: `en-US` of `en-US,en;q=0.9`. */
export function languageOf(acceptLanguage: string | null | undefined): string | undefined {
	const first = acceptLanguage?.split(",")[0]?.split(";")[0]?.trim();
	return first && first !== "*" ? first : undefined;
}

/** A referrer's host, or `$direct` for none, or one that is no URL. */
function referringDomainOf(referrer: string): string {
	if (!referrer) return DIRECT;
	try {
		return new URL(referrer).host || DIRECT;
	} catch {
		return DIRECT;
	}
}

/** A search engine's name and keyword, where the referrer is one (`getSearchInfo`). */
function searchInfoOf(referrer: string): Record<string, string> {
	const engine = SEARCH_ENGINES.find(([pattern]) => pattern.test(referrer))?.[1];
	if (!engine) return {};
	const keyword = getQueryParam(referrer, engine === "yahoo" ? "p" : "q");
	return keyword ? { $search_engine: engine, ph_keyword: keyword } : { $search_engine: engine };
}

/** A page view's properties from its request: empty for a URL that is none. */
export function pageViewProperties(page: PageRequest): Record<string, unknown> {
	let url: URL;
	try {
		url = new URL(page.url);
	} catch {
		return {};
	}
	const properties: Record<string, unknown> = {};
	// Named from its cut, never the header whole.
	const userAgent = cutUserAgent(page.userAgent ?? "");
	if (userAgent) {
		Object.assign(properties, userAgentProperties(userAgent));
		properties.$raw_user_agent = userAgent;
	}
	if (page.timezone) properties.$timezone = page.timezone;
	properties.$current_url = url.href;
	properties.$host = url.host;
	properties.$pathname = url.pathname;
	const language = languageOf(page.acceptLanguage);
	if (language) {
		properties.$browser_language = language;
		properties.$browser_language_prefix = language.split("-")[0];
	}
	for (const name of CAMPAIGN_PARAMS) {
		const value = getQueryParam(url.href, name);
		if (value) properties[name] = value;
	}
	const referrer = page.referrer ?? "";
	Object.assign(properties, searchInfoOf(referrer), {
		$referrer: referrer || DIRECT,
		$referring_domain: referringDomainOf(referrer),
	});
	if (typeof page.title === "string") properties.title = page.title;
	return properties;
}

/** The most of a page's beacon a server reads: its page's URL, referrer, title and an event's properties are no more. */
export const BEACON_MAX_BYTES = 16_384;

/** The longest title a beacon's view keeps. */
const TITLE_MAX = 1000;

/** A page's view, or an event of its own, as its beacon reports it (`@plovent/browser/beacon`), read by the server that records it. */
export interface BeaconView {
	/** The site's own event the beacon reports: undefined for the page's view, a `$pageview`. */
	readonly event: string | undefined;
	/**
	 * The event's properties, as the page named them: strings, finite
	 * numbers, booleans and null; none whose name starts with `$`, which are
	 * the deployment's. Empty for a view.
	 */
	readonly properties: Readonly<Record<string, string | number | boolean | null>>;
	/** The beacon's own id for what it sent, the same in a retry of it: the event's uuid. */
	readonly id: string | undefined;
	/**
	 * The project's token, where the beacon names one (its script tag's
	 * `data-token`): what a server taking several projects' views goes by. A
	 * site's own server records its own project's.
	 */
	readonly token: string | undefined;
	/** The page's URL: http or https. */
	readonly url: URL;
	/** The page's referrer, `document.referrer`: empty for none. */
	readonly referrer: string;
	/** The page's title, `document.title`. */
	readonly title: string | undefined;
	/** The browser's time zone, as the browser library's `$timezone` names it. */
	readonly timezone: string | undefined;
	/** What only the page measures: its screen and viewport, as the web context names them. */
	readonly measured: Readonly<Record<string, number>>;
	/**
	 * The id the visitor's count cookie holds (API.md §5.46), where the
	 * beacon sent one: 16 to 64 of base64url's letters. What the server
	 * counts them by where it counts them so, and leaves unread elsewhere.
	 */
	readonly countId: string | undefined;
}

/** A screen's or viewport's side in CSS pixels, where it is one. */
const side = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isInteger(value) && value > 0 && value < 100_000
		? value
		: undefined;

/** A project token, as a beacon may carry one: printable ASCII, no space, short. */
const TOKEN = /^[\x21-\x7e]{1,200}$/u;

/** An IANA time zone's name, as `Intl` gives one: `Europe/Paris`, `America/Argentina/Buenos_Aires`, `UTC`. */
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/u;

/** A count cookie's id, as the browser library and the beacon keep one: base64url's letters. */
const COUNT_ID = /^[A-Za-z0-9_-]{16,64}$/u;

/** An event's id, as a beacon sends one: a UUID, read in lower case. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The longest name a site's own event, or one of its properties, may have. */
const NAME_MAX = 200;

/** A site's own event's name: not empty, not too long, and not the deployment's (`$`). */
const ownName = (name: unknown): name is string =>
	typeof name === "string" && name !== "" && name.length <= NAME_MAX && !name.startsWith("$");

/** An event's properties as a beacon names them, kept where each is a plain value under a name of the site's own. */
function ownProperties(value: unknown): Record<string, string | number | boolean | null> {
	const kept: Record<string, string | number | boolean | null> = {};
	if (typeof value !== "object" || value === null || Array.isArray(value)) return kept;
	for (const [name, property] of Object.entries(value)) {
		if (!ownName(name)) continue;
		if (
			property === null ||
			typeof property === "string" ||
			typeof property === "boolean" ||
			(typeof property === "number" && Number.isFinite(property))
		) {
			kept[name] = property;
		}
	}
	return kept;
}

/**
 * A beacon's body, as `pageviewBeacon` sends it, read: undefined for one
 * that is no beacon's, whose page is no http or https URL, or whose event
 * has a name no site's own event may have (empty, longer than 200, or
 * starting with `$`, which are the deployment's). What else it says that is
 * not what it should be is left out: an id that is no UUID, and a property
 * whose name starts with `$` or that is not a string, finite number,
 * boolean or null.
 */
export function readBeacon(text: string): BeaconView | undefined {
	let body: Record<string, unknown>;
	let url: URL;
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		body = parsed as Record<string, unknown>;
		if (typeof body.u !== "string") return undefined;
		url = new URL(body.u);
	} catch {
		return undefined;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
	if (body.e !== undefined && !ownName(body.e)) return undefined;
	const event = body.e as string | undefined;
	const id = typeof body.i === "string" ? body.i.toLowerCase() : undefined;
	const measured: Record<string, number> = {};
	const [screenWidth, screenHeight] = Array.isArray(body.s) ? (body.s as unknown[]) : [];
	const [viewportWidth, viewportHeight] = Array.isArray(body.v) ? (body.v as unknown[]) : [];
	for (const [name, value] of [
		["$screen_width", screenWidth],
		["$screen_height", screenHeight],
		["$viewport_width", viewportWidth],
		["$viewport_height", viewportHeight],
	] as const) {
		const measure = side(value);
		if (measure !== undefined) measured[name] = measure;
	}
	return {
		event,
		properties: event === undefined ? {} : ownProperties(body.p),
		id: id !== undefined && UUID.test(id) ? id : undefined,
		token: typeof body.k === "string" && TOKEN.test(body.k) ? body.k : undefined,
		url,
		referrer: typeof body.r === "string" ? body.r : "",
		title: typeof body.t === "string" ? body.t.slice(0, TITLE_MAX) : undefined,
		timezone: typeof body.z === "string" && TIME_ZONE.test(body.z) ? body.z : undefined,
		measured,
		countId: typeof body.c === "string" && COUNT_ID.test(body.c) ? body.c : undefined,
	};
}

/**
 * Whether two hosts are one site's: the same, or the same but for one's
 * `www.`. A beacon's page and where it reported to, or the page that sent it
 * (`Origin`), are held to it.
 */
export function oneSite(host: string, other: string): boolean {
	const bare = (name: string) => name.toLowerCase().replace(/^www\./u, "");
	return bare(host) === bare(other);
}
