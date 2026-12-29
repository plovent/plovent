/**
 * Funnels, through DuckDB, against PostHog's own funnel function: line for
 * line ports of `funnel-udf/src/steps.rs` (PostHog at `73676d4`) for ordered
 * and strict funnels, and of `unordered_steps.rs` (at `6e7cc9f`) for
 * unordered ones (`funnel-udf.fixture.ts`), run over the same made-up events
 * (`questions.fixture.ts`) — which repeat steps, share milliseconds between
 * steps, and merge people.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { type FilterNode, filterNames } from "./filters.ts";
import { type ActorRows, actorsPlan, MATCHED_FIELD, matchedEvents } from "./actors.ts";
import { type Made as MadeEvent, type MadeGroup, madeEngine } from "./made.fixture.ts";
import { firstStep, referenceResults, type Result, type UdfEvent } from "./funnel-udf.fixture.ts";
import {
	type FunnelCell,
	funnelActorRows,
	type FunnelExclusion,
	type FunnelLine,
	funnelPeriods,
	type FunnelQuery,
	funnelQuery,
	type FunnelTimes,
	type FunnelTrendLine,
	NOT_IN_COHORT,
	readFunnel,
	readFunnelTimes,
	readFunnelTrends,
} from "./funnels.ts";
import type { CohortPlan } from "./cohorts.ts";
import {
	cohortMembers,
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
import { Zone } from "./zone.ts";

/** Cohorts for the filters below: by a property now, by what the person did, and by hand. */
const DAY_MS = 86_400_000;
const proCohort = (not_in = false): FilterNode => ({
	type: "cohort",
	not_in,
	plan: {
		conditions: {
			person: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
			negated: false,
		},
	},
});
const buyersCohort = (not_in = false): FilterNode => ({
	type: "cohort",
	not_in,
	plan: {
		conditions: {
			behaviour: {
				kind: "performed",
				event: "purchase",
				window: { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_FROM + 7 * DAY_MS) },
			},
			negated: false,
		},
	},
});

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function reference(fixture: Fixture, query: FunnelQuery, whole = false): FunnelLine[] {
	const n = query.steps.length;
	const results = referenceResults(fixture, query, whole);
	// With optional steps: a person at each step on their path, and each
	// required step's time from the required step before it, on the step it
	// ends at, where PostHog's misplaces it (API.md §5.4).
	const optional = new Set(query.steps.flatMap((step, i) => (step.optional ? [i + 1] : [])));
	const pathed = optional.size > 0;
	const on = (r: Result, j: number) =>
		pathed ? ((r.path ?? 0) >> (j - 1)) % 2 === 1 : r.step >= j;
	const before = (j: number) => {
		let p = j - 1;
		while (optional.has(p)) p--;
		return p;
	};
	const lineOf = (kind: 0 | 1 | 2, bucket: string | null, people: Result[]): FunnelLine => {
		const persons = Array.from({ length: n }, (_, i) => people.filter((r) => on(r, i + 1)).length);
		const gaps = Array.from({ length: n - 1 }, (_, i) =>
			pathed
				? optional.has(i + 2)
					? []
					: people
							.filter((r) => on(r, i + 2))
							.map((r) => (r.at?.[i + 2] ?? 0) - (r.at?.[before(i + 2)] ?? 0))
							.filter((t) => t > 0)
				: people
						.filter((r) => r.step >= i + 2)
						.map((r) => r.timings[i] as number)
						.filter((t) => t > 0),
		);
		return {
			kind,
			bucket,
			persons,
			average_seconds: gaps.map((g) => (g.length ? g.reduce((a, b) => a + b, 0) / g.length : null)),
			median_seconds: gaps.map((g) => quantile(g, 0.5)),
		};
	};
	if (!query.breakdown) return [lineOf(0, null, results)];

	const byValue = new Map<string, Result[]>();
	for (const r of results)
		if (r.value !== null) byValue.set(r.value, [...(byValue.get(r.value) ?? []), r]);
	const ranked = [...byValue.entries()]
		.map(([value, people]) => ({ value, people, line: lineOf(0, value, people) }))
		.sort((a, b) => {
			for (let i = n - 1; i >= 0; i--) {
				const d = (b.line.persons[i] as number) - (a.line.persons[i] as number);
				if (d) return d;
			}
			return a.value < b.value ? -1 : 1;
		});
	// A value no one reached the first step under is no line, as PostHog keeps none.
	const lines = ranked
		.slice(0, query.breakdown.limit)
		.map((r) => r.line)
		.filter((line) => (line.persons[0] ?? 0) > 0);
	const nulls = results.filter((r) => r.value === null);
	if (nulls.length) lines.push(lineOf(1, null, nulls));
	// Other: each person once, at the furthest they got under any value in it.
	const others = new Map<string, Result>();
	for (const r of ranked.slice(query.breakdown.limit).flatMap((x) => x.people)) {
		const known = others.get(r.person);
		if (
			!known ||
			r.step > known.step ||
			(r.step === known.step && (r.value ?? "") < (known.value ?? ""))
		) {
			others.set(r.person, r);
		}
	}
	if (others.size) lines.push(lineOf(2, null, [...others.values()]));
	return lines;
}

// ---------------------------------------------------------------------------
// PostHog's trends functions, ported: `trends.rs` and `unordered_trends.rs`,
// at 6e7cc9f. Each returns, by entry period, 1 for converted and -1 for
// entered and not.

interface TrendEvent extends UdfEvent {
	interval: number;
}

type MaxStep = { step: number; timestamp: number; excluded: "not" | "partial" | "full" };

function runTrends(
	fromStep: number,
	toStep: number,
	numSteps: number,
	windowSeconds: number,
	breakdownStep: number | null,
	propVal: string | null,
	events: TrendEvent[],
	strict: boolean,
): Map<number, number> {
	const results = new Map<number, number>();
	const blank = () => ({ timestamp: 0, excluded: false });
	const intervals = new Map<
		number,
		{ max: MaxStep; entered: Array<{ timestamp: number; excluded: boolean }> }
	>();
	for (const event of events) {
		for (const signed of [...event.steps].reverse()) {
			const exclusion = signed < 0;
			const step = Math.abs(signed);
			const unmatched =
				breakdownStep !== null && step - 1 === breakdownStep && propVal !== event.breakdown;
			if (step === 1) {
				if (unmatched || results.has(event.interval)) continue;
				const one = { timestamp: event.timestamp, excluded: false };
				const data = intervals.get(event.interval);
				if (!data || (data.max.step === 1 && data.max.excluded !== "not")) {
					const entered = Array.from({ length: numSteps + 1 }, blank);
					entered[1] = one;
					intervals.set(event.interval, {
						max: { step: 1, timestamp: event.timestamp, excluded: "not" },
						entered,
					});
				} else {
					data.entered[1] = one;
				}
				continue;
			}
			for (const [start, data] of intervals) {
				const previous = data.entered[step - 1] as { timestamp: number; excluded: boolean };
				const inWindow =
					previous.timestamp !== 0 && event.timestamp - previous.timestamp <= windowSeconds;
				const already =
					(data.entered[step] as { timestamp: number }).timestamp === previous.timestamp;
				if (!inWindow || already) continue;
				if (exclusion) {
					if (previous.excluded) continue;
					data.entered[step - 1] = { ...previous, excluded: true };
					if (data.max.step === step - 1 && event.timestamp - data.max.timestamp <= windowSeconds)
						data.max = { ...data.max, excluded: "partial" };
				} else if (!unmatched) {
					if (!previous.excluded)
						data.entered[step] = { timestamp: previous.timestamp, excluded: false };
					if ((data.entered[toStep] as { timestamp: number }).timestamp !== 0) {
						results.set(start, 1);
						intervals.delete(start);
					} else if (
						step > data.max.step ||
						(step === data.max.step && data.max.excluded === "partial")
					) {
						data.max = {
							step,
							timestamp: event.timestamp,
							excluded: previous.excluded ? "full" : "not",
						};
					}
				}
			}
		}
		if (strict)
			for (const data of intervals.values())
				for (let i = 1; i <= numSteps; i++) if (!event.steps.includes(i)) data.entered[i] = blank();
	}
	const full = [...intervals.values()].some((data) => data.max.excluded === "full");
	if (!full)
		for (const [start, data] of intervals)
			if (!results.has(start) && data.max.step >= fromStep && data.max.excluded !== "partial")
				results.set(start, -1);
	return results;
}

function runUnorderedTrends(
	fromStep: number,
	toStep: number,
	numSteps: number,
	windowSeconds: number,
	breakdownStep: number | null,
	propVal: string | null,
	events: TrendEvent[],
): Map<number, number> {
	let byStep: TrendEvent[][] = Array.from({ length: numSteps }, () => []);
	let completed = 0;
	const maxes = new Map<number, number>();
	const oldest = (event: TrendEvent, last: boolean) => {
		for (;;) {
			let at = -1;
			byStep.forEach((d, i) => {
				const front = d[0];
				if (
					front &&
					(at < 0 || front.timestamp < ((byStep[at] as TrendEvent[])[0] as TrendEvent).timestamp)
				)
					at = i;
			});
			if (at < 0) break;
			const front = (byStep[at] as TrendEvent[])[0] as TrendEvent;
			if (!(last || completed >= numSteps || front.timestamp + windowSeconds < event.timestamp))
				break;
			const known = maxes.get(front.interval);
			if (known === undefined || completed > known) maxes.set(front.interval, completed);
			(byStep[at] as TrendEvent[]).shift();
			if ((byStep[at] as TrendEvent[]).length === 0) completed--;
		}
	};
	events.forEach((event, i) => {
		oldest(event, false);
		if (event.steps.every((x) => x < 0)) {
			byStep = Array.from({ length: numSteps }, () => []);
			completed = 0;
		} else {
			let step = 0;
			const back = (d: TrendEvent[]) => (d.length ? (d[d.length - 1] as TrendEvent).timestamp : 0);
			for (const s of event.steps.filter((x) => x > 0))
				if (
					step === 0 ||
					back(byStep[s - 1] as TrendEvent[]) < back(byStep[step - 1] as TrendEvent[])
				)
					step = s;
			if (!(breakdownStep !== null && completed === breakdownStep && propVal !== event.breakdown)) {
				const deque = byStep[step - 1] as TrendEvent[];
				if (deque.length === 0) completed++;
				deque.push(event);
			}
		}
		if (i === events.length - 1) oldest(event, true);
	});
	const results = new Map<number, number>();
	for (const [interval, max] of maxes)
		if (max >= fromStep) results.set(interval, max >= toStep ? 1 : -1);
	return results;
}

/** Funnel trends from PostHog's trends functions, over the fixture. */
function referenceTrends(fixture: Fixture, query: FunnelQuery): FunnelTrendLine[] {
	const view = query.view;
	if (view?.kind !== "trends") throw new Error("not trends");
	const strict = query.order === "strict";
	const unordered = query.order === "unordered";
	const read: Reading = {
		fixture,
		current: query.person_properties === "current",
		now: personsNow(fixture),
	};
	const n = query.steps.length;
	const periods = funnelPeriods(query);
	const zone = Zone.of(view.zone);
	const from = query.window.from.getTime();
	const to = query.window.to.getTime();
	const stepsOf = (e: FixtureEvent) =>
		query.steps.flatMap((step, i) =>
			(step.event === null || e.event === step.event) && matches(read, step.filters, e)
				? [i + 1]
				: [],
		);
	const signedOf = (e: FixtureEvent) => {
		const stops: number[] = [];
		for (let k = 2; k <= n; k++)
			if (
				(query.exclusions ?? []).some(
					(x) =>
						x.from < k &&
						k <= x.to &&
						(x.event === null || e.event === x.event) &&
						matches(read, x.filters, e),
				)
			)
				stops.push(-k);
		return [...stepsOf(e), ...stops];
	};
	const valueOf = (e: FixtureEvent) => {
		if (!query.breakdown?.property || (strict && stepsOf(e).length === 0)) return null;
		const text = propertyValue(read, query.breakdown.property, e);
		return text === null || text === "" ? null : text.slice(0, 400);
	};
	const cohorts = (query.breakdown?.cohorts ?? []).map((cohort) => ({
		key: cohort.key,
		members: cohort.plan === null ? null : cohortMembers(fixture, cohort.plan),
	}));
	const byPerson = new Map<string, Array<{ e: FixtureEvent; steps: number[]; uuid: number }>>();
	fixture.events.forEach((e, uuid) => {
		if (e.timestamp < from || e.timestamp >= to || !matches(read, query.filters, e)) return;
		const steps = signedOf(e);
		if (steps.length === 0 && !strict) return;
		const person = query.aggregation ? groupKeyOf(e, query.aggregation) : personOf(fixture, e);
		if (person === null) return;
		byPerson.set(person, [...(byPerson.get(person) ?? []), { e, steps, uuid }]);
	});
	const lines = new Map<string, FunnelTrendLine>();
	const lineOf = (value: string | null) => {
		const k = String(value);
		if (!lines.has(k))
			lines.set(k, {
				kind: value === null ? 1 : 0,
				bucket: value,
				entered: periods.map(() => 0),
				converted: periods.map(() => 0),
			});
		return lines.get(k) as FunnelTrendLine;
	};
	if (!query.breakdown) lineOf(null).kind = 0;
	for (const rows of byPerson.values()) {
		// Each event on its own, in the SQL's order: time, first step, id.
		rows.sort(
			(a, b) =>
				a.e.timestamp - b.e.timestamp ||
				firstStep(a) - firstStep(b) ||
				(a.e.event_id < b.e.event_id ? -1 : a.e.event_id > b.e.event_id ? 1 : 0),
		);
		const events: TrendEvent[] = rows.map((r) => ({
			timestamp: r.e.timestamp / 1000,
			interval: periods.indexOf(zone.startOf(r.e.timestamp, view.interval, view.week_start)),
			uuid: r.uuid,
			breakdown: valueOf(r.e),
			steps: r.steps,
		}));
		const attribution = query.breakdown?.attribution;
		let values: Array<string | null> = [null];
		let breakdownStep: number | null = null;
		const person = query.aggregation
			? groupKeyOf((rows[0] as { e: FixtureEvent }).e, query.aggregation)
			: personOf(fixture, (rows[0] as { e: FixtureEvent }).e);
		const [alone] = cohorts;
		if (cohorts.length === 1 && alone?.members) {
			values = [alone.members.has(person as string) ? alone.key : NOT_IN_COHORT];
		} else if (cohorts.length) {
			values = cohorts
				.filter((cohort) => cohort.members === null || cohort.members.has(person as string))
				.map((cohort) => cohort.key);
		} else if (attribution?.type === "first_touch" || attribution?.type === "last_touch") {
			const valued = rows
				.map((r) => ({ v: valueOf(r.e), t: r.e.timestamp, o: firstStep(r) }))
				.filter((r) => r.v !== null) as Array<{ v: string; t: number; o: number }>;
			const sign = attribution.type === "first_touch" ? 1 : -1;
			valued.sort(
				(a, b) =>
					sign * (a.t - b.t) || sign * (a.o - b.o) || sign * (a.v < b.v ? -1 : a.v > b.v ? 1 : 0),
			);
			values = [valued[0]?.v ?? null];
		} else if (attribution?.type === "step") {
			breakdownStep = attribution.step - 1;
			const at = rows
				.filter((r) => (unordered ? firstStep(r) > 0 : r.steps.includes(attribution.step)))
				.map((r) => valueOf(r.e));
			values = at.length ? [...new Set(at)] : [null];
		}
		for (const value of values) {
			const results = unordered
				? runUnorderedTrends(
						view.from,
						view.to,
						n,
						query.conversion_window_s,
						breakdownStep,
						value,
						events,
					)
				: runTrends(
						view.from,
						view.to,
						n,
						query.conversion_window_s,
						breakdownStep,
						value,
						events,
						strict,
					);
			for (const [interval, result] of results) {
				const line = lineOf(query.breakdown ? value : null);
				line.entered[interval] = (line.entered[interval] ?? 0) + 1;
				if (result === 1) line.converted[interval] = (line.converted[interval] ?? 0) + 1;
			}
		}
	}
	const total = (line: FunnelTrendLine) => line.entered.reduce((a, b) => a + b, 0);
	const ranked = [...lines.values()]
		.filter((line) => line.kind === 0)
		.sort(
			(a, b) =>
				total(b) - total(a) ||
				((b.bucket ?? "") < (a.bucket ?? "") ? -1 : (b.bucket ?? "") > (a.bucket ?? "") ? 1 : 0),
		);
	const kept = query.breakdown ? ranked.slice(0, query.breakdown.limit) : ranked;
	return [...kept, ...[...lines.values()].filter((line) => line.kind === 1)];
}

