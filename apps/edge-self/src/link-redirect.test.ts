/**
 * A campaign link followed on the deployment (API.md §5.71): the address a
 * key answers on, where it lands, and which requests are counted as clicks.
 * What ingest then makes of a click's marks is `@plovent/ingest`'s own test.
 */

import type { StoredLink } from "@plovent/library";
import type { WireEvent } from "@plovent/wire-posthog";
import { describe, expect, it, vi } from "vitest";
import { forAuthWorker } from "./app-page.ts";
import {
	clickOf,
	isPrefetch,
	type KeptLinks,
	LINK_CLICKS_A_MINUTE,
	LINK_KEPT_MS,
	LINK_MISSING_MS,
	type LinkDeps,
	LINKS_KEPT,
	landingOf,
	linkPathOf,
	linkRedirect,
} from "./link-redirect.ts";

const NOW = Date.parse("2026-12-12T09:00:00Z");
const CHROME =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

const link = (fields: Partial<StoredLink> = {}): StoredLink => ({
	id: "0192f3a0-0000-7000-8000-000000000001",
	key: "spring",
	url: "https://www.example.com/pricing",
	utm_source: "newsletter",
	utm_medium: "email",
	utm_campaign: "spring",
	utm_term: null,
	utm_content: null,
	note: null,
	archived: false,
	agent_made: false,
	created_at: NOW,
	created_by: "t",
	updated_at: NOW,
	updated_by: "t",
	...fields,
});

/** A deployment of two projects, `shop` its default, each with the links given. */
function deployment(
	links: Record<string, StoredLink[]> = { shop: [link()] },
	more: Partial<LinkDeps> = {},
) {
	const clicks: Array<{ project: string; click: WireEvent; country: string | null }> = [];
	const read: string[] = [];
	const behind: Promise<unknown>[] = [];
	let now = NOW;
	const kept: KeptLinks = new Map();
	const deps: LinkDeps = {
		project: (id) =>
			id === null || id === "shop"
				? { id: "shop", token: "phc_shop" }
				: id === "blog"
					? { id: "blog", token: "phc_blog" }
					: null,
		link: async (project, key) => {
			read.push(`${project}/${key}`);
			return links[project]?.find((one) => one.key === key) ?? null;
		},
		store: async (project, click, country) => {
			clicks.push({ project: project.id, click, country });
		},
		waitUntil: (promise) => void behind.push(promise),
		now: () => now,
		kept,
		...more,
	};
	const follow = async (
		path: string,
		init: { method?: string; headers?: Record<string, string>; address?: string | null } = {},
	) => {
		const request = new Request(`https://plovent.example.com${path}`, {
			method: init.method ?? "GET",
			headers: { "user-agent": CHROME, ...init.headers },
		});
		const response = await linkRedirect(
			request,
			linkPathOf(new URL(request.url).pathname) ?? null,
			deps,
			{
				country: "FR",
				address: init.address === undefined ? "203.0.113.9" : init.address,
			},
		);
		await Promise.all(behind.splice(0));
		return response;
	};
	return {
		follow,
		clicks,
		read,
		kept,
		later: (ms: number) => {
			now += ms;
		},
	};
}

describe("a link's address", () => {
	it("names a key, or a project and a key, and nothing else under /l/", () => {
		expect(linkPathOf("/l/spring")).toEqual({ project: null, key: "spring" });
		expect(linkPathOf("/l/blog/spring")).toEqual({ project: "blog", key: "spring" });
		expect(linkPathOf("/l/my%20site/a-b_9")).toEqual({ project: "my site", key: "a-b_9" });
		// A key typed in capitals is still its link's.
		expect(linkPathOf("/l/Spring")).toEqual({ project: null, key: "spring" });
		// Under /l/, but no key a link can have: answered 404 here, never passed on.
		for (const path of [
			"/l/",
			"/l/-spring",
			"/l/a/b/c",
			"/l//spring",
			"/l/spr ing",
			"/l/%E0%A4%A",
		]) {
			expect(linkPathOf(path), path).toBeNull();
		}
		// Not a link's address at all: someone else's to answer.
		for (const path of ["/l", "/", "/links", "/v0/links", "/posthog/l/spring", "/login"]) {
			expect(linkPathOf(path), path).toBeUndefined();
		}
	});

	it("is one the app would take for a route of its own, so it is answered before the app is", () => {
		const opened = new Request("https://plovent.example.com/l/spring", {
			headers: { "sec-fetch-dest": "document", accept: "text/html" },
		});
		expect(forAuthWorker(opened, "/l/spring")).toBe(true);
		expect(linkPathOf("/l/spring")).not.toBeUndefined();
	});
});

