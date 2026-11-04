/**
 * The `web_ai_bots` question (API.md §5.49): Cloudflare's GraphQL Analytics
 * API faked, as it answers by its documentation, and the site's own sessions
 * through DuckDB. Nothing here reaches Cloudflare.
 */

import { execFileSync } from "node:child_process";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine, sessionId } from "@plovent/query/made";
import * as v from "valibot";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { crawlerReaderOf, type Fetcher, GRAPHQL_URL, readCrawlers } from "./crawlers.ts";
import { memoryEndpointCache } from "./endpoints.ts";
import { WebAiBotsAnswer } from "./schema.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ZONE = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";
const DAY = 86_400_000;
const NOW = Date.parse("2026-11-04T12:00:00Z");

type Group = { count: number; dimensions: { verifiedBotCategory: string; userAgent: string } };

interface Fake {
	fetch: Fetcher;
	/** The queries asked, in order. */
	asked: string[];
	headers: Headers[];
}

/**
 * Cloudflare's GraphQL API, as far as these reads go: each zone's settings,
 * and for each aliased read, `all` for every request (`r…`) and `html` for
 * HTML pages (`h…`), split evenly over the spans asked.
 */
function cloudflare(
	options: {
		zones?: Record<string, { maxDuration?: number; notOlderThan?: number; enabled?: boolean }>;
		all?: Group[];
		html?: Group[];
		errors?: string[];
		status?: number;
	} = {},
): Fake {
	const asked: string[] = [];
	const headers: Headers[] = [];
	const zones = options.zones ?? { [ZONE]: { maxDuration: DAY / 1000, notOlderThan: 31 * 86_400 } };
	const fetch: Fetcher = async (url, init) => {
		expect(url).toBe(GRAPHQL_URL);
		expect(init.method).toBe("POST");
		const { query } = JSON.parse(String(init.body)) as { query: string };
		asked.push(query);
		headers.push(new Headers(init.headers));
		if (options.errors) {
			return Response.json(
				{ data: null, errors: options.errors.map((message) => ({ message })) },
				{ status: options.status ?? 200 },
			);
		}
		const tags = [
			...(/zoneTag_in: (\[[^\]]*\])/.exec(query)?.[1] ?? "[]").matchAll(/"([0-9a-f]+)"/g),
		].map((match) => match[1] as string);
		const known = tags.filter((tag) => zones[tag]);
		if (query.includes("settings")) {
			return Response.json({
				data: {
					viewer: {
						zones: known.map((tag) => ({
							zoneTag: tag,
							settings: {
								httpRequestsAdaptiveGroups: {
									enabled: zones[tag]?.enabled ?? true,
									maxDuration: zones[tag]?.maxDuration,
									notOlderThan: zones[tag]?.notOlderThan,
									maxPageSize: 10000,
								},
							},
						})),
					},
				},
				errors: null,
			});
		}
		const aliases = [...query.matchAll(/([rh]\d+): httpRequestsAdaptiveGroups/g)].map(
			(match) => match[1] as string,
		);
		return Response.json({
			data: {
				viewer: {
					zones: known.map((tag) => ({
						zoneTag: tag,
						// Each read the whole of its kind's groups: the test counts the reads.
						...Object.fromEntries(
							aliases.map((alias) => [
								alias,
								alias.startsWith("h") ? (options.html ?? []) : (options.all ?? []),
							]),
						),
					})),
				},
			},
			errors: null,
		});
	};
	return { fetch, asked, headers };
}

const group = (category: string, userAgent: string, count: number): Group => ({
	count,
	dimensions: { verifiedBotCategory: category, userAgent },
});

const GPT =
	"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";
const USER =
	"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot";
const CLAUDE =
	"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)";

