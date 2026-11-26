/**
 * Ad-to-page routing's reads (API.md §5.66) as Basin SQL takes them: the ad tables'
 * text, keywords and search terms read in both engines alike; a router's
 * visits landed off its pages counted by ad group and path; and the sessions
 * an ad sent by the router's arm, joined to the spend that bought them. Run
 * in DuckDB and DataFusion, every event under and past Basin SQL's 2 KB JSON
 * cap, with the same answers.
 */

import { afterAll, describe, expect, it } from "vitest";
import { adSessionsQuery, adSpendSql } from "./adperformance.ts";
import {
	adCampaignsSql,
	adGroupsSql,
	adKeywordsSql,
	adSearchTermsSql,
	adTextSql,
	joinArmSpend,
	type RouteAds,
	urlExpandedQuery,
} from "./adrouting.ts";
import { inflated } from "./big.fixture.ts";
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

const FLAG = "router-search";
const S = (n: number) => sessionId(n, "2026-11-12");
const at = (minute: number) => `2026-11-12 10:${String(minute).padStart(2, "0")}:00`;

const view = (person: string, minute: number, session: string, url: string): Made => ({
	person,
	event: "$pageview",
	at: at(minute),
	session,
	properties: { $current_url: url, $host: "shop.test" },
});
const call = (
	person: string,
	minute: number,
	session: string,
	url: string,
	variant: string,
	code = "router",
): Made => ({
	person,
	event: "$feature_flag_called",
	at: at(minute),
	session,
	properties: {
		$feature_flag: FLAG,
		$feature_flag_response: variant,
		$feature_flag_variant: variant,
		$feature_flag_reason_code: code,
		$current_url: url,
	},
});
const buy = (person: string, minute: number, session: string, revenue: number): Made => ({
	person,
	event: "purchase",
	at: at(minute),
	session,
	properties: { revenue },
});

const BRAND = "https://shop.test/brand?plv_ag=111&plv_c=11";
const PRICE = "https://shop.test/price?plv_ag=222&plv_c=11";
const EXPANDED = "https://shop.test/blog/guide?plv_ag=111&plv_c=11&gclid=x";

const EVENTS: Made[] = [
	// Ad group 111: two routed (one bought 100), one held (bought 40).
	view("r1", 0, S(1), BRAND),
	call("r1", 0, S(1), BRAND, "brand_page"),
	buy("r1", 5, S(1), 100),
	view("r2", 1, S(2), BRAND),
	call("r2", 1, S(2), BRAND, "brand_page"),
	view("h1", 2, S(3), BRAND),
	call("h1", 2, S(3), BRAND, "control"),
	buy("h1", 6, S(3), 40),
	// Ad group 222: one routed, one not enrolled (no call).
	view("r3", 3, S(4), PRICE),
	call("r3", 3, S(4), PRICE, "price_page"),
	view("n1", 4, S(5), PRICE),
	// Ad group 111 landed off the router's pages: Google's final URL expansion; reported twice, one event.
	view("x1", 7, S(6), EXPANDED),
	{ ...call("x1", 7, S(6), EXPANDED, "false", "url_expanded"), id: "ux-1" },
	{ ...call("x1", 7, S(6), EXPANDED, "false", "url_expanded"), id: "ux-1" },
	// Another visitor, same page, by the description alone.
	view("x2", 8, S(7), EXPANDED),
	{
		...call("x2", 8, S(7), EXPANDED, "false", ""),
		properties: {
			$feature_flag: FLAG,
			$feature_flag_reason: "Tagged by an ad, landed off the router's pages",
			$current_url: EXPANDED,
		},
	},
	// Another flag's url_expanded, its visit's own view beside: not this router's, so no arm of it.
	view("x3", 9, S(8), EXPANDED),
	{
		...call("x3", 9, S(8), EXPANDED, "false", "url_expanded"),
		properties: {
			$feature_flag: "router-other",
			$feature_flag_reason_code: "url_expanded",
			$current_url: EXPANDED,
		},
	},
];

const WINDOW = { from: new Date("2026-11-10T00:00:00Z"), to: new Date("2026-11-17T00:00:00Z") };

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		["landed off the pages", urlExpandedQuery({ window: WINDOW, flags: [FLAG] }, given)],
		["landed off any router's pages", urlExpandedQuery({ window: WINDOW }, given)],
		[
			"sessions by arm",
			adSessionsQuery(
				{ window: WINDOW, goal: { event: "purchase" }, router: { flag: FLAG } },
				given,
			),
		],
	];
}

