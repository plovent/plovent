/**
 * Every question, run.
 *
 * DuckDB over a generated dataset — 1M events in the Parquet layout
 * Pipelines writes, with anonymous visitors who later identify, their
 * overrides, the persons table and the rollup — so these check what the
 * questions *answer* at scale, not only what they say. The definitions are
 * checked exactly, over made-up events chosen to be awkward, in
 * `trends.test.ts`, `funnels.test.ts` and `retention.test.ts`; R2 SQL's own
 * grammar in `sql.test.ts`.
 *
 * Skipped where the dataset or DuckDB is absent: the first is read from
 * `query-lab/data`, a local directory the repository does not hold, and the
 * second is a `brew install duckdb` away.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { type FunnelQuery, funnelQuery, readFunnel } from "./funnels.ts";
import { type RetentionQuery, readRetention, retentionQuery } from "./retention.ts";
import { readTrend, type TrendQuery, trendQuery } from "./trends.ts";
import type { BuildOptions, QueryEngine, QueryPlan } from "./types.ts";

const LAB = join(import.meta.dirname, "../../../query-lab");
const EVENTS = join(LAB, "data/events/*/*.parquet");

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ready = existsSync(join(LAB, "data/persons.parquet")) && hasDuckDb();

const engine = new DuckDbEngine({
	tables: {
		events: EVENTS,
		person_overrides: join(LAB, "data/person_overrides.parquet"),
		persons: join(LAB, "data/persons.parquet"),
		person_event_daily: join(LAB, "data/rollup/*/*.parquet"),
	},
	// The dataset was made before events and rollup rows had a weight.
	predates: {
		events: { sample_interval: "INTEGER" },
		person_event_daily: { sample_interval: "INTEGER" },
	},
});

/** Monday 1 June to Monday 31 August 2026: whole days, and whole weeks from Monday. */
const WINDOW = { from: new Date("2026-06-01T00:00:00Z"), to: new Date("2026-08-31T00:00:00Z") };

/**
 * Raw, because these check what a question *answers* and the raw table is the
 * definition of the right answer. `the rollup agrees with the raw table` then
 * checks the other source against it, which is the whole case for
 * pre-aggregating.
 */
/** The dataset is one project's: the self-deployed default. */
const local: BuildOptions = {
	project: "default",
	catalog: LOCAL_CATALOG,
	dialect: "duckdb",
	source: "raw",
};
// The rollup, not the count table, which would answer the counts of events.
const rolled: BuildOptions = { ...local, source: "rollup", derived: { counts: false } };
const auto: BuildOptions = { project: "default", catalog: LOCAL_CATALOG, dialect: "duckdb" };
const autoRollup: BuildOptions = { ...auto, derived: { counts: false } };

const trendOf = (overrides: Partial<TrendQuery> = {}): TrendQuery => ({
	window: WINDOW,
	interval: "day",
	zone: "UTC",
	week_start: "monday",
	series: [{ event: null, math: "total" }],
	...overrides,
});

const funnelOf = (overrides: Partial<FunnelQuery> = {}): FunnelQuery => ({
	window: WINDOW,
	steps: [{ event: "$pageview" }, { event: "signup_started" }, { event: "signup_completed" }],
	conversion_window_s: 14 * 86_400,
	...overrides,
});

const retentionOf = (overrides: Partial<RetentionQuery> = {}): RetentionQuery => ({
	window: WINDOW,
	interval: "week",
	zone: "UTC",
	week_start: "monday",
	total_intervals: 8,
	target: { event: "signup_completed" },
	returning: { event: null },
	...overrides,
});

const rowsOf = async (plan: QueryPlan, on: QueryEngine = engine) => (await on.run(plan)).rows;
const trend = async (query: TrendQuery, given = local, on: QueryEngine = engine) =>
	readTrend(query, await rowsOf(trendQuery(query, given), on));
const funnel = async (query: FunnelQuery, given = local) =>
	readFunnel(query, await rowsOf(funnelQuery(query, given)));
const retention = async (query: RetentionQuery, given = local) =>
	readRetention(query, await rowsOf(retentionQuery(query, given)));

