/**
 * Stickiness, through DuckDB: PostHog's own cases, ported from
 * `products/product_analytics/backend/hogql_queries/stickiness/test/test_stickiness_query_runner.py`
 * (MIT, (c) PostHog Inc.) at 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2, and
 * the definition worked directly from the made-up events
 * (`questions.fixture.ts`), in several zones and intervals, and from the
 * rollup where it can answer.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { actorsPlan } from "./actors.ts";
import { allOf } from "./filters.ts";
import {
	type Fixture,
	type FixtureEvent,
	makeFixture,
	matches,
	groupKeyOf,
	personOf,
	personsNow,
	type Reading,
	writeFixture,
} from "./questions.fixture.ts";
import {
	readStickiness,
	type StickinessQuery,
	stickinessPeriods,
	stickinessQuery,
	stickinessWindow,
	stickinessActorRows,
} from "./stickiness.ts";
import { Zone } from "./zone.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function engineFor(fixture: Fixture): DuckDbEngine {
	const dir = mkdtempSync(join(tmpdir(), "stickiness-"));
	dirs.push(dir);
	return new DuckDbEngine({ tables: writeFixture(fixture, dir) });
}

async function ask(engine: DuckDbEngine, query: StickinessQuery, cumulative = false, given = {}) {
	expect(checkDialect(stickinessQuery(query, { project: "test", ...given }).sql)).toEqual([]);
	const plan = stickinessQuery(query, {
		project: "test",
		catalog: LOCAL_CATALOG,
		dialect: "duckdb",
		...given,
	});
	return { ...readStickiness(query, (await engine.run(plan)).rows, cumulative), plan };
}

// ---------------------------------------------------------------------------
// PostHog's cases.

/** PostHog's fixture: a person a distinct id, each event `[person, name, ISO time, properties]`. */
function posthogFixture(
	events: Array<[string, string, string, Record<string, unknown>?]>,
): Fixture {
	const people = [...new Set(events.map(([person]) => person))];
	return {
		events: events.map(([person, event, at, properties = {}], i): FixtureEvent => ({
			event_id: `e${i}`,
			event,
			timestamp: Date.parse(at),
			person_key: person,
			session_id: null,
			url: null,
			browser: typeof properties.$browser === "string" ? properties.$browser : null,
			properties: Object.fromEntries(
				Object.entries(properties).filter(([key]) => key !== "$browser"),
			),
			person_properties: {},
		})),
		overrides: new Map(),
		overrideRows: [],
		persons: people.map((person) => ({
			id: person,
			key: person,
			version: 0,
			properties: { name: person },
			is_deleted: false,
			created_at: Date.parse("2020-01-01T00:00:00Z"),
			is_identified: true,
			last_seen_at: null,
		})),
	};
}

const at = (day: number, hour = 12) =>
	`2020-01-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00Z`;

/** PostHog's `_create_test_events`: p1 every day from the 11th to the 19th, p2 every other. */
const TEST_EVENTS = posthogFixture([
	...[11, 12, 13, 14, 15, 16, 17, 18, 19].flatMap(
		(day): Array<[string, string, string, Record<string, unknown>]> => [
			["p1", "$pageview", at(day), { $browser: "Chrome", prop: 10 }],
			["p1", "$pageleave", at(day), { $browser: "Chrome", prop: 10 }],
		],
	),
	...[11, 13, 15, 17, 19].flatMap(
		(day): Array<[string, string, string, Record<string, unknown>]> => [
			["p2", "$pageview", at(day), { $browser: "Firefox", prop: 10 }],
			["p2", "$pageleave", at(day), { $browser: "Firefox", prop: 10 }],
		],
	),
]);

/** A PostHog date range: `from` a date, `to` the end of a date or an instant. */
function query(from: string, to: string, more: Partial<StickinessQuery> = {}): StickinessQuery {
	return {
		window: { from: new Date(from), to: new Date(to) },
		interval: "day",
		zone: "UTC",
		week_start: "sunday",
		series: [{ event: "$pageview" }],
		...more,
	};
}

/** PostHog's default range, 2020-01-11 to 2020-01-20, the last day whole. */
const DEFAULT = (more: Partial<StickinessQuery> = {}) =>
	query("2020-01-11T00:00:00Z", "2020-01-21T00:00:00Z", more);

