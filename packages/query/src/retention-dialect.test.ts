/**
 * Retention's `RetentionFilter` shapes, as Basin SQL takes them: every
 * combination the API asks checked against the dialect, and the constructs
 * new to them run in DataFusion, Basin SQL's engine, and DuckDB alike.
 */

import { afterAll, describe, expect, it } from "vitest";
import { checkDialect, DIALECTS } from "./dialect.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { madeEngine, madeFusionTables } from "./made.fixture.ts";
import {
	datafusionWith,
	comparable,
	datafusion,
	duckRows,
	hasDuckDb,
	hasUv,
} from "./engines.fixture.ts";
import { retentionActorRows, type RetentionQuery, retentionQuery } from "./retention.ts";
import { actorsPlan } from "./actors.ts";
import { unkept } from "./project.fixture.ts";

const BASE: RetentionQuery = {
	window: { from: new Date("2020-06-10T00:00:00Z"), to: new Date("2020-06-17T00:00:00Z") },
	interval: "day",
	zone: "Europe/Paris",
	week_start: "monday",
	total_intervals: 7,
	target: { event: "signed_up" },
	returning: { event: "$pageview" },
};
const BROWSER = { property: { type: "event" as const, key: "browser" } };
const COHORTS = [
	{ key: "5", plan: { static: ["a", "b"] } },
	{ key: "all", plan: null },
];

describe("retention's filters, as Basin SQL takes them", () => {
	const types = [
		"retention_recurring",
		"retention_first_time",
		"retention_first_ever_occurrence",
	] as const;
	const options: Array<[string, Partial<RetentionQuery>]> = [
		["cumulative", { cumulative: true }],
		["a minimum", { minimum_occurrences: 3 }],
		["brackets", { brackets: [2, 3] }],
		[
			"brackets, cumulative, a minimum",
			{ brackets: [2, 3], cumulative: true, minimum_occurrences: 2 },
		],
		["a sum", { aggregate: { math: "sum", property: { type: "event", key: "revenue" } } }],
		["a breakdown", { breakdown: { part: BROWSER, limit: 5 } }],
		["a breakdown, cumulative", { breakdown: { part: BROWSER, limit: 5 }, cumulative: true }],
		["cohorts", { breakdown: { cohorts: COHORTS, limit: 2 } }],
		[
			"an average by value",
			{
				aggregate: { math: "avg", property: { type: "person", key: "score" } },
				breakdown: { part: BROWSER, limit: 5 },
			},
		],
		["rolling", { windows: "rolling" }],
		[
			"rolling by value, a minimum",
			{ windows: "rolling", breakdown: { part: BROWSER, limit: 5 }, minimum_occurrences: 2 },
		],
		["rolling by cohort", { windows: "rolling", breakdown: { cohorts: COHORTS, limit: 2 } }],
	];
	for (const type of types) {
		for (const [name, more] of options) {
			it(`${type}, ${name}`, () => {
				const query: RetentionQuery = { ...BASE, type, ...more };
				const plan = retentionQuery(query, { project: "test" });
				expect(checkDialect(plan.sql)).toEqual([]);
				// And keeps every read to its project, as the tables hold every project's.
				expect(unkept(plan)).toEqual([]);
				for (const matched of [false, true]) {
					const cell = {
						matched,
						cohort: 1,
						interval: 1,
						...(query.breakdown ? { kind: 2 as const } : {}),
					};
					const actors = actorsPlan(
						retentionActorRows(query, cell, { project: "test" }),
						{ limit: 10 },
						{
							project: "test",
						},
					);
					expect(checkDialect(actors.sql)).toEqual([]);
					expect(unkept(actors)).toEqual([]);
				}
			});
		}
	}
});

