/**
 * `@plovent/worker` in workerd: a returning visitor's flags written into the
 * page's head as it streams (`HTMLRewriter`), under the page's CSP nonce; a
 * page waiting no longer than its timeout for them; and `cloudflare:workers`'
 * tracing, which the visitor's random ids are set on.
 */

import { identityCookieName, serializeIdentityCookie } from "@plovent/browser/cookie";
import { MemoryCookielessStore, projectSaltsFor } from "@plovent/cookieless/portable";
import { localFeed, type StoredFlag } from "@plovent/flags";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
	annotateSpan,
	forgetConsentRequirements,
	handle,
	injectBootstrap,
	type PageContext,
	projectConfig,
	proxyCapture,
	settle,
	variantVector,
	visitorOf,
} from "../src/index.ts";

const TOKEN = "phc_worker_test";
const RAY = "8d3f2c1b7a9e1234-LHR";

/** Random ids, as the browser library makes them: an anonymous id (version 4), a session and window (7). */
const ANONYMOUS = "0b3f9a2e-5c1d-4e8f-9a7b-2c4d6e8f0a1b";
const SESSION = "01928f6e-7a3b-7c2d-9e4f-5a6b7c8d9e0f";
const WINDOW = "01928f6e-7a3b-7d3e-8f50-6b7c8d9e0f1a";

// A returning visitor who said yes, as the browser library keeps the answer: their cookie is read.
const cookie = `${identityCookieName(TOKEN)}=${encodeURIComponent(
	serializeIdentityCookie({ distinctId: "visitor-1", isIdentified: true, anonymousId: ANONYMOUS }),
)}; __ph_opt_in_out_${TOKEN}=1`;

const page = (headers: Record<string, string> = {}) =>
	new Response(
		"<!doctype html><html><head><title>Site</title></head><body><script type=module src=/app.js></script></body></html>",
		{ headers: { "content-type": "text/html; charset=utf-8", ...headers } },
	);

const flags = () =>
	new Response(
		JSON.stringify({
			flags: { "new-checkout": { key: "new-checkout", enabled: true, variant: null } },
			errorsWhileComputingFlags: false,
			requestId: "r",
		}),
		{ headers: { "content-type": "application/json" } },
	);

const navigation = (headers: Record<string, string> = {}) =>
	new Request("https://site.example.com/", {
		headers: { accept: "text/html,application/xhtml+xml", "cf-ray": RAY, ...headers },
	});

/** A browser's user agent. */
const UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

/** The bootstrap a page was written with. */
const bootstrapOf = (html: string) =>
	JSON.parse(/window\.__PLOVENT_BOOTSTRAP__=(\{.*?\});<\/script>/u.exec(html)?.[1] ?? "null") as {
		distinctId?: string;
		isIdentified?: boolean;
		response?: unknown;
	} | null;

