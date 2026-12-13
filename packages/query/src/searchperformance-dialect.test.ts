/**
 * Search performance's reads (API.md §5.72), as Basin SQL takes them, run in
 * DuckDB and in DataFusion with the same rows: each day's totals, a
 * breakdown's rows most clicks first, kept to a query, a page, a path or a
 * term, and the period before's rows by the values shown. Position is
 * weighted by impressions, never a plain average; a page is matched by its
 * path with its host, query string and fragment cut. AI Overviews and AI
 * Mode's tables, which hold no position, are read without one. Then search
 * findings' reads: low CTR on the first pages, striking distance and
 * falling pages.
 */

import { describe, expect, it } from "vitest";
import { checkDialect } from "./dialect.ts";
import {
	comparable,
	datafusionWith,
	duckRows,
	type FusionTable,
	hasDuckDb,
	hasUv,
} from "./engines.fixture.ts";
import {
	addSums,
	countryAlpha2,
	metricsOf,
	pathsOf,
	type SearchRowsAsk,
	type SearchScope,
	searchDaysSql,
	searchRowsSql,
	sumsOf,
} from "./searchperformance.ts";
import {
	fallingPagesSql,
	lowCtrSql,
	SEARCH_OPPORTUNITY_RULES,
	strikingDistanceSql,
} from "./searchopportunities.ts";

const SCOPE: SearchScope = {
	property: "sc-domain:example.com",
	searchType: "web",
	from: "2026-12-01",
	to: "2026-12-02",
};

const row = (
	date: string,
	query: string,
	page: string,
	clicks: number,
	impressions: number,
	position: number,
	more: Record<string, unknown> = {},
) => ({
	property: "sc-domain:example.com",
	search_type: "web",
	date,
	query,
	page,
	clicks,
	impressions,
	ctr: impressions ? clicks / impressions : 0,
	position,
	...more,
});

const QUERY_PAGE: FusionTable = {
	columns: {
		property: "string",
		search_type: "string",
		date: "string",
		query: "string",
		page: "string",
		clicks: "int",
		impressions: "int",
		ctr: "double",
		position: "double",
	},
	rows: [
		// Seen a thousand times at 2, and once at 90: weighted, about 2.09; a plain average would say 46.
		row("2026-12-01", "acme shoes", "https://example.com/shoes", 40, 1000, 2),
		row("2026-12-02", "acme shoes", "https://example.com/shoes", 0, 1, 90),
		row("2026-12-01", "acme shoes", "https://example.com/shoes?color=red#:~:text=red", 5, 100, 4),
		row("2026-12-01", "running shoes", "https://www.example.com/shoes/", 3, 300, 11),
		row("2026-12-01", "Acme Boots", "https://example.com/boots", 7, 70, 6),
		row("2026-12-01", "acme home", "https://example.com", 2, 20, 1),
		row("2026-12-01", "acme home", "https://example.com/", 1, 10, 3),
		// Outside the scope: another day, another search type, another property.
		row("2026-11-30", "acme shoes", "https://example.com/shoes", 999, 999, 1),
		row("2026-12-01", "acme shoes", "https://example.com/shoes", 999, 999, 1, {
			search_type: "image",
		}),
		row("2026-12-01", "acme shoes", "https://example.com/shoes", 999, 999, 1, {
			property: "https://example.com/",
		}),
	],
};

const BY_DATE: FusionTable = {
	columns: {
		property: "string",
		search_type: "string",
		date: "string",
		clicks: "int",
		impressions: "int",
		ctr: "double",
		position: "double",
	},
	rows: [
		["2026-12-01", 60, 1600, 3],
		["2026-12-02", 1, 400, 8],
		// After the scope.
		["2026-12-03", 9, 9, 1],
	].map(([date, clicks, impressions, position]) => ({
		property: "sc-domain:example.com",
		search_type: "web",
		date,
		clicks,
		impressions,
		ctr: 0,
		position,
	})),
};

/** AI Overviews and AI Mode's pages, as Google gives them: no position column. */
const AI_BY_PAGE: FusionTable = {
	columns: {
		property: "string",
		search_type: "string",
		date: "string",
		page: "string",
		clicks: "int",
		impressions: "int",
		ctr: "double",
	},
	rows: [
		["2026-12-01", "https://example.com/guide", 3, 50],
		["2026-12-02", "https://example.com/guide", 1, 30],
		["2026-12-02", "https://example.com/shoes", 2, 100],
	].map(([date, page, clicks, impressions]) => ({
		property: "sc-domain:example.com",
		search_type: "web",
		date,
		page,
		clicks,
		impressions,
		ctr: 0,
	})),
};