describe.skipIf(!hasDuckDb())("stickiness, as PostHog's tests have it", () => {
	let engine: DuckDbEngine;
	beforeAll(() => {
		engine = engineFor(TEST_EVENTS);
	});

	it("counts people by the days they were active: test_interval_day, test_days, test_count", async () => {
		const got = await ask(engine, DEFAULT(), false, { source: "raw" });
		expect(got.intervals).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
		expect(got.lines).toEqual([{ series: 0, values: [0, 0, 0, 0, 1, 0, 0, 0, 1, 0], total: 2 }]);
	});

	it("by the hour: test_interval_hour, test_interval_hour_last_days", async () => {
		// 2020-01-11 to 2020-01-12 by the hour, as PostHog takes a date there: 25 hours.
		const day = await ask(
			engine,
			query("2020-01-11T00:00:00Z", "2020-01-12T01:00:00Z", { interval: "hour" }),
		);
		expect(day.intervals).toHaveLength(25);
		expect(day.lines[0]?.values).toEqual([2, ...Array(24).fill(0)]);
		// -2d to now, at 2020-01-20T12:00: 48 + 12 + 1 hours. A window ends on
		// the five minutes before now, so now is a few minutes past.
		const last = await ask(
			engine,
			query("2020-01-18T00:00:00Z", "2020-01-20T12:05:00Z", { interval: "hour" }),
		);
		expect(last.intervals).toHaveLength(61);
		expect(last.lines[0]?.values).toEqual([1, 1, ...Array(59).fill(0)]);
	});

	it("counts groups by the days they were active: test_group_aggregations", async () => {
		// Every event of both people in `org:1`, `$group_0`.
		const grouped = engineFor({
			...TEST_EVENTS,
			events: TEST_EVENTS.events.map((e) => ({ ...e, groups: { organization: "org:1" } })),
			groups: [
				{
					group_type: "organization",
					group_key: "org:1",
					properties: {},
					created_at: Date.parse("2020-01-01T00:00:00Z"),
					version: 1,
				},
			],
		});
		const got = await ask(
			grouped,
			DEFAULT({ series: [{ event: "$pageview", group: "organization" }] }),
		);
		expect(got.lines[0]?.values).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 0]);
	});

	it("by two days, counted back from the end: test_interval_2_day", async () => {
		const got = await ask(engine, DEFAULT({ interval_count: 2 }));
		expect(got.intervals).toEqual([1, 2, 3, 4, 5]);
		expect(got.lines[0]?.values).toEqual([0, 0, 0, 0, 2]);
	});

	it("by two days, filtering: test_interval_2_day_filtering", async () => {
		const own = engineFor(
			posthogFixture([
				...[11, 12, 13, 14, 15, 16, 17, 18, 19].map((d): [string, string, string] => [
					"p1",
					"$pageview",
					at(d),
				]),
				...[11, 13, 15].map((d): [string, string, string] => ["p2", "$pageview", at(d)]),
			]),
		);
		const got = await ask(own, DEFAULT({ interval_count: 2 }));
		expect(got.lines[0]?.values).toEqual([0, 0, 1, 0, 1]);
	});

	it("by the week and the month: test_interval_week, test_interval_full_weeks, test_interval_month", async () => {
		const week = await ask(engine, DEFAULT({ interval: "week" }));
		expect([week.intervals, week.lines[0]?.values]).toEqual([
			[1, 2, 3],
			[0, 0, 2],
		]);
		// -30d to now, at 2020-01-23T12:00.
		const full = await ask(
			engine,
			query("2019-12-24T00:00:00Z", "2020-01-23T12:05:00Z", { interval: "week" }),
		);
		expect([full.intervals, full.lines[0]?.values]).toEqual([
			[1, 2, 3, 4, 5],
			[0, 0, 2, 0, 0],
		]);
		const month = await ask(engine, DEFAULT({ interval: "month" }));
		expect([month.intervals, month.lines[0]?.values]).toEqual([[1], [2]]);
	});

	it("filters, the question's and a series': test_property_filtering, test_event_filtering", async () => {
		const chrome = {
			type: "event" as const,
			key: "$browser",
			operator: "exact" as const,
			value: ["Chrome"],
		};
		const expected = [0, 0, 0, 0, 0, 0, 0, 0, 1, 0];
		expect((await ask(engine, DEFAULT({ filters: chrome }))).lines[0]?.values).toEqual(expected);
		expect(
			(await ask(engine, DEFAULT({ series: [{ event: "$pageview", filters: chrome }] }))).lines[0]
				?.values,
		).toEqual(expected);
	});

	it("takes any event: test_any_event", async () => {
		const got = await ask(engine, DEFAULT({ series: [{ event: null }] }));
		expect(got.lines[0]?.values).toEqual([0, 0, 0, 0, 1, 0, 0, 0, 1, 0]);
	});

	it("counts a period only past the criteria: test_criteria", async () => {
		const own = engineFor(
			posthogFixture([
				...[11, 11, 13, 13, 15, 15, 17, 17, 17, 19].map((d): [string, string, string] => [
					"p1",
					"$pageview",
					at(d),
				]),
				...[12, 12, 13, 13, 19].map((d): [string, string, string] => ["p2", "$pageview", at(d)]),
			]),
		);
		const from12 = (operator: "gte" | "lte" | "exact", value: number) =>
			query("2020-01-12T00:00:00Z", "2020-01-21T00:00:00Z", { criteria: { operator, value } });
		const gte = await ask(own, from12("gte", 2));
		expect(gte.lines[0]).toMatchObject({ total: 2, values: [0, 1, 1, 0, 0, 0, 0, 0, 0] });
		const lte = await ask(own, from12("lte", 1));
		expect(lte.lines[0]).toMatchObject({ total: 2, values: [2, 0, 0, 0, 0, 0, 0, 0, 0] });
		const exact = await ask(own, DEFAULT({ criteria: { operator: "exact", value: 2 } }));
		expect(exact.lines[0]).toMatchObject({ total: 2, values: [0, 1, 1, 0, 0, 0, 0, 0, 0, 0] });
	});

	describe("cumulative", () => {
		it("counts those active that many periods or more: test_cumulative_stickiness", async () => {
			const own = engineFor(
				posthogFixture([
					["p1", "$pageview", at(11)],
					["p1", "$pageview", at(12)],
					["p1", "$pageview", at(13)],
					["p2", "$pageview", at(11)],
					["p2", "$pageview", at(12)],
					["p3", "$pageview", at(11)],
				]),
			);
			const got = await ask(own, query("2020-01-11T00:00:00Z", "2020-01-14T00:00:00Z"), true);
			expect(got.lines[0]).toEqual({ series: 0, values: [3, 2, 1], total: 3 });
		});

		it("by the hour: test_cumulative_stickiness_with_intervals", async () => {
			const own = engineFor(
				posthogFixture([
					["p1", "$pageview", "2020-01-11T12:00:00Z"],
					["p1", "$pageview", "2020-01-11T13:00:00Z"],
					["p1", "$pageview", "2020-01-11T14:00:00Z"],
					["p2", "$pageview", "2020-01-11T12:00:00Z"],
					["p2", "$pageview", "2020-01-11T13:00:00Z"],
				]),
			);
			const got = await ask(
				own,
				query("2020-01-11T12:00:00Z", "2020-01-11T14:05:00Z", { interval: "hour" }),
				true,
			);
			expect(got.lines[0]?.values).toEqual([2, 2, 1]);
		});

		it("filtered: test_cumulative_stickiness_with_property_filter", async () => {
			const own = engineFor(
				posthogFixture([
					["p1", "$pageview", at(11), { browser: "Chrome" }],
					["p1", "$pageview", at(12), { browser: "Chrome" }],
					["p1", "$pageview", at(13), { browser: "Chrome" }],
					["p2", "$pageview", at(11), { browser: "Safari" }],
					["p2", "$pageview", at(12), { browser: "Safari" }],
				]),
			);
			const got = await ask(
				own,
				query("2020-01-11T00:00:00Z", "2020-01-14T00:00:00Z", {
					filters: { type: "event", key: "browser", operator: "exact", value: ["Chrome"] },
				}),
				true,
			);
			expect(got.lines[0]?.values).toEqual([1, 1, 1]);
		});

		it("with nothing: test_cumulative_stickiness_zero_days", async () => {
			const got = await ask(engine, query("2021-01-11T00:00:00Z", "2021-01-14T00:00:00Z"), true);
			expect(got.lines[0]?.values).toEqual([0, 0, 0]);
		});

		it("with criteria: test_cumulative_stickiness_with_criteria", async () => {
			const own = engineFor(
				posthogFixture([
					...[11, 11, 12, 12, 13].map((d): [string, string, string] => ["p1", "$pageview", at(d)]),
					...[11, 11, 12].map((d): [string, string, string] => ["p2", "$pageview", at(d)]),
					["p3", "$pageview", at(11)],
				]),
			);
			const got = await ask(
				own,
				query("2020-01-11T00:00:00Z", "2020-01-14T00:00:00Z", {
					criteria: { operator: "gte", value: 2 },
				}),
				true,
			);
			expect(got.lines[0]?.values).toEqual([2, 1, 0]);
		});
	});

	it("answers from the rollup where it can, as from events", async () => {
		for (const more of [
			{},
			{ interval: "week" as const },
			{ criteria: { operator: "gte" as const, value: 2 } },
		]) {
			const raw = await ask(engine, DEFAULT(more), false, { source: "raw" });
			const rolled = await ask(engine, DEFAULT(more), false, { source: "rollup" });
			expect(rolled.plan.source).toBe("rollup");
			expect(rolled.lines).toEqual(raw.lines);
		}
	});
});

