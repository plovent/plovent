/**
 * A funnel, on PostHog's definition: API.md §5.4, and PostHog's own funnel
 * function, the Rust in `funnel-udf/src/steps.rs` and `unordered_steps.rs`
 * that computes every funnel it shows. R2 SQL cannot run a function of ours,
 * so this is that function in window functions.
 *
 * ## What the function does, and how this does it
 *
 * It walks each person's events in time order, and keeps, for every step, the
 * attempt that most recently reached it. Every step-1 event starts an attempt.
 * An event of step *k* moves the attempt holding step *k*−1 on to *k*, if it
 * falls within the conversion window of that attempt's first event, window
 * end included. An event never moves its own attempt twice, and an attempt
 * already at *k* is not moved there again. Same-instant events of different
 * steps are taken in step order.
 *
 * The attempt holding a step is always the one that started latest, since a
 * later start leaves more of the window. So here, level by level, each event
 * row of step *k* takes the latest start among the rows before it that
 * reached *k*−1 — `max(…) OVER (… ROWS BETWEEN UNBOUNDED PRECEDING AND 1
 * PRECEDING)`, ordered by time and then by step, so a row never sees itself.
 * A person's furthest step is the furthest any row reached.
 *
 * Times between steps are the function's too: those of the first attempt to
 * reach the person's furthest step, each step at the moment the attempt
 * first reached it. That needs each level's first-reaching rows marked, so an
 * attempt reaching a step again later does not move its times. Every value
 * carried this way only grows along a person's rows, so the latest
 * first-reaching row holds the maximum of each, and `max` carries them.
 * Times of zero are left out of averages and medians, as PostHog's
 * `groupArrayIf(timings[i], timings[i] > 0)` leaves them out.
 *
 * One difference. When several of a person's events share a millisecond and
 * are different steps, the function takes each (event, step) pair on its
 * own, in step order, so an event that can be step 1 or step 3 can be step 3
 * after another event of the same instant was step 2. Here each event is
 * taken whole, in the order of the first step it can be, which is what the
 * function does with an instant's events that are all the same steps. The two
 * part only for a funnel that repeats an event, and only on those ties: 7 of
 * 55 people converting in a made-up three-step funnel with a tie in one event
 * in six (`funnels.test.ts`), in their times, not in whether they converted.
 *
 * ## Strict
 *
 * A strict funnel reads every event, not only the steps': after each event,
 * only the steps that event can be keep their attempts. `strictLevels` says
 * how.
 *
 * ## Exclusions
 *
 * An exclusion between steps k−1 and k stops the attempt holding k−1 if it
 * falls in that attempt's window before the attempt reached k. A stopped
 * attempt goes no further, though reaching k still counts as reaching it.
 * Here, among the rows that share the attempt held at k−1, whichever comes
 * first, an exclusion or an event of step k in its window, decides. A strict
 * funnel needs none of that: an exclusion is an event between two steps, so
 * it breaks the attempt anyway.
 *
 * What a person counts as is the function's `max_step`. That is the first
 * attempt to reach the furthest step any attempt reached, stopped or not.
 * While it is stopped, the next attempt to reach that step unstopped
 * replaces it. An exclusion in its window before the next step stops it, and
 * a person whose `max_step` ends stopped is left out of the funnel, as
 * PostHog leaves them. Here that is a pass over the furthest step's
 * unstopped arrivals and its exclusions, in order. Each run of arrivals is
 * held by its first, and the next run of exclusions stops that one if its
 * first falls in its window. The person's is the first not stopped.
 *
 * An exclusion counts for nothing at an instant the person also had an event
 * that is something else, as the function drops exclusions from such an
 * instant.
 *
 * ## Unordered
 *
 * PostHog's unordered function (`unordered_steps.rs`) keeps, for each step,
 * the person's events of it within the conversion window of their latest
 * event, and counts the steps that have one; an exclusion clears them all. A
 * person gets the most steps it counted. Their times are those of the first
 * count of that many: each step's earliest event in the window, in time
 * order.
 * - Each event fills at most one step. When steps overlap, `assignUnordered`
 *   chooses the eligible step whose last event is oldest, empty steps first.
 * - The function notes a count only when it lets an event go from the
 *   window, or at the person's last event. So a count that an exclusion
 *   clears before any event went is lost.
 * - Where events leave the window is a second copy of each one, a window
 *   later, among the rows (`UNION ALL`). The same copies give each step's
 *   earliest event in the window.
 *
 * ## Views
 *
 * - Time to convert: each person's time from one step to another, on the
 *   attempt the steps are timed by, binned as PostHog bins them, in one pass
 *   with windows over every time (`count(*) OVER ()` and the like).
 * - Trends: PostHog's trends functions (`trends.rs`, `unordered_trends.rs`)
 *   make each period people entered in a funnel of its own. An ordered or
 *   strict funnel's rows are read once for each of the person's entry
 *   periods they can reach (`evp`), each a partition, and the levels run as
 *   above. The trends function's exclusions differ: a period whose furthest
 *   attempt was stopped counts not at all, and one that went on past an
 *   exclusion loses the person's other periods that did not convert
 *   (`trendRunCtes`). An unordered funnel's needs no copies: each step event
 *   notes, for its own period, the steps in the window from it on.
 *
 * ## Breakdowns
 *
 * - `first_touch` and `last_touch`: the value on the person's first, or last,
 *   funnel event that has one, as PostHog's `argMinIf`/`argMaxIf`. Exclusions
 *   are funnel events here, as they are PostHog's; a strict funnel's other
 *   events are not.
 * - `step`: the person is counted once per value their events of that step
 *   had, and in each, only an event with that value can be that step. PostHog
 *   also counts everyone with any other funnel event under the empty value,
 *   which puts nearly every person in it for the steps before; here a person
 *   is under the null value only for a null-valued event of that step, or
 *   when they never reached it.
 * - In an unordered funnel only the first step can be attributed, as PostHog
 *   allows: the person is counted once per value their steps' events had,
 *   and in each, an event with another value counts only while the window
 *   holds an event with that one.
 *
 * Values rank by persons at the last step, then the one before, and so on, as
 * PostHog orders them. The null value is kept apart and "other" holds the rest,
 * each person once, however many of its values they had.
 *
 * ## Matched events
 *
 * With `include_recordings`, a step's actors are listed with their counted
 * attempt's event of the step (PostHog's `matched_events_array[step]`). It
 * is carried with the attempt as the step's time is, beside it: a key that
 * sorts as the time and names the event (`keyedSql`), so whatever carries
 * the time carries the event, and the funnel's events are read once.
 *
 * ## Weights
 *
 * In a weighted project (`common.ts`'s `weight`), each person goes through
 * the funnel as ever, their furthest step, times and value their own, as a
 * sampled person is kept whole; then each counts as many people as they
 * stand for, their least weight `w`: at each step, in each value's rank, in
 * each period and in each bin. Times' means are weighted, and their medians
 * `weightedQuantile`'s, each person's time as many times over. A group, or
 * an expression's value other than a session's id, counts once, as copies
 * of its people would share it.
 */

import { quantizeWindow } from "./catalog.ts";
import {
	type Built,
	built,
	overridesCte,
	overridesSince,
	PERSON,
	periodIndexSql,
	personJoins,
	personsNowCte,
	sideScans,
	unique,
	weight,
	windowScanOf,
	windowSql,
} from "./common.ts";
import { type Dialect, literal, type PeriodUnit } from "./dialect.ts";
import {
	actionsApart,
	allOf,
	CohortJoins,
	expressionSql,
	filterColumns,
	filterNames,
	type FilterNode,
	filterProperties,
	filterScans,
	filterSql,
	type Property,
	type SqlExpression,
	type RowContext,
} from "./filters.ts";
import {
	type BreakdownPart,
	breakdownProperties,
	breakdownSql,
	partColumns,
} from "./breakdowns.ts";
import { membersSql } from "./cohorts.ts";
import { funnelStage } from "./basin-funnel.ts";
import { firstRows } from "./firsts.ts";
import type { CohortLine } from "./trends.ts";
import { groupAliases, groupJoins, groupKeySql, groupScans, groupTypesOf } from "./groups.ts";
import { personRevenueJoin } from "./person-revenue.ts";
import { weightedQuantile } from "./quantiles.ts";
import { sessionsCtes } from "./sessions.ts";
import type {
	BuildOptions,
	QueryPlan,
	Scan,
	TableOptions,
	TimeWindow,
	WeekStart,
} from "./types.ts";
import { Zone } from "./zone.ts";
import { type ActorRows, MATCHED_FIELD } from "./actors.ts";

export interface FunnelStepSpec {
	/** Null for any event: an action's step, the action among its filters. */
	event: string | null;
	filters?: FilterNode;
	/**
	 * PostHog's funnel step maths (`FunnelMathType`): only the person's first
	 * event of the step, ever, counts, if it falls in the window. With
	 * `first_time_for_user` that first is of the step's event or action, and
	 * must pass its filters; with `first_time_for_user_with_filters`, it is the
	 * first that passes them. The question's filters never choose it: they
	 * must pass on it. Per person, even in a funnel of groups.
	 */
	math?: "first_time_for_user" | "first_time_for_user_with_filters";
	/**
	 * PostHog's `optionalInFunnel`: the step need not be done to go on, in an
	 * ordered or strict funnel's steps. Never the first.
	 */
	optional?: boolean;
}

/** PostHog's exclusion: an event that, between two steps, stops an attempt. */
export interface FunnelExclusion {
	/** Null for any event, as a step's. */
	event: string | null;
	filters?: FilterNode;
	/** 1-based: it counts between step `from` and step `to`, `from` < `to`. */
	from: number;
	to: number;
}

export type FunnelAttribution =
	| { type: "first_touch" }
	| { type: "last_touch" }
	/** 1-based. */
	| { type: "step"; step: number }
	/**
	 * PostHog's `all_events`: each value its own funnel, over only the
	 * person's events with it; a person can be under several.
	 */
	| { type: "all_events" };

/**
 * PostHog's funnel orders: steps in order with anything between them; in
 * order with nothing between them, as `strict`; or in any order.
 */
export type FunnelOrder = "ordered" | "strict" | "unordered";

/**
 * PostHog's `funnelVizType`: the steps, by default; a histogram of the time
 * from step `from` to step `to`, 1-based, of those who reached `to`; or, by
 * the period people entered in, how many reached `from` and of them `to`.
 */
export type FunnelView =
	| { kind: "steps" }
	| {
			kind: "time_to_convert";
			from: number;
			to: number;
			bins?: number;
			/**
			 * Bins set beforehand, as a comparison shares them between its two
			 * periods (`sharedBins`): the first's start, their width and count.
			 */
			fixed?: FunnelBins;
	  }
	| {
			kind: "trends";
			from: number;
			to: number;
			interval: PeriodUnit;
			zone: string;
			week_start: WeekStart;
	  };

export interface FunnelQuery {
	/** Every step's event must have happened in it. */
	window: TimeWindow;
	steps: FunnelStepSpec[];
	/** `ordered` unless said. */
	order?: FunnelOrder;
	/** The steps unless said. */
	view?: FunnelView;
	/** From an attempt's first step, in seconds, the end included. */
	conversion_window_s: number;
	/** An unordered funnel's must span every step, as PostHog's must. */
	exclusions?: FunnelExclusion[];
	filters?: FilterNode;
	breakdown?: {
		/** What it breaks down by: none with `cohorts`, or `sql`. */
		property?: Property;
		/** PostHog's `hogql` breakdown, in this API's SQL (`breakdowns.ts`). */
		sql?: SqlExpression;
		/** PostHog's `breakdown_normalize_url` (`breakdowns.ts`). */
		normalize_url?: boolean;
		/** PostHog's `breakdown_path_cleaning`: the project's rules (`breakdowns.ts`). */
		cleaning?: BreakdownPart["cleaning"];
		/**
		 * Several properties at once, in place of `property`, as PostHog's
		 * `breakdown` list: a line for each combination (`breakdowns.ts`).
		 */
		parts?: BreakdownPart[];
		limit: number;
		attribution: FunnelAttribution;
		/**
		 * PostHog's breakdown by cohorts, in place of `property`: each person's
		 * funnel once for each listed cohort they are in now, `all` everyone's;
		 * one cohort alone, once in it or once not (`NOT_IN_COHORT`), as
		 * PostHog's `should_add_not_in_cohort_group` has it.
		 */
		cohorts?: CohortLine[];
	};
	person_properties?: "at_event" | "current";
	/**
	 * A group type, by name, whose groups go through the funnel in place of
	 * persons: PostHog's `aggregation_group_type_index`. Events in no group of
	 * it are left out.
	 */
	aggregation?: string;
	/**
	 * Or an expression's values, PostHog's `funnelAggregateByHogQL`: each
	 * goes through the funnel in place of a person, events where it has none
	 * left out. A session's id's, with `session`, list their person too.
	 */
	aggregation_sql?: { expression: SqlExpression; session: boolean };
}

/** The event names a step can be: its event's, or its action's; null for any. */
function stepNames(step: { event: string | null; filters?: FilterNode }): string[] | null {
	return step.event === null ? filterNames(step.filters) : [step.event];
}

/** The event names any of `steps` can be; null when one can be any. */
function namesOf(steps: ReadonlyArray<{ event: string | null; filters?: FilterNode }>) {
	const each = steps.map(stepNames);
	if (each.some((names) => names === null)) return null;
	return unique(each.flatMap((names) => names ?? []));
}

/** Whether two steps can be one event: by name, as an action's steps can be any of theirs. */
export function stepsShare(steps: readonly FunnelStepSpec[]): boolean {
	const seen = new Set<string>();
	for (const names of steps.map(stepNames)) {
		if (names === null) return steps.length > 1;
		if (names.some((name) => seen.has(name))) return true;
		for (const name of names) seen.add(name);
	}
	return false;
}

/** Exact text matches on the same event property can rule out overlap. */
function apart(a: FilterNode | undefined, b: FilterNode | undefined): boolean {
	if (!a || !b) return false;
	if ("all" in a) return a.all.some((child) => apart(child, b));
	if ("all" in b) return b.all.some((child) => apart(a, child));
	return (
		"type" in a &&
		"type" in b &&
		a.type === "event" &&
		b.type === "event" &&
		a.key === b.key &&
		a.operator === "exact" &&
		b.operator === "exact" &&
		!a.numeric &&
		!b.numeric &&
		a.value.every((value) => !b.value.includes(value))
	);
}

/** Group identical predicates only when no row can belong to two groups.
 * Undefined means the eligible step depends on the earlier assignments. */
export function repeatGroups(
	steps: readonly FunnelStepSpec[],
	conditions: readonly string[],
): number[][] | undefined {
	const groups = new Map<string, number[]>();
	const distinct: FunnelStepSpec[] = [];
	for (const [i, condition] of conditions.entries()) {
		const group = groups.get(condition);
		if (group) {
			group.push(i + 1);
			continue;
		}
		const step = steps[i];
		if (!step) return undefined;
		const names = stepNames(step);
		for (const other of distinct) {
			const earlier = stepNames(other);
			if (names && earlier && !names.some((name) => earlier.includes(name))) continue;
			if (!apart(step.filters, other.filters)) return undefined;
		}
		distinct.push(step);
		groups.set(condition, [i + 1]);
	}
	return [...groups.values()].filter((group) => group.length > 1);
}