const LOC = "warehouse.ads_x_v1_test_0";
const SCOPE = { platform: "google", campaign_ids: ["11"], ad_group_ids: ["111"] };

describe("routing's reads, as Basin SQL takes them", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}
	it("reads the ad tables one each, no JSON, no join", () => {
		for (const sql of [
			adGroupsSql(LOC, SCOPE),
			adCampaignsSql(LOC, SCOPE),
			adTextSql(LOC, SCOPE),
			adKeywordsSql(LOC, SCOPE),
			adSearchTermsSql(LOC, SCOPE, "2026-11-10", "2026-11-16"),
		]) {
			expect(checkDialect(sql)).toEqual([]);
			expect(sql).not.toMatch(/\bJOIN\b|json/i);
		}
		// Performance Max's search terms are its campaign's: never kept to an ad group.
		expect(adSearchTermsSql(LOC, SCOPE, "2026-11-10", "2026-11-16")).not.toContain(
			"ad_group_id IN",
		);
		expect(adTextSql(LOC, SCOPE)).toContain("ad_group_id IN ('111')");
	});
	it("reads the router's call by name, alone", () => {
		expect(urlExpandedQuery({ window: WINDOW }, { project: "test" }).scans?.[0]?.names).toEqual([
			"$feature_flag_called",
		]);
		expect(
			adSessionsQuery({ window: WINDOW, goal: null, router: { flag: FLAG } }, { project: "test" })
				.scans?.[0]?.names,
		).toContain("$feature_flag_called");
	});
});

const sorted = (rows: unknown[][]) =>
	rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

for (const [label, events] of [
	["", EVENTS],
	[", every event past the cap", inflated(EVENTS, "stored")],
] as const) {
	describe.skipIf(!hasDuckDb() || !hasUv())(`routing's reads${label}, in both engines`, () => {
		const { engine, done } = madeEngine(events);
		afterAll(done);
		const tables = madeFusionTables(events);
		const local = { project: "test", catalog: LOCAL_CATALOG } as const;
		const duckPlans = plans({ ...local, dialect: "duckdb" });
		const fusionPlans = plans({ ...local, dialect: "r2sql" });
		const run = async (name: string) => {
			const i = duckPlans.findIndex(([one]) => one === name);
			const duck = (await engine.run((duckPlans[i] as [string, QueryPlan])[1])).rows as Array<
				Record<string, unknown>
			>;
			const fusion = datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables);
			expect(comparable(fusion)).toEqual(comparable(duck));
			return duck;
		};

		it("counts the visits an ad sent off the router's pages, by ad group and path, each once", async () => {
			const rows = await run("landed off the pages");
			expect(
				rows.map((row) => [
					row.flag,
					row.platform,
					row.campaign_id,
					row.ad_group_id,
					row.path,
					Number(row.calls),
					Number(row.visitors),
				]),
			).toEqual([[FLAG, "google", "11", "111", "/blog/guide", 2, 2]]);
			const all = await run("landed off any router's pages");
			expect(all.map((row) => row.flag).sort()).toEqual(["router-other", FLAG]);
		});

		it("puts each session an ad sent in the router's arm, with its conversions and revenue", async () => {
			const rows = await run("sessions by arm");
			expect(
				sorted(
					rows.map((row) => [
						row.ad_group_id,
						row.arm,
						Number(row.sessions),
						Number(row.conversions),
						Number(row.revenue),
					]),
				),
			).toEqual(
				sorted([
					["111", "routed", 2, 1, 100],
					["111", "holdout", 1, 1, 40],
					["111", "url_expanded", 2, 0, 0],
					["111", "none", 1, 0, 0],
					["222", "routed", 1, 0, 0],
					["222", "none", 1, 0, 0],
				]),
			);
		});
	});
}

const TEXT: FusionTable = {
	columns: {
		platform: "string",
		campaign_id: "string",
		ad_group_id: "string",
		field: "string",
		text: "string",
	},
	rows: [
		{
			platform: "google",
			campaign_id: "11",
			ad_group_id: "111",
			field: "headline",
			text: "Running Shoes Sale",
		},
		{
			platform: "google",
			campaign_id: "11",
			ad_group_id: "111",
			field: "headline",
			text: "Running Shoes Sale",
		},
		{
			platform: "google",
			campaign_id: "11",
			ad_group_id: "111",
			field: "final_url",
			text: "https://shop.test/brand",
		},
		{
			platform: "google",
			campaign_id: "11",
			ad_group_id: "222",
			field: "headline",
			text: "Prices",
		},
		{ platform: "google", campaign_id: "11", ad_group_id: "111", field: "path1", text: "shoes" },
	],
};