describe("a returning visitor's page", () => {
	it("starts with their flags, written first into its head", async () => {
		const response = await handle(navigation({ cookie }), () => page(), {
			projectToken: TOKEN,
			host: "https://plovent.example.com",
			fetch: async () => flags(),
		});
		const html = await response.text();
		expect(html).toMatch(
			/^<!doctype html><html><head><script>window\.__PLOVENT_BOOTSTRAP__=\{"distinctId":"visitor-1","isIdentified":true,"response":\{"flags":\{"new-checkout"/,
		);
		expect(html).toContain("<title>Site</title></head>");
		expect(response.headers.get("server-timing")).toMatch(
			new RegExp(
				`^cf-ray;desc="${RAY}", plovent;dur=\\d+\\.\\d;desc="consent answered, flags asked"$`,
				"u",
			),
		);
	});

	it("tells a framework the page it serves came from the handler's, once its Ray ID is named too", async () => {
		// As TanStack Start checks a middleware's response: told of, from the handler's own.
		const told: Array<[Response, Response]> = [];
		const derive = (source: Response, derived: Response) => {
			told.push([source, derived]);
			return derived;
		};
		const options = {
			projectToken: TOKEN,
			host: "https://plovent.example.com",
			fetch: async () => flags(),
			derive,
		};
		const handlers = page();
		const response = await handle(navigation({ cookie }), () => handlers, options);
		expect(told).toHaveLength(1);
		expect(told[0]?.[0]).toBe(handlers);
		expect(told[0]?.[1]).toBe(response);
		expect(response.headers.get("server-timing")).toContain(`cf-ray;desc="${RAY}"`);
		expect(await response.text()).toContain("<head><script>window.__PLOVENT_BOOTSTRAP__=");
		// A first visit's page keeps its own body, under the Ray ID: nothing to tell.
		told.length = 0;
		const first = await handle(navigation(), () => page(), options);
		expect(told).toEqual([]);
		expect(first.headers.get("server-timing")).toMatch(
			new RegExp(
				`^cf-ray;desc="${RAY}", plovent;dur=\\d+\\.\\d;desc="consent assumed required, flags not asked"$`,
				"u",
			),
		);
		expect(await first.text()).toContain("<head><title>Site</title>");
	});

	it("runs the bootstrap under the page's CSP nonce", async () => {
		const response = await handle(
			navigation({ cookie }),
			() => page({ "content-security-policy": "script-src 'nonce-r4nd0m+/=' 'strict-dynamic'" }),
			{ projectToken: TOKEN, host: "https://plovent.example.com", fetch: async () => flags() },
		);
		expect(await response.text()).toContain(
			'<head><script nonce="r4nd0m+/=">window.__PLOVENT_BOOTSTRAP__=',
		);
	});

	it("runs it under the nonce it is given where the policy is set later, the policy's own first", async () => {
		const options = {
			projectToken: TOKEN,
			host: "https://plovent.example.com",
			fetch: async () => flags(),
		};
		// A middleware outside this one sets the policy: the nonce is passed on instead.
		const later = await handle(navigation({ cookie }), () => page(), {
			...options,
			nonce: "8a1c-uuid-like",
		});
		expect(await later.text()).toContain(
			'<head><script nonce="8a1c-uuid-like">window.__PLOVENT_BOOTSTRAP__=',
		);
		const own = await handle(
			navigation({ cookie }),
			() => page({ "content-security-policy": "script-src 'nonce-r4nd0m' 'strict-dynamic'" }),
			{ ...options, nonce: "other" },
		);
		expect(await own.text()).toContain('<head><script nonce="r4nd0m">');
		// Nothing that could close the attribute is written.
		const odd = await handle(navigation({ cookie }), () => page(), {
			...options,
			nonce: '"><script>x',
		});
		expect(await odd.text()).toContain("<head><script>window.__PLOVENT_BOOTSTRAP__=");
	});

	it("waits no longer than its timeout for them, then goes without", async () => {
		const started = Date.now();
		const response = await handle(navigation({ cookie }), () => page(), {
			projectToken: TOKEN,
			host: "https://plovent.example.com",
			bootstrap: { timeoutMs: 50 },
			fetch: (_input, init) =>
				new Promise<Response>((resolve, reject) => {
					const timer = setTimeout(() => resolve(flags()), 5_000);
					init?.signal?.addEventListener("abort", () => {
						clearTimeout(timer);
						reject(new Error("aborted"));
					});
				}),
		});
		const html = await response.text();
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(html).not.toContain("__PLOVENT_BOOTSTRAP__");
		expect(html).toContain("<head><title>Site</title>");
	});

	it("leaves what is not a page alone", async () => {
		const json = new Response("{}", { headers: { "content-type": "application/json" } });
		expect(injectBootstrap(json, Promise.resolve("window.x=1;"))).toBe(json);
	});
});

describe("a page written for one visitor, and the caches in front of it", () => {
	// As a site that lets its pages be shared: by any cache, by a CDN, and named by their bytes.
	const shared = {
		"cache-control": "public, max-age=300, s-maxage=600, stale-while-revalidate=60",
		"cdn-cache-control": "max-age=600",
		"cloudflare-cdn-cache-control": "max-age=900",
		"surrogate-control": "max-age=1200",
		etag: '"page-1"',
	};
	const PRIVATE = "private, max-age=300, stale-while-revalidate=60";
	// A deployment of its own each, so that one whose flags failed pauses no other's.
	const options = (name: string) => ({
		projectToken: TOKEN,
		host: `https://${name}.plovent.example.com`,
		fetch: async () => flags(),
		// Flags alone, but where a test says otherwise: consent is its own case below.
		consent: false as const,
	});
	const kept = (response: Response) => {
		for (const [name, value] of Object.entries(shared)) {
			expect(response.headers.get(name)).toBe(value);
		}
	};

	it("is kept out of shared caches: private, no CDN's own header, a weak ETag", async () => {
		const response = await handle(navigation({ cookie }), () => page(shared), options("shared"));
		expect(response.headers.get("cache-control")).toBe(PRIVATE);
		expect(response.headers.get("cdn-cache-control")).toBeNull();
		expect(response.headers.get("cloudflare-cdn-cache-control")).toBeNull();
		expect(response.headers.get("surrogate-control")).toBeNull();
		expect(response.headers.get("etag")).toBe('W/"page-1"');
		expect(await response.text()).toContain("<head><script>window.__PLOVENT_BOOTSTRAP__=");
		// A page that said nothing of caching says it is private; a weak ETag stays as it was.
		const silent = await handle(
			navigation({ cookie }),
			() => page({ etag: 'W/"page-2"' }),
			options("shared"),
		);
		expect(silent.headers.get("cache-control")).toBe("private");
		expect(silent.headers.get("etag")).toBe('W/"page-2"');
	});

	it("is private where its flags were asked and failed, the headers having gone before the head; and is not once nothing is asked", async () => {
		const failing = {
			...options("failing"),
			fetch: async () => {
				throw new Error("down");
			},
		};
		const response = await handle(navigation({ cookie }), () => page(shared), failing);
		expect(await response.text()).not.toContain("__PLOVENT_BOOTSTRAP__");
		expect(response.headers.get("cache-control")).toBe(PRIVATE);
		// For a minute after, `/flags` is not asked: nothing can be written, and the page is as the site made it.
		const paused = await handle(navigation({ cookie }), () => page(shared), failing);
		expect(paused.headers.get("server-timing")).toContain("flags paused");
		expect(await paused.text()).not.toContain("__PLOVENT_BOOTSTRAP__");
		kept(paused);
	});

	it("is private where only its visitor's country was decided, which the next visitor's is not", async () => {
		forgetConsentRequirements();
		const asking = {
			projectToken: TOKEN,
			host: "https://consent.plovent.example.com",
			servedPages: false,
			fetch: async () =>
				Response.json({
					supportedCompression: [],
					consent: {
						required: false,
						country: "US",
						rule: { required: ["DE", "FR"], unknown_country: true },
					},
				}),
		};
		projectConfig(asking);
		await settle();
		const response = await handle(navigation({ "cf-ipcountry": "DE" }), () => page(shared), asking);
		expect(await response.text()).toContain(
			'window.__PLOVENT_BOOTSTRAP__={"consent":{"required":true,"country":"DE"}};',
		);
		expect(response.headers.get("cache-control")).toBe(PRIVATE);
		forgetConsentRequirements();
	});

	it("keeps its headers where the site says so, and where there is no one to write for", async () => {
		const asked = await handle(navigation({ cookie }), () => page(shared), {
			...options("kept"),
			bootstrap: { cache: "keep" },
		});
		expect(await asked.text()).toContain("<head><script>window.__PLOVENT_BOOTSTRAP__=");
		kept(asked);
		// A first visit the site leaves to the browser: nothing of anyone's is written.
		const first = await handle(navigation(), () => page(shared), {
			...options("kept"),
			bootstrap: { firstVisit: false },
		});
		expect(await first.text()).not.toContain("__PLOVENT_BOOTSTRAP__");
		kept(first);
		// And what is not a page.
		const json = await handle(
			navigation({ cookie, accept: "application/json" }),
			() => new Response("{}", { headers: { "content-type": "application/json", ...shared } }),
			options("kept"),
		);
		kept(json);
	});
});

describe("consent", () => {
	it("tells a visitor's page whether they must be asked, reading no cookie where they must", async () => {
		forgetConsentRequirements();
		const asked: string[] = [];
		const options = {
			projectToken: TOKEN,
			host: "https://plovent.example.com",
			// What is asked, without the page served counted after it.
			servedPages: false,
			fetch: async (input: RequestInfo | URL) => {
				const url = new URL(input instanceof Request ? input.url : input.toString());
				asked.push(url.pathname + url.search);
				return Response.json({
					supportedCompression: [],
					consent: {
						required: false,
						country: "US",
						rule: { required: ["DE", "FR"], unknown_country: true },
					},
				});
			},
		};
		// The project's rule, had once behind an earlier page: never waited for.
		projectConfig(options);
		await settle();
		const response = await handle(
			navigation({ "cf-ipcountry": "DE", cookie: cookie.split(";")[0] as string }),
			() => page(),
			options,
		);
		expect(await response.text()).toContain(
			'<head><script>window.__PLOVENT_BOOTSTRAP__={"consent":{"required":true,"country":"DE"}};</script><title>',
		);
		expect(asked).toEqual([`/posthog/array/${TOKEN}/config`]);
	});
});

describe("how a visitor is counted before they answer, told to their page (API.md §5.46)", () => {
	// As a site that lets its pages be shared.
	const shared = { "cache-control": "public, max-age=300, s-maxage=600", etag: '"page-1"' };
	const RULE = { required: ["GB", "IT", "FR", "BE", "DE"], unknown_country: true };
	/** The project's local flags feed: no flags, and its consent rule. */
	const feedOf = (name: string, consent: unknown = RULE) => ({
		...localFeed(
			{ flags: [], groupTypes: {}, cookielessExperiments: {} },
			{ id: name, timezone: "UTC", weekStart: "sunday", consent: RULE },
		),
		consent,
	});
	/** A deployment of its own: remote config carrying the project's rule, and the feed for a token. */
	const deployment = (name: string, more: { token?: boolean; consent?: unknown } = {}) => {
		const asked: string[] = [];
		const options = {
			projectToken: TOKEN,
			host: `https://${name}.plovent.example.com`,
			servedPages: false,
			...(more.token === false ? {} : { flagsToken: "phx_local" }),
			fetch: async (input: RequestInfo | URL) => {
				const url = new URL(input instanceof Request ? input.url : input.toString());
				asked.push(url.pathname);
				if (url.pathname === "/v0/flags/local") {
					return Response.json(feedOf(name, more.consent ?? RULE));
				}
				return Response.json({
					supportedCompression: [],
					hasFeatureFlags: false,
					consent: { required: false, country: "US", rule: RULE },
				});
			},
		};
		return { options, asked };
	};
	/** The project's rule had, as behind an earlier page; the feed not asked for yet. */
	const ruled = async (options: ReturnType<typeof deployment>["options"]) => {
		projectConfig(options);
		await settle();
	};
	/** The rule and the feed had, as after the isolate's first page. */
	const warm = async (options: ReturnType<typeof deployment>["options"]) => {
		await ruled(options);
		await (await handle(navigation({ "cf-ipcountry": "US" }), () => page(), options)).text();
		await settle();
	};
	const from = (country: string | null, headers: Record<string, string> = {}) =>
		navigation({ ...(country ? { "cf-ipcountry": country } : {}), "user-agent": UA, ...headers });
	const told = async (response: Response) =>
		(bootstrapOf(await response.text()) as { consent?: unknown } | null)?.consent;

	it("says it as the feed's rule counts their country, beside whether they must be asked, on a page that is theirs alone", async () => {
		const { options } = deployment("count-told");
		await warm(options);
		const cases: Array<[string, string | null, unknown]> = [
			[
				"the UK: by the count cookie",
				"GB",
				{ required: true, country: "GB", count: "cookie", before_answer: "by_country" },
			],
			[
				"Italy: by the count cookie",
				"IT",
				{ required: true, country: "IT", count: "cookie", before_answer: "by_country" },
			],
			[
				"France: by the hash",
				"FR",
				{ required: true, country: "FR", count: "hash", before_answer: "by_country" },
			],
			[
				"Belgium: page by page",
				"BE",
				{ required: true, country: "BE", count: "pages", before_answer: "by_country" },
			],
			[
				"Germany: strict",
				"DE",
				{ required: true, country: "DE", count: "pages", before_answer: "by_country" },
			],
			[
				"the US: not asked",
				"US",
				{ required: false, country: "US", count: "hash", before_answer: "by_country" },
			],
			[
				"unplaced",
				null,
				{ required: true, country: null, count: "pages", before_answer: "by_country" },
			],
		];
		for (const [what, country, consent] of cases) {
			const response = await handle(from(country), () => page(shared), options);
			expect(response.headers.get("cache-control"), what).toBe("private, max-age=300");
			expect(response.headers.get("etag"), what).toBe('W/"page-1"');
			// The page says it and makes nothing: where the cookie counts them, their browser keeps it.
			expect(response.headers.get("set-cookie"), what).toBeNull();
			expect(await told(response), what).toEqual(consent);
		}
		await settle();
	});

	it("says everyone is counted by the hash, and makes no count cookie, where the feed's rule counts as PostHog's cookieless mode does", async () => {
		const { options } = deployment("count-hash", {
			consent: { ...RULE, before_answer: "hash" },
		});
		await warm(options);
		for (const country of ["GB", "IT", "FR", "BE", "DE", null]) {
			const response = await handle(from(country), () => page(shared), options);
			expect(response.headers.get("set-cookie"), String(country)).toBeNull();
			expect(await told(response), String(country)).toEqual({
				required: true,
				country,
				count: "hash",
				before_answer: "hash",
			});
		}
		expect(await told(await handle(from("US"), () => page(), options))).toEqual({
			required: false,
			country: "US",
			count: "hash",
			before_answer: "hash",
		});
		await settle();
	});

	it("says it of no one who has answered, themselves or by their browser's privacy signal", async () => {
		const { options } = deployment("count-answered");
		await warm(options);
		const everyone = { ...options, consent: { ask: "required" as const } };
		const cases: Array<[string, Record<string, string>, unknown]> = [
			["said yes", { cookie: `__ph_opt_in_out_${TOKEN}=1` }, { required: true, country: "GB" }],
			["said no", { cookie: `__ph_opt_in_out_${TOKEN}=0` }, { required: true, country: "GB" }],
			["Global Privacy Control", { "sec-gpc": "1" }, { required: true, country: "GB" }],
		];
		for (const [what, headers, consent] of cases) {
			// Where the site asks everyone, the page is told so, and no more.
			expect(await told(await handle(from("GB", headers), () => page(), everyone)), what).toEqual(
				consent,
			);
			// Where the project's rule decides, an answer leaves nothing to tell.
			const html = await (await handle(from("GB", headers), () => page(), options)).text();
			expect(html, what).not.toContain('"count"');
		}
		// One who has not answered, asked as the site says: counted as the project's rule says.
		expect(await told(await handle(from("GB"), () => page(), everyone))).toEqual({
			required: true,
			country: "GB",
			count: "cookie",
			before_answer: "by_country",
		});
		expect(await told(await handle(from("US"), () => page(), everyone))).toEqual({
			required: true,
			country: "US",
			count: "hash",
			before_answer: "by_country",
		});
		await settle();
	});

	it("waits for no feed: the page before it is had says whether they must be asked, and its browser waits to hear the rest", async () => {
		const { options, asked } = deployment("count-cold");
		await ruled(options);
		expect(asked).not.toContain("/v0/flags/local");
		const first = await handle(from("GB"), () => page(shared), options);
		expect(await told(first)).toEqual({ required: true, country: "GB" });
		await settle();
		// Had behind that page: the next is told.
		expect(asked).toContain("/v0/flags/local");
		expect(await told(await handle(from("GB"), () => page(), options))).toEqual({
			required: true,
			country: "GB",
			count: "cookie",
			before_answer: "by_country",
		});
		await settle();
	});

	it("says nothing where the Worker may read no feed, or the feed carries no rule", async () => {
		// Neither a binding nor a token: the feed is never asked for.
		const without = deployment("count-no-feed", { token: false });
		await warm(without.options);
		expect(await told(await handle(from("GB"), () => page(), without.options))).toEqual({
			required: true,
			country: "GB",
		});
		await settle();
		expect(without.asked).not.toContain("/v0/flags/local");
		// Turned off by the site.
		const off = deployment("count-feed-off");
		const turnedOff = { ...off.options, localFlags: false as const };
		await warm(turnedOff);
		expect(await told(await handle(from("GB"), () => page(), turnedOff))).toEqual({
			required: true,
			country: "GB",
		});
		// A feed from before it carried the rule says how no one is counted.
		const old = deployment("count-old-feed", { consent: {} });
		await warm(old.options);
		expect(await told(await handle(from("GB"), () => page(), old.options))).toEqual({
			required: true,
			country: "GB",
		});
		await settle();
	});

	it("keeps the site's headers where the site says no shared cache stores its pages, as for what else is the visitor's", async () => {
		const { options } = deployment("count-keep");
		const keeping = { ...options, bootstrap: { cache: "keep" as const } };
		await warm(keeping);
		const response = await handle(from("GB"), () => page(shared), keeping);
		expect(response.headers.get("cache-control")).toBe(shared["cache-control"]);
		expect(await told(response)).toEqual({
			required: true,
			country: "GB",
			count: "cookie",
			before_answer: "by_country",
		});
		await settle();
	});
});

describe("a first visit, decided at the edge", () => {
	const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
	/** A deployment of its own, whose `/flags` says whom it was asked for. */
	const deployment = (name: string, consent: { ask: "auto" | "required" | "none" }) => {
		const askedFor: string[] = [];
		const options = {
			projectToken: TOKEN,
			host: `https://${name}.plovent.example.com`,
			servedPages: false,
			consent,
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(input instanceof Request ? input.url : input.toString());
				if (url.pathname.endsWith("/config")) {
					return Response.json({
						hasFeatureFlags: true,
						consent: { rule: { required: ["DE", "FR"], unknown_country: true } },
					});
				}
				askedFor.push((JSON.parse(init?.body as string) as { distinct_id: string }).distinct_id);
				return flags();
			},
		};
		return { options, askedFor };
	};
	it("gives a visitor who may be kept an id, their page its flags, and the identity cookie the same id", async () => {
		const { options, askedFor } = deployment("first", { ask: "none" });
		const response = await handle(
			navigation({ "cf-ipcountry": "US" }),
			() => page({ "cache-control": "public, max-age=300" }),
			options,
		);
		const html = await response.text();
		const bootstrap = bootstrapOf(html);
		expect(bootstrap?.distinctId).toMatch(V7);
		expect(bootstrap?.isIdentified).toBe(false);
		expect(bootstrap?.response).toBeDefined();
		// Its flags were asked for the visitor it names, and the cookie keeps the same one.
		expect(askedFor).toEqual([bootstrap?.distinctId]);
		const set = response.headers.get("set-cookie") ?? "";
		expect(set).toBe(
			`${identityCookieName(TOKEN)}=${encodeURIComponent(serializeIdentityCookie({ distinctId: bootstrap?.distinctId as string, isIdentified: false }))}; Path=/; Max-Age=31536000; SameSite=Lax; Secure`,
		);
		// The page is theirs alone, and says the visitor was made here.
		expect(response.headers.get("cache-control")).toBe("private, max-age=300");
		expect(response.headers.get("server-timing")).toMatch(
			/desc="consent set, visitor new, flags asked"/u,
		);

		// Their next page knows them by it, and sets nothing.
		const next = await handle(
			navigation({ "cf-ipcountry": "US", cookie: set.split(";")[0] as string }),
			() => page(),
			options,
		);
		expect(bootstrapOf(await next.text())?.distinctId).toBe(bootstrap?.distinctId);
		expect(next.headers.get("set-cookie")).toBeNull();
		expect(askedFor).toEqual([bootstrap?.distinctId, bootstrap?.distinctId]);
	});

	it("keeps the page private where it sets the id, whatever the site says of its cache", async () => {
		const { options } = deployment("kept-first", { ask: "none" });
		const response = await handle(
			navigation(),
			() => page({ "cache-control": "public, s-maxage=600" }),
			{ ...options, bootstrap: { cache: "keep" } },
		);
		expect(response.headers.get("set-cookie")).not.toBeNull();
		expect(response.headers.get("cache-control")).toBe("private");
	});

	it("gives no id to a visitor who must be asked first, said no, sends Global Privacy Control, or is a bot", async () => {
		const asked = deployment("asked-first", { ask: "required" });
		const kept = deployment("kept-first-2", { ask: "none" });
		const cases: Array<[string, Request, typeof asked.options]> = [
			["must be asked", navigation(), asked.options],
			["said no", navigation({ cookie: `__ph_opt_in_out_${TOKEN}=0` }), kept.options],
			["sends GPC", navigation({ "sec-gpc": "1" }), kept.options],
			[
				"a bot",
				navigation({ "user-agent": "Googlebot/2.1 (+http://www.google.com/bot.html)" }),
				kept.options,
			],
		];
		for (const [what, request, options] of cases) {
			const response = await handle(request, () => page(), options);
			expect(response.headers.get("set-cookie"), what).toBeNull();
			expect(bootstrapOf(await response.text())?.distinctId, what).toBeUndefined();
		}
		expect(asked.askedFor).toEqual([]);
		expect(kept.askedFor).toEqual([]);
	});

	it("gives none before the project's rule is had, nor in a country it asks first in", async () => {
		forgetConsentRequirements();
		const { options, askedFor } = deployment("auto-first", { ask: "auto" });
		// Before the rule is had: taken as one who must be asked.
		const cold = await handle(navigation({ "cf-ipcountry": "US" }), () => page(), options);
		expect(cold.headers.get("set-cookie")).toBeNull();
		await settle();
		const asking = await handle(navigation({ "cf-ipcountry": "DE" }), () => page(), options);
		expect(asking.headers.get("set-cookie")).toBeNull();
		expect(askedFor).toEqual([]);
		// Once had, a country it does not ask first in.
		const free = await handle(navigation({ "cf-ipcountry": "US" }), () => page(), options);
		expect(free.headers.get("set-cookie")).toContain(identityCookieName(TOKEN));
		expect(askedFor).toHaveLength(1);
		forgetConsentRequirements();
	});

	it("is left to the browser where the site says so", async () => {
		const { options, askedFor } = deployment("off-first", { ask: "none" });
		const response = await handle(navigation(), () => page(), {
			...options,
			bootstrap: { firstVisit: false },
		});
		expect(response.headers.get("set-cookie")).toBeNull();
		expect(askedFor).toEqual([]);
	});

	it("gives none where the site handles consent itself, unless it says to, and never where it records page views cookieless", async () => {
		const { options, askedFor } = deployment("own-consent", { ask: "none" });
		const own = { ...options, consent: false as const };
		// The site's own banner has not been answered: nothing is kept before it, in any country.
		for (const country of ["US", "DE"]) {
			const response = await handle(navigation({ "cf-ipcountry": country }), () => page(), own);
			expect(response.headers.get("set-cookie"), country).toBeNull();
			expect(bootstrapOf(await response.text())?.distinctId, country).toBeUndefined();
		}
		expect(askedFor).toEqual([]);
		// Said to: the site answers for its visitors, a no and GPC still nobody's.
		const told = { ...own, bootstrap: { firstVisit: true } };
		const made = await handle(navigation({ "cf-ipcountry": "US" }), () => page(), told);
		expect(made.headers.get("set-cookie")).toContain(identityCookieName(TOKEN));
		const gpc = await handle(navigation({ "sec-gpc": "1" }), () => page(), told);
		expect(gpc.headers.get("set-cookie")).toBeNull();
		// Page views recorded here, cookieless by the site's choice: never, even said to.
		for (const pageviews of ["beacon", "requests", true] as const) {
			const response = await handle(navigation({ "cf-ipcountry": "US" }), () => page(), {
				...told,
				pageviews,
			});
			expect(response.headers.get("set-cookie"), String(pageviews)).toBeNull();
			// Read through, so the view it records behind the page is had.
			await response.text();
		}
		await settle();
	});
});

describe("a page showing a variant, and the cache it is kept in", () => {
	/** An experiment on every visitor, its arms weighted so that each one sees `shown`. */
	const experiment = (
		id: number,
		key: string,
		shown: string,
		arms = ["control", "bold"],
		rollout = 100,
	): StoredFlag => ({
		id,
		key,
		name: "",
		active: true,
		deleted: false,
		version: 1,
		evaluation_runtime: "all",
		evaluation_contexts: [],
		created_at: 0,
		updated_at: 0,
		created_by: "admin",
		filters: {
			version: 2,
			return_type: "string",
			default_value: null,
			rules: [
				{
					id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
					rule_type: "experiment",
					targeting: { properties: [] },
					experiment_id: 100 + id,
					paused: false,
					rollout_percentage: rollout,
					on_rollout_miss: "return_default",
					assignment_algorithm: "sha1_60_v1",
					seed: `seed-${id}`,
					variants: arms.map((arm) => ({ key: arm, weight: arm === shown ? 100 : 0, value: arm })),
				},
			],
		},
	});
	/** A deployment whose local flags feed has `flags`, through a token. */
	const deployment = async (
		name: string,
		flags: StoredFlag[],
		more: {
			modes?: Record<number, "control" | "visit_days">;
			cookieless?: unknown;
			consent?: { ask: "required" | "auto" | "none" } | false;
			/** The project's consent rule in the feed; Germany alone asked, unless given. */
			rule?: { required: string[]; unknown_country: boolean };
		} = {},
	) => {
		const made = localFeed(
			{
				flags,
				groupTypes: {},
				cookielessExperiments: Object.fromEntries(
					flags.map((flag) => [
						String(100 + flag.id),
						{ mode: more.modes?.[flag.id] ?? ("control" as const), control: "control" },
					]),
				),
			},
			{
				id: name,
				timezone: "UTC",
				weekStart: "sunday",
				consent: more.rule ?? { required: ["DE"], unknown_country: true },
			},
		);
		const feed = more.cookieless ? { ...made, cookieless: more.cookieless } : made;
		const options = {
			projectToken: TOKEN,
			host: `https://${name}.plovent.example.com`,
			servedPages: false,
			consent: more.consent ?? (false as const),
			flagsToken: "phx_local",
			fetch: async (input: RequestInfo | URL) => {
				const url = new URL(input instanceof Request ? input.url : input.toString());
				// With its version, as the deployment's ETag names it.
				if (url.pathname === "/v0/flags/local") {
					return Response.json(feed, { headers: { etag: `W/"local-${name}"` } });
				}
				return Response.json({ hasFeatureFlags: true });
			},
		};
		// The feed, had behind an earlier page: never waited for.
		await (await handle(navigation({ cookie }), () => page(), options)).text();
		await settle();
		return options;
	};
	/** A site's handler that renders the page as it is told, and counts the times it is asked. */
	const site = (cacheControl = "public, s-maxage=60", more: Record<string, string> = {}) => {
		const seen: PageContext[] = [];
		return {
			seen,
			handler: (context: PageContext) => {
				seen.push(context);
				const shown = Object.entries(context.variants)
					.map(([key, variant]) => `${key}=${variant}`)
					.join(" ");
				return page({ "cache-control": cacheControl })
					.text()
					.then(
						(html) =>
							new Response(
								html.replace("<body>", `<body><main>${shown || "control"} #${seen.length}</main>`),
								{
									headers: {
										"content-type": "text/html; charset=utf-8",
										"cache-control": cacheControl,
										...more,
									},
								},
							),
					);
			},
		};
	};
	const visitor = (id: string) =>
		`${identityCookieName(TOKEN)}=${encodeURIComponent(serializeIdentityCookie({ distinctId: id, isIdentified: false }))}`;
	const at = (path: string, headers: Record<string, string> = {}) =>
		new Request(`https://site.example.com${path}`, {
			headers: { accept: "text/html", "cf-ray": RAY, ...headers },
		});

	it("renders the page with the variants its head is written with, before it renders", async () => {
		const options = await deployment("vv-context", [experiment(1, "hero", "bold")]);
		const { seen, handler } = site("private");
		const response = await handle(at("/context", { cookie: visitor("ada") }), handler, options);
		const html = await response.text();
		expect(seen[0]?.variants).toEqual({ hero: "bold" });
		expect(seen[0]?.vector).toBe(variantVector({ hero: "bold" }));
		expect(html).toContain("<main>hero=bold #1</main>");
		// The same snapshot the head is written with.
		const snapshot = await seen[0]?.snapshot();
		expect(snapshot?.distinctId).toBe("ada");
		expect(html).toContain(`window.__PLOVENT_BOOTSTRAP__=${JSON.stringify(snapshot)}`.slice(0, 60));
		// A bot is shown the control: no variants, the handler's own page.
		const bot = await handle(
			at("/context", {
				"user-agent": "Googlebot/2.1 (+http://www.google.com/bot.html)",
				cookie: visitor("ada"),
			}),
			handler,
			options,
		);
		expect(seen[1]?.variants).toEqual({});
		expect(seen[1]?.vector).toBe("");
		expect(await bot.text()).toContain("<main>control #2</main>");
	});

	it("keeps a page showing a variant by its variants, and gives it to the next visitor with their own head", async () => {
		const options = await deployment("vv-cache", [experiment(1, "hero", "bold")]);
		const { seen, handler } = site();
		const first = await handle(at("/pricing", { cookie: visitor("ada") }), handler, options);
		expect(await first.text()).toContain("<main>hero=bold #1</main>");
		expect(first.headers.get("server-timing")).toContain("variant miss");
		await settle();
		const second = await handle(at("/pricing", { cookie: visitor("grace") }), handler, options);
		const html = await second.text();
		// Kept: the handler is not asked again, and the head is the second visitor's.
		expect(seen).toHaveLength(1);
		expect(html).toContain("<main>hero=bold #1</main>");
		expect(html).toContain('window.__PLOVENT_BOOTSTRAP__={"distinctId":"grace"');
		expect(html).not.toContain('"distinctId":"ada"');
		expect(second.headers.get("server-timing")).toContain("variant hit");
		expect(second.headers.get("cache-control")).toBe("private");
		// Another path, and another query, are pages of their own.
		await (
			await handle(at("/pricing?plan=team", { cookie: visitor("grace") }), handler, options)
		).text();
		expect(seen).toHaveLength(2);
		await settle();
	});

	it("keeps no first visitor's cookie with the page, and gives each their own", async () => {
		// The site handles consent itself, and says its first visitors may be kept.
		const options = {
			...(await deployment("vv-first", [experiment(1, "hero", "bold")])),
			bootstrap: { firstVisit: true },
		};
		const { seen, handler } = site();
		const first = await handle(at("/landing"), handler, options);
		const ada = first.headers.get("set-cookie");
		expect(ada).toContain(identityCookieName(TOKEN));
		await first.text();
		await settle();
		const second = await handle(at("/landing"), handler, options);
		expect(seen).toHaveLength(1);
		expect(second.headers.get("server-timing")).toContain("variant hit");
		const grace = second.headers.get("set-cookie");
		expect(grace).toContain(identityCookieName(TOKEN));
		expect(grace).not.toBe(ada);
		expect(await second.text()).toContain(
			`"distinctId":"${decodeURIComponent((grace ?? "").split(";")[0]?.split("=")[1] ?? "").replace(/^\{"d":"|"\}$/gu, "")}"`,
		);
	});

	it("leaves the control's page as the handler serves it, and keeps nothing the handler keeps private", async () => {
		const options = await deployment("vv-control", [experiment(1, "hero", "control")]);
		const shared = site();
		for (let n = 0; n < 2; n++) {
			const response = await handle(
				at("/home", { cookie: visitor("ada") }),
				shared.handler,
				options,
			);
			expect(response.headers.get("server-timing")).not.toContain("variant");
			await response.text();
			await settle();
		}
		expect(shared.seen).toHaveLength(2);
		expect(shared.seen[0]?.vector).toBe("");
		const variant = await deployment("vv-private", [experiment(1, "hero", "bold")]);
		const cases: Array<[string, string, Record<string, string>, Record<string, string>]> = [
			["private", "private, max-age=60", {}, {}],
			["no-cache", "public, no-cache", {}, {}],
			["no-store", "s-maxage=60, no-store", {}, {}],
			["the browser's own", "max-age=60", {}, {}],
			["a cookie", "public, s-maxage=60", { "set-cookie": "session=1; Path=/" }, {}],
			["a Vary", "public, s-maxage=60", { vary: "Accept-Encoding, Cookie" }, {}],
			["credentials", "public, s-maxage=60", {}, { authorization: "Basic YTpi" }],
		];
		for (const [what, cacheControl, more, asked] of cases) {
			const own = site(cacheControl, more);
			for (let n = 0; n < 2; n++) {
				const response = await handle(
					at(`/account-${what.replaceAll(" ", "-")}`, { cookie: visitor("ada"), ...asked }),
					own.handler,
					variant,
				);
				await response.text();
				await settle();
			}
			expect(own.seen, what).toHaveLength(2);
		}
		// A Vary of the encoding alone is kept.
		const encoded = site("public, s-maxage=60", { vary: "Accept-Encoding" });
		for (let n = 0; n < 2; n++) {
			await (
				await handle(at("/encoded", { cookie: visitor("ada") }), encoded.handler, variant)
			).text();
			await settle();
		}
		expect(encoded.seen).toHaveLength(1);
		// Each release keeps its own: a deploy is never served the page of the one before.
		const released = site();
		for (const version of ["1.0.0", "1.0.0", "1.0.1"]) {
			await (
				await handle(at("/released", { cookie: visitor("ada") }), released.handler, {
					...variant,
					release: { name: "shop", version },
				})
			).text();
			await settle();
		}
		expect(released.seen).toHaveLength(2);
		// A deploy of the same version, its commit or its build another, keeps its own too.
		const deploys = site();
		for (const release of [
			{ release: { name: "shop", version: "1.0.0", commit: "aaa111" } },
			{ release: { name: "shop", version: "1.0.0", commit: "aaa111" } },
			{ release: { name: "shop", version: "1.0.0", commit: "bbb222" } },
			{ release: { name: "shop", version: "1.0.0", commit: "bbb222" }, buildId: "build-2" },
			{ buildId: "build-3" },
		]) {
			await (
				await handle(at("/deployed", { cookie: visitor("ada") }), deploys.handler, {
					...variant,
					...release,
				})
			).text();
			await settle();
		}
		expect(deploys.seen).toHaveLength(4);
	});

	it("keeps one page for every ad click's id, which no page is rendered by, but never one that writes it", async () => {
		const options = await deployment("vv-clicks", [experiment(1, "hero", "bold")]);
		const { seen, handler } = site();
		for (const query of [
			"?gclid=Cj0KCQ-first&utm_source=google",
			"?gclid=Cj0KCQ-second&utm_source=google",
			"?fbclid=IwAR-third&gclid=Cj0KCQ-fourth&utm_source=google",
		]) {
			const response = await handle(
				at(`/ad${query}`, { cookie: visitor("ada") }),
				handler,
				options,
			);
			expect(await response.text()).toContain("<main>hero=bold #1</main>");
			await settle();
		}
		expect(seen).toHaveLength(1);
		// A campaign's tags are kept apart: a page may well be rendered by them.
		await (
			await handle(at("/ad?utm_source=bing", { cookie: visitor("ada") }), handler, options)
		).text();
		expect(seen).toHaveLength(2);
		await settle();
		// A page that writes the click's id (its own address, say) is its click's, never kept.
		let echoed = 0;
		for (const id of ["Cj0KCQ-fifth", "Cj0KCQ-sixth"]) {
			const url = `https://site.example.com/echo?gclid=${id}`;
			const response = await handle(
				new Request(url, { headers: { accept: "text/html", cookie: visitor("ada") } }),
				() => {
					echoed++;
					return new Response(
						`<!doctype html><html><head><link rel="canonical" href="${url}"></head><body></body></html>`,
						{ headers: { "content-type": "text/html", "cache-control": "public, s-maxage=60" } },
					);
				},
				options,
			);
			expect(await response.text()).toContain(id);
			await settle();
		}
		expect(echoed).toBe(2);
	});

	it("keeps a page rendered from its view alone, anyone's shown its variants, and gives it to the next visitor with their own head", async () => {
		const options = await deployment("vv-view", [
			experiment(1, "hero", "bold"),
			experiment(2, "pricing", "control"),
			// An experiment no one is in: its rollout is missed, and its control's page shown.
			experiment(3, "checkout", "bold", ["control", "bold"], 0),
		]);
		const viewed: unknown[] = [];
		const handler = async (context: PageContext) => {
			const view = await context.view();
			viewed.push(view);
			// As `ploventContext` dehydrates it: in the page's own body.
			return new Response(
				`<!doctype html><html><head></head><body><script>view=${JSON.stringify(view)}</script></body></html>`,
				{ headers: { "content-type": "text/html", "cache-control": "public, s-maxage=60" } },
			);
		};
		const first = await handle(at("/view", { cookie: visitor("ada") }), handler, options);
		const ada = await first.text();
		expect(first.headers.get("server-timing")).toContain("variant miss");
		expect(viewed).toEqual([
			{
				experiments: {
					hero: { variant: "bold", value: "bold" },
					pricing: { variant: "control", value: "control", control: true },
					checkout: { variant: "control", value: "control", control: true },
				},
			},
		]);
		// Nothing of the visitor's in the view: neither who they are nor how their flags were decided.
		const body = ada.slice(ada.indexOf("<body>"));
		for (const theirs of ["ada", "experiment_split", "rollout_miss", "local-vv-view"]) {
			expect(body, theirs).not.toContain(theirs);
		}
		// Their head is their own, and names the feed that decided it.
		expect(bootstrapOf(ada)).toMatchObject({ distinctId: "ada", feedVersion: "local-vv-view" });
		await settle();
		const second = await handle(at("/view", { cookie: visitor("grace") }), handler, options);
		const grace = await second.text();
		expect(second.headers.get("server-timing")).toContain("variant hit");
		expect(viewed).toHaveLength(1);
		expect(grace.slice(grace.indexOf("<body>"))).toBe(body);
		expect(bootstrapOf(grace)).toMatchObject({ distinctId: "grace", feedVersion: "local-vv-view" });
		expect(grace).not.toContain('"ada"');
		await settle();
	});

	it("keeps a page by what its view shows: an edit changing it is a page of its own, another flag's is not", async () => {
		const hero = experiment(1, "hero", "bold");
		/** `hero` with its `bold` arm giving `value`: the variant's value edited. */
		const valued = (value: string): StoredFlag => ({
			...hero,
			filters: {
				...hero.filters,
				rules: hero.filters.rules.map((rule) =>
					rule.rule_type === "experiment"
						? {
								...rule,
								variants: rule.variants.map((arm) =>
									arm.key === "bold" ? { ...arm, value } : arm,
								),
							}
						: rule,
				),
			},
		});
		/** A flag that is no experiment's: a rollout to everyone. */
		const banner = (rollout: number): StoredFlag => ({
			...experiment(5, "banner", "control"),
			filters: {
				version: 2,
				return_type: "boolean",
				default_value: null,
				rules: [
					{
						id: "00000000-0000-4000-8000-000000000005",
						rule_type: "percentage_rollout",
						targeting: { properties: [] },
						rollout_percentage: rollout,
						on_rollout_miss: "return_default",
						assignment_algorithm: "sha1_60_v1",
						seed: "seed-5",
						value: true,
					},
				],
			},
		});
		let rendered = 0;
		const handler = async (context: PageContext) => {
			rendered++;
			const view = await context.view();
			return new Response(
				`<!doctype html><html><head></head><body><script>view=${JSON.stringify(view)}</script></body></html>`,
				{ headers: { "content-type": "text/html", "cache-control": "public, s-maxage=60" } },
			);
		};
		// Each the feed after an edit: the page's vector, `hero:bold`, the same throughout.
		const editions: Array<[string, StoredFlag[], "hit" | "miss", string]> = [
			["the first feed", [hero], "miss", '"value":"bold"'],
			["another flag made", [hero, banner(100)], "hit", '"value":"bold"'],
			["that flag's rollout edited", [hero, banner(30)], "hit", '"value":"bold"'],
			["the variant's value edited", [valued("bolder")], "miss", '"value":"bolder"'],
			[
				"an experiment launched",
				[valued("bolder"), experiment(2, "pricing", "control")],
				"miss",
				'"pricing"',
			],
			["it ended, the view as before", [valued("bolder")], "hit", '"value":"bolder"'],
		];
		let n = 0;
		for (const [what, flags, expected, shows] of editions) {
			const options = await deployment(`vv-edit-${n++}`, flags);
			const before = rendered;
			const response = await handle(at("/edited", { cookie: visitor("ada") }), handler, options);
			const html = await response.text();
			expect(response.headers.get("server-timing"), what).toContain(`variant ${expected}`);
			expect(rendered - before, what).toBe(expected === "hit" ? 0 : 1);
			expect(html.slice(html.indexOf("<body>")), what).toContain(shows);
			await settle();
		}
	});

	it("never keeps a page written with the visitor's own snapshot, read before it returns or as it streams", async () => {
		const options = await deployment("vv-snapshot", [experiment(1, "hero", "bold")]);
		const encoder = new TextEncoder();
		// As `ploventContext` dehydrates it: the visitor's id in the page's own body.
		const before = async (context: PageContext) => {
			const snapshot = await context.snapshot();
			return new Response(
				`<!doctype html><html><head></head><body><script>ctx=${JSON.stringify(snapshot?.distinctId)}</script></body></html>`,
				{ headers: { "content-type": "text/html", "cache-control": "public, s-maxage=60" } },
			);
		};
		// A streaming render that reads it once its shell is out.
		const streaming = (context: PageContext) => {
			let step = 0;
			return new Response(
				new ReadableStream<Uint8Array>({
					async pull(controller) {
						if (step++ === 0) {
							controller.enqueue(encoder.encode("<!doctype html><html><head></head><body>"));
							return;
						}
						const snapshot = await context.snapshot();
						controller.enqueue(
							encoder.encode(
								`<script>ctx=${JSON.stringify(snapshot?.distinctId)}</script></body></html>`,
							),
						);
						controller.close();
					},
				}),
				{ headers: { "content-type": "text/html", "cache-control": "public, s-maxage=60" } },
			);
		};
		for (const [what, handler] of [
			["before", before],
			["streaming", streaming],
		] as const) {
			let calls = 0;
			const counted = (context: PageContext) => {
				calls++;
				return handler(context);
			};
			const first = await handle(at(`/own-${what}`, { cookie: visitor("ada") }), counted, options);
			expect(await first.text(), what).toContain('ctx="ada"');
			await settle();
			const second = await handle(
				at(`/own-${what}`, { cookie: visitor("grace") }),
				counted,
				options,
			);
			const html = await second.text();
			expect(html, what).not.toContain('"ada"');
			expect(html, what).toContain('ctx="grace"');
			expect(calls, what).toBe(2);
			await settle();
		}
	});

	it("neither serves nor keeps a page for a request carrying the site's own cookies, but Plovent's and Cloudflare's", async () => {
		const options = await deployment("vv-cookies", [experiment(1, "hero", "bold")]);
		const { seen, handler } = site();
		// Kept for a visitor carrying only Plovent's and Cloudflare's own.
		const own = `${visitor("ada")}; __ph_opt_in_out_${TOKEN}=1; __cf_bm=abc; _cfuvid=def`;
		await (await handle(at("/cookies", { cookie: own }), handler, options)).text();
		await settle();
		expect(seen).toHaveLength(1);
		// A session of the site's own: rendered for them, never served the kept page, nor kept.
		for (let n = 0; n < 2; n++) {
			const response = await handle(
				at("/cookies", { cookie: `${visitor("grace")}; session=s3cr3t` }),
				handler,
				options,
			);
			expect(response.headers.get("server-timing")).not.toContain("variant hit");
			expect(await response.text()).toContain(`<main>hero=bold #${2 + n}</main>`);
			await settle();
		}
		expect(seen).toHaveLength(3);
		// And the kept page is still the one rendered without it.
		const later = await handle(at("/cookies", { cookie: visitor("lin") }), handler, options);
		expect(await later.text()).toContain("<main>hero=bold #1</main>");
		expect(seen).toHaveLength(3);
		// A paid visitor's analytics and ad cookies are no session: served the kept page.
		const paid = await handle(
			at("/cookies", {
				cookie: `${visitor("mo")}; _ga=GA1.1.1.2; _ga_ABC=GS1.1; _gcl_aw=GCL.1.x; _fbp=fb.1.2.3; _fbc=fb.1.2.IwAR; hubspotutk=abc; _hjSession_1=e30`,
			}),
			handler,
			options,
		);
		expect(paid.headers.get("server-timing")).toContain("variant hit");
		expect(await paid.text()).toContain("<main>hero=bold #1</main>");
		expect(seen).toHaveLength(3);
		await settle();
	});

	it("takes for the site's own only the cookies it says its handler reads, or none it passes over", async () => {
		const base = await deployment("vv-site-cookies", [experiment(1, "hero", "bold")]);
		const { seen, handler } = site();
		const ignoring = { ...base, bootstrap: { variantCacheCookies: { ignore: ["theme"] } } };
		const reading = { ...base, bootstrap: { variantCacheCookies: { reads: ["sid"] } } };
		await (await handle(at("/prefs", { cookie: visitor("ada") }), handler, ignoring)).text();
		await settle();
		expect(seen).toHaveLength(1);
		for (const [what, cookie, options, hit] of [
			["passed over", "theme=dark", ignoring, true],
			["not passed over", "consent=yes", ignoring, false],
			["not read", "theme=dark; consent=yes", reading, true],
			["read", "sid=s3cr3t", reading, false],
		] as const) {
			const response = await handle(
				at("/prefs", { cookie: `${visitor("grace")}; ${cookie}` }),
				handler,
				options,
			);
			const timing = response.headers.get("server-timing") ?? "";
			expect(timing.includes("variant hit"), what).toBe(hit);
			await response.text();
			await settle();
		}
		expect(seen).toHaveLength(3);
	});

	it("keeps no page whose scripts run under a nonce: given, in its policy, or in its body", async () => {
		const options = await deployment("vv-nonce", [experiment(1, "hero", "bold")]);
		const cases: Array<
			[string, Partial<typeof options> & { nonce?: string }, Record<string, string>, string]
		> = [
			["given", { nonce: "n0nce" }, {}, ""],
			[
				"policy",
				{},
				{ "content-security-policy": "script-src 'nonce-abc123' 'strict-dynamic'" },
				"",
			],
			[
				"report-only",
				{},
				{ "content-security-policy-report-only": "script-src 'nonce-abc123'" },
				"",
			],
			["body", {}, {}, '<script nonce="abc123">1</script>'],
		];
		for (const [what, more, headers, body] of cases) {
			const { seen, handler } = site("public, s-maxage=60", headers);
			const withBody = async (context: PageContext) => {
				const response = await handler(context);
				const html = (await response.text()).replace("</body>", `${body}</body>`);
				return new Response(html, response);
			};
			for (let n = 0; n < 2; n++) {
				await (
					await handle(at(`/nonce-${what}`, { cookie: visitor("ada") }), withBody, {
						...options,
						...more,
					})
				).text();
				await settle();
			}
			expect(seen, what).toHaveLength(2);
		}
	});

	it("decides a cookieless first visit by their visit's daily hash, as their browser's /flags does, and keeps nothing", async () => {
		const salts = new MemoryCookielessStore();
		const given = {
			mode: 2,
			salts: await projectSaltsFor(salts, "cookieless-first", Date.now()),
			strict: ["DE"],
		};
		const flags = [
			experiment(1, "hero", "bold"),
			experiment(2, "pricing", "annual", ["control", "annual"]),
		];
		const options = await deployment("cookieless-first", flags, {
			modes: { 1: "visit_days", 2: "control" },
			cookieless: given,
			consent: { ask: "required" },
		});
		const { seen, handler } = site("private");
		const visit = (country: string) =>
			new Request("https://site.example.com/cookieless-landing", {
				headers: {
					accept: "text/html",
					"cf-connecting-ip": "203.0.113.7",
					"cf-ipcountry": country,
					"user-agent": UA,
				},
			});
		const response = await handle(visit("FR"), handler, options);
		const html = await response.text();
		// No id, no cookie: the page is written for posthog-js's sentinel, which their browser is.
		expect(response.headers.get("set-cookie")).toBeNull();
		const bootstrap = bootstrapOf(html) as {
			distinctId: string;
			consent: unknown;
			response: {
				flags: Record<string, { metadata: { variant_key: string }; reason: { code: string } }>;
			};
		};
		expect(bootstrap.distinctId).toBe("$posthog_cookieless");
		// Asked as the site says; counted by the hash, as the project's own rule asks no one in France.
		expect(bootstrap.consent).toEqual({
			required: true,
			country: "FR",
			count: "hash",
			before_answer: "by_country",
		});
		// Split by the visit's day where the experiment says so; held in control where it does not.
		expect(bootstrap.response.flags.hero).toMatchObject({
			metadata: { variant_key: "bold" },
			reason: { code: "experiment_split" },
		});
		expect(bootstrap.response.flags.pricing).toMatchObject({
			metadata: { variant_key: "control" },
			reason: { code: "cookieless_control" },
		});
		expect(seen[0]?.variants).toEqual({ hero: "bold" });
		expect(response.headers.get("server-timing")).toContain("visitor cookieless, flags local");
		// The hash is never the page's.
		expect(html).not.toMatch(/cookieless_[A-Za-z0-9+/]{16}/u);

		// In a country that reads the rule strictly, every experiment's control.
		const strict = bootstrapOf(
			await (await handle(visit("DE"), handler, options)).text(),
		) as typeof bootstrap;
		expect(strict.response.flags.hero).toMatchObject({
			metadata: { variant_key: "control" },
			reason: { code: "cookieless_control" },
		});
		expect(seen[1]?.variants).toEqual({});

		// No one who said no, nor a bot, is decided for: the page says what was decided, and no more.
		for (const [what, headers] of [
			["said no", { "sec-gpc": "1" }],
			["a bot", { "user-agent": "Googlebot/2.1 (+http://www.google.com/bot.html)" }],
		] as const) {
			const request = new Request(visit("FR"), {
				headers: { ...Object.fromEntries(visit("FR").headers), ...headers },
			});
			const written = bootstrapOf(await (await handle(request, handler, options)).text()) as {
				response?: unknown;
			} | null;
			expect(written?.response, what).toBeUndefined();
		}
		// Over the internet the feed carries no salts: the page says what was decided, and no more.
		const bare = await deployment("cookieless-bare", flags, {
			modes: { 1: "visit_days" },
			consent: { ask: "required" },
		});
		const without = bootstrapOf(await (await handle(visit("FR"), handler, bare)).text());
		expect(without).toEqual({
			consent: { required: true, country: "FR", count: "hash", before_answer: "by_country" },
		});
	});

	it("gives a kept page to a visitor of another country with how their own is counted, never the first's", async () => {
		const salts = new MemoryCookielessStore();
		const options = await deployment("count-shared", [experiment(1, "hero", "bold")], {
			modes: { 1: "visit_days" },
			cookieless: {
				mode: 2,
				salts: await projectSaltsFor(salts, "count-shared", Date.now()),
				strict: ["DE"],
			},
			consent: { ask: "required" },
			rule: { required: ["GB", "FR", "DE"], unknown_country: true },
		});
		const { seen, handler } = site();
		const visit = (country: string, ip: string) =>
			new Request("https://site.example.com/count-landing", {
				headers: {
					accept: "text/html",
					"cf-connecting-ip": ip,
					"cf-ipcountry": country,
					"user-agent": UA,
				},
			});
		// The UK's visitor, counted by the count cookie, which their page sets: the page is kept
		// for the next shown its variant, as the handler rendered it.
		const first = await handle(visit("GB", "203.0.113.7"), handler, options);
		const british = await first.text();
		expect(british).toContain("<main>hero=bold #1</main>");
		expect(first.headers.get("server-timing")).toContain("variant miss");
		expect(first.headers.get("set-cookie")).toContain(`plovent_count_${TOKEN}=`);
		expect(first.headers.get("cache-control")).toBe("private");
		expect((bootstrapOf(british) as { consent?: unknown }).consent).toEqual({
			required: true,
			country: "GB",
			count: "cookie",
			before_answer: "by_country",
		});
		await settle();
		// France's, counted by the hash: the same page, their own head, and no cookie.
		const second = await handle(visit("FR", "198.51.100.9"), handler, options);
		const french = await second.text();
		expect(seen).toHaveLength(1);
		expect(second.headers.get("server-timing")).toContain("variant hit");
		expect(french).toContain("<main>hero=bold #1</main>");
		expect((bootstrapOf(french) as { consent?: unknown }).consent).toEqual({
			required: true,
			country: "FR",
			count: "hash",
			before_answer: "by_country",
		});
		expect(french).not.toContain('"count":"cookie"');
		expect(second.headers.get("set-cookie")).toBeNull();
		expect(second.headers.get("cache-control")).toBe("private");
		// And the UK's next, the cookie theirs to keep again.
		const third = await handle(visit("GB", "203.0.113.8"), handler, options);
		const again = await third.text();
		expect(seen).toHaveLength(1);
		expect((bootstrapOf(again) as { consent?: unknown }).consent).toEqual({
			required: true,
			country: "GB",
			count: "cookie",
			before_answer: "by_country",
		});
		expect(third.headers.get("set-cookie")).not.toBe(first.headers.get("set-cookie"));
		await settle();
	});

	it("says whether the visitor is returning to the flags it decides: the cookie named them, or a first visit's was made", async () => {
		const returning: StoredFlag = {
			...experiment(9, "returning", "bold"),
			filters: {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [
					{
						id: "00000000-0000-4000-8000-000000000099",
						rule_type: "targeted_release",
						targeting: {
							properties: [
								{ type: "person", key: "$request.returning", operator: "exact", value: true },
							],
						},
						value: true,
					},
				],
			},
		} as StoredFlag;
		const options = await deployment("returning", [returning], { consent: { ask: "none" } });
		const valueOf = async (request: Request) =>
			(
				bootstrapOf(await (await handle(request, () => page(), options)).text()) as {
					response: { flags: Record<string, { value: unknown }> };
				}
			).response.flags.returning?.value;
		expect(await valueOf(at("/r", { cookie: visitor("ada") }))).toBe(true);
		expect(await valueOf(at("/r"))).toBe(false);
	});

	it("keeps none where a route's experiments make more pages than the cap, and says so", async () => {
		const many = [1, 2, 3, 4, 5].map((id) => experiment(id, `test-${id}`, "bold"));
		const options = await deployment("vv-cap", many);
		const { seen, handler } = site();
		for (let n = 0; n < 2; n++) {
			const response = await handle(at("/many", { cookie: visitor("ada") }), handler, options);
			expect(response.headers.get("server-timing")).toContain("variant over cap");
			await response.text();
			await settle();
		}
		expect(seen).toHaveLength(2);
		expect(Object.keys(seen[0]?.variants ?? {})).toHaveLength(5);
		// Four experiments of two arms are 15 pages besides the control's: within it.
		const four = await deployment("vv-cap-4", many.slice(0, 4));
		const kept = site();
		for (let n = 0; n < 2; n++) {
			const response = await handle(at("/four", { cookie: visitor("ada") }), kept.handler, four);
			await response.text();
			await settle();
		}
		expect(kept.seen).toHaveLength(1);
		// And naming a route's flags counts only those.
		const named = site();
		for (let n = 0; n < 2; n++) {
			const response = await handle(at("/named", { cookie: visitor("ada") }), named.handler, {
				...options,
				bootstrap: { flagKeys: ["test-1", "test-2"] },
			});
			await response.text();
			await settle();
		}
		expect(named.seen).toHaveLength(1);
	});
});

describe("a first visit, and the Worker's own handler", () => {
	it("is served as it is, with the Ray ID", async () => {
		const response = await exports.default.fetch(
			new Request("https://site.example.com/", { headers: { accept: "text/html", "cf-ray": RAY } }),
		);
		const html = await response.text();
		expect(html).not.toContain("__PLOVENT_BOOTSTRAP__");
		expect(response.headers.get("server-timing")).toContain(`cf-ray;desc="${RAY}"`);
	});

	it("serves a body the handler compressed itself as it is, compressed once", async () => {
		const PAGE = "<!doctype html><html><head><title>Site</title></head><body>Hi</body></html>";
		// Read as a browser reads it: what `Content-Encoding` says, undone once.
		const read = async (response: Response) => {
			expect(response.headers.get("content-encoding")).toBe("gzip");
			return response.text();
		};
		// A page, so both of Plovent's headers go on it: the Ray ID's, and its own step's.
		const page = await exports.default.fetch(
			new Request("https://site.example.com/precompressed", {
				headers: { accept: "text/html", "cf-ray": RAY },
			}),
		);
		expect(page.headers.get("server-timing")).toMatch(
			new RegExp(`^cf-ray;desc="${RAY}", plovent;dur=\\d+\\.\\d;desc="`, "u"),
		);
		expect(await read(page)).toBe(PAGE);
		// And anything else the Worker answers, which gets the Ray ID alone.
		const asset = await exports.default.fetch(
			new Request("https://site.example.com/precompressed", { headers: { "cf-ray": RAY } }),
		);
		expect(asset.headers.get("server-timing")).toBe(`cf-ray;desc="${RAY}"`);
		expect(await read(asset)).toBe(PAGE);
	});
});

describe("cloudflare:workers' tracing", () => {
	/** The real API, as this workerd has it (the span API is in workerd since 2026-09-04). */
	interface RealSpan {
		readonly isTraced: boolean;
		setAttributes: (attributes: Record<string, unknown>) => RealSpan;
		spanContext?: () => { readonly traceId?: string } | undefined;
	}
	interface RealTracing {
		getActiveSpan: () => RealSpan | undefined;
		startActiveSpan: <T>(name: string, run: (span: RealSpan) => T) => T;
	}
	const realTracing = async () =>
		((await import("cloudflare:workers")) as unknown as { tracing: RealTracing }).tracing;

	/**
	 * Runs `body` in an active span of the real API, the span's own
	 * `setAttributes` watched (and still called): the attributes are written
	 * only, never read back, so this is how a test sees them.
	 */
	const watched = async (body: () => Promise<unknown>) => {
		const tracing = await realTracing();
		return tracing.startActiveSpan("request", async (span) => {
			const set: Array<Record<string, unknown>> = [];
			const returned: unknown[] = [];
			const original = span.setAttributes;
			Object.assign(span, {
				setAttributes(attributes: Record<string, unknown>) {
					set.push(attributes);
					const result = original.call(span, attributes);
					returned.push(result);
					return result;
				},
			});
			await body();
			return { set, returned, span };
		});
	};

	it("is this runtime's, with the span API", async () => {
		const tracing = await realTracing();
		expect(tracing.getActiveSpan).toBeTypeOf("function");
		expect(tracing.startActiveSpan).toBeTypeOf("function");
	});

	it("takes the visitor, their session and the release on the active span", async () => {
		const visitor = visitorOf(navigation({ cookie }), TOKEN);
		const { set, returned, span } = await watched(() => annotateSpan(visitor, { release: "1.0" }));
		// The anonymous id, never the distinct id.
		expect(set).toEqual([
			{ "user.id": ANONYMOUS, "plovent.identified": true, "plovent.release": "1.0" },
		]);
		// The runtime took them: `setAttributes` returns the span, as it does since 2026-08-05.
		expect(returned).toEqual([span]);
	});

	it("names the session where the page's tracing headers say it, and never an email", async () => {
		const visitor = visitorOf(
			navigation({
				"x-plovent-distinct-id": "ada@example.com",
				"x-plovent-anonymous-id": ANONYMOUS,
				"x-plovent-session-id": SESSION,
				"x-plovent-window-id": WINDOW,
			}),
			TOKEN,
		);
		const { set } = await watched(() => annotateSpan(visitor, { release: "1.0" }));
		expect(set[0]).toMatchObject({
			"user.id": ANONYMOUS,
			"session.id": SESSION,
			"plovent.window_id": WINDOW,
		});
		expect(JSON.stringify(set)).not.toContain("ada@example.com");
	});

	it("names no one where the visitor's anonymous id is unknown", async () => {
		// An identified visitor's cookie from before anonymous ids were kept.
		const before = `${identityCookieName(TOKEN)}=${encodeURIComponent(
			serializeIdentityCookie({ distinctId: "ada@example.com", isIdentified: true }),
		)}`;
		const { set } = await watched(() =>
			annotateSpan(visitorOf(navigation({ cookie: before }), TOKEN), { release: "1.0" }),
		);
		expect(set).toEqual([{ "plovent.identified": true, "plovent.release": "1.0" }]);
	});

	it("never fails a request where nothing is traced", async () => {
		// Locally, workerd records no trace: outside a span the code started,
		// `getActiveSpan()` is a span that keeps nothing (`isTraced` is false, its ids
		// all zeros; before workerd 2026-11-27 it was undefined). On Cloudflare, with
		// traces on, it is the invocation's root span, which Issues and traces show.
		// That half is a deployment's to check.
		const tracing = await realTracing();
		const span = tracing.getActiveSpan();
		expect(span?.isTraced ?? false).toBe(false);
		expect(span?.spanContext?.()?.traceId ?? "0").toMatch(/^0+$/u);
		const visitor = visitorOf(navigation({ cookie }), TOKEN);
		await expect(annotateSpan(visitor, { release: "1.0" })).resolves.toBeUndefined();
	});
});

describe("capture from the site's own address, in workerd", () => {
	it("streams a visitor's batch on to the deployment as it came", async () => {
		const sent: { url: string; body: string; place: string | null }[] = [];
		const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			sent.push({
				url: request.url,
				body: await request.text(),
				place: request.headers.get("x-plovent-visitor"),
			});
			return new Response(null, { status: 200 });
		}) as typeof globalThis.fetch;
		const response = await proxyCapture(
			new Request("https://example.com/_p/i/v0/e/", { method: "POST", body: "a".repeat(100_000) }),
			{ firstParty: true, fetch, host: "https://plovent.example.com" },
		);
		expect(response?.status).toBe(200);
		expect(sent).toEqual([
			{
				url: "https://plovent.example.com/posthog/i/v0/e/",
				body: "a".repeat(100_000),
				place: "%7B%7D",
			},
		]);
	});

	it("streams it over the internet with the proxy secret where no binding reaches, as the site's Worker on another account", async () => {
		const sent: { request: Request; body: string }[] = [];
		const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			sent.push({ request, body: await request.text() });
			return new Response(null, { status: 200 });
		}) as typeof globalThis.fetch;
		const secret = `prx_${"k".repeat(43)}`;
		const response = await proxyCapture(
			new Request("https://example.com/_p/e/", {
				method: "POST",
				body: "a".repeat(100_000),
				headers: { "cf-connecting-ip": "2001:db8::1" },
			}),
			{
				fetch,
				env: { PLOVENT_PROXY_SECRET: secret, PLOVENT_HOST: "https://plovent.example.com" },
			},
		);
		expect(response?.status).toBe(200);
		const forwarded = sent[0]?.request;
		expect(forwarded?.url).toBe("https://plovent.example.com/posthog/e/");
		expect(sent[0]?.body).toBe("a".repeat(100_000));
		expect(forwarded?.headers.get("x-plovent-proxy")).toBe(secret);
		expect(forwarded?.headers.get("x-plovent-client-ip")).toBe("2001:db8::1");
		expect(forwarded?.headers.get("cf-connecting-ip")).toBeNull();
	});

	it("answers 503, saying what to set, with neither", async () => {
		const response = await proxyCapture(
			new Request("https://example.com/_p/e/", { method: "POST", body: "x" }),
			{ firstParty: true, env: {} },
		);
		expect(response?.status).toBe(503);
		expect(await response?.text()).toContain("PLOVENT_PROXY_SECRET");
	});
});

