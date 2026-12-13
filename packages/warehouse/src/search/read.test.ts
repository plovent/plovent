/**
 * A Search Console property's read end to end, as its Workflow runs it:
 * the connections over `node:sqlite`, Google stood in for, the tables
 * written to an in-memory Iceberg catalog and read back by DuckDB with
 * their deletes applied. A first read starts at once and reaches back 480
 * days, 60 a run; a read made twice leaves what one leaves; a day now
 * empty is emptied; a read stopped part way is taken up where it stopped;
 * a setup problem and the day's quota end the run as what they are; a
 * disconnected property is read no more and its rows are kept. And the
 * test a connection is made with, after PostHog's credential checks (MIT).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RestCatalog } from "@plovent/iceberg";
import { MemoryCatalog, MemoryStore } from "../../../iceberg/src/testing.ts";
import { nodeSql } from "../../../destinations/src/sql.fixture.ts";
import { duckRows, hasIceberg, scanSql, tablesOnDisk } from "../iceberg.fixture.ts";
import { type Answer, fakeFetch, type Recorded, serviceAccount } from "../ads/fakes.fixture.ts";
import type { AdSteps } from "../ads/read.ts";
import type { GoogleServiceAccount } from "../ads/types.ts";
import { SearchConsoles, type SearchTest } from "./object.ts";
import { runSearchRead, type SearchReadDeps, testSearchConsole } from "./read.ts";
import { type SearchTableKind, searchTableName } from "./tables.ts";
import { pacificDay, type SearchReadParams, shiftDay } from "./types.ts";

const work = mkdtempSync(join(tmpdir(), "search-read-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const NOW = Date.parse("2026-12-13T06:30:00Z");
const TODAY = pacificDay(NOW); // 2026-12-12 in Los Angeles
const PROPERTY = "sc-domain:example.com";

/** A Workflow's steps: each kept once by its name, its sleeps recorded. */
function steps() {
	const kept = new Map<string, unknown>();
	const slept: Array<[string, number]> = [];
	const ran: string[] = [];
	const s: AdSteps = {
		do: async <T>(name: string, run: () => Promise<T>) => {
			if (kept.has(name)) return kept.get(name) as T;
			ran.push(name);
			const value = await run();
			kept.set(name, value);
			return value;
		},
		sleep: async (name, ms) => void slept.push([name, ms]),
	};
	return { steps: s, slept, ran };
}

type Rows = (
	dimensions: string[],
	day: string,
	type: string,
	scope?: string,
) => Array<Record<string, unknown>>;

/** AI Overviews and AI Mode's rows, as Google sends them: no position. */
const aiRows: Rows = (dimensions, day) => {
	const metric = (clicks: number, impressions: number) => ({
		clicks,
		impressions,
		ctr: impressions ? clicks / impressions : 0,
	});
	switch (dimensions.slice(1).join(",")) {
		case "":
			return [{ keys: [day], ...metric(3, 40) }];
		case "page":
			return [
				{ keys: [day, "https://example.com/shoes"], ...metric(2, 25) },
				{ keys: [day, "https://example.com/guide"], ...metric(1, 15) },
			];
		case "country":
			return [{ keys: [day, "USA"], ...metric(3, 40) }];
		case "device":
			return [{ keys: [day, "MOBILE"], ...metric(3, 40) }];
		default:
			throw new Error(`AI Overviews has no ${dimensions.join(",")} breakdown`);
	}
};

