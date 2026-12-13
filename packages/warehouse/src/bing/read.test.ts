/**
 * A Bing Webmaster Tools connection's read end to end, as its Workflow
 * runs it: the connections over `node:sqlite`, Bing stood in for, the
 * tables written to an in-memory Iceberg catalog and read back by DuckDB
 * with their deletes applied. A key connected with a passing test is read
 * at once, then weekly; each site's four tables are written; a read made
 * again replaces the days Bing answered and keeps the days it no longer
 * does; crawl issues are now's, replaced whole; Bing's throttling defers
 * the read an hour without sending the call again; a key refused marks the
 * connection as needing setup; a connection disconnected is read no more.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RestCatalog } from "@plovent/iceberg";
import { MemoryCatalog, MemoryStore } from "../../../iceberg/src/testing.ts";
import { nodeSql } from "../../../destinations/src/sql.fixture.ts";
import { duckRows, hasIceberg, scanSql, tablesOnDisk } from "../iceberg.fixture.ts";
import type { AdSteps } from "../ads/read.ts";
import { BingWebmasters, type BingTest } from "./object.ts";
import { type BingReadDeps, runBingRead } from "./read.ts";
import { type BingTableKind, bingTableName } from "./tables.ts";
import type { BingReadParams } from "./types.ts";

const work = mkdtempSync(join(tmpdir(), "bing-read-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const NOW = Date.parse("2026-12-13T06:30:00Z");
const DAY = 86_400_000;
const SITE = "https://example.com/";
const KEY = "bing-key-0123456789abcdef";

/** A day as Bing sends it: local midnight Pacific, as UTC milliseconds and the offset. */
const wcf = (day: string) => `/Date(${Date.parse(`${day}T08:00:00Z`)}-0800)/`;

function steps() {
	const kept = new Map<string, unknown>();
	const ran: string[] = [];
	const s: AdSteps = {
		do: async <T>(name: string, run: () => Promise<T>) => {
			if (kept.has(name)) return kept.get(name) as T;
			ran.push(name);
			const value = await run();
			kept.set(name, value);
			return value;
		},
		sleep: async () => {},
	};
	return { steps: s, ran };
}

type Answers = Partial<Record<string, { status?: number; body: unknown }>>;

/** A stand-in Bing: each method's answer, by name. */
function fakeBing(answers: Answers) {
	const asked: string[] = [];
	const fetch = async (input: string) => {
		asked.push(input);
		const method = new URL(input).pathname.split("/").pop() as string;
		const answer = answers[method] ?? { body: { d: [] } };
		return new Response(JSON.stringify(answer.body), {
			status: answer.status ?? 200,
			headers: { "content-type": "application/json; charset=utf-8" },
		});
	};
	return { fetch, asked };
}

const stats = (
	day: string,
	query: string,
	clicks: number,
	impressions: number,
	position: number,
) => ({
	__type: "QueryStats:#Microsoft.Bing.Webmaster.Api",
	AvgClickPosition: position,
	AvgImpressionPosition: position,
	Clicks: clicks,
	Date: wcf(day),
	Impressions: impressions,
	Query: query,
});

const crawl = (day: string, crawled: number) => ({
	__type: "CrawlStats:#Microsoft.Bing.Webmaster.Api",
	AllOtherCodes: 0,
	BlockedByRobotsTxt: 1,
	Code2xx: crawled - 1,
	Code301: 0,
	Code302: 0,
	Code4xx: 1,
	Code5xx: 0,
	ContainsMalware: 0,
	CrawlErrors: 1,
	CrawledPages: crawled,
	Date: wcf(day),
	InIndex: 40,
	InLinks: 12,
});

const SITES = {
	body: {
		d: [
			{ Url: SITE, IsVerified: true },
			{ Url: "https://unverified.example/", IsVerified: false },
		],
	},
};

const passed: BingTest = { ok: true, sites: [SITE], requests: 1 };