describe("a page's view recorded on the site's server", () => {
	const viewed = () => {
		const sent: Array<Record<string, unknown>> = [];
		const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			if (new URL(request.url).pathname === "/posthog/batch/") sent.push(await request.json());
			return Response.json({ status: 1 });
		}) as typeof globalThis.fetch;
		return { sent, fetch };
	};
	const titled = (title: string) =>
		new Response(
			`<!doctype html><html><head><meta charset=utf-8><title>${title}</title></head><body><svg><title>Logo</title></svg>Hi</body></html>`,
			{ headers: { "content-type": "text/html; charset=utf-8" } },
		);

	it("carries the page's title, read from its head as it streams, and serves the page unchanged", async () => {
		const { sent, fetch } = viewed();
		const response = await handle(
			navigation({ "sec-fetch-dest": "document" }),
			() => titled("Fish &amp; Chips\n  &#8212; Menu"),
			{
				projectToken: TOKEN,
				host: "https://plovent.example.com",
				pageviews: true,
				fetch,
				bootstrap: false,
				consent: { ask: "none" },
			},
		);
		expect(await response.text()).toBe(
			"<!doctype html><html><head><meta charset=utf-8><title>Fish &amp; Chips\n  &#8212; Menu</title></head><body><svg><title>Logo</title></svg>Hi</body></html>",
		);
		await settle();
		const batch = sent[0]?.batch as
			| Array<{ event: string; properties: Record<string, unknown> }>
			| undefined;
		const event = batch?.[0];
		expect(event?.event).toBe("$pageview");
		expect(event?.properties.title).toBe("Fish & Chips — Menu");
		expect(event?.properties.$pathname).toBe("/");
	});

	it("sends it with the runtime's own fetch over the internet, called as the runtime allows", async () => {
		// workerd refuses its `fetch` called as another object's method ("Illegal invocation"),
		// as a route's `send(…)` once called it: stood in for here, as the runtime checks it.
		const sent: Array<Record<string, unknown>> = [];
		const runtime = globalThis.fetch;
		globalThis.fetch = async function (
			this: unknown,
			input: RequestInfo | URL,
			init?: RequestInit,
		) {
			if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
			const request = new Request(input, init);
			if (new URL(request.url).pathname === "/posthog/batch/") sent.push(await request.json());
			return Response.json({ status: 1 });
		} as typeof globalThis.fetch;
		try {
			const response = await handle(
				navigation({ "sec-fetch-dest": "document" }),
				() => titled("Hi"),
				{
					projectToken: TOKEN,
					pageviews: true,
					bootstrap: false,
					consent: { ask: "none" },
					env: {
						PLOVENT_PROXY_SECRET: `prx_${"k".repeat(43)}`,
						PLOVENT_HOST: "https://plovent.example.com",
					},
				},
			);
			await response.text();
			await settle();
		} finally {
			globalThis.fetch = runtime;
		}
		const batch = sent[0]?.batch as Array<{ event: string }> | undefined;
		expect(batch?.[0]?.event).toBe("$pageview");
	});

	it("goes without a title for a page with none", async () => {
		const { sent, fetch } = viewed();
		const response = await handle(
			navigation({ "sec-fetch-dest": "document" }),
			() =>
				new Response("<!doctype html><p>No head", {
					headers: { "content-type": "text/html" },
				}),
			{
				projectToken: TOKEN,
				host: "https://plovent.example.com",
				pageviews: true,
				fetch,
				bootstrap: false,
				consent: { ask: "none" },
			},
		);
		await response.text();
		await settle();
		const batch = sent[0]?.batch as Array<{ properties: Record<string, unknown> }> | undefined;
		const event = batch?.[0];
		expect(event?.properties).not.toHaveProperty("title");
	});
});

