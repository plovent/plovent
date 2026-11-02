/**
 * Trends over a weighted project, held to its people copied
 * (`weights.fixture.ts`): every math, from events, the rollup and the count
 * table, by period and over the window, broken down, of groups, a session's
 * values, cumulative and each event once, must answer what the copies do.
 * And the questions beside them: stickiness, lifecycle, box plots, calendar
 * heatmaps, discovery's counts, and the queries that build and check the
 * rollup and the count table.
 */

import { describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { hasDuckDb } from "./engines.fixture.ts";
import { FIXTURE_FROM, FIXTURE_TO } from "./questions.fixture.ts";
import { countEvents } from "./counts.ts";
import {
	type BoxPlotQuery,
	type BoxPlotSeries,
	boxPlotQuery,
	type HeatmapQuery,
	heatmapQuery,
	readBoxPlot,
	readHeatmap,
} from "./displays.ts";
import {
	eventNames,
	eventProperties,
	eventPropertyValues,
	promotedProperties,
} from "./discovery.ts";
import { type LifecycleQuery, lifecycleQuery, readLifecycle } from "./lifecycle.ts";
import { aggregateSlice, eventCells, reconcileEvents } from "./rollup.ts";
import { readStickiness, type StickinessQuery, stickinessQuery } from "./stickiness.ts";
import {
	readTrend,
	type TrendAnswer,
	type TrendMath,
	type TrendQuery,
	type TrendSeriesSpec,
	trendPeriods,
	trendQuery,
} from "./trends.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import { weightedAndCloned } from "./weights.fixture.ts";
import { approx, weightedAndClonedSessions } from "./weighed.fixture.ts";

const WINDOW = { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_TO) };
const PRICE = { type: "event", key: "price" } as const;

/** Every math but `sql`, whose expression nothing can weigh, and the first-time ones, asked apart. */
const MATHS: TrendMath[] = [
	"total",
	"dau",
	"weekly_active",
	"monthly_active",
	"unique_session",
	"sum",
	"avg",
	"min",
	"max",
	"median",
	"p75",
	"p90",
	"p95",
	"p99",
	"avg_count_per_actor",
	"min_count_per_actor",
	"max_count_per_actor",
	"median_count_per_actor",
	"p75_count_per_actor",
	"p90_count_per_actor",
	"p95_count_per_actor",
	"p99_count_per_actor",
];

const options = (given: Partial<BuildOptions> = {}): BuildOptions => ({
	project: "test",
	catalog: LOCAL_CATALOG,
	dialect: "duckdb",
	source: "raw",
	...given,
});

const series = (math: TrendMath, extra: Partial<TrendSeriesSpec> = {}): TrendSeriesSpec => ({
	event: math === "total" || math === "dau" ? "$pageview" : null,
	math,
	...(["sum", "avg", "min", "max", "median", "p75", "p90", "p95", "p99"].includes(math)
		? { property: PRICE }
		: {}),
	...extra,
});

const query = (math: TrendMath, more: Partial<TrendQuery> = {}): TrendQuery => ({
	window: WINDOW,
	interval: "day",
	zone: "UTC",
	week_start: "sunday",
	series: [series(math)],
	...more,
});

const ROLLUP = { source: "rollup" } as const;

