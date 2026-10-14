/**
 * PostHog's two roundings: Python's `round`, exact and halves to even, and
 * ClickHouse's `round(x, 2)` of a Float64, its product rounded half to even,
 * as SQL that Basin SQL's engine and DuckDB both run.
 */

import { describe, expect, it } from "vitest";
import { DIALECTS } from "./dialect.ts";
import { datafusion, duckRows, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { clickhouseRoundSql, pythonRound } from "./rounding.ts";

describe("Python's round", () => {
	it.each([
		[0.125, 2, 0.12],
		[0.375, 2, 0.38],
		[2.675, 2, 2.67],
		[6.25, 1, 6.2],
		[66.66666666666667, 1, 66.7],
		[62.5, 0, 62],
		[63.5, 0, 64],
		[-2.5, 0, -2],
		[1000 / 16, 0, 62],
		[0.5, 0, 0],
		[1.5, 0, 2],
		[10.375, 2, 10.38],
		[33.33333333333333, 1, 33.3],
	])("round(%s, %s) is %s", (x, digits, want) => {
		expect(pythonRound(x, digits)).toBe(want);
	});
});

/** ClickHouse's: nearbyint of the double product, then divided back. */
function clickhouse(x: number, digits: number): number {
	const scale = 10 ** digits;
	const s = x * scale;
	const floor = Math.floor(s);
	const n = s - floor === 0.5 ? (floor % 2 === 0 ? floor : floor + 1) : Math.round(s);
	return n / scale;
}

describe.skipIf(!hasDuckDb() || !hasUv())("ClickHouse's round, as SQL", () => {
	// Every point of 0 to 96 cells across a viewport of 1 to 96 cells: PostHog's
	// `round(x / viewport_width, 2)` over what it stores.
	const xs = Array.from({ length: 97 }, (_, i) => i);
	const widths = Array.from({ length: 96 }, (_, i) => i + 1);
	const want = xs.flatMap((x) => widths.map((w) => clickhouse(x / w, 2)));

	it("knows the tie Python's and ClickHouse's agree on and JavaScript's does not: 8 of 64", () => {
		expect(clickhouse(8 / 64, 2)).toBe(0.12);
		expect(Math.round((8 / 64) * 100) / 100).toBe(0.13);
	});

	it("rounds every one as ClickHouse does, in DuckDB and DataFusion alike", () => {
		const duck = duckRows(
			`SELECT x, w, ${clickhouseRoundSql("CAST(x AS DOUBLE) / w", 2)} AS r
			 FROM range(0, 97) a(x), range(1, 97) b(w) ORDER BY x, w`,
		);
		expect(duck.map((row) => Number(row.r))).toEqual(want);
		const fusion = datafusion(
			`SELECT x, w, ${clickhouseRoundSql("CAST(x AS DOUBLE) / w", 2)} AS r
			 FROM (SELECT unnest(range(0, 97)) AS x) a CROSS JOIN (SELECT unnest(range(1, 97)) AS w) b
			 ORDER BY x, w`,
		);
		expect(fusion.map((row) => Number(row.r))).toEqual(want);
		expect(DIALECTS.r2sql.name).toBe("r2sql");
	});

	it("rounds a whole number's half to even, as ClickHouse's round(x)", () => {
		const values = [62.5, 63.5, 10.5, 9.375, -2.5];
		const duck = duckRows(
			`SELECT ${clickhouseRoundSql("v", 0)} AS r FROM (VALUES ${values.map((v) => `(${v})`).join(", ")}) t(v)`,
		);
		expect(duck.map((row) => Number(row.r))).toEqual([62, 64, 10, 9, -2]);
	});
});
