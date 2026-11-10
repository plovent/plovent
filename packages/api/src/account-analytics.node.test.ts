/**
 * What Cloudflare already measures of a project's site (API.md §5.50, §4.9):
 * Web Analytics' Core Web Vitals and Turnstile's outcomes, read from the
 * GraphQL Analytics API, faked here as its documented datasets answer, and
 * the `web_vitals` question's site side through DuckDB. Nothing here reaches
 * Cloudflare.
 */

import { execFileSync } from "node:child_process";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine, sessionId } from "@plovent/query/made";
import * as v from "valibot";
import { afterAll, describe, expect, it } from "vitest";
import {
	pathKey,
	readTurnstile,
	readVitals,
	turnstileReaderOf,
	vitalsReaderOf,
} from "./account-analytics.ts";
import { type ApiEnv, type BotFacts, handleApi } from "./api.ts";
import { type Fetcher, GRAPHQL_URL } from "./crawlers.ts";
import { memoryEndpointCache } from "./endpoints.ts";
import { Bots, WebVitalsAnswer } from "./schema.ts";
import { MemoryTokenStore } from "./tokens.ts";
import { joinWebVitals, lcpRating } from "./webvitals.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const DAY = 86_400_000;
const NOW = Date.parse("2026-11-10T12:00:00Z");
const week = { from: new Date(NOW - 7 * DAY), to: new Date(NOW) };
const scope = { account: ACCOUNT, hosts: ["shop.example.com"], token: "tok" };

type Groups = Record<string, unknown[]>;

interface Fake {
	fetch: Fetcher;
	asked: string[];
}

/**
 * Cloudflare's GraphQL API at the account, as far as these reads go: a
 * dataset's settings, and each aliased read answered from `reads` by its
 * alias (`t…` Turnstile's span reads, all from `t`).
 */