/** Each day's rows, by the dimensions asked. */
const defaultRows: Rows = (dimensions, day, type, scope) => {
	if (scope === "generativeAi") return aiRows(dimensions, day, type, scope);
	const metric = (clicks: number, impressions: number, position: number) => ({
		clicks,
		impressions,
		ctr: impressions ? clicks / impressions : 0,
		position,
	});
	switch (dimensions.slice(1).join(",")) {
		case "":
			return [{ keys: [day], ...metric(12, 300, 8.5) }];
		case "query":
			return [
				{ keys: [day, "acme shoes"], ...metric(8, 100, 2.1) },
				{ keys: [day, "running shoes"], ...metric(0, 50, 0) },
			];
		case "page":
			return [{ keys: [day, "https://example.com/shoes"], ...metric(8, 150, 3) }];
		case "query,page":
			return [{ keys: [day, "acme shoes", "https://example.com/shoes"], ...metric(8, 100, 2.1) }];
		case "country":
			return [
				{ keys: [day, "USA"], ...metric(10, 200, 7) },
				{ keys: [day, "DEU"], ...metric(2, 100, 11) },
			];
		case "device":
			return [{ keys: [day, "MOBILE"], ...metric(12, 300, 8.5) }];
		default:
			return [];
	}
};

/** A stand-in Search Console: its token endpoint, sites, sitemaps and Search Analytics. */
function fakeConsole(
	options: {
		rows?: Rows;
		sites?: Array<{ siteUrl: string; permissionLevel: string }>;
		sitemaps?: Array<Record<string, unknown>>;
		fail?: (request: Recorded, body: Record<string, unknown>) => Answer | null;
	} = {},
) {
	return fakeFetch((request) => {
		if (request.url === "https://oauth2.googleapis.com/token")
			return { body: { access_token: "ya29.token", expires_in: 3599 } };
		const body = (request.body ? JSON.parse(request.body) : {}) as Record<string, unknown>;
		const failed = options.fail?.(request, body);
		if (failed) return failed;
		if (request.url.endsWith("/webmasters/v3/sites"))
			return {
				body: {
					siteEntry: options.sites ?? [
						{ siteUrl: PROPERTY, permissionLevel: "siteRestrictedUser" },
					],
				},
			};
		if (request.url.endsWith("/sitemaps"))
			return {
				body: {
					sitemap: options.sitemaps ?? [
						{
							path: "https://example.com/sitemap.xml",
							type: "sitemap",
							lastSubmitted: "2026-12-01T10:00:00.000Z",
							contents: [{ type: "web", submitted: "42" }],
						},
					],
				},
			};
		if (request.url.endsWith("/searchAnalytics/query")) {
			const rows = (options.rows ?? defaultRows)(
				body.dimensions as string[],
				body.startDate as string,
				body.type as string,
				body.scope as string | undefined,
			);
			return { body: { rows, responseAggregationType: "byProperty" } };
		}
		return { status: 404, body: { error: { code: 404, message: "not found" } } };
	});
}

const passed: SearchTest = { ok: true, permission: "siteRestrictedUser", notes: [], requests: 1 };

async function setup(options: { test?: SearchTest | null; readThrough?: string } = {}) {
	const store = new MemoryStore();
	const memory = new MemoryCatalog({}, store);
	const catalog = new RestCatalog({
		endpoint: "https://catalog.example/a/b",
		warehouse: "a_b",
		token: "t",
		fetch: memory.fetch,
	});
	const started: SearchReadParams[] = [];
	let now = NOW;
	let n = 0;
	const consoles = new SearchConsoles(
		nodeSql(),
		"proj-1",
		{ start: async (params) => void started.push(params) },
		() => now,
		() => `00000000-0000-7000-8000-${String(++n).padStart(12, "0")}`,
	);
	const { key } = await serviceAccount();
	const connection = await consoles.connect(
		{
			property: PROPERTY,
			search_types: ["web"],
			credential: { kind: "service_account", hint: key.client_email, cloud_project: "acme-ads" },
			by: "admin",
		},
		"v1.sealed",
		options.test === undefined ? passed : options.test,
	);
	if (options.readThrough) {
		consoles.state.putConnection({
			...(consoles.state.connection(connection.id) ?? connection),
			read_through: { web: options.readThrough, generative_ai: options.readThrough },
		});
	}
	const deps = (
		fetcher: SearchReadDeps["fetch"],
		credential: GoogleServiceAccount = key,
	): SearchReadDeps => ({
		object: {
			startRun: async (run) => consoles.startRun(run),
			active: async (run) => consoles.active(run),
			finishRun: async (run, outcome) => consoles.finishRun(run, outcome),
			tablesMade: async (kinds) => consoles.tablesMade(kinds),
			pageImpressions: async (run, days) => consoles.pageImpressions(run, days),
		},
		credential: async () => credential,
		fetch: fetcher,
		now: () => now,
		wait: async () => {},
		target: () => ({ catalog, store, namespace: "warehouse", project: "proj-1" }),
	});
	const table = (kind: SearchTableKind, columns: string, order: string) => {
		const root = tablesOnDisk(memory, store, join(work, crypto.randomUUID())).get(
			searchTableName("proj-1", kind),
		);
		return root ? duckRows(`SELECT ${columns} FROM ${scanSql(root)} ORDER BY ${order}`) : [];
	};
	return {
		consoles,
		connection,
		started,
		deps,
		key,
		table,
		memory,
		setNow: (ms: number) => (now = ms),
		now: () => now,
	};
}

