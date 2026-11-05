/**
 * Trends, through DuckDB, against the definitions worked directly from the
 * same events (`questions.fixture.ts`). Every math, interval, time zone and
 * breakdown shape the builder has a branch for is asked here at least once,
 * and must come out exactly — to floating point, for averages and
 * percentiles.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LATE_MS, LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { actionsApart, type FilterNode, type Property } from "./filters.ts";
import { type LateCell, lateHoursOf, rangesOf } from "./late.ts";
import { comparable, datafusionWith, hasUv } from "./engines.fixture.ts";
import { type Made, type MadeGroup, madeEngine, madeFusionTables } from "./made.fixture.ts";
import { aggregateSlice, lateCells } from "./rollup.ts";
import type { BuildOptions, LateArrivals, TimeWindow } from "./types.ts";
import type { CohortPlan } from "./cohorts.ts";
import {
	cohortMembers,
	collidingFixture,
	type Fixture,
	FIXTURE_FROM,
	FIXTURE_TO,
	groupKeyOf,
	type FixtureEvent,
	makeFixture,
	matches,
	personOf,
	personsNow,
	propertyValue,
	quantile,
	type Reading,
	writeFixture,
} from "./questions.fixture.ts";
import {
	activeWindow,
	baseOf,
	effectiveMath,
	familyOf,
	readTrend,
	type TrendAnswer,
	type TrendBreakdown,
	type TrendLine,
	type TrendMath,
	type TrendQuery,
	trendPeriods,
	trendActorRows,
	trendQuery,
} from "./trends.ts";
import { actorsPlan, MATCHED_EVENTS, matchedEvents } from "./actors.ts";
import {
	binLabel,
	breakdownValue,
	breakdownValues,
	isPartial,
	PART_NONE,
	PART_SEP,
} from "./breakdowns.ts";
import { Zone } from "./zone.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const WINDOW = { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_TO) };

const FRACTIONS: Record<string, number> = {
	median: 0.5,
	p75: 0.75,
	p90: 0.9,
	p95: 0.95,
	p99: 0.99,
};

/** The answer, worked from the events by API.md §5.3's definitions. */
function reference(fixture: Fixture, query: TrendQuery): TrendAnswer {
	const read: Reading = {
		fixture,
		current: query.person_properties === "current",
		now: personsNow(fixture),
	};
	const zone = Zone.of(query.zone);
	const periods = trendPeriods(query);
	const base = baseOf(query);
	const index = new Map(periods.map((at, i) => [at, i]));
	const periodOf = (at: number) =>
		query.interval === "total"
			? -1
			: (index.get(zone.startOf(at, query.interval, query.week_start)) ?? -1);
	const lines: TrendLine[] = [];

	query.series.forEach((series, s) => {
		const math = effectiveMath(series.math, query.interval);
		const family = familyOf(math);
		const active = family === "active" ? activeWindow(query, math) : null;
		const from = active ? active.from : WINDOW.from.getTime();
		const to = query.window.to.getTime();
		// Who a math counting actors counts: the person, or the event's group of the series' type.
		const counts = math === "dau" || family !== "events";
		const actorOf = (e: FixtureEvent): string | null =>
			series.group ? groupKeyOf(e, series.group) : personOf(fixture, e);
		const rows = fixture.events.filter(
			(e) =>
				e.timestamp >= Math.max(from, 0) &&
				e.timestamp >= (active ? active.from : query.window.from.getTime()) &&
				e.timestamp < to &&
				(series.event === null || e.event === series.event) &&
				matches(read, query.filters, e) &&
				matches(read, series.filters, e) &&
				(!counts || actorOf(e) !== null),
		);
		const numberOf = (e: FixtureEvent) => {
			if (!series.property) return null;
			const text = propertyValue(read, series.property, e);
			if (text === null || text.trim() === "") return null;
			const n = Number(text);
			return Number.isFinite(n) ? n : null;
		};
		const value = (events: FixtureEvent[]): number => {
			if (family === "per_actor") {
				const counts = new Map<string, number>();
				for (const e of events)
					counts.set(actorOf(e) as string, (counts.get(actorOf(e) as string) ?? 0) + 1);
				const n = [...counts.values()];
				const base = math.replace("_count_per_actor", "");
				if (n.length === 0) return 0;
				if (base === "avg") return n.reduce((a, b) => a + b, 0) / n.length;
				if (base === "min") return Math.min(...n);
				if (base === "max") return Math.max(...n);
				return quantile(n, FRACTIONS[base] as number) ?? 0;
			}
			switch (math) {
				case "total":
					return query.dedupe ? new Set(events.map((e) => e.event_id)).size : events.length;
				case "dau":
					return new Set(events.map(actorOf)).size;
				case "unique_session":
					return new Set(events.map((e) => e.session_id).filter((id) => id !== null && id !== ""))
						.size;
				default: {
					const xs = events.map(numberOf).filter((n): n is number => n !== null);
					if (xs.length === 0) return 0;
					if (math === "sum") return xs.reduce((a, b) => a + b, 0);
					if (math === "avg") return xs.reduce((a, b) => a + b, 0) / xs.length;
					if (math === "min") return Math.min(...xs);
					if (math === "max") return Math.max(...xs);
					return quantile(xs, FRACTIONS[math] as number) ?? 0;
				}
			}
		};
		const activeValues = (events: FixtureEvent[]) => {
			const { grain, span, recent } = active as NonNullable<typeof active>;
			const grainOf = (at: number) =>
				grain === "hour"
					? Math.round((zone.startOf(at, "hour", query.week_start) - base) / 3_600_000)
					: Math.round((zone.startOf(at, "day", query.week_start) - base) / 86_400_000);
			const values = periods.map((start) => {
				const label = grainOf(start);
				const people = new Set<string>();
				for (const e of events) {
					const g = grainOf(e.timestamp);
					if (g > label - span && g <= label) people.add(actorOf(e) as string);
				}
				return people.size;
			});
			const total = new Set(events.filter((e) => e.timestamp >= recent).map(actorOf)).size;
			return { values, total };
		};
		const lineOf = (kind: 0 | 1 | 2, bucket: string | null, events: FixtureEvent[]): TrendLine => {
			const line = linePlain(kind, bucket, events);
			if (!query.cumulative) return line;
			// PostHog's cumulative display: `dau` each actor once, at its first period; then running totals.
			if (math === "dau") {
				const firsts = new Map<string, number>();
				for (const e of events.filter((e) => e.timestamp >= query.window.from.getTime())) {
					const actor = actorOf(e) as string;
					const i = periodOf(e.timestamp);
					if (i >= 0 && i < (firsts.get(actor) ?? Number.POSITIVE_INFINITY)) firsts.set(actor, i);
				}
				line.values = periods.map((_, i) => [...firsts.values()].filter((at) => at === i).length);
			}
			let sum = 0;
			line.values = line.values.map((v) => (sum += v));
			return line;
		};
		const linePlain = (
			kind: 0 | 1 | 2,
			bucket: string | null,
			events: FixtureEvent[],
		): TrendLine => {
			if (active) return { series: s, kind, bucket, ...activeValues(events) };
			const inWindow = events.filter((e) => e.timestamp >= query.window.from.getTime());
			const values = periods.map((_, i) =>
				value(inWindow.filter((e) => periodOf(e.timestamp) === i)),
			);
			return { series: s, kind, bucket, values, total: value(inWindow) };
		};

		if (!query.breakdown) {
			lines.push(lineOf(0, null, rows));
			return;
		}
		const breakdown = query.breakdown;
		// By cohorts: each event in each its person is in now, or everyone's.
		if (breakdown.cohorts) {
			for (const cohort of breakdown.cohorts) {
				const members = cohort.plan === null ? null : cohortMembers(fixture, cohort.plan);
				const events = rows.filter((e) => members === null || members.has(personOf(fixture, e)));
				if (events.length) lines.push(lineOf(0, cohort.key, events));
			}
			return;
		}
		// Binned parts: by their range over the series' rows, then named by it.
		const ranges = binRangesOf(read, breakdown, rows);
		const valueOf = (e: FixtureEvent) => breakdownOfEvent(read, breakdown, e, ranges);
		const named = (v: string) => nameBins(breakdown, v, ranges);
		const byValue = new Map<string, FixtureEvent[]>();
		const nulls: FixtureEvent[] = [];
		for (const e of rows) {
			const v = valueOf(e);
			if (v === null) nulls.push(e);
			else byValue.set(v, [...(byValue.get(v) ?? []), e]);
		}
		// A value with a part that has none ranks after those whose every part has one.
		const partial = (v: string) => (isPartial(v) ? 1 : 0);
		const ranked = [...byValue.entries()]
			.map(([v, events]) => ({ v, events, metric: linePlain(0, v, events).total }))
			.sort(
				(a, b) =>
					partial(a.v) - partial(b.v) ||
					b.metric - a.metric ||
					(a.v < b.v ? -1 : a.v > b.v ? 1 : 0),
			);
		const kept = ranked.slice(0, breakdown.limit);
		const rest = ranked.slice(breakdown.limit).flatMap((r) => r.events);
		for (const r of kept) lines.push(lineOf(0, named(r.v), r.events));
		if (nulls.length) lines.push(lineOf(1, null, nulls));
		if (rest.length && !breakdown.hide_other) lines.push(lineOf(2, null, rest));
	});
	return { periods, lines };
}

/** A property's text as a number, as `try_cast(… AS DOUBLE)` reads it: null for any other. */
function numberOfText(text: string | null): number | null {
	if (text === null || text.trim() === "") return null;
	const n = Number(text);
	return Number.isFinite(n) ? n : null;
}

/** Each binned part's least and greatest number over the rows: `mn{i}`, `mx{i}`. */
function binRangesOf(
	read: Reading,
	breakdown: TrendBreakdown,
	rows: FixtureEvent[],
): Map<string, number> {
	const ranges = new Map<string, number>();
	breakdown.parts.forEach((part, i) => {
		if (part.bins === undefined) return;
		const xs = rows
			.map((e) => numberOfText(propertyValue(read, part.property as Property, e)))
			.filter((n): n is number => n !== null);
		if (xs.length === 0) return;
		ranges.set(`mn${i}`, Math.min(...xs));
		ranges.set(`mx${i}`, Math.max(...xs));
	});
	return ranges;
}

/** A value's bins named by their bounds, as the answer names them. */
function nameBins(breakdown: TrendBreakdown, value: string, ranges: Map<string, number>): string {
	if (!breakdown.parts.some((part) => part.bins !== undefined)) return value;
	const named = breakdownValues(value, breakdown.parts.length).map((part, i) => {
		const bins = breakdown.parts[i]?.bins;
		if (bins === undefined || part === null) return part;
		return binLabel(ranges.get(`mn${i}`) ?? 0, ranges.get(`mx${i}`) ?? 0, bins, Number(part));
	});
	return breakdownValue(named) as string;
}

/**
 * An event's breakdown value, as `breakdowns.ts` makes it in SQL: each
 * part's text, a URL normalized where asked, cut at 400, an empty one none;
 * several parts joined, none where every part has none. A binned part's
 * value is its bin's index, padded: the first bin whose bounds hold it.
 */