/**
 * Whether two steps can be one event, by name: an action's step can be any of
 * its steps' events. The one place the function and the SQL part.
 */
function repeatsOf(query: FunnelQuery): boolean {
	const seen = new Set<string>();
	for (const step of query.steps) {
		const names = step.event === null ? filterNames(step.filters) : [step.event];
		if (names === null) return query.steps.length > 1;
		if (names.some((name) => seen.has(name))) return true;
		for (const name of names) seen.add(name);
	}
	return false;
}

/** A time to convert from PostHog's function's timings, binned as PostHog bins them. */
function referenceTimes(fixture: Fixture, query: FunnelQuery): FunnelTimes {
	const view = query.view;
	if (view?.kind !== "time_to_convert") throw new Error("not a time to convert");
	const repeats = repeatsOf(query);
	const samples = referenceResults(fixture, { ...query, view: undefined }, repeats)
		.filter((r) => r.step >= view.to)
		.map((r) => r.timings.slice(view.from - 1, view.to - 1).reduce((a, b) => a + b, 0));
	if (!samples.length)
		return {
			bins: [
				[0, 0],
				[60, 0],
			],
			average_seconds: null,
			median_seconds: null,
		};
	const count =
		view.bins === undefined
			? Math.min(60, Math.max(1, Math.ceil(Math.cbrt(samples.length))))
			: Math.min(90, Math.max(1, view.bins));
	const lo = Math.floor(Math.min(...samples));
	const hi = Math.ceil(Math.max(...samples));
	const raw = Math.ceil((hi - lo) / count);
	const width = raw > 0 ? raw : 60;
	const counts = Array.from({ length: count + 1 }, () => 0);
	for (const sample of samples) {
		const bin = Math.floor((sample - lo) / width);
		counts[bin] = (counts[bin] ?? 0) + 1;
	}
	return {
		bins: counts.map((c, i) => [Math.round(lo + i * width), c]),
		average_seconds: samples.reduce((a, b) => a + b, 0) / samples.length,
		median_seconds: quantile(samples, 0.5),
	};
}

const key = (line: FunnelLine) => `${line.kind}/${line.bucket}`;

/** A funnel's actor's matched event, as its key carries it: its time in µs, id, session and window. */
function keyed(row: Record<string, unknown>) {
	const text = typeof row.matched_event === "string" ? row.matched_event : "";
	const [us, id, session, window] = text.split(String.fromCharCode(MATCHED_FIELD));
	return {
		us: us ? Number(us) : null,
		id: id || null,
		session: session || null,
		window: window || null,
	};
}

/**
 * A cell's actors' matched events, found as they were before their attempts
 * carried them: the funnel's events joined again to each actor at the step's
 * time, the least id of those that are the step, or of an unordered
 * funnel's any step; as `ids`, all of them. Where the step's event must
 * have the line's value — each event in its own value's funnel, or the
 * attributed step — of those with it (`valued`), where a line has one.
 */
function joinedAgain(query: FunnelQuery, cell: FunnelCell, rows: ActorRows) {
	const step = cell.step ?? 1;
	let at = cell.dropped ? step - 1 : step;
	while (cell.dropped && query.steps[at - 1]?.optional) at--;
	const is = query.order === "unordered" ? "m.o > 0" : `m.s${at} = 1`;
	const attribution = query.breakdown?.cohorts ? undefined : query.breakdown?.attribution;
	const ownValue =
		attribution?.type === "all_events" ||
		(attribution?.type === "step" && attribution.step === at && query.order !== "unordered");
	const line =
		cell.kind === 1 ? "m.v IS NULL" : cell.kind === 0 ? `m.v = '${cell.bucket ?? ""}'` : null;
	const valued = ownValue ? line : "TRUE";
	return {
		valued: valued !== null,
		sql: `WITH ${rows.ctes.join(",\n")}
SELECT a.actor,
    first(m.msid ORDER BY m.meid) FILTER (WHERE ${valued ?? "TRUE"}) AS msid,
    min(m.meid) FILTER (WHERE ${valued ?? "TRUE"}) AS meid,
    first(m.mwid ORDER BY m.meid) FILTER (WHERE ${valued ?? "TRUE"}) AS mwid,
    list(m.meid) AS ids
FROM (${rows.sql}) a
LEFT JOIN ev m ON m.person = a.actor AND m.ts = a.ts AND ${is}
GROUP BY a.actor`,
	};
}