const AI_SCOPE: SearchScope = { ...SCOPE, positioned: false };

const duckTable = (table: FusionTable) => {
	const cols = Object.keys(table.columns);
	const value = (v: unknown) =>
		v === null
			? "NULL"
			: typeof v === "number"
				? String(v)
				: `'${String(v).replaceAll("'", "''")}'`;
	return `(SELECT * FROM (VALUES ${table.rows.map((one) => `(${cols.map((c) => value(one[c])).join(", ")})`).join(", ")}) AS t(${cols.join(", ")}))`;
};

const rowsAsk = (more: Partial<SearchRowsAsk> = {}): SearchRowsAsk => ({
	...SCOPE,
	dimension: "query",
	limit: 100,
	...more,
});

const ASKS: Array<[string, SearchRowsAsk]> = [
	["by query", rowsAsk()],
	["a query's pages", rowsAsk({ dimension: "page", query: "acme shoes" })],
	["a page's queries", rowsAsk({ page: "https://example.com/shoes" })],
	["a path's queries, any host, query string and fragment cut", rowsAsk({ path: "/shoes" })],
	["the root's queries, with or without its slash", rowsAsk({ path: "/" })],
	["a term, any case", rowsAsk({ search: "ACME" })],
	["the rows shown, again", rowsAsk({ keys: ["acme shoes", "it's none"] })],
	["no rows shown", rowsAsk({ keys: [] })],
	["the top one", rowsAsk({ limit: 1 })],
];

describe("search performance's reads, as Basin SQL takes them", () => {
	it("keeps to the dialect", () => {
		expect(checkDialect(searchDaysSql("warehouse.search_by_date_v1_test_0", SCOPE))).toEqual([]);
		for (const [, ask] of ASKS) {
			expect(checkDialect(searchRowsSql("warehouse.search_by_query_page_v1_test_0", ask))).toEqual(
				[],
			);
		}
		const ai = searchRowsSql("warehouse.search_ai_by_page_v1_test_0", {
			...AI_SCOPE,
			dimension: "page",
			limit: 10,
		});
		expect(checkDialect(ai)).toEqual([]);
		expect(checkDialect(searchDaysSql("warehouse.search_ai_by_date_v1_test_0", AI_SCOPE))).toEqual(
			[],
		);
		expect(ai).not.toContain("position");
	});

	it("says no position where the table holds none", () => {
		expect(metricsOf({ clicks: 3, impressions: 60, position_weight: 0 }, false)).toEqual({
			clicks: 3,
			impressions: 60,
			ctr: 0.05,
			position: null,
		});
	});

	it("says a country as alpha-2, Google's unknown region as none", () => {
		expect(countryAlpha2("usa")).toBe("US");
		expect(countryAlpha2("GBR")).toBe("GB");
		expect(countryAlpha2("xkk")).toBe("XK");
		expect(countryAlpha2("zzz")).toBeNull();
		expect(countryAlpha2("qqq")).toBe("QQQ");
		expect(countryAlpha2(null)).toBeNull();
	});

	it("matches a path with its query string and fragment cut, the root with or without its slash", () => {
		expect(pathsOf("/shoes?x=1#top")).toEqual(["/shoes"]);
		expect(pathsOf("/")).toEqual(["/", ""]);
		expect(pathsOf("")).toEqual(["/", ""]);
	});

	it("weighs position by impressions, never a plain average, and has none with no impression", () => {
		const sums = addSums([
			{ clicks: 40, impressions: 1000, position_weight: 2 * 1000 },
			{ clicks: 0, impressions: 1, position_weight: 90 * 1 },
		]);
		const metrics = metricsOf(sums);
		expect(metrics.position).toBeCloseTo(2090 / 1001, 10);
		expect(metrics.position).not.toBeCloseTo((2 + 90) / 2, 0);
		expect(metrics.ctr).toBeCloseTo(40 / 1001, 10);
		expect(metricsOf({ clicks: 0, impressions: 0, position_weight: 0 })).toEqual({
			clicks: 0,
			impressions: 0,
			ctr: null,
			position: null,
		});
		expect(sumsOf({ clicks: "3", impressions: 7n, position_weight: null })).toEqual({
			clicks: 3,
			impressions: 7,
			position_weight: 0,
		});
	});
});