function cloudflare(
	options: {
		settings?: Record<string, unknown> | null;
		reads?: Groups;
		errors?: string[];
		/** Refuses `hostname_in`, as a dataset that can't be filtered by it would. */
		noHostFilter?: boolean;
		accounts?: unknown[];
	} = {},
): Fake {
	const asked: string[] = [];
	const fetch: Fetcher = async (url, init) => {
		expect(url).toBe(GRAPHQL_URL);
		expect(new Headers(init.headers).get("authorization")).toBe("Bearer tok");
		const { query } = JSON.parse(String(init.body)) as { query: string };
		asked.push(query);
		expect(query).toContain(`accountTag: "${ACCOUNT}"`);
		const fail = (messages: string[]) =>
			Response.json({ data: null, errors: messages.map((message) => ({ message })) });
		if (options.errors) return fail(options.errors);
		if (options.accounts)
			return Response.json({ data: { viewer: { accounts: options.accounts } } });
		if (query.includes("settings {")) {
			const dataset = /settings \{ (\w+) \{/.exec(query)?.[1] as string;
			if (options.settings === null) return fail(["unknown field settings"]);
			return Response.json({
				data: { viewer: { accounts: [{ settings: { [dataset]: options.settings ?? {} } }] } },
			});
		}
		if (options.noHostFilter && query.includes("hostname_in")) {
			return fail(['unknown arg "hostname_in" in filter']);
		}
		const aliases = [...query.matchAll(/(\w+): (?:rum|turnstile)\w+\(/g)].map(
			(match) => match[1] as string,
		);
		const reads = options.reads ?? {};
		return Response.json({
			data: {
				viewer: {
					accounts: [
						Object.fromEntries(
							aliases.map((alias) => [alias, reads[/^t\d+$/.test(alias) ? "t" : alias] ?? []]),
						),
					],
				},
			},
		});
	};
	return { fetch, asked };
}

const path = (requestPath: string, count: number) => ({ count, dimensions: { requestPath } });

/** Two paths: a fast home page and a slow checkout, Cloudflare's times in microseconds. */
const VITALS: Groups = {
	pages: [
		{
			count: 900,
			quantiles: {
				largestContentfulPaintP75: 1_800_000,
				interactionToNextPaintP75: 120_000,
				cumulativeLayoutShiftP75: 0.02,
			},
			dimensions: { requestPath: "/" },
		},
		{
			count: 300,
			quantiles: {
				largestContentfulPaintP75: "4600000",
				interactionToNextPaintP75: -1,
				cumulativeLayoutShiftP75: 0.31,
			},
			dimensions: { requestPath: "/checkout/" },
		},
	],
	lcp_measured: [path("/", 900), path("/checkout/", 300)],
	lcp_good: [path("/", 810), path("/checkout/", 60)],
	lcp_poor: [path("/", 9), path("/checkout/", 180)],
	inp_measured: [path("/", 400)],
	inp_good: [path("/", 380)],
	inp_poor: [],
	cls_measured: [path("/", 900), path("/checkout/", 300)],
	cls_good: [path("/", 880), path("/checkout/", 30)],
	cls_poor: [path("/checkout/", 240)],
};

describe("Core Web Vitals, from Cloudflare Web Analytics", () => {
	it("reads each path's loads, p75s and ratings, by the project's hosts, leaving bots out", async () => {
		const fake = cloudflare({
			settings: { maxDuration: 31 * 86_400, notOlderThan: 183 * 86_400 },
			reads: VITALS,
		});
		const read = await readVitals(scope, week, NOW, fake.fetch);
		expect(read.status).toBe("ok");
		expect(fake.asked).toHaveLength(2);
		expect(fake.asked[0]).toContain(
			"rumWebVitalsEventsAdaptiveGroups { enabled maxDuration notOlderThan maxPageSize }",
		);
		const query = fake.asked[1] as string;
		expect(query).toContain(
			'pages: rumWebVitalsEventsAdaptiveGroups(limit: 200, orderBy: [count_DESC], filter: { datetime_geq: "2026-11-03T12:00:00Z", datetime_leq: "2026-11-10T11:59:59Z", requestHost_in: ["shop.example.com"], bot: 0 })',
		);
		expect(query).toContain(
			"quantiles { largestContentfulPaintP75 interactionToNextPaintP75 cumulativeLayoutShiftP75 } dimensions { requestPath }",
		);
		expect(query).toContain("lcp_good: rumWebVitalsEventsAdaptiveGroups(");
		expect(query).toContain("largestContentfulPaint_gt: 0, largestContentfulPaint_leq: 2500000");
		expect(query).toContain("interactionToNextPaint_gt: 500000");
		expect(query).toContain("cumulativeLayoutShift_geq: 0, cumulativeLayoutShift_leq: 0.1");
		expect(read.pages).toEqual([
			{
				path: "/",
				page_loads: 900,
				lcp_p75_ms: 1800,
				inp_p75_ms: 120,
				cls_p75: 0.02,
				lcp: { measured: 900, good: 0.9, needs_improvement: 0.09, poor: 0.01 },
				inp: { measured: 400, good: 0.95, needs_improvement: 0.05, poor: 0 },
				cls: { measured: 900, good: 0.9778, needs_improvement: 0.0222, poor: 0 },
			},
			{
				path: "/checkout",
				page_loads: 300,
				lcp_p75_ms: 4600,
				inp_p75_ms: null,
				cls_p75: 0.31,
				lcp: { measured: 300, good: 0.2, needs_improvement: 0.2, poor: 0.6 },
				inp: { measured: 0, good: null, needs_improvement: null, poor: null },
				cls: { measured: 300, good: 0.1, needs_improvement: 0.1, poor: 0.8 },
			},
		]);
	});

	it("reads the window's latest span where the plan answers less, and says so; is lenient on settings", async () => {
		const short = cloudflare({
			settings: { maxDuration: 86_400, notOlderThan: 30 * 86_400 },
			reads: VITALS,
		});
		const read = await readVitals(scope, week, NOW, short.fetch);
		expect(read.status).toBe("partial");
		expect(read.read).toEqual({ from: NOW - DAY, to: NOW });
		expect(read.detail).toContain("Cloudflare answers a day of Web Analytics a query");
		// Settings Cloudflare does not answer: the window as asked.
		const unknown = await readVitals(
			scope,
			week,
			NOW,
			cloudflare({ settings: null, reads: VITALS }).fetch,
		);
		expect(unknown.status).toBe("ok");
		expect(unknown.pages).toHaveLength(2);
		// Fields missing from an answer read as unmeasured, never as a failure.
		const bare = await readVitals(
			scope,
			week,
			NOW,
			cloudflare({
				reads: { pages: [{ count: 5, dimensions: { requestPath: "/a?x=1" } }, { nothing: true }] },
			}).fetch,
		);
		expect(bare.pages).toEqual([
			{
				path: "/a",
				page_loads: 5,
				lcp_p75_ms: null,
				inp_p75_ms: null,
				cls_p75: null,
				lcp: { measured: 0, good: null, needs_improvement: null, poor: null },
				inp: { measured: 0, good: null, needs_improvement: null, poor: null },
				cls: { measured: 0, good: null, needs_improvement: null, poor: null },
			},
		]);
	});

	it("says why where Cloudflare refuses, and what to set where nothing can be read", async () => {
		const refused = await readVitals(
			scope,
			week,
			NOW,
			cloudflare({ errors: ["not authorized for that account"] }).fetch,
		);
		expect(refused.status).toBe("unavailable");
		expect(refused.detail).toContain("Account Analytics Read");
		const none = await readVitals(scope, week, NOW, cloudflare({ accounts: [] }).fetch);
		expect(none.detail).toContain("R2_SQL_ACCOUNT_ID is not this token's to read");
		const reader = (env: Record<string, string>, fetch: Fetcher) =>
			vitalsReaderOf(env, { fetch, cache: memoryEndpointCache(() => NOW) }, () => NOW);
		const fake = cloudflare({ reads: VITALS });
		const full = {
			ACCOUNT_ANALYTICS_TOKEN: "tok",
			R2_SQL_ACCOUNT_ID: ACCOUNT,
			CLOUDFLARE_HOSTS: "shop.example.com",
		};
		expect((await reader({ ...full, CLOUDFLARE_HOSTS: "" }, fake.fetch)(week)).detail).toContain(
			"`cloudflare_hosts`",
		);
		expect(
			(await reader({ ...full, ACCOUNT_ANALYTICS_TOKEN: "" }, fake.fetch)(week)).detail,
		).toContain("needs ACCOUNT_ANALYTICS_TOKEN");
		expect((await reader({ ...full, R2_SQL_ACCOUNT_ID: "" }, fake.fetch)(week)).detail).toContain(
			"R2_SQL_ACCOUNT_ID",
		);
		// Another site of the account is never read.
		const other = await reader(full, fake.fetch)(week, "blog.example.com");
		expect(other.status).toBe("not_configured");
		expect(fake.asked).toHaveLength(0);
		const read = reader(full, fake.fetch);
		expect((await read(week, "Shop.Example.com")).status).toBe("ok");
		const asked = fake.asked.length;
		expect((await read(week, "shop.example.com")).pages).toHaveLength(2);
		expect(fake.asked).toHaveLength(asked);
	});

	it("joins by path alone, and groups the paths by their LCP's rating", () => {
		expect(pathKey("/checkout/?step=2")).toBe("/checkout");
		expect(pathKey("/")).toBe("/");
		expect(lcpRating(2500)).toBe("good");
		expect(lcpRating(4000.1)).toBe("poor");
		const site = new Map([
			["/", { views: 1000, sessions: 800, visitors: 700, conversions: 80 }],
			["/checkout", { views: 300, sessions: 200, visitors: 150, conversions: 4 }],
			["/about", { views: 50, sessions: 40, visitors: 40, conversions: 0 }],
		]);
		const pages = [
			{ path: "/", page_loads: 900, lcp_p75_ms: 1800, inp_p75_ms: 120, cls_p75: 0.02 },
			{ path: "/checkout", page_loads: 300, lcp_p75_ms: 4600, inp_p75_ms: null, cls_p75: 0.31 },
		].map((page) => ({
			...page,
			lcp: { measured: 1, good: 1, needs_improvement: 0, poor: 0 },
			inp: { measured: 1, good: 1, needs_improvement: 0, poor: 0 },
			cls: { measured: 1, good: 1, needs_improvement: 0, poor: 0 },
		}));
		const joined = joinWebVitals(pages, site, true, 2);
		expect(
			joined.rows.map((row) => [
				row.path,
				row.cloudflare?.page_loads ?? null,
				row.views,
				row.conversion_rate,
			]),
		).toEqual([
			["/", 900, 1000, 0.1],
			["/checkout", 300, 300, 0.02],
		]);
		expect(joined.has_more).toBe(true);
		expect(joined.by_lcp).toEqual([
			{
				rating: "good",
				paths: 1,
				page_loads: 900,
				sessions: 800,
				conversions: 80,
				conversion_rate: 0.1,
			},
			{
				rating: "poor",
				paths: 1,
				page_loads: 300,
				sessions: 200,
				conversions: 4,
				conversion_rate: 0.02,
			},
		]);
		const plain = joinWebVitals(pages, site, false, 10);
		expect(plain.rows[2]).toEqual({
			path: "/about",
			cloudflare: null,
			views: 50,
			sessions: 40,
			visitors: 40,
			conversions: null,
			conversion_rate: null,
		});
	});
});

const TURNSTILE: Groups = {
	t: [
		{ count: 100, dimensions: { eventType: "challenge_issued", hostname: "shop.example.com" } },
		{
			count: 70,
			dimensions: { eventType: "challenge_non_interactive_solved", hostname: "shop.example.com" },
		},
		{
			count: 10,
			dimensions: { eventType: "challenge_interactive_solved", hostname: "shop.example.com" },
		},
		{
			count: 75,
			dimensions: {
				eventType: "challenge_non_interactive_siteverify_solved",
				hostname: "shop.example.com",
			},
		},
		{
			count: 3,
			dimensions: {
				eventType: "challenge_siteverify_failed_invalid_token",
				hostname: "shop.example.com",
			},
		},
		{ count: 50, dimensions: { eventType: "challenge_issued", hostname: "elsewhere.example.net" } },
	],
};

describe("Turnstile, from Cloudflare", () => {
	it("counts challenges issued, solved and unsolved, and siteverify's verdicts, on the project's hosts", async () => {
		const fake = cloudflare({
			settings: { maxDuration: 7 * 86_400, notOlderThan: 30 * 86_400 },
			reads: { t: (TURNSTILE.t as unknown[]).slice(0, 5) },
		});
		const read = await readTurnstile(
			scope,
			{ from: new Date(NOW - 14 * DAY), to: new Date(NOW) },
			NOW,
			fake.fetch,
		);
		expect(read).toMatchObject({
			status: "ok",
			filtered: "hostname",
			issued: 200,
			solved: 160,
			unsolved: 40,
			solve_rate: 0.8,
			siteverify: { passed: 150, refused: 6 },
			hosts: [{ host: "shop.example.com", issued: 200, solved: 160 }],
		});
		// Settings, then two spans of a week in one request, kept to the hosts by Cloudflare.
		expect(fake.asked).toHaveLength(2);
		expect(fake.asked[1]).toContain(
			't0: turnstileAdaptiveGroups(limit: 1000, orderBy: [count_DESC], filter: { datetime_geq: "2026-10-27T12:00:00Z", datetime_leq: "2026-11-03T11:59:59Z", hostname_in: ["shop.example.com"] }) { count dimensions { eventType hostname } }',
		);
		expect(fake.asked[1]).toContain("t1: turnstileAdaptiveGroups(");
		expect(read.events[0]).toEqual({ event_type: "challenge_issued", count: 200 });
	});

	it("reads the account's by hostname, kept to the hosts here, where Cloudflare refuses the host filter", async () => {
		const fake = cloudflare({ reads: TURNSTILE, noHostFilter: true });
		const read = await readTurnstile(scope, week, NOW, fake.fetch);
		expect(read.filtered).toBe("read");
		expect(read.issued).toBe(100);
		expect(read.detail).toContain("would not keep Turnstile's events to the project's hosts");
		expect(fake.asked.at(-1)).not.toContain("hostname_in");
		expect(JSON.stringify(read)).not.toContain("elsewhere");
	});

	it("is not configured without hosts, and reads nothing", async () => {
		const fake = cloudflare({ reads: TURNSTILE });
		const read = await turnstileReaderOf(
			{ ACCOUNT_ANALYTICS_TOKEN: "tok", R2_SQL_ACCOUNT_ID: ACCOUNT },
			{ fetch: fake.fetch },
			() => NOW,
		)(week);
		expect(read).toMatchObject({ status: "not_configured", issued: 0, solve_rate: null });
		expect(fake.asked).toHaveLength(0);
	});

	it("is a section of the bot audit, `GET /v0/bots`", async () => {
		const ADMIN = "admin-secret-for-tests";
		const facts = {
			bot_filter: "drop",
			since: "2026-08-10",
			from: "2026-11-04",
			to: "2026-11-10",
			days: [],
			samples: [],
		} as unknown as BotFacts;
		const get = async (env: Partial<ApiEnv>) => {
			const response = await handleApi(
				new Request("https://example.com/v0/bots?date_from=2026-11-04&date_to=2026-11-10", {
					headers: { authorization: `Bearer ${ADMIN}` },
				}),
				{ ADMIN_TOKEN: ADMIN, PROJECT_ID: "test", ...env },
				{
					tokens: new MemoryTokenStore(),
					now: () => NOW,
					bots: async () => facts,
					crawlers: { fetch: cloudflare({ reads: TURNSTILE }).fetch },
				},
			);
			if (!response) throw new Error("not an API path");
			const body = (await response.json()) as Record<string, unknown>;
			expect(response.status, JSON.stringify(body)).toBe(200);
			return v.parse(Bots, body);
		};
		const answered = await get({
			ACCOUNT_ANALYTICS_TOKEN: "tok",
			R2_SQL_ACCOUNT_ID: ACCOUNT,
			CLOUDFLARE_HOSTS: "shop.example.com",
		});
		expect(answered.turnstile).toMatchObject({
			status: "ok",
			hosts: ["shop.example.com"],
			from: "2026-11-04T00:00:00.000Z",
			to: "2026-11-10T12:00:00.000Z",
			issued: 150,
		});
		const unset = await get({});
		expect(unset.turnstile?.status).toBe("not_configured");
	});
});

describe.skipIf(!hasDuckDb())("web_vitals", () => {
	const cleanups: Array<() => void> = [];
	afterAll(() => {
		for (const done of cleanups) done();
	});
	const ADMIN = "admin-secret-for-tests";
	const view = (person: string, at: string, n: number, url: string): Made => ({
		person,
		event: "$pageview",
		at,
		session: sessionId(n, at.slice(0, 10)),
		properties: { $current_url: url, $host: new URL(url).host, $pathname: new URL(url).pathname },
	});
	const bought = (person: string, at: string, n: number): Made => ({
		person,
		event: "purchased",
		at,
		session: sessionId(n, at.slice(0, 10)),
		properties: { $host: "shop.example.com" },
	});
	const EVENTS = [
		view("p1", "2026-11-08 10:00:00", 1, "https://shop.example.com/"),
		view("p1", "2026-11-08 10:01:00", 1, "https://shop.example.com/checkout/"),
		bought("p1", "2026-11-08 10:02:00", 1),
		view("p2", "2026-11-08 11:00:00", 2, "https://shop.example.com/"),
		view("p3", "2026-11-08 12:00:00", 3, "https://shop.example.com/checkout?step=2"),
		view("p4", "2026-11-08 13:00:00", 4, "https://blog.example.com/"),
	];

	async function ask(
		env: Partial<ApiEnv>,
		fake: Fake | null,
		question: Record<string, unknown> = {},
	) {
		const { engine, done } = madeEngine(EVENTS);
		cleanups.push(done);
		const response = await handleApi(
			new Request("https://example.com/v0/query", {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify({ kind: "web_vitals", window: { from: "-7d" }, ...question }),
			}),
			{ ADMIN_TOKEN: ADMIN, PROJECT_ID: "test", ...env },
			{
				tokens: new MemoryTokenStore(),
				now: () => NOW,
				engine,
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
				...(fake ? { crawlers: { fetch: fake.fetch } } : {}),
			},
		);
		if (!response) throw new Error("not an API path");
		const body = (await response.json()) as Record<string, unknown>;
		expect(response.status, JSON.stringify(body)).toBe(200);
		return v.parse(WebVitalsAnswer, body);
	}

	const ENV = {
		ACCOUNT_ANALYTICS_TOKEN: "tok",
		R2_SQL_ACCOUNT_ID: ACCOUNT,
		CLOUDFLARE_HOSTS: "shop.example.com",
	};

	it("joins Cloudflare's vitals and the site's views and conversions by path", async () => {
		const answer = await ask(ENV, cloudflare({ reads: VITALS }), {
			host: "shop.example.com",
			conversion_goal: { event: "purchased" },
		});
		const results = answer.results;
		expect(results?.cloudflare).toMatchObject({ status: "ok", hosts: ["shop.example.com"] });
		expect(
			results?.rows.map((row) => [
				row.path,
				row.cloudflare?.lcp_p75_ms ?? null,
				row.views,
				row.sessions,
				row.conversions,
				row.conversion_rate,
			]),
		).toEqual([
			// p1's session saw both and bought; p2 saw the home page, p3 the checkout; the blog is another site.
			["/", 1800, 2, 2, 1, 0.5],
			["/checkout", 4600, 2, 2, 1, 0.5],
		]);
		expect(results?.by_lcp.map((group) => group.rating)).toEqual(["good", "poor"]);
	});

	it("answers the site's side alone where Cloudflare cannot be read, and says why", async () => {
		const none = await ask({}, null);
		expect(none.results?.cloudflare.status).toBe("not_configured");
		expect(none.results?.rows.every((row) => row.cloudflare === null)).toBe(true);
		expect(none.results?.rows.some((row) => row.path === "/checkout")).toBe(true);
		const refused = await ask(ENV, cloudflare({ errors: ["authz: not authorized"] }));
		expect(refused.results?.cloudflare.status).toBe("unavailable");
	});
});