describe.skipIf(!hasDuckDb())("funnels, through DuckDB, against PostHog's funnel function", () => {
	let dir = "";
	let engine: DuckDbEngine;
	let fixture: Fixture;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "funnels-"));
		fixture = makeFixture();
		engine = new DuckDbEngine({ tables: writeFixture(fixture, dir) });
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	const funnel = (overrides: Partial<FunnelQuery>): FunnelQuery => ({
		window: { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_TO) },
		steps: [{ event: "$pageview" }, { event: "click" }, { event: "signup" }],
		conversion_window_s: 14 * 86_400,
		...overrides,
	});

	it("lists who each number counts: as many as reached each step, or dropped before it, in every order and line", async () => {
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		const listed = async (query: FunnelQuery, cell: Parameters<typeof funnelActorRows>[1]) =>
			(await engine.run(actorsPlan(funnelActorRows(query, cell, local), { limit: 10_000 }, local)))
				.rows;
		let checked = 0;
		for (const query of [
			funnel({}),
			funnel({ order: "strict" }),
			funnel({ order: "unordered" }),
			funnel({ aggregation: "company" }),
			funnel({
				breakdown: {
					property: { type: "event", key: "$browser" },
					limit: 1,
					attribution: { type: "first_touch" },
				},
			}),
		]) {
			const lines = readFunnel(query, (await engine.run(funnelQuery(query, local))).rows);
			for (const line of lines) {
				const which = query.breakdown
					? { kind: line.kind, ...(line.bucket === null ? {} : { bucket: line.bucket }) }
					: {};
				for (const [i, persons] of line.persons.entries()) {
					expect(
						(await listed(query, { step: i + 1, ...which })).length,
						`${query.order} ${i}`,
					).toBe(persons);
					if (i > 0) {
						const dropped = (line.persons[i - 1] ?? 0) - persons;
						expect((await listed(query, { step: i + 1, dropped: true, ...which })).length).toBe(
							dropped,
						);
					}
					checked++;
				}
			}
		}
		// Trends: each period's entrants, converted and not.
		for (const order of ["ordered", "unordered"] as const) {
			const query = funnel({
				order,
				view: {
					kind: "trends",
					from: 1,
					to: 2,
					interval: "day",
					zone: "UTC",
					week_start: "sunday",
				},
			});
			const periods = funnelPeriods(query, local).length;
			const [line] = readFunnelTrends(
				query,
				(await engine.run(funnelQuery(query, local))).rows,
				periods,
			);
			for (let period = 0; period < periods; period++) {
				const entered = line?.entered[period] ?? 0;
				const converted = line?.converted[period] ?? 0;
				expect((await listed(query, { period })).length, `${order} ${period}`).toBe(converted);
				expect((await listed(query, { period, dropped: true })).length).toBe(entered - converted);
				checked++;
			}
		}
		expect(
			checkDialect(
				actorsPlan(
					funnelActorRows(funnel({}), { step: 2 }, { project: "test" }),
					{ limit: 10 },
					{ project: "test" },
				).sql,
			),
		).toEqual([]);
		expect(checked).toBeGreaterThan(20);
	});

	it("lists the event each actor is counted at, as PostHog's function's matched events: the step's, the one before's for those who dropped", async () => {
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		let checked = 0;
		for (const query of [funnel({}), funnel({ order: "strict" })]) {
			// Each person's counted attempt's events, step by step, as the function keeps them.
			const want = new Map(
				referenceResults(fixture, query).map((result) => [result.person, result]),
			);
			for (let step = 1; step <= 3; step++) {
				for (const dropped of step > 1 ? [false, true] : [false]) {
					const cell = { step, ...(dropped ? { dropped } : {}), matched: true };
					const rows = (
						await engine.run(
							actorsPlan(funnelActorRows(query, cell, local), { limit: 10_000 }, local),
						)
					).rows;
					// As many as without them: one event an actor.
					const plain = (
						await engine.run(
							actorsPlan(
								funnelActorRows(query, { step, ...(dropped ? { dropped } : {}) }, local),
								{ limit: 10_000 },
								local,
							),
						)
					).rows;
					expect(rows.length, `${query.order} ${step} ${dropped}`).toBe(plain.length);
					for (const row of rows) {
						expect(Number(row.events)).toBe(1);
						const result = want.get(String(row.actor));
						const index = result?.uuids?.[(dropped ? step - 1 : step) - 1];
						expect(index, `${query.order} ${String(row.actor)}`).toBeDefined();
						const event = fixture.events[index as number];
						const carried = keyed(row);
						expect(carried.id).toBe(event?.event_id);
						expect(carried.session).toBe(event?.session_id || null);
						// Its key's time is the step's, to the microsecond.
						expect(carried.us).toBe(Math.round((event?.timestamp ?? 0) * 1000));
						if (carried.session) expect(matchedEvents(row)).toHaveLength(1);
						checked++;
					}
				}
			}
		}
		expect(checked).toBeGreaterThan(100);
		expect(
			checkDialect(
				actorsPlan(
					funnelActorRows(funnel({}), { step: 2, matched: true }, { project: "test" }),
					{ limit: 10 },
					{ project: "test" },
				).sql,
			),
		).toEqual([]);
	});

	const browser = { type: "event" as const, key: "$browser" };
	const PV = { event: "$pageview" };
	const CLICK = { event: "click" };
	const SIGNUP = { event: "signup" };
	/** Every kind of funnel a matched event is carried through, made when run (`PRO` is below). */
	const carriedThrough: Array<[string, () => FunnelQuery]> = [];
	for (const order of ["ordered", "strict", "unordered"] as const) {
		carriedThrough.push([order, () => funnel({ order })]);
		carriedThrough.push([
			`${order}, in a day`,
			() => funnel({ order, conversion_window_s: 86_400 }),
		]);
		carriedThrough.push([
			`${order}, purchase excluded`,
			() => funnel({ order, exclusions: [{ event: "purchase", from: 1, to: 3 }] }),
		]);
		carriedThrough.push([
			`${order}, of companies`,
			() => funnel({ order, aggregation: "company" }),
		]);
		// A strict funnel's lines are its slowest: two, where its step's value counts.
		if (order === "strict") {
			for (const attribution of [{ type: "all_events" }, { type: "step", step: 2 }] as const) {
				carriedThrough.push([
					`${order}, by browser, ${attribution.type}`,
					() => funnel({ order, breakdown: { property: browser, limit: 2, attribution } }),
				]);
			}
			continue;
		}
		carriedThrough.push([
			`${order}, by cohort`,
			() =>
				funnel({
					order,
					breakdown: {
						property: browser,
						limit: 25,
						attribution: { type: "first_touch" },
						cohorts: [
							{ key: "1", plan: PRO },
							{ key: "all", plan: null },
						],
					},
				}),
		]);
		for (const attribution of [
			{ type: "first_touch" },
			{ type: "last_touch" },
			{ type: "all_events" },
			{ type: "step", step: order === "unordered" ? 1 : 2 },
		] as const) {
			carriedThrough.push([
				`${order}, by browser, ${attribution.type}`,
				() => funnel({ order, breakdown: { property: browser, limit: 2, attribution } }),
			]);
		}
	}
	carriedThrough.push([
		"ordered, click excluded from 1 to 2",
		() => funnel({ exclusions: [{ event: "click", from: 1, to: 2 }] }),
	]);
	carriedThrough.push([
		"strict, purchase excluded from 2 to 3",
		() => funnel({ order: "strict", exclusions: [{ event: "purchase", from: 2, to: 3 }] }),
	]);
	for (const order of ["ordered", "strict"] as const) {
		carriedThrough.push([
			`${order}, click optional`,
			() => funnel({ order, steps: [PV, { ...CLICK, optional: true }, SIGNUP] }),
		]);
		carriedThrough.push([
			`${order}, click optional, by browser`,
			() =>
				funnel({
					order,
					steps: [PV, { ...CLICK, optional: true }, SIGNUP],
					breakdown: { property: browser, limit: 2, attribution: { type: "first_touch" } },
				}),
		]);
	}
	carriedThrough.push([
		"a first-time step",
		() => funnel({ steps: [PV, { ...CLICK, math: "first_time_for_user" }, SIGNUP] }),
	]);
	carriedThrough.push(["a repeated step", () => funnel({ steps: [PV, PV, SIGNUP] })]);

	/**
	 * Every funnel's matched events carried with its attempts, against the
	 * event found again as it was before they were: the funnel's events joined
	 * to each actor at the step's time, the least id of those that are the
	 * step (of an unordered funnel, any step). Its events read no more often
	 * than without them.
	 */
	it.each(carriedThrough)(
		"carries each actor's matched event with its attempt: %s",
		async (_, made) => {
			const query = made();
			const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
			const lines = query.breakdown
				? readFunnel(query, (await engine.run(funnelQuery(query, local))).rows)
				: [{ kind: 0, bucket: null }];
			let checked = 0;
			for (const line of lines) {
				const which = query.breakdown
					? { kind: line.kind, ...(line.bucket === null ? {} : { bucket: line.bucket }) }
					: {};
				for (let step = 1; step <= query.steps.length; step++) {
					for (const dropped of step > 1 ? [false, true] : [false]) {
						const cell = { step, ...(dropped ? { dropped } : {}), ...which } as FunnelCell;
						const label = JSON.stringify(cell);
						const rows = funnelActorRows(query, { ...cell, matched: true }, local);
						const page = actorsPlan(rows, { limit: 10_000 }, local);
						const plain = actorsPlan(funnelActorRows(query, cell, local), { limit: 10_000 }, local);
						const reads = (plan: typeof page) =>
							plan.scans?.filter((scan) => scan.table === "events").length;
						expect(reads(page), label).toBe(reads(plain));
						const got = (await engine.run(page)).rows;
						expect(got.length, label).toBe((await engine.run(plain)).rows.length);
						const again = joinedAgain(query, cell, rows);
						const want = new Map(
							(await engine.run({ ...page, sql: again.sql })).rows.map((row) => [
								String(row.actor),
								row,
							]),
						);
						for (const row of got) {
							const found = want.get(String(row.actor));
							const carried = keyed(row);
							checked++;
							if (!again.valued) {
								// "Other"'s values are many: one of the step's events at its time.
								expect(found?.ids as unknown[], label).toContain(carried.id);
								continue;
							}
							expect(carried.id, `${label} ${String(row.actor)}`).toBe(found?.meid ?? null);
							expect(carried.session, label).toBe(found?.msid || null);
							expect(carried.window, label).toBe(found?.mwid || null);
						}
					}
				}
			}
			expect(checked).toBeGreaterThan(10);
		},
		// Three questions of DuckDB a cell, a hundred cells by browser: half a minute alone,
		// and past the suite's minute in a run of every file at once (2026-11-12).
		240_000,
	);

	/**
	 * The SQL's answer against PostHog's function. Where the steps repeat an
	 * event, against the function taking each event whole — the one place
	 * the two part (the module's header says how) — and elsewhere, the two
	 * readings must agree with each other too.
	 */
	const same = async (query: FunnelQuery) => {
		expect(checkDialect(funnelQuery(query, { project: "test" }).sql)).toEqual([]);
		const plan = funnelQuery(query, { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" });
		const got = readFunnel(query, (await engine.run(plan)).rows);
		const repeats = repeatsOf(query);
		const want = reference(fixture, query, repeats);
		if (!repeats) expect(reference(fixture, query, true)).toEqual(want);
		expect(got.map(key).sort()).toEqual(want.map(key).sort());
		const mine = new Map(got.map((line) => [key(line), line]));
		for (const line of want) {
			const g = mine.get(key(line)) as FunnelLine;
			expect(g.persons, key(line)).toEqual(line.persons);
			line.average_seconds.forEach((v, i) =>
				v === null
					? expect(g.average_seconds[i]).toBeNull()
					: expect(g.average_seconds[i]).toBeCloseTo(v, 3),
			);
			line.median_seconds.forEach((v, i) =>
				v === null
					? expect(g.median_seconds[i]).toBeNull()
					: expect(g.median_seconds[i]).toBeCloseTo(v, 3),
			);
		}
		return got;
	};

	describe("optional steps, as the function at `6e7cc9f` takes them", () => {
		const PV = { event: "$pageview" };
		const CLICK = { event: "click" };
		const SIGNUP = { event: "signup" };
		const BUY = { event: "purchase" };
		it.each([
			["one between", [PV, { ...CLICK, optional: true }, SIGNUP]],
			["two together", [PV, { ...CLICK, optional: true }, { ...SIGNUP, optional: true }, BUY]],
			["the last", [PV, CLICK, { ...SIGNUP, optional: true }]],
			[
				"two apart",
				[
					PV,
					{ ...CLICK, optional: true },
					SIGNUP,
					{ ...BUY, optional: true },
					{ event: "$pageleave" },
				],
			],
		] as const)("%s, ordered and strict, in windows long and short", async (_name, steps) => {
			for (const order of ["ordered", "strict"] as const) {
				for (const seconds of [14 * 86_400, 3600, 60]) {
					await same(funnel({ steps: [...steps], order, conversion_window_s: seconds }));
				}
			}
		});

		it("excludes attempts across skipped steps", async () => {
			for (const order of ["ordered", "strict"] as const) {
				await same(
					funnel({
						steps: [PV, { ...CLICK, optional: true }, { ...SIGNUP, optional: true }, BUY],
						order,
						exclusions: [
							{ event: "$pageleave", from: 2, to: 4 },
							{ event: "purchase", from: 1, to: 2 },
						],
					}),
				);
				for (const [from, to] of [
					[1, 2],
					[2, 3],
					[1, 3],
				] as const) {
					for (const conversion_window_s of [3600, 14 * 86400]) {
						await same(
							funnel({
								steps: [PV, { ...CLICK, optional: true }, SIGNUP],
								order,
								conversion_window_s,
								exclusions: [{ event: "purchase", from, to }],
							}),
						);
					}
				}
			}
		});
		it("broken down, by every attribution", async () => {
			const steps = [PV, { ...CLICK, optional: true }, SIGNUP];
			const property = { type: "event" as const, key: "$browser" };
			for (const attribution of [
				{ type: "first_touch" as const },
				{ type: "last_touch" as const },
				{ type: "step" as const, step: 3 },
				{ type: "all_events" as const },
			]) {
				for (const order of ["ordered", "strict"] as const) {
					await same(
						funnel({
							steps,
							order,
							breakdown: { property, limit: 2, attribution },
							exclusions: [{ event: "purchase", from: 2, to: 3 }],
						}),
					);
					await same(funnel({ steps, order, breakdown: { property, limit: 2, attribution } }));
				}
			}
		});
	});

	it("counts every attempt, same-instant steps in step order, within the window", async () => {
		const [line] = await same(funnel({}));
		expect(line?.persons[0]).toBeGreaterThan(line?.persons[2] as number);
		expect(line?.persons[2]).toBeGreaterThan(0);
	});

	it.each([
		["one hour", 3600],
		["one day", 86_400],
		["a minute", 60],
	])("holds each attempt to a conversion window of %s", async (_, seconds) => {
		await same(funnel({ conversion_window_s: seconds }));
	});

	it("takes five steps, and two", async () => {
		await same(
			funnel({
				steps: [
					{ event: "$pageview" },
					{ event: "click" },
					{ event: "signup" },
					{ event: "purchase" },
					{ event: "$pageleave" },
				],
			}),
		);
		await same(funnel({ steps: [{ event: "signup" }, { event: "purchase" }] }));
	});

	it("never counts one event as two steps, when steps share an event", async () => {
		await same(funnel({ steps: [{ event: "$pageview" }, { event: "$pageview" }] }));
		await same(
			funnel({ steps: [{ event: "$pageview" }, { event: "click" }, { event: "$pageview" }] }),
		);
		await same(
			funnel({
				steps: [
					{ event: "$pageview" },
					{
						event: "$pageview",
						filters: {
							type: "event",
							key: "$current_url",
							operator: "icontains",
							value: ["pricing"],
						},
					},
				],
			}),
		);
	});

	it("filters steps and every event by cohorts, which a step's filters join", async () => {
		// A step's filters stand in the select list, so their cohorts are joined.
		const funnelWithCohorts = funnel({
			filters: buyersCohort(true),
			steps: [
				{ event: "$pageview", filters: proCohort() },
				{ event: "click", filters: { any: [proCohort(true), buyersCohort()] } },
				{ event: "purchase", filters: proCohort() },
			],
		});
		const plan = funnelQuery(funnelWithCohorts, { project: "test", source: "raw" });
		expect(plan.sql.split("LEFT JOIN (SELECT pn.key").length - 1).toBe(2);
		await same(funnelWithCohorts);
	});

	it("filters steps, and every event", async () => {
		await same(
			funnel({
				filters: { type: "event", key: "$browser", operator: "is_set" },
				steps: [
					{
						event: "$pageview",
						filters: {
							type: "event",
							key: "$current_url",
							operator: "ends_with",
							value: ["/docs"],
						},
					},
					{ event: "click" },
				],
			}),
		);
		await same(
			funnel({
				filters: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
				person_properties: "current",
			}),
		);
	});

	it.each([
		["first_touch", { type: "first_touch" }],
		["last_touch", { type: "last_touch" }],
		["step 2", { type: "step", step: 2 }],
		["step 1", { type: "step", step: 1 }],
	] as const)("breaks down by %s", async (_, attribution) => {
		const lines = await same(
			funnel({
				breakdown: { property: { type: "event", key: "$browser" }, limit: 3, attribution },
			}),
		);
		expect(lines.filter((line) => line.kind === 0)).toHaveLength(3);
		expect(lines.some((line) => line.kind === 2)).toBe(true);
	});

	it("breaks down by a person property", async () => {
		await same(
			funnel({
				breakdown: {
					property: { type: "person", key: "plan" },
					limit: 5,
					attribution: { type: "first_touch" },
				},
			}),
		);
	});

	it("breaks down by a URL, normalized", async () => {
		await same(
			funnel({
				breakdown: {
					property: { type: "event", key: "$current_url" },
					normalize_url: true,
					limit: 10,
					attribution: { type: "first_touch" },
				},
			}),
		);
	});

	const PRO: CohortPlan = {
		conditions: {
			person: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
			negated: false,
		},
	};
	const BOUGHT: CohortPlan = {
		conditions: {
			behaviour: {
				kind: "performed",
				event: "purchase",
				window: { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_TO) },
			},
			negated: false,
		},
	};

	it.each(["ordered", "strict", "unordered"] as const)(
		"breaks a %s funnel down by cohorts: each person's funnel in each they are in, and everyone's",
		async (order) => {
			const lines = await same(
				funnel({
					order,
					breakdown: {
						property: { type: "event", key: "$browser" },
						limit: 25,
						attribution: { type: "first_touch" },
						cohorts: [
							{ key: "1", plan: PRO },
							{ key: "2", plan: BOUGHT },
							{ key: "all", plan: null },
						],
					},
				}),
			);
			expect(lines.map((line) => line.bucket).sort()).toEqual(["1", "2", "all"]);
		},
	);

	it("breaks down by one cohort alone: in it, and not, as PostHog adds", async () => {
		const lines = await same(
			funnel({
				breakdown: {
					property: { type: "event", key: "$browser" },
					limit: 25,
					attribution: { type: "first_touch" },
					cohorts: [{ key: "1", plan: PRO }],
				},
			}),
		);
		expect(lines.map((line) => line.bucket).sort()).toEqual(["1", NOT_IN_COHORT]);
	});

	describe("strict", () => {
		it("breaks an attempt at any event between its steps, as PostHog's function does", async () => {
			const [line] = await same(funnel({ order: "strict" }));
			const [ordered] = await same(funnel({}));
			expect(line?.persons[0]).toBe(ordered?.persons[0]);
			expect(line?.persons[1]).toBeLessThan(ordered?.persons[1] as number);
		});

		it.each([
			["two steps", [{ event: "$pageview" }, { event: "click" }]],
			["a repeated step", [{ event: "$pageview" }, { event: "$pageview" }, { event: "click" }]],
			[
				"five steps",
				[
					{ event: "$pageview" },
					{ event: "click" },
					{ event: "signup" },
					{ event: "purchase" },
					{ event: "$pageleave" },
				],
			],
		])(
			"with %s, within a minute and a day",
			async (_, steps) => {
				for (const seconds of [60, 86_400]) {
					await same(funnel({ order: "strict", steps, conversion_window_s: seconds }));
				}
			},
			// Five steps are half a minute alone (30–36 s), and past the suite's minute in a run of
			// every file at once (2026-11-18), as the matched events' cells above.
			240_000,
		);

		it("filters, and breaks down", async () => {
			await same(
				funnel({
					order: "strict",
					filters: { type: "event", key: "$browser", operator: "is_set" },
				}),
			);
			for (const attribution of [{ type: "first_touch" }, { type: "step", step: 2 }] as const) {
				await same(
					funnel({
						order: "strict",
						breakdown: { property: { type: "event", key: "$browser" }, limit: 3, attribution },
					}),
				);
			}
		});
	});

	describe("exclusions", () => {
		const stop = (event: string, from: number, to: number) => ({ event, from, to });
		it.each([
			["between steps 1 and 2", [stop("$pageleave", 1, 2)]],
			["between steps 2 and 3", [stop("purchase", 2, 3)]],
			["across the funnel", [stop("purchase", 1, 3)]],
			["of two kinds", [stop("$pageleave", 1, 2), stop("purchase", 2, 3)]],
		])("leave people out as PostHog's function does, %s", async (_, exclusions) => {
			for (const seconds of [60, 3600, 86_400]) {
				const [plain] = await same(funnel({ conversion_window_s: seconds }));
				const [line] = await same(funnel({ exclusions, conversion_window_s: seconds }));
				expect(line?.persons[0]).toBeLessThanOrEqual(plain?.persons[0] as number);
				await same(funnel({ exclusions, conversion_window_s: seconds, order: "strict" }));
			}
		});

		it("count a step or an exclusion that is an action, as PostHog's ActionsNode", async () => {
			const clicked: FilterNode = {
				type: "action",
				action: {
					id: 1,
					steps: [
						{ event: "click" },
						{
							event: "purchase",
							properties: { type: "event", key: "paid", operator: "is_set" },
						},
					],
				},
			};
			for (const order of ["ordered", "strict", "unordered"] as const) {
				const steps = [
					{ event: "$pageview" },
					{ event: null, filters: clicked },
					{ event: "signup" },
				];
				const [line] = await same(funnel({ order, steps }));
				expect(line?.persons[1], order).toBeGreaterThan(0);
			}
			// An action step that can be another step's event: where the function and the SQL part.
			await same(
				funnel({
					steps: [{ event: "click" }, { event: null, filters: clicked }, { event: "signup" }],
				}),
			);
			const [plain] = await same(funnel({ steps: [{ event: "$pageview" }, { event: "signup" }] }));
			const [line] = await same(
				funnel({
					steps: [{ event: "$pageview" }, { event: "signup" }],
					exclusions: [{ event: null, filters: clicked, from: 1, to: 2 }],
				}),
			);
			expect(line?.persons[1]).toBeLessThan(plain?.persons[1] as number);
		});

		it("take a group through the funnel in place of a person, events in none left out", async () => {
			const industry = { type: "group" as const, group_type: "company", key: "industry" };
			for (const order of ["ordered", "strict", "unordered"] as const) {
				for (const aggregation of ["company", "team"]) {
					const [line] = await same(funnel({ order, aggregation }));
					expect(line?.persons[0], `${order} ${aggregation}`).toBeGreaterThan(0);
				}
				await same(
					funnel({
						order,
						aggregation: "company",
						filters: { ...industry, operator: "is_not", value: ["retail"] },
						breakdown: {
							property: industry,
							limit: 5,
							attribution: { type: "first_touch" },
						},
					}),
				);
			}
			await same(
				funnel({
					aggregation: "company",
					exclusions: [{ event: "purchase", from: 1, to: 3 }],
					breakdown: {
						property: { type: "group", group_type: "team", key: "size" },
						limit: 5,
						attribution: { type: "step", step: 2 },
					},
				}),
			);
		});

		it("leave out someone, at least, over the fixture", async () => {
			const [plain] = await same(funnel({}));
			const [line] = await same(funnel({ exclusions: [stop("purchase", 1, 3)] }));
			expect(line?.persons[0]).toBeLessThan(plain?.persons[0] as number);
		});

		it("by their filters, and with breakdowns", async () => {
			const exclusions: FunnelExclusion[] = [
				{
					event: "$pageleave",
					filters: { type: "event", key: "$browser", operator: "exact", value: ["Safari"] },
					from: 1,
					to: 3,
				},
			];
			for (const attribution of [
				{ type: "first_touch" },
				{ type: "last_touch" },
				{ type: "step", step: 2 },
			] as const) {
				await same(
					funnel({
						exclusions,
						breakdown: { property: { type: "event", key: "$browser" }, limit: 3, attribution },
					}),
				);
			}
		});
	});

	describe("unordered", () => {
		const PV = { event: "$pageview" };
		const CLICK = { event: "click" };
		it.each([
			["three identical steps", [PV, PV, PV]],
			["interleaved repetitions", [PV, CLICK, PV, CLICK, PV]],
			["repeated steps", [{ event: "click" }, { event: "click" }, { event: "signup" }]],
			["overlapping steps", [{ event: null }, { event: "click" }, { event: "signup" }]],
			["three steps", [{ event: "$pageview" }, { event: "click" }, { event: "signup" }]],
			["two", [{ event: "signup" }, { event: "purchase" }]],
			[
				"five",
				[
					{ event: "$pageview" },
					{ event: "click" },
					{ event: "signup" },
					{ event: "purchase" },
					{ event: "$pageleave" },
				],
			],
		])("counts %s in any order, as PostHog's function does", async (_, steps) => {
			for (const seconds of [60, 3600, 86_400, 14 * 86_400]) {
				await same(funnel({ order: "unordered", steps, conversion_window_s: seconds }));
			}
		});

		it("uses non-recursive Basin SQL for independent groups of identical or disjoint predicates", () => {
			const browser = (name: string) => ({
				event: "$pageview",
				filters: {
					type: "event",
					key: "$browser",
					operator: "exact",
					value: [name] as string[],
				} as const,
			});
			const steps = [PV, CLICK, PV, CLICK];
			for (const specs of [steps, [browser("Chrome"), browser("Firefox")], [PV, PV]]) {
				const plan = funnelQuery(funnel({ order: "unordered", steps: specs }), { project: "test" });
				expect(plan.sql).not.toContain("WITH RECURSIVE");
			}
		});

		it("takes the first completion of two overlapping steps without recursion", async () => {
			const chrome: FunnelQuery["steps"][number] = {
				event: "$pageview",
				filters: { type: "event", key: "$browser", operator: "exact", value: ["Chrome"] },
			};
			for (const steps of [
				[PV, chrome],
				[chrome, PV],
				[{ event: null }, CLICK],
				[CLICK, { event: null }],
			]) {
				for (const seconds of [3600, 86400]) {
					const query = funnel({
						order: "unordered",
						steps,
						conversion_window_s: seconds,
						...(steps.includes(chrome)
							? { exclusions: [{ event: "purchase", from: 1, to: 2 }] }
							: {}),
					});
					expect(funnelQuery(query, { project: "test" }).sql).not.toContain("WITH RECURSIVE");
					await same(query);
				}
			}
		});

		it("counts more than in order", async () => {
			const [ordered] = await same(funnel({}));
			const [line] = await same(funnel({ order: "unordered" }));
			expect(line?.persons[0]).toBeGreaterThanOrEqual(ordered?.persons[0] as number);
			expect(line?.persons[2]).toBeGreaterThan(ordered?.persons[2] as number);
		});

		it("with exclusions, which clear what was counted", async () => {
			for (const seconds of [60, 3600, 86_400]) {
				const [plain] = await same(funnel({ order: "unordered", conversion_window_s: seconds }));
				const [line] = await same(
					funnel({
						order: "unordered",
						conversion_window_s: seconds,
						exclusions: [{ event: "purchase", from: 1, to: 3 }],
					}),
				);
				expect(line?.persons[2]).toBeLessThanOrEqual(plain?.persons[2] as number);
			}
		});

		it.each([
			["first_touch", { type: "first_touch" }],
			["last_touch", { type: "last_touch" }],
			["the first step", { type: "step", step: 1 }],
		] as const)("breaks down by %s", async (_, attribution) => {
			for (const exclusions of [[], [{ event: "purchase", from: 1, to: 3 }]]) {
				await same(
					funnel({
						order: "unordered",
						conversion_window_s: 3600,
						exclusions,
						breakdown: { property: { type: "event", key: "$browser" }, limit: 3, attribution },
					}),
				);
			}
		});

		it("assigns overlapping steps independently per breakdown and exclusion segment", async () => {
			for (const attribution of [
				{ type: "first_touch" },
				{ type: "last_touch" },
				{ type: "step", step: 1 },
				{ type: "all_events" },
			] as const) {
				await same(
					funnel({
						order: "unordered",
						steps: [
							{ event: "$pageview" },
							{
								event: "$pageview",
								filters: { type: "event", key: "$browser", operator: "exact", value: ["Chrome"] },
							},
							{ event: "signup" },
						],
						conversion_window_s: 3600,
						exclusions: [{ event: "purchase", from: 1, to: 3 }],
						breakdown: { property: { type: "event", key: "$browser" }, limit: 3, attribution },
					}),
				);
			}
		});
		it("with filtered steps of one event, which no event can both be", async () => {
			await same(
				funnel({
					order: "unordered",
					steps: [
						{
							event: "$pageview",
							filters: { type: "event", key: "$browser", operator: "exact", value: ["Chrome"] },
						},
						{
							event: "$pageview",
							filters: { type: "event", key: "$browser", operator: "exact", value: ["Firefox"] },
						},
						{ event: "click" },
					],
				}),
			);
		});
	});

	describe("time to convert", () => {
		const times = async (query: FunnelQuery) => {
			expect(checkDialect(funnelQuery(query, { project: "test" }).sql)).toEqual([]);
			const plan = funnelQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
			});
			const got = readFunnelTimes((await engine.run(plan)).rows);
			const want = referenceTimes(fixture, query);
			expect(got.bins).toEqual(want.bins);
			for (const at of ["average_seconds", "median_seconds"] as const) {
				const value = want[at];
				if (value === null) expect(got[at]).toBeNull();
				else expect(got[at]).toBeCloseTo(value, 3);
			}
			return got;
		};

		it.each([
			["ordered", undefined],
			["strict", "strict"],
			["unordered", "unordered"],
		] as const)("bins the times PostHog's function gives, %s", async (_, order) => {
			for (const view of [
				{ kind: "time_to_convert", from: 1, to: 3 },
				{ kind: "time_to_convert", from: 1, to: 2 },
				{ kind: "time_to_convert", from: 2, to: 3, bins: 7 },
			] as const) {
				const got = await times(funnel({ order, view, conversion_window_s: 86_400 }));
				expect(got.bins.reduce((a, [, persons]) => a + persons, 0)).toBeGreaterThan(0);
			}
		});

		it("with exclusions, and an empty answer as PostHog's", async () => {
			await times(
				funnel({
					view: { kind: "time_to_convert", from: 1, to: 3, bins: 90 },
					exclusions: [{ event: "purchase", from: 1, to: 3 }],
				}),
			);
			const empty = await times(
				funnel({
					view: { kind: "time_to_convert", from: 1, to: 2 },
					steps: [{ event: "signup" }, { event: "never sent" }],
				}),
			);
			expect(empty).toEqual({
				bins: [
					[0, 0],
					[60, 0],
				],
				average_seconds: null,
				median_seconds: null,
			});
		});
	});

	describe("trends", () => {
		const trends = async (query: FunnelQuery) => {
			expect(checkDialect(funnelQuery(query, { project: "test" }).sql)).toEqual([]);
			const plan = funnelQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
			});
			const got = readFunnelTrends(
				query,
				(await engine.run(plan)).rows,
				funnelPeriods(query).length,
			);
			const want = referenceTrends(fixture, query);
			const byKey = (lines: FunnelTrendLine[]) =>
				Object.fromEntries(lines.map((line) => [`${line.kind}/${line.bucket}`, line]));
			expect(byKey(got)).toEqual(byKey(want));
			expect(got.map((line) => line.bucket)).toEqual(want.map((line) => line.bucket));
			return got;
		};
		it.each(["ordered", "unordered"] as const)(
			"breaks a %s funnel's trends down by cohorts",
			async (order) => {
				const pro: CohortPlan = {
					conditions: {
						person: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
						negated: false,
					},
				};
				const got = await trends(
					funnel({
						order,
						view: day(),
						breakdown: {
							property: { type: "event", key: "$browser" },
							limit: 25,
							attribution: { type: "first_touch" },
							cohorts: [
								{ key: "1", plan: pro },
								{ key: "all", plan: null },
							],
						},
					}),
				);
				expect(got.map((line) => line.bucket).sort()).toEqual(["1", "all"]);
			},
		);

		const day = (more: Partial<Extract<FunnelQuery["view"], { kind: "trends" }>> = {}) =>
			({
				kind: "trends",
				from: 1,
				to: 3,
				interval: "day",
				zone: "UTC",
				week_start: "sunday",
				...more,
			}) as const;

		it("assigns overlapping unordered steps in trends", async () => {
			for (const seconds of [3600, 86400]) {
				await trends(
					funnel({
						order: "unordered",
						steps: [{ event: null }, { event: "click" }, { event: "signup" }],
						view: day(),
						conversion_window_s: seconds,
					}),
				);
				await trends(
					funnel({
						order: "unordered",
						steps: [{ event: "click" }, { event: "click" }, { event: "signup" }],
						view: day({ from: 1, to: 2 }),
						conversion_window_s: seconds,
						exclusions: [{ event: "purchase", from: 1, to: 3 }],
						breakdown: {
							property: { type: "event", key: "$browser" },
							limit: 3,
							attribution: { type: "step", step: 1 },
						},
					}),
				);
			}
		});
		it.each([
			["ordered", undefined],
			["strict", "strict"],
			["unordered", "unordered"],
		] as const)(
			"counts each period's entrants as PostHog's function does, %s",
			async (_, order) => {
				for (const seconds of [3600, 86_400]) {
					const [line] = await trends(funnel({ order, view: day(), conversion_window_s: seconds }));
					expect(line?.entered.some((n) => n > 0)).toBe(true);
					expect(line?.converted.some((n) => n > 0)).toBe(true);
				}
				await trends(funnel({ order, view: day({ from: 2, to: 3 }) }));
				await trends(funnel({ order, view: day({ from: 1, to: 2 }) }));
			},
		);

		it("by hour and week, in a zone of its own", async () => {
			await trends(funnel({ view: day({ interval: "hour" }), conversion_window_s: 3600 }));
			await trends(
				funnel({ view: day({ interval: "week", zone: "America/New_York", week_start: "monday" }) }),
			);
			await trends(funnel({ order: "unordered", view: day({ zone: "Asia/Kolkata" }) }));
		});

		it.each([
			["ordered", undefined],
			["strict", "strict"],
			["unordered", "unordered"],
		] as const)("with exclusions, %s", async (_, order) => {
			const exclusions =
				order === "unordered"
					? [{ event: "purchase", from: 1, to: 3 }]
					: [
							{ event: "$pageleave", from: 1, to: 2 },
							{ event: "purchase", from: 2, to: 3 },
						];
			for (const seconds of [60, 3600, 86_400])
				await trends(funnel({ order, view: day(), exclusions, conversion_window_s: seconds }));
		});

		it.each([
			["first_touch", { type: "first_touch" }, undefined],
			["last_touch", { type: "last_touch" }, "strict"],
			["step 2", { type: "step", step: 2 }, undefined],
			["the first step, unordered", { type: "step", step: 1 }, "unordered"],
		] as const)("breaks down by %s", async (_, attribution, order) => {
			const lines = await trends(
				funnel({
					order,
					view: day(),
					breakdown: { property: { type: "event", key: "$browser" }, limit: 3, attribution },
				}),
			);
			expect(lines.filter((line) => line.kind === 0)).toHaveLength(3);
		});
	});
});