/**
 * The rows' order within a person: time, then step, as the function takes
 * ties; then the event's id, so that every window function sees one order.
 * Without it, two events of one step at one instant can come in either order
 * to each, and a carried attempt can be lost between them. That can happen
 * only where two such events can differ — a strict funnel, or one whose steps
 * share an event — so only there is `event_id` read; elsewhere `id` is null.
 */
const ORDER = "ts, o, id";

/**
 * The least of `value` over a window, null where it has none. DataFusion
 * 54, Basin SQL's engine, gives a minimum over a frame that is not all the
 * rows before one wrong where the frame holds nulls: it keeps a value after
 * the value has left the frame, measured 2026-10-02 (`funnels-dialect.test.ts`).
 * A maximum it gives right. So each null is `past`, a value past every
 * other, and the least is null again where it is `past`.
 */
function leastOver(value: string, past: string, over: string): string {
	return `nullif(min(coalesce(${value}, ${past})) ${over}, ${past})`;
}

/** Past every row number, and every time: `leastOver`'s. */
const PAST_RN = "9223372036854775807";
const PAST_TS = "TIMESTAMP '2200-01-01 00:00:00'";

function windowOver(partition: string, frame = true): string {
	return `OVER (PARTITION BY ${partition} ORDER BY ${ORDER}${frame ? " ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING" : ""})`;
}

/**
 * Levels 2 to n of an ordered funnel: each row of step k takes the latest
 * attempt that reached k−1 on any row before it. With exclusions, an attempt
 * reaches k unstopped only if, among the rows that hold it at k−1, an event
 * of step k in its window comes before any exclusion in it; otherwise every
 * such event takes it to k stopped (`xa`), which counts toward the furthest
 * step and goes no further. An event that is both is the exclusion first, as
 * the function takes an event's exclusions before its steps.
 *
 * `at`: a step whose event is carried beside its time (`keyedSql`): `kc`k
 * beside `p`k where it is step 1, else beside `t`k_at, and `kf`k beside `f`k
 * or `ft`k_at.
 */
function orderedLevels(
	n: number,
	partition: string,
	seconds: number,
	excluding: boolean,
	at: number | null = null,
): string[] {
	const ctes: string[] = [];
	for (let k = 2; k <= n; k++) {
		// The latest attempt at k−1 before this row, and its times, from the
		// rows that first brought an attempt to k−1.
		const carried = [`max(f${k - 1}) ${windowOver(partition)} AS p${k}`];
		for (let j = 2; j < k; j++)
			carried.push(`max(ft${k - 1}_${j}) ${windowOver(partition)} AS t${k}_${j}`);
		if (at !== null && k - 1 >= at)
			carried.push(`max(kf${k - 1}) ${windowOver(partition)} AS kc${k}`);
		ctes.push(`c${k} AS (SELECT *, ${carried.join(", ")} FROM l${k - 1})`);
		const inWindow = `p${k} IS NOT NULL AND ts <= p${k} + INTERVAL '${seconds} seconds'`;
		const reach = `s${k} = 1 AND ${inWindow}`;
		let first: string;
		if (excluding) {
			const held = `OVER (PARTITION BY ${partition}, p${k})`;
			const stop = `x${k} = 1 AND uniform = 1 AND ${inWindow}`;
			ctes.push(
				`e${k} AS (SELECT *, min(CASE WHEN ${reach} THEN rn END) ${held} AS sk${k}, min(CASE WHEN ${stop} THEN rn END) ${held} AS ek${k} FROM c${k})`,
			);
			ctes.push(
				`r${k} AS (SELECT *, CASE WHEN ${reach} AND (ek${k} IS NULL OR ek${k} > sk${k}) THEN p${k} END AS a${k}, CASE WHEN ${reach} AND ek${k} <= sk${k} THEN p${k} END AS xa${k} FROM e${k})`,
			);
			first = `a${k} IS NOT NULL AND rn = sk${k}`;
		} else {
			ctes.push(`r${k} AS (SELECT *, CASE WHEN ${reach} THEN p${k} END AS a${k} FROM c${k})`);
			// First to reach k with this start: no earlier row reached k with it.
			first = `a${k} IS NOT NULL AND a${k} > coalesce(max(a${k}) ${windowOver(partition)}, ${EPOCH})`;
		}
		const marks = [`CASE WHEN ${first} THEN a${k} END AS f${k}`];
		for (let j = 2; j < k; j++) marks.push(`CASE WHEN ${first} THEN t${k}_${j} END AS ft${k}_${j}`);
		marks.push(`CASE WHEN ${first} THEN ts END AS ft${k}_${k}`);
		if (at !== null && k >= at) marks.push(`CASE WHEN ${first} THEN ${keyOf(at, k)} END AS kf${k}`);
		ctes.push(`l${k} AS (SELECT *, ${marks.join(", ")} FROM r${k})`);
	}
	return ctes;
}

/**
 * A matched step's event as a key that sorts as its time: of a row of the
 * step, `mk`, its time in microseconds, padded to one length, then the least
 * id of the step's events at that instant, and that event's session and
 * window, `MATCHED_FIELD`s between them. One instant's rows share it and a
 * later instant's is greater, so whatever least, greatest, first or last
 * carries a time carries its key beside it, and the key is that time's
 * event: the function's own `matched_events_array[step]`, kept with the
 * attempt rather than found again. A text, as both engines answer one alike,
 * and Basin SQL's functions alone.
 */
function keyedSql(): string {
	const us = "CAST(CAST(round(date_part('epoch', ts) * 1000000) AS BIGINT) AS VARCHAR)";
	const parts = [
		`lpad(${us}, 17, '0')`,
		"coalesce(meid, '')",
		"coalesce(msid, '')",
		"coalesce(mwid, '')",
	];
	return `concat(${parts.join(`, chr(${MATCHED_FIELD}), `)})`;
}

/**
 * The key beside the time of step `at` on the attempt a row holds at level
 * `k`, from `k` = `at` on (any, for step 1): its own row's, where the time is
 * its own (`ts`, or step 1's start at level 1), else the carried `kc`k.
 */
function keyOf(at: number, k: number): string {
	return k === at ? "mk" : `kc${k}`;
}

interface OptionalOptions {
	n: number;
	partition: string;
	seconds: number;
	optional: ReadonlySet<number>;
	strict: boolean;
	can: (j: number) => string;
	source: string;
	extra: readonly string[];
	dialect: Dialect;
	/** The person's value, as `people` takes it. */
	personValue: string;
	/** The rows' own value column, for `people`, where it is a first or last touch's. */
	valued: string;
	/**
	 * A step whose event is carried beside its time, as `orderedLevels`
	 * carries it: `wk`j beside `w`j (step 1's) or `wt`j_at, `qk`j beside `q`j
	 * or `qt`j_at; an optional step skipped is `''`, as its time is the epoch.
	 * To `people` as `mk`.
	 */
	at?: number | null;
}

/**
 * An exclusion can fall back through empty optional steps, just as an arrival
 * can. A stopped path still occupies its step but cannot advance into another
 * slot. The next exclusion therefore depends on which earlier writes survived.
 * Walk the ordered events once per actor and breakdown, keeping the row
 * numbers on each path so times and recording keys come from the same attempt.
 */
function optionalExclusionCtes(o: OptionalOptions): string[] {
	const { n, partition, seconds, optional, strict, can, source, extra, dialect, at } = o;
	const steps = Array.from({ length: n }, (_, i) => i + 1);
	const later = steps.slice(1);
	const descending = [...steps].reverse();
	const within = `INTERVAL '${seconds} seconds'`;
	const choices = (s: number) => {
		let p = s - 1;
		while (optional.has(p)) p--;
		return descending.filter((j) => j >= p && j < s);
	};
	const pick = (key: string, indices: number[], expr: (j: number) => string, otherwise = "NULL") =>
		`CASE ${key} ${indices.map((j) => `WHEN ${j} THEN ${expr(j)}`).join(" ")} ELSE ${otherwise} END`;
	const events = [
		"ts",
		"uniform",
		...steps.map((j) => `s${j}`),
		...later.map((j) => `x${j}`),
		...steps.map(can).filter((name) => name.startsWith("m")),
		...(at ? ["mk"] : []),
	];
	const packed = events.map((name) => `array_agg(${name} ORDER BY rn) AS ev_${name}`);
	const carried = [
		partition,
		"w",
		...(o.personValue ? ["v"] : []),
		"total",
		...events.map((name) => `ev_${name}`),
	];
	const empty = dialect.array("CAST(NULL AS BIGINT)");
	const initial = [
		...steps.flatMap((j) => [`${empty} AS slot${j}`, `false AS blocked${j}`]),
		"0 AS best",
		`${empty} AS chosen`,
		"false AS rejected",
	];
	// All reads on this row see the slots as they were before it. In particular,
	// one event cannot fill two successive steps of its own attempt.
	let rows =
		"SELECT *, " +
		events.map((name) => `ev_${name}[pos] AS ${name}`).join(", ") +
		` FROM walk WHERE pos <= total AND (best < ${n} OR rejected)`;
	const layer = (label: string, columns: string[]) => {
		rows = `SELECT *, ${columns.join(",\n        ")} FROM (\n${rows}\n) ${label}`;
	};
	layer(
		"current_row",
		later.map(
			(s) =>
				`CASE ${choices(s)
					.map((p) => `WHEN ts <= ev_ts[slot${p}[1]] + ${within} THEN ${p}`)
					.join(" ")} ELSE 0 END AS src${s}`,
		),
	);
	layer(
		"sources",
		later.map((s) => `${pick(`src${s}`, choices(s), (p) => `slot${p}`, empty)} AS prior${s}`),
	);
	layer(
		"paths",
		later.map(
			(s) => `src${s} > 0 AND ev_ts[prior${s}[1]] IS DISTINCT FROM ev_ts[slot${s}[1]] AS fresh${s}`,
		),
	);
	// At an instant with different event masks, the function ignores exclusions.
	layer(
		"eligible",
		steps.map((p) => {
			const stops = later
				.filter((s) => choices(s).includes(p))
				.map((s) => `(x${s} = 1 AND src${s} = ${p} AND fresh${s})`);
			return `${stops.length ? `uniform = 1 AND NOT blocked${p} AND (${stops.join(" OR ")})` : "false"} AS stop${p}`;
		}),
	);
	layer(
		"stops",
		steps.flatMap((s) => [
			`s${s} = 1${s === 1 ? "" : ` AND fresh${s}`} AS hit${s}`,
			`${s === 1 ? "false" : pick(`src${s}`, choices(s), (p) => `blocked${p} OR stop${p}`, "false")} AS lost${s}`,
			`${dialect.array(...steps.slice(0, s - 1).map((j) => `prior${s}[${j}]`), "pos")} AS next${s}`,
		]),
	);
	layer("arrivals", [
		`CASE ${descending.map((s) => `WHEN hit${s} THEN ${s}`).join(" ")} ELSE 0 END AS reached`,
		`rejected OR (ts <= ev_ts[chosen[1]] + ${within} AND ${pick("best", steps, (p) => `stop${p}`, "false")}) AS stopped`,
	]);
	// A later attempt at the same depth replaces the first only if it was stopped.
	const replace = "reached > best OR (reached = best AND stopped)";
	const advance = steps.flatMap((s) => {
		const clear = strict ? `WHEN uniform = 1 AND ${can(s)} = 0 THEN` : "";
		return [
			`CASE ${clear ? `${clear} ${empty}` : ""} WHEN hit${s} AND NOT lost${s} THEN next${s} ELSE slot${s} END`,
			`CASE ${clear ? `${clear} false` : ""} WHEN hit${s} AND NOT lost${s} THEN false ELSE blocked${s} OR stop${s} END`,
		];
	});
	const output = [
		"person",
		...(o.personValue ? ["v"] : []),
		"w",
		"best AS k",
		steps.map((j) => `CASE WHEN chosen[${j}] IS NULL THEN 0 ELSE ${2 ** (j - 1)} END`).join(" + ") +
			" AS path",
		...steps.map((j) => `ev_ts[chosen[${j}]] AS t${j}`),
		...(at ? [`ev_mk[chosen[${at}]] AS mk`] : []),
	];
	return [
		`ordered_events AS (SELECT *, ${extra.join(", ")} FROM ${source})`,
		`people AS (
 WITH RECURSIVE walk AS (
    SELECT ${partition}, min(w) AS w${o.personValue}, count(*) AS total, ${packed.join(", ")},
       CAST(1 AS BIGINT) AS pos, ${initial.join(", ")}
    FROM ordered_events GROUP BY ${partition}
    UNION ALL
    SELECT ${carried.join(", ")}, pos + 1, ${advance.join(", ")},
       CASE WHEN reached > best THEN reached ELSE best END,
       CASE WHEN ${replace} THEN ${pick("reached", steps, (s) => `next${s}`, empty)} ELSE chosen END,
       CASE WHEN ${replace} THEN ${pick("reached", steps, (s) => `lost${s}`, "false")} ELSE stopped END
    FROM (${rows}) transitions
 )
 SELECT ${output.join(", ")} FROM walk
 WHERE (pos > total OR best = ${n}) AND NOT rejected
)`,
	];
}

/**
 * An ordered or strict funnel with optional steps, as PostHog's function has
 * them (`steps.rs`'s `optional_steps`), to `people`: each person's, or
 * partition's, furthest step `k`, the `path` its first attempt to get there
 * took, as a sum of each step's bit, and each step's time on it.
 *
 * The function keeps, for each step, the attempt that last reached it. An
 * event of step s takes the attempt at s−1 where it is still in its window;
 * where s−1 is optional and empty or out of it, the one at s−2, and so on,
 * never past a required step. So the attempt at a step is no longer the one
 * that started latest, and a row reads each step's as the last written
 * before it (`lastNonNull`). An attempt is written to s unless it is already
 * there; and since a step holds each candidate once it is past, that is
 * unless the candidate before was the same. A strict funnel's steps are
 * emptied by every event that is not theirs, so read within runs.
 */
