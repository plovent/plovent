/**
 * The `web_ai_bots` question (API.md §5.49): Cloudflare's GraphQL Analytics
 * API faked, as it answers by its documentation, and the site's own sessions
 * through DuckDB. Nothing here reaches Cloudflare.
 */

import { execFileSync } from "node:child_process";
import { MemoryFlagStore } from "@plovent/flags";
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
	const signup = (person: string, at: string, n: number, day: string): Made => ({
		person,
		event: "signed_up",
		at,
		session: sessionId(n, day),
		properties: {},
	});
	const EVENTS = [
		view("p1", "2026-11-01 10:00:00", 1, { utm_source: "chatgpt.com" }),
		signup("p1", "2026-11-01 10:05:00", 1, "2026-11-01"),
		view("p2", "2026-11-02 10:00:00", 2, { $referring_domain: "chatgpt.com" }),
		view("p3", "2026-11-02 11:00:00", 3, { $referring_domain: "perplexity.ai" }),
		view("p4", "2026-11-02 12:00:00", 4, { $referring_domain: "www.google.com" }),
		signup("p4", "2026-11-02 12:05:00", 4, "2026-11-02"),
		view("p5", "2026-11-02 13:00:00", 5, { $referring_domain: "$direct" }),
		view("p6", "2026-11-02 14:00:00", 6, { $referring_domain: "$direct" }),
	];

	async function ask(
		env: Partial<ApiEnv>,
		fake: Fake | null,
		question: Record<string, unknown> = {},
		flags?: MemoryFlagStore,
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
				...(flags ? { flags } : {}),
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
		expect(results?.sessions).toBe(6);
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
		// No goal asked, and the project has none: no conversions read.
		expect(results?.conversions).toBeNull();
		expect(results?.agents.status).toBe("not_configured");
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

describe.skipIf(!hasDuckDb())(
	"web_ai_bots: agents' requests and the visits sent back tied to the goal",
	() => {
		const cleanups: Array<() => void> = [];
		afterAll(() => {
			for (const done of cleanups) done();
		});
		const ADMIN = "admin-secret-for-tests";
		const ACCOUNT = "0123456789abcdef0123456789abcdef";
		const view = (
			person: string,
			at: string,
			n: number,
			properties: Record<string, unknown>,
		): Made => ({
			person,
			event: "$pageview",
			at,
			session: sessionId(n, at.slice(0, 10)),
			properties: { $current_url: "https://www.example.com/", ...properties },
		});
		const signup = (person: string, at: string, n: number): Made => ({
			person,
			event: "signed_up",
			at,
			session: sessionId(n, at.slice(0, 10)),
			properties: {},
		});
		const EVENTS = [
			view("p1", "2026-11-01 10:00:00", 1, { utm_source: "chatgpt.com" }),
			signup("p1", "2026-11-01 10:05:00", 1),
			view("p2", "2026-11-02 10:00:00", 2, { $referring_domain: "claude.ai" }),
			view("p3", "2026-11-02 11:00:00", 3, { $referring_domain: "www.google.com" }),
			signup("p3", "2026-11-02 11:05:00", 3),
			view("p4", "2026-11-02 12:00:00", 4, { $referring_domain: "$direct" }),
			view("p5", "2026-11-02 13:00:00", 5, { $referring_domain: "$direct" }),
			view("p6", "2026-11-02 14:00:00", 6, { $referring_domain: "$direct" }),
		];
		/** Analytics Engine's SQL API, answering the agents' three reads; what it was asked. */
		const analyticsEngine = () => {
			const asked: string[] = [];
			const fetch: Fetcher = async (url, init) => {
				expect(url).toBe(
					`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/analytics_engine/sql`,
				);
				const sql = String(init.body);
				asked.push(sql);
				const data = sql.includes("AS identity")
					? [
							{
								kind: "md",
								agent: "ChatGPT-User",
								category: "Agent",
								identity: "signed",
								requests: "12",
							},
							{
								kind: "markdown",
								agent: "ChatGPT-User",
								category: "",
								identity: "claimed",
								requests: 3,
							},
							{ kind: "llms_txt", agent: "curl", category: "", identity: "none", requests: 2 },
							{ kind: "markdown", agent: "", category: "", identity: "none", requests: 1 },
							{ kind: "page", agent: "x", category: "", identity: "none", requests: 99 },
						]
					: sql.includes("AS path")
						? [{ kind: "md", host: "www.example.com", path: "/pricing.md", requests: 12 }]
						: [{ host: "chatgpt.com", requests: 12 }];
				return Response.json({ meta: [], data, rows: data.length });
			};
			return { asked, fetch };
		};

		async function ask(
			question: Record<string, unknown>,
			options: { flags?: MemoryFlagStore; fetch?: Fetcher } = {},
		) {
			const { engine, done } = madeEngine(EVENTS);
			cleanups.push(done);
			const response = await handleApi(
				new Request("https://example.com/v0/query", {
					method: "POST",
					headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
					body: JSON.stringify({ kind: "web_ai_bots", window: { from: "-7d" }, ...question }),
				}),
				{
					ADMIN_TOKEN: ADMIN,
					PROJECT_ID: "test",
					ACCOUNT_ANALYTICS_TOKEN: "tok",
					R2_SQL_ACCOUNT_ID: ACCOUNT,
					// The deployment's own setting, read where pages served are (`ServedEnv`).
					PAGE_TALLIES_DATASET: "plovent_test_page_tallies",
				} as ApiEnv,
				{
					tokens: new MemoryTokenStore(),
					now: () => NOW,
					engine,
					build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
					...(options.fetch ? { crawlers: { fetch: options.fetch } } : {}),
					...(options.flags ? { flags: options.flags } : {}),
				},
			);
			if (!response) throw new Error("not an API path");
			const body = (await response.json()) as Record<string, unknown>;
			expect(response.status, JSON.stringify(body)).toBe(200);
			return v.parse(WebAiBotsAnswer, body);
		}

		it("ties the visits AI assistants sent to the goal asked, against every other session", async () => {
			const answer = await ask({ conversion_goal: { event: "signed_up" } });
			const conversions = answer.results?.conversions;
			expect(conversions?.goal).toEqual({ event: "signed_up", source: "question" });
			// ChatGPT converted, Claude did not: 1 of 2; Google 1, direct 0 of 3: 1 of 4.
			expect(conversions?.ai).toMatchObject({ sessions: 2, conversions: 1, rate: 0.5 });
			expect(conversions?.rest).toMatchObject({ sessions: 4, conversions: 1, rate: 0.25 });
			expect(conversions?.ratio).toBe(2);
			expect(
				conversions?.sources.map((one) => [one.source, one.operator, one.conversions]),
			).toEqual([
				["chatgpt.com", "OpenAI", 1],
				["claude.ai", "Anthropic", 0],
			]);
			expect(conversions?.channels.find((one) => one.channel === "AI")?.sessions).toBe(2);
		});

		it("answers a goal beside a session filter, the filter kept in both reads", async () => {
			// Every session here entered at `/`: as unfiltered.
			const entered = await ask({
				conversion_goal: { event: "signed_up" },
				filters: [{ type: "session", key: "$entry_pathname", value: "/" }],
			});
			expect(entered.results?.conversions?.ai).toMatchObject({ sessions: 2, conversions: 1 });
			expect(entered.results?.conversions?.rest).toMatchObject({ sessions: 4, conversions: 1 });
			// The AI channel's sessions alone: the two an assistant sent, none of the rest.
			const channel = await ask({
				conversion_goal: { event: "signed_up" },
				filters: [{ type: "session", key: "$channel_type", value: "AI" }],
			});
			const conversions = channel.results?.conversions;
			expect(conversions?.ai).toMatchObject({ sessions: 2, conversions: 1 });
			expect(conversions?.rest).toMatchObject({ sessions: 0, conversions: 0 });
			expect(conversions?.channels.map((one) => one.channel)).toEqual(["AI"]);
		});

		it("takes the project's goal where the question names none, as a findings digest picks it", async () => {
			const flags = new MemoryFlagStore();
			await flags.changeProjectSettings({ findings: { goal: "signed_up" } }, NOW);
			const answer = await ask({}, { flags });
			expect(answer.results?.conversions?.goal).toEqual({ event: "signed_up", source: "settings" });
			expect(answer.results?.conversions?.ai.conversions).toBe(1);
		});

		it("counts agents' requests by agent, kind and how each was known, from the Worker's tallies", async () => {
			const engine = analyticsEngine();
			const answer = await ask({}, { fetch: engine.fetch });
			const agents = answer.results?.agents;
			expect(agents?.status).toBe("ok");
			// A kind that is none is no agent's request.
			expect(agents?.total).toEqual({ markdown: 4, md: 12, llms_txt: 2, total: 18 });
			expect(agents?.identities).toEqual({ signed: 12, verified: 0, claimed: 3, none: 3 });
			expect(agents?.rows.map((row) => [row.agent, row.operator, row.purpose, row.total])).toEqual([
				["ChatGPT-User", "OpenAI", "assistant", 15],
				["curl", null, null, 2],
				[null, null, null, 1],
			]);
			expect(agents?.rows[0]).toMatchObject({ md: 12, markdown: 3, categories: ["Agent"] });
			expect(agents?.signature_agents).toEqual([{ host: "chatgpt.com", requests: 12 }]);
			expect(agents?.paths).toEqual([
				{ kind: "md", host: "www.example.com", path: "/pricing.md", requests: 12 },
			]);
			// The project's own rows, the agents' alone: never a page served, a crawl or a page not found.
			for (const sql of engine.asked) {
				expect(sql).toContain(
					"FROM plovent_test_page_tallies WHERE index1 = 'test' AND blob4 IN ('markdown', 'md', 'llms_txt')",
				);
			}
		});

		it("says why where the agents' requests cannot be read, the rest answered", async () => {
			const answer = await ask({}, { fetch: async () => new Response("no", { status: 403 }) });
			expect(answer.results?.agents).toMatchObject({
				status: "unavailable",
				detail: "Analytics Engine was not read (Analytics Engine answered 403)",
			});
			expect(answer.results?.sessions).toBe(6);
		});
	},
);
