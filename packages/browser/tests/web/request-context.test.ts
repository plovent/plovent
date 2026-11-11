// @vitest-environment jsdom
/**
 * A page view's properties from its request (`pageViewProperties`), for a
 * server that records page views itself: the same names and values the web
 * context sends from the page, for the same page, referrer and browser.
 */

import {
	getCampaignParams,
	getEventProperties,
	getReferrerInfo,
	getSearchInfo,
} from "../../src/web/event-properties.ts";
import { globals } from "../../src/web/globals.ts";
import { languageOf, pageViewProperties } from "../../src/web/request-context.ts";

const CHROME_MAC =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE_INSTAGRAM =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 345.0.5.20.92 (iPhone14,5; iOS 18_1; en_US; en; scale=3.00; 1170x2532; 123456789)";
const URL_WITH_CAMPAIGN =
	"https://shop.example.com/pricing?utm_source=newsletter&utm_campaign=autumn&gclid=abc123&ref=x";
const GOOGLE_REFERRER = "https://www.google.com/search?q=cloudflare+analytics";

/** The page the web context reads, as a browser would give it. */
function onPage(url: string, referrer: string, userAgent: string): void {
	const parsed = new URL(url);
	vi.spyOn(globals, "userAgent", "get").mockReturnValue(userAgent);
	vi.spyOn(globals, "navigator", "get").mockReturnValue({
		userAgent,
		vendor: "",
		language: "de-DE",
	} as unknown as Navigator);
	vi.spyOn(globals, "location", "get").mockReturnValue({
		href: parsed.href,
		host: parsed.host,
		pathname: parsed.pathname,
	} as Location);
	const real = document;
	vi.spyOn(globals, "document", "get").mockReturnValue({
		URL: parsed.href,
		referrer,
		cookie: "",
		createElement: (tag: string) => real.createElement(tag),
	} as unknown as Document);
	// No screen to tell a device by but its user agent, as on a server.
	vi.spyOn(globals, "window", "get").mockReturnValue(undefined);
}

describe("a page view's properties from its request", () => {
	afterEach(() => vi.restoreAllMocks());

	it("names the page, browser, system and device as the web context does", () => {
		for (const userAgent of [CHROME_MAC, IPHONE_INSTAGRAM]) {
			onPage(URL_WITH_CAMPAIGN, GOOGLE_REFERRER, userAgent);
			const fromPage = {
				...getEventProperties(),
				...getCampaignParams(undefined, false, undefined, false),
				...getSearchInfo(),
				...getReferrerInfo(),
			};
			const fromRequest = pageViewProperties({
				url: URL_WITH_CAMPAIGN,
				referrer: GOOGLE_REFERRER,
				userAgent,
				acceptLanguage: "de-DE,de;q=0.9,en;q=0.8",
			});
			for (const key of [
				"$os",
				"$os_version",
				"$browser",
				"$browser_version",
				"$webview_app",
				"$webview_app_version",
				"$device",
				"$device_type",
				"$raw_user_agent",
				"$current_url",
				"$host",
				"$pathname",
				"$browser_language",
				"$browser_language_prefix",
				"utm_source",
				"utm_campaign",
				"gclid",
				"$search_engine",
				"ph_keyword",
				"$referrer",
				"$referring_domain",
			]) {
				// A null the client leaves out of the event as it serializes it, as the server does.
				expect({ key, value: fromRequest[key] }).toEqual({
					key,
					value: fromPage[key] ?? undefined,
				});
			}
		}
	});

	it("says $direct where there is no referrer, and carries only the campaign parameters given", () => {
		const properties = pageViewProperties({ url: "https://example.com/a?utm_medium=email" });
		expect(properties).toMatchObject({
			$current_url: "https://example.com/a?utm_medium=email",
			$host: "example.com",
			$pathname: "/a",
			$referrer: "$direct",
			$referring_domain: "$direct",
			utm_medium: "email",
		});
		expect(properties).not.toHaveProperty("utm_source");
		expect(properties).not.toHaveProperty("$browser");
		expect(properties).not.toHaveProperty("title");
	});

	it("carries the title and time zone where the server has them", () => {
		expect(
			pageViewProperties({
				url: "https://example.com/",
				title: "Pricing — Example",
				timezone: "Europe/Berlin",
			}),
		).toMatchObject({ title: "Pricing — Example", $timezone: "Europe/Berlin" });
	});

	it("is empty for a URL that is none, and a referrer that is no URL is direct", () => {
		expect(pageViewProperties({ url: "not a url" })).toEqual({});
		expect(
			pageViewProperties({ url: "https://example.com/", referrer: "android-app://x" }),
		).toMatchObject({ $referrer: "android-app://x", $referring_domain: "x" });
		expect(
			pageViewProperties({ url: "https://example.com/", referrer: "::nonsense" }),
		).toMatchObject({ $referrer: "::nonsense", $referring_domain: "$direct" });
	});

	it("reads the first language a browser asks for", () => {
		expect(languageOf("en-US,en;q=0.9")).toBe("en-US");
		expect(languageOf("fr;q=0.8")).toBe("fr");
		expect(languageOf("*")).toBeUndefined();
		expect(languageOf("")).toBeUndefined();
		expect(languageOf(null)).toBeUndefined();
	});
});