const TERMS: FusionTable = {
	columns: {
		platform: "string",
		date: "string",
		campaign_id: "string",
		ad_group_id: "string",
		search_term: "string",
		impressions: "int",
		clicks: "int",
		cost: "double",
		conversions: "double",
	},
	rows: [
		{
			platform: "google",
			date: "2026-11-12",
			campaign_id: "11",
			ad_group_id: "111",
			search_term: "trail running shoes",
			impressions: 100,
			clicks: 9,
			cost: 4.5,
			conversions: 1,
		},
		{
			platform: "google",
			date: "2026-11-13",
			campaign_id: "11",
			ad_group_id: "111",
			search_term: "trail running shoes",
			impressions: 50,
			clicks: 3,
			cost: 1.5,
			conversions: 0,
		},
		// Performance Max's: the campaign's, no ad group.
		{
			platform: "google",
			date: "2026-11-13",
			campaign_id: "11",
			ad_group_id: null,
			search_term: "cheap sneakers",
			impressions: 40,
			clicks: 4,
			cost: 2,
			conversions: 0,
		},
		// Outside the days.
		{
			platform: "google",
			date: "2026-11-20",
			campaign_id: "11",
			ad_group_id: "111",
			search_term: "late",
			impressions: 1,
			clicks: 100,
			cost: 1,
			conversions: 0,
		},
	],
};

const duckTable = (table: FusionTable) => {
	const cols = Object.keys(table.columns);
	const value = (v: unknown) =>
		v === null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v)}'`;
	return `(SELECT * FROM (VALUES ${table.rows.map((row) => `(${cols.map((c) => value(row[c])).join(", ")})`).join(", ")}) AS t(${cols.join(", ")}))`;
};

describe.skipIf(!hasDuckDb() || !hasUv())("the ad tables' text, in both engines", () => {
	it("reads each distinct text an ad group's ads say, and in how many", () => {
		const scope = { platform: "google", ad_group_ids: ["111"] };
		const duck = duckRows(adTextSql(duckTable(TEXT), scope));
		expect(comparable(datafusionWith(adTextSql("t", scope), { t: TEXT }))).toEqual(
			comparable(duck),
		);
		expect(duck.map((row) => [row.field, row.text, Number(row.ads)])).toEqual([
			["final_url", "https://shop.test/brand", 1],
			["headline", "Running Shoes Sale", 2],
		]);
	});

	it("sums each search term over the days, its campaign's kept beside its ad groups'", () => {
		const scope = { platform: "google", campaign_ids: ["11"] };
		const sql = (loc: string) => adSearchTermsSql(loc, scope, "2026-11-10", "2026-11-16");
		const duck = duckRows(sql(duckTable(TERMS)));
		expect(comparable(datafusionWith(sql("t"), { t: TERMS }))).toEqual(comparable(duck));
		expect(duck.map((row) => [row.ad_group_id, row.search_term, Number(row.clicks)])).toEqual([
			["111", "trail running shoes", 12],
			[null, "cheap sneakers", 4],
		]);
	});
});