describe("a property connected with a passing test", () => {
	it("is read at once, from 480 days back, 60 days a run, its sitemaps too", async () => {
		const { started, consoles } = await setup();
		expect(started).toHaveLength(1);
		expect(started[0]).toMatchObject({ project: "proj-1", source: "search_console" });
		expect(consoles.state.run(started[0]?.run ?? "")).toMatchObject({
			trigger: "daily",
			status: "running",
			sitemaps: true,
			windows: [{ search_type: "web", from: shiftDay(TODAY, -480), to: shiftDay(TODAY, -421) }],
		});
	});

	it("is not read at once where its test found a setup problem, and is kept to be mended", async () => {
		const { started, consoles, connection } = await setup({
			test: {
				ok: false,
				kind: "setup",
				requests: 1,
				problem: { code: "property_not_shared", message: "m", fix: "add it" },
			},
		});
		expect(started).toHaveLength(0);
		expect(consoles.state.connection(connection.id)).toMatchObject({
			status: "needs_setup",
			setup: { code: "property_not_shared" },
		});
	});
});

describe("a first read's runs", () => {
	it("each start where the last stopped, minutes apart, until three days ago is held; then daily", async () => {
		const p = await setup();
		const google = fakeConsole({ rows: () => [] });
		await runSearchRead(steps().steps, p.deps(google.fetch), p.started[0] as SearchReadParams);
		const after = p.consoles.state.connection(p.connection.id);
		expect(after?.read_through.web).toBe(shiftDay(TODAY, -421));
		expect(after?.next_read_at).toBe(p.now() + 10 * 60_000);
		// The next, once due, starts on the day the last ended, read again.
		p.setNow(NOW + 10 * 60_000);
		await p.consoles.startDue();
		const second = p.consoles.state.run(p.started[1]?.run ?? "");
		expect(second?.windows).toEqual([
			{ search_type: "web", from: shiftDay(TODAY, -421), to: shiftDay(TODAY, -362) },
		]);
		// Sitemaps once a day: not again.
		expect(second?.sitemaps).toBe(false);
		// The first query of the next run is that day.
		const next = fakeConsole({ rows: () => [] });
		await runSearchRead(steps().steps, p.deps(next.fetch), p.started[1] as SearchReadParams);
		const asked = next.requests
			.filter((r) => r.url.endsWith("/searchAnalytics/query"))
			.map((r) => JSON.parse(r.body).startDate as string);
		expect(asked[0]).toBe(shiftDay(TODAY, -421));
		expect(asked.every((day) => day >= shiftDay(TODAY, -421))).toBe(true);
	});
});

