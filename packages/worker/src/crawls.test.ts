/**
 * What a search crawler was answered and the pages not found a person
 * asked for, counted beside the pages served (`crawls`, API.md §5.49): the
 * readers of a response's headers and a page's tags, and what `handle` and
 * `serveForAgents` send the deployment, here without `HTMLRewriter`, so of
 * an HTML page its headers alone. The page's own tags read as it streams
 * are workerd's: test/handle.test.ts.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	canonicalOf,
	crawlRead,
	headerNoindex,
	linkCanonical,
	metaNoindex,
	placeOf,
	redirectOf,
	referrerOf,
} from "./crawls.ts";
import {
	forgetConsentRequirements,
	handle,
	serveForAgents,
	settle,
	type WorkerOptions,
} from "./index.ts";

const BASE = new URL("https://shop.example.com/pricing?ref=x");
const GOOGLEBOT =
	"Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const CHROME =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const PAGE = "<!doctype html><html><head><title>Pricing</title></head><body>hi</body></html>";

afterEach(() => {
	forgetConsentRequirements();
	vi.restoreAllMocks();
});

describe("what a crawl's answer says", () => {
	it("names a place by its path on the site's host, else by its host, never a query", () => {
		expect(placeOf("/plans?a=1#b", BASE)).toBe("/plans");
		expect(placeOf("https://SHOP.example.com/x", BASE)).toBe("/x");
		expect(placeOf("https://www.example.com/x?y", BASE)).toBe("www.example.com");
		expect(placeOf("mailto:a@example.com", BASE)).toBeNull();
		expect(placeOf("http://[", BASE)).toBeNull();
	});

	it("reads a redirect's Location only of a 3xx", () => {
		const moved = (status: number, location: string) =>
			new Response(null, { status, headers: { location } });
		expect(redirectOf(moved(301, "/plans"), BASE)).toBe("/plans");
		expect(redirectOf(moved(308, "https://www.example.com/pricing"), BASE)).toBe("www.example.com");
		expect(
			redirectOf(new Response(null, { status: 404, headers: { location: "/x" } }), BASE),
		).toBeNull();
	});

	it("reads noindex from X-Robots-Tag as Google does: unscoped, or scoped to the crawler", () => {
		expect(headerNoindex("noindex", "googlebot")).toBe(true);
		expect(headerNoindex("none", null)).toBe(true);
		expect(headerNoindex("noarchive, nofollow", "googlebot")).toBe(false);
		expect(headerNoindex("googlebot: noindex, nofollow", "googlebot")).toBe(true);
		expect(headerNoindex("bingbot: noindex", "googlebot")).toBe(false);
		expect(headerNoindex("unavailable_after: 25 Jun 2010 15:00:00 PST, noindex", "googlebot")).toBe(
			true,
		);
		expect(headerNoindex(null, "googlebot")).toBe(false);
	});

	it("reads noindex from a robots meta tag, or the crawler's own", () => {
		expect(metaNoindex("robots", "noindex, nofollow", "googlebot")).toBe(true);
		expect(metaNoindex("GoogleBot", "NONE", "googlebot")).toBe(true);
		expect(metaNoindex("bingbot", "noindex", "googlebot")).toBe(false);
		expect(metaNoindex("robots", "max-snippet:-1", "googlebot")).toBe(false);
		expect(metaNoindex("description", "noindex", null)).toBe(false);
	});

	it("says a canonical is the page's own, another path, or another host", () => {
		expect(canonicalOf("https://shop.example.com/pricing", BASE)).toBe("self");
		expect(canonicalOf("/pricing?ref=y", BASE)).toBe("self");
		expect(canonicalOf("/pricing/", BASE)).toBe("/pricing/");
		expect(canonicalOf("https://www.example.com/pricing", BASE)).toBe("www.example.com");
		expect(linkCanonical('<https://shop.example.com/pricing>; rel="canonical"', BASE)).toBe("self");
		expect(linkCanonical('</a.pdf>; rel="alternate", </plans>; rel=canonical', BASE)).toBe(
			"/plans",
		);
		expect(linkCanonical('</a>; rel="alternate"', BASE)).toBeNull();
	});

	it("without HTMLRewriter, gives what the status and headers say, the response as it was", async () => {
		const response = new Response(PAGE, {
			headers: { "content-type": "text/html", "x-robots-tag": "noindex" },
		});
		const read = crawlRead(response, BASE, "googlebot", true);
		expect(read.response).toBe(response);
		expect(await read.facts).toEqual({
			status: 200,
			redirect: null,
			noindex: true,
			canonical: null,
		});
	});

	it("says where a missing page's link was: the site's own path, else the other site's host", () => {
		const same = (one: string, other: string) =>
			one.replace(/^www\./, "") === other.replace(/^www\./, "");
		expect(referrerOf("https://www.shop.example.com/blog?x=1", BASE, same)).toBe("/blog");
		expect(referrerOf("https://news.example.org/a/b", BASE, same)).toBe("news.example.org");
		expect(referrerOf(null, BASE, same)).toBeNull();
		expect(referrerOf("android-app://com.google", BASE, same)).toBeNull();
	});
});

/** The deployment: what it was sent. */
function deployment() {
	const sent: Request[] = [];
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		sent.push(new Request(input, init));
		return new Response(null, { status: 204 });
	}) as typeof globalThis.fetch;
	const counts = async () =>
		Promise.all(
			sent
				.filter((one) => new URL(one.url).pathname === "/posthog/served")
				.map(async (one) => (await one.json()) as Record<string, unknown>),
		);
	return { fetch, counts };
}