describe("a router's arms beside the spend that bought them", () => {
	const ROUTES: RouteAds[] = [
		{ key: "brand", campaign_ids: ["11"], group_ids: ["111"], ad_ids: null },
		{ key: "price", campaign_ids: null, group_ids: ["222"], ad_ids: null },
		{ key: "openai", campaign_ids: null, group_ids: null, ad_ids: ["ad_1"] },
	];
	const SESSIONS = [
		{
			platform: "google",
			campaign_id: "11",
			ad_group_id: "111",
			arm: "routed",
			sessions: 8,
			conversions: 2,
			revenue: 200,
		},
		{
			platform: "google",
			campaign_id: "11",
			ad_group_id: "111",
			arm: "holdout",
			sessions: 2,
			conversions: 0,
			revenue: 0,
		},
		{
			platform: "google",
			campaign_id: "11",
			ad_group_id: "222",
			arm: "routed",
			sessions: 4,
			conversions: 1,
			revenue: 30,
		},
		{
			platform: "openai",
			campaign_id: "c",
			ad_group_id: null,
			ad_id: "ad_1",
			arm: "routed",
			sessions: 1,
			conversions: 1,
			revenue: 50,
		},
	];
	const SPEND = [
		{
			platform: "google",
			campaign_id: "11",
			ad_group_id: "111",
			cost: 50,
			clicks: 10,
			impressions: 100,
			currency: "USD",
		},
		{
			platform: "google",
			campaign_id: "11",
			ad_group_id: "222",
			cost: 20,
			clicks: 4,
			impressions: 40,
			currency: "USD",
		},
		{
			platform: "google",
			campaign_id: "99",
			ad_group_id: "999",
			cost: 1000,
			clicks: 1,
			impressions: 1,
			currency: "USD",
		},
	];

	it("gives each arm the spend its share of the route's sessions bought, and its own conversions", () => {
		const [pooled, brand, price, openai] = joinArmSpend(SESSIONS, SPEND, ROUTES);
		const arm = (one: typeof brand, key: string) => one?.arms.find((a) => a.arm === key);
		expect(brand?.spend).toEqual({ cost: 50, clicks: 10, impressions: 100, currency: "USD" });
		expect(arm(brand, "routed")).toMatchObject({
			sessions: 8,
			cost: 40,
			cost_per_conversion: 20,
			roas: 5,
		});
		expect(arm(brand, "holdout")).toMatchObject({ sessions: 2, cost: 10, roas: 0 });
		expect(arm(price, "routed")).toMatchObject({ cost: 20, roas: 1.5 });
		// An ad's route has its sessions, never a spend: ad_metrics is read by ad group.
		expect(openai?.spend).toBeNull();
		expect(arm(openai, "routed")).toMatchObject({ sessions: 1, cost: null });
		expect(openai?.note).toContain("names no campaign or ad group");
		// Pooled: the named routes' spend, never another campaign's, over their sessions alone, so
		// its revenue and its cost are of the same visits: the ad's route left out, and said.
		expect(pooled?.key).toBe("*");
		expect(pooled?.spend?.cost).toBe(70);
		expect(arm(pooled, "routed")).toMatchObject({
			sessions: 12,
			conversions: 3,
			revenue: 230,
			cost: 60,
			roas: 3.8333,
		});
		expect(pooled?.note).toContain("openai");
	});

	it("never adds spend billed in two currencies: none is joined, and the note says which", () => {
		const euro = {
			platform: "meta",
			campaign_id: "77",
			ad_group_id: "777",
			cost: 30,
			clicks: 6,
			impressions: 60,
			currency: "EUR",
		};
		const visits = {
			platform: "meta",
			campaign_id: "77",
			ad_group_id: "777",
			arm: "routed",
			sessions: 3,
			conversions: 1,
			revenue: 40,
		};
		const routes: RouteAds[] = [
			...ROUTES,
			{ key: "social", campaign_ids: ["77"], group_ids: null, ad_ids: null },
			{ key: "both", campaign_ids: null, group_ids: ["111", "777"], ad_ids: null },
		];
		const [pooled, brand, , , social, both] = joinArmSpend(
			[...SESSIONS, visits],
			[...SPEND, euro],
			routes,
		);
		// Each route billed in one currency keeps its own spend.
		expect(brand?.spend).toMatchObject({ cost: 50, currency: "USD" });
		expect(social?.spend).toEqual({ cost: 30, clicks: 6, impressions: 60, currency: "EUR" });
		expect(social?.arms.find((one) => one.arm === "routed")).toMatchObject({ cost: 30 });
		// A route naming ads of both, and the pooled, have none: 50 USD and 30 EUR are not 80 of either.
		for (const mixed of [both, pooled]) {
			expect(mixed?.spend).toBeNull();
			expect(mixed?.arms.every((one) => one.cost === null && one.roas === null)).toBe(true);
			expect(mixed?.note).toContain("EUR, USD");
		}
		// Their sessions are theirs all the same, and the pooled still names the route left out.
		expect(both?.arms.find((one) => one.arm === "routed")).toMatchObject({ sessions: 11 });
		expect(pooled?.note).toContain("openai");
		// A row whose currency was never read is its account's, not another currency.
		const [, unread] = joinArmSpend(SESSIONS, [...SPEND, { ...SPEND[0], currency: null }], ROUTES);
		expect(unread?.spend).toMatchObject({ cost: 100, currency: "USD" });
	});

	it("says no spend was read, and leaves each arm's cost out", () => {
		const [, brand] = joinArmSpend(SESSIONS, null, ROUTES);
		expect(brand?.spend).toBeNull();
		expect(brand?.arms.every((one) => one.cost === null)).toBe(true);
		expect(brand?.note).toContain("no spend read");
	});

	it("keeps spend's own SQL to the dialect", () => {
		expect(checkDialect(adSpendSql(LOC, "2026-11-10", "2026-11-16"))).toEqual([]);
	});
});