describe.skipIf(!hasIceberg)("a read, into the tables", () => {
	it("writes each table, DuckDB reads them; read again, the same rows; a day now empty, emptied", async () => {
		const p = await setup({ test: null, readThrough: shiftDay(TODAY, -4) });
		const run = await p.consoles.syncNow(p.connection.id, "admin");
		expect(run).toMatchObject({
			trigger: "manual",
			windows: [
				{ search_type: "web", from: shiftDay(TODAY, -4), to: shiftDay(TODAY, -3) },
				{
					search_type: "web",
					scope: "generative_ai",
					from: shiftDay(TODAY, -4),
					to: shiftDay(TODAY, -3),
				},
			],
		});
		const params = p.started[0] as SearchReadParams;
		const google = fakeConsole();
		const first = steps();
		await runSearchRead(first.steps, p.deps(google.fetch), params);
		const d1 = shiftDay(TODAY, -4);
		const d2 = shiftDay(TODAY, -3);
		expect(first.ran).toEqual([
			"start",
			`web by_date ${d1}`,
			`web by_country ${d1}`,
			`web by_device ${d1}`,
			`web by_query ${d1}`,
			`web by_query ${d2}`,
			`web by_page ${d1}`,
			`web by_page ${d2}`,
			`web by_query_page ${d1}`,
			`web by_query_page ${d2}`,
			`web ai_by_date ${d1}`,
			`web ai_by_page ${d1}`,
			`web ai_by_page ${d2}`,
			`web ai_by_country ${d1}`,
			`web ai_by_device ${d1}`,
			"sitemaps",
			"finish",
		]);
		// One query a table and day, and the sitemaps.
		const analytics = google.requests.filter((r) => r.url.endsWith("/searchAnalytics/query"));
		expect(analytics).toHaveLength(20);
		// AI Overviews asked with Google's scope, final data, never by query.
		const ai = analytics.map((r) => JSON.parse(r.body)).filter((b) => b.scope === "generativeAi");
		expect(ai).toHaveLength(8);
		expect(ai.every((b) => b.type === "web" && b.dataState === "final")).toBe(true);
		expect(ai.some((b) => (b.dimensions as string[]).includes("query"))).toBe(false);
		expect(p.consoles.state.run(params.run)).toMatchObject({
			status: "completed",
			requests: 21,
			rows: {
				by_date: 2,
				by_country: 4,
				by_device: 2,
				by_query: 4,
				by_page: 2,
				by_query_page: 2,
				ai_by_date: 2,
				ai_by_page: 4,
				ai_by_country: 2,
				ai_by_device: 2,
				sitemaps: 1,
			},
		});
		expect(p.consoles.state.connection(p.connection.id)).toMatchObject({
			status: "active",
			read_through: { web: d2, generative_ai: d2 },
			sitemaps_day: "2026-12-13",
		});
		expect([...p.consoles.state.tablesMade()].sort()).toEqual([
			"ai_by_country",
			"ai_by_date",
			"ai_by_device",
			"ai_by_page",
			"by_country",
			"by_date",
			"by_device",
			"by_page",
			"by_query",
			"by_query_page",
			"sitemaps",
		]);
		const queries = () =>
			p.table(
				"by_query",
				"property, search_type, date, query, clicks, impressions, position, day_key",
				"date, query",
			);
		expect(queries()[1]).toEqual({
			property: PROPERTY,
			search_type: "web",
			date: d1,
			query: "running shoes",
			clicks: 0,
			impressions: 50,
			position: 0,
			day_key: `${PROPERTY}|web|${d1}`,
		});
		expect(queries()).toHaveLength(4);
		// AI Overviews' pages: clicks, impressions and CTR, no position, keyed by the day as the rest.
		const aiPages = p.table("ai_by_page", "*", "date, page");
		expect(Object.keys(aiPages[0] ?? {})).not.toContain("position");
		expect(aiPages.map((r) => [r.date, r.page, r.clicks, r.impressions, r.day_key])).toEqual([
			[d1, "https://example.com/guide", 1, 15, `${PROPERTY}|web|${d1}`],
			[d1, "https://example.com/shoes", 2, 25, `${PROPERTY}|web|${d1}`],
			[d2, "https://example.com/guide", 1, 15, `${PROPERTY}|web|${d2}`],
			[d2, "https://example.com/shoes", 2, 25, `${PROPERTY}|web|${d2}`],
		]);
		expect(p.table("sitemaps", "property, path, submitted, errors, is_pending", "path")).toEqual([
			{
				property: PROPERTY,
				path: "https://example.com/sitemap.xml",
				submitted: 42,
				errors: 0,
				is_pending: false,
			},
		]);

		// Read again: only the last day held, read again, its one query gone and the other's clicks revised.
		const again = await p.consoles.syncNow(p.connection.id, "admin");
		expect(again).toMatchObject({
			windows: [
				{ search_type: "web", from: d2, to: d2 },
				{ search_type: "web", scope: "generative_ai", from: d2, to: d2 },
			],
		});
		const revised: Rows = (dimensions, day, type) =>
			defaultRows(dimensions, day, type)
				.filter((row) => !(day === d2 && (row.keys as string[])[1] === "running shoes"))
				.map((row) => (day === d2 && dimensions[1] === "query" ? { ...row, clicks: 9 } : row));
		await runSearchRead(steps().steps, p.deps(fakeConsole({ rows: revised }).fetch), {
			...params,
			run: (again as { id: string }).id,
		});
		expect(queries().map((r) => [r.date, r.query, r.clicks])).toEqual([
			[d1, "acme shoes", 8],
			[d1, "running shoes", 0],
			[d2, "acme shoes", 9],
		]);
		// Once more with a day now empty: emptied.
		const third = await p.consoles.syncNow(p.connection.id, "admin");
		await runSearchRead(
			steps().steps,
			p.deps(
				fakeConsole({ rows: (dims, day, type) => (day === d2 ? [] : revised(dims, day, type)) })
					.fetch,
			),
			{ ...params, run: (third as { id: string }).id },
		);
		expect(queries().map((r) => r.date)).toEqual([d1, d1]);
		expect(p.table("by_date", "date", "date").map((r) => r.date)).toEqual([d1]);
		// A day with no AI Overviews impression has no rows from Google: emptied too.
		expect(p.table("ai_by_date", "date", "date").map((r) => r.date)).toEqual([d1]);
	});
});