describe("what a search crawler was answered (API.md §5.49)", () => {
	const GOOGLEBOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
	const crawled = () => {
		const sent: Array<Record<string, unknown>> = [];
		const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			if (new URL(request.url).pathname === "/posthog/served") {
				const body = (await request.json()) as Record<string, unknown>;
				if (body.kind === "crawl") sent.push(body);
			}
			return new Response(null, { status: 204 });
		}) as typeof globalThis.fetch;
		return { sent, fetch };
	};
	const options = (fetch: typeof globalThis.fetch) => ({
		projectToken: "phc_worker_crawls",
		host: "https://plovent.example.com",
		fetch,
		bootstrap: false as const,
		consent: { ask: "none" as const },
	});
	const HTML = (head: string) =>
		`<!doctype html><html><head><meta charset=utf-8>${head}<title>Site</title></head><body><meta name=robots content=noindex>Hi</body></html>`;
	const crawl = (path: string) =>
		new Request(`https://site.example.com${path}`, {
			headers: { accept: "text/html,application/xhtml+xml", "user-agent": GOOGLEBOT },
		});

	it("reads noindex and the canonical from the page's head as it streams, and serves the page unchanged", async () => {
		const { sent, fetch } = crawled();
		const body = HTML(
			'<meta name="googlebot" content="noindex, nofollow"><link rel="canonical" href="https://site.example.com/pricing/">',
		);
		const response = await handle(
			crawl("/pricing"),
			() => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } }),
			options(fetch),
		);
		expect(await response.text()).toBe(body);
		await settle();
		expect(sent).toEqual([
			{
				api_key: "phc_worker_crawls",
				host: "site.example.com",
				path: "/pricing",
				kind: "crawl",
				status: 200,
				redirect: null,
				noindex: true,
				canonical: "/pricing/",
			},
		]);
	});

	it("says a page with its own canonical is `self`, one with none `none`, and reads nothing past the head", async () => {
		const { sent, fetch } = crawled();
		for (const [path, head] of [
			["/a", '<link rel="canonical" href="/a">'],
			["/b", ""],
		] as const) {
			const response = await handle(
				crawl(path),
				() => new Response(HTML(head), { headers: { "content-type": "text/html" } }),
				options(fetch),
			);
			await response.text();
		}
		await settle();
		expect(sent.map((one) => [one.path, one.canonical, one.noindex])).toEqual([
			["/a", "self", false],
			["/b", "none", false],
		]);
	});
});