// ---------------------------------------------------------------------------
// The definition, worked directly.

/** Whole `unit`s from `ts` to `end`, as ClickHouse's `age()` counts them in `zone`. */
function age(unit: StickinessQuery["interval"], ts: number, end: number, zone: Zone): number {
	if (unit === "hour") return Math.floor((end - ts) / HOUR_MS);
	const a = zone.wall(ts);
	const b = zone.wall(end);
	if (unit === "month") {
		const into = (w: typeof a) =>
			((w.day * 24 + w.hour) * 60 + w.minute) * 60_000 + w.second * 1000 + w.ms;
		return b.year * 12 + b.month - (a.year * 12 + a.month) - (into(a) > into(b) ? 1 : 0);
	}
	const dayOf = (w: typeof a) => Date.UTC(w.year, w.month - 1, w.day) / DAY_MS;
	const timeOf = (w: typeof a) => ((w.hour * 60 + w.minute) * 60 + w.second) * 1000 + w.ms;
	const days = dayOf(b) - dayOf(a) - (timeOf(a) > timeOf(b) ? 1 : 0);
	return unit === "week" ? Math.floor(days / 7) : days;
}

function reference(fixture: Fixture, query: StickinessQuery, cumulative: boolean): number[][] {
	const read: Reading = {
		fixture,
		current: query.person_properties === "current",
		now: personsNow(fixture),
	};
	const zone = Zone.of(query.zone);
	const window = stickinessWindow(query);
	const total = stickinessPeriods(query);
	const periods = zone.periods(
		{ from: window.from.getTime(), to: window.to.getTime() },
		query.interval,
		query.week_start,
	);
	const index = new Map(periods.map((start, i) => [start, i]));
	return query.series.map((series) => {
		const filters = allOf(query.filters, series.filters);
		const seen = new Map<string, Map<number, number>>();
		for (const e of fixture.events) {
			if (e.timestamp < window.from.getTime() || e.timestamp >= window.to.getTime()) continue;
			if (series.event !== null && e.event !== series.event) continue;
			if (!matches(read, filters, e)) continue;
			const period =
				query.interval_count === undefined
					? index.get(zone.startOf(e.timestamp, query.interval, query.week_start))
					: Math.floor(
							age(query.interval, e.timestamp, window.to.getTime() - 1, zone) /
								query.interval_count,
						);
			if (period === undefined) continue;
			const person = series.group ? groupKeyOf(e, series.group) : personOf(fixture, e);
			if (person === null) continue;
			const counts = seen.get(person) ?? new Map<number, number>();
			counts.set(period, (counts.get(period) ?? 0) + 1);
			seen.set(person, counts);
		}
		const values = Array.from({ length: total }, () => 0);
		const criteria = query.criteria;
		for (const counts of seen.values()) {
			const active = [...counts.values()].filter((n) =>
				!criteria
					? n > 0
					: criteria.operator === "gte"
						? n >= criteria.value
						: criteria.operator === "lte"
							? n <= criteria.value
							: n === criteria.value,
			).length;
			if (active >= 1) values[active - 1] = (values[active - 1] ?? 0) + 1;
		}
		if (cumulative)
			for (let i = values.length - 2; i >= 0; i--)
				values[i] = (values[i] ?? 0) + (values[i + 1] ?? 0);
		return values;
	});
}