describe.skipIf(!hasDuckDb() || !hasUv())("retention's new constructs, in both engines", () => {
	const engines = (sql: (dialect: "duckdb" | "r2sql") => string) => {
		const duck = duckRows(sql("duckdb"));
		expect(checkDialect(sql("r2sql"))).toEqual([]);
		const basin = datafusion(sql("r2sql"));
		expect(basin).toEqual(duck);
		return duck;
	};

	it("unnests an array chosen row by row, and a row's cohorts, nulls dropped", () => {
		const got = engines((dialect) => {
			const array = DIALECTS[dialect].array;
			return `WITH x AS (SELECT 'p' AS person, 1 AS r, 3 AS w UNION ALL SELECT 'q', 0, 2),
m AS (SELECT 'p' AS key)
SELECT person, k, v FROM (
    SELECT x.person, unnest(CASE WHEN x.r = 1 THEN ${array("0", "x.w")} ELSE ${array("0")} END) AS k,
        unnest(${array("CASE WHEN m.key IS NOT NULL THEN '5' END", "'all'")}) AS v
    FROM x LEFT JOIN m ON m.key = x.person
) c
WHERE v IS NOT NULL
ORDER BY person, k, v`;
		});
		expect(got.map((row) => [row.person, Number(row.k), row.v])).toEqual([
			["p", 0, "5"],
			["p", 3, "all"],
			["q", 0, "all"],
		]);
	});

	it("ranks values by their totals, a missing one among them", () => {
		const got = engines(
			() => `WITH c AS (
    SELECT 'a' AS v, 0 AS s, 0 AS k, 3 AS n UNION ALL SELECT 'a', 1, 0, 1
    UNION ALL SELECT CAST(NULL AS VARCHAR), 0, 0, 4 UNION ALL SELECT 'b', 0, 0, 4 UNION ALL SELECT 'b', 0, 1, 2
),
t AS (SELECT *, sum(CASE WHEN k = 0 THEN n ELSE 0 END) OVER (PARTITION BY v) AS total FROM c),
r AS (SELECT *, dense_rank() OVER (ORDER BY total DESC, coalesce(v, '')) AS rank FROM t)
SELECT DISTINCT v, rank FROM r ORDER BY rank`,
		);
		// Each totals 4, its cohorts' sizes: ties go by value, a missing one as `''`.
		expect(got.map((row) => [row.v, Number(row.rank)])).toEqual([
			[null, 1],
			["a", 2],
			["b", 3],
		]);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("retention recording matches in both engines", () => {
	const events = [
		{ person: "p", event: "signed_up", session: "s1", at: "2020-06-10T10:00:00Z" },
		{ person: "p", event: "$pageview", session: "s2", at: "2020-06-11T10:01:00Z" },
	];
	const { engine, done } = madeEngine(events);
	afterAll(done);
	const tables = madeFusionTables(events);
	for (const type of [
		"retention_recurring",
		"retention_first_time",
		"retention_first_ever_occurrence",
	] as const) {
		for (const windows of ["rolling", "calendar", "aggregate"] as const) {
			it(`${type} ${windows}`, async () => {
				const plan = (dialect: "duckdb" | "r2sql") => {
					const given = { dialect, project: "test", catalog: LOCAL_CATALOG };
					const rows = retentionActorRows(
						{
							...BASE,
							zone: "UTC",
							type,
							...(windows === "rolling"
								? { windows }
								: windows === "aggregate"
									? {
											aggregate: {
												math: "sum" as const,
												property: { type: "event" as const, key: "revenue" },
											},
										}
									: {}),
						},
						{ cohort: 0, interval: 1, matched: true },
						given,
					);
					// Read the aggregated matches without joining a profile table.
					return actorsPlan({ ...rows, by: "value" }, { limit: 10 }, given);
				};
				const duck = (await engine.run(plan("duckdb"))).rows;
				expect(duck[0]?.matched_events).toContain("s2");
				expect(comparable(datafusionWith(plan("r2sql").sql, tables))).toEqual(comparable(duck));
			});
		}
	}
});
