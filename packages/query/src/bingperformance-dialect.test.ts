/**
 * Bing performance's reads (API.md §5.72), as Basin SQL takes them, run in
 * DuckDB: each day's sums of one site, a breakdown's rows most clicks
 * first, kept to a term; Bing's average position weighted by impressions
 * over days, never a plain average, a row with no position left out of
 * the weighing.
 */

import { describe, expect, it } from "vitest";
import {
	addBingSums,
	type BingRowsAsk,
	type BingScope,
	bingDaysSql,
	bingMetricsOf,
	bingRowsSql,
	bingSumsOf,
} from "./bingperformance.ts";
import { checkDialect } from "./dialect.ts";
import { duckRows, hasDuckDb } from "./engines.fixture.ts";

const SCOPE: BingScope = { site: "https://example.com/", from: "2026-12-01", to: "2026-12-02" };

const rows = [
	// Seen a thousand times at 2, once at 90: weighted, about 2.09; a plain average would say 46.
	["https://example.com/", "2026-12-01", "acme shoes", 40, 1000, 2],
	["https://example.com/", "2026-12-02", "acme shoes", 0, 1, 90],
	["https://example.com/", "2026-12-01", "Acme Boots", 7, 70, 6],
	// No position: its impressions counted, none weighed.
	["https://example.com/", "2026-12-02", "acme boots", 1, 30, null],
	// Outside the scope: another day, another site.
	["https://example.com/", "2026-11-30", "acme shoes", 999, 999, 1],
	["https://other.example/", "2026-12-01", "acme shoes", 999, 999, 1],
] as const;

const table = `(SELECT * FROM (VALUES ${rows
	.map(
		([site, date, query, clicks, impressions, position]) =>
			`('${site}', '${date}', '${query}', ${clicks}, ${impressions}, ${position === null ? "CAST(NULL AS DOUBLE)" : position})`,
	)
	.join(", ")}) AS t(site_url, date, query, clicks, impressions, avg_impression_position))`;

const ask = (more: Partial<BingRowsAsk> = {}): BingRowsAsk => ({
	...SCOPE,
	column: "query",
	limit: 100,
	...more,
});

describe("Bing performance's reads, as Basin SQL takes them", () => {
	it("keeps to the dialect", () => {
		expect(checkDialect(bingDaysSql("warehouse.bing_query_stats_v1_test_0", SCOPE))).toEqual([]);
		for (const one of [ask(), ask({ column: "page", search: "Shoes" }), ask({ limit: 1 })])
			expect(checkDialect(bingRowsSql("warehouse.bing_page_stats_v1_test_0", one))).toEqual([]);
	});

	it("weighs Bing's position by impressions, and has none where Bing gave none", () => {
		const metrics = bingMetricsOf(
			addBingSums([
				{ clicks: 40, impressions: 1000, position_weight: 2000, positioned: 1000 },
				{ clicks: 0, impressions: 1, position_weight: 90, positioned: 1 },
				{ clicks: 1, impressions: 30, position_weight: 0, positioned: 0 },
			]),
		);
		expect(metrics.position).toBeCloseTo(2090 / 1001, 10);
		expect(metrics.ctr).toBeCloseTo(41 / 1031, 10);
		expect(
			bingMetricsOf({ clicks: 1, impressions: 30, position_weight: 0, positioned: 0 }),
		).toEqual({ clicks: 1, impressions: 30, ctr: 1 / 30, position: null });
		expect(bingSumsOf({ clicks: "3", impressions: 7n, position_weight: null })).toEqual({
			clicks: 3,
			impressions: 7,
			position_weight: 0,
			positioned: 0,
		});
	});
});

describe.skipIf(!hasDuckDb())("Bing performance's reads, in DuckDB", () => {
	it("sums each day of the site's scope", () => {
		const days = duckRows(bingDaysSql(table, SCOPE));
		expect(days.map((one) => one.date)).toEqual(["2026-12-01", "2026-12-02"]);
		const total = bingMetricsOf(addBingSums(days.map(bingSumsOf)));
		expect(total).toMatchObject({ clicks: 48, impressions: 1101 });
		expect(total.position).toBeCloseTo((2000 + 90 + 6 * 70) / 1071, 10);
	});

	it("reads a breakdown's rows most clicks first, kept to a term in any case", () => {
		const read = (one: BingRowsAsk) =>
			duckRows(bingRowsSql(table, one)).map((row) => {
				const metrics = bingMetricsOf(bingSumsOf(row));
				return [row.key, metrics.clicks, metrics.impressions, metrics.position];
			});
		expect(read(ask())).toEqual([
			["acme shoes", 40, 1001, 2090 / 1001],
			["Acme Boots", 7, 70, 6],
			["acme boots", 1, 30, null],
		]);
		expect(read(ask({ search: "BOOTS" })).map((row) => row[0])).toEqual([
			"Acme Boots",
			"acme boots",
		]);
		expect(read(ask({ limit: 1 }))).toHaveLength(1);
	});
});
