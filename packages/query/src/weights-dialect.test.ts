/**
 * The trend group's weighted SQL as Basin SQL takes it: each new shape —
 * a weighted percentile's running sums, units of people, sessions and event
 * ids a period and the window at once, a calendar heatmap's people by its
 * grouping sets, weighted counts of keys — checked against the dialect, and
 * run in DataFusion, Basin SQL's engine, over the rows DuckDB answers from,
 * weighted alike, with the same answers.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { boxPlotQuery, heatmapQuery } from "./displays.ts";
import {
	eventNames,
	eventProperties,
	eventPropertyValues,
	promotedProperties,
} from "./discovery.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import {
	type Made,
	type MadeGroup,
	madeFixture,
	madeFusionTables,
	sessionId,
} from "./made.fixture.ts";
import { writeFixture } from "./questions.fixture.ts";
import { stickinessQuery } from "./stickiness.ts";
import { type TrendMath, type TrendQuery, trendQuery, weightedPercentileSql } from "./trends.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import { withWeights } from "./weighed.fixture.ts";

/** Each person's weight: one kept whole, the rest sampled one in two and one in three. */
const WEIGHT: Record<string, number | null> = { p1: null, p2: 2, p3: 3 };

const at = (person: string, day: number, hour: number, more: Partial<Made> = {}): Made => ({
	person,
	event: "$pageview",
	at: `2026-06-0${day} ${String(hour).padStart(2, "0")}:00:00`,
	session: sessionId(Number(person.slice(1)) * 10 + day, "2026-06-01"),
	properties: { price: hour * 1.5, $browser: hour % 2 ? "Chrome" : "Safari" },
	groups: { company: person === "p3" ? "c2" : "c1" },
	...more,
});

const EVENTS: Made[] = [
	at("p1", 1, 9),
	at("p1", 1, 10),
	at("p1", 2, 11),
	at("p2", 1, 12),
	at("p2", 2, 13),
	at("p2", 2, 14, { id: "twice" }),
	at("p2", 2, 14, { id: "twice" }),
	at("p2", 3, 15),
	at("p3", 2, 16),
	at("p3", 3, 17, { session: null }),
	at("p3", 3, 18, { event: "signup" }),
];
const GROUPS: MadeGroup[] = [
	{ type: "company", key: "c1", at: "2026-05-01" },
	{ type: "company", key: "c2", at: "2026-05-01" },
];

const WINDOW = { from: new Date("2026-06-01T00:00:00Z"), to: new Date("2026-06-04T00:00:00Z") };

const options = (dialect: "duckdb" | "r2sql"): BuildOptions => ({
	project: "test",
	catalog: LOCAL_CATALOG,
	dialect,
	source: "raw",
});

const trend = (math: TrendMath, more: Partial<TrendQuery> = {}): TrendQuery => ({
	window: WINDOW,
	interval: "day",
	zone: "UTC",
	week_start: "sunday",
	series: [
		{
			event: null,
			math,
			...(["sum", "avg", "median", "p90"].includes(math)
				? { property: { type: "event" as const, key: "price" } }
				: {}),
		},
	],
	...more,
});

