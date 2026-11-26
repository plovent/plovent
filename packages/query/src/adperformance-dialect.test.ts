/**
 * Ads against what their visits did (API.md §5.64): each session an ad sent, by its
 * first view's tracking suffix or click id, converted or not by the goal's
 * event with its revenue, as Basin SQL takes it, run in DuckDB with exact
 * counts and in DataFusion with the same rows; `ad_metrics`' spend summed
 * in both engines; and the two joined by platform, campaign and ad group.
 */

import { afterAll, describe, expect, it } from "vitest";
import {
	adSessionsQuery,
	type AdSessionsQuery,
	adSpendSql,
	joinAdPerformance,
} from "./adperformance.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import {
	comparable,
	datafusionWith,
	duckRows,
	type FusionTable,
	hasDuckDb,
	hasUv,
} from "./engines.fixture.ts";
import { type Made, madeEngine, madeFusionTables, sessionId } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

const S = (n: number, day = "2026-11-12") => sessionId(n, day);

const view = (
	person: string,
	at: string,
	session: string,
	url: string,
	extra: Record<string, unknown> = {},
): Made => ({
	person,
	event: "$pageview",
	at,
	session,
	properties: { $current_url: url, $host: "shop.test", ...extra },
});

const purchase = (
	person: string,
	at: string,
	session: string,
	revenue: number,
	id?: string,
): Made => ({
	person,
	event: "purchase",
	at,
	session,
	properties: { revenue, currency: "USD" },
	...(id ? { id } : {}),
});

const EVENTS: Made[] = [
	// Google Search's suffix and click id: converted, the purchase stored twice counted once.
	view("p1", "2026-11-12 10:00:00", S(1), "https://shop.test/brand?plv_ag=111&plv_c=11&gclid=abc"),
	view("p1", "2026-11-12 10:01:00", S(1), "https://shop.test/cart"),
	purchase("p1", "2026-11-12 10:05:00", S(1), 80, "o1"),
	purchase("p1", "2026-11-12 10:05:00", S(1), 80, "o1"),
	// The same ad group, not converted.
	view("p2", "2026-11-12 11:00:00", S(2), "https://shop.test/brand?plv_ag=111&plv_c=11"),
	// Performance Max's asset group; a visitor kept one in four: four sessions, four conversions.
	{
		...view(
			"p3",
			"2026-11-13 09:00:00",
			S(3, "2026-11-13"),
			"https://shop.test/?plv_asg=121&plv_c=12",
		),
		sample_interval: 4,
	},
	{ ...purchase("p3", "2026-11-13 09:10:00", S(3, "2026-11-13"), 20), sample_interval: 4 },
	// Meta's ad, ad set and campaign.
	view(
		"p4",
		"2026-11-13 12:00:00",
		S(4, "2026-11-13"),
		"https://shop.test/spring?plv_ad=a1&plv_as=s1&plv_c=c1&fbclid=x",
	),
	purchase("p4", "2026-11-13 12:30:00", S(4, "2026-11-13"), 50),
	// OpenAI's: a bare ad and campaign.
	view(
		"p5",
		"2026-11-14 08:00:00",
		S(5, "2026-11-14"),
		"https://shop.test/run?plv_ad=ad_1&plv_c=cmp_1",
	),
	// A click id masked, no suffix: Google's, campaign unknown.
	view("p6", "2026-11-14 08:30:00", S(6, "2026-11-14"), "https://shop.test/?gbraid=%3Cmasked%3E"),
	// No ad: not read.
	view("p7", "2026-11-14 09:00:00", S(7, "2026-11-14"), "https://shop.test/?utm_source=newsletter"),
	purchase("p7", "2026-11-14 09:05:00", S(7, "2026-11-14"), 999),
	// Its goal with no view: no visit, though its own URL carries an ad's suffix.
	purchase("p8", "2026-11-14 10:00:00", S(8, "2026-11-14"), 999),
	{
		...purchase("p10", "2026-11-14 11:00:00", S(10, "2026-11-14"), 999),
		properties: { revenue: 999, $current_url: "https://shop.test/?plv_ag=111&plv_c=11" },
	},
	// Begun before the window.
	view("p9", "2026-11-09 23:59:00", S(9, "2026-11-09"), "https://shop.test/?plv_ag=111&plv_c=11"),
	purchase("p9", "2026-11-10 00:10:00", S(9, "2026-11-09"), 999),
];

const WINDOW = { from: new Date("2026-11-10T00:00:00Z"), to: new Date("2026-11-17T00:00:00Z") };
const QUERY: AdSessionsQuery = { window: WINDOW, goal: { event: "purchase" } };

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		["sessions an ad sent, with the goal", adSessionsQuery(QUERY, given)],
		["with no goal", adSessionsQuery({ ...QUERY, goal: null }, given)],
	];
}

describe("the ad sessions read, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}
	it("reads only the views and the goal's event, by name", () => {
		expect(adSessionsQuery(QUERY, { project: "test" }).scans?.[0]?.names).toEqual([
			"$pageview",
			"$screen",
			"purchase",
		]);
	});
	it("spend's SQL keeps to the dialect", () => {
		expect(
			checkDialect(adSpendSql("warehouse.ads_metrics_v1_test_0", "2026-11-10", "2026-11-16")),
		).toEqual([]);
	});
});

const key = (row: Record<string, unknown>) => [
	row.platform,
	row.campaign_id,
	row.ad_group_id,
	row.ad_id,
	row.sessions,
	row.conversions,
	row.revenue,
];