describe.skipIf(!hasIceberg)(
	"web's pages by impressions, for the site audit's URL Inspection",
	() => {
		it("are kept by property and day from each by-page read, AI Overviews' never, summed over 28 days", async () => {
			const p = await setup({ test: null, readThrough: shiftDay(TODAY, -4) });
			await p.consoles.syncNow(p.connection.id, "admin");
			await runSearchRead(
				steps().steps,
				p.deps(fakeConsole().fetch),
				p.started[0] as SearchReadParams,
			);
			// Two days of /shoes at 150; AI Overviews' /guide not among them.
			expect(p.consoles.state.topPages([PROPERTY], 10)).toEqual([
				{ property: PROPERTY, page: "https://example.com/shoes", impressions: 300 },
			]);
			// A day read again replaces its count; a day 28 days before the latest is dropped.
			const state = p.consoles.state;
			state.putPageImpressions(PROPERTY, shiftDay(TODAY, -3), [["https://example.com/shoes", 10]]);
			state.putPageImpressions(PROPERTY, shiftDay(TODAY, 24), [["https://example.com/new", 5]]);
			expect(state.topPages([PROPERTY], 10)).toEqual([
				{ property: PROPERTY, page: "https://example.com/shoes", impressions: 10 },
				{ property: PROPERTY, page: "https://example.com/new", impressions: 5 },
			]);
			state.putPageImpressions(PROPERTY, shiftDay(TODAY, 25), [["https://example.com/new", 1]]);
			expect(state.topPages([PROPERTY], 10)).toEqual([
				{ property: PROPERTY, page: "https://example.com/new", impressions: 6 },
			]);
			// Disconnected: forgotten.
			p.consoles.remove(p.connection.id);
			expect(state.topPages([PROPERTY], 10)).toEqual([]);
		});
	},
);