describe.skipIf(!ready)("against the local dataset", () => {
	it("counts a funnel that narrows at every step", async () => {
		const [line] = await funnel(funnelOf());
		const [pageview, started, completed] = line?.persons ?? [];
		expect(pageview).toBeGreaterThan(0);
		expect(completed).toBeGreaterThan(0);
		expect(started).toBeLessThanOrEqual(pageview as number);
		expect(completed).toBeLessThanOrEqual(started as number);
	}, 120_000);

	it("resolves a visitor's anonymous events to the person they became", async () => {
		// Without overrides, a visitor who started signing up anonymously and
		// finished once identified is two people, neither of whom finished: the
		// funnel breaks at the step it exists to measure. Measured 2026-09-25:
		// 124,633 keys are 84,000 people, and 6,797 finishing are 8,107.
		const query = funnelOf();
		const plan = funnelQuery(query, local);
		const [resolved] = readFunnel(query, await rowsOf(plan));
		const [naive] = readFunnel(
			query,
			await rowsOf({
				...plan,
				sql: plan.sql.replace("coalesce(ov.person_key, e.person_key)", "e.person_key"),
			}),
		);
		expect(resolved?.persons[0]).toBeLessThan(naive?.persons[0] as number);
		expect(resolved?.persons[2]).toBeGreaterThan(naive?.persons[2] as number);
	}, 120_000);

	it("counts retention's cohorts, none of whose later intervals is larger than itself", async () => {
		const cohorts = await retention(retentionOf());
		expect(cohorts).toHaveLength(13);
		for (const cohort of cohorts) {
			const [itself, ...later] = cohort.retained;
			expect(itself).toBeGreaterThan(0);
			for (const persons of later) expect(persons).toBeLessThanOrEqual(itself as number);
		}
	}, 120_000);

	it("counts people with a property as their events saw them, or as they are now", async () => {
		const plan = (person_properties: "at_event" | "current") =>
			trendOf({
				interval: "total",
				series: [{ event: null, math: "dau" }],
				filters: { type: "person", key: "plan", operator: "exact", value: ["enterprise"] },
				person_properties,
			});
		const asEvents = await trend(plan("at_event"));
		const asNow = await trend(plan("current"));
		expect(asEvents.lines[0]?.total).toBeGreaterThan(0);
		// The persons table sees a person whose every event was personless; an
		// event's own snapshot of its person cannot.
		expect(asNow.lines[0]?.total).toBeGreaterThanOrEqual(asEvents.lines[0]?.total as number);
	}, 120_000);

	it("counts a trend that adds up to the events in the window", async () => {
		const answer = await trend(trendOf());
		expect(answer.periods).toHaveLength(91);
		const [line] = answer.lines;
		const sum = (line?.values ?? []).reduce((a, b) => a + b, 0);
		const direct = await rowsOf({
			sql: `SELECT count(*) AS events FROM events
				WHERE timestamp >= TIMESTAMP '2026-06-01 00:00:00'
				  AND timestamp < TIMESTAMP '2026-08-31 00:00:00'`,
			reads: [],
			source: "raw",
			tables: [],
		});
		expect(sum).toBe(Number(direct[0]?.events));
		expect(line?.total).toBe(sum);
	}, 120_000);

	it("counts only the events it was asked for", async () => {
		const query = trendOf({
			interval: "week",
			series: [{ event: "signup_completed", math: "total" }],
		});
		const [line] = (await trend(query)).lines;
		const direct = await rowsOf({
			sql: `SELECT count(*) AS n FROM events WHERE event = 'signup_completed'
				AND timestamp >= TIMESTAMP '2026-06-01 00:00:00' AND timestamp < TIMESTAMP '2026-08-31 00:00:00'`,
			reads: [],
			source: "raw",
			tables: [],
		});
		expect(line?.total).toBe(Number(direct[0]?.n));
		expect(line?.total).toBeLessThan(40_000);
	}, 120_000);
});