const SHAPES: Array<[string, (dialect: "duckdb" | "r2sql") => QueryPlan]> = [
	...(
		[
			"total",
			"dau",
			"unique_session",
			"sum",
			"avg",
			"median",
			"p90",
			"avg_count_per_actor",
			"median_count_per_actor",
			"weekly_active",
		] as TrendMath[]
	).flatMap((math): Array<[string, (dialect: "duckdb" | "r2sql") => QueryPlan]> => [
		[`a trend's ${math}`, (dialect) => trendQuery(trend(math), options(dialect))],
		[
			`a trend's ${math}, over the window, broken down`,
			(dialect) =>
				trendQuery(
					trend(math, {
						interval: "total",
						breakdown: {
							parts: [{ property: { type: "event", key: "$browser" } }],
							limit: 1,
							hide_other: false,
						},
					}),
					options(dialect),
				),
		],
	]),
	[
		"a trend's total, each event once",
		(d) => trendQuery(trend("total", { dedupe: true }), options(d)),
	],
	["a trend's dau, cumulative", (d) => trendQuery(trend("dau", { cumulative: true }), options(d))],
	[
		"a trend's groups per actor",
		(d) =>
			trendQuery(
				{
					...trend("total"),
					series: [{ event: null, math: "p90_count_per_actor", group: "company" }],
				},
				options(d),
			),
	],
	[
		"a trend's median session",
		(d) =>
			trendQuery(
				{
					...trend("median"),
					series: [
						{
							event: null,
							math: "median",
							property: { type: "session", key: "$session_duration" },
						},
					],
				},
				options(d),
			),
	],
	[
		"stickiness of people and of groups",
		(d) =>
			stickinessQuery(
				{
					window: WINDOW,
					interval: "day",
					zone: "UTC",
					week_start: "sunday",
					series: [{ event: null }, { event: null, group: "company" }],
					criteria: { operator: "gte", value: 2 },
				},
				options(d),
			),
	],
	[
		"a box plot",
		(d) =>
			boxPlotQuery(
				{
					window: WINDOW,
					interval: "day",
					zone: "UTC",
					week_start: "sunday",
					series: [
						{ event: null, property: { type: "event", key: "price" } },
						{ event: null, property: { type: "session", key: "$session_duration" } },
					],
				},
				options(d),
			),
	],
	...(["total", "dau"] as const).map((math): [string, (d: "duckdb" | "r2sql") => QueryPlan] => [
		`a calendar heatmap's ${math}`,
		(d) => heatmapQuery({ window: WINDOW, zone: "UTC", event: null, math }, options(d)),
	]),
	["event names", (d) => eventNames({ window: WINDOW }, options(d))],
	["event property keys", (d) => eventProperties({ window: WINDOW }, options(d))],
	["promoted property keys", (d) => promotedProperties({ window: WINDOW }, options(d))],
	[
		"an event property's values",
		(d) => eventPropertyValues({ window: WINDOW, key: "price", limit: 10 }, options(d)),
	],
];

describe("the trend group's weighted SQL, as Basin SQL takes it", () => {
	it.each(SHAPES)("%s is all R2 SQL allows", (_, build) => {
		expect(checkDialect(build("r2sql").sql)).toEqual([]);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("the trend group's weighted SQL, in both engines", () => {
	const dir = mkdtempSync(join(tmpdir(), "weights-dialect-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const fixture = madeFixture(EVENTS, GROUPS);
	const engine = new DuckDbEngine({
		tables: writeFixture(
			{
				...fixture,
				events: fixture.events.map((event) => {
					const weight = WEIGHT[event.person_key] ?? null;
					return weight === null ? event : { ...event, sample_interval: weight };
				}),
			},
			dir,
		),
	});
	const tables = withWeights(
		madeFusionTables(EVENTS, GROUPS),
		(row) => WEIGHT[String(row.person_key)] ?? null,
	);

	it.each(SHAPES)("%s answers the same in DataFusion as in DuckDB", async (_, build) => {
		const duck = comparable((await engine.run(build("duckdb"))).rows);
		const fusion = comparable(datafusionWith(build("r2sql").sql, tables));
		expect(fusion).toEqual(duck);
		expect(duck.length).toBeGreaterThan(0);
	});

	it("takes a weighted percentile as `quantile_cont` takes the values repeated", () => {
		// 1 once, 4 twice, 10 three times: the values 1, 4, 4, 10, 10, 10.
		const rows = `(SELECT * FROM (VALUES (1.0, 1), (4.0, 2), (10.0, 3), (NULL, 5)) v (x, w))`;
		const sql = weightedPercentileSql(
			rows,
			[],
			[
				["p0", 0],
				["p30", 0.3],
				["p50", 0.5],
				["p90", 0.9],
				["p100", 1],
			],
		);
		const repeated = [1, 4, 4, 10, 10, 10];
		const quantile = (f: number) => {
			const place = f * (repeated.length - 1);
			const low = repeated[Math.floor(place)] as number;
			return low + ((repeated[Math.ceil(place)] as number) - low) * (place - Math.floor(place));
		};
		const want = [
			{
				p0: quantile(0),
				p30: quantile(0.3),
				p50: quantile(0.5),
				p90: quantile(0.9),
				p100: quantile(1),
			},
		];
		expect(comparable(datafusionWith(sql, {}))).toEqual(comparable(want));
	});
});
