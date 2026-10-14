/**
 * The SQL of a trend's other displays, in both engines: a heatmap's day of
 * the week and hour, cut in a zone and counted by `CUBE`. A box plot's
 * quartiles are a percentile math's (`dialect.ts`): interpolated in DuckDB,
 * as ClickHouse's `quantile` is for PostHog, and approximate in Basin SQL.
 */

import { describe, expect, it } from "vitest";
import { checkDialect, DIALECTS, literal } from "./dialect.ts";
import { boxPlotQuery, heatmapQuery } from "./displays.ts";
import { datafusion, duckRows, hasDuckDb, hasUv } from "./engines.fixture.ts";

const WINDOW = { from: new Date("2023-12-01T00:00:00Z"), to: new Date("2023-12-05T00:00:00Z") };

describe("a display's SQL, as Basin SQL takes it", () => {
	it("checks a box plot's and a heatmap's", () => {
		const plot = boxPlotQuery(
			{
				window: WINDOW,
				interval: "day",
				zone: "UTC",
				week_start: "sunday",
				series: [
					{ event: null, property: { type: "event", key: "revenue" } },
					{ event: "$pageview", property: { type: "session", key: "$session_duration" } },
				],
			},
			{ project: "test" },
		);
		expect(checkDialect(plot.sql)).toEqual([]);
		for (const math of ["total", "dau"] as const) {
			for (const by_session_start of [false, true]) {
				const map = heatmapQuery(
					{
						window: WINDOW,
						zone: "Europe/Paris",
						event: "$pageview",
						math,
						by_session_start,
					},
					{ project: "test" },
				);
				expect(checkDialect(map.sql)).toEqual([]);
			}
		}
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("a display's SQL, in both engines", () => {
	const engines = (sql: (dialect: "duckdb" | "r2sql") => string) => {
		const duck = duckRows(sql("duckdb"));
		expect(checkDialect(sql("r2sql"))).toEqual([]);
		const basin = datafusion(sql("r2sql"));
		expect(basin).toEqual(duck);
		return duck;
	};
	const rows = (values: Array<[string, string]>) =>
		values
			.map(
				([person, ts], i) =>
					`SELECT ${i} AS i, ${literal(person)} AS person, TIMESTAMP '${ts}' AS ts`,
			)
			.join(" UNION ALL ");

	it("cuts days and hours in the zone, Monday 1, and counts them every way at once", () => {
		const got = engines((dialect) => {
			const local = DIALECTS[dialect].local("ts", "America/New_York");
			return `WITH hc AS (
    SELECT person, CAST(CASE WHEN date_part('dow', ${local}) = 0 THEN 7 ELSE date_part('dow', ${local}) END AS BIGINT) AS d,
        CAST(date_part('hour', ${local}) AS BIGINT) AS h
    FROM (${rows([
			["a", "2023-12-03 03:30:00"],
			["a", "2023-12-04 15:00:00"],
			["b", "2023-12-04 15:59:59"],
		])}) t
)
SELECT d, h, count(DISTINCT person) AS v FROM hc GROUP BY CUBE(d, h) ORDER BY d NULLS LAST, h NULLS LAST`;
		});
		expect(got.map((row) => [row.d, row.h, Number(row.v)])).toEqual([
			// Sunday 03:30 UTC is Saturday 22:30 in New York.
			[1, 10, 2],
			[1, null, 2],
			[6, 22, 1],
			[6, null, 1],
			[null, 10, 2],
			[null, 22, 1],
			[null, null, 2],
		]);
	});
});