describe.skipIf(!hasDuckDb())("a late batch, and a person merged away", () => {
	const directory = mkdtempSync(join(tmpdir(), "plovent-query-late-"));
	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	const events = join(directory, "events.parquet");
	const persons = join(directory, "persons.parquet");
	const overrides = join(directory, "overrides.parquet");
	execFileSync("duckdb", [
		"-c",
		// One event happened just before midnight and arrived the next morning;
		// one person on the plan was merged into another, and is deleted.
		`COPY (SELECT 'default' AS project_id, *, CAST(NULL AS INTEGER) AS sample_interval FROM (VALUES
			('e1', 'clicked', 'k1', '{"plan":"enterprise"}', TIMESTAMP '2026-06-01 23:59:00', TIMESTAMP '2026-06-02 00:20:00'),
			('e2', 'clicked', 'k2', '{"plan":"enterprise"}', TIMESTAMP '2026-06-02 10:00:00', TIMESTAMP '2026-06-02 10:00:00')
		) AS t(event_id, event, person_key, person_properties, "timestamp", __ingest_ts)) TO '${events}' (FORMAT PARQUET);
		COPY (SELECT 'default' AS project_id, * FROM (VALUES
			('p1', 'k1', '{"plan":"enterprise"}', false, 2),
			('p2', 'k2', '{"plan":"enterprise"}', true, 3)
		) AS t(id, key, properties, is_deleted, version)) TO '${persons}' (FORMAT PARQUET);
		COPY (SELECT 'default' AS project_id, * FROM (VALUES ('nobody', 'nobody', 1, TIMESTAMP '2026-06-01 00:00:00'))
			AS t(from_person_key, person_key, version, __ingest_ts)) TO '${overrides}' (FORMAT PARQUET);`,
	]);
	const small = new DuckDbEngine({ tables: { events, persons, person_overrides: overrides } });
	const window = { from: new Date("2026-06-01T00:00:00Z"), to: new Date("2026-06-03T00:00:00Z") };

	it("reports an event on the day it happened, not the day it arrived", async () => {
		const answer = await trend(trendOf({ window }), local, small);
		expect(answer.lines[0]?.values).toEqual([1, 1]);
	}, 60_000);

	it("leaves a merged-away person out of a count of who people are now", async () => {
		const people = (person_properties: "at_event" | "current") =>
			trendOf({
				window,
				interval: "total",
				series: [{ event: null, math: "dau" }],
				filters: { type: "person", key: "plan", operator: "exact", value: ["enterprise"] },
				person_properties,
			});
		expect((await trend(people("current"), local, small)).lines[0]?.total).toBe(1);
		// Their events still count for the person they were then.
		expect((await trend(people("at_event"), local, small)).lines[0]?.total).toBe(2);
	}, 60_000);
});

describe.skipIf(!hasDuckDb())("overrides from before a window's arrivals", () => {
	const directory = mkdtempSync(join(tmpdir(), "plovent-query-overrides-"));
	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	const events = join(directory, "events.parquet");
	const overrides = join(directory, "overrides.parquet");
	execFileSync("duckdb", [
		"-c",
		// Three people's events, two of them on keys merged into the third: one
		// merge a day before the window's arrivals begin, one nine days before.
		`COPY (SELECT 'default' AS project_id, *, CAST(NULL AS INTEGER) AS sample_interval FROM (VALUES
			('e1', 'clicked', 'ka', '{}', TIMESTAMP '2026-06-10 10:00:00', TIMESTAMP '2026-06-10 10:00:00'),
			('e2', 'clicked', 'kb', '{}', TIMESTAMP '2026-06-10 10:00:00', TIMESTAMP '2026-06-10 10:00:00'),
			('e3', 'clicked', 'kp', '{}', TIMESTAMP '2026-06-10 10:00:00', TIMESTAMP '2026-06-10 10:00:00')
		) AS t(event_id, event, person_key, person_properties, "timestamp", __ingest_ts)) TO '${events}' (FORMAT PARQUET);
		COPY (SELECT 'default' AS project_id, * FROM (VALUES
			('ka', 'kp', 1, TIMESTAMP '2026-06-01 00:00:00'),
			('kb', 'kp', 1, TIMESTAMP '2026-06-08 12:00:00')
		) AS t(from_person_key, person_key, version, __ingest_ts)) TO '${overrides}' (FORMAT PARQUET);`,
	]);
	const small = new DuckDbEngine({ tables: { events, person_overrides: overrides } });
	const window = { from: new Date("2026-06-10T00:00:00Z"), to: new Date("2026-06-11T00:00:00Z") };

	it("moves no row by one older than the day before they begin", async () => {
		const people = trendOf({ window, interval: "total", series: [{ event: null, math: "dau" }] });
		// The window's arrivals begin on 2026-06-09, so the overrides read begin the
		// day before: `kb` is one person with `kp`, and `ka` its own. Ingest would
		// have stamped any `ka` event arriving after its merge with `kp` — but one
		// from a distinct id v1 forces personless, which is never looked up.
		expect((await trend(people, local, small)).lines[0]?.total).toBe(2);
	}, 60_000);
});