describe("where a link lands", () => {
	it("is its destination with its campaign tags and its key", () => {
		expect(landingOf(link(), new URLSearchParams())).toBe(
			"https://www.example.com/pricing?utm_source=newsletter&utm_medium=email&utm_campaign=spring&plv_l=spring",
		);
		// A link with no tags names itself alone.
		expect(
			landingOf(
				link({ utm_source: null, utm_medium: null, utm_campaign: null }),
				new URLSearchParams(),
			),
		).toBe("https://www.example.com/pricing?plv_l=spring");
	});

	it("leaves the destination's own query and fragment as they are: a tag it names wins over the link's", () => {
		const landing = new URL(
			landingOf(
				link({ url: "https://www.example.com/pricing?plan=pro&utm_source=partner#faq" }),
				new URLSearchParams(),
			),
		);
		expect(landing.hash).toBe("#faq");
		expect(Object.fromEntries(landing.searchParams)).toEqual({
			plan: "pro",
			utm_source: "partner",
			utm_medium: "email",
			utm_campaign: "spring",
			plv_l: "spring",
		});
	});

	it("passes on the request's own parameters where the result names none of them: the link's tags win, and `plv_l` is always the key", () => {
		const landing = new URL(
			landingOf(
				link(),
				new URLSearchParams(
					"utm_source=forged&utm_content=footer&ref=a&ref=b&plv_l=other&gclid=g1",
				),
			),
		);
		expect(landing.searchParams.get("utm_source")).toBe("newsletter");
		expect(landing.searchParams.get("utm_content")).toBe("footer");
		expect(landing.searchParams.getAll("ref")).toEqual(["a", "b"]);
		expect(landing.searchParams.get("gclid")).toBe("g1");
		expect(landing.searchParams.getAll("plv_l")).toEqual(["spring"]);
		expect(landing.origin + landing.pathname).toBe("https://www.example.com/pricing");
	});

	it("leaves the request's parameters out where they would make an address too long to follow", () => {
		const landing = landingOf(link(), new URLSearchParams({ note: "x".repeat(9_000) }));
		expect(landing).toBe(
			"https://www.example.com/pricing?utm_source=newsletter&utm_medium=email&utm_campaign=spring&plv_l=spring",
		);
	});
});