describe("Cloudflare's side", () => {
	const week = { from: new Date(NOW - 7 * DAY), to: new Date(NOW) };

	it("reads each zone's settings, then the window a plan's span at a time, its hosts alone", async () => {
		const fake = cloudflare({
			all: [group("AI Crawler", GPT, 10), group("AI Assistant", USER, 2)],
			html: [group("AI Crawler", GPT, 7)],
		});
		const read = await readCrawlers(
			{ zones: [ZONE], hosts: ["www.example.com"] },
			"tok",
			week,
			NOW,
			fake.fetch,
		);
		expect(read.status).toBe("ok");
		expect(read.read).toEqual({ from: week.from.getTime(), to: NOW });
		// Settings, then seven days in two requests of at most four.
		expect(fake.asked).toHaveLength(3);
		expect(fake.headers[0]?.get("authorization")).toBe("Bearer tok");
		expect(fake.asked[0]).toContain(`zoneTag_in: ["${ZONE}"]`);
		expect(fake.asked[0]).toContain(
			"httpRequestsAdaptiveGroups { enabled maxDuration notOlderThan maxPageSize }",
		);
		const first = fake.asked[1] as string;
		expect(first).toContain(
			'r0: httpRequestsAdaptiveGroups(limit: 10000, filter: { datetime_geq: "2026-10-28T12:00:00Z", datetime_leq: "2026-10-29T11:59:59Z", requestSource: "eyeball", verifiedBotCategory_neq: "", clientRequestHTTPHost_in: ["www.example.com"] })',
		);
		expect(first).toContain('edgeResponseContentTypeName: "html", edgeResponseStatus: 200');
		expect(first).toContain("count dimensions { verifiedBotCategory userAgent }");
		expect([...first.matchAll(/ r\d+:/g)]).toHaveLength(4);
		expect([...(fake.asked[2] as string).matchAll(/ r\d+:/g)]).toHaveLength(3);
		expect(fake.asked[2]).toContain("r6:");
		// Seven reads of each, added up.
		expect(read.bots).toEqual([
			{ category: "AI Crawler", user_agent: GPT, requests: 70, html_pages: 49 },
			{ category: "AI Assistant", user_agent: USER, requests: 14, html_pages: 0 },
		]);
	});

	it("reads as far back as the plan keeps, and says so", async () => {
		const fake = cloudflare({
			zones: {
				[ZONE]: { maxDuration: 3 * 86_400, notOlderThan: 8 * 86_400 },
				[OTHER]: { maxDuration: 86_400 * 7, notOlderThan: 3 * 86_400 },
			},
			all: [group("Training", CLAUDE, 1)],
		});
		const read = await readCrawlers(
			{ zones: [ZONE, OTHER], hosts: [] },
			"tok",
			week,
			NOW,
			fake.fetch,
		);
		expect(read.status).toBe("partial");
		expect(read.detail).toContain("Cloudflare keeps 3 days");
		// The strictest zone's: three days back, a span of three days at most.
		expect(read.read?.from).toBe(NOW - 3 * DAY + 60_000);
		expect(fake.asked).toHaveLength(2);
		expect(fake.asked[1]).not.toContain("clientRequestHTTPHost_in");
		expect([...(fake.asked[1] as string).matchAll(/ r\d+:/g)]).toHaveLength(1);
		const old = await readCrawlers(
			{ zones: [ZONE], hosts: [] },
			"tok",
			{ from: new Date(NOW - 50 * DAY), to: new Date(NOW - 40 * DAY) },
			NOW,
			cloudflare().fetch,
		);
		expect(old).toMatchObject({ status: "unavailable", read: null });
		expect(old.detail).toContain("Cloudflare keeps 31 days");
	});

	it("says why where Cloudflare refuses, naming the permission", async () => {
		const refused = await readCrawlers(
			{ zones: [ZONE], hosts: [] },
			"tok",
			week,
			NOW,
			cloudflare({ errors: ["not authorized for that account"] }).fetch,
		);
		expect(refused.status).toBe("unavailable");
		expect(refused.detail).toContain("not authorized");
		expect(refused.detail).toContain("Analytics Read on the zones (Zone, Analytics, Read)");
		const unknown = await readCrawlers(
			{ zones: [OTHER], hosts: [] },
			"tok",
			week,
			NOW,
			cloudflare().fetch,
		);
		expect(unknown.detail).toContain(`Cloudflare answered nothing of ${OTHER}`);
		const off = await readCrawlers(
			{ zones: [ZONE], hosts: [] },
			"tok",
			week,
			NOW,
			cloudflare({ zones: { [ZONE]: { enabled: false } } }).fetch,
		);
		expect(off.status).toBe("unavailable");
		const down = await readCrawlers({ zones: [ZONE], hosts: [] }, "tok", week, NOW, async () => {
			throw new TypeError("network");
		});
		expect(down.detail).toContain("could not be reached (TypeError)");
	});

	it("says what to set where nothing can be read, and keeps what was", async () => {
		const reader = (env: Record<string, string>, fetch: Fetcher) =>
			crawlerReaderOf(env, { fetch, cache: memoryEndpointCache(() => NOW) }, () => NOW);
		const fake = cloudflare({ all: [group("AI Crawler", GPT, 1)] });
		expect((await reader({ ACCOUNT_ANALYTICS_TOKEN: "tok" }, fake.fetch)(week)).detail).toContain(
			"`cloudflare_zones`",
		);
		expect((await reader({ CLOUDFLARE_ZONES: ZONE }, fake.fetch)(week)).detail).toContain(
			"needs ACCOUNT_ANALYTICS_TOKEN",
		);
		expect(
			(
				await reader(
					{ CLOUDFLARE_ZONES: "example.com", ACCOUNT_ANALYTICS_TOKEN: "t" },
					fake.fetch,
				)(week)
			).status,
		).toBe("not_configured");
		expect(fake.asked).toHaveLength(0);
		const read = reader({ CLOUDFLARE_ZONES: ZONE, ACCOUNT_ANALYTICS_TOKEN: "tok" }, fake.fetch);
		expect((await read(week)).status).toBe("ok");
		const asked = fake.asked.length;
		expect((await read(week)).bots).toHaveLength(1);
		expect(fake.asked).toHaveLength(asked);
	});
});