function optionalCtes(o: OptionalOptions): string[] {
	const { n, partition, seconds, optional, strict, can, source, dialect } = o;
	const at = o.at ?? null;
	const steps = Array.from({ length: n }, (_, i) => i + 1);
	const ctes: string[] = [];
	const live = (start: string) =>
		`${start} IS NOT NULL AND ts <= ${start} + INTERVAL '${seconds} seconds'`;
	const before = (j: number) =>
		`OVER (PARTITION BY ${partition}${strict ? `, rr${j}` : ""} ORDER BY ${ORDER} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)`;
	const last = (expr: string, j: number) => dialect.lastNonNull(expr, before(j));
	// A strict funnel's runs: the rows since one last emptied step j.
	const runs = strict
		? steps.map(
				(j) =>
					`coalesce(sum(CASE WHEN ${can(j)} = 0 AND uniform = 1 THEN 1 ELSE 0 END) OVER (PARTITION BY ${partition} ORDER BY ${ORDER} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS rr${j}`,
			)
		: [];
	ctes.push(
		`o0 AS (SELECT *${o.extra.map((e) => `, ${e}`).join("")} FROM ${source})`,
		`o1 AS (SELECT *${runs.map((r) => `, ${r}`).join("")}, CASE WHEN s1 = 1 THEN ts END AS w1${at === 1 ? ", mk AS wk1" : ""} FROM o0)`,
	);
	// What a step holds before a row: its attempt's start, its path, and each step's time.
	const slot = (j: number) =>
		[
			`${last(`w${j}`, j)} AS q${j}`,
			...(j > 1 ? [`${last(`wp${j}`, j)} AS qp${j}`] : []),
			...steps
				.filter((i) => i > 1 && i <= j)
				.map((i) => `${last(`wt${j}_${i}`, j)} AS qt${j}_${i}`),
			...(at !== null && j >= at ? [`${last(`wk${j}`, j)} AS qk${j}`] : []),
		].join(", ");
	ctes.push(`z1 AS (SELECT *, ${slot(1)} FROM o1)`);
	for (let s = 2; s <= n; s++) {
		// The steps it can take an attempt from: s−1, and below it through optional ones.
		let lowest = s - 1;
		while (optional.has(lowest)) lowest--;
		const from = Array.from({ length: s - lowest }, (_, i) => s - 1 - i);
		const pick = (value: (p: number) => string) =>
			`CASE ${from.map((p) => `WHEN ${live(`q${p}`)} THEN ${value(p)}`).join(" ")} END`;
		const times = steps
			.filter((i) => i > 1 && i < s)
			.map((i) => `${pick((p) => (i <= p ? `qt${p}_${i}` : EPOCH))} AS ct${s}_${i}`);
		if (at === 1) times.push(`CASE WHEN s${s} = 1 THEN ${pick((p) => `qk${p}`)} END AS csk${s}`);
		else if (at !== null && s > at)
			times.push(`${pick((p) => (at <= p ? `qk${p}` : "''"))} AS ctk${s}`);
		ctes.push(
			`k${s} AS (SELECT *, CASE WHEN s${s} = 1 THEN ${pick((p) => `q${p}`)} END AS cs${s}, ${pick((p) => (p === 1 ? "1" : `qp${p}`))} + ${2 ** (s - 1)} AS cp${s}${times.map((t) => `, ${t}`).join("")} FROM z${s - 1})`,
		);
		ctes.push(`v${s} AS (SELECT *, ${last(`cs${s}`, s)} AS pc${s} FROM k${s})`);
		const writes = `cs${s} IS NOT NULL AND (pc${s} IS NULL OR cs${s} <> pc${s})`;
		const written = [
			`CASE WHEN ${writes} THEN cs${s} END AS w${s}`,
			`CASE WHEN ${writes} THEN cp${s} END AS wp${s}`,
			...steps
				.filter((i) => i > 1 && i < s)
				.map((i) => `CASE WHEN ${writes} THEN coalesce(ct${s}_${i}, ${EPOCH}) END AS wt${s}_${i}`),
			`CASE WHEN ${writes} THEN ts END AS wt${s}_${s}`,
		];
		if (at !== null && s >= at) {
			const key = at === 1 ? `csk${s}` : s === at ? "mk" : `coalesce(ctk${s}, '')`;
			written.push(`CASE WHEN ${writes} THEN ${key} END AS wk${s}`);
		}
		ctes.push(`o${s} AS (SELECT *, ${written.join(", ")} FROM v${s})`);
		if (s < n) ctes.push(`z${s} AS (SELECT *, ${slot(s)} FROM o${s})`);
	}
	// Each row's furthest write: its step, its path, and its times.
	const desc = steps.slice().reverse();
	const reached = `CASE ${desc.map((k) => `WHEN w${k} IS NOT NULL THEN ${k}`).join(" ")} ELSE 0 END`;
	const path = `CASE ${desc.map((k) => `WHEN w${k} IS NOT NULL THEN ${k === 1 ? "1" : `wp${k}`}`).join(" ")} END`;
	const timeAt = (j: number) =>
		`CASE ${desc
			.filter((k) => k >= j)
			.map((k) => `WHEN w${k} IS NOT NULL THEN ${j === 1 ? `w${k}` : `wt${k}_${j}`}`)
			.join(" ")} END`;
	// And the matched step's key, as its time.
	const keyAt =
		at === null
			? ""
			: `, CASE ${desc
					.filter((k) => k >= at)
					.map((k) => `WHEN w${k} IS NOT NULL THEN wk${k}`)
					.join(" ")} END AS rk`;
	ctes.push(`orows AS (
    SELECT ${partition}, ts, o, id, w${o.valued}, ${reached} AS reached, ${path} AS rpath, ${steps.map((j) => `${timeAt(j)} AS rt${j}`).join(", ")}${keyAt}
    FROM o${n}
)`);
	ctes.push(
		`obest AS (SELECT *, max(reached) OVER (PARTITION BY ${partition}) AS furthest FROM orows)`,
	);
	// The first attempt to reach the furthest step: its path, and its times.
	const first = (column: string) =>
		dialect.first(column, `CASE WHEN reached = furthest THEN 0 ELSE 1 END, ${ORDER}`);
	ctes.push(`people AS (
    SELECT ${partition}${o.personValue}, max(furthest) AS k, min(w) AS w, ${first("rpath")} AS path,
        ${steps.map((j) => `nullif(${first(`rt${j}`)}, ${EPOCH}) AS t${j}`).join(", ")}${at === null ? "" : `, nullif(${first("rk")}, '') AS mk`}
    FROM obest
    GROUP BY ${partition}
)`);
	return ctes;
}

/**
 * Levels 2 to n of a strict funnel, as PostHog's function has it: after each
 * event, only the steps that event can be keep their attempts. So a row of
 * step k takes the attempt held at k−1 once the row before it is past: the
 * latest that reached k−1 since a row last broke k−1 — one that cannot be
 * step k−1. Its times come along the same way. Like the function, a row
 * breaks nothing when the person had another event of other steps at the
 * same instant (`uniform` is 0): it takes such events together, in step
 * order, and clears no step for them.
 *
 * `can`: whether a row can be step j, whatever its value. With step
 * attribution, a row of the attributed step with another value cannot reach
 * it, and is still that step, which breaks no attempt there.
 *
 * `at`: a step whose event is carried beside its time, as `orderedLevels`
 * carries it: `kc`k beside `p`k (step 1's) or `t`k_at.
 */
function strictLevels(
	n: number,
	partition: string,
	seconds: number,
	can: (j: number) => string,
	at: number | null = null,
): string[] {
	const ctes: string[] = [];
	const upTo = `ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW`;
	for (let k = 2; k <= n; k++) {
		const below = k - 1;
		// Rows since k−1 was last broken share a number.
		ctes.push(
			`b${k} AS (SELECT *, sum(CASE WHEN ${can(below)} = 0 AND uniform = 1 THEN 1 ELSE 0 END) OVER (PARTITION BY ${partition} ORDER BY ${ORDER} ${upTo}) AS run${k} FROM l${below})`,
		);
		// The matched step's key, from its own level on: step 1's from every one.
		const keyed = at !== null && below >= at;
		const firstKey =
			keyed && at > 1 && at === below
				? `, min(CASE WHEN a${below} IS NOT NULL THEN mk END) OVER (PARTITION BY ${partition}, run${k}, a${below}) AS kfirst${k}`
				: "";
		// An attempt that reaches k−1 again keeps the time it first did, as the
		// function will not move an attempt to a step it is at: the first time,
		// in this run, each attempt reached k−1.
		ctes.push(
			`f${k} AS (SELECT *, min(CASE WHEN a${below} IS NOT NULL THEN ts END) OVER (PARTITION BY ${partition}, run${k}, a${below}) AS first${k}${firstKey} FROM b${k})`,
		);
		const run = `OVER (PARTITION BY ${partition}, run${k} ORDER BY ${ORDER} ${upTo})`;
		// The attempt held at k−1 once this row is past, and that attempt's times.
		const held = [`max(a${below}) ${run} AS h${k}`];
		for (let j = 2; j < k; j++) {
			const time = j === below ? `first${k}` : `t${below}_${j}`;
			held.push(`max(CASE WHEN a${below} IS NOT NULL THEN ${time} END) ${run} AS hx${k}_${j}`);
		}
		if (keyed) {
			const key = firstKey ? `kfirst${k}` : keyOf(at, below);
			held.push(`max(CASE WHEN a${below} IS NOT NULL THEN ${key} END) ${run} AS hk${k}`);
		}
		ctes.push(`h${k} AS (SELECT *, ${held.join(", ")} FROM f${k})`);
		const previous = `OVER (PARTITION BY ${partition} ORDER BY ${ORDER})`;
		const carried = [`lag(h${k}) ${previous} AS p${k}`];
		for (let j = 2; j < k; j++) carried.push(`lag(hx${k}_${j}) ${previous} AS t${k}_${j}`);
		if (keyed) carried.push(`lag(hk${k}) ${previous} AS kc${k}`);
		ctes.push(`c${k} AS (SELECT *, ${carried.join(", ")} FROM h${k})`);
		const reach = `s${k} = 1 AND p${k} IS NOT NULL AND ts <= p${k} + INTERVAL '${seconds} seconds'`;
		ctes.push(`l${k} AS (SELECT *, CASE WHEN ${reach} THEN p${k} END AS a${k} FROM c${k})`);
	}
	return ctes;
}

/**
 * Assign each pushed row to one eligible step. The back of each queue is
 * enough for this decision. An exclusion starts a fresh segment. When all
 * steps are occupied, the function pops events until a queue empties, i.e.
 * the step with the oldest back (lowest step number on ties). Expired backs
 * are empty too. The existing window queries still compute the fronts.
 *
 * Pack one ordered stream per segment so recursion never rereads events.
 * Only funnels whose steps can share an event need this walk.
 */
function assignUnordered(
	n: number,
	partition: string,
	width: string,
	extra: string[],
	repeated: number[][] | undefined,
	firstCompletion: boolean,
): string {
	// For identical steps every contiguous run of k accepted events fills min(k,n)
	// steps. Cycling gives those same counts and first qualifying events in
	// every window, without a recursive CTE (unavailable on Basin SQL).
	if (repeated) {
		if (!repeated.length) return "assigned AS (SELECT * FROM u3)";
		// o identifies the first step in the matching group. Only accepted rows
		// advance its counter, independently of the other groups and exclusions.
		const rank = `sum(pushed) OVER (PARTITION BY ${partition}, seg, o ORDER BY rn ROWS UNBOUNDED PRECEDING) - 1`;
		const choices = repeated.map(
			(group) =>
				`WHEN o = ${group[0]} THEN CASE ((${rank}) % ${group.length}) ${group.map((step, i) => `WHEN ${i} THEN ${step}`).join(" ")} END`,
		);
		const fields = [partition, "seg", "rn", "ts", "pushed", ...extra];
		return `assigned AS (
    SELECT ${fields.join(", ")},
        CASE WHEN pushed = 0 THEN o ${choices.join(" ")} ELSE o END AS o
    FROM u3
)`;
	}
	// Before the first completion of two steps, all live events have the
	// same step, and it is their first eligible one. A shared event takes
	// step two exactly when a live first step precedes it. Later choices
	// cannot change the first maximum. Trends still need subsequent matches.
	if (n === 2 && firstCompletion) {
		const prior = `max(CASE WHEN pushed = 1 AND o = 1 THEN ts END) OVER (PARTITION BY ${partition}, seg ORDER BY rn ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)`;
		return `assigned AS (
    SELECT ${[partition, "seg", "rn", "ts", "pushed", ...extra].join(", ")},
        CASE WHEN pushed = 1 AND s1 = 1 AND s2 = 1 AND ${prior} >= ts - ${width} THEN 2 ELSE o END AS o
    FROM u3
)`;
	}
	const steps = Array.from({ length: n }, (_, i) => i + 1);
	const fields = ["rn", "ts", "o", "pushed", ...extra];
	const packed = [...fields, ...steps.map((j) => `s${j}`)];
	const keys = `${partition}, seg`;
	const backs = steps.map((j) => `back${j}`);
	const oldest = `least(${backs.join(", ")})`;
	const popped = `CASE ${oldest} ${steps.map((j) => `WHEN back${j} THEN ${j}`).join(" ")} END`;
	const eligible = steps.map(
		(j) => `CASE WHEN ev_s${j}[pos] = 1 THEN live${j} ELSE ${PAST_TS} END`,
	);
	const pick = `CASE least(${steps.map((j) => `candidate${j}`).join(", ")}) ${steps.map((j) => `WHEN candidate${j} THEN ${j}`).join(" ")} END`;
	const carry = packed.map((name) => `ev_${name}`).join(", ");
	// Keep indices rather than timestamps in the work table so it is
	// independent of the engines' timestamp precision.
	return `assigned AS (
 WITH RECURSIVE walk AS (
    SELECT ${keys}, count(*) AS total,
        ${packed.map((name) => `array_agg(${name} ORDER BY rn) AS ev_${name}`).join(", ")},
        CAST(1 AS BIGINT) AS pos, CAST(NULL AS BIGINT) AS chosen,
        ${steps.map((j) => `CAST(NULL AS BIGINT) AS last${j}`).join(", ")}
    FROM (
        SELECT *, sum(chunk_start) OVER (PARTITION BY ${keys} ORDER BY rn ROWS UNBOUNDED PRECEDING) AS chunk
        FROM (
            SELECT *, CASE WHEN lag(ts) OVER (PARTITION BY ${keys} ORDER BY rn) + ${width} < ts THEN 1 ELSE 0 END AS chunk_start
            FROM u3
        ) gaps
    ) chunks GROUP BY ${keys}, chunk
    UNION ALL
    SELECT ${keys}, total, ${carry}, pos + 1, picked,
        ${steps.map((j) => `CASE WHEN ev_pushed[pos] = 1 AND picked = ${j} THEN pos WHEN live${j} <> ${EPOCH} THEN last${j} END`).join(", ")}
    FROM (
        SELECT *, CASE WHEN ev_pushed[pos] = 1 THEN ${pick} ELSE ev_o[pos] END AS picked
        FROM (
            SELECT *, ${eligible.map((e, i) => `${e} AS candidate${i + 1}`).join(", ")}
            FROM (
                SELECT *, ${steps.map((j) => `CASE WHEN popped = ${j} OR back${j} + ${width} < ev_ts[pos] THEN ${EPOCH} ELSE back${j} END AS live${j}`).join(", ")}
                FROM (
                    SELECT *, ${popped} AS popped
                    FROM (
                        SELECT *, ${steps.map((j) => `coalesce(ev_ts[last${j}], ${EPOCH}) AS back${j}`).join(", ")}
                        FROM walk WHERE pos <= total
                    ) history
                ) queues
            ) active
        ) candidates
    ) choices
 )
 SELECT ${keys}, chosen AS o, ${fields
		.filter((name) => name !== "o")
		.map((name) => `ev_${name}[pos - 1] AS ${name}`)
		.join(", ")}
 FROM walk WHERE pos > 1
)`;
}