async function setup(test: BingTest | null = passed) {
	const store = new MemoryStore();
	const memory = new MemoryCatalog({}, store);
	const catalog = new RestCatalog({
		endpoint: "https://catalog.example/a/b",
		warehouse: "a_b",
		token: "t",
		fetch: memory.fetch,
	});
	const started: BingReadParams[] = [];
	let now = NOW;
	let n = 0;
	const bings = new BingWebmasters(
		nodeSql(),
		"proj-1",
		{ start: async (params) => void started.push(params) },
		() => now,
		() => `00000000-0000-7000-8000-${String(++n).padStart(12, "0")}`,
	);
	const connection = await bings.connect(
		{ sites: [], credential: { kind: "api_key", hint: "…cdef" }, by: "admin" },
		"v1.sealed",
		test,
	);
	const warned: string[] = [];
	const deps = (fetcher: BingReadDeps["fetch"]): BingReadDeps => ({
		object: {
			startRun: async (run) => bings.startRun(run),
			active: async (run) => bings.active(run),
			finishRun: async (run, outcome) => bings.finishRun(run, outcome),
			tablesMade: async (kinds) => bings.tablesMade(kinds),
		},
		credential: async () => ({ api_key: KEY }),
		fetch: fetcher,
		now: () => now,
		wait: async () => {},
		target: () => ({ catalog, store, namespace: "warehouse", project: "proj-1" }),
		warn: (message) => void warned.push(message),
	});
	const table = (kind: BingTableKind, columns: string, order: string) => {
		const root = tablesOnDisk(memory, store, join(work, crypto.randomUUID())).get(
			bingTableName("proj-1", kind),
		);
		return root ? duckRows(`SELECT ${columns} FROM ${scanSql(root)} ORDER BY ${order}`) : [];
	};
	return {
		bings,
		connection,
		started,
		deps,
		table,
		warned,
		setNow: (ms: number) => (now = ms),
		now: () => now,
	};
}

describe("a key connected with a passing test", () => {
	it("is read at once, by the ad reads' Workflow told it is Bing's", async () => {
		const { started, bings, connection } = await setup();
		expect(started).toHaveLength(1);
		expect(started[0]).toMatchObject({ project: "proj-1", source: "bing_webmaster" });
		expect(bings.state.run(started[0]?.run ?? "")).toMatchObject({
			trigger: "weekly",
			status: "running",
		});
		expect(connection).toMatchObject({ read_sites: [SITE], credential: { hint: "…cdef" } });
	});

	it("is not read at once where its test found a setup problem, and is kept to be mended", async () => {
		const { started, bings, connection } = await setup({
			ok: false,
			kind: "setup",
			requests: 1,
			problem: { code: "no_verified_sites", message: "m", fix: "verify one" },
		});
		expect(started).toHaveLength(0);
		expect(bings.state.connection(connection.id)).toMatchObject({
			status: "needs_setup",
			setup: { code: "no_verified_sites" },
		});
	});
});

