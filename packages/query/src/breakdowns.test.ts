/**
 * A breakdown's value as SQL, run in both engines: several parts joined, a
 * part with none marked, a URL normalized, and a number binned by its range
 * as PostHog's histogram bins it (`trends_query_builder.py` at `6e7cc9f`).
 */

import { describe, expect, it } from "vitest";
import {
	binLabel,
	binnedValueSql,
	binRangeSql,
	type BreakdownPart,
	breakdownSql,
	breakdownValues,
	rawPartsSql,
} from "./breakdowns.ts";
import { checkDialect, DIALECTS, literal } from "./dialect.ts";
import { datafusion, duckRows, hasDuckDb, hasUv } from "./engines.fixture.ts";

// Two promoted columns, so DataFusion here, which has no JSON functions, reads them.
const BROWSER: BreakdownPart = { property: { type: "event", key: "$browser" } };
const URL: BreakdownPart = { property: { type: "event", key: "$current_url" } };

function rowsSql(rows: Array<[string | null, string | null]>): string {
	return rows
		.map(
			([browser, url], i) =>
				`SELECT ${i} AS i, ${browser === null ? "CAST(NULL AS VARCHAR)" : literal(browser)} AS browser, ${url === null ? "CAST(NULL AS VARCHAR)" : literal(url)} AS url`,
		)
		.join(" UNION ALL ");
}

describe("a value of several parts, and a bin's name", () => {
	it("reads a value's parts back, none where marked", () => {
		expect(breakdownValues("Chrome\u001f\u001e", 2)).toEqual(["Chrome", null]);
		expect(breakdownValues("a/b", 1)).toEqual(["a/b"]);
	});

	it("names a bin by its bounds, as ClickHouse writes them: PostHog's `[10,25]` and `[25,40.01]`", () => {
		expect(binLabel(10, 40, 2, 0)).toBe("[10,25]");
		expect(binLabel(10, 40, 2, 1)).toBe("[25,40.01]");
		// One value: every bin is it, the last a hundredth wider (test_trends_event_breakdowns_handle_null).
		expect(binLabel(4, 4, 10, 9)).toBe("[4,4.01]");
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("a breakdown's value, in both engines", () => {
	const engines = (sql: (dialect: "duckdb" | "r2sql") => string) => {
		const duck = duckRows(sql("duckdb"));
		expect(checkDialect(sql("r2sql"))).toEqual([]);
		const basin = datafusion(sql("r2sql"));
		expect(basin).toEqual(duck);
		return duck;
	};

	it("joins parts, marks one with none, and drops a value's own marks", () => {
		const rows: Array<[string | null, string | null]> = [
			["Chrome", "https://a.io/x/?"],
			["Chrome", null],
			[null, null],
			["Fire\u001efox", ""],
			[null, "https://a.io//#"],
		];
		const got = engines((dialect) => {
			const row = { dialect: DIALECTS[dialect], events: "" };
			const parts = [BROWSER, { ...URL, normalize_url: true }];
			return `SELECT i, ${breakdownSql(parts, row)} AS v FROM (${rowsSql(rows)}) t ORDER BY i`;
		});
		expect(got.map((r) => (r.v === null ? null : breakdownValues(String(r.v), 2)))).toEqual([
			["Chrome", "https://a.io/x"],
			["Chrome", null],
			null,
			// An empty URL normalizes to `/`, as PostHog's: `empty(trimRight(''))`.
			["Firefox", "/"],
			[null, "https://a.io"],
		]);
	});

	it("bins a number as PostHog's buckets do: the first whose bounds hold it", () => {
		const parts: BreakdownPart[] = [{ ...URL, bins: 2 }];
		const values: Array<[string | null, string | null]> = [
			[null, "10"],
			[null, "20"],
			[null, "25"],
			[null, "40"],
			[null, "x"],
			[null, null],
		];
		const got = engines((dialect) => {
			const row = { dialect: DIALECTS[dialect], events: "" };
			const raw = rawPartsSql(parts, row).map((p) => `${p.sql} AS ${p.as}`);
			return `WITH r AS (SELECT i, ${raw.join(", ")} FROM (${rowsSql(values)}) t),
mm AS (${binRangeSql(parts, "r")})
SELECT r.i, ${binnedValueSql(parts)} AS v, m.mn0, m.mx0 FROM r CROSS JOIN mm m ORDER BY r.i`;
		});
		expect(got.map((r) => r.v)).toEqual(["0000", "0000", "0001", "0001", null, null]);
		expect(Number(got[0]?.mn0)).toBe(10);
		expect(Number(got[0]?.mx0)).toBe(40);
	});
});