describe("a read that stops part way", () => {
	it("defers on the day's quota, keeps what it read through, and the next takes up from there", async () => {
		const p = await setup({ test: null, readThrough: shiftDay(TODAY, -6) });
		await p.consoles.syncNow(p.connection.id, "admin");
		const params = p.started[0] as SearchReadParams;
		const d = (n: number) => shiftDay(TODAY, -n);
		const google = fakeConsole({
			rows: () => [],
			// The query×page table's third day finds the day's quota spent.
			fail: (_request, body) =>
				(body.dimensions as string[] | undefined)?.join() === "date,query,page" &&
				body.startDate === d(4)
					? {
							status: 403,
							body: {
								error: {
									code: 403,
									errors: [{ domain: "usageLimits", reason: "dailyLimitExceeded" }],
								},
							},
						}
					: null,
		});
		await runSearchRead(steps().steps, p.deps(google.fetch), params);
		expect(p.consoles.state.run(params.run)).toMatchObject({
			status: "deferred",
			error: { code: "daily_quota_exhausted" },
		});
		const after = p.consoles.state.connection(p.connection.id);
		// Every table holds through the 5th day back; the sitemaps were not reached.
		expect(after?.read_through.web).toBe(d(5));
		expect(after?.sitemaps_day).toBeNull();
		expect(after?.status).toBe("active");
		// Tomorrow's minute, not an hour.
		expect(after?.next_read_at).toBeGreaterThan(p.now() + 3_600_000);
		const next = await p.consoles.syncNow(p.connection.id, "admin");
		expect(next).toMatchObject({
			// AI Overviews, not reached, from where it last held.
			windows: [
				{ search_type: "web", from: d(5), to: d(3) },
				{ search_type: "web", scope: "generative_ai", from: d(6), to: d(3) },
			],
			sitemaps: true,
		});
	});

	it("sleeps a rate limit through and goes on", async () => {
		const p = await setup({ test: null, readThrough: shiftDay(TODAY, -3) });
		await p.consoles.syncNow(p.connection.id, "admin");
		let refused = 0;
		const google = fakeConsole({
			rows: () => [],
			fail: (request) =>
				request.url.endsWith("/searchAnalytics/query") && refused++ < 6
					? { status: 429, body: { error: { code: 429 } } }
					: null,
		});
		const s = steps();
		await runSearchRead(s.steps, p.deps(google.fetch), p.started[0] as SearchReadParams);
		expect(s.slept.map(([name]) => name)).toEqual([`web by_date ${shiftDay(TODAY, -3)} wait 1`]);
		expect(p.consoles.state.run(p.started[0]?.run ?? "")?.status).toBe("completed");
	});

	it("ends on a setup problem, the connection `needs_setup` with what to do", async () => {
		const p = await setup({ test: null, readThrough: shiftDay(TODAY, -3) });
		await p.consoles.syncNow(p.connection.id, "admin");
		const google = fakeConsole({
			fail: (request) =>
				request.url.endsWith("/searchAnalytics/query")
					? {
							status: 403,
							body: {
								error: {
									code: 403,
									message: "User does not have sufficient permission",
									errors: [{ domain: "global", reason: "forbidden" }],
								},
							},
						}
					: null,
		});
		await runSearchRead(steps().steps, p.deps(google.fetch), p.started[0] as SearchReadParams);
		const after = p.consoles.state.connection(p.connection.id);
		expect(after).toMatchObject({ status: "needs_setup", setup: { code: "permission_denied" } });
		expect(after?.setup?.fix).toContain(p.key.client_email);
		expect(google.requests.filter((r) => r.url.endsWith("/searchAnalytics/query"))).toHaveLength(1);
	});

	it("stops at its next step once the property is disconnected, its rows kept", async () => {
		const p = await setup({ test: null, readThrough: shiftDay(TODAY, -4) });
		await p.consoles.syncNow(p.connection.id, "admin");
		let asked = 0;
		const google = fakeConsole({
			fail: (request) => {
				if (request.url.endsWith("/searchAnalytics/query") && ++asked === 1)
					p.consoles.remove(p.connection.id);
				return null;
			},
		});
		await runSearchRead(steps().steps, p.deps(google.fetch), p.started[0] as SearchReadParams);
		// The step under way (by date, both days) finishes; no other is taken.
		expect(asked).toBe(2);
		expect(p.consoles.state.connection(p.connection.id)).toBeNull();
		expect(p.consoles.state.runs(p.connection.id)).toEqual([]);
	});
});