describe.skipIf(!hasIceberg)("a read, into the tables", () => {
	it("writes each table; read again, Bing's days replaced and the days it dropped kept; issues now's", async () => {
		const p = await setup();
		const bing = fakeBing({
			GetUserSites: SITES,
			GetQueryStats: {
				body: {
					d: [
						stats("2026-11-28", "acme shoes", 4, 100, 3),
						stats("2026-12-05", "acme shoes", 8, 150, 2.5),
						stats("2026-12-05", "acme boots", 1, 20, 9),
						{ ...stats("2026-12-05", "bad date", 1, 1, 1), Date: "garbage" },
					],
				},
			},
			GetPageStats: {
				body: { d: [stats("2026-12-05", "https://example.com/shoes", 8, 150, 2.5)] },
			},
			GetCrawlStats: { body: { d: [crawl("2026-12-05", 30)] } },
			GetCrawlIssues: {
				body: {
					d: [
						{ HttpCode: 404, Issues: 4, Url: "https://example.com/gone", InLinks: 3 },
						{ HttpCode: 301, Issues: 1, Url: "https://example.com/moved", InLinks: 0 },
						{ HttpCode: 200, Issues: 64, Url: "https://example.com/admin", InLinks: 1 },
					],
				},
			},
		});
		const first = steps();
		await runBingRead(first.steps, p.deps(bing.fetch), p.started[0] as BingReadParams);
		expect(first.ran).toEqual([
			"start",
			"sites",
			`query_stats ${SITE}`,
			`page_stats ${SITE}`,
			`crawl_stats ${SITE}`,
			`crawl_issues ${SITE}`,
			"finish",
		]);
		// The key rides each call's query string; one call a table, and one for the sites.
		expect(bing.asked).toHaveLength(5);
		expect(new URL(bing.asked[1] as string).searchParams.get("siteUrl")).toBe(SITE);
		expect(p.warned).toEqual([
			`Bing Webmaster Tools GetQueryStats for ${SITE}: 1 rows dropped for a date that doesn't parse`,
		]);
		const run = p.bings.state.run((p.started[0] as BingReadParams).run);
		expect(run).toMatchObject({
			status: "completed",
			sites: [SITE],
			requests: 5,
			rows: { bing_query_stats: 3, bing_page_stats: 1, bing_crawl_stats: 1, bing_crawl_issues: 2 },
		});
		const connection = p.bings.state.connection(p.connection.id);
		expect(connection).toMatchObject({
			status: "active",
			read_sites: [SITE],
			read_through: { [SITE]: "2026-12-05" },
		});
		// Read again in a week, at its own minute.
		expect(connection?.next_read_at).toBeGreaterThan(NOW + 6 * DAY);
		expect(connection?.next_read_at).toBeLessThanOrEqual(NOW + 8 * DAY);
		expect([...p.bings.state.tablesMade()].sort()).toEqual([
			"crawl_issues",
			"crawl_stats",
			"page_stats",
			"query_stats",
		]);
		const queries = () =>
			p.table(
				"query_stats",
				"site_url, date, query, clicks, impressions, avg_impression_position, day_key",
				"date, query",
			);
		expect(queries()).toEqual([
			{
				site_url: SITE,
				date: "2026-11-28",
				query: "acme shoes",
				clicks: 4,
				impressions: 100,
				avg_impression_position: 3,
				day_key: `${SITE}|2026-11-28`,
			},
			expect.objectContaining({ date: "2026-12-05", query: "acme boots" }),
			expect.objectContaining({ date: "2026-12-05", query: "acme shoes", clicks: 8 }),
		]);
		expect(p.table("page_stats", "page, clicks", "page")).toEqual([
			{ page: "https://example.com/shoes", clicks: 8 },
		]);
		expect(p.table("crawl_stats", "date, crawled_pages, code_4xx, in_index", "date")).toEqual([
			{ date: "2026-12-05", crawled_pages: 30, code_4xx: 1, in_index: 40 },
		]);
		// A redirect is no issue: left out.
		expect(p.table("crawl_issues", "url, http_code, is_4xx, important_url_blocked", "url")).toEqual(
			[
				{
					url: "https://example.com/admin",
					http_code: 200,
					is_4xx: false,
					important_url_blocked: true,
				},
				{
					url: "https://example.com/gone",
					http_code: 404,
					is_4xx: true,
					important_url_blocked: false,
				},
			],
		);

		// A week on: Bing answers a newer day and the latest again, revised, and no longer the oldest.
		p.setNow(NOW + 7 * DAY);
		const again = await p.bings.syncNow(p.connection.id, "admin");
		expect(again).toMatchObject({ trigger: "manual", status: "running" });
		const later = fakeBing({
			GetUserSites: SITES,
			GetQueryStats: {
				body: {
					d: [
						stats("2026-12-05", "acme shoes", 9, 160, 2.4),
						stats("2026-12-12", "acme shoes", 5, 90, 3),
					],
				},
			},
			GetCrawlIssues: {
				body: { d: [{ HttpCode: 500, Issues: 8, Url: "https://example.com/slow", InLinks: 0 }] },
			},
		});
		await runBingRead(steps().steps, p.deps(later.fetch), p.started[1] as BingReadParams);
		expect(queries().map((row) => [row.date, row.query, row.clicks])).toEqual([
			// Kept: Bing no longer answers it.
			["2026-11-28", "acme shoes", 4],
			// Replaced: the day answered again, `acme boots` gone from it.
			["2026-12-05", "acme shoes", 9],
			["2026-12-12", "acme shoes", 5],
		]);
		expect(p.bings.state.connection(p.connection.id)?.read_through[SITE]).toBe("2026-12-12");
		// Crawl issues are now's: the old ones gone with the read.
		expect(p.table("crawl_issues", "url, is_5xx", "url")).toEqual([
			{ url: "https://example.com/slow", is_5xx: true },
		]);
		// Nothing answered of the page stats: what was there is kept.
		expect(p.table("page_stats", "page", "page")).toHaveLength(1);
	});
});