/**
 * An unordered funnel, as PostHog's `unordered_steps.rs` has it; the module's
 * header says how. Ends in `u12`: each event row with `m`, the most steps the
 * person counted, and `front`, whether it was a step's earliest event in the
 * window when they first counted that many, ranked by time in `r`.
 *
 * `attributed`: the first step is attributed, so an event whose value is not
 * the partition's (`bv`) counts only while the window holds one that is —
 * that is, since the last event with it, if no gap between the step events
 * after it is wider than the window.
 */
function unorderedCtes(
	n: number,
	partition: string,
	seconds: number,
	source: string,
	excluding: boolean,
	attributed: boolean,
	touched: boolean,
	/** Whether the rows carry their actor's weight, `w`, on to `u12`. */
	weighted = true,
	/** Whether the rows carry their matched event's key, `mk`, on to `u12`. */
	keyed = false,
	touchColumns: readonly string[] = [],
	overlap = false,
	repeated?: number[][],
): string[] {
	const ctes: string[] = [];
	const width = `INTERVAL '${seconds} seconds'`;
	// Duplicate event IDs may disagree on the value that admits the first event.
	const by = `PARTITION BY ${partition} ORDER BY ${ORDER}${attributed ? ", v NULLS FIRST" : ""}`;
	// The segment: exclusions before the row. An exclusion is in the segment it ends.
	const seg = excluding
		? `coalesce(sum(CASE WHEN o = 0 THEN 1 ELSE 0 END) OVER (${by} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)`
		: "0";
	ctes.push(`u0 AS (SELECT *, row_number() OVER (${by}) AS rn, ${seg} AS seg FROM ${source})`);
	ctes.push(...pushedCtes(partition, width, attributed));
	const assigned = overlap ? "assigned" : "u3";
	if (overlap)
		ctes.push(
			assignUnordered(
				n,
				partition,
				width,
				[
					...(weighted ? ["w"] : []),
					...(keyed ? ["mk"] : []),
					...(touched ? ["av"] : []),
					...touchColumns,
				],
				repeated,
				true,
			),
		);
	// Each counted event again, where it leaves the window: after this instant.
	const columns = `${partition}, seg, rn, ts, o${weighted ? ", w" : ""}, pushed${touched ? ", av" : ""}${touchColumns.map((name) => ", " + name).join("")}`;
	// A copy is no event of its own: only the event itself keys its matched event,
	// so the copies' read of the events leaves the event's columns out.
	ctes.push(`u4 AS (
    SELECT ${columns}${keyed ? ", mk" : ""}, ts AS due, 0 AS sh FROM ${assigned}
    UNION ALL
    SELECT ${columns}${keyed ? ", CAST(NULL AS VARCHAR) AS mk" : ""}, ts + ${width} AS due, 1 AS sh FROM ${assigned} WHERE pushed = 1
)`);
	// Each step's oldest event still in the window: the first of its copies to come.
	const ahead = `OVER (PARTITION BY ${partition}, seg ORDER BY due, sh, rn ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING)`;
	const next = Array.from(
		{ length: n },
		(_, i) =>
			`${leastOver(`CASE WHEN sh = 1 AND o = ${i + 1} THEN rn END`, PAST_RN, ahead)} AS nr${i + 1}`,
	);
	if (excluding)
		next.push(
			`sum(sh) OVER (PARTITION BY ${partition}, seg ORDER BY due, sh, rn ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS gone`,
		);
	ctes.push(`u5 AS (SELECT *, ${next.join(", ")} FROM u4)`);
	const count = Array.from(
		{ length: n },
		(_, i) => `CASE WHEN nr${i + 1} <= rn THEN 1 ELSE 0 END`,
	).join(" + ");
	// An event lets others go when one left the window since the event before.
	const pops = excluding
		? `, CASE WHEN gone > lag(gone) OVER (PARTITION BY ${partition}, seg ORDER BY rn) THEN 1 ELSE 0 END AS pops`
		: "";
	ctes.push(`u6 AS (SELECT *, ${count} AS c${pops} FROM u5 WHERE sh = 0)`);
	// A count is noted when the next event lets one go, or there is none, or it is every step.
	const noted = excluding
		? `CASE WHEN o > 0 AND (c = ${n} OR coalesce(lead(pops) OVER (PARTITION BY ${partition} ORDER BY rn), 1) = 1) THEN c END`
		: "CASE WHEN o > 0 THEN c END";
	ctes.push(`u7 AS (SELECT *, ${noted} AS rc FROM u6)`);
	ctes.push(`u8 AS (SELECT *, max(rc) OVER (PARTITION BY ${partition}) AS m FROM u7)`);
	ctes.push(
		`u9 AS (SELECT *, min(CASE WHEN rc = m THEN rn END) OVER (PARTITION BY ${partition}) AS jrn FROM u8)`,
	);
	const fronts = Array.from(
		{ length: n },
		(_, i) =>
			`max(CASE WHEN rn = jrn THEN nr${i + 1} END) OVER (PARTITION BY ${partition}) AS j${i + 1}`,
	);
	ctes.push(`u10 AS (SELECT *, ${fronts.join(", ")} FROM u9)`);
	const its = `CASE o ${Array.from({ length: n }, (_, i) => `WHEN ${i + 1} THEN j${i + 1}`).join(" ")} END`;
	ctes.push(
		`u11 AS (SELECT *, CASE WHEN rn <= jrn AND rn = ${its} THEN 1 ELSE 0 END AS front FROM u10)`,
	);
	ctes.push(
		`u12 AS (SELECT *, row_number() OVER (PARTITION BY ${partition}, front ORDER BY rn) AS r FROM u11)`,
	);
	return ctes;
}

/**
 * Ordered or strict funnel trends' run over the furthest step, as PostHog's
 * trends function keeps its `max_step` (`trends.rs`): the first arrival
 * holds it — stopped (`Full`) if its attempt was stopped below, which lasts —
 * and an unstopped one is stopped (`Partial`) by an exclusion in its window,
 * measured from the arrival, and in the window of the attempt holding the
 * step; then the next arrival holds it. Ends in `trun`: a row per head of a
 * run of arrivals, with `state`: 0 held, 1 stopped, 2 stopped below.
 */
function trendRunCtes(partition: string, n: number, within: string, strict: boolean): string[] {
	const tn = Array.from({ length: n }, (_, i) => i + 1);
	const clean = tn
		.map((k) => `(furthest = ${k} AND ${k === 1 || strict ? `a${k}` : `f${k}`} IS NOT NULL)`)
		.join(" OR ");
	const stopped = strict
		? "FALSE"
		: tn
				.slice(1)
				.map((k) => `(furthest = ${k} AND xa${k} IS NOT NULL)`)
				.join(" OR ");
	const stops = tn
		.slice(0, -1)
		.map((k) => {
			const held = strict ? ` AND p${k + 1} IS NOT NULL AND ts <= p${k + 1} + ${within}` : "";
			return `(furthest = ${k} AND x${k + 1} = 1${held})`;
		})
		.join(" OR ");
	const start = `CASE furthest ${tn.map((k) => `WHEN ${k} THEN a${k}`).join(" ")} END`;
	return [
		`tmoves AS (
    SELECT *,
        CASE WHEN ${clean} THEN 1 WHEN ${stopped || "FALSE"} THEN 2 ELSE 0 END AS arrives,
        CASE WHEN ${stops || "FALSE"} THEN 1 ELSE 0 END AS stops,
        ${start} AS start
    FROM best
)`,
		`tfirst AS (SELECT *, min(CASE WHEN arrives > 0 THEN rn END) OVER (PARTITION BY ${partition}) AS first_rn FROM tmoves WHERE arrives > 0 OR stops = 1)`,
		`tturn AS (SELECT *, CASE WHEN stops = 1 AND rn > first_rn THEN 1 ELSE 0 END AS xs FROM tfirst WHERE rn >= first_rn)`,
		`thead AS (
    SELECT *,
        CASE WHEN arrives > 0 AND (xs = 1 OR coalesce(lag(arrives) OVER (PARTITION BY ${partition} ORDER BY rn), 0) = 0) THEN 1 ELSE 0 END AS head,
        ${leastOver("CASE WHEN xs = 1 THEN ts END", PAST_TS, `OVER (PARTITION BY ${partition} ORDER BY rn ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)`)} AS next_ts
    FROM tturn
)`,
		`truns AS (SELECT *, sum(head) OVER (PARTITION BY ${partition} ORDER BY rn ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS run FROM thead)`,
		// The attempt holding the step when the exclusions come: the run's last unstopped arrival.
		`tlast AS (SELECT *, max(CASE WHEN arrives = 1 THEN start END) OVER (PARTITION BY ${partition}, run) AS held FROM truns)`,
		`trun AS (
    SELECT *,
        CASE WHEN arrives = 2 THEN 2
            WHEN next_ts IS NOT NULL AND next_ts <= ts + ${within} AND next_ts <= held + ${within} THEN 1
            ELSE 0 END AS state
    FROM tlast
    WHERE head = 1
)`,
	];
}

/**
 * Unordered funnel trends, as PostHog's `unordered_trends.rs` has them. Each
 * step event, when it leaves the window, notes the steps then in it for the
 * period it fell in: the steps with an event from it to a window later,
 * before any exclusion. An exclusion clears them unnoted unless the event
 * had left the window first, or every step was there. Ends in `utrend`.
 */
function unorderedTrendCtes(
	n: number,
	partition: string,
	seconds: number,
	source: string,
	excluding: boolean,
	attributed: boolean,
	index: string,
	overlapFields?: string[],
	repeated?: number[][],
): string[] {
	const ctes: string[] = [];
	const width = `INTERVAL '${seconds} seconds'`;
	// Duplicate event IDs may disagree on the value that admits the first event.
	const by = `PARTITION BY ${partition} ORDER BY ${ORDER}${attributed ? ", v NULLS FIRST" : ""}`;
	const seg = excluding
		? `coalesce(sum(CASE WHEN o = 0 THEN 1 ELSE 0 END) OVER (${by} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)`
		: "0";
	ctes.push(
		`u0 AS (SELECT *, row_number() OVER (${by}) AS rn, ${seg} AS seg, ${index} AS pi FROM ${source})`,
	);
	ctes.push(...pushedCtes(partition, width, attributed));
	if (overlapFields)
		ctes.push(assignUnordered(n, partition, width, ["pi", "w", ...overlapFields], repeated, false));
	const ahead = `OVER (PARTITION BY ${partition}, seg ORDER BY rn ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING)`;
	const next = Array.from(
		{ length: n },
		(_, i) =>
			`${leastOver(`CASE WHEN pushed = 1 AND o = ${i + 1} THEN ts END`, PAST_TS, ahead)} AS nx${i + 1}`,
	);
	if (excluding)
		next.push(
			`${leastOver("CASE WHEN o = 0 THEN ts END", PAST_TS, `OVER (PARTITION BY ${partition} ORDER BY rn ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)`)} AS nextx`,
		);
	ctes.push(`u4 AS (SELECT *, ${next.join(", ")} FROM ${overlapFields ? "assigned" : "u3"})`);
	const count = Array.from(
		{ length: n },
		(_, i) => `CASE WHEN nx${i + 1} <= ts + ${width} THEN 1 ELSE 0 END`,
	).join(" + ");
	ctes.push(`u5 AS (SELECT *, ${count} AS c FROM u4 WHERE pushed = 1)`);
	const noted = excluding ? ` WHERE c = ${n} OR nextx IS NULL OR nextx > ts + ${width}` : "";
	ctes.push(`utrend AS (SELECT * FROM u5${noted})`);
	return ctes;
}

/**
 * Which of an unordered funnel's step events count: all, or with the first
 * step attributed, those with the partition's value, and the others only
 * while the window holds one that has it — since the last event with it, if
 * no gap between the step events after it is wider than the window. From
 * `u0` to `u3`, adding `pushed`.
 */
function pushedCtes(partition: string, width: string, attributed: boolean): string[] {
	if (!attributed) return [`u3 AS (SELECT *, CASE WHEN o > 0 THEN 1 ELSE 0 END AS pushed FROM u0)`];
	const upTo = (end: string) =>
		`OVER (PARTITION BY ${partition}, seg ORDER BY rn ROWS BETWEEN UNBOUNDED PRECEDING AND ${end})`;
	return [
		`u1 AS (SELECT *, max(CASE WHEN o > 0 THEN ts END) ${upTo("1 PRECEDING")} AS prev FROM u0)`,
		`u2 AS (SELECT *, max(CASE WHEN o > 0 AND v IS NOT DISTINCT FROM bv THEN rn END) ${upTo("CURRENT ROW")} AS home, max(CASE WHEN o > 0 AND (prev IS NULL OR prev < ts - ${width}) THEN rn END) ${upTo("CURRENT ROW")} AS gap FROM u1)`,
		`u3 AS (SELECT *, CASE WHEN o > 0 AND home >= gap THEN 1 ELSE 0 END AS pushed FROM u2)`,
	];
}

/**
 * Each person's furthest step, as PostHog's funnel function finds it, from
 * rows a caller made: `source`'s columns `person`, `ts`, `id`, `o` and `s1`
 * to `sn`, as `funnelBuilt` makes `ev`'s. Ordered or unordered, with no
 * exclusions or optional steps. With `touch`, reach also carries the chosen
 * event's breakdown columns. An experiment starts with the exposure (`experiments.ts`). Ends in `reach (person, k)`,
 * `k` the furthest step, from 1; `weighted`, where the rows carry their
 * person's weight as `w`, `reach (person, k, w)`, `w` their least, which a
 * count of people sums (`common.ts`'s `weight`).
 */