describe("a link followed on the deployment", () => {
	it("redirects to where it lands, kept by no cache, and stores one click of no one", async () => {
		const { follow, clicks } = deployment();
		const response = await follow("/l/spring?ref=mail", {
			headers: { referer: "https://news.example.org/item?id=7" },
		});
		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe(
			"https://www.example.com/pricing?utm_source=newsletter&utm_medium=email&utm_campaign=spring&ref=mail&plv_l=spring",
		);
		expect(response.headers.get("cache-control")).toBe("no-store");
		// Nothing of its own on how the landing page is told where the visitor came from.
		expect(response.headers.get("referrer-policy")).toBeNull();
		expect(clicks).toHaveLength(1);
		const [{ project, click, country } = {} as (typeof clicks)[number]] = clicks;
		expect(project).toBe("shop");
		expect(country).toBe("FR");
		expect(click.event).toBe("$link_click");
		expect(click.distinct_id).toMatch(/^cookieless_unlinked_[0-9a-f-]{36}$/u);
		expect(click.timestamp).toBe("2026-12-12T09:00:00.000Z");
		expect(click.properties).toEqual({
			$lib: "plovent-links",
			$link_id: "0192f3a0-0000-7000-8000-000000000001",
			$link_key: "spring",
			$link_host: "plovent.example.com",
			$link_url: "https://www.example.com/pricing",
			$referring_domain: "news.example.org",
			$process_person_profile: false,
			$cookieless_unlinked: true,
			utm_source: "newsletter",
			utm_medium: "email",
			utm_campaign: "spring",
		});
		// Nothing of who followed it: no address, user agent, session, device or page.
		for (const absent of ["$ip", "$raw_user_agent", "$session_id", "$device_id", "$current_url"]) {
			expect(click.properties).not.toHaveProperty(absent);
		}
	});

	it("gives each click an id of its own, and says `$direct` where it was followed from nowhere", async () => {
		const { follow, clicks } = deployment();
		await follow("/l/spring");
		await follow("/l/spring", { headers: { referer: "not a url" } });
		expect(clicks.map(({ click }) => click.properties?.$referring_domain)).toEqual([
			"$direct",
			"$direct",
		]);
		expect(clicks[0]?.click.distinct_id).not.toBe(clicks[1]?.click.distinct_id);
	});

	it("answers for the project its address names, the deployment's default where it names none", async () => {
		const { follow, clicks } = deployment({
			shop: [link()],
			blog: [link({ key: "essay", url: "https://blog.example.com/essay" })],
		});
		expect((await follow("/l/blog/essay")).headers.get("location")).toContain(
			"https://blog.example.com/essay?",
		);
		expect((await follow("/l/shop/spring")).status).toBe(302);
		expect(clicks.map(({ project }) => project)).toEqual(["blog", "shop"]);
		// A key is one project's: the same key under another is none.
		expect((await follow("/l/blog/spring")).status).toBe(404);
		expect((await follow("/l/essay")).status).toBe(404);
		expect((await follow("/l/nowhere/spring")).status).toBe(404);
	});

	it("is 404 for no link, a key no link can have, and a deployment that keeps no library; 405 for anything but GET and HEAD", async () => {
		const { follow, clicks } = deployment();
		for (const path of ["/l/summer", "/l/-bad", "/l/a/b/c"]) {
			const missing = await follow(path);
			expect(missing.status, path).toBe(404);
			expect(missing.headers.get("cache-control")).toBe("no-store");
			expect(missing.headers.get("location")).toBeNull();
		}
		const none = deployment(undefined, { link: undefined });
		expect((await none.follow("/l/spring")).status).toBe(404);
		const posted = await follow("/l/spring", { method: "POST" });
		expect(posted.status).toBe(405);
		expect(posted.headers.get("allow")).toBe("GET, HEAD");
		expect(clicks).toHaveLength(0);
	});

	it("still redirects an archived link: its address may be printed or posted already", async () => {
		const { follow, clicks } = deployment({ shop: [link({ archived: true })] });
		expect((await follow("/l/spring")).status).toBe(302);
		expect(clicks).toHaveLength(1);
	});

	it("redirects and counts nothing for a HEAD, a prefetch or a preview, a bot, and a request naming no user agent", async () => {
		const { follow, clicks } = deployment();
		const uncounted: Array<[string, Parameters<typeof follow>[1]]> = [
			["HEAD", { method: "HEAD" }],
			["Purpose: prefetch", { headers: { purpose: "prefetch" } }],
			["Sec-Purpose", { headers: { "sec-purpose": "prefetch;prerender" } }],
			["X-Purpose: preview", { headers: { "x-purpose": "preview" } }],
			["X-Moz: prefetch", { headers: { "x-moz": "prefetch" } }],
			["no user agent", { headers: { "user-agent": "" } }],
			["curl", { headers: { "user-agent": "curl/8.7.1" } }],
			["Googlebot", { headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" } }],
		];
		for (const [what, init] of uncounted) {
			const response = await follow("/l/spring", init);
			expect(response.status, what).toBe(302);
			expect(response.headers.get("location"), what).toContain("plv_l=spring");
		}
		expect(clicks).toHaveLength(0);
	});

	it("counts no link preview's fetch: each messaging app's and network's fetcher is a bot by its user agent", async () => {
		const { follow, clicks } = deployment();
		const previews = [
			"Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
			"Slack-ImgProxy (+https://api.slack.com/robots)",
			"WhatsApp/2.23.20.0 A",
			"WhatsApp/2.2587.9 W",
			"Viber/21.5.0.3 CFNetwork/1474 Darwin/23.0.0",
			"Twitterbot/1.0",
			"facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
			"LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)",
			// iMessage's preview names Facebook's and X's fetchers.
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0",
			"Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
			"TelegramBot (like TwitterBot)",
			"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.0.0 Safari/537.36 Teams/1.6.00.1381 Electron/22.3.24 SkypeUriPreview Preview/0.5",
			"Mozilla/5.0 (compatible; Pinterestbot/1.0; +http://www.pinterest.com/bot.html)",
		];
		for (const userAgent of previews) {
			const response = await follow("/l/spring", { headers: { "user-agent": userAgent } });
			expect(response.status, userAgent).toBe(302);
			expect(clicks, userAgent).toHaveLength(0);
		}
	});

	it("counts a person in an app's own browser, whose user agent carries the app's name after the browser's", async () => {
		const { follow, clicks } = deployment();
		const inApp = [
			"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 WhatsApp/24.20.79",
			"Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36 Viber/23.1.0.3",
			"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/485.0.0.37.108]",
		];
		for (const userAgent of inApp)
			await follow("/l/spring", { headers: { "user-agent": userAgent } });
		expect(clicks).toHaveLength(inApp.length);
	});

	it("counts an address's clicks on a link up to the limit a minute, and redirects past it", async () => {
		const taken: Array<[string, number]> = [];
		let allowed = 2;
		const { follow, clicks } = deployment(undefined, {
			take: async (key, limit) => {
				taken.push([key, limit]);
				return allowed-- > 0;
			},
		});
		for (let i = 0; i < 4; i++) expect((await follow("/l/spring")).status).toBe(302);
		expect(clicks).toHaveLength(2);
		expect(taken[0]).toEqual(["link:shop:spring:203.0.113.9", LINK_CLICKS_A_MINUTE]);
		// What is not counted anyway takes nothing of the limit.
		await follow("/l/spring", { method: "HEAD" });
		await follow("/l/spring", { headers: { "user-agent": "curl/8.7.1" } });
		expect(taken).toHaveLength(4);
		// A request with no address to count by is counted.
		allowed = 0;
		await follow("/l/spring", { address: null });
		expect(clicks).toHaveLength(3);
		expect(taken).toHaveLength(4);
	});

	it("redirects whatever counting does: a store that fails, or a limit that cannot be read, is logged and left", async () => {
		const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
		const failing = deployment(undefined, {
			store: async () => {
				throw new Error("the sink is down");
			},
		});
		expect((await failing.follow("/l/spring")).status).toBe(302);
		const unlimited = deployment(undefined, {
			take: async () => {
				throw new Error("the limit is down");
			},
		});
		expect((await unlimited.follow("/l/spring")).status).toBe(302);
		expect(unlimited.clicks).toHaveLength(0);
		expect(warned).toHaveBeenCalledTimes(2);
		expect(warned).toHaveBeenCalledWith("link click not counted", "Error: the sink is down");
		warned.mockRestore();
	});

	it("is 503, to be followed again, where the link itself cannot be read", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		const { follow, clicks } = deployment(undefined, {
			link: async () => {
				throw new Error("the library is down");
			},
		});
		const response = await follow("/l/spring");
		expect(response.status).toBe(503);
		expect(response.headers.get("retry-after")).toBe("5");
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(clicks).toHaveLength(0);
		logged.mockRestore();
	});
});

describe("a link as an isolate keeps it", () => {
	it("is read once a minute, so a change reaches every isolate within it", async () => {
		const links = { shop: [link()] };
		const { follow, read, later } = deployment(links);
		await follow("/l/spring");
		await follow("/l/spring");
		expect(read).toEqual(["shop/spring"]);
		links.shop = [link({ url: "https://www.example.com/sale" })];
		later(LINK_KEPT_MS - 1);
		expect((await follow("/l/spring")).headers.get("location")).toContain("/pricing?");
		later(1);
		expect((await follow("/l/spring")).headers.get("location")).toContain("/sale?");
		expect(read).toEqual(["shop/spring", "shop/spring"]);
	});

	it("keeps a key that is no link's for ten seconds, so a link just made answers soon", async () => {
		const links: Record<string, StoredLink[]> = { shop: [] };
		const { follow, read, later } = deployment(links);
		expect((await follow("/l/spring")).status).toBe(404);
		links.shop = [link()];
		later(LINK_MISSING_MS - 1);
		expect((await follow("/l/spring")).status).toBe(404);
		later(1);
		expect((await follow("/l/spring")).status).toBe(302);
		expect(read).toHaveLength(2);
	});

	it("keeps a thousand keys at most, the oldest going for a new one, and each project's apart", async () => {
		const { follow, kept, read } = deployment({
			shop: [link()],
			blog: [link({ url: "https://blog.example.com/" })],
		});
		expect((await follow("/l/shop/spring")).headers.get("location")).toContain("www.example.com");
		expect((await follow("/l/blog/spring")).headers.get("location")).toContain("blog.example.com");
		for (let i = 0; i < LINKS_KEPT; i++) await follow(`/l/none${i}`);
		expect(kept.size).toBe(LINKS_KEPT);
		// The first read went to make room: asked for again, it is read again.
		await follow("/l/shop/spring");
		expect(read.filter((one) => one === "shop/spring")).toHaveLength(2);
	});
});

describe("what a click says", () => {
	it("names the link's tags it holds, and no other", () => {
		const click = clickOf(
			link({ utm_medium: null, utm_campaign: null, utm_term: "shoes" }),
			{ host: "go.example.com", referrer: "https://t.co/abc" },
			NOW,
		);
		expect(click.properties).toMatchObject({
			utm_source: "newsletter",
			utm_term: "shoes",
			$link_host: "go.example.com",
			$referring_domain: "t.co",
		});
		expect(click.properties).not.toHaveProperty("utm_medium");
		expect(click.properties).not.toHaveProperty("utm_campaign");
	});

	it("reads a prefetch or a preview from the headers browsers and apps send", () => {
		expect(isPrefetch(new Headers({ "sec-purpose": "prefetch" }))).toBe(true);
		expect(isPrefetch(new Headers({ purpose: "Prefetch" }))).toBe(true);
		expect(isPrefetch(new Headers({ "x-purpose": "preview" }))).toBe(true);
		expect(isPrefetch(new Headers({ accept: "text/html" }))).toBe(false);
	});
});