describe.skipIf(!hasDuckDb())("trends over a weighted project, and its people copied", () => {
	const engines = weightedAndCloned();
	const sessioned = weightedAndClonedSessions();

	/**
	 * The question's answer from both, required alike; and that it says
	 * something, but for a least price, which is 0.
	 */
	const alike = async (
		asked: TrendQuery,
		given: Partial<BuildOptions> = {},
		{ weighted, cloned }: Pick<typeof engines, "weighted" | "cloned"> = engines,
	) => {
		const plan = trendQuery(asked, options(given));
		const [w, c] = await Promise.all([weighted.run(plan), cloned.run(plan)]);
		const answer: TrendAnswer = readTrend(asked, w.rows);
		expect(answer).toEqual(approx(readTrend(asked, c.rows)));
		const numbers = answer.lines.flatMap((line) => [line.total, ...line.values]);
		expect(numbers.length).toBeGreaterThan(0);
		if (asked.series.some((one) => one.math !== "min")) {
			expect(numbers.some((n) => n !== 0)).toBe(true);
		}
		return plan;
	};

	it.each(MATHS)("answers `%s` alike, by the day", async (math) => {
		await alike(query(math));
	});

	it.each(MATHS)("answers `%s` alike, over the window", async (math) => {
		await alike(query(math, { interval: "total" }));
	});

	it.each(MATHS)("answers `%s` alike, broken down by a value with an other", async (math) => {
		await alike(
			query(math, {
				breakdown: {
					parts: [{ property: { type: "event", key: "$browser" } }],
					limit: 2,
					hide_other: false,
				},
			}),
		);
	});

	it.each(["total", "dau", "median", "avg_count_per_actor", "weekly_active"] as TrendMath[])(
		"answers `%s` alike, by the week in another zone, broken down in bins",
		async (math) => {
			await alike(
				query(math, {
					interval: "week",
					zone: "America/New_York",
					breakdown: {
						parts: [{ property: { type: "person", key: "seats" }, bins: 3 }],
						limit: 5,
						hide_other: false,
					},
					person_properties: "current",
				}),
			);
		},
	);

	it.each([
		"total",
		"dau",
		"weekly_active",
		"monthly_active",
		"avg_count_per_actor",
		"median_count_per_actor",
		"max_count_per_actor",
	] as TrendMath[])("answers `%s` alike from the rollup", async (math) => {
		const plan = await alike(query(math), ROLLUP);
		expect(plan.source).toBe("rollup");
		await alike(query(math, { interval: "total" }), ROLLUP);
	});

	it.each(["total", "dau", "max_count_per_actor"] as TrendMath[])(
		"answers `%s` alike from the rollup and the events since it was checked",
		async (math) => {
			const plan = await alike(query(math), {
				...ROLLUP,
				rollup_until: new Date(FIXTURE_TO - 3 * 86_400_000 + 5 * 3_600_000),
			});
			expect(plan.sql).toContain("UNION ALL");
		},
	);

	it.each(["dau", "weekly_active"] as TrendMath[])(
		"answers `%s` alike from the rollup in another zone",
		async (math) => {
			const plan = await alike(query(math, { zone: "Asia/Kolkata" }), ROLLUP);
			expect(plan.source).toBe("rollup");
		},
	);

	it("counts events alike from the count table", async () => {
		const plan = await alike(query("total", { interval: "hour" }), ROLLUP);
		expect(plan.derived?.map((read) => read.table)).toContain("counts");
	});

	it.each([
		"dau",
		"weekly_active",
		"total",
		"avg_count_per_actor",
		"p90_count_per_actor",
	] as TrendMath[])("counts each group of `%s` once, which copies share", async (math) => {
		await alike({ ...query(math), series: [series(math, { group: "company" })] });
	});

	it.each(["avg", "median", "sum", "max", "total"] as TrendMath[])(
		"takes `%s` of each session's value once, weighted as its person",
		async (math) => {
			const asked: TrendQuery = {
				...query(math),
				series: [{ event: null, math, property: { type: "session", key: "$session_duration" } }],
			};
			await alike(asked, {}, sessioned);
			await alike({ ...asked, interval: "total" }, {}, sessioned);
		},
	);

	it("counts each person once in the first period they are in, cumulative", async () => {
		await alike(query("dau", { cumulative: true }));
	});

	it.each(["total", "dau"] as TrendMath[])("answers `%s` alike, each event once", async (math) => {
		await alike(query(math, { dedupe: true }));
	});

	it.each(["first_time_for_user", "first_matching_event_for_user"] as TrendMath[])(
		"counts each person's `%s` alike, from every event and the first-seen table",
		async (math) => {
			const asked = {
				...query(math),
				series: [{ event: "$pageview", math }],
				breakdown: {
					parts: [{ property: { type: "event", key: "$browser" } }],
					limit: 2,
					hide_other: false,
				},
			} satisfies TrendQuery;
			await alike(asked);
			if (math === "first_time_for_user") {
				const plan = await alike({ ...asked, breakdown: undefined }, ROLLUP);
				expect(plan.derived?.map((read) => read.table)).toContain("firsts");
			}
		},
	);

	it("weighs every series of a question apart", async () => {
		await alike({
			...query("total"),
			series: [series("total"), series("dau"), series("median"), series("weekly_active")],
		});
	});
});