export function funnelReachCtes(
	n: number,
	order: "ordered" | "unordered",
	seconds: number,
	source: string,
	weighted = false,
	touch?: { columns: readonly string[]; at: "last_touch" | number },
	overlap = false,
	repeated?: number[][],
): string[] {
	if (n < 2) throw new Error("A funnel needs at least two steps");
	const whole = Math.round(seconds);
	const w = weighted ? ", min(w) AS w" : "";
	const attributed = (test: string) =>
		(touch?.columns ?? [])
			.map((name) => `, max(CASE WHEN ${test} THEN ${name} END) AS ${name}`)
			.join("");
	if (order === "unordered") {
		const hit = touch?.at === "last_touch" ? "rn = jrn" : `o = ${touch?.at}`;
		return [
			...unorderedCtes(
				n,
				"person",
				whole,
				source,
				false,
				false,
				false,
				weighted,
				false,
				touch?.columns,
				overlap,
				repeated,
			),
			`reach AS (SELECT person, max(m) AS k${w}${attributed("front = 1 AND " + hit)} FROM u12 GROUP BY person)`,
		];
	}
	const levels = Array.from({ length: n }, (_, i) => n - i);
	const reached = `CASE ${levels.map((k) => `WHEN a${k} IS NOT NULL THEN ${k}`).join(" ")} ELSE 0 END`;
	// Carry the chosen step's row number along the same path as its times.
	// The first event at maximum depth wins, including when an attempt restarts.
	const at = typeof touch?.at === "number" ? touch.at : null;
	const key = touch ? `, row_number() OVER (PARTITION BY person ORDER BY ${ORDER}) AS mk` : "";
	const ctes = [
		`l1 AS (SELECT *, CASE WHEN s1 = 1 THEN ts END AS a1, CASE WHEN s1 = 1 THEN ts END AS f1${key} FROM ${source})`,
		...orderedLevels(n, "person", whole, false, at),
	];
	if (!touch)
		return [
			...ctes,
			`reach AS (SELECT person, max(${reached}) AS k${w} FROM l${n} GROUP BY person)`,
		];
	const selected =
		at === null
			? "mk"
			: `CASE depth ${levels
					.filter((k) => k >= at)
					.map((k) => `WHEN ${k} THEN ${keyOf(at, k)}`)
					.join(" ")} END`;
	return [
		...ctes,
		`depths AS (SELECT *, ${reached} AS depth FROM l${n})`,
		`touches AS (SELECT *, first_value(${selected}) OVER (PARTITION BY person ORDER BY depth DESC, mk) AS chosen FROM depths)`,
		`reach AS (SELECT person, max(depth) AS k${w}${attributed("mk = chosen")} FROM touches GROUP BY person)`,
	];
}

/** A funnel's plan, for any of its views: `readFunnel`, `readFunnelTimes` or `readFunnelTrends` reads it. */
export function funnelQuery(input: FunnelQuery, given: BuildOptions): QueryPlan {
	return funnelBuilt(input, given) as QueryPlan;
}

/**
 * Which of a funnel's numbers: a step reached, or dropped before — by a
 * breakdown's line; or, in its trends, a period's entrants, converted or not.
 */
export interface FunnelCell {
	/** 1-based. Without `dropped`, who reached it; with, who reached the one before and not it. */
	step?: number;
	dropped?: boolean;
	/** The line, with a breakdown: 0 a value, 1 none, 2 "other". */
	kind?: 0 | 1 | 2;
	bucket?: string;
	/** Trends: the period's index in `funnelPeriods`; with `dropped`, its entrants who did not convert. */
	period?: number;
	/**
	 * With the time of the step before the one `ts` is, as `preceding_ts`:
	 * PostHog's `includePrecedingTimestamp`, which paths between two steps read.
	 */
	preceding?: boolean;
	/**
	 * With the event the number counts each actor at — the counted attempt's
	 * event of the step, the one before for those who dropped — as `mk`, its
	 * time and its id, session and window as one text (`keyedSql`), carried
	 * with the attempt as its time is, so the funnel's events are read once:
	 * PostHog's `includeRecordings`' matching events. For trends, the entry event of the counted attempt.
	 */
	matched?: boolean;
}

/**
 * Who a funnel's number counts, as PostHog's funnel actors (`funnelStep`, a
 * negative one for drop-offs, `funnelStepBreakdown`, and its trends'
 * `funnelTrendsEntrancePeriodStart` and `funnelTrendsDropOff`): each once,
 * at the time they reached the step — the one before, for those who dropped
 * — or, in trends, at the time they entered that period.
 */
export function funnelActorRows(
	input: FunnelQuery,
	cell: FunnelCell,
	given: BuildOptions,
): ActorRows {
	return funnelBuilt(input, given, cell) as ActorRows;
}

/**
 * A funnel's own rows, an actor each, for a question built on them, as
 * PostHog's correlation builds on its funnel's actors (`correlation.ts`):
 * its CTEs, ending in `people (person, k, w, t1 … tn[, path])`, which every
 * order, exclusions and optional steps end in. `k` is the furthest step, 0
 * for one who never did step 1; `w` how many the actor stands for, their
 * least weight, 1 for a group; `t1` the counted attempt's step 1, `tj` its
 * step j, null where it did not reach it. Its breakdown and view are set
 * aside: each actor once, at their furthest.
 */
export interface FunnelPeople {
	funnelStage?: import("./basin-funnel.ts").FunnelStage | undefined;
	ctes: string[];
	/** Whether a `people` row is at step j: on its path, with optional steps, or as far. */
	reached(j: number): string;
	/** The actor of an events row `e.`, as the funnel takes it; a person's through `overrides ov`. */
	actor: string;
	/** Whether `actor` reads `overrides ov`: a person's does. */
	person: boolean;
	/** The events columns `actor` reads, beside `person_key`. */
	columns: string[];
	/** The funnel's read of events, once: what `ev` scans. */
	events: Scan;
	/** Everything the CTEs read, for the estimate. */
	scans: Scan[];
	/** The overrides' bound the CTEs keep to (`overridesSince`). */
	since: Date | null;
	/** The window, rounded as the funnel rounds it. */
	window: TimeWindow;
	/** The conversion window, in whole seconds. */
	seconds: number;
	/** The first-seen table, where it answers a first-time step. */
	derived?: { table: "firsts"; window: TimeWindow };
	/** The group type the actors are, where they are groups. */
	group?: string;
	/** Where the actors are an expression's values: `ev`'s `ap` is a session's person. */
	by?: "session" | "value";
}

export function funnelPeople(
	input: FunnelQuery,
	given: BuildOptions,
	matchEntry = false,
): FunnelPeople {
	const { breakdown: _breakdown, view: _view, ...steps } = input;
	return funnelBuilt(
		steps,
		given,
		matchEntry ? { step: 1, matched: true } : undefined,
		true,
	) as FunnelPeople;
}