function breakdownOfEvent(
	read: Reading,
	breakdown: TrendBreakdown,
	e: FixtureEvent,
	ranges: Map<string, number> = new Map(),
): string | null {
	const values = breakdown.parts.map((part, i) => {
		if (part.bins !== undefined) {
			const x = numberOfText(propertyValue(read, part.property as Property, e));
			if (x === null) return null;
			const min = ranges.get(`mn${i}`) as number;
			const max = ranges.get(`mx${i}`) as number;
			const width = (max - min) / part.bins;
			for (let bin = 0; bin < part.bins; bin++) {
				const lower = width * bin + min;
				const upper = width * (bin + 1) + min + (bin + 1 === part.bins ? 0.01 : 0);
				if (lower <= x && x < upper) return String(bin).padStart(4, "0");
			}
			return null;
		}
		let text = propertyValue(read, part.property as Property, e);
		if (text !== null && part.normalize_url) {
			const trimmed = text.replace(/[/?#]+$/, "");
			text = trimmed === "" ? "/" : trimmed;
		}
		if (text === null || text === "") return null;
		const cut = text.slice(0, 400);
		// A value's own part marks are dropped, as the SQL drops them.
		return breakdown.parts.length === 1
			? cut
			: cut.replaceAll(PART_NONE, "").replaceAll(PART_SEP, "");
	});
	return breakdownValue(values);
}

/**
 * The first-time maths, worked from the events. `first_time_for_user`: each
 * person's first event of the name ever, counted in its period when one of
 * the events at that instant passes the filters. `first_matching_event_for_user`:
 * their first that passes them. Broken down by the least value among those.
 * A series' action is what its event is: the first is the first of it.
 */
function firstTimeReference(fixture: Fixture, query: TrendQuery): TrendAnswer {
	const read: Reading = {
		fixture,
		current: query.person_properties === "current",
		now: personsNow(fixture),
	};
	const zone = Zone.of(query.zone);
	const periods = trendPeriods(query);
	const index = new Map(periods.map((at, i) => [at, i]));
	const from = query.window.from.getTime();
	const to = query.window.to.getTime();
	const lines: TrendLine[] = [];
	query.series.forEach((series, s) => {
		const matchingOnly = series.math === "first_matching_event_for_user";
		const { actions, rest: own } = actionsApart(series.filters);
		// A group's firsts, where the series counts groups: events in none left out.
		const actorOf = (e: FixtureEvent): string | null =>
			series.group ? groupKeyOf(e, series.group) : personOf(fixture, e);
		const named = fixture.events.filter(
			(e) =>
				(series.event === null || e.event === series.event) &&
				actorOf(e) !== null &&
				matches(read, actions, e) &&
				e.timestamp < to &&
				(!matchingOnly || (matches(read, query.filters, e) && matches(read, own, e))),
		);
		const firsts = new Map<string, number>();
		for (const e of named) {
			const person = actorOf(e) as string;
			if (e.timestamp < (firsts.get(person) ?? Number.POSITIVE_INFINITY))
				firsts.set(person, e.timestamp);
		}
		const counted: Array<{ person: string; period: number; v: string | null }> = [];
		for (const [person, first] of firsts) {
			if (first < from) continue;
			const at = named.filter(
				(e) =>
					e.timestamp === first &&
					actorOf(e) === person &&
					matches(read, query.filters, e) &&
					matches(read, series.filters, e),
			);
			if (at.length === 0) continue;
			const values = query.breakdown
				? at
						.map((e) => breakdownOfEvent(read, query.breakdown as TrendBreakdown, e))
						.filter((v): v is string => v !== null)
						.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
				: [];
			counted.push({
				person,
				period:
					query.interval === "total"
						? -1
						: (index.get(zone.startOf(first, query.interval, query.week_start)) ?? -1),
				v: values[0] ?? null,
			});
		}
		const lineOf = (kind: 0 | 1 | 2, bucket: string | null, people: typeof counted): TrendLine => ({
			series: s,
			kind,
			bucket,
			values: periods.map((_, i) => people.filter((p) => p.period === i).length),
			total: people.length,
		});
		if (!query.breakdown) {
			lines.push(lineOf(0, null, counted));
			return;
		}
		const byValue = new Map<string, typeof counted>();
		for (const p of counted) if (p.v !== null) byValue.set(p.v, [...(byValue.get(p.v) ?? []), p]);
		const ranked = [...byValue.entries()].sort(
			(a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
		);
		const { limit, hide_other } = query.breakdown;
		for (const [v, people] of ranked.slice(0, limit)) lines.push(lineOf(0, v, people));
		const nulls = counted.filter((p) => p.v === null);
		if (nulls.length) lines.push(lineOf(1, null, nulls));
		const rest = ranked.slice(limit).flatMap(([, people]) => people);
		if (rest.length && !hide_other) lines.push(lineOf(2, null, rest));
	});
	return { periods, lines };
}

/** Lines by what they are, for comparing whatever order ties came in. */
function byKey(answer: TrendAnswer): Map<string, TrendLine> {
	return new Map(answer.lines.map((line) => [`${line.series}/${line.kind}/${line.bucket}`, line]));
}

describe.skipIf(!hasDuckDb())("events dated after they arrived", () => {
	let dir = "";
	let engine: DuckDbEngine;
	let fixture: Fixture;

	// A person's two clicks on one day, three hours or more apart, the later
	// sent with the earlier: one request, one arrival hour, the later dated ahead.
	let pair: [FixtureEvent, FixtureEvent];
	let quarterPair: [FixtureEvent, FixtureEvent];

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "early-"));
		fixture = makeFixture();
		// Every third pageview arrived 20 hours before the time it is dated: ingest keeps one
		// dated up to 23 hours ahead.
		let n = 0;
		for (const e of fixture.events) {
			if (e.event === "$pageview" && n++ % 3 === 0) e.ingested_at = e.timestamp - 20 * 3_600_000;
		}
		const clicks = fixture.events.filter((e) => e.event === "click");
		const DAY = 86_400_000;
		const found = clicks.flatMap((a) =>
			clicks
				.filter(
					(b) =>
						b.person_key === a.person_key &&
						b.timestamp >= a.timestamp + 3 * 3_600_000 &&
						Math.floor(b.timestamp / DAY) === Math.floor(a.timestamp / DAY),
				)
				.map((b) => [a, b] as [FixtureEvent, FixtureEvent]),
		)[0];
		if (!found) throw new Error("the fixture has no two clicks of a person hours apart on a day");
		pair = found;
		pair[1].ingested_at = pair[0].timestamp + 1000;
		// And a pageview dated ahead ten minutes or more into a quarter hour, with
		// another sent with it dated a minute into that quarter: either side of
		// an end cut between them.
		const QUARTER = 15 * 60_000;
		const after = fixture.events.find(
			(e) =>
				e.event === "$pageview" &&
				e.ingested_at !== undefined &&
				e.ingested_at < e.timestamp - 3_600_000 &&
				e.timestamp % QUARTER >= 10 * 60_000 &&
				e.timestamp % (5 * 60_000) > 0 &&
				e.timestamp > FIXTURE_FROM + DAY,
		);
		if (!after) throw new Error("the fixture has no pageview dated ahead late in a quarter hour");
		const before = {
			...after,
			event_id: `${after.event_id}-before`,
			timestamp: after.timestamp - (after.timestamp % QUARTER) + 60_000,
		};
		fixture.events.push(before);
		fixture.events.sort((a, b) => a.timestamp - b.timestamp);
		quarterPair = [before, after];
		engine = new DuckDbEngine({ tables: writeFixture(fixture, dir) });
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it.each([
		["by the day", "day"],
		["by the hour", "hour"],
	] as const)(
		"are counted by when they are dated, in a window that began after they arrived: %s",
		async (_, interval) => {
			const window = {
				from: new Date(FIXTURE_FROM + 7 * 86_400_000),
				to: new Date(FIXTURE_FROM + 9 * 86_400_000),
			};
			const early = fixture.events.filter(
				(e) =>
					e.ingested_at !== undefined &&
					e.timestamp >= window.from.getTime() &&
					e.timestamp < window.to.getTime() &&
					e.ingested_at < window.from.getTime() - 3_600_000,
			);
			expect(early.length).toBeGreaterThan(0);
			for (const math of ["total", "dau"] as const) {
				const query: TrendQuery = {
					window,
					interval,
					zone: "UTC",
					week_start: "sunday",
					series: [{ event: "$pageview", math }],
				};
				const plan = trendQuery(query, {
					project: "test",
					catalog: LOCAL_CATALOG,
					dialect: "duckdb",
					source: "raw",
				});
				const got = readTrend(query, (await engine.run(plan)).rows);
				const want = reference(fixture, query);
				expect(byKey(got)).toEqual(byKey(want));
			}
		},
	);

	it("leaves out of the rollup a row of events all dated after a window that ends inside a day", async () => {
		// Some pageviews dated later on the window's last day arrived before its last hour.
		const to = Date.parse("2026-11-03T14:30:00Z");
		const ahead = fixture.events.filter(
			(e) =>
				e.event === "$pageview" &&
				e.ingested_at !== undefined &&
				e.timestamp >= to &&
				e.timestamp < Date.parse("2026-11-04T00:00:00Z") &&
				e.ingested_at < Date.parse("2026-11-03T14:00:00Z"),
		);
		expect(ahead.length).toBeGreaterThan(0);
		const query: TrendQuery = {
			window: { from: new Date(FIXTURE_FROM), to: new Date(to) },
			interval: "day",
			zone: "UTC",
			week_start: "sunday",
			series: [{ event: "$pageview", math: "dau" }],
		};
		const rolled = trendQuery(query, {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
		});
		expect(rolled.source).toBe("rollup");
		expect(byKey(readTrend(query, (await engine.run(rolled)).rows))).toEqual(
			byKey(reference(fixture, query)),
		);
	});

	it("counts every event of a window ending inside a day from the rollup, where a row would have held some either side of its end", async () => {
		// The pair's hour of arrival is two before the end, and the later click
		// after it: one row, but for the later click keeping its own.
		const [first, later] = pair;
		const end = Math.floor(first.timestamp / 3_600_000) * 3_600_000 + 2 * 3_600_000 + 35 * 60_000;
		expect(end).toBeGreaterThan(first.timestamp);
		expect(end).toBeLessThan(later.timestamp);
		const query: TrendQuery = {
			window: { from: new Date(FIXTURE_FROM), to: new Date(end) },
			interval: "day",
			zone: "UTC",
			week_start: "sunday",
			series: [{ event: "click", math: "total" }],
		};
		const rolled = trendQuery(query, {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
			derived: { counts: false },
		});
		expect(rolled.derived?.map((read) => read.table)).toEqual(["rollup"]);
		expect(byKey(readTrend(query, (await engine.run(rolled)).rows))).toEqual(
			byKey(reference(fixture, query)),
		);
	});

	it("is rolled up by the backfill as ingest rolls it up: a row of its own for each dated past its hour", async () => {
		const instant = (value: unknown) => Date.parse(`${String(value).replace(" ", "T")}Z`);
		const key = (row: Record<string, unknown>, slice: unknown) =>
			[
				instant(row.day),
				row.person_key,
				row.event,
				Math.floor(instant(slice) / 3_600_000),
				Number(row.events),
				instant(row.first_ts),
				instant(row.last_ts),
			].join("/");
		const everything = {
			from: new Date(FIXTURE_FROM - 5 * 86_400_000),
			to: new Date(FIXTURE_TO + 30 * 86_400_000),
		};
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		const backfill = (await engine.run(aggregateSlice(everything, local))).rows;
		const rows = (
			await engine.run({
				sql: "SELECT day, person_key, event, slice, events, first_ts, last_ts FROM person_event_daily",
				reads: [],
				tables: [],
				source: "rollup",
			})
		).rows;
		expect(backfill.map((row) => key(row, row.arrived)).sort()).toEqual(
			rows.map((row) => key(row, row.slice)).sort(),
		);
		// Some of them rows of their own: the pair's later click among them.
		const [, later] = pair;
		expect(
			backfill.some(
				(row) =>
					row.event === "click" &&
					instant(row.first_ts) === later.timestamp &&
					Number(row.events) === 1,
			),
		).toBe(true);
	});

	it("counts every event of a window ending inside a quarter hour from the count table, where some of that quarter were dated ahead", async () => {
		// Two pageviews dated in one quarter hour, either side of an end inside
		// it, that both arrived hours before: the table's row for that quarter
		// holds both, and only the first counts.
		const [before, after] = quarterPair;
		const end = after.timestamp - (after.timestamp % (5 * 60_000));
		expect(before.timestamp).toBeLessThan(end);
		expect(end % (15 * 60_000)).not.toBe(0);
		const query: TrendQuery = {
			window: { from: new Date(FIXTURE_FROM), to: new Date(end) },
			interval: "day",
			zone: "UTC",
			week_start: "sunday",
			series: [{ event: "$pageview", math: "total" }],
		};
		const counted = trendQuery(query, {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
		});
		expect(counted.derived?.map((read) => read.table)).toEqual(["counts"]);
		expect(byKey(readTrend(query, (await engine.run(counted)).rows))).toEqual(
			byKey(reference(fixture, query)),
		);
	});

	// A window that begins after some of its pageviews arrived.
	const late = {
		from: new Date(Date.parse("2026-10-28T04:00:00Z")),
		to: new Date(Date.parse("2026-11-02T05:00:00Z")),
	};

	it("counts them from the count table too, in a zone of its own", async () => {
		const query: TrendQuery = {
			window: late,
			interval: "day",
			zone: "America/New_York",
			week_start: "sunday",
			series: [
				{ event: "$pageview", math: "total" },
				{ event: null, math: "total" },
			],
		};
		const counted = trendQuery(query, {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
		});
		expect(counted.derived?.map((read) => read.table)).toEqual(["counts"]);
		expect(readTrend(query, (await engine.run(counted)).rows)).toEqual(reference(fixture, query));
	});

	it("counts a first time from the first-seen table, and from every event, when it arrived early", async () => {
		const query: TrendQuery = {
			window: { from: new Date(Date.parse("2026-10-28T00:00:00Z")), to: late.to },
			interval: "day",
			zone: "UTC",
			week_start: "sunday",
			series: [{ event: "$pageview", math: "first_time_for_user" }],
		};
		const firsts = fixture.events.filter(
			(e) =>
				e.event === "$pageview" &&
				e.ingested_at !== undefined &&
				e.timestamp >= query.window.from.getTime() &&
				e.ingested_at < query.window.from.getTime() - 3_600_000,
		);
		expect(firsts.length).toBeGreaterThan(0);
		const want = firstTimeReference(fixture, query);
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		const table = trendQuery(query, local);
		expect(table.derived?.map((read) => read.table)).toContain("firsts");
		expect(readTrend(query, (await engine.run(table)).rows)).toEqual(want);
		const raw = trendQuery(query, { ...local, source: "raw" });
		expect(readTrend(query, (await engine.run(raw)).rows)).toEqual(want);
	});
});

describe.skipIf(!hasDuckDb())("events that arrived after their window's lag", () => {
	let dir = "";
	let engine: DuckDbEngine;
	let fixture: Fixture;
	let cells: LateCell[] = [];
	const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
	const DAY = 86_400_000;
	const HOUR = 3_600_000;
	// The index over the fixture: a window's late arrivals, as a deployment's
	// late index says them.
	const late: LateArrivals = (window, after) =>
		rangesOf(lateHoursOf(cells, { from: window.from.getTime(), to: window.to.getTime(), after }));
	const instant = (value: unknown) => Date.parse(`${String(value).replace(" ", "T")}Z`);

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "late-"));
		fixture = makeFixture();
		// Every fourth pageview arrived three days after it happened, as an app
		// offline over a weekend sends its queue; every signup a month after, as
		// an import sends history.
		let n = 0;
		for (const e of fixture.events) {
			if (e.event === "$pageview" && n++ % 4 === 0) e.ingested_at = e.timestamp + 3 * DAY;
			if (e.event === "signup") e.ingested_at = e.timestamp + 30 * DAY;
			// Half an hour late: within any window's lag, and not in the index.
			if (e.event === "$pageview" && n % 4 === 2) e.ingested_at = e.timestamp + 30 * 60_000;
		}
		engine = new DuckDbEngine({ tables: writeFixture(fixture, dir) });
		// The index, as its walker builds it: every arrival's late cells.
		const { rows } = await engine.run(
			lateCells({ from: new Date(FIXTURE_FROM - DAY), to: new Date(FIXTURE_TO + 90 * DAY) }, local),
		);
		cells = rows.map((row) => ({
			arrived: instant(row.arrived),
			day: instant(row.day),
			first_ts: instant(row.first_ts),
			events: Number(row.events),
		}));
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it("are indexed by the hour they arrived in and the day they happened, with the earliest", () => {
		const want = new Map<string, LateCell>();
		// The deployment's index: every project's late events, the one sharing the tables too.
		for (const e of [...fixture.events, ...collidingFixture(fixture).events]) {
			const arrived = e.ingested_at ?? e.timestamp + 1000;
			if (arrived - e.timestamp <= LATE_MS) continue;
			const hour = Math.floor(arrived / HOUR) * HOUR;
			const day = Math.floor(e.timestamp / DAY) * DAY;
			const cell = want.get(`${hour}/${day}`) ?? {
				arrived: hour,
				day,
				first_ts: e.timestamp,
				events: 0,
			};
			cell.first_ts = Math.min(cell.first_ts, e.timestamp);
			cell.events++;
			want.set(`${hour}/${day}`, cell);
		}
		const order = (a: LateCell, b: LateCell) => a.arrived - b.arrived || a.day - b.day;
		expect(want.size).toBeGreaterThan(0);
		expect([...cells].sort(order)).toEqual([...want.values()].sort(order));
	});

	// Closed long before many of its events arrived: ending on a day, and inside one.
	const windows = [
		{ from: new Date(FIXTURE_FROM + 4 * DAY), to: new Date(FIXTURE_FROM + 9 * DAY) },
		{
			from: new Date(FIXTURE_FROM + 4 * DAY),
			to: new Date(FIXTURE_FROM + 8 * DAY + 14 * HOUR + 35 * 60_000),
		},
	];

	it.each([
		["ending on a day", 0],
		["ending inside one", 1],
	] as const)(
		"are counted in a window they arrived long after, %s, from every table, as their definitions have them",
		async (_, which) => {
			const window = windows[which] as TimeWindow;
			const lateOnes = fixture.events.filter(
				(e) =>
					e.event === "$pageview" &&
					e.timestamp >= window.from.getTime() &&
					e.timestamp < window.to.getTime() &&
					(e.ingested_at ?? 0) > window.to.getTime() + HOUR,
			);
			expect(lateOnes.length).toBeGreaterThan(0);
			for (const math of ["total", "dau"] as const) {
				const query: TrendQuery = {
					window,
					interval: "day",
					zone: "UTC",
					week_start: "sunday",
					series: [{ event: "$pageview", math }],
				};
				const want = byKey(reference(fixture, query));
				const answer = async (given: BuildOptions) =>
					byKey(readTrend(query, (await engine.run(trendQuery(query, given))).rows));
				// Without the index they are left out.
				expect(await answer({ ...local, source: "raw" })).not.toEqual(want);
				const ways: Array<[BuildOptions, string]> = [
					[{ ...local, source: "raw", late }, "raw"],
					[{ ...local, late }, math === "total" ? "counts" : "rollup"],
					[{ ...local, late, derived: { counts: false } }, "rollup"],
					// The derived table checked only to two hours before the end: raw
					// events after, beside the late ones.
					[
						{
							...local,
							late,
							rollup_until: new Date(Math.floor(window.to.getTime() / HOUR) * HOUR - 2 * HOUR),
						},
						math === "total" ? "counts" : "rollup",
					],
				];
				for (const [given, table] of ways) {
					const plan = trendQuery(query, given);
					expect(
						plan.derived?.map((read) => read.table) ?? ["raw"],
						`${math} from ${table}`,
					).toEqual([table]);
					expect(plan.sql).toMatch(/OR \((e\.)?__ingest_ts >= /);
					expect(await answer(given), `${math} from ${table}`).toEqual(want);
				}
			}
		},
	);

	it("counts each event once where a late range begins inside the lag: from its end on", async () => {
		// An index answering more than it must — every hour from the window's
		// end — holds events the lag reads already, and they count once.
		const wide: LateArrivals = (window, after) => [
			...rangesOf(
				Array.from(
					{ length: 4 },
					(_, i) => Math.floor(window.to.getTime() / HOUR) * HOUR + i * HOUR,
				),
			),
			...late(window, after),
		];
		// Ending five minutes or so after a pageview that arrived half an hour
		// after it happened, after the end and within the lag; and ending on
		// the day after one that did so in its day's last half hour.
		const FIVE = 5 * 60_000;
		const halfLate = fixture.events.filter(
			(e) =>
				e.event === "$pageview" &&
				e.ingested_at === e.timestamp + 30 * 60_000 &&
				e.timestamp > FIXTURE_FROM + 6 * DAY,
		);
		const inside = halfLate.find((e) => (e.timestamp + FIVE) % DAY > HOUR);
		const lastHalfHour = halfLate.find((e) => e.timestamp % DAY >= DAY - 30 * 60_000);
		if (!inside || !lastHalfHour) throw new Error("the fixture has no pageview half an hour late");
		const ends = [
			inside.timestamp - (inside.timestamp % FIVE) + FIVE,
			lastHalfHour.timestamp - (lastHalfHour.timestamp % DAY) + DAY,
		];
		for (const [math, to] of (["total", "dau"] as const).flatMap((m) =>
			ends.map((end) => [m, end] as const),
		)) {
			const window = { from: new Date(FIXTURE_FROM + 4 * DAY), to: new Date(to) };
			const query: TrendQuery = {
				window,
				interval: "day",
				zone: "UTC",
				week_start: "sunday",
				series: [{ event: "$pageview", math }],
			};
			const want = byKey(reference(fixture, query));
			for (const given of [
				{ ...local, source: "raw" as const, late: wide },
				{ ...local, late: wide },
				{ ...local, late: wide, derived: { counts: false } },
				{
					...local,
					late: wide,
					rollup_until: new Date(Math.floor(window.to.getTime() / HOUR) * HOUR - 2 * HOUR),
				},
			]) {
				const plan = trendQuery(query, given);
				expect(
					byKey(readTrend(query, (await engine.run(plan)).rows)),
					`${math} to ${new Date(to).toISOString()}`,
				).toEqual(want);
			}
		}
	});

	it("counts a first time that arrived a month late, from the first-seen table and from every event", async () => {
		const query: TrendQuery = {
			window: windows[0] as TimeWindow,
			interval: "day",
			zone: "UTC",
			week_start: "sunday",
			series: [{ event: "signup", math: "first_time_for_user" }],
		};
		const want = firstTimeReference(fixture, query);
		expect(want.lines[0]?.total).toBeGreaterThan(0);
		const without = trendQuery(query, { ...local, source: "raw" });
		expect(readTrend(query, (await engine.run(without)).rows)).not.toEqual(want);
		const table = trendQuery(query, { ...local, late });
		expect(table.derived?.map((read) => read.table)).toContain("firsts");
		expect(readTrend(query, (await engine.run(table)).rows)).toEqual(want);
		const raw = trendQuery(query, { ...local, source: "raw", late });
		expect(readTrend(query, (await engine.run(raw)).rows)).toEqual(want);
		// The table checked only to a day before the window ends, and events after.
		const split = trendQuery(query, {
			...local,
			late,
			rollup_until: new Date((windows[0] as TimeWindow).to.getTime() - DAY),
		});
		expect(split.sql).toContain("UNION ALL");
		expect(readTrend(query, (await engine.run(split)).rows)).toEqual(want);
	});

	it("reads what arrived within the lag as before, where the index holds nothing for the window", () => {
		const query: TrendQuery = {
			window: windows[0] as TimeWindow,
			interval: "day",
			zone: "UTC",
			week_start: "sunday",
			series: [{ event: "$pageview", math: "total" }],
		};
		const none: LateArrivals = () => [];
		expect(trendQuery(query, { ...local, source: "raw", late: none }).sql).toBe(
			trendQuery(query, { ...local, source: "raw" }).sql,
		);
		expect(trendQuery(query, { ...local, late: none }).sql).toBe(trendQuery(query, local).sql);
	});
});