describe.skipIf(!hasDuckDb())("the trend group's other questions, weighted and copied", () => {
	const { weighted, cloned } = weightedAndCloned();
	const sessioned = weightedAndClonedSessions();
	type Engines = Pick<typeof sessioned, "weighted" | "cloned">;
	const both = async (plan: QueryPlan, engines: Engines = { weighted, cloned }) => {
		const [w, c] = await Promise.all([engines.weighted.run(plan), engines.cloned.run(plan)]);
		return [w.rows, c.rows] as const;
	};
	const numeric = (v: unknown) =>
		typeof v === "bigint" || (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)) ? Number(v) : v;
	/**
	 * Rows to compare whatever order they came in, but for a sample of a
	 * column's values: the greatest, which a copy's session id is not.
	 */
	const sorted = (rows: ReadonlyArray<Record<string, unknown>>) =>
		rows
			.map((row) =>
				Object.fromEntries(
					Object.entries(row).flatMap(([k, v]) => (k.endsWith("_sample") ? [] : [[k, numeric(v)]])),
				),
			)
			.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

	const stickiness = (more: Partial<StickinessQuery> = {}): StickinessQuery => ({
		window: WINDOW,
		interval: "day",
		zone: "UTC",
		week_start: "sunday",
		series: [{ event: "$pageview" }],
		...more,
	});
	const twice = { criteria: { operator: "gte", value: 2 } } as const;

	it.each([
		["people", stickiness(), {}],
		["people, from the rollup", stickiness(), ROLLUP],
		["people active at least twice a day", stickiness(twice), {}],
		["people active at least twice a day, from the rollup", stickiness(twice), ROLLUP],
		[
			"groups, at least three times a week",
			stickiness({
				interval: "week",
				series: [{ event: null, group: "company" }],
				criteria: { operator: "gte", value: 3 },
			}),
			{},
		],
		[
			"an expression's values",
			stickiness({
				series: [
					{
						event: null,
						sql: { sql: { duckdb: "browser", r2sql: "browser" }, columns: ["browser"] },
					},
				],
				criteria: { operator: "exact", value: 2 },
			}),
			{},
		],
	] as Array<[string, StickinessQuery, Partial<BuildOptions>]>)(
		"counts the stickiness of %s alike",
		async (_, asked, given) => {
			const plan = stickinessQuery(asked, options(given));
			const [w, c] = await both(plan);
			const answer = readStickiness(asked, w);
			expect(answer).toEqual(readStickiness(asked, c));
			expect(answer.lines[0]?.total).toBeGreaterThan(0);
			if (given.source === "rollup") expect(plan.source).toBe("rollup");
		},
	);

	it.each([
		["people", {}],
		["people, by the week in another zone", { interval: "week", zone: "Europe/Berlin" }],
		["groups", { aggregation: "company" }],
	] as Array<[string, Partial<LifecycleQuery>]>)(
		"counts the lifecycle of %s alike",
		async (_, more) => {
			const asked: LifecycleQuery = {
				window: WINDOW,
				interval: "day",
				zone: "UTC",
				week_start: "sunday",
				event: "$pageview",
				...more,
			};
			const [w, c] = await both(lifecycleQuery(asked, options()));
			const answer = readLifecycle(asked, w);
			expect(answer).toEqual(readLifecycle(asked, c));
			expect(answer.statuses.returning.some((n) => n > 0)).toBe(true);
		},
	);

	it.each([
		["an event's value", { event: null, property: PRICE }],
		["a session's value", { event: null, property: { type: "session", key: "$session_duration" } }],
	] as Array<[string, BoxPlotSeries]>)("spreads %s alike in a box plot", async (_, one) => {
		const asked: BoxPlotQuery = {
			window: WINDOW,
			interval: "day",
			zone: "UTC",
			week_start: "sunday",
			series: [one],
		};
		const periods = trendPeriods(asked);
		const [w, c] = await both(boxPlotQuery(asked, options()), sessioned);
		const boxes = readBoxPlot(asked, periods, w);
		expect(boxes).toEqual(approx(readBoxPlot(asked, periods, c)));
		expect(boxes[0]?.some((box) => box.count > 0 && box.median > 0)).toBe(true);
	});

	it.each([
		["events", { math: "total" }],
		["people", { math: "dau" }],
		["people at their sessions' starts", { math: "dau", by_session_start: true }],
	] as Array<[string, Partial<HeatmapQuery>]>)(
		"counts %s alike by day and hour",
		async (_, more) => {
			const asked: HeatmapQuery = {
				window: WINDOW,
				zone: "America/Los_Angeles",
				event: null,
				math: "total",
				...more,
			};
			const [w, c] = await both(heatmapQuery(asked, options()));
			const map = readHeatmap(w);
			expect(map).toEqual(readHeatmap(c));
			expect(map.total).toBeGreaterThan(0);
		},
	);

	it("counts each event name, key and value as many times as copies would, each listed once", async () => {
		const spec = { window: WINDOW };
		for (const plan of [
			eventNames(spec, options()),
			eventProperties(spec, options()),
			promotedProperties(spec, options()),
			eventPropertyValues({ ...spec, key: "$browser", limit: 100 }, options()),
			eventPropertyValues({ ...spec, key: "price", limit: 100 }, options()),
		]) {
			const [w, c] = await both(plan);
			expect(sorted(w)).toEqual(sorted(c));
			expect(w.length).toBeGreaterThan(0);
		}
	});

	it("builds and checks the rollup and the count table with each event as many as it stands for", async () => {
		const everything = {
			from: new Date(FIXTURE_FROM - 5 * 86_400_000),
			to: new Date(FIXTURE_TO + 30 * 86_400_000),
		};
		const local = { catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		// What copies add up to, by the project's day or quarter and name: events, and people weighted.
		const byCell = (rows: ReadonlyArray<Record<string, unknown>>, at: string) => {
			const cells = new Map<string, { events: number; people: number }>();
			for (const row of rows) {
				if (row.project_id !== undefined && row.project_id !== "test") continue;
				const key = `${String(row[at])}/${String(row.event ?? "")}`;
				const cell = cells.get(key) ?? { events: 0, people: 0 };
				cell.events += Number(row.events);
				if ("sample_interval" in row) cell.people += Number(row.sample_interval ?? 1);
				cells.set(key, cell);
			}
			return Object.fromEntries([...cells].sort(([a], [b]) => a.localeCompare(b)));
		};
		for (const [plan, at] of [
			[aggregateSlice(everything, local), "day"],
			[eventCells(everything, local), "day"],
			[reconcileEvents(everything, local), "day"],
			[countEvents(everything, local), "bucket"],
		] as Array<[QueryPlan, string]>) {
			const [w, c] = await both(plan);
			expect(byCell(w, at)).toEqual(byCell(c, at));
			expect(Object.keys(byCell(w, at)).length).toBeGreaterThan(0);
		}
		// And the job's rows hold what ingest's do, weighted alike.
		const table = await weighted.run({
			sql: "SELECT project_id, day, event, events, sample_interval FROM person_event_daily",
			reads: [],
			tables: [],
			source: "rollup",
		});
		const job = await weighted.run(aggregateSlice(everything, local));
		expect(byCell(job.rows, "day")).toEqual(byCell(table.rows, "day"));
	});
});