describe.skipIf(!hasDuckDb())("the ad sessions read, in DuckDB", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);

	it("attributes each session an ad sent by its first view, each purchase once, weighted", async () => {
		const plan = adSessionsQuery(QUERY, {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
		});
		const rows = (await engine.run(plan)).rows
			.map(key)
			.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
		expect(rows).toEqual([
			["google", "11", "111", null, 2, 1, 80],
			["google", "12", "121", null, 4, 4, 80],
			["google", null, null, null, 1, 0, 0],
			["meta", "c1", "s1", "a1", 1, 1, 50],
			["openai", "cmp_1", null, "ad_1", 1, 0, 0],
		]);
	});
});

const SPEND: FusionTable = {
	columns: {
		platform: "string",
		account_id: "string",
		date: "string",
		level: "string",
		campaign_id: "string",
		ad_group_id: "string",
		cost: "double",
		impressions: "int",
		clicks: "int",
		conversions: "double",
		conversions_value: "double",
		currency: "string",
	},
	rows: [
		{
			platform: "google",
			account_id: "1",
			date: "2026-11-12",
			level: "ad_group",
			campaign_id: "11",
			ad_group_id: "111",
			cost: 25,
			impressions: 1000,
			clicks: 40,
			conversions: 1,
			conversions_value: 50,
			currency: "USD",
		},
		{
			platform: "google",
			account_id: "1",
			date: "2026-11-13",
			level: "ad_group",
			campaign_id: "11",
			ad_group_id: "111",
			cost: 15,
			impressions: 500,
			clicks: 10,
			conversions: 1,
			conversions_value: 30,
			currency: "USD",
		},
		{
			platform: "google",
			account_id: "1",
			date: "2026-11-13",
			level: "asset_group",
			campaign_id: "12",
			ad_group_id: "121",
			cost: 40,
			impressions: 800,
			clicks: 8,
			conversions: 3,
			conversions_value: 90,
			currency: "USD",
		},
		{
			platform: "google",
			account_id: "1",
			date: "2026-11-13",
			level: "campaign",
			campaign_id: "12",
			ad_group_id: null,
			cost: 5,
			impressions: 100,
			clicks: 1,
			conversions: 0,
			conversions_value: 0,
			currency: "USD",
		},
		{
			platform: "meta",
			account_id: "42",
			date: "2026-11-13",
			level: "ad",
			campaign_id: "c1",
			ad_group_id: "s1",
			cost: 10,
			impressions: 300,
			clicks: 5,
			conversions: 1,
			conversions_value: 50,
			currency: "USD",
		},
		// Outside the window's days.
		{
			platform: "meta",
			account_id: "42",
			date: "2026-11-20",
			level: "ad",
			campaign_id: "c1",
			ad_group_id: "s1",
			cost: 999,
			impressions: 1,
			clicks: 1,
			conversions: 0,
			conversions_value: 0,
			currency: "USD",
		},
	],
};

const duckTable = (table: FusionTable) => {
	const cols = Object.keys(table.columns);
	const value = (v: unknown) =>
		v === null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v)}'`;
	return `(SELECT * FROM (VALUES ${table.rows.map((row) => `(${cols.map((c) => value(row[c])).join(", ")})`).join(", ")}) AS t(${cols.join(", ")}))`;
};

describe.skipIf(!hasDuckDb() || !hasUv())("ad_metrics' spend, in both engines, joined", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);

	it("sums each ad group's spend over the window's days alike, and joins it to the sessions", async () => {
		const duck = duckRows(adSpendSql(duckTable(SPEND), "2026-11-10", "2026-11-16"));
		const fusion = datafusionWith(adSpendSql("ad_metrics", "2026-11-10", "2026-11-16"), {
			ad_metrics: SPEND,
		});
		expect(comparable(fusion)).toEqual(comparable(duck));
		expect(
			duck
				.map((row) => [row.platform, row.ad_group_id, Number(row.cost)])
				.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
		).toEqual([
			["google", "111", 40],
			["google", "121", 40],
			["google", null, 5],
			["meta", "s1", 10],
		]);
		const sessions = (
			await engine.run(
				adSessionsQuery(QUERY, { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" }),
			)
		).rows;
		const groups = joinAdPerformance(sessions, duck, "ad_group");
		expect(groups.find((row) => row.ad_group_id === "111")).toMatchObject({
			cost: 40,
			clicks: 50,
			sessions: 2,
			conversions: 1,
			revenue: 80,
			cost_per_conversion: 40,
			roas: 2,
			sessions_per_click: 0.04,
			platform_conversions: 2,
		});
		// Spend no session matched, and sessions no spend did, both kept.
		expect(
			groups.find((row) => row.campaign_id === "12" && row.ad_group_id === null),
		).toMatchObject({ cost: 5, sessions: 0 });
		expect(groups.find((row) => row.platform === "openai")).toMatchObject({
			cost: 0,
			sessions: 1,
			roas: null,
		});
		const campaigns = joinAdPerformance(sessions, duck, "campaign");
		expect(campaigns.find((row) => row.campaign_id === "12")).toMatchObject({
			cost: 45,
			sessions: 4,
			revenue: 80,
		});
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("the ad sessions read, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const tables = madeFusionTables(EVENTS);
	for (const [i, [name, plan]] of duckPlans.entries()) {
		it(name, async () => {
			const duck = comparable((await engine.run(plan)).rows);
			const fusion = comparable(
				datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables),
			);
			expect(duck.length, "rows").toBeGreaterThan(0);
			expect(fusion).toEqual(duck);
		});
	}
});