describe("a connection's test", () => {
	const deps = (fetcher: SearchReadDeps["fetch"]) => ({
		fetch: fetcher,
		now: Date.now,
		wait: async () => {},
	});

	it("passes for a property the service account is a user of, its permission kept", async () => {
		const { key } = await serviceAccount();
		const google = fakeConsole();
		expect(await testSearchConsole(PROPERTY, key, deps(google.fetch), ["www.example.com"])).toEqual(
			{
				ok: true,
				permission: "siteRestrictedUser",
				notes: [],
				requests: 1,
			},
		);
	});

	it("notes a property none of whose hosts is the project's site's", async () => {
		const { key } = await serviceAccount();
		const test = await testSearchConsole(PROPERTY, key, deps(fakeConsole().fetch), [
			"shop.other.com",
		]);
		expect(test).toMatchObject({ ok: true });
		expect((test as { notes: string[] }).notes[0]).toContain("shop.other.com");
	});

	it("refuses a property the service account is an unverified user of", async () => {
		const { key } = await serviceAccount();
		const google = fakeConsole({
			sites: [{ siteUrl: "https://example.com/", permissionLevel: "siteUnverifiedUser" }],
		});
		const test = await testSearchConsole("https://example.com/", key, deps(google.fetch));
		expect(test).toMatchObject({
			ok: false,
			refuse: true,
			problem: { code: "property_unverified" },
		});
		expect((test as { problem: { message: string } }).problem.message).toContain("verified access");
	});

	it("names the listed property a bare host meant", async () => {
		const { key } = await serviceAccount();
		const google = fakeConsole({
			sites: [{ siteUrl: "https://plotlens.ai/", permissionLevel: "siteOwner" }],
		});
		const test = await testSearchConsole("plotlens.ai", key, deps(google.fetch));
		expect(test).toMatchObject({
			ok: false,
			refuse: true,
			problem: { code: "property_not_listed" },
		});
		expect((test as { problem: { fix: string } }).problem.fix).toContain("https://plotlens.ai/");
	});

	it.each([
		"https://search.google.com/search-console/",
		"https://search.google.com/search-console/performance/search-analytics",
		"HTTPS://Search.Google.com/search-console",
	])("refuses Search Console's own address %s without asking Google", async (site) => {
		const { key } = await serviceAccount();
		const google = fakeConsole();
		const test = await testSearchConsole(site, key, deps(google.fetch));
		expect(test).toMatchObject({
			ok: false,
			refuse: true,
			problem: { code: "search_console_url" },
		});
		expect(google.requests).toHaveLength(0);
	});

	it("says to add the service account where the property is not listed, and where none is", async () => {
		const { key } = await serviceAccount();
		const other = await testSearchConsole(
			PROPERTY,
			key,
			deps(
				fakeConsole({
					sites: [{ siteUrl: "https://other.example/", permissionLevel: "siteOwner" }],
				}).fetch,
			),
		);
		expect(other).toMatchObject({
			ok: false,
			kind: "setup",
			problem: { code: "property_not_shared" },
		});
		expect((other as { problem: { fix: string } }).problem.fix).toContain(key.client_email);
		const none = await testSearchConsole(PROPERTY, key, deps(fakeConsole({ sites: [] }).fetch));
		expect(none).toMatchObject({ ok: false, kind: "setup", problem: { code: "no_properties" } });
	});

	it("says a refused key is to be made again", async () => {
		const { key } = await serviceAccount();
		const google = fakeFetch(() => ({
			status: 400,
			body: { error: "invalid_grant", error_description: "Invalid JWT Signature." },
		}));
		expect(await testSearchConsole(PROPERTY, key, deps(google.fetch))).toMatchObject({
			ok: false,
			kind: "setup",
			problem: { code: "credential_invalid" },
		});
	});
});