describe("a read refused", () => {
	it("is deferred an hour where Bing throttles the key, the call not sent again at once", async () => {
		const p = await setup();
		const bing = fakeBing({
			GetUserSites: SITES,
			GetQueryStats: { status: 400, body: { ErrorCode: 4, Message: "ERROR!!! ThrottleUser" } },
		});
		const s = steps();
		await runBingRead(s.steps, p.deps(bing.fetch), p.started[0] as BingReadParams);
		expect(s.ran).toEqual(["start", "sites", `query_stats ${SITE}`, "finish"]);
		expect(bing.asked).toHaveLength(2);
		const run = p.bings.state.run((p.started[0] as BingReadParams).run);
		expect(run).toMatchObject({ status: "deferred", error: { code: "throttled" } });
		expect(p.bings.state.connection(p.connection.id)).toMatchObject({
			status: "active",
			next_read_at: NOW + 3_600_000,
		});
		expect(JSON.stringify(run)).not.toContain(KEY);
	});

	it("marks the connection as needing a new key where Bing refuses it", async () => {
		const p = await setup();
		const bing = fakeBing({
			GetUserSites: { status: 400, body: { ErrorCode: 3, Message: "InvalidApiKey" } },
		});
		await runBingRead(steps().steps, p.deps(bing.fetch), p.started[0] as BingReadParams);
		expect(p.bings.state.connection(p.connection.id)).toMatchObject({
			status: "needs_setup",
			setup: { code: "api_key_invalid" },
		});
		expect(p.bings.state.run((p.started[0] as BingReadParams).run)?.status).toBe("failed");
	});

	it("reads no more of a connection disconnected while it runs, its rows kept", async () => {
		const p = await setup();
		const bing = fakeBing({ GetUserSites: SITES });
		const s = steps();
		const deps = p.deps(bing.fetch);
		let calls = 0;
		deps.object.active = async (run) => {
			if (++calls === 2) p.bings.remove(p.connection.id);
			return p.bings.active(run);
		};
		await runBingRead(s.steps, deps, p.started[0] as BingReadParams);
		expect(s.ran).toEqual(["start", "sites", `query_stats ${SITE}`]);
		expect(p.bings.state.connection(p.connection.id)).toBeNull();
	});
});

describe("by hand", () => {
	it("starts no second read while one runs, and four a day at most", async () => {
		const p = await setup();
		expect(await p.bings.syncNow(p.connection.id, "admin")).toMatchObject({ refused: "running" });
		for (let i = 0; i < 4; i++) {
			p.bings.finishRun(p.bings.state.running(p.connection.id)?.id ?? "", {
				status: "completed",
				rows: {},
				requests: 0,
				sites: [],
				through: {},
			});
			expect(await p.bings.syncNow(p.connection.id, "admin")).toMatchObject({ status: "running" });
		}
		p.bings.finishRun(p.bings.state.running(p.connection.id)?.id ?? "", {
			status: "completed",
			rows: {},
			requests: 0,
			sites: [],
			through: {},
		});
		expect(await p.bings.syncNow(p.connection.id, "admin")).toMatchObject({ refused: "too_many" });
	});
});
