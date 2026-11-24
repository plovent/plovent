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
import {
	BEACON_MAX_BYTES,
	languageOf,
	oneSite,
	pageViewProperties,
	readBeacon,
	userAgentProperties,
} from "../../src/web/request-context.ts";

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
			const page = getEventProperties();
			const fromPage = {
				...page,
				// The browser, system and device, as the deployment names a page's events.
				...userAgentProperties(page.$raw_user_agent, page.$browser_hints ?? {}, {
					width: page.$screen_width,
					height: page.$screen_height,
				}),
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

	// Each repeats a name one of the parser's patterns starts again from: read whole, a
	// quarter of a million characters took seconds of the site's own Worker.
	it.each([
		["iPad", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "],
		["watch", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 "],
		["kfa)", "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 Chrome/120.0.0.0 "],
	])(
		"names a user agent longer than a page sends one from its cut, in no time: %s a quarter of a million characters over",
		(name, start) => {
			const long = start + name.repeat(250_000 / name.length);
			expect(long.length).toBeGreaterThan(250_000);
			const started = performance.now();
			const named = pageViewProperties({ url: URL_WITH_CAMPAIGN, userAgent: long });
			expect(performance.now() - started).toBeLessThan(100);
			// As posthog-js cuts one, and the deployment reads one: its first 997 and `...`.
			const cut = `${long.substring(0, 997)}...`;
			expect(named.$raw_user_agent).toBe(cut);
			expect(named).toEqual(pageViewProperties({ url: URL_WITH_CAMPAIGN, userAgent: cut }));
			expect(named.$os).toBeDefined();
		},
	);

	it("leaves a user agent a browser sends as it is, to its thousandth character", () => {
		for (const userAgent of [CHROME_MAC, IPHONE_INSTAGRAM, "x".repeat(1_000)]) {
			const named = pageViewProperties({ url: URL_WITH_CAMPAIGN, userAgent });
			expect(named.$raw_user_agent).toBe(userAgent);
			expect(named).toMatchObject(userAgentProperties(userAgent));
		}
		expect(
			pageViewProperties({ url: URL_WITH_CAMPAIGN, userAgent: "x".repeat(1_001) }).$raw_user_agent,
		).toBe(`${"x".repeat(997)}...`);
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

describe("a page's beacon, as the server that records it reads it", () => {
	const sent = (body: Record<string, unknown>) => JSON.stringify(body);

	it("reads the page, its referrer, title, time zone, measures and the project it names", () => {
		const view = readBeacon(
			sent({
				k: "phc_shop",
				u: URL_WITH_CAMPAIGN,
				r: GOOGLE_REFERRER,
				t: "Pricing",
				z: "America/Argentina/Buenos_Aires",
				s: [1440, 900],
				v: [1280, 720],
				c: "a2VwdF9ieV90aGVfYmVhY29u",
			}),
		);
		expect(view).toEqual({
			event: undefined,
			properties: {},
			id: undefined,
			token: "phc_shop",
			url: new URL(URL_WITH_CAMPAIGN),
			referrer: GOOGLE_REFERRER,
			title: "Pricing",
			timezone: "America/Argentina/Buenos_Aires",
			measured: {
				$screen_width: 1440,
				$screen_height: 900,
				$viewport_width: 1280,
				$viewport_height: 720,
			},
			countId: "a2VwdF9ieV90aGVfYmVhY29u",
		});
	});

	it("names no project for a beacon that names none, and leaves out what is not what it should be", () => {
		const view = readBeacon(
			sent({
				k: "has space",
				u: "https://shop.example.com/",
				r: 7,
				t: "x".repeat(2000),
				z: "<script>",
				s: [0, -3],
				v: ["1280", 1.5],
				c: "not an id; Path=/",
			}),
		);
		expect(view).toMatchObject({
			countId: undefined,
			token: undefined,
			referrer: "",
			timezone: undefined,
			measured: {},
		});
		expect(view?.title).toHaveLength(1000);
		expect(readBeacon(sent({ u: "https://shop.example.com/" }))?.token).toBeUndefined();
	});

	it("is no beacon whose page is no http or https URL, or that is no JSON object", () => {
		for (const text of [
			"",
			"null",
			"[]",
			"not json",
			sent({}),
			sent({ u: 3 }),
			sent({ u: "not a url" }),
			sent({ u: "javascript:alert(1)" }),
			sent({ u: "file:///etc/passwd" }),
		]) {
			expect(readBeacon(text)).toBeUndefined();
		}
		expect(BEACON_MAX_BYTES).toBe(16_384);
	});

	it("reads an event of the site's own: its name, its plain properties under names of the site's own, and its id", () => {
		const view = readBeacon(
			sent({
				e: "signup",
				p: {
					plan: "pro",
					seats: 3,
					trial: false,
					coupon: null,
					$set: { email: "a@b.example" },
					$current_url: "https://elsewhere.example/",
					nested: { a: 1 },
					list: [1, 2],
					[`k${"x".repeat(200)}`]: "too long a name",
				},
				i: "0192F0C4-7A1B-4C3D-8E9F-A0B1C2D3E4F5",
				u: "https://shop.example.com/pricing",
			}),
		);
		expect(view).toMatchObject({
			event: "signup",
			properties: { plan: "pro", seats: 3, trial: false, coupon: null },
			id: "0192f0c4-7a1b-4c3d-8e9f-a0b1c2d3e4f5",
		});
		expect(Object.keys(view?.properties ?? {})).toEqual(["plan", "seats", "trial", "coupon"]);
	});

	it("reads a view's properties as none, and an id that is no UUID as none", () => {
		const view = readBeacon(
			sent({ p: { plan: "pro" }, i: "not-a-uuid", u: "https://shop.example.com/" }),
		);
		expect(view).toMatchObject({ event: undefined, properties: {}, id: undefined });
		expect(
			readBeacon(sent({ e: "signup", p: "plan=pro", u: "https://shop.example.com/" }))?.properties,
		).toEqual({});
	});

	it("is no beacon whose event has a name the site's own may not: empty, too long, the deployment's, or none", () => {
		for (const e of ["", "$pageview", "$identify", "$exception", "x".repeat(201), 7, null, {}]) {
			expect(readBeacon(sent({ e, u: "https://shop.example.com/" }))).toBeUndefined();
		}
		expect(
			readBeacon(sent({ e: "x".repeat(200), u: "https://shop.example.com/" }))?.event,
		).toHaveLength(200);
	});

	it("holds a page and where it reported to to one site: the same host, but for www.", () => {
		expect(oneSite("shop.example.com", "shop.example.com")).toBe(true);
		expect(oneSite("www.shop.example.com", "shop.example.com")).toBe(true);
		expect(oneSite("Shop.Example.com", "www.shop.example.com")).toBe(true);
		expect(oneSite("blog.shop.example.com", "shop.example.com")).toBe(false);
		expect(oneSite("shop.example.com:8443", "shop.example.com")).toBe(false);
		expect(oneSite("evil.example", "shop.example.com")).toBe(false);
	});
});