/**
 * The case for pre-aggregating, checked rather than argued.
 *
 * A rollup is only worth having if it answers the same question. These ask
 * each question twice over the same million events — once of the events
 * table, once of `person_event_daily` — and require the answers to be
 * identical, not close. If one of these ever fails, the rollup is lying about
 * something and no saving makes that worth it.
 */
describe.skipIf(!ready)("the rollup agrees with the raw table", () => {
	const same = async (query: TrendQuery) => {
		const plan = trendQuery(query, rolled);
		expect(plan.source).toBe("rollup");
		const agg = readTrend(query, await rowsOf(plan));
		const raw = await trend(query);
		expect(agg).toEqual(raw);
		return raw;
	};

	it("on a trend's events, period by period", async () => {
		const raw = await same(trendOf());
		// And not trivially, by both being empty.
		expect(raw.lines[0]?.total).toBeGreaterThan(1_000_000 - 10_000);
	}, 120_000);

	it("on a trend filtered to one event", async () => {
		await same(
			trendOf({ interval: "week", series: [{ event: "signup_completed", math: "total" }] }),
		);
	}, 120_000);

	it("on unique persons, weekly active persons, and events per person", async () => {
		await same(
			trendOf({
				interval: "week",
				series: [
					{ event: "$pageview", math: "dau" },
					{ event: null, math: "avg_count_per_actor" },
				],
			}),
		);
		await same(trendOf({ series: [{ event: null, math: "weekly_active" }] }));
		await same(
			trendOf({ interval: "total", series: [{ event: "signup_started", math: "monthly_active" }] }),
		);
	}, 120_000);

	it("on a retention grid, cohort by cohort", async () => {
		const query = retentionOf();
		const plan = retentionQuery(query, rolled);
		expect(plan.source).toBe("rollup");
		const agg = readRetention(query, await rowsOf(plan));
		expect(agg).toEqual(await retention(query));
		expect(agg.some((cohort) => (cohort.retained[1] ?? 0) > 0)).toBe(true);
	}, 120_000);

	it("on a daily retention grid too, where a day is the rollup's own grain", async () => {
		const query = retentionOf({
			interval: "day",
			total_intervals: 5,
			target: { event: null },
			window: { from: WINDOW.from, to: new Date("2026-07-01T00:00:00Z") },
		});
		expect(await retention(query, rolled)).toEqual(await retention(query));
	}, 120_000);

	it("on a retention grid counting only one event as a return", async () => {
		const query = retentionOf({ target: { event: null }, returning: { event: "$pageview" } });
		expect(await retention(query, rolled)).toEqual(await retention(query));
	}, 120_000);
});

/**
 * The rollup up to an hour, raw events after it, in one query — how a window
 * running to the present is answered from the rollup at all. The same bar as
 * above: identical to the raw table, not close. Split in the middle of the
 * window, so both halves carry real weight.
 */