function funnelBuilt(
	input: FunnelQuery,
	given: BuildOptions,
	cell?: FunnelCell,
	/** `funnelPeople`'s: the CTEs to `people`, and no answer. */
	ownRows = false,
): QueryPlan | ActorRows | FunnelPeople {
	// Rounded down to the roll interval, so the same question is the same SQL.
	const query: FunnelQuery = { ...input, window: quantizeWindow(input.window, given) };
	const n = query.steps.length;
	if (n < 2) throw new Error("A funnel needs at least two steps");
	const strict = query.order === "strict";
	const unordered = query.order === "unordered";
	// Optional steps: a person is at each step their counted attempt's path holds.
	const optionalSteps = new Set(query.steps.flatMap((step, i) => (step.optional ? [i + 1] : [])));
	if (optionalSteps.has(1)) throw new Error("A funnel's first step is not optional");
	if (optionalSteps.size && unordered)
		throw new Error("An unordered funnel's steps are any of them: none is optional");
	const pathed = optionalSteps.size > 0;
	const bit = (j: number) =>
		`(floor(coalesce(path, 0) / ${2 ** (j - 1)}.0) - 2 * floor(coalesce(path, 0) / ${2 ** j}.0)) = 1`;
	// Whether a person is counted at step j: on their path, or as far.
	const reach = (j: number) => (pathed ? bit(j) : `k >= ${j}`);
	// The last required step before j: what an optional one's rates are of.
	const requiredBefore = (j: number) => {
		let p = j - 1;
		while (optionalSteps.has(p)) p--;
		return p;
	};
	const view: FunnelView = query.view ?? { kind: "steps" };
	if (view.kind !== "steps") {
		const { from, to } = view;
		if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || from >= to || to > n)
			throw new Error("A funnel's view runs from one of its steps to a later one");
		if (view.kind === "time_to_convert" && query.breakdown)
			throw new Error("A funnel's time to convert takes no breakdown");
	}
	const trends = view.kind === "trends" ? view : null;
	const exclusions = query.exclusions ?? [];
	for (const exclusion of exclusions) {
		const { from, to } = exclusion;
		if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || from >= to || to > n)
			throw new Error("An exclusion counts between two of the funnel's steps");
		if (unordered && (from !== 1 || to !== n))
			throw new Error("An unordered funnel's exclusions span every step");
	}
	const excluding = exclusions.length > 0;
	const b: Built = built(given);
	const { catalog, dialect, lag } = b;
	const properties = [
		...filterProperties(query.filters),
		...query.steps.flatMap((step) => filterProperties(step.filters)),
		...exclusions.flatMap((exclusion) => filterProperties(exclusion.filters)),
		...(query.breakdown?.property ? [query.breakdown.property] : []),
		...breakdownProperties(query.breakdown?.parts),
	];
	const current =
		query.person_properties === "current" &&
		properties.some((property) => property.type === "person");
	// Steps' filters stand in the select list, where cohorts are joined rather than tested by `IN`.
	const joins = new CohortJoins(PERSON, b);
	const grouped = groupTypesOf(properties);
	// A person's revenue now, joined where the breakdown reads it (§5.35).
	const revenueJoin = personRevenueJoin(
		b,
		[
			...(query.breakdown?.property ? [query.breakdown.property] : []),
			...breakdownProperties(query.breakdown?.parts),
		],
		PERSON,
	);
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		joins,
		groups: groupAliases(grouped),
		session: "s.",
		...(revenueJoin ? { revenue: revenueJoin.revenue } : {}),
	};
	// The sessions its events are in, where a session property is read: once.
	const sessioned = properties.some((property) => property.type === "session");
	const sessions = sessioned
		? sessionsCtes(
				query.window,
				b,
				properties.some((p) => p.type === "session" && p.key === "$channel_type")
					? { channel: true }
					: {},
			)
		: null;
	const sharedSteps = stepsShare(query.steps);
	const settled = strict || (pathed && excluding) || sharedSteps;
	const columns = new Set(["project_id", "person_key", "timestamp", "event", "__ingest_ts"]);
	if (sessioned) columns.add("session_id");
	if (settled) columns.add("event_id");
	const read = (node: FilterNode | undefined) => {
		for (const column of filterColumns(node, row)) columns.add(column);
	};
	const conditionOf = (spec: { event: string | null; filters?: FilterNode }) => {
		read(spec.filters);
		const parts = [
			...(spec.event === null ? [] : [`e.event = ${literal(spec.event)}`]),
			...(spec.filters ? [filterSql(spec.filters, row)] : []),
		];
		if (parts.length === 0) return "TRUE";
		return parts.length === 1 ? (parts[0] as string) : `(${parts.join(" AND ")})`;
	};
	const tn = Array.from({ length: n }, (_, i) => i + 1);

	// A first-time step's event is the person's chosen first: the least id of
	// their first events that pass the step's and the question's filters,
	// where PostHog's `argMin` takes any of them.
	const firstSteps = query.steps.flatMap((step, i) => (step.math ? [{ step, i }] : []));
	const firstJoins: string[] = [];
	const firstCtes: string[] = [];
	const firstScans: Scan[] = [];
	let firstOverrides = 0;
	let firstPersons = 0;
	let firstDerived: { table: "firsts"; window: TimeWindow } | undefined;
	if (firstSteps.length) {
		columns.add("event_id");
		const plain: RowContext = {
			dialect,
			events: "e.",
			...(current ? { current: "p.properties" } : {}),
			person: PERSON,
			tables: b,
			groups: row.groups ?? new Map(),
		};
		for (const { step, i } of firstSteps) {
			const { actions, rest } = actionsApart(step.filters);
			const withFilters = step.math === "first_time_for_user_with_filters";
			const among = withFilters ? allOf(actions, rest) : actions;
			const matching = withFilters ? query.filters : allOf(rest, query.filters);
			const read = [...filterProperties(among), ...filterProperties(matching)];
			const firsts = firstRows(
				{
					event: step.event,
					window: query.window,
					...(among ? { among } : {}),
					...(matching ? { matching } : {}),
					select: [{ sql: "e.event_id", as: "id" }],
					columns: ["event_id"],
					row: plain,
					current: current && read.some((property) => property.type === "person"),
				},
				given,
				`ft${i + 1}`,
			);
			firstCtes.push(...firsts.ctes);
			firstCtes.push(
				`fp${i + 1} AS (SELECT person, min(id) AS id FROM ft${i + 1} GROUP BY person)`,
			);
			firstJoins.push(`\n    LEFT JOIN fp${i + 1} ON fp${i + 1}.person = ${PERSON}`);
			firstScans.push(...firsts.scans);
			firstOverrides += firsts.overrides;
			firstPersons += firsts.persons;
			if (firsts.derived) firstDerived = firsts.derived;
		}
	}
	const conditions = query.steps.map((step, i) => {
		const condition = conditionOf(step);
		return step.math ? `(${condition} AND e.event_id = fp${i + 1}.id)` : condition;
	});
	const repeated = unordered && sharedSteps ? repeatGroups(query.steps, conditions) : undefined;
	const excluded = exclusions.map(conditionOf);
	// Who goes through it: the person, or the event's group of the type asked.
	const byValue = query.aggregation ? undefined : query.aggregation_sql;
	const actor = query.aggregation
		? groupKeySql(query.aggregation, "e.", dialect)
		: byValue
			? `nullif(CAST((${expressionSql(byValue.expression, "e.", dialect)}) AS VARCHAR), '')`
			: PERSON;
	if (query.aggregation) columns.add("groups");
	if (byValue) for (const column of byValue.expression.columns) columns.add(column);
	// What an actor stands for: a person, or a session, as many as its events
	// are weighted; a group, or another expression's value, once, as the
	// copies a weight stands for would share it.
	const weighted = !query.aggregation && (!byValue || byValue.session);
	if (weighted) columns.add("sample_interval");
	const select = [
		`${actor} AS person`,
		"e.timestamp AS ts",
		settled ? "e.event_id AS id" : "CAST(NULL AS VARCHAR) AS id",
		// The person of a value's events, for a session's actors.
		...(byValue ? [`${PERSON} AS ap`] : []),
		`${weighted ? weight("e") : "1"} AS w`,
		// The event a number counts its actor at, for the recordings it is in.
		...(cell?.matched ? ["e.session_id AS msid", "e.event_id AS meid", "e.window_id AS mwid"] : []),
	];
	if (cell?.matched)
		for (const column of ["session_id", "event_id", "window_id"]) columns.add(column);
	// The source's columns, by name, as each stage passes them on.
	let carried = ["person", "ts", "id", "w", ...(cell?.matched ? ["msid", "meid", "mwid"] : [])];
	conditions.forEach((condition, i) => {
		select.push(`CASE WHEN ${condition} THEN 1 ELSE 0 END AS s${i + 1}`);
		carried.push(`s${i + 1}`);
	});
	// The first step a row can be; 0 for one that can be none.
	select.push(
		`CASE ${conditions.map((condition, i) => `WHEN ${condition} THEN ${i + 1}`).join(" ")} ELSE 0 END AS o`,
	);
	carried.push("o");
	// Whether a row is an exclusion before step k.
	if (excluding) {
		for (let k = 2; k <= n; k++) {
			const before = excluded.filter((_, i) => {
				const exclusion = exclusions[i] as FunnelExclusion;
				return exclusion.from < k && k <= exclusion.to;
			});
			select.push(
				before.length
					? `CASE WHEN ${before.join(" OR ")} THEN 1 ELSE 0 END AS x${k}`
					: `0 AS x${k}`,
			);
			carried.push(`x${k}`);
		}
	}
	if (
		(query.breakdown?.property || query.breakdown?.sql || query.breakdown?.parts?.length) &&
		!query.breakdown.cohorts
	) {
		const { property, sql, normalize_url, cleaning } = query.breakdown;
		const parts = query.breakdown.parts?.length
			? query.breakdown.parts
			: [
					{
						...(property ? { property } : {}),
						...(sql ? { sql } : {}),
						...(normalize_url ? { normalize_url } : {}),
						...(cleaning?.length ? { cleaning } : {}),
					},
				];
		for (const part of parts) for (const column of partColumns(part, row)) columns.add(column);
		const value = breakdownSql(parts, row);
		// Only a step's events carry a value: a strict funnel's others only break
		// attempts — but by every event's own value, those of its value alone.
		const own = query.breakdown.attribution.type === "all_events";
		select.push(
			strict && !own
				? `CASE WHEN ${conditions.join(" OR ")} THEN ${value} END AS v`
				: `${value} AS v`,
		);
		carried.push("v");
	}
	// A strict funnel reads every event: any between two steps breaks the attempt.
	const where = [windowSql(query.window, b, "e.")];
	if (!strict) where.push(`(${[...conditions, ...excluded].join(" OR ")})`);
	if (query.filters) {
		read(query.filters);
		where.push(filterSql(query.filters, row));
	}
	// An actor that is none is left out: an event of no group, a value of none, or of no one (`personOf`).
	where.push(`${actor} IS NOT NULL`);

	// A strict funnel reads every event; another, those its steps and exclusions can be.
	const names = strict ? null : namesOf([...query.steps, ...exclusions]);
	const eventsScan: Scan = {
		table: "events",
		columns: unique(columns),
		...windowScanOf(query.window, lag, b.late),
		...(names ? { names } : {}),
	};
	const since = overridesSince([eventsScan, ...firstScans]);
	const ctes = [overridesCte(b, since)];
	if (current || firstPersons > 0) ctes.push(personsNowCte(b));
	if (sessions) ctes.push(...sessions.ctes);
	ctes.push(...firstCtes);
	const sessionJoin = sessions ? "\n    LEFT JOIN sessions s ON s.sid = lower(e.session_id)" : "";
	ctes.push(`ev AS (
    SELECT ${select.join(", ")}
    FROM ${catalog.events} e${personJoins(catalog, current)}${revenueJoin?.join ?? ""}${joins.sql()}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}${sessionJoin}${firstJoins.join("")}
    WHERE ${where.join("\n      AND ")}
)`);

	// Step attribution: one partition per value the person's events of that
	// step had, and there only events with that value are that step. In an
	// unordered funnel, any step's events, and the partition's own rule.
	const cohorts = query.breakdown?.cohorts;
	// By cohorts, a person's funnel is theirs in each cohort, as a step's value partitions it.
	const attribution = cohorts ? undefined : query.breakdown?.attribution;
	let partition = "person";
	let source = "ev";
	let reads = 1;
	let attributedStep: number | null = null;
	if (cohorts) {
		if (query.aggregation)
			throw new Error("A cohort holds people: a funnel of groups is not broken down by one");
		const first = cohorts[0] as CohortLine;
		const lines =
			cohorts.length === 1 && first.plan !== null
				? `SELECT DISTINCT ev.person, CASE WHEN m.key IS NOT NULL THEN ${literal(first.key)} ELSE ${literal(NOT_IN_COHORT)} END AS bv
        FROM ev LEFT JOIN (${membersSql(first.plan, b, filterSql)}) m ON m.key = ev.person`
				: cohorts
						.map((cohort) =>
							cohort.plan === null
								? `SELECT DISTINCT person, ${literal(cohort.key)} AS bv FROM ev`
								: `SELECT key AS person, ${literal(cohort.key)} AS bv FROM (${membersSql(cohort.plan, b, filterSql)}) m`,
						)
						.join("\n        UNION ALL\n        ");
		ctes.push(`cv AS (
        ${lines}
)`);
		ctes.push(`evb AS (SELECT ev.*, cv.bv FROM ev JOIN cv ON cv.person = ev.person)`);
		carried = [...carried, "bv"];
		reads = 2;
		partition = "person, bv";
		source = "evb";
	} else if (attribution?.type === "all_events") {
		// Each event in its own value's funnel, the person's events apart by value.
		ctes.push(`evb AS (SELECT ev.*, ev.v AS bv FROM ev)`);
		carried = [...carried, "bv"];
		partition = "person, bv";
		source = "evb";
	} else if (attribution?.type === "step") {
		const step = attribution.step;
		if (unordered) {
			if (step !== 1) throw new Error("An unordered funnel attributes only its first step");
			ctes.push(`vals AS (SELECT DISTINCT person, v AS bv FROM ev WHERE o > 0)`);
			ctes.push(`evb AS (SELECT ev.*, vals.bv FROM ev LEFT JOIN vals ON ev.person = vals.person)`);
			carried = [...carried, "bv"];
		} else {
			attributedStep = step;
			ctes.push(`vals AS (SELECT DISTINCT person, v AS bv FROM ev WHERE s${step} = 1)`);
			const own = (column: string) =>
				column === `s${step}`
					? `CASE WHEN ev.s${step} = 1 AND ev.v IS NOT DISTINCT FROM vals.bv THEN 1 ELSE 0 END AS s${step}`
					: `ev.${column}`;
			ctes.push(`evb AS (
    SELECT ${carried.map(own).join(", ")}, ev.s${step} AS m${step}, vals.bv
    FROM ev LEFT JOIN vals ON ev.person = vals.person
)`);
			carried = [...carried, `m${step}`, "bv"];
		}
		reads = 2;
		partition = "person, bv";
		source = "evb";
	}
	// First and last touch: the person's value, from every row of theirs read.
	// A value of the partition's own: a step's, or a cohort's.
	const partitioned =
		attribution?.type === "step" || attribution?.type === "all_events" || Boolean(cohorts);
	const value = partitioned ? "bv" : attribution ? "av" : null;
	if (attribution && (attribution.type === "first_touch" || attribution.type === "last_touch")) {
		ctes.push(`eva AS (SELECT *, ${attributionSql(attribution, partition)} AS av FROM ${source})`);
		carried = [...carried, "av"];
		source = "eva";
	}
	const seconds = Math.round(query.conversion_window_s);
	const within = `INTERVAL '${seconds} seconds'`;
	const personValue = value ? `, ${partitioned ? "bv" : "min(av)"} AS v` : "";

	// Funnel trends: each period people entered in is a funnel of its own. An
	// ordered or strict one's rows are read again for each period of the
	// person's that began within a window before them; step 1 is step 1 only
	// in its own period, though it still keeps a strict funnel's step 1.
	let index = "";
	let byPeriod = false;
	if (trends) {
		const base = Zone.of(trends.zone).startOf(
			query.window.from.getTime(),
			trends.interval,
			trends.week_start,
		);
		index = periodIndexSql(dialect, trends.interval, "ts", trends.zone, base, trends.week_start);
		if (!unordered) {
			const entry = `${index.replaceAll("ts", "r.ts")}`;
			ctes.push(
				`entries AS (SELECT ${partition}, ${index} AS pi, min(ts) AS first_ts, max(ts) AS last_ts FROM ${source} WHERE s1 = 1 GROUP BY ${partition}, ${index})`,
			);
			const same = partitioned ? " AND r.bv IS NOT DISTINCT FROM e.bv" : "";
			const own = (column: string) =>
				column === "s1"
					? `CASE WHEN r.s1 = 1 AND ${entry} = e.pi THEN 1 ELSE 0 END AS s1`
					: `r.${column}`;
			const raw = carried.includes("m1") ? "" : ", r.s1 AS m1";
			ctes.push(`evp AS (
    SELECT ${carried.map(own).join(", ")}${raw}, e.pi${cell ? ", e.first_ts AS entry_ts" : ""}
    FROM ${source} r JOIN entries e ON r.person = e.person${same}
    WHERE r.ts >= e.first_ts AND r.ts <= e.last_ts + ${within}
)`);
			source = "evp";
			partition = `${partition}, pi`;
			byPeriod = true;
			reads *= 2;
		}
	}

	// With `include_recordings`, the step whose event each actor is listed at:
	// the cell's, the one before for those who dropped, or the entry in
	// trends. Key entries after restricting step one to its period. Each comes
	// along with its time, as a key (`keyedSql`), every row of the step
	// keyed by the least id of the step's events at its instant (of an
	// unordered funnel, any step's), so the funnel's events are read once.
	let matchedAt: number | null = null;
	if (cell?.matched && !(unordered && trends)) {
		const step = Math.trunc(cell.step ?? 1);
		matchedAt = trends ? 1 : cell.dropped ? (pathed ? requiredBefore(step) : step - 1) : step;
		if (matchedAt < 1 || matchedAt > n)
			throw new Error("A funnel's matched event is of one of its steps");
		const is = unordered ? "o > 0" : `s${matchedAt} = 1`;
		if (unordered && sharedSteps)
			ctes.push(`evk AS (SELECT *, ${keyedSql()} AS mk FROM ${source})`);
		else
			ctes.push(
				`evk AS (SELECT *, CASE WHEN ${is} THEN min(CASE WHEN ${is} THEN ${keyedSql()} END) OVER (PARTITION BY ${partition}, ts) END AS mk FROM ${source})`,
			);
		source = "evk";
	}

	if (unordered && trends) {
		// A step's value is checked row by row; a cohort's is the partition's alone.
		const stepValued = attribution?.type === "step";
		ctes.push(
			...unorderedTrendCtes(
				n,
				partition,
				seconds,
				source,
				excluding,
				stepValued,
				index,
				sharedSteps
					? [...(value === "av" ? ["av"] : []), ...(cell?.matched ? ["msid", "meid", "mwid"] : [])]
					: undefined,
				repeated,
			),
		);
		ctes.push(`tp AS (
    SELECT ${partition}, pi${value ? `, ${partitioned ? "bv" : "min(av)"} AS v` : ""}, min(w) AS w,
        CASE WHEN max(c) >= ${trends.from} THEN 1 ELSE 0 END AS ent,
        CASE WHEN max(c) >= ${trends.to} THEN 1 ELSE 0 END AS conv${cell?.matched ? `, min(CASE WHEN c >= ${cell.dropped ? trends.from : trends.to} THEN ${keyedSql()} END) AS mk` : ""}
    FROM utrend
    GROUP BY ${partition}, pi
)`);
	} else if (unordered) {
		reads *= 2;
		ctes.push(
			...unorderedCtes(
				n,
				partition,
				seconds,
				source,
				excluding,
				attribution?.type === "step",
				value === "av",
				true,
				matchedAt !== null,
				[],
				sharedSteps,
				repeated,
			),
		);
		const times = tn.map((j) => `max(CASE WHEN front = 1 AND r = ${j} THEN ts END) AS t${j}`);
		// The matched step's event is its time's own row's.
		if (matchedAt !== null)
			times.push(`max(CASE WHEN front = 1 AND r = ${matchedAt} THEN mk END) AS mk`);
		ctes.push(`people AS (
    SELECT ${partition}${personValue}, max(m) AS k, min(w) AS w, ${times.join(", ")}
    FROM u12
    GROUP BY ${partition}
    HAVING max(m) > 0
)`);
	} else {
		// Whether a row can be step j, whatever its value or period; and whether
		// the person's events at its instant are all the same steps and
		// exclusions. The trends function takes each event on its own.
		const can = (j: number) => (j === attributedStep || (byPeriod && j === 1) ? `m${j}` : `s${j}`);
		const extra: string[] = [];
		if (excluding)
			extra.push(`row_number() OVER (PARTITION BY ${partition} ORDER BY ${ORDER}) AS rn`);
		if (trends) {
			extra.push("1 AS uniform");
		} else if (strict || excluding) {
			const mask = [
				...tn.map((j) => `${can(j)} * ${2 ** (j - 1)}`),
				...(excluding ? tn.slice(1).map((k) => `x${k} * ${2 ** (n + k - 2)}`) : []),
			].join(" + ");
			const instant = `OVER (PARTITION BY ${partition}, ts)`;
			extra.push(
				`CASE WHEN min(${mask}) ${instant} = max(${mask}) ${instant} THEN 1 ELSE 0 END AS uniform`,
			);
		}
		if (optionalSteps.size) {
			if (trends) throw new Error("A funnel's optional steps are counted in its steps");
			ctes.push(
				...(excluding ? optionalExclusionCtes : optionalCtes)({
					n,
					partition,
					seconds,
					optional: optionalSteps,
					strict,
					can,
					source,
					extra,
					dialect,
					personValue,
					valued: value === "av" ? ", av" : "",
					at: matchedAt,
				}),
			);
		} else {
			// Level 1: every step-1 row starts an attempt.
			ctes.push(
				`l1 AS (SELECT *, CASE WHEN s1 = 1 THEN ts END AS a1, CASE WHEN s1 = 1 THEN ts END AS f1${matchedAt === 1 ? ", mk AS kf1" : ""}${extra.map((e) => `, ${e}`).join("")} FROM ${source})`,
			);
			ctes.push(
				...(strict
					? strictLevels(n, partition, seconds, can, matchedAt)
					: orderedLevels(n, partition, seconds, excluding, matchedAt)),
			);

			// Each row's furthest step, stopped or not, and the times of the attempt
			// it reached it on unstopped.
			const stopped = excluding && !strict;
			const reached = `CASE ${tn
				.slice()
				.reverse()
				.map(
					(k) =>
						`WHEN a${k} IS NOT NULL${stopped && k > 1 ? ` OR xa${k} IS NOT NULL` : ""} THEN ${k}`,
				)
				.join(" ")} ELSE 0 END`;
			const timeAt = (j: number) => {
				// Step j's time on the attempt a row reached its furthest step with.
				const cases: string[] = [];
				for (let k = Math.max(j, 2); k <= n; k++) {
					const time = j === 1 ? `a${k}` : j === k ? "ts" : `t${k}_${j}`;
					cases.push(`WHEN a${k} IS NOT NULL AND ${reachedCheck(n, k)} THEN ${time}`);
				}
				if (j === 1) cases.push("WHEN a1 IS NOT NULL THEN a1");
				return `CASE ${cases.join(" ")} END`;
			};
			const times = tn.map((j) => `${timeAt(j)} AS rt${j}`);
			let rowKey = "";
			// And the matched step's key, as its time (`keyOf`).
			if (matchedAt !== null) {
				const keyed = matchedAt;
				const cases: string[] = [];
				for (let k = Math.max(keyed, 2); k <= n; k++)
					cases.push(`WHEN a${k} IS NOT NULL AND ${reachedCheck(n, k)} THEN ${keyOf(keyed, k)}`);
				if (keyed === 1) cases.push("WHEN a1 IS NOT NULL THEN mk");
				rowKey = `CASE ${cases.join(" ")} END`;
				times.push(`${rowKey} AS rk`);
			}
			const valued = value === "av" ? ", av" : "";
			// A conversion counts even if an exclusion later stops the attempt.
			// Keep its entry before the exclusion logic discards intermediate arrivals.
			const conversionKey =
				trends && cell?.matched && !cell.dropped
					? `min(CASE WHEN a${trends.to} IS NOT NULL THEN kc${trends.to} END)`
					: null;
			const entry = trends && cell ? ", min(entry_ts) AS entry_ts" : "";
			if (trends && !excluding) {
				const selected = cell?.matched
					? `, ${conversionKey ?? dialect.first(rowKey, `${reached} DESC, ${ORDER}`)} AS mk`
					: "";
				ctes.push(`tp AS (
	    SELECT ${partition}${personValue}, min(w) AS w,
	        CASE WHEN max(${reached}) >= ${trends.from} THEN 1 ELSE 0 END AS ent,
	        CASE WHEN max(${reached}) >= ${trends.to} THEN 1 ELSE 0 END AS conv${entry}${selected}
	    FROM l${n}
	    GROUP BY ${partition}
	)`);
			} else if (trends) {
				const match = conversionKey
					? `, ${conversionKey} OVER (PARTITION BY ${partition}) AS converted_key`
					: "";
				ctes.push(`rows AS (SELECT *, ${reached} AS reached${match} FROM l${n})`);
				ctes.push(
					`best AS (SELECT *, max(reached) OVER (PARTITION BY ${partition}) AS furthest, max(CASE WHEN a${trends.to} IS NOT NULL THEN 1 ELSE 0 END) OVER (PARTITION BY ${partition}) AS conv FROM rows)`,
				);
				ctes.push(...trendRunCtes(partition, n, within, strict));
				// A period converted counts whatever else; one stopped at its furthest
				// step, not at all; and if any of the person's was stopped below it,
				// none of theirs that did not convert.
				const person = partition.replace(", pi", "");
				// Its state: the first head not stopped by the exclusions after it.
				const runOrder = "CASE WHEN state = 1 THEN 1 ELSE 0 END, rn";
				const selected = cell?.matched
					? `, ${conversionKey ? "min(converted_key)" : dialect.first(rowKey, runOrder)} AS mk`
					: "";
				ctes.push(`tstate AS (
	    SELECT ${partition}${personValue}, max(furthest) AS k, max(conv) AS conv, min(w) AS w,
	        ${dialect.first("state", runOrder)} AS state${entry}${selected}
	    FROM trun
	    GROUP BY ${partition}
	)`);
				ctes.push(`tp AS (
	    SELECT ${partition}${value ? ", v" : ""}, w,
	        CASE WHEN conv = 1 THEN 1
	            WHEN k >= ${trends.from} AND state = 0 AND max(CASE WHEN conv = 0 AND state = 2 THEN 1 ELSE 0 END) OVER (PARTITION BY ${person}) = 0 THEN 1
	            ELSE 0 END AS ent,
	        conv${cell ? ", entry_ts" : ""}${cell?.matched ? ", mk" : ""}
	    FROM tstate
	)`);
			} else if (!excluding) {
				ctes.push(`rows AS (
	    SELECT ${partition}, ts, o, id, w, ${reached} AS reached, ${times.join(", ")}${valued}
	    FROM l${n}
	)`);
				ctes.push(
					`best AS (SELECT *, max(reached) OVER (PARTITION BY ${partition}) AS furthest FROM rows)`,
				);
				// The times of the first attempt to reach the furthest step. An ordered
				// funnel's only grow along a person's rows, so each step's least is that
				// attempt's; a strict funnel's are the first such row's, taken whole.
				const pick = (column: string) =>
					strict
						? dialect.first(column, `CASE WHEN reached = furthest THEN 0 ELSE 1 END, ${ORDER}`)
						: `min(CASE WHEN reached = furthest THEN ${column} END)`;
				const personTimes = tn.map((j) => `${pick(`rt${j}`)} AS t${j}`);
				// The matched step's key, as its time: of the same row, or as least.
				if (matchedAt !== null) personTimes.push(`${pick("rk")} AS mk`);
				ctes.push(`people AS (
	    SELECT ${partition}${personValue}, max(furthest) AS k, min(w) AS w, ${personTimes.join(", ")}
	    FROM best
	    GROUP BY ${partition}
	)`);
			} else {
				ctes.push(`rows AS (SELECT *, ${reached} AS reached, ${times.join(", ")} FROM l${n})`);
				ctes.push(
					`best AS (SELECT *, max(reached) OVER (PARTITION BY ${partition}) AS furthest FROM rows)`,
				);
				// At the furthest step: the rows that bring an attempt to it
				// unstopped, and the exclusions that could stop one there. A strict
				// funnel's exclusion stops nothing unless the step is still held.
				const arrives = tn
					.map((k) => {
						const first = k === 1 || strict ? `a${k} IS NOT NULL` : `f${k} IS NOT NULL`;
						return `(furthest = ${k} AND ${first})`;
					})
					.join(" OR ");
				const stops = tn
					.slice(0, -1)
					.map((k) => {
						const held = strict ? ` AND p${k + 1} IS NOT NULL AND ts <= p${k + 1} + ${within}` : "";
						return `(furthest = ${k} AND x${k + 1} = 1 AND uniform = 1${held})`;
					})
					.join(" OR ");
				const start = `CASE furthest ${tn.map((k) => `WHEN ${k} THEN a${k}`).join(" ")} END`;
				ctes.push(`moves AS (
	    SELECT *, CASE WHEN ${arrives} THEN 1 ELSE 0 END AS arrives, CASE WHEN ${stops} THEN 1 ELSE 0 END AS stops, ${start} AS start
	    FROM best
	)`);
				ctes.push(
					`firsts AS (SELECT *, min(CASE WHEN arrives = 1 THEN rn END) OVER (PARTITION BY ${partition}) AS first_rn FROM moves WHERE arrives = 1 OR stops = 1)`,
				);
				// An exclusion before the first arrival stops nothing; one in the
				// same row as an arrival comes before it.
				ctes.push(
					`turns AS (SELECT *, CASE WHEN stops = 1 AND rn > first_rn THEN 1 ELSE 0 END AS xs FROM firsts WHERE rn >= first_rn)`,
				);
				// Each run of arrivals' first, and the time of the next exclusion.
				ctes.push(`runs AS (
	    SELECT *,
	        CASE WHEN arrives = 1 AND (xs = 1 OR coalesce(lag(arrives) OVER (PARTITION BY ${partition} ORDER BY rn), 0) = 0) THEN 1 ELSE 0 END AS head,
	        ${leastOver("CASE WHEN xs = 1 THEN ts END", PAST_TS, `OVER (PARTITION BY ${partition} ORDER BY rn ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)`)} AS next_ts
	    FROM turns
	)`);
				const personTimes = tn.map((j) => `${dialect.first(`rt${j}`, "rn")} AS t${j}`);
				if (matchedAt !== null) personTimes.push(`${dialect.first("rk", "rn")} AS mk`);
				ctes.push(`people AS (
	    SELECT ${partition}${personValue}, max(furthest) AS k, min(w) AS w, ${personTimes.join(", ")}
	    FROM runs
	    WHERE head = 1 AND (next_ts IS NULL OR next_ts > start + ${within})
	    GROUP BY ${partition}
	)`);
			}
		}
	}

	// `ev` is read once; twice with step attribution, twice again for an
	// unordered funnel's copies or for trends' periods. Each read reads
	// `overrides`, and `persons_now` when joined.
	const scans: Scan[] = Array.from({ length: reads }, () => eventsScan);
	const all = [
		...scans,
		...sideScans(reads, current ? reads : 0, since),
		// Each cohort a breakdown lists, read once.
		...(cohorts ?? []).flatMap((cohort) =>
			cohort.plan === null
				? []
				: filterScans({ type: "cohort", not_in: false, plan: cohort.plan }, b),
		),
		...Array.from({ length: reads }, () => [
			...joins.scans(),
			...groupScans(grouped, b),
			...(revenueJoin?.scans ?? []),
			...(sessions ? [sessions.scan] : []),
			// A first-time step's firsts, read with the rows.
			...firstScans,
		]).flat(),
		...sideScans(firstOverrides * reads, firstPersons * reads, since),
	];
	const stage = funnelStage(ctes, {
		n,
		seconds,
		partition,
		extra: [
			"w",
			...(value === "av" ? ["av"] : []),
			...(matchedAt !== null ? ["mk"] : []),
			...(trends ? ["pi"] : []),
			...(cell?.matched && trends ? ["msid", "meid", "mwid"] : []),
		],
		...(pathed
			? {
					ordered: {
						optional: [...optionalSteps],
						strict,
						can: tn.map((j) => (j === attributedStep ? `m${j}` : `s${j}`)),
						at: matchedAt,
						value,
					},
				}
			: {}),
	});
	if (ownRows) {
		const own: FunnelPeople = {
			funnelStage: stage,
			ctes,
			reached: reach,
			actor,
			person: !query.aggregation && !byValue,
			columns: query.aggregation ? ["groups"] : byValue ? [...byValue.expression.columns] : [],
			events: eventsScan,
			scans: all,
			since,
			window: query.window,
			seconds,
			...(firstDerived ? { derived: firstDerived } : {}),
			...(query.aggregation ? { group: query.aggregation } : {}),
			...(byValue ? { by: byValue.session ? ("session" as const) : ("value" as const) } : {}),
		};
		return own;
	}

	let sql: string;
	const limit = query.breakdown?.limit ?? 0;
	let actors: string | null = null;
	if (trends) {
		// By period: who entered and reached `from`, and of them `to`. Values
		// rank by everyone who reached `from`, in every period, as PostHog
		// ranks them; the null value apart.
		let counted = "tp";
		if (value) {
			ctes.push(`tvalued AS (SELECT *, sum(ent * w) OVER (PARTITION BY v) AS total FROM tp)`);
			ctes.push(
				`tranked AS (SELECT *, dense_rank() OVER (ORDER BY CASE WHEN v IS NULL THEN 1 ELSE 0 END, total DESC, v DESC) AS rank FROM tvalued)`,
			);
			counted = "tranked";
		}
		const head = value
			? "CASE WHEN v IS NULL THEN 1 ELSE 0 END AS kind, v AS bucket"
			: "0 AS kind, CAST(NULL AS VARCHAR) AS bucket";
		sql = `WITH ${ctes.join(",\n")}
SELECT ${head}, pi, sum(ent * w) AS entered, sum(conv * w) AS converted
FROM ${counted}${value ? `\nWHERE v IS NULL OR rank <= ${limit}` : ""}
GROUP BY ${value ? "CASE WHEN v IS NULL THEN 1 ELSE 0 END, v" : "1, 2"}, pi`;
		if (cell) {
			const where = [
				`c.pi = ${Math.trunc(cell.period ?? 0)}`,
				"c.ent = 1",
				`c.conv = ${cell.dropped ? 0 : 1}`,
			];
			if (value && cell.kind !== undefined) {
				where.push(
					cell.kind === 1
						? "c.v IS NULL"
						: `c.v = ${literal(cell.bucket ?? "")} AND c.rank <= ${limit}`,
				);
			}
			// Keep the entry time in its own breakdown partition. Joining entries
			// by person and period alone would duplicate actors across values.
			const ts = unordered ? "CAST(NULL AS TIMESTAMP)" : "c.entry_ts";
			actors = `SELECT c.person AS actor, ${ts} AS ts${cell.matched ? ", c.mk" : ""} FROM ${counted} c WHERE ${where.join(" AND ")}`;
		}
	} else if (view.kind === "time_to_convert") {
		const bins =
			view.bins === undefined
				? "least(60, greatest(1, CAST(ceil(cbrt(people)) AS BIGINT)))"
				: String(Math.min(90, Math.max(1, Math.round(view.bins))));
		// Each actor's time, as many times as they stand for: their count and
		// mean weighted, and their median `weightedQuantile`'s.
		ctes.push(
			`samples AS (SELECT date_part('epoch', t${view.to}) - date_part('epoch', t${view.from}) AS s, w FROM people WHERE k >= ${view.to})`,
		);
		const middle = weightedQuantile("s", "w", [], "sq");
		ctes.push(`sranks AS (SELECT s, w, ${middle.columns.join(", ")} FROM samples)`);
		ctes.push(`spread AS (
    SELECT s, w, sum(w) OVER () AS people, floor(min(s) OVER ()) AS lo, ceil(max(s) OVER ()) AS hi,
        sum(s * w) OVER () / nullif(sq_all, 0) AS mean, ${middle.at(0.5, (expr) => `max(${expr}) OVER ()`)} AS middle
    FROM sranks
)`);
		if (view.fixed) {
			// A comparison's shared bins, as PostHog's `explicit_bins`.
			const { lo, width, bins: count } = view.fixed;
			ctes.push(
				`widths AS (SELECT s, w, people, hi, mean, middle, ${lo} AS lo, ${width} AS width, ${count} AS bins FROM spread)`,
			);
		} else {
			ctes.push(`sized AS (SELECT *, ${bins} AS bins FROM spread)`);
			ctes.push(
				`widths AS (SELECT *, CASE WHEN ceil((hi - lo) / bins) > 0 THEN ceil((hi - lo) / bins) ELSE 60 END AS width FROM sized)`,
			);
		}
		sql = `WITH ${ctes.join(",\n")}
SELECT people, lo, hi, width, bins, mean, middle, floor((s - lo) / width) AS bin, sum(w) AS persons
FROM widths
GROUP BY people, lo, hi, width, bins, mean, middle, floor((s - lo) / width)`;
	} else {
		// Rank the values, then bucket each person, once per bucket.
		let bucketed = "people";
		if (value) {
			const counts = Array.from({ length: n }, (_, i) => n - i).map(
				(k) => `sum(CASE WHEN ${reach(k)} THEN w ELSE 0 END) OVER (PARTITION BY v) AS c${k}`,
			);
			ctes.push(`valued AS (SELECT *, ${counts.join(", ")} FROM people)`);
			const order = [
				"CASE WHEN v IS NULL THEN 1 ELSE 0 END",
				...Array.from({ length: n }, (_, i) => `c${n - i} DESC`),
				"v",
			].join(", ");
			ctes.push(`ranked AS (SELECT *, dense_rank() OVER (ORDER BY ${order}) AS rank FROM valued)`);
			const pick = (j: number) => dialect.first(`t${j}`, "k DESC, v");
			ctes.push(`kinds AS (
    SELECT person, k, v, w, ${pathed ? "path, " : ""}${tn.map((j) => `t${j}`).join(", ")},${matchedAt === null ? "" : " mk,"}
        CASE WHEN v IS NULL THEN 1 WHEN rank <= ${limit} THEN 0 ELSE 2 END AS kind,
        CASE WHEN v IS NOT NULL AND rank <= ${limit} THEN v END AS bucket
    FROM ranked
)`);
			// A person with several values in one bucket — "other", by step — is
			// counted there once, at the furthest they got under any of them.
			ctes.push(`buckets AS (
    SELECT person, kind, bucket, max(k) AS k, min(w) AS w,${pathed ? ` ${dialect.first("path", "k DESC, v")} AS path,` : ""}
        ${tn.map((j) => `${pick(j)} AS t${j}`).join(", ")}${matchedAt === null ? "" : `, ${dialect.first("mk", "k DESC, v")} AS mk`}
    FROM kinds
    GROUP BY person, kind, bucket
)`);
			bucketed = "buckets";
		}

		if (cell) {
			const step = Math.trunc(cell.step ?? 1);
			// Dropped: at the last required step before it, and not at it.
			const dropped = pathed
				? `${bit(requiredBefore(step))} AND NOT ${bit(step)}`
				: `k = ${step - 1}`;
			const where = [cell.dropped ? dropped : reach(step)];
			if (value && cell.kind !== undefined) {
				where.push(`kind = ${cell.kind}`);
				if (cell.kind === 0) where.push(`bucket = ${literal(cell.bucket ?? "")}`);
			}
			const at = cell.dropped ? (pathed ? requiredBefore(step) : step - 1) : step;
			if (cell.preceding && at < 2)
				throw new Error("The first step has no step before it, as PostHog's has none");
			const preceding = cell.preceding ? `, t${at - 1} AS preceding_ts` : "";
			if (cell.matched && cell.preceding)
				throw new Error("A funnel's matched events go without its preceding times");
			// The event at that moment that is the step, carried with its time.
			const matched = cell.matched ? ", mk" : "";
			actors = `SELECT person AS actor, t${at} AS ts${preceding}${matched} FROM ${bucketed} WHERE ${where.join(" AND ")}`;
		}
		// People at each step, as many as each stands for; their times' means
		// weighted, and their medians `weightedQuantile`'s: within each line,
		// and, for the grand total's, over every line at once.
		const stepCounts = tn.map((j) => `sum(CASE WHEN ${reach(j)} THEN w ELSE 0 END) AS step_${j}`);
		const line = value ? ["kind", "bucket"] : [];
		const timed: string[] = [];
		const ranks: string[] = [];
		const gaps: string[] = [];
		// Broken down, a line's median on its own row, the grand total's on that one's.
		const onLines = (sql: string) => (value ? `CASE WHEN grouping(kind) = 0 THEN ${sql} END` : sql);
		for (let i = 1; i < n; i++) {
			// With optional steps, each required step's from the required step
			// before it, on the step it ends at; an optional step has none.
			const j = i + 1;
			const prev = pathed ? requiredBefore(j) : i;
			if (pathed && optionalSteps.has(j)) {
				gaps.push(`CAST(NULL AS DOUBLE) AS avg_${i}`, `CAST(NULL AS DOUBLE) AS median_${i}`);
				continue;
			}
			const gap = `CASE WHEN ${reach(j)} AND t${j} > t${prev} THEN date_part('epoch', t${j}) - date_part('epoch', t${prev}) END`;
			timed.push(`${gap} AS g${i}`);
			const median = weightedQuantile(`g${i}`, "w", line, `g${i}`);
			ranks.push(...median.columns);
			gaps.push(
				`sum(g${i} * w) / sum(CASE WHEN g${i} IS NOT NULL THEN w END) AS avg_${i}`,
				`${onLines(median.at(0.5, (expr) => `max(${expr})`))} AS median_${i}`,
			);
		}
		// PostHog's `total_median_conversion_time`: the median of each completer's
		// time from the first step to the last, over every line at once — the
		// grand total's row, `kind` null, broken down.
		timed.push(
			`CASE WHEN ${reach(n)} THEN date_part('epoch', t${n}) - date_part('epoch', t1) END AS gt`,
		);
		const totals = weightedQuantile("gt", "w", [], "gt");
		ranks.push(...totals.columns);
		const whole = totals.at(0.5, (expr) => `max(${expr})`);
		const totalMedian = `${value ? `CASE WHEN grouping(kind) = 1 THEN ${whole} END` : whole} AS total_median`;
		ctes.push(`timed AS (SELECT *, ${timed.join(", ")} FROM ${bucketed})`);
		ctes.push(`timed_ranks AS (SELECT *, ${ranks.join(", ")} FROM timed)`);
		const head = value ? "kind, bucket" : "0 AS kind, CAST(NULL AS VARCHAR) AS bucket";
		sql = `WITH ${ctes.join(",\n")}
SELECT ${head}, ${[...stepCounts, ...gaps, totalMedian].join(", ")}
FROM timed_ranks${value ? "\nGROUP BY GROUPING SETS ((kind, bucket), ())" : ""}`;
	}

	if (cell && actors !== null) {
		// A session's actors list its person: the least of its events'.
		const sessions = byValue?.session === true;
		return {
			ctes,
			funnelStage: stage,
			sql: sessions
				? `SELECT a.*, sp.ap AS person FROM (${actors}) a LEFT JOIN (SELECT person, min(ap) AS ap FROM ev GROUP BY person) sp ON sp.person = a.actor`
				: actors,
			// The rows are read once more, for who is listed; a session's person, once
			// again. The event each is counted at comes with them.
			scans: [...all, eventsScan, ...(sessions ? [eventsScan] : [])],
			...(cell.matched ? { matched: "actor" as const } : {}),
			...(query.aggregation ? { group: query.aggregation } : {}),
			...(byValue ? { by: sessions ? "session" : "value" } : {}),
		};
	}
	return {
		sql,
		funnelStage: stage,
		reads: unique(eventsScan.columns),
		tables: unique(all.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		// The first-seen table, where it answers a first-time step.
		source: firstDerived ? "rollup" : "raw",
		scans: all,
		...(firstDerived ? { derived: [firstDerived] } : {}),
	};
}