describe.skipIf(!hasDuckDb())("stickiness, through DuckDB, against the definition", () => {
	let engine: DuckDbEngine;
	let fixture: Fixture;
	beforeAll(() => {
		fixture = makeFixture();
		engine = engineFor(fixture);
	});

	const stickiness = (more: Partial<StickinessQuery>): StickinessQuery => ({
		window: { from: new Date("2026-10-21T00:00:00Z"), to: new Date("2026-11-04T00:00:00Z") },
		interval: "day",
		zone: "UTC",
		week_start: "sunday",
		series: [{ event: "$pageview" }, { event: null }],
		...more,
	});

	const same = async (query: StickinessQuery, cumulative = false, given = {}) => {
		const got = await ask(engine, query, cumulative, given);
		expect(got.lines.map((line) => line.values)).toEqual(reference(fixture, query, cumulative));
		return got;
	};

	it("lists who each number counts: as many as the number, people or groups, exactly or cumulatively", async () => {
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		let checked = 0;
		for (const query of [
			stickiness({}),
			stickiness({ series: [{ event: null, group: "company" }] }),
			stickiness({ criteria: { operator: "gte", value: 2 } }),
		]) {
			for (const cumulative of [false, true]) {
				const got = await ask(engine, query, cumulative, { source: "raw" });
				for (const line of got.lines) {
					for (const [i, value] of line.values.entries()) {
						const rows = stickinessActorRows(
							query,
							{ series: line.series, intervals: got.intervals[i] as number, cumulative },
							local,
						);
						const actors = (await engine.run(actorsPlan(rows, { limit: 10_000 }, local))).rows;
						expect(actors.length, `${line.series} ${got.intervals[i]} ${cumulative}`).toBe(value);
						checked++;
					}
				}
			}
		}
		for (const matched of [false, true]) {
			const given = { project: "test" };
			const rows = stickinessActorRows(stickiness({}), { series: 0, intervals: 2, matched }, given);
			const plan = actorsPlan(rows, { limit: 10 }, given);
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(plan.sql.includes("AS matched_events")).toBe(matched);
			for (const scan of rows.scans.filter((scan) => scan.table === "events")) {
				for (const column of ["event_id", "session_id", "window_id"])
					expect(scan.columns.includes(column)).toBe(matched);
			}
		}
		expect(checked).toBeGreaterThan(50);
	});

	it("counts groups in place of persons, events in none left out: PostHog's unique_group", async () => {
		for (const group of ["company", "team"]) {
			const got = await same(
				stickiness({
					series: [
						{ event: "$pageview", group },
						{
							event: null,
							group,
							filters: { type: "group", group_type: group, key: "$group_key", operator: "is_set" },
						},
					],
				}),
			);
			expect(got.lines[0]?.total, group).toBeGreaterThan(0);
		}
	});

	it.each([
		["day", "America/New_York", "sunday"],
		["week", "Europe/Berlin", "monday"],
		["month", "Asia/Kolkata", "sunday"],
		["hour", "UTC", "sunday"],
	] as const)("cuts periods by the %s in %s", async (interval, zone, week_start) => {
		const query =
			interval === "hour"
				? stickiness({
						interval,
						window: {
							from: new Date("2026-11-01T03:00:00Z"),
							to: new Date("2026-11-02T09:30:00Z"),
						},
					})
				: stickiness({ interval, zone, week_start });
		const got = await same(query, false, { source: "raw" });
		expect(got.lines[0]?.total).toBeGreaterThan(0);
	});

	it.each([
		["day", 1, "UTC"],
		["day", 3, "America/New_York"],
		["week", 2, "Europe/Berlin"],
		["hour", 5, "Asia/Kolkata"],
		["month", 1, "UTC"],
	] as const)(
		"groups %ss %i at a time, counted back from the end, in %s",
		async (interval, interval_count, zone) => {
			const window =
				interval === "hour"
					? { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-02T07:20:00Z") }
					: interval === "month"
						? { from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-11-05T15:45:00Z") }
						: { from: new Date("2026-10-21T00:00:00Z"), to: new Date("2026-11-04T13:10:00Z") };
			await same(stickiness({ interval, interval_count, zone, window }));
		},
	);

	it("filters, counts past the criteria, and accumulates", async () => {
		await same(
			stickiness({
				filters: { type: "person", key: "plan", operator: "is_not", value: ["free"] },
				series: [
					{
						event: "$pageview",
						filters: {
							type: "event",
							key: "$current_url",
							operator: "icontains",
							value: ["pricing"],
						},
					},
					{ event: "click" },
				],
			}),
		);
		await same(stickiness({ criteria: { operator: "gte", value: 2 } }), true);
		await same(stickiness({ criteria: { operator: "lte", value: 1 }, zone: "Europe/Berlin" }));
		await same(
			stickiness({
				filters: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
				person_properties: "current",
			}),
		);
	});

	it("answers from the rollup where it can, by the day and the week in UTC", async () => {
		for (const more of [
			{},
			{ interval: "week" as const },
			{ criteria: { operator: "exact" as const, value: 1 } },
		]) {
			const rolled = await same(stickiness(more), false, { source: "rollup" });
			expect(rolled.plan.source).toBe("rollup");
		}
	});
});