// ---------------------------------------------------------------------------
// PostHog's own cases, from `products/product_analytics/backend/hogql_queries/
// funnels/test/` — `test_funnel_strict.py`, `test_funnel_unordered.py` and
// `test_funnel.py` — at 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2. Events its
// tests make without a time happen in the order made; here, a second apart.

type Made = [person: string, event: string, at?: string, properties?: Record<string, unknown>];

describe.skipIf(!hasDuckDb())("funnels, as PostHog's tests have them", () => {
	const dirs: string[] = [];
	afterAll(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	async function ask(
		events: Made[],
		steps: FunnelQuery["steps"] | string[],
		given: Partial<FunnelQuery> = {},
	): Promise<FunnelLine> {
		let next = Date.parse("2024-06-01T10:00:00Z");
		const fixture: Fixture = {
			events: events.map(([person, event, at, properties = {}], i) => ({
				event_id: `e${String(i).padStart(4, "0")}`,
				event,
				timestamp: at ? Date.parse(`${at.replace(" ", "T")}Z`) : (next += 1000),
				person_key: person,
				session_id: null,
				url: null,
				browser: null,
				properties,
				person_properties: {},
			})),
			overrides: new Map(),
			overrideRows: [],
			persons: [],
		};
		const dir = mkdtempSync(join(tmpdir(), "posthog-"));
		dirs.push(dir);
		const engine = new DuckDbEngine({ tables: writeFixture(fixture, dir) });
		const query: FunnelQuery = {
			window: { from: new Date("2024-06-01T00:00:00Z"), to: new Date("2024-06-02T00:00:00Z") },
			steps: steps.map((step) => (typeof step === "string" ? { event: step } : step)),
			conversion_window_s: 14 * 86_400,
			...given,
		};
		const plan = funnelQuery(query, { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" });
		const rows = (await engine.run(plan)).rows;
		if (query.view?.kind === "time_to_convert") times = readFunnelTimes(rows);
		if (query.view?.kind === "trends")
			periods = readFunnelTrends(query, rows, funnelPeriods(query).length)[0] as FunnelTrendLine;
		return readFunnel(query, rows)[0] as FunnelLine;
	}
	// What the last `ask` with a view answered.
	let times: FunnelTimes | null = null;
	let periods: FunnelTrendLine | null = null;
	const may2021 = { from: new Date("2021-05-01T00:00:00Z"), to: new Date("2021-05-14T00:00:00Z") };
	const exact = (key: string, value: string): FilterNode => ({
		type: "event",
		key,
		operator: "exact",
		value: [value],
	});

	describe("strict", () => {
		const strict = { order: "strict" } as const;

		it("counts only steps with nothing between them: test_basic_strict_funnel", async () => {
			const line = await ask(
				[
					["p1", "user signed up"],
					["p2", "$pageview"],
					["p2", "user signed up"],
					["p3", "user signed up"],
					["p3", "$pageview"],
					["p3", "blaah blaa"],
					["p3", "insight viewed"],
					["p4", "insight viewed"],
					["p4", "blaah blaa"],
					["p4", "$pageview"],
					["p4", "user signed up"],
					["p5", "$pageview"],
					["p5", "user signed up"],
					["p5", "blaah blaa"],
					["p5", "$pageview"],
					["p5", "insight viewed"],
					["p6", "blaah blaa"],
					["p6", "user signed up"],
					["p6", "blaah blaa"],
					["p6", "$pageview"],
					["p7", "blaah blaa"],
					["p7", "user signed up"],
					["p7", "$pageview"],
					["p7", "insight viewed"],
					["p7", "blaah blaa"],
					["p8", "insight viewed"],
					["p8", "$pageview"],
				],
				["user signed up", "$pageview", "insight viewed"],
				strict,
			);
			expect(line.persons).toEqual([7, 2, 1]);
		});

		it("with property-filtered steps: test_advanced_strict_funnel", async () => {
			const val = { key: "val" };
			const line = await ask(
				[
					["p1", "user signed up"],
					["p2", "user signed up"],
					["p2", "$pageview"],
					["p3", "user signed up"],
					["p3", "sign up", undefined, val],
					["p3", "sign up", undefined, { key: "val2" }],
					["p3", "$pageview"],
					["p3", "blaah blaa"],
					["p3", "insight viewed"],
					["p4", "blaah blaa"],
					["p4", "user signed up"],
					["p4", "sign up", undefined, val],
					["p4", "$pageview", undefined, val],
					["p4", "blaah blaa"],
					["p5", "blaah blaa"],
					["p5", "user signed up"],
					["p5", "sign up", undefined, val],
					["p5", "$pageview"],
					["p5", "blaah blaa"],
					["p6", "blaah blaa"],
					["p6", "user signed up"],
					["p6", "sign up", undefined, val],
					["p6", "$pageview"],
					["p6", "pageview", undefined, { key: "val1" }],
					["p7", "blaah blaa"],
					["p7", "user signed up"],
					["p7", "sign up", undefined, val],
					["p7", "$pageview"],
					["p7", "user signed up"],
					["p7", "pageview", undefined, val],
					["p8", "blaah blaa"],
					["p8", "user signed up"],
					["p8", "user signed up"],
					["p8", "sign up", undefined, val],
					["p8", "$pageview"],
					["p8", "pageview", undefined, val],
				],
				[
					{ event: "user signed up" },
					// PostHog's actions: an event with `key` of `val`.
					{ event: "sign up", filters: exact("key", "val") },
					{ event: "$pageview" },
					{ event: "pageview", filters: exact("key", "val") },
				],
				strict,
			);
			expect(line.persons).toEqual([8, 6, 5, 1]);
		});

		it("times each step from the last: test_basic_strict_funnel_conversion_times", async () => {
			const line = await ask(
				[
					["p1", "user signed up", "2021-05-02 00:00:00"],
					["p2", "user signed up", "2021-05-02 00:00:00"],
					["p2", "$pageview", "2021-05-02 01:00:00"],
					["p3", "user signed up", "2021-05-02 00:00:00"],
					["p3", "$pageview", "2021-05-02 02:00:00"],
					["p3", "insight viewed", "2021-05-02 04:00:00"],
				],
				["user signed up", "$pageview", "insight viewed"],
				{
					...strict,
					window: { from: new Date("2021-05-01T00:00:00Z"), to: new Date("2021-05-08T00:00:00Z") },
				},
			);
			expect(line.persons).toEqual([3, 2, 1]);
			expect(line.average_seconds).toEqual([5400, 7200]);
		});
	});

	describe("unordered", () => {
		const unordered = { order: "unordered" } as const;
		const eight: Made[] = [
			["p1", "user signed up"],
			["p2", "$pageview"],
			["p2", "user signed up"],
			["p3", "user signed up"],
			["p3", "$pageview"],
			["p3", "blaah blaa"],
			["p3", "insight viewed"],
			["p4", "insight viewed"],
			["p4", "$pageview"],
			["p4", "user signed up"],
			["p5", "$pageview"],
			["p5", "user signed up"],
			["p5", "blaah blaa"],
			["p5", "insight viewed"],
			["p6", "blaah blaa"],
			["p6", "insight viewed"],
			["p7", "$pageview"],
			["p7", "blaah blaa"],
			["p8", "insight viewed"],
			["p8", "$pageview"],
		];

		it("counts steps in any order: test_basic_unordered_funnel", async () => {
			const line = await ask(eight, ["user signed up", "$pageview", "insight viewed"], unordered);
			expect(line.persons).toEqual([8, 5, 3]);
		});

		it("with four steps: test_big_multi_step_unordered_funnel", async () => {
			const line = await ask(
				[
					["p1", "user signed up"],
					["p2", "$pageview"],
					["p2", "crying"],
					["p3", "user signed up"],
					["p3", "$pageview"],
					["p3", "blaah blaa"],
					["p3", "insight viewed"],
					["p4", "insight viewed"],
					["p4", "crying"],
					["p4", "user signed up"],
					["p5", "$pageview"],
					["p5", "user signed up"],
					["p5", "crying"],
					["p5", "insight viewed"],
					["p6", "blaah blaa"],
					["p6", "insight viewed"],
					["p7", "$pageview"],
					["p7", "blaah blaa"],
					["p8", "insight viewed"],
					["p8", "$pageview"],
				],
				["user signed up", "$pageview", "insight viewed", "crying"],
				unordered,
			);
			expect(line.persons).toEqual([8, 5, 3, 1]);
		});

		it("times the first completion: test_basic_unordered_funnel_conversion_times", async () => {
			const line = await ask(
				[
					["p1", "user signed up", "2021-05-02 00:00:00"],
					["p2", "$pageview", "2021-05-02 00:00:00"],
					["p2", "user signed up", "2021-05-02 01:00:00"],
					["p3", "insight viewed", "2021-05-02 00:00:00"],
					["p3", "user signed up", "2021-05-02 02:00:00"],
					["p3", "$pageview", "2021-05-02 04:00:00"],
					["p3", "$pageview", "2021-05-03 00:00:00"],
					["p3", "insight viewed", "2021-05-03 03:00:00"],
					["p3", "user signed up", "2021-05-03 06:00:00"],
				],
				["user signed up", "$pageview", "insight viewed"],
				{
					...unordered,
					conversion_window_s: 86_400,
					window: { from: new Date("2021-05-01T00:00:00Z"), to: new Date("2021-05-08T00:00:00Z") },
				},
			);
			expect(line.persons).toEqual([3, 2, 1]);
			expect(line.average_seconds).toEqual([5400, 7200]);
		});

		it("with steps of one event told apart by filters: test_funnel_unordered_entity_filters", async () => {
			const line = await ask(
				[
					["user", "user signed up", undefined, { prop_a: "some value" }],
					["user", "user signed up", undefined, { prop_b: "another value" }],
				],
				[
					{ event: "user signed up", filters: exact("prop_a", "some value") },
					{
						event: "user signed up",
						filters: { type: "event", key: "prop_b", operator: "icontains", value: ["another"] },
					},
				],
				unordered,
			);
			expect(line.persons).toEqual([1, 1]);
		});

		it("measures the window in seconds, not days: test_funnel_window_ignores_dst_transition", async () => {
			const line = await ask(
				[
					["user_1", "$pageview", "2024-03-01 15:10:00"],
					["user_1", "user signed up", "2024-03-15 14:27:00"],
				],
				["$pageview", "user signed up"],
				{
					...unordered,
					window: { from: new Date("2024-02-17T00:00:00Z"), to: new Date("2024-03-19T00:00:00Z") },
				},
			);
			expect(line.persons).toEqual([1, 1]);
			expect(line.average_seconds).toEqual([1_207_020]);
			expect(line.median_seconds).toEqual([1_207_020]);
		});

		it("is cleared by an exclusion: test_funnel_exclusions_full_window", async () => {
			const line = await ask(
				[
					["person1", "user signed up", "2021-05-01 01:00:00"],
					["person1", "paid", "2021-05-01 02:00:00"],
					["person2", "user signed up", "2021-05-01 03:00:00"],
					["person2", "x", "2021-05-01 03:30:00"],
					["person2", "paid", "2021-05-01 04:00:00"],
					["person3", "user signed up", "2021-05-01 05:00:00"],
					["person3", "paid", "2021-05-01 06:00:00"],
				],
				["user signed up", "paid"],
				{ ...unordered, window: may2021, exclusions: [{ event: "x", from: 1, to: 2 }] },
			);
			expect(line.persons).toEqual([3, 2]);
		});

		it("keeps a completion an exclusion follows: test_unordered_exclusion_after_completion", async () => {
			const line = await ask(
				[
					["person1", "user signed up", "2021-05-01 01:00:00"],
					["person1", "paid", "2021-05-01 02:00:00"],
					["person1", "left", "2021-05-01 03:00:00"],
					["person1", "x", "2021-05-01 04:00:00"],
					["person1", "left", "2021-05-01 05:00:00"],
				],
				["user signed up", "paid", "left"],
				{ ...unordered, window: may2021, exclusions: [{ event: "x", from: 1, to: 3 }] },
			);
			expect(line.persons).toEqual([1, 1, 1]);
		});

		it("loses what an exclusion clears: test_advanced_funnel_multiple_exclusions_between_steps", async () => {
			const line = await ask(
				[
					["person1", "user signed up", "2021-05-01 01:00:00"],
					["person1", "x", "2021-05-01 02:00:00"],
					["person1", "$pageview", "2021-05-01 03:00:00"],
					["person1", "insight viewed", "2021-05-01 04:00:00"],
					["person1", "y", "2021-05-01 04:30:00"],
					["person1", "invite teammate", "2021-05-01 05:00:00"],
					["person1", "pageview2", "2021-05-01 06:00:00"],
					["person2", "user signed up", "2021-05-01 01:00:00"],
					["person2", "y", "2021-05-01 01:30:00"],
					["person2", "$pageview", "2021-05-01 02:00:00"],
					["person2", "insight viewed", "2021-05-01 04:00:00"],
					["person2", "y", "2021-05-01 04:30:00"],
					["person2", "invite teammate", "2021-05-01 05:00:00"],
					["person2", "x", "2021-05-01 05:30:00"],
					["person2", "pageview2", "2021-05-01 06:00:00"],
					["person3", "user signed up", "2021-05-01 01:00:00"],
					["person3", "x", "2021-05-01 01:30:00"],
					["person3", "$pageview", "2021-05-01 02:00:00"],
					["person3", "insight viewed", "2021-05-01 04:00:00"],
					["person3", "invite teammate", "2021-05-01 05:00:00"],
					["person3", "x", "2021-05-01 05:30:00"],
					["person3", "pageview2", "2021-05-01 06:00:00"],
					["person4", "user signed up", "2021-05-01 01:00:00"],
					["person4", "$pageview", "2021-05-01 02:00:00"],
					["person4", "insight viewed", "2021-05-01 04:00:00"],
					["person4", "invite teammate", "2021-05-01 05:00:00"],
					["person4", "pageview2", "2021-05-01 06:00:00"],
					["person5", "user signed up", "2021-05-01 01:00:00"],
					["person5", "x", "2021-05-01 01:30:00"],
					["person5", "$pageview", "2021-05-01 02:00:00"],
					["person5", "x", "2021-05-01 02:30:00"],
					["person5", "insight viewed", "2021-05-01 04:00:00"],
					["person5", "y", "2021-05-01 04:30:00"],
					["person5", "invite teammate", "2021-05-01 05:00:00"],
					["person5", "x", "2021-05-01 05:30:00"],
					["person5", "pageview2", "2021-05-01 06:00:00"],
				],
				["user signed up", "$pageview", "insight viewed", "invite teammate", "pageview2"],
				{
					...unordered,
					window: may2021,
					exclusions: [
						{ event: "x", from: 1, to: 5 },
						{ event: "y", from: 1, to: 5 },
					],
				},
			);
			expect(line.persons).toEqual([5, 2, 1, 1, 1]);
		});

		it("refuses an exclusion short of every step: test_funnel_exclusions_invalid_params", async () => {
			await expect(
				ask([], ["user signed up", "paid", "blah"], {
					...unordered,
					exclusions: [{ event: "x", from: 1, to: 2 }],
				}),
			).rejects.toThrow(/span every step/);
		});
	});

	describe("time to convert", () => {
		const ttc = { kind: "time_to_convert", from: 1, to: 2 } as const;
		const june = { from: new Date("2021-06-07T00:00:00Z"), to: new Date("2021-06-14T00:00:00Z") };
		const three = ["step one", "step two", "step three"];
		const expected = {
			bins: [
				[2220, 2],
				[42510, 0],
				[82800, 1],
			],
			average_seconds: 29_540,
			median_seconds: 3600,
		};
		const abc: Made[] = [
			["user a", "step one", "2021-06-08 18:00:00"],
			["user a", "step two", "2021-06-08 19:00:00"],
			["user a", "step three", "2021-06-08 21:00:00"],
			["user b", "step one", "2021-06-09 13:00:00"],
			["user b", "step two", "2021-06-09 13:37:00"],
			["user c", "step one", "2021-06-11 07:00:00"],
			["user c", "step two", "2021-06-12 06:00:00"],
		];

		it("bins by the times' count, least and most: test_auto_bin_count_single_step", async () => {
			await ask(abc, three, { window: june, conversion_window_s: 7 * 86_400, view: ttc });
			expect(times).toEqual(expected);
		});

		it("bins as asked: test_custom_bin_count_single_step", async () => {
			await ask(abc, three, {
				window: june,
				conversion_window_s: 7 * 86_400,
				view: { ...ttc, bins: 7 },
			});
			expect(times?.bins).toEqual([
				[2220, 2],
				[13732, 0],
				[25244, 0],
				[36756, 0],
				[48268, 0],
				[59780, 0],
				[71292, 1],
				[82804, 0],
			]);
		});

		it("of a repeated step: test_auto_bin_count_single_step_duplicate_events", async () => {
			await ask(
				abc.map(([person, , at]) => [person, "step one", at] as Made),
				["step one", "step one", "step one"],
				{ window: june, conversion_window_s: 7 * 86_400, view: ttc },
			);
			expect(times).toEqual(expected);
		});

		it("unordered: test_basic_unordered", async () => {
			await ask(
				[
					["user a", "step three", "2021-06-08 18:00:00"],
					["user a", "step one", "2021-06-08 19:00:00"],
					["user a", "step two", "2021-06-08 21:00:00"],
					["user b", "step one", "2021-06-09 13:00:00"],
					["user b", "step two", "2021-06-09 13:37:00"],
					["user c", "step two", "2021-06-11 07:00:00"],
					["user c", "step one", "2021-06-12 06:00:00"],
				],
				three,
				{ window: june, conversion_window_s: 7 * 86_400, view: ttc, order: "unordered" },
			);
			expect(times).toEqual(expected);
		});

		it("strict: test_basic_strict", async () => {
			await ask(
				[
					...abc.slice(0, 5),
					["user b", "blah", "2021-06-09 13:38:00"],
					["user b", "step three", "2021-06-09 13:39:00"],
					...abc.slice(5),
					["user d", "step one", "2021-06-11 07:00:00"],
					["user d", "blah", "2021-06-12 07:00:00"],
					["user d", "step two", "2021-06-12 09:00:00"],
				],
				three,
				{ window: june, conversion_window_s: 7 * 86_400, view: ttc, order: "strict" },
			);
			expect(times).toEqual(expected);
		});
	});

	describe("trends", () => {
		const three = ["step one", "step two", "step three"];
		const trend = (
			from: number,
			to: number,
			more: Partial<Extract<FunnelQuery["view"], { kind: "trends" }>> = {},
		) =>
			({
				kind: "trends",
				from,
				to,
				interval: "day",
				zone: "UTC",
				week_start: "sunday",
				...more,
			}) as const;
		const days = (from: string, to: string, offset = "Z") => ({
			from: new Date(`${from}T00:00:00${offset}`),
			to: new Date(`${to}T00:00:00${offset}`),
		});
		const counts = () => [periods?.entered, periods?.converted];

		it("counts one who entered and went no further: test_only_one_user_reached_one_step", async () => {
			for (const [zone, offset] of [
				["UTC", "Z"],
				["US/Pacific", "-07:00"],
			] as const) {
				await ask([["user a", "step one", "2021-06-07 19:00:00"]], three, {
					window: days("2021-06-07", "2021-06-14", offset),
					conversion_window_s: 7 * 86_400,
					view: trend(1, 3, { zone }),
				});
				expect(counts()).toEqual([
					[1, 0, 0, 0, 0, 0, 0],
					[0, 0, 0, 0, 0, 0, 0],
				]);
			}
		});

		it("by the period each entered in: test_window_size_one_day", async () => {
			await ask(
				[
					["user_one", "step one", "2021-05-01 00:00:00"],
					["user_one", "step two", "2021-05-03 00:00:00"],
					["user_one", "step three", "2021-05-05 00:00:00"],
					["user_two", "step one", "2021-05-02 00:00:00"],
					["user_two", "step two", "2021-05-04 00:00:00"],
					["user_three", "step one", "2021-05-06 00:00:00"],
					["user_four", "step none", "2021-05-06 00:00:00"],
					["user_five", "step one", "2021-05-01 01:00:00"],
					["user_five", "step two", "2021-05-01 02:00:00"],
					["user_five", "step three", "2021-05-01 03:00:00"],
					["user_six", "step one", "2021-05-01 00:00:00"],
					["user_six", "step two", "2021-05-03 00:00:00"],
					["user_six", "step three", "2021-05-05 00:00:00"],
					["user_seven", "step one", "2021-05-02 00:00:00"],
					["user_seven", "step two", "2021-05-04 00:00:00"],
				],
				three,
				{
					window: days("2021-05-01", "2021-05-08"),
					conversion_window_s: 86_400,
					view: trend(1, 3),
				},
			);
			expect(counts()).toEqual([
				[3, 2, 0, 0, 0, 1, 0],
				[1, 0, 0, 0, 0, 0, 0],
			]);
		});

		it("once a period, however often: test_two_runs_by_single_user_in_one_period", async () => {
			await ask(
				[
					["user_one", "step one", "2021-05-01 00:00:00"],
					["user_one", "step two", "2021-05-01 01:00:00"],
					["user_one", "step three", "2021-05-01 02:00:00"],
					["user_one", "step one", "2021-05-01 13:00:00"],
					["user_one", "step two", "2021-05-01 14:00:00"],
					["user_one", "step three", "2021-05-01 15:00:00"],
				],
				three,
				{
					window: days("2021-05-01", "2021-05-02"),
					conversion_window_s: 86_400,
					view: trend(1, 3),
				},
			);
			expect(counts()).toEqual([[1], [1]]);
		});

		it("in order: test_steps_performed_in_period_but_in_reverse", async () => {
			await ask(
				[
					["user_one", "step three", "2021-05-01 01:00:00"],
					["user_one", "step two", "2021-05-01 02:00:00"],
					["user_one", "step one", "2021-05-01 03:00:00"],
				],
				three,
				{
					window: days("2021-05-01", "2021-05-02"),
					conversion_window_s: 86_400,
					view: trend(1, 3),
				},
			);
			expect(counts()).toEqual([[1], [0]]);
		});

		it.each([
			[
				"ordered",
				undefined,
				[
					["user_one", "step one", "2021-05-01 01:00:00"],
					["user_one", "step two", "2021-05-01 02:00:00"],
					["user_one", "step three", "2021-05-01 03:00:00"],
					["user_one", "step one", "2021-05-03 01:00:00"],
					["user_one", "step two", "2021-05-03 02:00:00"],
					["user_one", "step one", "2021-05-04 11:00:00"],
					["user_one", "step two", "2021-05-04 12:00:00"],
					["user_one", "step three", "2021-05-04 13:00:00"],
					["user_two", "step one", "2021-05-04 18:00:00"],
				],
			],
			[
				"unordered",
				"unordered",
				[
					["user_one", "step one", "2021-05-01 01:00:00"],
					["user_one", "step three", "2021-05-01 02:00:00"],
					["user_one", "step two", "2021-05-01 03:00:00"],
					["user_one", "step two", "2021-05-03 01:00:00"],
					["user_one", "step one", "2021-05-03 02:00:00"],
					["user_one", "step three", "2021-05-04 11:00:00"],
					["user_one", "step one", "2021-05-04 12:00:00"],
					["user_one", "step two", "2021-05-04 13:00:00"],
					["user_two", "step one", "2021-05-04 18:00:00"],
				],
			],
			[
				"strict",
				"strict",
				[
					["user_one", "step one", "2021-05-01 01:00:00"],
					["user_one", "step two", "2021-05-01 02:00:00"],
					["user_one", "step three", "2021-05-01 03:00:00"],
					["user_one", "step one", "2021-05-03 01:00:00"],
					["user_one", "step two", "2021-05-03 02:00:00"],
					["user_one", "blah", "2021-05-03 02:30:00"],
					["user_one", "step three", "2021-05-03 03:00:00"],
					["user_one", "step one", "2021-05-04 11:00:00"],
					["user_one", "step two", "2021-05-04 12:00:00"],
					["user_one", "step three", "2021-05-04 13:00:00"],
					["user_two", "step one", "2021-05-04 18:00:00"],
					["user_two", "blah", "2021-05-04 18:20:00"],
					["user_two", "step two", "2021-05-04 19:00:00"],
				],
			],
		] as const)(
			"one person in several periods, %s: test_one_person_in_multiple_periods_and_windows",
			async (_, order, made) => {
				await ask(made as unknown as Made[], three, {
					window: days("2021-05-01", "2021-05-05"),
					conversion_window_s: 86_400,
					view: trend(1, 3),
					...(order ? { order } : {}),
				});
				expect(counts()).toEqual([
					[1, 0, 1, 2],
					[1, 0, 0, 1],
				]);
			},
		);

		const fromAndTo: Made[] = [
			["user_one", "step one", "2021-05-01 01:00:00"],
			["user_one", "step two", "2021-05-02 02:00:00"],
			["user_one", "step three", "2021-05-02 03:00:00"],
			["user_two", "step one", "2021-05-01 01:00:00"],
			["user_three", "step two", "2021-05-02 02:00:00"],
			["user_three", "step three", "2021-05-02 03:00:00"],
			["user_four", "step one", "2021-05-02 01:00:00"],
			["user_four", "step two", "2021-05-02 02:00:00"],
		];
		it.each([
			[
				"test_from_second_step",
				2,
				3,
				[
					[1, 1],
					[1, 0],
				],
			],
			[
				"test_to_second_step",
				1,
				2,
				[
					[2, 1],
					[1, 1],
				],
			],
		] as const)("from and to a step: %s", async (_, from, to, expected) => {
			await ask(fromAndTo, three, {
				window: days("2021-05-01", "2021-05-03"),
				conversion_window_s: 3 * 86_400,
				view: trend(from, to),
			});
			expect(counts()).toEqual(expected);
		});

		it("in the period of the zone's day: test_timezones_trends", async () => {
			const made: Made[] = [
				["user_one", "step one", "2021-05-01 10:00:00"],
				["user_one", "step two", "2021-05-01 11:00:00"],
				["user_one", "step three", "2021-05-01 12:00:00"],
				["user_two", "step one", "2021-05-01 01:00:00"],
				["user_two", "step two", "2021-05-01 02:00:00"],
				["user_two", "step three", "2021-05-01 03:00:00"],
				["user_three", "step one", "2021-05-01 01:00:00"],
				["user_three", "step two", "2021-05-01 10:00:00"],
				["user_three", "step three", "2021-05-01 11:00:00"],
			];
			await ask(made, three, {
				window: days("2021-04-30", "2021-05-08"),
				conversion_window_s: 14 * 86_400,
				view: trend(1, 3),
			});
			expect([periods?.entered[1], periods?.converted[1]]).toEqual([3, 3]);
			await ask(made, three, {
				window: days("2021-04-30", "2021-05-08", "-07:00"),
				conversion_window_s: 14 * 86_400,
				view: trend(1, 3, { zone: "US/Pacific" }),
			});
			expect(counts().map((by) => by?.slice(0, 2))).toEqual([
				[2, 1],
				[2, 1],
			]);
		});

		it("in the zone's month: test_month_interval", async () => {
			for (const [zone, offset, at] of [
				["UTC", "Z", 4],
				["US/Pacific", "-08:00", 3],
			] as const) {
				await ask(
					[
						["user_one", "step one", "2020-05-01 00:00:00"],
						["user_one", "step two", "2020-05-01 01:00:00"],
						["user_one", "step three", "2020-05-01 02:00:00"],
					],
					three,
					{
						window: days("2020-01-01", "2020-07-02", offset),
						conversion_window_s: 7 * 86_400,
						view: trend(1, 3, { zone, interval: "month" }),
					},
				);
				const one = Array.from({ length: 7 }, (_, i) => (i === at ? 1 : 0));
				expect(counts()).toEqual([one, one]);
			}
		});

		it("with a window of hours: test_trend_for_hour_based_conversion_window", async () => {
			await ask(
				[
					["user_one", "step one", "2021-05-01 10:00:00"],
					["user_one", "step two", "2021-05-01 11:00:00"],
					["user_one", "step three", "2021-05-01 12:00:00"],
					["user_two", "step one", "2021-05-01 10:00:00"],
					["user_two", "step two", "2021-05-01 11:00:00"],
					["user_two", "step three", "2021-05-01 14:00:00"],
				],
				three,
				{
					window: days("2021-05-01", "2021-05-07"),
					conversion_window_s: 3 * 3600,
					view: trend(1, 3),
				},
			);
			expect(counts()).toEqual([
				[2, 0, 0, 0, 0, 0],
				[1, 0, 0, 0, 0, 0],
			]);
		});

		it("to a step reached out of order: test_funnel_trends_with_out_of_order_completion", async () => {
			await ask(
				[
					["user a", "step one", "2021-06-07 19:00:00"],
					["user a", "step three", "2021-06-07 20:00:00"],
					["user a", "step two", "2021-06-07 21:00:00"],
				],
				three,
				{
					window: days("2021-06-07", "2021-06-14"),
					conversion_window_s: 7 * 86_400,
					view: trend(1, 2),
				},
			);
			expect(counts()).toEqual([
				[1, 0, 0, 0, 0, 0, 0],
				[1, 0, 0, 0, 0, 0, 0],
			]);
		});

		it("not for a later step alone: test_funnel_with_long_interval_no_first_step", async () => {
			await ask(
				[
					["only_second_step", "added to cart", "2021-05-02 00:00:00"],
					["only_first_step", "user signed up", "2021-05-03 00:00:00"],
				],
				["user signed up", "added to cart"],
				{
					window: days("2021-05-01", "2021-05-08"),
					conversion_window_s: 3_122_064_000,
					view: trend(1, 2),
				},
			);
			expect(counts()).toEqual([
				[0, 0, 1, 0, 0, 0, 0],
				[0, 0, 0, 0, 0, 0, 0],
			]);
		});

		const tenSeconds = (made: Made[], steps: string[], from: number, to: number) =>
			ask(
				made.map(([person, event, at]) => [person ?? "user_one", event, `2021-05-${at}`] as Made),
				steps,
				{
					window: days("2021-05-01", "2021-05-14"),
					conversion_window_s: 10,
					view: trend(1, steps.length),
					exclusions: [{ event: "exclusion", from, to }],
				},
			);
		const one = ["step one", "step two"];
		it.each([
			[
				"test_funnel_exclusion_multiple_possible_no_end_event1",
				[
					["", "step one", "01 00:00:00"],
					["", "exclusion", "01 00:00:01"],
					["", "step one", "01 00:00:31"],
				],
				one,
				1,
				2,
				[1, 0],
				[0, 0],
			],
			[
				"test_funnel_exclusion_multiple_possible_no_end_event2",
				[
					["", "step one", "01 00:00:00"],
					["", "step one", "01 00:00:31"],
					["", "exclusion", "01 00:00:32"],
				],
				one,
				1,
				2,
				[1, 0],
				[0, 0],
			],
			[
				"test_funnel_exclusion_multiple_possible_no_end_event3",
				[
					["", "step one", "01 00:00:00"],
					["", "step one", "01 00:00:01"],
					["", "exclusion", "01 00:00:02"],
				],
				one,
				1,
				2,
				[0, 0],
				[0, 0],
			],
			[
				"test_exclusion_after_goal",
				[
					["", "step one", "01 00:00:00"],
					["", "step two", "01 00:00:01"],
					["", "step three", "01 00:00:03"],
					["", "step one", "01 00:00:04"],
					["", "step two", "01 00:00:05"],
					["", "exclusion", "01 00:00:06"],
					["", "step three", "01 00:00:07"],
				],
				three,
				2,
				3,
				[1, 0],
				[1, 0],
			],
			[
				"test_exclusion_multiday_completion_on_first_day",
				[
					["", "step one", "01 00:00:00"],
					["", "step two", "01 00:00:01"],
					["", "step one", "02 00:00:04"],
					["", "exclusion", "02 00:00:05"],
					["", "step two", "02 00:00:06"],
				],
				one,
				1,
				2,
				[1, 0],
				[1, 0],
			],
			[
				"test_exclusion_multiday_completion_on_second_day",
				[
					["", "step one", "01 00:00:00"],
					["", "exclusion", "01 00:00:01"],
					["", "step two", "01 00:00:02"],
					["", "step one", "02 00:00:04"],
					["", "step two", "02 00:00:06"],
				],
				one,
				1,
				2,
				[0, 1],
				[0, 1],
			],
			[
				"test_exclusion_multiday_partial_first_day_exclusion_second_day",
				[
					["", "step one", "01 00:00:00"],
					["", "step one", "02 00:00:30"],
					["", "exclusion", "02 00:00:31"],
					["", "step two", "02 00:00:32"],
				],
				one,
				1,
				2,
				[0, 0],
				[0, 0],
			],
			[
				"test_exclusion_multiday_partial_first_day_open_exclusion_second_day",
				[
					["", "step one", "01 00:00:00"],
					["", "step one", "02 00:00:30"],
					["", "exclusion", "02 00:00:31"],
				],
				one,
				1,
				2,
				[1, 0],
				[0, 0],
			],
			[
				"test_open_exclusion_multiday",
				[
					["", "step one", "01 00:00:00"],
					["", "step two", "01 00:00:01"],
					["", "step one", "02 00:00:04"],
					["", "step two", "02 00:00:05"],
					["", "exclusion", "02 00:00:06"],
				],
				three,
				2,
				3,
				[1, 0],
				[0, 0],
			],
			[
				"test_excluded_completion",
				[
					["", "step one", "01 00:00:00"],
					["", "exclusion", "01 00:00:11"],
					["", "step one", "01 00:00:12"],
					["", "exclusion", "01 00:00:13"],
					["", "step two", "01 00:00:14"],
				],
				one,
				1,
				2,
				[0, 0],
				[0, 0],
			],
			[
				"test_excluded_after_time_expires",
				[
					["", "step one", "01 00:00:00"],
					["", "exclusion", "01 00:00:11"],
					["", "step two", "01 00:00:12"],
				],
				one,
				1,
				2,
				[1, 0],
				[0, 0],
			],
		] as const)("with exclusions: %s", async (_, made, steps, from, to, entered, converted) => {
			await tenSeconds(
				made.map(([, event, at]) => ["user_one", event, at] as Made),
				[...steps],
				from,
				to,
			);
			expect(counts().map((by) => by?.slice(0, 2))).toEqual([entered, converted]);
		});

		it("with exclusions over a day: test_funnel_exclusion_no_end_event", async () => {
			await ask(
				[
					["person1", "user signed up", "2021-05-01 01:00:00"],
					["person1", "paid", "2021-05-01 02:00:00"],
					["person2", "user signed up", "2021-05-01 03:00:00"],
					["person2", "x", "2021-05-01 03:30:00"],
					["person2", "paid", "2021-05-01 04:00:00"],
					["person3", "user signed up", "2021-05-01 05:00:00"],
					["person3", "x", "2021-05-01 06:00:00"],
					["person4", "user signed up", "2021-05-01 07:00:00"],
					["person4", "x", "2021-05-02 08:00:00"],
				],
				["user signed up", "paid"],
				{
					window: days("2021-05-01", "2021-05-14"),
					conversion_window_s: 86_400,
					view: trend(1, 2),
					exclusions: [{ event: "x", from: 1, to: 2 }],
				},
			);
			expect(counts().map((by) => by?.slice(0, 2))).toEqual([
				[2, 0],
				[1, 0],
			]);
		});

		it("with a short window and exclusion: test_short_exclusions", async () => {
			await ask(
				[
					["user_one", "step one", "2021-05-01 00:00:00"],
					["user_one", "exclusion", "2021-05-01 00:00:01"],
					["user_one", "step two", "2021-05-01 00:00:31"],
					["user_one", "step one", "2021-05-01 01:00:00"],
					["user_one", "step two", "2021-05-01 01:00:29"],
				],
				one,
				{
					window: days("2021-05-01", "2021-05-14"),
					conversion_window_s: 30,
					view: trend(1, 2),
					exclusions: [{ event: "exclusion", from: 1, to: 2 }],
				},
			);
			expect(counts().map((by) => by?.slice(0, 2))).toEqual([
				[1, 0],
				[1, 0],
			]);
		});
	});

	describe("exclusions", () => {
		const signedUpPaid = ["user signed up", "paid"];

		it("leave out who did one in the window: test_funnel_exclusion_no_end_event", async () => {
			const line = await ask(
				[
					["person1", "user signed up", "2021-05-01 01:00:00"],
					["person1", "paid", "2021-05-01 02:00:00"],
					["person2", "user signed up", "2021-05-01 03:00:00"],
					["person2", "x", "2021-05-01 03:30:00"],
					["person2", "paid", "2021-05-01 04:00:00"],
					["person3", "user signed up", "2021-05-01 05:00:00"],
					["person3", "x", "2021-05-01 06:00:00"],
					["person4", "user signed up", "2021-05-01 07:00:00"],
					["person4", "x", "2021-05-02 08:00:00"],
				],
				signedUpPaid,
				{
					window: may2021,
					conversion_window_s: 86_400,
					exclusions: [{ event: "x", from: 1, to: 2 }],
				},
			);
			expect(line.persons).toEqual([2, 1]);
		});

		it("and only them: test_funnel_exclusions_full_window", async () => {
			const line = await ask(
				[
					["person1", "user signed up", "2021-05-01 01:00:00"],
					["person1", "paid", "2021-05-01 02:00:00"],
					["person2", "user signed up", "2021-05-01 03:00:00"],
					["person2", "x 1 name with numbers 2", "2021-05-01 03:30:00"],
					["person2", "paid", "2021-05-01 04:00:00"],
					["person3", "user signed up", "2021-05-01 05:00:00"],
					["person3", "paid", "2021-05-01 06:00:00"],
				],
				signedUpPaid,
				{ window: may2021, exclusions: [{ event: "x 1 name with numbers 2", from: 1, to: 2 }] },
			);
			expect(line.persons).toEqual([2, 2]);
		});

		const tenSeconds = (made: Made[]) =>
			ask(made, ["step one", "step two"], {
				window: { from: new Date("2021-05-01T00:00:00Z"), to: new Date("2021-05-14T00:00:00Z") },
				conversion_window_s: 10,
				exclusions: [{ event: "exclusion", from: 1, to: 2 }],
			});

		it.each([
			[
				"test_funnel_exclusion_multiple_possible_no_end_event1",
				["00:00:00", "step one", "00:00:01", "exclusion", "00:00:31", "step one"],
				[1, 0],
			],
			[
				"test_funnel_exclusion_multiple_possible_no_end_event2",
				["00:00:00", "step one", "00:00:31", "step one", "00:00:32", "exclusion"],
				[1, 0],
			],
			[
				"test_funnel_exclusion_multiple_possible_no_end_event3",
				["00:00:00", "step one", "00:00:01", "step one", "00:00:02", "exclusion"],
				[0, 0],
			],
			[
				"test_excluded_completion",
				[
					"00:00:00",
					"step one",
					"00:00:11",
					"exclusion",
					"00:00:12",
					"step one",
					"00:00:13",
					"exclusion",
					"00:00:14",
					"step two",
				],
				[0, 0],
			],
			[
				"test_excluded_after_time_expires",
				["00:00:00", "step one", "00:00:11", "exclusion", "00:00:12", "step two"],
				[1, 0],
			],
		])("weigh the attempt they fall in: %s", async (_, pairs, persons) => {
			const made: Made[] = [];
			for (let i = 0; i < pairs.length; i += 2)
				made.push(["user_one", pairs[i + 1] as string, `2021-05-01 ${pairs[i]}`]);
			expect((await tenSeconds(made)).persons).toEqual(persons);
		});

		it("let a later attempt through: test_short_exclusions", async () => {
			const line = await ask(
				[
					["user_one", "step one", "2021-05-01 00:00:00"],
					["user_one", "exclusion", "2021-05-01 00:00:01"],
					["user_one", "step two", "2021-05-01 00:00:31"],
					["user_one", "step one", "2021-05-01 01:00:00"],
					["user_one", "step two", "2021-05-01 01:00:29"],
				],
				["step one", "step two"],
				{
					window: may2021,
					conversion_window_s: 30,
					exclusions: [{ event: "exclusion", from: 1, to: 2 }],
				},
			);
			expect(line.persons[1]).toBe(1);
			expect(line.average_seconds).toEqual([29]);
		});

		it("by their filters: test_exclusion_with_property_filter", async () => {
			const journey = (person: string, value?: string): Made[] => [
				[person, "step one", "2021-05-01 00:00:00"],
				...(value === undefined
					? []
					: ([
							[person, "exclusion", "2021-05-01 00:00:01", { exclude_me: value }],
							[person, "step two", "2021-05-01 00:00:02"],
						] as Made[])),
			];
			const line = await ask(
				[
					...journey("user_excluded", "true"),
					...journey("user_excluded_also", "yes"),
					...journey("user_first_step"),
					...journey("user_included", "false"),
				],
				["step one", "step two"],
				{
					window: { from: new Date("2021-05-01T00:00:00Z"), to: new Date("2021-05-02T00:00:00Z") },
					conversion_window_s: 10,
					exclusions: [
						{ event: "exclusion", filters: exact("exclude_me", "true"), from: 1, to: 2 },
						{ event: "exclusion", filters: exact("exclude_me", "yes"), from: 1, to: 2 },
					],
				},
			);
			expect(line.persons).toEqual([2, 1]);
		});

		it("not at an instant with a step: test_multiple_events_same_timestamp_exclusions", async () => {
			const made: Made[] = [
				["test", "step zero", "2024-01-10 12:00:00"],
				...Array.from({ length: 30 }, (): Made => ["test", "step one", "2024-01-10 12:01:00"]),
				["test", "exclusion", "2024-01-10 12:01:00"],
				["test", "step two", "2024-01-10 12:01:00"],
				["test", "step three", "2024-01-10 12:02:00"],
			];
			for (const [from, to] of [
				[1, 2],
				[2, 3],
			] as const) {
				const line = await ask(made, ["step zero", "step one", "step two", "step three"], {
					window: { from: new Date("2024-01-10T00:00:00Z"), to: new Date("2024-01-12T00:00:00Z") },
					exclusions: [{ event: "exclusion", from, to }],
				});
				expect(line.persons[3]).toBe(1);
			}
		});

		describe("between steps: test_advanced_funnel_exclusions_between_steps", () => {
			const made: Made[] = [
				["person1", "user signed up", "2021-05-01 01:00:00"],
				["person1", "$pageview", "2021-05-01 02:00:00"],
				["person1", "x", "2021-05-01 03:00:00"],
				["person1", "insight viewed", "2021-05-01 04:00:00"],
				["person1", "x", "2021-05-01 04:30:00"],
				["person1", "invite teammate", "2021-05-01 05:00:00"],
				["person1", "x", "2021-05-01 05:30:00"],
				["person1", "pageview2", "2021-05-01 06:00:00"],
				["person2", "user signed up", "2021-05-01 01:00:00"],
				["person2", "$pageview", "2021-05-01 02:00:00"],
				["person2", "insight viewed", "2021-05-01 04:00:00"],
				["person2", "x", "2021-05-01 04:30:00"],
				["person2", "invite teammate", "2021-05-01 05:00:00"],
				["person2", "x", "2021-05-01 05:30:00"],
				["person2", "pageview2", "2021-05-01 06:00:00"],
				["person3", "user signed up", "2021-05-01 01:00:00"],
				["person3", "x", "2021-05-01 01:30:00"],
				["person3", "$pageview", "2021-05-01 02:00:00"],
				["person3", "insight viewed", "2021-05-01 04:00:00"],
				["person3", "invite teammate", "2021-05-01 05:00:00"],
				["person3", "x", "2021-05-01 05:30:00"],
				["person3", "pageview2", "2021-05-01 06:00:00"],
			];
			const five = [
				"user signed up",
				"$pageview",
				"insight viewed",
				"invite teammate",
				"pageview2",
			];
			// PostHog's 0-based steps, here 1-based.
			it.each([
				["0 and 1", 1, 2, 2],
				["1 and 2", 2, 3, 2],
				["2 and 3", 3, 4, 1],
				["3 and 4", 4, 5, 0],
				["1 and 3", 2, 4, 1],
			])("%s", async (_, from, to, count) => {
				const line = await ask(made, five, {
					window: may2021,
					exclusions: [{ event: "x", from, to }],
				});
				expect(line.persons[0]).toBe(count);
				expect(line.persons[4]).toBe(count);
			});
		});

		it("of several kinds: test_advanced_funnel_multiple_exclusions_between_steps", async () => {
			const made: Made[] = [
				["person1", "user signed up", "2021-05-01 01:00:00"],
				["person1", "x", "2021-05-01 02:00:00"],
				["person1", "$pageview", "2021-05-01 03:00:00"],
				["person1", "insight viewed", "2021-05-01 04:00:00"],
				["person1", "y", "2021-05-01 04:30:00"],
				["person1", "invite teammate", "2021-05-01 05:00:00"],
				["person1", "pageview2", "2021-05-01 06:00:00"],
				["person2", "user signed up", "2021-05-01 01:00:00"],
				["person2", "y", "2021-05-01 01:30:00"],
				["person2", "$pageview", "2021-05-01 02:00:00"],
				["person2", "insight viewed", "2021-05-01 04:00:00"],
				["person2", "y", "2021-05-01 04:30:00"],
				["person2", "invite teammate", "2021-05-01 05:00:00"],
				["person2", "x", "2021-05-01 05:30:00"],
				["person2", "pageview2", "2021-05-01 06:00:00"],
				["person3", "user signed up", "2021-05-01 01:00:00"],
				["person3", "x", "2021-05-01 01:30:00"],
				["person3", "$pageview", "2021-05-01 02:00:00"],
				["person3", "insight viewed", "2021-05-01 04:00:00"],
				["person3", "invite teammate", "2021-05-01 05:00:00"],
				["person3", "x", "2021-05-01 05:30:00"],
				["person3", "pageview2", "2021-05-01 06:00:00"],
				["person4", "user signed up", "2021-05-01 01:00:00"],
				["person4", "$pageview", "2021-05-01 02:00:00"],
				["person4", "insight viewed", "2021-05-01 04:00:00"],
				["person4", "invite teammate", "2021-05-01 05:00:00"],
				["person4", "pageview2", "2021-05-01 06:00:00"],
			];
			const five = [
				"user signed up",
				"$pageview",
				"insight viewed",
				"invite teammate",
				"pageview2",
			];
			for (const exclusions of [
				[
					{ event: "x", from: 1, to: 2 },
					{ event: "y", from: 3, to: 4 },
				],
				[
					{ event: "x", from: 1, to: 2 },
					{ event: "y", from: 1, to: 2 },
				],
				[
					{ event: "x", from: 1, to: 5 },
					{ event: "y", from: 1, to: 5 },
				],
			]) {
				const line = await ask(made, five, { window: may2021, exclusions });
				expect(line.persons[0]).toBe(1);
				expect(line.persons[4]).toBe(1);
			}
		});

		it.each([
			["same step", 1, 1],
			["end step out of range", 2, 3],
			["reversed steps", 2, 1],
		])(
			"are refused when out of range, %s: test_funnel_exclusions_invalid_params",
			async (_, from, to) => {
				await expect(
					ask([], signedUpPaid, { exclusions: [{ event: "x", from, to }] }),
				).rejects.toThrow(/between two of the funnel's steps/);
			},
		);
	});
});

// ---------------------------------------------------------------------------
// PostHog's own group cases (`test_funnel.py`, `breakdown_cases.py`), event
// for event: `$group_0` as the type `organization`.

describe.skipIf(!hasDuckDb())("groups, as PostHog's funnels test them", () => {
	/** `_create_groups`. */
	const GROUPS: MadeGroup[] = [
		{ type: "organization", key: "org:5", properties: { industry: "finance" }, at: "2020-01-01" },
		{
			type: "organization",
			key: "org:6",
			properties: { industry: "technology" },
			at: "2020-01-01",
		},
		{ type: "company", key: "company:1", at: "2020-01-01" },
		{ type: "company", key: "company:2", at: "2020-01-01" },
	];
	const answer = async (events: MadeEvent[], given: Partial<FunnelQuery>) => {
		const { engine, done } = madeEngine(events, GROUPS);
		try {
			const query: FunnelQuery = {
				window: { from: new Date("2020-01-01T00:00:00Z"), to: new Date("2020-01-15T00:00:00Z") },
				steps: [{ event: "user signed up" }, { event: "paid" }],
				conversion_window_s: 14 * 86_400,
				...given,
			};
			const plan = funnelQuery(query, {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "duckdb",
			});
			return readFunnel(query, (await engine.run(plan)).rows);
		} finally {
			done();
		}
	};
	const event = (person: string, name: string, at: string, org?: string): MadeEvent => ({
		person,
		event: name,
		at,
		...(org ? { groups: { organization: org } } : {}),
	});
	const organizations = { aggregation: "organization" } as const;

	it("takes each group through the funnel, whoever did its steps (`test_funnel_aggregation_with_groups`)", async () => {
		const [line] = await answer(
			[
				event("user_1", "user signed up", "2020-01-02 14:00", "org:5"),
				// Another group: another step 1.
				event("user_1", "user signed up", "2020-01-10 14:00", "org:6"),
				event("user_2", "paid", "2020-01-03 14:00", "org:5"),
			],
			organizations,
		);
		expect(line?.persons).toEqual([2, 1]);
		expect(line?.average_seconds).toEqual([86_400]);
	});

	it("keeps each group's steps to its own events (`test_funnel_aggregation_with_groups_across_persons`)", async () => {
		const [line] = await answer(
			[
				event("user_1", "user signed up", "2020-01-02 14:00", "org:5"),
				event("user_1", "paid", "2020-01-03 14:00", "org:6"),
				event("user_2", "user signed up", "2020-01-02 14:00", "org:6"),
				event("user_2", "paid", "2020-01-03 14:00", "org:5"),
			],
			{
				...organizations,
				filters: {
					type: "group",
					group_type: "organization",
					key: "industry",
					operator: "exact",
					value: ["finance"],
				},
			},
		);
		expect(line?.persons).toEqual([1, 1]);
	});

	it("leaves out events in no group, rather than lump them together (`test_funnel_aggregation_with_groups_and_ungrouped_events`)", async () => {
		const [line] = await answer(
			[
				event("user_1", "user signed up", "2020-01-02 14:00", "org:5"),
				event("user_1", "paid", "2020-01-03 14:00", "org:5"),
				event("user_2", "user signed up", "2020-01-02 14:00"),
				event("user_3", "paid", "2020-01-03 14:00"),
				event("user_4", "user signed up", "2020-01-02 14:00"),
				event("user_4", "paid", "2020-01-03 14:00"),
			],
			organizations,
		);
		expect(line?.persons).toEqual([1, 1]);
	});

	const movie = (person3: MadeEvent[]): MadeEvent[] => [
		event("person1", "sign up", "2020-01-01 12:00", "org:5"),
		event("person1", "play movie", "2020-01-01 13:00", "org:5"),
		event("person1", "buy", "2020-01-01 15:00", "org:5"),
		event("person2", "sign up", "2020-01-02 14:00", "org:6"),
		event("person2", "play movie", "2020-01-02 16:00", "org:6"),
		...person3,
	];
	const byIndustry = (order: FunnelQuery["order"], more: Partial<FunnelQuery> = {}) => ({
		window: { from: new Date("2020-01-01T00:00:00Z"), to: new Date("2020-01-09T00:00:00Z") },
		steps: [{ event: "sign up" }, { event: "play movie" }, { event: "buy" }],
		order,
		breakdown: {
			property: { type: "group", group_type: "organization", key: "industry" } as const,
			limit: 25,
			attribution: { type: "first_touch" } as const,
		},
		...more,
	});
	const lines = (got: FunnelLine[]) =>
		Object.fromEntries(
			got.map((line) => [
				String(line.bucket),
				{ persons: line.persons, average: line.average_seconds, median: line.median_seconds },
			]),
		);

	it.each(["ordered", "strict", "unordered"] as const)(
		"breaks a %s funnel down by a group property (`test_funnel_breakdown_group`)",
		async (order) => {
			const got = await answer(
				movie([event("person3", "sign up", "2020-01-02 14:00", "org:6")]),
				byIndustry(order),
			);
			expect(lines(got)).toEqual({
				finance: { persons: [1, 1, 1], average: [3600, 7200], median: [3600, 7200] },
				technology: { persons: [2, 1, 0], average: [7200, null], median: [7200, null] },
			});
		},
	);

	it.each(["ordered", "strict", "unordered"] as const)(
		"breaks a %s funnel of groups down by a group property (`test_funnel_aggregate_by_groups_breakdown_group`)",
		async (order) => {
			const got = await answer(
				movie([event("person3", "buy", "2020-01-02 18:00", "org:6")]),
				byIndustry(order, organizations),
			);
			expect(lines(got)).toEqual({
				finance: { persons: [1, 1, 1], average: [3600, 7200], median: [3600, 7200] },
				technology: { persons: [1, 1, 1], average: [7200, 7200], median: [7200, 7200] },
			});
		},
	);
});