const quiet: Partial<WorkerOptions> = {
	bootstrap: false,
	serverTiming: false,
	tracing: null,
	consent: { ask: "none" },
};

const options = (token: string, fetch: typeof globalThis.fetch): WorkerOptions => ({
	projectToken: token,
	host: "https://plovent.example.com",
	fetch,
	...quiet,
});

const request = (
	url: string,
	userAgent: string,
	headers: Record<string, string> = {},
	method = "GET",
) =>
	new Request(url, {
		method,
		headers: {
			accept: "text/html,application/xhtml+xml",
			"user-agent": userAgent,
			"accept-language": "en-GB",
			...headers,
		},
	});

const html = (status = 200, headers: Record<string, string> = {}) =>
	new Response(PAGE, { status, headers: { "content-type": "text/html", ...headers } });

describe("a search crawl, counted at the deployment", () => {
	it("sends its status, a redirect's target and what its headers say, for any response", async () => {
		const { fetch, counts } = deployment();
		const given = options("phc_crawls_any", fetch);
		await handle(
			request("https://shop.example.com/old", GOOGLEBOT),
			() =>
				new Response(null, {
					status: 301,
					headers: { location: "/new?x=1" },
				}),
			given,
		);
		await handle(request("https://shop.example.com/gone", GOOGLEBOT), () => html(404), given);
		await handle(
			request("https://shop.example.com/report.pdf", GOOGLEBOT),
			() =>
				new Response("%PDF", {
					headers: { "content-type": "application/pdf", "x-robots-tag": "googlebot: noindex" },
				}),
			given,
		);
		await settle();
		expect(await counts()).toEqual([
			{
				api_key: "phc_crawls_any",
				host: "shop.example.com",
				path: "/old",
				kind: "crawl",
				status: 301,
				redirect: "/new",
				noindex: null,
				canonical: null,
			},
			{
				api_key: "phc_crawls_any",
				host: "shop.example.com",
				path: "/gone",
				kind: "crawl",
				status: 404,
				redirect: null,
				noindex: null,
				canonical: null,
			},
			{
				api_key: "phc_crawls_any",
				host: "shop.example.com",
				path: "/report.pdf",
				kind: "crawl",
				status: 200,
				redirect: null,
				noindex: true,
				canonical: null,
			},
		]);
	});

	it("is counted once where the fetch handler is wrapped, by the wrapper, which sees every request", async () => {
		const { fetch, counts } = deployment();
		const given = options("phc_crawls_wrapped", fetch);
		const asked = request("https://shop.example.com/pricing", GOOGLEBOT);
		await serveForAgents(asked, (one) => handle(one, () => html(), given), given);
		await serveForAgents(
			request("https://shop.example.com/sitemap.xml", GOOGLEBOT),
			() => new Response("<urlset/>", { headers: { "content-type": "application/xml" } }),
			given,
		);
		await settle();
		const sent = await counts();
		expect(sent.filter((one) => one.kind === "crawl").map((one) => one.path)).toEqual([
			"/pricing",
			"/sitemap.xml",
		]);
	});

	it("counts nothing where `crawls` or `servedPages` is false, nor a person's page as a crawl", async () => {
		const { fetch, counts } = deployment();
		const given = options("phc_crawls_off", fetch);
		await handle(request("https://shop.example.com/a", GOOGLEBOT), () => html(), {
			...given,
			crawls: false,
		});
		await handle(request("https://shop.example.com/a", GOOGLEBOT), () => html(), {
			...given,
			servedPages: false,
		});
		await handle(
			request("https://shop.example.com/a", CHROME, { "sec-fetch-dest": "document" }),
			() => html(),
			given,
		);
		await settle();
		expect((await counts()).filter((one) => one.kind === "crawl")).toHaveLength(0);
	});

	it("serves the response whatever the deployment answers", async () => {
		const failing = (async () => {
			throw new Error("down");
		}) as typeof globalThis.fetch;
		const response = await handle(
			request("https://shop.example.com/a", GOOGLEBOT),
			() => html(),
			options("phc_crawls_down", failing),
		);
		await settle();
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(PAGE);
	});
});