/** No level beyond `k` was reached by the row: `k` is its furthest. */
function reachedCheck(n: number, k: number): string {
	const beyond: string[] = [];
	for (let m = k + 1; m <= n; m++) beyond.push(`a${m} IS NULL`);
	return beyond.length ? beyond.join(" AND ") : "TRUE";
}

/** A funnel's line for those not in its one cohort: PostHog's `NOT_IN_COHORT_ID`. */
export const NOT_IN_COHORT = "not_in";

/** Earlier than any event: the start no attempt has. */
const EPOCH = "TIMESTAMP '1970-01-01 00:00:00'";

/**
 * The value a person's funnel is attributed to, on every row: the first or
 * last funnel event that has one, ties going to the lesser value, then the
 * greater, so the answer never depends on the order an engine read them in.
 */
function attributionSql(
	attribution: FunnelAttribution | undefined,
	partition: string,
): string | null {
	if (!attribution || (attribution.type !== "first_touch" && attribution.type !== "last_touch"))
		return null;
	const missing = "CASE WHEN v IS NULL THEN 1 ELSE 0 END";
	const order =
		attribution.type === "first_touch"
			? `${missing}, ts, o, v`
			: `${missing}, ts DESC, o DESC, v DESC`;
	return `first_value(v) OVER (PARTITION BY ${partition} ORDER BY ${order})`;
}

