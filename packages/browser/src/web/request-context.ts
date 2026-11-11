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
 */

import { CAMPAIGN_PARAMS } from "./event-properties.ts";
import { stripEmptyProperties } from "./helpers.ts";
import { getQueryParam } from "./request-utils.ts";
import {
	detectBrowser,
	detectBrowserVersion,
	detectDevice,
	detectDeviceType,
	detectOS,
} from "./user-agent.ts";
import { detectWebviewApp } from "./webview-app.ts";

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
	const userAgent = page.userAgent ?? "";
	if (userAgent) {
		const [os, osVersion] = detectOS(userAgent);
		const [webviewApp, webviewAppVersion] = detectWebviewApp(userAgent);
		Object.assign(
			properties,
			stripEmptyProperties({
				$os: os,
				$os_version: osVersion,
				$browser: detectBrowser(userAgent, undefined),
				$webview_app: webviewApp,
				$webview_app_version: webviewAppVersion,
				$device: detectDevice(userAgent),
				$device_type: detectDeviceType(userAgent),
			}),
		);
		const version = detectBrowserVersion(userAgent, undefined);
		if (version !== null) properties.$browser_version = version;
		properties.$raw_user_agent =
			userAgent.length > 1000 ? `${userAgent.substring(0, 997)}...` : userAgent;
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