describe.skipIf(!hasDuckDb())("web_ai_bots", () => {
	const cleanups: Array<() => void> = [];
	afterAll(() => {
		for (const done of cleanups) done();
	});
	const ADMIN = "admin-secret-for-tests";
	const view = (
		person: string,
		at: string,
		n: number,
		properties: Record<string, unknown> = {},
	): Made => ({
		person,
		event: "$pageview",
		at,
		session: sessionId(n, at.slice(0, 10)),
		properties: { $current_url: "https://www.example.com/", ...properties },
	});
	const EVENTS = [
		view("p1", "2026-11-01 10:00:00", 1, { utm_source: "chatgpt.com" }),
		view("p2", "2026-11-02 10:00:00", 2, { $referring_domain: "chatgpt.com" }),
		view("p3", "2026-11-02 11:00:00", 3, { $referring_domain: "perplexity.ai" }),
		view("p4", "2026-11-02 12:00:00", 4, { $referring_domain: "www.google.com" }),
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
				body: JSON.stringify({ kind: "web_ai_bots", window: { from: "-7d" }, ...question }),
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
		return v.parse(WebAiBotsAnswer, body);
	}

	it("joins the bots' reads and the visits sent back by company", async () => {
		const fake = cloudflare({
			zones: { [ZONE]: { maxDuration: 8 * 86_400, notOlderThan: 30 * 86_400 } },
			all: [
				group("AI Crawler", GPT, 300),
				group("AI Assistant", USER, 20),
				group("Training", CLAUDE, 50),
				group("Search Engine Crawler", "Googlebot/2.1", 999),
			],
			html: [
				group("AI Crawler", GPT, 200),
				group("AI Assistant", USER, 10),
				group("Training", CLAUDE, 40),
			],
		});
		const answer = await ask({ ACCOUNT_ANALYTICS_TOKEN: "tok", CLOUDFLARE_ZONES: ZONE }, fake);
		const results = answer.results;
		expect(results?.cloudflare).toMatchObject({ status: "ok", detail: null, zones: [ZONE] });
		expect(results?.sessions).toBe(4);
		expect(
			results?.rows.map((row) => [
				row.operator,
				row.html_pages?.total,
				row.visits,
				row.reads_per_visit,
			]),
		).toEqual([
			["OpenAI", 210, 2, 105],
			["Anthropic", 40, 0, null],
			["Perplexity", 0, 1, 0],
		]);
		expect(results?.rows[0]?.requests).toEqual({
			assistant: 20,
			search: 0,
			training: 300,
			total: 320,
		});
		expect(results?.rows[0]?.sources).toEqual([
			{ source: "chatgpt.com", product: "ChatGPT", visits: 2, visitors: 2, views: 2 },
		]);
		expect(results?.total).toMatchObject({ visits: 3, visitors: 3, reads_per_visit: 83.33 });
	});

	it("answers the visits sent back alone where Cloudflare cannot be read, and says why", async () => {
		const none = await ask({}, null);
		expect(none.results?.cloudflare.status).toBe("not_configured");
		expect(none.results?.cloudflare.detail).toContain("`cloudflare_zones`");
		expect(none.results?.rows.map((row) => [row.operator, row.requests, row.visits])).toEqual([
			["OpenAI", null, 2],
			["Perplexity", null, 1],
		]);
		const refused = await ask(
			{ ACCOUNT_ANALYTICS_TOKEN: "tok", CLOUDFLARE_ZONES: ZONE },
			cloudflare({ errors: ["authz: not authorized"] }),
		);
		expect(refused.results?.cloudflare.status).toBe("unavailable");
		expect(refused.results?.total.reads_per_visit).toBeNull();
	});
});