describe.skipIf(!hasDuckDb())("search performance's reads, in DuckDB", () => {
	const read = (ask: SearchRowsAsk) =>
		duckRows(searchRowsSql(duckTable(QUERY_PAGE), ask)).map((one) => {
			const metrics = metricsOf(sumsOf(one));
			return [
				one.key,
				metrics.clicks,
				metrics.impressions,
				metrics.position === null ? null : Number(metrics.position.toFixed(4)),
			];
		});

	it("sums each day of the scope, weighing position by impressions", () => {
		const days = duckRows(searchDaysSql(duckTable(BY_DATE), SCOPE));
		expect(days.map((one) => one.date)).toEqual(["2026-12-01", "2026-12-02"]);
		const total = metricsOf(addSums(days.map(sumsOf)));
		expect(total).toMatchObject({ clicks: 61, impressions: 2000 });
		expect(total.position).toBeCloseTo((3 * 1600 + 8 * 400) / 2000, 10);
	});

	it("breaks down by query, most clicks first, each position weighted by its impressions", () => {
		expect(read(rowsAsk())).toEqual([
			["acme shoes", 45, 1101, Number(((2 * 1000 + 90 + 4 * 100) / 1101).toFixed(4))],
			["Acme Boots", 7, 70, 6],
			["running shoes", 3, 300, 11],
			["acme home", 3, 30, Number(((1 * 20 + 3 * 10) / 30).toFixed(4))],
		]);
	});

	it("keeps to a query's pages, a page's queries, a path's and a term's", () => {
		expect(read(rowsAsk({ dimension: "page", query: "acme shoes" })).map((one) => one[0])).toEqual([
			"https://example.com/shoes",
			"https://example.com/shoes?color=red#:~:text=red",
		]);
		expect(read(rowsAsk({ page: "https://example.com/shoes" }))).toEqual([
			["acme shoes", 40, 1001, Number((2090 / 1001).toFixed(4))],
		]);
		expect(read(rowsAsk({ path: "/shoes" })).map((one) => one[0])).toEqual(["acme shoes"]);
		expect(read(rowsAsk({ path: "/shoes/" })).map((one) => one[0])).toEqual(["running shoes"]);
		expect(read(rowsAsk({ path: "/" }))).toEqual([
			["acme home", 3, 30, Number((50 / 30).toFixed(4))],
		]);
		expect(read(rowsAsk({ search: "ACME" })).map((one) => one[0])).toEqual([
			"acme shoes",
			"Acme Boots",
			"acme home",
		]);
		expect(read(rowsAsk({ keys: ["acme home", "it's none"] })).map((one) => one[0])).toEqual([
			"acme home",
		]);
		expect(read(rowsAsk({ keys: [] }))).toEqual([]);
		expect(read(rowsAsk({ limit: 1 })).map((one) => one[0])).toEqual(["acme shoes"]);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("search performance's reads, in both engines", () => {
	it("each day's totals", () => {
		const duck = duckRows(searchDaysSql(duckTable(BY_DATE), SCOPE));
		const fusion = datafusionWith(searchDaysSql("by_date", SCOPE), { by_date: BY_DATE });
		expect(comparable(fusion)).toEqual(comparable(duck));
	});
	for (const [name, ask] of ASKS) {
		it(name, () => {
			const duck = duckRows(searchRowsSql(duckTable(QUERY_PAGE), ask));
			const fusion = datafusionWith(searchRowsSql("by_query_page", ask), {
				by_query_page: QUERY_PAGE,
			});
			expect(comparable(fusion)).toEqual(comparable(duck));
		});
	}
	it("AI Overviews' pages, a table with no position", () => {
		const ask: SearchRowsAsk = { ...AI_SCOPE, dimension: "page", limit: 10 };
		const duck = duckRows(searchRowsSql(duckTable(AI_BY_PAGE), ask));
		const fusion = datafusionWith(searchRowsSql("ai_by_page", ask), { ai_by_page: AI_BY_PAGE });
		expect(comparable(fusion)).toEqual(comparable(duck));
		expect(duck.map((one) => [one.key, Number(one.clicks), Number(one.impressions)])).toEqual([
			["https://example.com/guide", 4, 80],
			["https://example.com/shoes", 2, 100],
		]);
	});
});

// ---- Search findings -----------------------------------------------------------------

const BY_PAGE: FusionTable = {
	columns: {
		property: "string",
		search_type: "string",
		date: "string",
		page: "string",
		clicks: "int",
		impressions: "int",
		ctr: "double",
		position: "double",
	},
	rows: [
		// From 100 clicks to 60: falling. From 100 to 81, or 99 to 10: not said.
		["2026-11-01", "https://example.com/blog", 100, 2000, 3],
		["2026-12-01", "https://example.com/blog", 60, 1800, 4],
		["2026-11-01", "https://example.com/steady", 100, 900, 3],
		["2026-12-01", "https://example.com/steady", 81, 900, 3],
		["2026-11-01", "https://example.com/small", 99, 900, 3],
		["2026-12-01", "https://example.com/small", 10, 900, 3],
		// Gone altogether: falling to none.
		["2026-11-02", "https://example.com/gone", 300, 3000, 2],
		// Before the days before.
		["2026-10-01", "https://example.com/steady", 999, 9999, 1],
	].map(([date, page, clicks, impressions, position]) => ({
		property: "sc-domain:example.com",
		search_type: "web",
		date,
		page,
		clicks,
		impressions,
		ctr: 0,
		position,
	})),
};

const FINDINGS: Array<[string, (location: string) => string]> = [
	["low CTR on the first pages", (location) => lowCtrSql(location, SCOPE, 20)],
	["striking distance", (location) => strikingDistanceSql(location, SCOPE, 20)],
	["falling pages", (location) => fallingPagesSql(location, SCOPE, "2026-10-30", 20)],
];

describe("search findings' reads, as Basin SQL takes them", () => {
	it("keeps to the dialect", () => {
		for (const [, sql] of FINDINGS) {
			expect(checkDialect(sql("warehouse.search_by_query_page_v1_test_0"))).toEqual([]);
		}
	});

	it("names where each threshold comes from, and holds PostHog's", () => {
		expect(SEARCH_OPPORTUNITY_RULES.low_ctr).toEqual({
			days: 7,
			minImpressions: 100,
			maxCtr: 0.02,
			maxPosition: 20,
		});
		expect(SEARCH_OPPORTUNITY_RULES.striking_distance).toMatchObject({
			minPosition: 5,
			maxPosition: 20,
			minImpressions: 100,
		});
	});
});

describe.skipIf(!hasDuckDb())("search findings' reads, in DuckDB", () => {
	const keys = (rows: Array<Record<string, unknown>>) =>
		rows.map((one) => [one.query ?? null, one.page]);

	it("finds pairs seen 100 times or more at 20 or better, clicked under 2% of the time, position weighted", () => {
		const low = duckRows(lowCtrSql(duckTable(QUERY_PAGE), SCOPE, 20));
		// 3 in 300 at 11: 1%. The shoes page is clicked 4% of the time; the boots seen 70 times.
		expect(keys(low)).toEqual([["running shoes", "https://www.example.com/shoes/"]]);
		// Its days alone: the shoes seen once, at 90, on the second day.
		const none = duckRows(lowCtrSql(duckTable(QUERY_PAGE), { ...SCOPE, from: SCOPE.to }, 20));
		expect(keys(none)).toEqual([]);
	});

	it("finds pairs in striking distance, 5 to 20 by weighted position, seen 100 times or more", () => {
		const near = duckRows(strikingDistanceSql(duckTable(QUERY_PAGE), SCOPE, 20));
		// The shoes page weighs 2.09 and its address with a query string 4: too high.
		expect(keys(near)).toEqual([["running shoes", "https://www.example.com/shoes/"]]);
	});

	it("finds pages whose clicks fell a fifth or more from 100 or more, the most impressions now first", () => {
		const falling = duckRows(fallingPagesSql(duckTable(BY_PAGE), SCOPE, "2026-10-30", 20));
		expect(
			falling.map((one) => [one.page, metricsOf(sumsOf(one)).clicks, Number(one.previous_clicks)]),
		).toEqual([
			["https://example.com/blog", 60, 100],
			["https://example.com/gone", 0, 300],
		]);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("search findings' reads, in both engines", () => {
	for (const [name, sql] of FINDINGS) {
		it(name, () => {
			const table = name === "falling pages" ? BY_PAGE : QUERY_PAGE;
			const duck = duckRows(sql(duckTable(table)));
			const fusion = datafusionWith(sql("findings"), { findings: table });
			expect(comparable(fusion)).toEqual(comparable(duck));
		});
	}
});