/** One line of a funnel's answer. */
export interface FunnelLine {
	kind: 0 | 1 | 2;
	bucket: string | null;
	/** Persons at each step. */
	persons: number[];
	/** Seconds from each step to the next: `avg[0]` is step 1 to 2. Null: no one's was over zero. */
	average_seconds: Array<number | null>;
	median_seconds: Array<number | null>;
}

/** A funnel's rows, as its answer's lines: values by rank, then null, then other. */
export function readFunnel(query: FunnelQuery, rows: Array<Record<string, unknown>>): FunnelLine[] {
	const n = query.steps.length;
	const number = (value: unknown) => (value === null || value === undefined ? null : Number(value));
	// The grand total's row, broken down, holds only the median of the totals;
	// and a value no one reached the first step under is no line, as PostHog
	// keeps none: a strict funnel's other events can carry one.
	const lined = query.breakdown
		? rows.filter(
				(row) => row.kind !== null && row.kind !== undefined && Number(row.step_1 ?? 0) > 0,
			)
		: rows;
	const lines = lined.map((row): FunnelLine => {
		const persons = Array.from({ length: n }, (_, i) => number(row[`step_${i + 1}`]) ?? 0);
		const average_seconds = Array.from({ length: n - 1 }, (_, i) => number(row[`avg_${i + 1}`]));
		const median_seconds = Array.from({ length: n - 1 }, (_, i) => number(row[`median_${i + 1}`]));
		const kind = Number(row.kind) as 0 | 1 | 2;
		const bucket = row.bucket === null || row.bucket === undefined ? null : String(row.bucket);
		return { kind, bucket, persons, average_seconds, median_seconds };
	});
	if (!query.breakdown && lines.length === 0) {
		lines.push({
			kind: 0,
			bucket: null,
			persons: Array.from({ length: n }, () => 0),
			average_seconds: Array.from({ length: n - 1 }, () => null),
			median_seconds: Array.from({ length: n - 1 }, () => null),
		});
	}
	return lines.sort((a, b) => {
		if (a.kind !== b.kind) return a.kind - b.kind;
		for (let i = n - 1; i >= 0; i--) {
			const d = (b.persons[i] ?? 0) - (a.persons[i] ?? 0);
			if (d !== 0) return d;
		}
		const x = a.bucket ?? "";
		const y = b.bucket ?? "";
		return x < y ? -1 : x > y ? 1 : 0;
	});
}

/**
 * PostHog's `total_median_conversion_time`: the median of each completer's
 * time from the first step to the last, in seconds, over every line; null
 * where no one completed.
 */
export function readFunnelTotalMedian(
	query: FunnelQuery,
	rows: Array<Record<string, unknown>>,
): number | null {
	const total = query.breakdown
		? rows.find((row) => row.kind === null || row.kind === undefined)
		: rows[0];
	const value = total?.total_median;
	return value === null || value === undefined ? null : Number(value);
}

/** A funnel's time to convert, as PostHog's: bins and the times' average and median. */
export interface FunnelTimes {
	/** Each bin's start, in seconds, and the persons in it: one more bin than asked for, as PostHog's. */
	bins: Array<[number, number]>;
	average_seconds: number | null;
	median_seconds: number | null;
}

/** Bins as PostHog lays them out: the first's start, their width, and how many. */
export interface FunnelBins {
	lo: number;
	width: number;
	bins: number;
}

/** What a time to convert's rows say of its times: how many, the least and the most, rounded out. */
export function funnelTimeSpread(
	rows: Array<Record<string, unknown>>,
): { people: number; lo: number; hi: number } | null {
	const first = rows[0];
	if (!first || !Number(first.people)) return null;
	return { people: Number(first.people), lo: Number(first.lo), hi: Number(first.hi) };
}

/**
 * The bins two periods share, so their histograms share an axis: PostHog's
 * `compute_shared_bin_boundaries`, over both periods' times. Null when
 * neither had one.
 */
export function sharedBins(
	spreads: ReadonlyArray<{ people: number; lo: number; hi: number } | null>,
	binCount?: number,
): FunnelBins | null {
	const seen = spreads.filter((spread): spread is NonNullable<typeof spread> => spread !== null);
	if (seen.length === 0) return null;
	const lo = Math.floor(Math.min(...seen.map((spread) => spread.lo)));
	const hi = Math.ceil(Math.max(...seen.map((spread) => spread.hi)));
	const people = seen.reduce((n, spread) => n + spread.people, 0);
	const bins =
		binCount === undefined
			? // Rounded before the ceiling, so a perfect cube is not tipped over by float error.
				Math.min(60, Math.max(1, Math.ceil(Number(Math.cbrt(people).toFixed(9)))))
			: Math.min(90, Math.max(1, Math.round(binCount)));
	const raw = Math.ceil((hi - lo) / bins);
	return { lo, width: raw > 0 ? raw : 60, bins };
}

/** A time to convert's rows, as its bins: empty, PostHog's two of a minute, or the fixed bins, empty. */
export function readFunnelTimes(
	rows: Array<Record<string, unknown>>,
	fixed?: FunnelBins,
): FunnelTimes {
	const first = rows[0];
	if (!first && fixed)
		return {
			bins: Array.from({ length: fixed.bins + 1 }, (_, i) => [
				Math.round(fixed.lo + i * fixed.width),
				0,
			]),
			average_seconds: null,
			median_seconds: null,
		};
	if (!first)
		return {
			bins: [
				[0, 0],
				[60, 0],
			],
			average_seconds: null,
			median_seconds: null,
		};
	const lo = Number(first.lo);
	const width = Number(first.width);
	const persons = new Map(rows.map((row) => [Number(row.bin), Number(row.persons)]));
	return {
		bins: Array.from({ length: Number(first.bins) + 1 }, (_, i) => [
			Math.round(lo + i * width),
			persons.get(i) ?? 0,
		]),
		average_seconds: first.mean === null ? null : Number(first.mean),
		median_seconds: first.middle === null ? null : Number(first.middle),
	};
}

/** The periods of a funnel's trends: each one's start, from the one its window begins in. */
export function funnelPeriods(query: FunnelQuery, given: TableOptions = {}): number[] {
	const view = query.view;
	if (view?.kind !== "trends") return [];
	const window = quantizeWindow(query.window, given);
	return Zone.of(view.zone).periods(
		{ from: window.from.getTime(), to: window.to.getTime() },
		view.interval,
		view.week_start,
	);
}

/** One line of a funnel's trends: by period, who reached `from`, and of them `to`. */
export interface FunnelTrendLine {
	kind: 0 | 1;
	bucket: string | null;
	entered: number[];
	converted: number[];
}

/**
 * A funnel's trends rows as lines, every period filled: by breakdown value,
 * the most entered first and ties by value, last first, as PostHog orders
 * them; the null value last.
 */
export function readFunnelTrends(
	query: FunnelQuery,
	rows: Array<Record<string, unknown>>,
	periods: number,
): FunnelTrendLine[] {
	const lines = new Map<string, FunnelTrendLine>();
	const lineOf = (kind: 0 | 1, bucket: string | null) => {
		const key = `${kind}/${bucket}`;
		let line = lines.get(key);
		if (!line) {
			line = {
				kind,
				bucket,
				entered: Array.from({ length: periods }, () => 0),
				converted: Array.from({ length: periods }, () => 0),
			};
			lines.set(key, line);
		}
		return line;
	};
	if (!query.breakdown) lineOf(0, null);
	for (const row of rows) {
		const at = Number(row.pi);
		if (!(at >= 0 && at < periods)) continue;
		const bucket = row.bucket === null || row.bucket === undefined ? null : String(row.bucket);
		const line = lineOf(Number(row.kind) === 1 ? 1 : 0, bucket);
		line.entered[at] = Number(row.entered);
		line.converted[at] = Number(row.converted);
	}
	const total = (line: FunnelTrendLine) => line.entered.reduce((a, b) => a + b, 0);
	return [...lines.values()].sort(
		(a, b) =>
			a.kind - b.kind ||
			total(b) - total(a) ||
			((b.bucket ?? "") < (a.bucket ?? "") ? -1 : (b.bucket ?? "") > (a.bucket ?? "") ? 1 : 0),
	);
}