describe.skipIf(!hasDuckDb())("trends, through DuckDB, against the definitions", () => {
	let dir = "";
	let engine: DuckDbEngine;
	let fixture: Fixture;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "trends-"));
		fixture = makeFixture();
		engine = new DuckDbEngine({ tables: writeFixture(fixture, dir) });
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	const ask = async (query: TrendQuery) => {
		const plan = trendQuery(query, {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
			source: "raw",
		});
		expect(checkDialect(trendQuery(query, { project: "test", source: "raw" }).sql)).toEqual([]);
		const { rows } = await engine.run(plan);
		return readTrend(query, rows);
	};

	const same = async (query: TrendQuery) => {
		const got = await ask(query);
		const want = reference(fixture, query);
		expect(got.periods).toEqual(want.periods);
		const gotLines = byKey(got);
		const wantLines = byKey(want);
		expect([...gotLines.keys()].sort()).toEqual([...wantLines.keys()].sort());
		for (const [key, line] of wantLines) {
			const mine = gotLines.get(key) as TrendLine;
			expect(mine.total, `${key} total`).toBeCloseTo(line.total, 6);
			mine.values.forEach((v, i) =>
				expect(v, `${key} [${i}]`).toBeCloseTo(line.values[i] as number, 6),
			);
		}
		return got;
	};

	const trend = (overrides: Partial<TrendQuery>): TrendQuery => ({
		window: WINDOW,
		interval: "day",
		zone: "UTC",
		week_start: "sunday",
		series: [{ event: "$pageview", math: "total" }],
		...overrides,
	});

	const maths: TrendMath[] = [
		"total",
		"dau",
		"unique_session",
		"avg_count_per_actor",
		"p90_count_per_actor",
		"max_count_per_actor",
	];

	it.each(maths)("counts `%s` per day, and over the window", async (math) => {
		const answer = await same(
			trend({
				series: [
					{ event: "$pageview", math },
					{ event: null, math },
				],
			}),
		);
		expect(answer.lines[0]?.total).toBeGreaterThan(0);
	});

	it.each([
		"total",
		"dau",
		"weekly_active",
		"avg_count_per_actor",
		"unique_session",
	] as TrendMath[])(
		"adds up `%s` period by period for PostHog's cumulative display, each person once for `dau`",
		async (math) => {
			for (const interval of ["day", "week"] as const) {
				const answer = await same(
					trend({
						interval,
						cumulative: true,
						series: [
							{ event: "$pageview", math },
							{ event: null, math, group: "company" },
						],
					}),
				);
				const values = answer.lines[0]?.values ?? [];
				expect(values.every((v, i) => i === 0 || v >= (values[i - 1] ?? 0))).toBe(true);
			}
			await same(
				trend({
					cumulative: true,
					series: [{ event: "$pageview", math }],
					breakdown: {
						parts: [{ property: { type: "event", key: "$browser" } }],
						limit: 2,
						hide_other: false,
					},
				}),
			);
		},
	);

	it("lists who each number counts: as many as the number, for every math that counts actors", async () => {
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		const cases: Array<[string, TrendQuery]> = [
			["dau by day", trend({ series: [{ event: "$pageview", math: "dau" }] })],
			["weekly actives by day", trend({ series: [{ event: null, math: "weekly_active" }] })],
			["a group's dau", trend({ series: [{ event: null, math: "dau", group: "company" }] })],
			[
				"dau broken down",
				trend({
					series: [{ event: "$pageview", math: "dau" }],
					breakdown: {
						parts: [{ property: { type: "event", key: "$browser" } }],
						limit: 2,
						hide_other: false,
					},
				}),
			],
			[
				"dau over the window",
				trend({ interval: "total", series: [{ event: "click", math: "dau" }] }),
			],
			[
				"first times",
				trend({
					window: { from: new Date(FIXTURE_FROM - 4 * 86_400_000), to: new Date(FIXTURE_TO) },
					series: [{ event: "click", math: "first_time_for_user" }],
				}),
			],
		];
		let checked = 0;
		for (const [what, query] of cases) {
			const answer = readTrend(
				query,
				(await engine.run(trendQuery(query, { ...local, source: "raw" }))).rows,
			);
			for (const line of answer.lines) {
				const cells =
					query.interval === "total"
						? [{ value: line.total, period: undefined }]
						: line.values.map((value, period) => ({ value, period }));
				for (const { value, period } of cells) {
					const rows = trendActorRows(
						query,
						{
							series: line.series,
							...(period === undefined ? {} : { period }),
							...(query.breakdown
								? { kind: line.kind, ...(line.bucket === null ? {} : { bucket: line.bucket }) }
								: {}),
						},
						local,
					);
					const plan = actorsPlan(rows, { limit: 10_000 }, local);
					expect(
						checkDialect(
							actorsPlan(
								trendActorRows(query, { series: line.series }, { project: "test" }),
								{ limit: 10 },
								{ project: "test" },
							).sql,
						),
					).toEqual([]);
					const actors = (await engine.run(plan)).rows;
					expect(actors.length, `${what}, period ${period}, ${line.kind}/${line.bucket}`).toBe(
						value,
					);
					checked++;
				}
			}
		}
		expect(checked).toBeGreaterThan(30);
	});

	it("lists who a count counts, each with their events: as many events as the count", async () => {
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		const query = trend({ series: [{ event: "$pageview", math: "total" }] });
		const answer = readTrend(
			query,
			(await engine.run(trendQuery(query, { ...local, source: "raw" }))).rows,
		);
		const values = answer.lines[0]?.values ?? [];
		for (const [period, value] of values.entries()) {
			const plan = actorsPlan(
				trendActorRows(query, { series: 0, period }, local),
				{ limit: 10_000 },
				local,
			);
			const actors = (await engine.run(plan)).rows;
			expect(
				actors.reduce((n, row) => n + Number(row.events), 0),
				`period ${period}`,
			).toBe(value);
			// Most events first, then by actor, as the pages follow them.
			const order = actors.map((row) => [Number(row.events), String(row.actor)] as const);
			expect(order).toEqual([...order].sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1)));
		}
	});

	it("lists each actor's events in a session, as PostHog's matching events: those the cell counts, a first time's first", async () => {
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		const DAY = 86_400_000;
		type Event = (typeof fixture.events)[number];
		// An event as a row lists it: its id, stored twice now and then with another session, its session and window.
		const keyOf = (e: Event) => {
			const window = e.properties.$window_id;
			return `${e.event_id} ${e.session_id} ${typeof window === "string" ? window : null}`;
		};
		const personOf = (key: string) => fixture.overrides.get(key) ?? key;
		const sessioned = (event: Event) => event.session_id !== null && event.session_id !== "";
		/**
		 * The events of each actor a day counts, in a session: of `event` (any
		 * where null), from `back` days before it, as PostHog's actors query
		 * reads an active math's, and never before the window.
		 */
		const counted =
			(
				query: TrendQuery,
				event: string | null,
				actor: (e: Event) => string | undefined,
				back = 0,
			) =>
			(period: number) => {
				const start = trendPeriods(query)[period] as number;
				const from = back > 0 ? start - back * DAY : Math.max(start, query.window.from.getTime());
				const out = new Map<string, Set<string>>();
				for (const e of fixture.events) {
					if (event !== null && e.event !== event) continue;
					if (e.timestamp < from || e.timestamp >= start + DAY) continue;
					if (e.timestamp >= query.window.to.getTime() || !sessioned(e)) continue;
					const who = actor(e);
					if (who === undefined) continue;
					out.set(who, (out.get(who) ?? new Set()).add(keyOf(e)));
				}
				return out;
			};
		const person = (e: Event) => personOf(e.person_key);
		const total = trend({ series: [{ event: "$pageview", math: "total" }] });
		const dau = trend({ series: [{ event: "click", math: "dau" }] });
		const weekly = trend({ series: [{ event: null, math: "weekly_active" }] });
		const group = trend({ series: [{ event: null, math: "dau", group: "company" }] });
		// A first time's one event: the person's first of the name ever, where it falls in the day.
		const firsts = trend({
			window: { from: new Date(FIXTURE_FROM - 4 * DAY), to: new Date(FIXTURE_TO) },
			series: [{ event: "click", math: "first_time_for_user" }],
		});
		const firstOf = new Map<string, Event>();
		for (const e of fixture.events) {
			if (e.event !== "click") continue;
			const was = firstOf.get(person(e));
			if (
				!was ||
				e.timestamp < was.timestamp ||
				(e.timestamp === was.timestamp && e.event_id < was.event_id)
			)
				firstOf.set(person(e), e);
		}
		const firstIn = (period: number) => {
			const start = trendPeriods(firsts)[period] as number;
			const out = new Map<string, Set<string>>();
			for (const [who, e] of firstOf) {
				if (e.timestamp < Math.max(start, firsts.window.from.getTime())) continue;
				if (e.timestamp >= start + DAY || !sessioned(e)) continue;
				out.set(who, new Set([keyOf(e)]));
			}
			return out;
		};
		const cases: Array<[string, TrendQuery, (period: number) => Map<string, Set<string>>]> = [
			["a count", total, counted(total, "$pageview", person)],
			["dau", dau, counted(dau, "click", person)],
			["weekly actives", weekly, counted(weekly, null, person, 6)],
			// An empty key is no group, as PostHog leaves empty groups out.
			["a group's dau", group, counted(group, null, (e) => e.groups?.company || undefined)],
			["first times", firsts, firstIn],
		];
		let checked = 0;
		for (const [what, query, want] of cases) {
			for (let period = 0; period < trendPeriods(query).length; period++) {
				const cell = { series: 0, period };
				const plain = (
					await engine.run(actorsPlan(trendActorRows(query, cell, local), { limit: 10_000 }, local))
				).rows;
				const expected = want(period);
				// The same page, with each actor's events gathered as they are counted.
				const rows = (
					await engine.run(
						actorsPlan(
							trendActorRows(query, { ...cell, matched: true }, local),
							{ limit: 10_000 },
							local,
						),
					)
				).rows;
				const counts = (page: typeof rows) =>
					page.map((row) => [String(row.actor), Number(row.events)] as const);
				expect(counts(rows), `${what}, period ${period}: who, and how many`).toEqual(counts(plain));
				const got = new Map<string, Set<string>>();
				let events = 0;
				for (const row of rows) {
					const listed = matchedEvents(row);
					// Latest first.
					const times = listed.map((event) => event.at);
					expect(times).toEqual([...times].sort((a, b) => b - a));
					for (const event of listed) {
						const key = `${event.uuid} ${event.session} ${event.window}`;
						const actor = String(row.actor);
						got.set(actor, (got.get(actor) ?? new Set()).add(key));
					}
					events += listed.length;
				}
				// The latest 100 an actor, where there are more.
				for (const [actor, ids] of expected) {
					if (ids.size > MATCHED_EVENTS) {
						expect(got.get(actor)?.size).toBe(MATCHED_EVENTS);
						expected.set(actor, got.get(actor) as Set<string>);
					}
				}
				const sorted = (map: Map<string, Set<string>>) =>
					[...map].map(([actor, ids]) => [actor, [...ids].sort()] as const).sort();
				expect(sorted(got), `${what}, period ${period}`).toEqual(sorted(expected));
				checked += events;
			}
		}
		expect(checked).toBeGreaterThan(100);
	});

	it.each(["sum", "avg", "min", "max", "median", "p75", "p99"] as TrendMath[])(
		"takes `%s` of a property's numbers, skipping what is not one",
		async (math) => {
			await same(
				trend({ series: [{ event: null, math, property: { type: "event", key: "price" } }] }),
			);
		},
	);

	it("filters and breaks down by a group's properties, as the group is now", async () => {
		const industry = { type: "group" as const, group_type: "company", key: "industry" };
		const filters: FilterNode[] = [
			{ ...industry, operator: "exact", value: ["finance"] },
			// A negative operator holds for an event in no group, as PostHog's test has it.
			{ ...industry, operator: "is_not", value: ["technology"] },
			{ ...industry, operator: "is_not_set" },
			{ type: "group", group_type: "company", key: "seats", operator: "gt", value: 6 },
			{
				type: "group",
				group_type: "company",
				key: "$group_key",
				operator: "exact",
				value: ["c1", "c4"],
			},
			{
				all: [
					{ type: "group", group_type: "team", key: "size", operator: "exact", value: ["small"] },
					{ ...industry, operator: "icontains", value: ["TECH"] },
				],
			},
		];
		const sizes: number[] = [];
		for (const filter of filters) {
			const got = await same(trend({ interval: "total", filters: filter }));
			sizes.push(got.lines[0]?.total ?? 0);
		}
		expect(sizes.every((n) => n > 0)).toBe(true);
		for (const property of [
			industry,
			{ type: "group" as const, group_type: "team", key: "size" },
		]) {
			await same(
				trend({
					series: [
						{ event: "$pageview", math: "total" },
						{ event: "click", math: "dau" },
					],
					breakdown: { parts: [{ property }], limit: 3, hide_other: false },
				}),
			);
		}
	});

	it.each([
		"dau",
		"weekly_active",
		"monthly_active",
		"avg_count_per_actor",
		"max_count_per_actor",
	] as const)("counts groups with %s, events in none left out", async (math) => {
		for (const group of ["company", "team"]) {
			const daily = await same(trend({ series: [{ event: null, math, group }] }));
			expect(daily.lines[0]?.values.some((v) => v > 0)).toBe(true);
			await same(trend({ interval: "week", series: [{ event: "$pageview", math, group }] }));
		}
	});

	it("counts a group's first time, from every event", async () => {
		const chrome: FilterNode = {
			type: "event",
			key: "$browser",
			operator: "exact",
			value: ["Chrome"],
		};
		for (const [math, filters] of [
			["first_time_for_user", undefined],
			["first_matching_event_for_user", chrome],
		] as const) {
			// From before the events begin: the few groups' firsts all fall in their first days.
			const query = trend({
				window: { from: new Date(FIXTURE_FROM - 4 * 86_400_000), to: new Date(FIXTURE_TO) },
				series: [{ event: "click", math, group: "company", ...(filters ? { filters } : {}) }],
			});
			const plan = trendQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
			});
			// The first-seen table keeps persons' firsts only.
			expect(plan.derived).toBeUndefined();
			const got = readTrend(query, (await engine.run(plan)).rows);
			expect(got, math).toEqual(firstTimeReference(fixture, query));
			expect(got.lines[0]?.total, math).toBeGreaterThan(0);
		}
	});

	it("counts each event once when asked to", async () => {
		const plain = await same(trend({ series: [{ event: null, math: "total" }] }));
		const once = await same(trend({ series: [{ event: null, math: "total" }], dedupe: true }));
		expect(once.lines[0]?.total).toBeLessThan(plain.lines[0]?.total as number);
	});

	it.each([
		["UTC", "day"],
		["America/New_York", "day"],
		["Europe/Berlin", "week"],
		["Asia/Kolkata", "hour"],
		["Australia/Adelaide", "month"],
		["America/New_York", "total"],
	] as const)("cuts periods in %s by the %s", async (zone, interval) => {
		const window =
			interval === "hour"
				? { from: new Date("2026-10-31T18:30:00Z"), to: new Date("2026-11-02T06:30:00Z") }
				: WINDOW;
		await same(
			trend({
				zone,
				interval,
				window,
				series: [
					{ event: null, math: "dau" },
					{ event: "click", math: "total" },
				],
			}),
		);
	});

	it("starts weeks on Monday when told to", async () => {
		const sunday = await same(trend({ interval: "week", zone: "America/New_York" }));
		const monday = await same(
			trend({ interval: "week", zone: "America/New_York", week_start: "monday" }),
		);
		expect(sunday.periods[0]).not.toBe(monday.periods[0]);
	});

	it.each([
		["weekly_active", "day", "UTC"],
		["weekly_active", "day", "America/New_York"],
		["monthly_active", "day", "Europe/Berlin"],
		["monthly_active", "week", "UTC"],
		["weekly_active", "hour", "UTC"],
		["weekly_active", "total", "UTC"],
		["weekly_active", "week", "UTC"],
	] as const)("counts `%s` by the %s in %s", async (math, interval, zone) => {
		const window =
			interval === "hour"
				? { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-02T12:00:00Z") }
				: WINDOW;
		await same(trend({ interval, zone, window, series: [{ event: null, math }] }));
	});

	const filters: Array<[string, FilterNode]> = [
		[
			"exact, one of several",
			{ type: "event", key: "$browser", operator: "exact", value: ["Chrome", "Safari"] },
		],
		[
			"is_not, which a missing property passes",
			{ type: "event", key: "$browser", operator: "is_not", value: ["Chrome"] },
		],
		[
			"icontains, literally",
			{ type: "event", key: "note", operator: "icontains", value: ["50%_"] },
		],
		["not_icontains", { type: "event", key: "note", operator: "not_icontains", value: ["hello"] }],
		[
			"starts_with",
			{ type: "event", key: "$current_url", operator: "starts_with", value: ["HTTPS://EX.COM/B"] },
		],
		[
			"not_ends_with",
			{ type: "event", key: "$current_url", operator: "not_ends_with", value: ["/docs"] },
		],
		["regex", { type: "event", key: "$browser", operator: "regex", value: ["^(Ch|Sa)"] }],
		["not_regex", { type: "event", key: "$browser", operator: "not_regex", value: ["e$"] }],
		[
			"icontains, any of several",
			{ type: "event", key: "note", operator: "icontains", value: ["world", "THERE"] },
		],
		[
			"not_starts_with, none of several",
			{
				type: "event",
				key: "$current_url",
				operator: "not_starts_with",
				value: ["https://ex.com/p", "https://ex.com/d"],
			},
		],
		[
			"not_regex, none of several",
			{ type: "event", key: "$browser", operator: "not_regex", value: ["^Ch", "^Sa"] },
		],
		[
			"semver_gte, only what is a version",
			{ type: "event", key: "app_version", operator: "semver_gte", value: ["1", "2", "3"] },
		],
		[
			"semver_neq, which a missing version does not pass",
			{ type: "event", key: "app_version", operator: "semver_neq", value: ["1", "2", "3"] },
		],
		[
			"semver_caret",
			{
				type: "event",
				key: "app_version",
				operator: "semver_caret",
				value: [
					["1", "2", "0"],
					["2", "0", "0"],
				],
			},
		],
		["gt, as a number", { type: "event", key: "price", operator: "gt", value: 9 }],
		["lte", { type: "event", key: "price", operator: "lte", value: 50.5 }],
		["between", { type: "event", key: "price", operator: "between", value: [10, 40] }],
		["not_between", { type: "event", key: "price", operator: "not_between", value: [10, 40] }],
		["is_set, an empty string included", { type: "event", key: "client", operator: "is_set" }],
		["is_not_set, a null included", { type: "event", key: "client", operator: "is_not_set" }],
		[
			"is_set, of a property in a column of its own: an empty string is not kept",
			{ type: "event", key: "$browser", operator: "is_set" },
		],
		[
			"exact, of the same in the JSON",
			{ type: "event", key: "client", operator: "exact", value: ["Chrome"] },
		],
		[
			"exact on a boolean, as text",
			{ type: "event", key: "paid", operator: "exact", value: ["true"] },
		],
		[
			"is_date_before",
			{
				type: "event",
				key: "signed_up_at",
				operator: "is_date_before",
				value: Date.parse("2026-10-25T00:00:00Z"),
			},
		],
		[
			"is_date_after",
			{
				type: "event",
				key: "signed_up_at",
				operator: "is_date_after",
				value: Date.parse("2026-10-25T00:00:00Z"),
			},
		],
		[
			"a person property, at the event",
			{ type: "person", key: "plan", operator: "exact", value: ["pro"] },
		],
		[
			"any of a group",
			{
				any: [
					{ type: "event", key: "$browser", operator: "exact", value: ["Firefox"] },
					{ type: "person", key: "plan", operator: "is_not", value: ["free"] },
				],
			},
		],
		[
			"all of a group within any",
			{
				any: [
					{
						all: [
							{ type: "event", key: "price", operator: "gte", value: 1 },
							{ type: "event", key: "paid", operator: "is_set" },
						],
					},
					{ type: "event", key: "note", operator: "exact", value: ["hello"] },
				],
			},
		],
	];

	it.each(filters)("filters: %s", async (_, filter) => {
		await same(
			trend({
				filters: filter,
				series: [
					{ event: null, math: "total" },
					{ event: "click", math: "dau" },
				],
			}),
		);
	});

	it("reads a person property as the person is now, when asked", async () => {
		// Only people as they are now have `seats`: no event's snapshot does.
		const filter: FilterNode = { type: "person", key: "seats", operator: "gte", value: 0 };
		const atEvent = await same(trend({ filters: filter, series: [{ event: null, math: "dau" }] }));
		const now = await same(
			trend({
				filters: filter,
				person_properties: "current",
				series: [{ event: null, math: "dau" }],
			}),
		);
		expect(atEvent.lines[0]?.total).toBe(0);
		expect(now.lines[0]?.total).toBeGreaterThan(0);
		await same(
			trend({
				filters: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
				person_properties: "current",
				series: [{ event: null, math: "dau" }],
			}),
		);
	});

	it("filters on a cohort's people now: by properties, by what they did, and by hand", async () => {
		const DAY = 86_400_000;
		const pro: FilterNode = {
			type: "cohort",
			not_in: false,
			plan: {
				conditions: {
					person: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
					negated: false,
				},
			},
		};
		const buyers: FilterNode = {
			type: "cohort",
			not_in: true,
			plan: {
				conditions: {
					behaviour: {
						kind: "performed",
						event: "purchase",
						window: { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_FROM + 7 * DAY) },
						count: { operator: "gte", value: 2 },
					},
					negated: false,
				},
			},
		};
		const listed: FilterNode = {
			type: "cohort",
			not_in: false,
			plan: { static: [...fixture.overrides.keys()].slice(0, 5) },
		};
		for (const filters of [pro, buyers, listed, { any: [pro, listed] } as FilterNode]) {
			await same(
				trend({
					filters,
					series: [
						{ event: null, math: "total" },
						{ event: "click", math: "dau" },
					],
				}),
			);
		}
		// On a series, broken down, and in a first-time series, which read their rows twice.
		await same(
			trend({
				series: [{ event: "$pageview", math: "total", filters: pro }],
				breakdown: {
					parts: [{ property: { type: "event", key: "$browser" } }],
					limit: 3,
					hide_other: false,
				},
			}),
		);
		// A first-time series, from every event, the first-seen table, and it with a tail.
		await firstTimes(
			trend({ series: [{ event: "signup", math: "first_time_for_user", filters: buyers }] }),
		);
		// With the question's own filters, only every event answers it.
		const matching = trend({
			filters: pro,
			series: [{ event: "click", math: "first_matching_event_for_user", filters: listed }],
		});
		const raw = trendQuery(matching, {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
			source: "raw",
		});
		expect(checkDialect(trendQuery(matching, { project: "test", source: "raw" }).sql)).toEqual([]);
		expect(readTrend(matching, (await engine.run(raw)).rows)).toEqual(
			firstTimeReference(fixture, matching),
		);
	});

	it("takes a series' own filters on top of the question's", async () => {
		await same(
			trend({
				filters: { type: "event", key: "$browser", operator: "is_set" },
				series: [
					{
						event: "$pageview",
						math: "total",
						filters: { type: "event", key: "paid", operator: "exact", value: ["false"] },
					},
					{ event: "$pageview", math: "total" },
				],
			}),
		);
	});

	it.each([
		["total", 3, false],
		["dau", 2, false],
		["dau", 2, true],
		["weekly_active", 3, false],
		["avg_count_per_actor", 2, false],
		["median", 2, false],
	] as const)(
		"breaks `%s` down, keeping %d values (hiding other: %s)",
		async (math, limit, hide_other) => {
			const answer = await same(
				trend({
					breakdown: {
						parts: [{ property: { type: "event", key: "$browser" } }],
						limit,
						hide_other,
					},
					series: [
						{
							event: null,
							math,
							...(math === "median" ? { property: { type: "event", key: "price" } } : {}),
						},
					],
				}),
			);
			expect(answer.lines.filter((line) => line.kind === 0)).toHaveLength(limit);
			expect(answer.lines.some((line) => line.kind === 1)).toBe(true);
			expect(answer.lines.some((line) => line.kind === 2)).toBe(!hide_other);
		},
	);

	it.each([
		["total", 4],
		["dau", 3],
		["avg_count_per_actor", 2],
	] as const)(
		"breaks `%s` down by several properties at once, keeping %d values",
		async (math, limit) => {
			const answer = await same(
				trend({
					breakdown: {
						parts: [
							{ property: { type: "event", key: "$browser" } },
							{ property: { type: "person", key: "plan" } },
							{ property: { type: "event", key: "app_version" } },
						],
						limit,
						hide_other: false,
					},
					series: [{ event: null, math }],
				}),
			);
			// Values with a part that has none, after those whose every part has one.
			const kept = answer.lines.filter((line) => line.kind === 0);
			expect(kept).toHaveLength(limit);
			expect(answer.lines.some((line) => line.kind === 2)).toBe(true);
		},
	);

	it("breaks down by two properties with values that have parts with none", async () => {
		const answer = await same(
			trend({
				breakdown: {
					parts: [
						{ property: { type: "event", key: "note" } },
						{ property: { type: "event", key: "$current_url" }, normalize_url: true },
					],
					limit: 25,
					hide_other: false,
				},
				series: [{ event: null, math: "total" }],
			}),
		);
		expect(answer.lines.some((line) => line.kind === 0 && line.bucket?.includes("\u001e"))).toBe(
			true,
		);
	});

	it.each([
		["total", 10],
		["dau", 3],
		["sum", 4],
	] as const)(
		"bins `%s` by a number into %d bins, as PostHog's histogram does",
		async (math, bins) => {
			const answer = await same(
				trend({
					breakdown: {
						parts: [{ property: { type: "event", key: "price" }, bins }],
						limit: 25,
						hide_other: false,
					},
					series: [
						{
							event: null,
							math,
							...(math === "sum" ? { property: { type: "event", key: "price" } } : {}),
						},
					],
				}),
			);
			expect(answer.lines.filter((line) => line.kind === 0).length).toBeGreaterThan(1);
			expect(
				answer.lines.every((line) => line.kind !== 0 || /^\[.+,.+\]$/.test(line.bucket ?? "")),
			).toBe(true);
		},
	);

	it("bins one part of several, and keeps a limit", async () => {
		await same(
			trend({
				breakdown: {
					parts: [
						{ property: { type: "event", key: "$browser" } },
						{ property: { type: "event", key: "price" }, bins: 3 },
					],
					limit: 5,
					hide_other: false,
				},
				series: [{ event: null, math: "total" }],
			}),
		);
	});

	it.each(["total", "dau", "weekly_active", "median"] as const)(
		"breaks `%s` down by cohorts, each event in each its person is in, and everyone",
		async (math) => {
			const pro: CohortPlan = {
				conditions: {
					person: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
					negated: false,
				},
			};
			const did: CohortPlan = {
				conditions: {
					behaviour: { kind: "performed", event: "purchase", window: WINDOW },
					negated: false,
				},
			};
			const answer = await same(
				trend({
					breakdown: {
						parts: [],
						cohorts: [
							{ key: "1", plan: pro },
							{ key: "2", plan: did },
							{ key: "all", plan: null },
						],
						limit: 1,
						hide_other: false,
					},
					series: [
						{
							event: null,
							math,
							...(math === "median" ? { property: { type: "event", key: "price" } } : {}),
						},
					],
				}),
			);
			// Every cohort's line, whatever the limit.
			expect(answer.lines.map((line) => line.bucket).sort()).toEqual(["1", "2", "all"]);
		},
	);

	it("normalizes a URL as PostHog's `normalize_url` does", async () => {
		await same(
			trend({
				breakdown: {
					parts: [{ property: { type: "event", key: "$current_url" }, normalize_url: true }],
					limit: 10,
					hide_other: false,
				},
				series: [{ event: null, math: "total" }],
			}),
		);
	});

	it("breaks down by a person property, and by a promoted one", async () => {
		await same(
			trend({
				breakdown: {
					parts: [{ property: { type: "person", key: "plan" } }],
					limit: 5,
					hide_other: false,
				},
				series: [{ event: null, math: "dau" }],
			}),
		);
		await same(
			trend({
				person_properties: "current",
				breakdown: {
					parts: [{ property: { type: "person", key: "plan" } }],
					limit: 5,
					hide_other: false,
				},
				series: [{ event: null, math: "dau" }],
			}),
		);
		await same(
			trend({
				breakdown: {
					parts: [{ property: { type: "event", key: "$current_url" } }],
					limit: 2,
					hide_other: false,
				},
				series: [{ event: null, math: "total" }],
			}),
		);
	});

	it.each([
		["total", "day"],
		["dau", "week"],
		["dau", "month"],
		["weekly_active", "day"],
		["monthly_active", "week"],
		["avg_count_per_actor", "day"],
		["total", "total"],
		["weekly_active", "total"],
	] as const)(
		"answers `%s` by the %s from the rollup, exactly as from events",
		async (math, interval) => {
			const query = trend({
				interval,
				series: [
					{ event: "$pageview", math },
					{ event: null, math },
				],
			});
			const raw = trendQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
				source: "raw",
			});
			const rolled = trendQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
				derived: { counts: false },
			});
			expect(rolled.source).toBe("rollup");
			expect(rolled.sql).toContain("person_event_daily");
			expect(
				checkDialect(trendQuery(query, { project: "test", derived: { counts: false } }).sql),
			).toEqual([]);
			const fromRaw = readTrend(query, (await engine.run(raw)).rows);
			const fromRollup = readTrend(query, (await engine.run(rolled)).rows);
			expect(fromRollup).toEqual(fromRaw);
			expect(fromRaw).toEqual(reference(fixture, query));
		},
	);

	it("reads events, not the rollup, for what the rollup cannot answer", () => {
		const local = {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
			derived: { counts: false },
		} as const;
		for (const query of [
			trend({ zone: "Europe/Berlin" }),
			trend({
				interval: "hour",
				window: { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-02T00:00:00Z") },
			}),
			trend({ filters: { type: "event", key: "paid", operator: "is_set" } }),
			trend({
				breakdown: {
					parts: [{ property: { type: "event", key: "$browser" } }],
					limit: 3,
					hide_other: false,
				},
			}),
			trend({ series: [{ event: null, math: "unique_session" }] }),
			trend({ series: [{ event: null, math: "total" }], dedupe: true }),
			trend({ window: { from: new Date("2026-10-20T06:00:00Z"), to: WINDOW.to } }),
		]) {
			expect(trendQuery(query, local).source).toBe("raw");
		}
	});

	it("answers a window ending inside a day from the rollup, up to its last hour, and events after", async () => {
		const window = { from: new Date(FIXTURE_FROM), to: new Date("2026-11-03T14:37:00Z") };
		for (const [math, interval] of [
			["total", "day"],
			["dau", "day"],
			["weekly_active", "day"],
			["avg_count_per_actor", "total"],
		] as const) {
			const query = trend({
				window,
				interval,
				series: [
					{ event: "$pageview", math },
					{ event: null, math },
				],
			});
			const rolled = trendQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
			});
			expect(rolled.source, math).toBe("rollup");
			// The rollup answers arrivals before 14:00, raw events those after.
			expect(rolled.sql).toContain("slice < TIMESTAMP '2026-11-03 14:00:00.000'");
			expect(rolled.sql).toContain("ingested_at >= TIMESTAMP '2026-11-03 14:00:00.000'");
			const fromRollup = readTrend(query, (await engine.run(rolled)).rows);
			const raw = trendQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
				source: "raw",
			});
			expect(fromRollup, math).toEqual(readTrend(query, (await engine.run(raw)).rows));
			expect(fromRollup, math).toEqual(reference(fixture, query));
			// Checked only to an earlier hour: the rollup answers that far.
			const until = trendQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
				rollup_until: new Date("2026-11-01T06:00:00Z"),
			});
			expect(until.sql).toContain("slice < TIMESTAMP '2026-11-01 06:00:00.000'");
			expect(readTrend(query, (await engine.run(until)).rows), math).toEqual(fromRollup);
		}
	});

	it("reads events throughout a window too short for the rollup to hold any of", async () => {
		const query = trend({
			window: { from: new Date("2026-11-03T00:00:00Z"), to: new Date("2026-11-03T00:40:00Z") },
			interval: "total",
		});
		const rolled = trendQuery(query, {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
		});
		expect(readTrend(query, (await engine.run(rolled)).rows)).toEqual(reference(fixture, query));
	});

	it.each([
		["dau", "day", "America/New_York"],
		["dau", "week", "Europe/Berlin"],
		["dau", "month", "Asia/Kolkata"],
		["dau", "total", "Australia/Adelaide"],
		["weekly_active", "day", "America/New_York"],
		["monthly_active", "week", "Europe/Berlin"],
		["weekly_active", "total", "Asia/Kolkata"],
	] as const)(
		"counts `%s` by the %s in %s from the rollup, each row's first and last events placing its person",
		async (math, interval, zone) => {
			const z = Zone.of(zone);
			const window = {
				from: new Date(z.startOf(FIXTURE_FROM + 86_400_000, "day", "sunday")),
				to: new Date(z.startOf(FIXTURE_TO - 86_400_000, "day", "sunday")),
			};
			const query = trend({
				zone,
				interval,
				window,
				series: [
					{ event: "$pageview", math },
					{ event: null, math },
				],
			});
			const rolled = trendQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
			});
			expect(rolled.source).toBe("rollup");
			expect(checkDialect(trendQuery(query, { project: "test" }).sql)).toEqual([]);
			const fromRollup = readTrend(query, (await engine.run(rolled)).rows);
			const raw = trendQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
				source: "raw",
			});
			expect(fromRollup).toEqual(readTrend(query, (await engine.run(raw)).rows));
			expect(fromRollup).toEqual(reference(fixture, query));
		},
	);

	it("counts events in another zone from events, not the rollup: a UTC day's cannot be divided", () => {
		for (const math of ["total", "avg_count_per_actor"] as const) {
			const query = trend({ zone: "America/New_York", series: [{ event: null, math }] });
			const given = {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
				derived: { counts: false },
			} as const;
			expect(trendQuery(query, given).source).toBe("raw");
		}
	});

	it.each([
		["day", "UTC"],
		["hour", "Asia/Kolkata"],
		["week", "America/New_York"],
		["month", "Australia/Adelaide"],
		["total", "Europe/Berlin"],
	] as const)(
		"counts events by the %s in %s from the count table, exactly as from events",
		async (interval, zone) => {
			const z = Zone.of(zone);
			const window =
				interval === "hour"
					? { from: new Date("2026-10-31T18:30:00Z"), to: new Date("2026-11-02T06:30:00Z") }
					: {
							from: new Date(z.startOf(FIXTURE_FROM + 86_400_000, "day", "sunday")),
							to: new Date(z.startOf(FIXTURE_TO - 86_400_000, "day", "sunday")),
						};
			const query = trend({
				zone,
				interval,
				window,
				series: [
					{ event: "$pageview", math: "total" },
					{ event: null, math: "total" },
				],
			});
			const counted = trendQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
			});
			expect(counted.derived?.map((read) => read.table)).toEqual(["counts"]);
			expect(checkDialect(trendQuery(query, { project: "test" }).sql)).toEqual([]);
			const fromCounts = readTrend(query, (await engine.run(counted)).rows);
			expect(fromCounts).toEqual(reference(fixture, query));
			// Checked only to an earlier hour: raw events after it.
			const until = trendQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
				rollup_until: new Date("2026-11-01T06:00:00Z"),
			});
			expect(until.sql).toContain("ingested_at >= TIMESTAMP '2026-11-01 06:00:00.000'");
			expect(readTrend(query, (await engine.run(until)).rows)).toEqual(fromCounts);
		},
	);

	/** A first-time trend from every event, from the first-seen table, and from it with a tail. */
	const firstTimes = async (query: TrendQuery) => {
		const want = firstTimeReference(fixture, query);
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		const raw = trendQuery(query, { ...local, source: "raw" });
		expect(raw.source).toBe("raw");
		expect(checkDialect(trendQuery(query, { project: "test", source: "raw" }).sql)).toEqual([]);
		expect(readTrend(query, (await engine.run(raw)).rows)).toEqual(want);
		const table = trendQuery(query, local);
		expect(table.derived?.map((read) => read.table)).toContain("firsts");
		expect(checkDialect(trendQuery(query, { project: "test" }).sql)).toEqual([]);
		expect(readTrend(query, (await engine.run(table)).rows)).toEqual(want);
		// Checked only to an earlier hour: events that arrived since, too.
		const until = trendQuery(query, { ...local, rollup_until: new Date("2026-10-27T13:00:00Z") });
		expect(until.sql).toContain("ingested_at >= TIMESTAMP '2026-10-27 13:00:00.000'");
		expect(
			checkDialect(
				trendQuery(query, { project: "test", rollup_until: new Date("2026-10-27T13:00:00Z") }).sql,
			),
		).toEqual([]);
		expect(readTrend(query, (await engine.run(until)).rows)).toEqual(want);
		return want;
	};

	it.each([
		["day", "UTC"],
		["week", "America/New_York"],
		["hour", "Asia/Kolkata"],
		["total", "Europe/Berlin"],
	] as const)(
		"counts `first_time_for_user` by the %s in %s: a person where their first ever falls",
		async (interval, zone) => {
			const window =
				interval === "hour"
					? { from: new Date("2026-10-27T00:30:00Z"), to: new Date("2026-10-28T06:30:00Z") }
					: WINDOW;
			const want = await firstTimes(
				trend({
					interval,
					zone,
					window,
					series: [
						{ event: "purchase", math: "first_time_for_user" },
						{ event: null, math: "first_time_for_user" },
					],
				}),
			);
			expect(want.lines[0]?.total).toBeGreaterThan(0);
		},
	);

	it("counts a first-time person only when their first ever event passes the filters", async () => {
		const plain = await firstTimes(
			trend({ series: [{ event: "click", math: "first_time_for_user" }] }),
		);
		const filtered = await firstTimes(
			trend({
				filters: { type: "event", key: "$browser", operator: "exact", value: ["Chrome"] },
				series: [
					{
						event: "click",
						math: "first_time_for_user",
						filters: { type: "person", key: "plan", operator: "is_not", value: ["free"] },
					},
				],
			}),
		);
		expect(filtered.lines[0]?.total).toBeGreaterThan(0);
		expect(filtered.lines[0]?.total).toBeLessThan(plain.lines[0]?.total as number);
		await firstTimes(
			trend({
				person_properties: "current",
				filters: { type: "person", key: "seats", operator: "gte", value: 3 },
				series: [{ event: "click", math: "first_time_for_user" }],
			}),
		);
	});

	it("counts `first_matching_event_for_user` at the first event that passes, from every event", async () => {
		const filters: FilterNode = {
			type: "event",
			key: "$browser",
			operator: "exact",
			value: ["Chrome", "Safari"],
		};
		const query = (math: TrendMath): TrendQuery =>
			trend({
				filters,
				breakdown: {
					parts: [{ property: { type: "event", key: "$browser" } }],
					limit: 5,
					hide_other: false,
				},
				series: [
					{ event: "click", math, filters: { type: "event", key: "paid", operator: "is_set" } },
				],
			});
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		const matching = query("first_matching_event_for_user");
		const plan = trendQuery(matching, local);
		// Which events count is the filters', which only events hold.
		expect(plan.derived).toBeUndefined();
		expect(checkDialect(trendQuery(matching, { project: "test" }).sql)).toEqual([]);
		const got = readTrend(matching, (await engine.run(plan)).rows);
		expect(got).toEqual(firstTimeReference(fixture, matching));
		// More people have a first click that passes than a first click that does.
		const first = await firstTimes(query("first_time_for_user"));
		const total = (answer: TrendAnswer) => answer.lines.reduce((n, line) => n + line.total, 0);
		expect(total(got)).toBeGreaterThan(total(first));
		// With no filters, the two are one math, and the first-seen table answers.
		const plain = trend({ series: [{ event: "click", math: "first_matching_event_for_user" }] });
		expect(trendQuery(plain, local).derived?.map((read) => read.table)).toEqual(["firsts"]);
		expect(readTrend(plain, (await engine.run(trendQuery(plain, local))).rows)).toEqual(
			firstTimeReference(
				fixture,
				trend({ series: [{ event: "click", math: "first_time_for_user" }] }),
			),
		);
	});

	it("counts an action's first time at a person's first event that is the action, as PostHog's", async () => {
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		const action: FilterNode = {
			type: "action",
			action: { id: 1, steps: [{ event: "click" }, { event: "purchase" }] },
		};
		const paid: FilterNode = { type: "event", key: "paid", operator: "is_set" };
		for (const math of ["first_time_for_user", "first_matching_event_for_user"] as const) {
			const query = trend({
				series: [{ event: null, math, filters: { all: [action, paid] } }],
			});
			const plan = trendQuery(query, local);
			// Only the events can say which were the action: the first-seen table does not answer.
			expect(plan.derived).toBeUndefined();
			expect(plan.scans?.some((scan) => scan.names?.join() === "click,purchase")).toBe(true);
			expect(checkDialect(trendQuery(query, { project: "test" }).sql)).toEqual([]);
			const got = readTrend(query, (await engine.run(plan)).rows);
			expect(got, math).toEqual(firstTimeReference(fixture, query));
			expect(got.lines[0]?.total, math).toBeGreaterThan(0);
		}
		// Of every event, the first is rarely a click or a purchase that was paid.
		const ofAll = trend({ series: [{ event: null, math: "first_time_for_user", filters: paid }] });
		const total = (query: TrendQuery) =>
			firstTimeReference(fixture, query).lines.reduce((n, line) => n + line.total, 0);
		expect(
			total(
				trend({
					series: [{ event: null, math: "first_time_for_user", filters: { all: [action, paid] } }],
				}),
			),
		).not.toBe(total(ofAll));
	});

	it("breaks `first_time_for_user` down by the first event's value", async () => {
		const answer = await firstTimes(
			trend({
				breakdown: {
					parts: [{ property: { type: "event", key: "$browser" } }],
					limit: 2,
					hide_other: false,
				},
				series: [{ event: "$pageview", math: "first_time_for_user" }],
			}),
		);
		expect(answer.lines.map((line) => line.kind)).toEqual([0, 0, 1, 2]);
	});
});