describe.skipIf(!ready)("the rollup and the raw tail together agree with the raw table", () => {
	const split: BuildOptions = { ...rolled, rollup_until: new Date("2026-07-15T13:00:00Z") };

	it("on a trend, filtered and not", async () => {
		for (const query of [
			trendOf(),
			trendOf({ interval: "week", series: [{ event: "signup_completed", math: "total" }] }),
			trendOf({ interval: "week", series: [{ event: "$pageview", math: "dau" }] }),
		]) {
			const plan = trendQuery(query, split);
			expect(plan.sql).toContain("UNION ALL");
			expect(readTrend(query, await rowsOf(plan))).toEqual(await trend(query));
		}
	}, 120_000);

	it("on a retention grid", async () => {
		const query = retentionOf();
		const plan = retentionQuery(query, split);
		expect(plan.sql).toContain("UNION ALL");
		expect(readRetention(query, await rowsOf(plan))).toEqual(await retention(query));
	}, 120_000);

	it("on a retention grid counting only one event as a return", async () => {
		const query = retentionOf({ target: { event: null }, returning: { event: "$pageview" } });
		expect(await retention(query, split)).toEqual(await retention(query));
	}, 120_000);

	it("with events on both sides of the split", async () => {
		// Were either side empty, the tests above would prove nothing about the
		// other.
		const count = async (side: string) =>
			Number(
				(
					await rowsOf({
						sql: `SELECT count(*) AS n FROM events WHERE ingested_at ${side} TIMESTAMP '2026-07-15 13:00:00' AND timestamp >= TIMESTAMP '2026-06-01 00:00:00' AND timestamp < TIMESTAMP '2026-08-31 00:00:00'`,
						reads: [],
						tables: [],
						source: "raw",
					})
				)[0]?.n,
			);
		expect(await count("<")).toBeGreaterThan(100_000);
		expect(await count(">=")).toBeGreaterThan(100_000);
	}, 120_000);
});

/**
 * The count table, built here from the dataset's events as reconciliation
 * builds it — each hour of arrivals counted per quarter hour and name — and
 * asked what the raw table is asked. Identical, not close: in UTC and in
 * half-hour zones, by the hour, and with raw events after a split.
 */