describe("a page not found a person navigated to, counted at the deployment", () => {
	const person = (referer?: string) =>
		request("https://shop.example.com/old-pricing?utm=x", CHROME, {
			"sec-fetch-dest": "document",
			"sec-fetch-mode": "navigate",
			...(referer ? { referer } : {}),
		});

	it("sends its status and where the link was, a page of the site's own by its path", async () => {
		const { fetch, counts } = deployment();
		const given = options("phc_missing", fetch);
		await handle(person("https://shop.example.com/blog/post?x=1"), () => html(404), given);
		await handle(person("https://news.example.org/story"), () => html(410), given);
		await handle(person(), () => html(404), given);
		await settle();
		expect(await counts()).toEqual([
			{
				api_key: "phc_missing",
				host: "shop.example.com",
				path: "/old-pricing",
				kind: "missing",
				status: 404,
				referrer: "/blog/post",
			},
			{
				api_key: "phc_missing",
				host: "shop.example.com",
				path: "/old-pricing",
				kind: "missing",
				status: 410,
				referrer: "news.example.org",
			},
			{
				api_key: "phc_missing",
				host: "shop.example.com",
				path: "/old-pricing",
				kind: "missing",
				status: 404,
			},
		]);
	});

	it("is no bot's, no prefetch's, no fetch's and no other status's, and nothing where `crawls` is false", async () => {
		const { fetch, counts } = deployment();
		const given = options("phc_missing_not", fetch);
		await handle(
			request("https://shop.example.com/x", "curl/8.7.1", { "sec-fetch-dest": "document" }),
			() => html(404),
			given,
		);
		await handle(
			request("https://shop.example.com/x", CHROME, {
				"sec-fetch-dest": "document",
				"sec-purpose": "prefetch",
			}),
			() => html(404),
			given,
		);
		await handle(
			request("https://shop.example.com/x", CHROME, { "sec-fetch-dest": "empty" }),
			() => html(404),
			given,
		);
		await handle(person(), () => html(500), given);
		await handle(person(), () => html(404), { ...given, crawls: false });
		await settle();
		expect(await counts()).toEqual([]);
	});
});