// ---------------------------------------------------------------------------
// PostHog's own group cases (`test_trends.py`), event for event: `$group_N`
// as the type that index names, as Plovent's events carry `$groups`.

describe.skipIf(!hasDuckDb())("groups, as PostHog's trends test them", () => {
	const RAW: BuildOptions = {
		project: "test",
		catalog: LOCAL_CATALOG,
		dialect: "duckdb",
		source: "raw",
	};
	const answer = async (events: Made[], groups: MadeGroup[], query: TrendQuery) => {
		const { engine, done } = madeEngine(events, groups);
		try {
			return readTrend(query, (await engine.run(trendQuery(query, RAW))).rows);
		} finally {
			done();
		}
	};
	const trendOf = (from: string, to: string, overrides: Partial<TrendQuery>): TrendQuery => ({
		window: { from: new Date(from), to: new Date(to) },
		interval: "day",
		zone: "UTC",
		week_start: "sunday",
		series: [{ event: "sign up", math: "total" }],
		...overrides,
	});
	/** Each line's breakdown value and total, PostHog's `breakdown_value` and `count`. */
	const counts = (got: TrendAnswer) =>
		Object.fromEntries(got.lines.map((line) => [String(line.bucket), line.total]));

	/**
	 * `_create_event_count_per_actor_events`: blabla and anonymous_id one
	 * person, `p1`; every event in a group of `type` but one.
	 */
	const perActor = (type: string): Made[] => {
		const event = (
			person: string,
			name: string,
			at: string,
			color: string | null,
			group: string | null,
		): Made => ({
			person,
			event: name,
			at,
			...(color ? { properties: { color } } : {}),
			...(group ? { groups: { [type]: group } } : {}),
		});
		return [
			event("p1", "viewed video", "2020-01-01 00:06:02", "red", "bouba"),
			event("p1", "viewed video", "2020-01-01 00:06:02", null, "bouba"),
			event("reeree", "viewed video", "2020-01-01 00:06:02", "blue", "bouba"),
			event("tintin", "sign up", "2020-01-01 00:06:02", null, "kiki"),
			event("murmur", "sign up", "2020-01-03 19:06:34", null, "kiki"),
			event("tintin", "viewed video", "2020-01-04 23:17:00", "red", "kiki"),
			event("p1", "viewed video", "2020-01-05 19:06:34", "blue", "bouba"),
			event("tintin", "viewed video", "2020-01-05 19:06:34", "red", null),
			event("tintin", "viewed video", "2020-01-05 19:06:34", "red", "bouba"),
			event("tintin", "viewed video", "2020-01-05 19:06:34", "blue", "kiki"),
		];
	};
	const video = (math: TrendMath, group: string) => ({
		series: [{ event: "viewed video", math, group }],
	});

	it("counts groups per day with unique_group (`test_trends_groups_per_day`)", async () => {
		// `-7d` at 2020-01-06T13:00:01Z.
		const got = await answer(
			perActor("organization"),
			[],
			trendOf("2019-12-30", "2020-01-06T13:00:01Z", video("dau", "organization")),
		);
		expect(got.lines[0]?.values).toEqual([0, 0, 1, 0, 0, 1, 2, 0]);
	});

	it("counts weekly active groups each day (`test_weekly_active_groups_daily`)", async () => {
		const events = [
			...perActor("organization"),
			{
				person: "p1",
				event: "viewed video",
				at: "2020-01-19",
				groups: { organization: "bouba" },
			},
		];
		const got = await answer(
			events,
			[],
			trendOf("2020-01-08", "2020-01-20", video("weekly_active", "organization")),
		);
		expect(got.lines[0]?.values).toEqual([2, 2, 2, 2, 0, 0, 0, 0, 0, 0, 0, 1]);
	});

	it("averages events per group, the group-less left out (`test_trends_count_per_group_average_*`, skipped in PostHog as not built)", async () => {
		const groups: MadeGroup[] = [
			{ type: "shape", key: "bouba", at: "2020-01-01" },
			{ type: "shape", key: "kiki", at: "2020-01-01" },
		];
		const daily = await answer(
			perActor("shape"),
			groups,
			trendOf("2020-01-01", "2020-01-08", video("avg_count_per_actor", "shape")),
		);
		expect(daily.lines[0]?.values).toEqual([3, 0, 0, 1, 1.5, 0, 0]);
		const aggregated = await answer(
			perActor("shape"),
			groups,
			trendOf("2020-01-01", "2020-01-08", {
				...video("avg_count_per_actor", "shape"),
				interval: "total",
			}),
		);
		// 7 events in a group, of 2 groups.
		expect(aggregated.lines[0]?.total).toBe(3.5);
	});

	/** `_create_groups`: organizations, index 0, and a company, index 1. */
	const GROUPS: MadeGroup[] = [
		{ type: "organization", key: "org:5", properties: { industry: "finance" }, at: "2020-01-01" },
		{
			type: "organization",
			key: "org:6",
			properties: { industry: "technology" },
			at: "2020-01-01",
		},
		{ type: "organization", key: "org:7", properties: { industry: "finance" }, at: "2020-01-01" },
		{ type: "company", key: "company:10", properties: { industry: "finance" }, at: "2020-01-01" },
	];
	const industry = { type: "group", group_type: "organization", key: "industry" } as const;
	const signUp = (at: string, groups: Record<string, string>, more: Partial<Made> = {}): Made => ({
		person: "person1",
		event: "sign up",
		at,
		groups,
		...more,
	});

	it("filters by a group property and breaks down by an event's (`test_breakdown_with_filter_groups`)", async () => {
		const events = [
			signUp(
				"2020-01-02 12:00:00",
				{ organization: "org:7", company: "company:10" },
				{
					properties: { key: "oh" },
				},
			),
			signUp("2020-01-02 12:00:01", { organization: "org:5" }, { properties: { key: "uh" } }),
			signUp("2020-01-02 12:00:02", { organization: "org:6" }, { properties: { key: "uh" } }),
		];
		const got = await answer(
			events,
			GROUPS,
			trendOf("2020-01-01", "2020-01-13", {
				interval: "total",
				filters: { ...industry, operator: "exact", value: ["finance"] },
				breakdown: {
					parts: [{ property: { type: "event", key: "key" } }],
					limit: 25,
					hide_other: false,
				},
			}),
		);
		expect(counts(got)).toEqual({ oh: 1, uh: 1 });
	});

	it("breaks down by a group property (`test_breakdown_by_group_props`)", async () => {
		const events = [
			signUp("2020-01-02 12:00", { organization: "org:5" }),
			signUp("2020-01-02 13:00", { organization: "org:6" }),
			signUp("2020-01-02 15:00", { organization: "org:7", company: "company:10" }),
		];
		const got = await answer(
			events,
			GROUPS,
			trendOf("2020-01-01", "2020-01-13", {
				interval: "total",
				breakdown: { parts: [{ property: industry }], limit: 25, hide_other: false },
			}),
		);
		expect(counts(got)).toEqual({ finance: 2, technology: 1 });
	});

	it("breaks down by a group property, filtered by a person's (`test_breakdown_by_group_props_with_person_filter`)", async () => {
		const events = [
			signUp(
				"2020-01-02 12:00",
				{ organization: "org:5" },
				{ person_properties: { key: "value" } },
			),
			signUp("2020-01-02 12:00", { organization: "org:6" }, { person: "person2" }),
		];
		const got = await answer(
			events,
			GROUPS,
			trendOf("2020-01-01", "2020-01-13", {
				interval: "total",
				filters: { type: "person", key: "key", operator: "exact", value: ["value"] },
				breakdown: { parts: [{ property: industry }], limit: 25, hide_other: false },
			}),
		);
		expect(counts(got)).toEqual({ finance: 1 });
	});

	const pageviews = (groups: Array<Record<string, string> | undefined>): Made[] =>
		groups.map((group) => ({
			person: "person1",
			event: "$pageview",
			at: "2020-01-02 12:00:00",
			person_properties: { key: "value" },
			...(group ? { groups: group } : {}),
		}));
	const keyValue: FilterNode = { type: "person", key: "key", operator: "exact", value: ["value"] };

	it("filters by a group property and a person's (`test_filtering_with_group_props`)", async () => {
		const events = pageviews([
			undefined,
			{ organization: "org:5" },
			{ organization: "org:6" },
			{ organization: "org:6", company: "company:10" },
		]);
		const got = await answer(
			events,
			GROUPS,
			trendOf("2020-01-01", "2020-01-13", {
				interval: "total",
				series: [{ event: "$pageview", math: "total" }],
				filters: { all: [{ ...industry, operator: "exact", value: ["finance"] }, keyValue] },
			}),
		);
		expect(got.lines[0]?.total).toBe(1);
	});

	it("holds a negative group filter for events in no group (`test_filtering_with_group_props_event_with_no_group_data`)", async () => {
		const got = await answer(
			pageviews([undefined, undefined, undefined, undefined]),
			GROUPS,
			trendOf("2020-01-01", "2020-01-13", {
				interval: "total",
				series: [{ event: "$pageview", math: "total" }],
				filters: { all: [{ ...industry, operator: "is_not", value: ["textiles"] }, keyValue] },
			}),
		);
		expect(got.lines[0]?.total).toBe(4);
	});

	it("filters by two group types' properties at once (`test_filtering_by_multiple_groups_person_on_events`)", async () => {
		const groups: MadeGroup[] = [
			{ type: "organization", key: "org:5", properties: { industry: "finance" }, at: "2020-01-01" },
			{
				type: "organization",
				key: "org:6",
				properties: { industry: "technology" },
				at: "2020-01-01",
			},
			{ type: "company", key: "company:5", properties: { name: "five" }, at: "2020-01-01" },
			{ type: "company", key: "company:6", properties: { name: "six" }, at: "2020-01-01" },
		];
		const events = [
			signUp("2020-01-02 12:00", { organization: "org:5", company: "company:6" }),
			signUp("2020-01-02 12:30", { company: "company:6" }),
			signUp("2020-01-02 13:00", { organization: "org:6" }),
			signUp("2020-01-03 15:00", { company: "company:5" }),
		];
		const got = await answer(
			events,
			groups,
			trendOf("2020-01-01", "2020-01-13", {
				filters: {
					all: [
						{ ...industry, operator: "exact", value: ["finance"] },
						{
							type: "group",
							group_type: "company",
							key: "name",
							operator: "exact",
							value: ["six"],
						},
					],
				},
			}),
		);
		expect(got.lines[0]?.total).toBe(1);
		expect(got.lines[0]?.values).toEqual([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("an event stored twice, in both engines", () => {
	const paid = (person: string, at: string, price: number, id?: string): Made => ({
		person,
		event: "paid",
		at,
		properties: { price },
		...(id ? { id } : {}),
	});
	// Two events stored twice: seven rows of five events, the median moved by them.
	const copied = [
		paid("p1", "2026-06-01T10:00:00Z", 40, "a"),
		paid("p2", "2026-06-01T10:30:00Z", 50, "b"),
	];
	const events = [
		...copied,
		...copied,
		paid("p1", "2026-06-01T11:00:00Z", 10),
		paid("p2", "2026-06-01T12:00:00Z", 20),
		paid("p2", "2026-06-01T13:00:00Z", 30),
	];
	const { engine, done } = madeEngine(events, []);
	afterAll(done);
	const tables = madeFusionTables(events, []);
	const options = (dialect: "duckdb" | "r2sql"): BuildOptions => ({
		project: "test",
		catalog: LOCAL_CATALOG,
		dialect,
		source: "raw",
	});
	const query = (math: TrendMath, dedupe: boolean): TrendQuery => ({
		window: { from: new Date("2026-06-01T00:00:00Z"), to: new Date("2026-06-02T00:00:00Z") },
		interval: "total",
		zone: "UTC",
		week_start: "sunday",
		series: [{ event: "paid", math, property: { type: "event", key: "price" } }],
		...(dedupe ? { dedupe: true } : {}),
	});
	const total = async (math: TrendMath, dedupe: boolean) => {
		const plan = trendQuery(query(math, dedupe), options("duckdb"));
		const rows = (await engine.run(plan)).rows;
		const fusion = datafusionWith(trendQuery(query(math, dedupe), options("r2sql")).sql, tables);
		expect(comparable(fusion)).toEqual(comparable(rows));
		return readTrend(query(math, dedupe), rows).lines[0]?.total;
	};

	it.each([
		["total", 7, 5],
		["sum", 240, 150],
		["avg", 240 / 7, 30],
		["median", 40, 30],
		["max_count_per_actor", 4, 3],
		["min", 10, 10],
		["dau", 2, 2],
	] as Array<[TrendMath, number, number]>)(
		"takes `%s` of each copy, or of each event once when asked to",
		async (math, copies, once) => {
			expect(await total(math, false)).toBeCloseTo(copies, 6);
			expect(await total(math, true)).toBeCloseTo(once, 6);
		},
	);

	it("reads `event_id` only for a math a copy changes", () => {
		const reads = (math: TrendMath) => trendQuery(query(math, true), options("r2sql")).reads;
		expect(reads("sum")).toContain("event_id");
		expect(reads("min")).not.toContain("event_id");
		expect(reads("dau")).not.toContain("event_id");
	});
});