describe.skipIf(!ready)("the count table agrees with the raw table", () => {
	let dir = "";
	let counted: DuckDbEngine;
	const counts: BuildOptions = { ...local, source: "rollup", derived: { rollup: false } };

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "counts-"));
		const file = join(dir, "counts.parquet");
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT project_id, time_bucket(INTERVAL '15 minutes', timestamp) AS bucket, event,
			              count(*) AS events, date_trunc('hour', ingested_at) AS slice
			       FROM read_parquet('${EVENTS}', hive_partitioning=true) GROUP BY ALL)
			 TO '${file}' (FORMAT PARQUET);`,
		]);
		counted = new DuckDbEngine({
			tables: { events: EVENTS, event_counts_15m: file },
			predates: { events: { sample_interval: "INTEGER" } },
		});
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it("on totals, by the day, the hour and the month, in UTC and in Kolkata", async () => {
		for (const query of [
			trendOf(),
			trendOf({
				series: [
					{ event: "$pageview", math: "total" },
					{ event: null, math: "total" },
				],
			}),
			trendOf({
				interval: "hour",
				window: { from: new Date("2026-07-01T00:00:00Z"), to: new Date("2026-07-04T00:00:00Z") },
			}),
			trendOf({
				zone: "Asia/Kolkata",
				window: { from: new Date("2026-06-01T18:30:00Z"), to: new Date("2026-08-30T18:30:00Z") },
			}),
			trendOf({ interval: "month", zone: "America/New_York" }),
			trendOf({ interval: "total" }),
		]) {
			const plan = trendQuery(query, counts);
			expect(plan.derived?.map((read) => read.table)).toEqual(["counts"]);
			expect(readTrend(query, await rowsOf(plan, counted))).toEqual(await trend(query));
		}
	}, 120_000);

	it("with raw events after a split, and for a window ending inside a quarter hour", async () => {
		const split = { ...counts, rollup_until: new Date("2026-07-15T13:00:00Z") };
		const midQuarter = trendOf({
			window: { from: WINDOW.from, to: new Date("2026-08-30T09:40:00Z") },
		});
		for (const [query, given] of [
			[trendOf(), split],
			[midQuarter, counts],
			[midQuarter, split],
		] as const) {
			const plan = trendQuery(query, given);
			expect(plan.sql).toContain("UNION ALL");
			expect(readTrend(query, await rowsOf(plan, counted))).toEqual(await trend(query));
		}
	}, 120_000);
});

describe("choosing between the two", () => {
	const MIDDAY = {
		from: new Date("2026-06-01T09:30:00Z"),
		to: new Date("2026-08-30T09:30:00Z"),
	};

	const tables = (query: TrendQuery, given: BuildOptions) =>
		trendQuery(query, given).derived?.map((read) => read.table) ?? [];

	it("takes the rollup for a day-aligned window in UTC, and raw for one that is not", () => {
		expect(trendQuery(trendOf(), autoRollup).source).toBe("rollup");
		expect(trendQuery(trendOf({ window: MIDDAY }), autoRollup).source).toBe("raw");
		expect(trendQuery(trendOf({ zone: "Europe/Berlin" }), autoRollup).source).toBe("raw");
		expect(retentionQuery(retentionOf(), auto).source).toBe("rollup");
	});

	it("counts events from the count table first, from any quarter hour, in any zone, by the hour", () => {
		expect(tables(trendOf(), auto)).toEqual(["counts"]);
		expect(tables(trendOf({ window: MIDDAY }), auto)).toEqual(["counts"]);
		expect(tables(trendOf({ zone: "Europe/Berlin" }), auto)).toEqual(["counts"]);
		expect(tables(trendOf({ interval: "hour" }), auto)).toEqual(["counts"]);
		// Unique persons are the rollup's.
		expect(tables(trendOf({ series: [{ event: null, math: "dau" }] }), auto)).toEqual(["rollup"]);
		const offQuarter = { from: new Date("2026-06-01T09:05:00Z"), to: MIDDAY.to };
		expect(trendQuery(trendOf({ window: offQuarter }), auto).source).toBe("raw");
	});

	it("keeps a deduplicated trend on raw, which is the only table with event_id", () => {
		expect(trendQuery(trendOf({ dedupe: true }), auto).source).toBe("raw");
	});

	it("keeps what reads a property, an hour, or a session on raw, which alone has them", () => {
		for (const query of [
			trendOf({ filters: { type: "event", key: "$browser", operator: "is_set" } }),
			trendOf({
				breakdown: {
					parts: [{ property: { type: "event", key: "$browser" } }],
					limit: 5,
					hide_other: false,
				},
			}),
			trendOf({
				series: [{ event: null, math: "sum", property: { type: "event", key: "price" } }],
			}),
			trendOf({ series: [{ event: null, math: "unique_session" }] }),
			trendOf({ interval: "hour", series: [{ event: null, math: "dau" }] }),
		]) {
			expect(trendQuery(query, auto).source).toBe("raw");
		}
		expect(
			retentionQuery(
				retentionOf({
					filters: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
				}),
				auto,
			).source,
		).toBe("raw");
	});

	it("answers every funnel from raw events, since a day's row keeps only its first and last", () => {
		expect(funnelQuery(funnelOf(), auto).source).toBe("raw");
	});
});

describe.skipIf(!hasDuckDb())("an event stored twice", () => {
	const directory = mkdtempSync(join(tmpdir(), "plovent-query-"));
	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	const duplicated = join(directory, "events.parquet");
	execFileSync("duckdb", [
		"-c",
		`COPY (
			SELECT 'default' AS project_id, *, CAST(NULL AS INTEGER) AS sample_interval FROM (VALUES
				('e1', 'a', TIMESTAMP '2026-06-01 01:00:00', TIMESTAMP '2026-06-01 01:00:00'),
				('e1', 'a', TIMESTAMP '2026-06-01 01:00:00', TIMESTAMP '2026-06-01 01:00:05'),
				('e2', 'a', TIMESTAMP '2026-06-01 02:00:00', TIMESTAMP '2026-06-01 02:00:00')
			) AS t(event_id, event, "timestamp", __ingest_ts)
		) TO '${duplicated}' (FORMAT PARQUET);`,
	]);
	const only = new DuckDbEngine({ tables: { events: duplicated } });
	const window = { from: new Date("2026-06-01T00:00:00Z"), to: new Date("2026-06-02T00:00:00Z") };

	it("is counted twice, or once when asked to deduplicate", async () => {
		expect((await trend(trendOf({ window }), local, only)).lines[0]?.total).toBe(3);
		expect((await trend(trendOf({ window, dedupe: true }), local, only)).lines[0]?.total).toBe(2);
	}, 60_000);
});
