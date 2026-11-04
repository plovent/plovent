/**
 * PostHog's funnel functions, ported line for line, and the answers they
 * give over made-up events: `funnel-udf/src/steps.rs` (PostHog at
 * `73676d4`, optional steps at `6e7cc9f`) for ordered and strict funnels,
 * and `unordered_steps.rs` (at `6e7cc9f`), MIT, (c) PostHog Inc. Shared by
 * the funnels' tests (`funnels.test.ts`) and funnel correlation's
 * (`correlation.test.ts`), whose answer is PostHog's correlation runner's
 * (`funnel_correlation_query_runner.py` at `938cae8f0d`), ported below.
 */

import { COLUMN_PROPERTIES, PROMOTED_PROPERTIES } from "@plovent/schema";
import {
	AUTOCAPTURE,
	type Correlation,
	type CorrelationAnswer,
	type CorrelationQuery,
	stepNames,
} from "./correlation.ts";
import { type FunnelQuery, NOT_IN_COHORT } from "./funnels.ts";
import {
	cohortMembers,
	type Fixture,
	type FixtureEvent,
	groupKeyOf,
	groupsNow,
	matches,
	personOf,
	personsNow,
	propertyValue,
	type Reading,
} from "./questions.fixture.ts";

// ---------------------------------------------------------------------------
// PostHog's function, ported. Names follow steps.rs.

export interface UdfEvent {
	timestamp: number;
	uuid: number;
	breakdown: string | null;
	steps: number[];
}

interface Entered {
	timestamp: number;
	excluded: boolean;
	timings: number[];
	uuids: number[];
	steps: number;
	/** Not the function's: each step's time on the path, optional ones included, for the answer's times. */
	at: Record<number, number>;
}

const DEFAULT: Entered = {
	timestamp: 0,
	excluded: false,
	timings: [],
	uuids: [],
	steps: 0,
	at: {},
};

/** The first step an event can be, or 0 for none: the SQL's order at an instant. */
export function firstStep(event: { steps: number[] }): number {
	const steps = event.steps.filter((step) => step > 0);
	return steps.length ? Math.min(...steps) : 0;
}

/**
 * `whole`: take every event on its own, all its steps at once, as the SQL
 * does, rather than splitting same-instant events of different steps into
 * one per step. The two differ only for a funnel that repeats an event.
 */
export function run(
	numSteps: number,
	windowSeconds: number,
	breakdownStep: number | null,
	propVal: string | null,
	events: UdfEvent[],
	whole = false,
	strict = false,
	/** `optional_steps`, 1-based, as the function at `6e7cc9f` takes them. */
	optional: ReadonlySet<number> = new Set(),
): {
	step: number;
	timings: number[];
	path: number;
	at: Record<number, number>;
	/** Not the function's: the counted attempt's step 1, as each step's time is in `at`. */
	start: number;
	/** The function's: the counted attempt's required steps' events, in order, by `uuid`. */
	uuids: number[];
} {
	let maxStep: [number, Entered] = [0, DEFAULT];
	const entered: Entered[] = Array.from({ length: numSteps + 1 }, () => DEFAULT);

	const process = (event: UdfEvent, multiple: boolean, together = false) => {
		for (const signed of [...event.steps].reverse()) {
			// An exclusion before step k is -k.
			const exclusion = signed < 0;
			const step = Math.abs(signed);
			let previousIndex = step - 1;
			let previousTimestamp = (entered[previousIndex] as Entered).timestamp;
			let inWindow =
				previousTimestamp !== 0 && event.timestamp - previousTimestamp <= windowSeconds;
			// Through optional steps with no attempt in its window, to the step before.
			while (
				previousIndex > 0 &&
				(previousTimestamp === 0 || !inWindow) &&
				optional.has(previousIndex)
			) {
				previousIndex--;
				previousTimestamp = (entered[previousIndex] as Entered).timestamp;
				inWindow = previousTimestamp !== 0 && event.timestamp - previousTimestamp <= windowSeconds;
			}
			const already =
				(entered[step] as Entered).timestamp === previousTimestamp &&
				(entered[step] as Entered).timestamp !== 0;
			if (inWindow && !already && exclusion) {
				const previous = entered[previousIndex] as Entered;
				if (!previous.excluded) {
					entered[previousIndex] = { ...previous, excluded: true };
					if (
						maxStep[0] === previousIndex &&
						event.timestamp - maxStep[1].timestamp <= windowSeconds
					) {
						maxStep = [maxStep[0], { ...maxStep[1], excluded: true }];
					}
				}
			} else if (inWindow && !already) {
				const previous = entered[previousIndex] as Entered;
				// The attributed step's own event must have the value. The function
				// checks the step it took the attempt from, the same step but where an
				// optional one was skipped, which lands on another event (API.md §5.4).
				const unmatched =
					breakdownStep !== null && step === breakdownStep + 1 && propVal !== event.breakdown;
				const used = multiple && previous.uuids.includes(event.uuid);
				if (!unmatched && !used) {
					const required = !optional.has(step);
					const next: Entered = {
						timestamp: previous.timestamp,
						excluded: previous.excluded,
						timings: required ? [...previous.timings, event.timestamp] : previous.timings,
						uuids: required ? [...previous.uuids, event.uuid] : previous.uuids,
						steps: previous.steps | (1 << (step - 1)),
						at: { ...previous.at, [step]: event.timestamp },
					};
					if (!previous.excluded) entered[step] = next;
					if (step > maxStep[0] || (step === maxStep[0] && maxStep[1].excluded))
						maxStep = [step, next];
				}
			}
		}
		// A strict funnel: every step this event cannot be loses its attempt —
		// unless it came at one instant with events of other steps.
		if (strict && !multiple && !together) {
			for (let i = 1; i <= numSteps; i++) if (!event.steps.includes(i)) entered[i] = DEFAULT;
		}
	};

	for (let i = 0; i < events.length;) {
		const timestamp = (events[i] as UdfEvent).timestamp;
		const group: UdfEvent[] = [];
		while (i < events.length && (events[i] as UdfEvent).timestamp === timestamp)
			group.push(events[i++] as UdfEvent);
		entered[0] = { timestamp, excluded: false, timings: [], uuids: [], steps: 0, at: {} };
		const allEqual = group.every(
			(e) => JSON.stringify(e.steps) === JSON.stringify((group[0] as UdfEvent).steps),
		);
		if (whole) {
			// Each event whole, in the order of the first step it can be, as the
			// SQL takes them; one that can be none first. At a mixed instant an
			// exclusion counts for nothing, as in the function.
			const ordered = [...group]
				.sort((a, b) => firstStep(a) - firstStep(b))
				.map((e) => (allEqual ? e : { ...e, steps: e.steps.filter((x) => x > 0) }));
			for (const event of ordered) process(event, false, !allEqual);
		} else if (group.length === 1 || allEqual) {
			for (const event of group) process(event, false);
		} else {
			const flat = group
				.flatMap((event) => event.steps.filter((s) => s > 0).map((s) => ({ ...event, steps: [s] })))
				.sort((a, b) => (a.steps[0] as number) - (b.steps[0] as number));
			for (const event of flat) process(event, true);
		}
		if ((entered[numSteps] as Entered).timestamp > 0) break;
	}
	// A person whose furthest attempt ends stopped is left out: step -1.
	if (maxStep[1].excluded) return { step: -1, timings: [], path: 0, at: {}, start: 0, uuids: [] };
	const timings = maxStep[1].timings;
	return {
		step: maxStep[0],
		timings: timings.slice(1).map((t, i) => t - (timings[i] as number)),
		path: maxStep[1].steps,
		at: maxStep[1].at,
		start: maxStep[1].timestamp,
		uuids: maxStep[1].uuids,
	};
}

/**
 * `unordered_steps.rs`, ported. Each step keeps its events in the window of
 * the latest; an event that can be several steps goes to whichever has gone
 * longest without one; an exclusion (every step negative) clears them all.
 */
export function runUnordered(
	numSteps: number,
	windowSeconds: number,
	breakdownStep: number | null,
	propVal: string | null,
	events: UdfEvent[],
): {
	step: number;
	timings: number[];
	/** Not the function's: the counted steps' earliest events in the window, in time order, its timings' ends. */
	times: number[];
} {
	let maxStep: [number, number[]] = [0, []];
	let byStep: UdfEvent[][] = Array.from({ length: numSteps }, () => []);
	let completed = 0;
	const update = () => {
		if (completed > maxStep[0]) {
			const fronts = byStep
				.filter((d) => d.length)
				.map((d) => (d[0] as UdfEvent).timestamp)
				.sort((a, b) => a - b);
			maxStep = [completed, fronts];
		}
	};
	const process = (event: UdfEvent) => {
		for (;;) {
			let at = -1;
			byStep.forEach((d, i) => {
				const front = d[0];
				if (
					front &&
					(at < 0 || front.timestamp < ((byStep[at] as UdfEvent[])[0] as UdfEvent).timestamp)
				)
					at = i;
			});
			if (at < 0) break;
			const oldest = ((byStep[at] as UdfEvent[])[0] as UdfEvent).timestamp;
			if (completed < numSteps && oldest + windowSeconds >= event.timestamp) break;
			update();
			(byStep[at] as UdfEvent[]).shift();
			if ((byStep[at] as UdfEvent[]).length === 0) completed--;
		}
		if (event.steps.every((x) => x < 0)) {
			byStep = Array.from({ length: numSteps }, () => []);
			completed = 0;
			return;
		}
		let step = 0;
		for (const s of event.steps.filter((x) => x > 0)) {
			const back = (d: UdfEvent[]) => (d.length ? (d[d.length - 1] as UdfEvent).timestamp : 0);
			if (step === 0 || back(byStep[s - 1] as UdfEvent[]) < back(byStep[step - 1] as UdfEvent[]))
				step = s;
		}
		if (breakdownStep !== null && completed === breakdownStep && propVal !== event.breakdown)
			return;
		const deque = byStep[step - 1] as UdfEvent[];
		if (deque.length === 0) completed++;
		deque.push(event);
	};
	for (let i = 0; i < events.length; i++) {
		process(events[i] as UdfEvent);
		if (maxStep[0] === numSteps) break;
		if (i === events.length - 1) update();
	}
	const timings = maxStep[1];
	return {
		step: maxStep[0],
		timings: timings.slice(1).map((t, i) => t - (timings[i] as number)),
		times: timings,
	};
}

// ---------------------------------------------------------------------------
// The answer PostHog's function gives, over the fixture.

export type Result = {
	person: string;
	value: string | null;
	step: number;
	timings: number[];
	/** The function's bitmask of the counted path's steps, and each step's time on it. */
	path?: number;
	at?: Record<number, number>;
	/**
	 * Not the function's: the counted attempt's step 1, and its last step,
	 * null where it did not reach it, epoch ms. What PostHog's actors query
	 * reads as `first_timestamp` and `final_timestamp`.
	 */
	start: number;
	final: number | null;
	/** The counted attempt's required steps' events, in order, as indexes of the fixture's: ordered funnels'. */
	uuids?: number[];
};

/** Each person's result from PostHog's function, once per breakdown value they are counted under. */
export function referenceResults(fixture: Fixture, query: FunnelQuery, whole = false): Result[] {
	const strict = query.order === "strict";
	const unordered = query.order === "unordered";
	const read: Reading = {
		fixture,
		current: query.person_properties === "current",
		now: personsNow(fixture),
	};
	const n = query.steps.length;
	const from = query.window.from.getTime();
	const to = query.window.to.getTime();
	const stepsOf = (e: FixtureEvent) =>
		query.steps.flatMap((step, i) =>
			(step.event === null || e.event === step.event) && matches(read, step.filters, e)
				? [i + 1]
				: [],
		);
	// PostHog's steps array: the steps, then -k for each exclusion before step k.
	const signedOf = (e: FixtureEvent) => {
		const stops: number[] = [];
		for (let k = 2; k <= n; k++) {
			const stopping = (query.exclusions ?? []).some(
				(x) =>
					x.from < k &&
					k <= x.to &&
					(x.event === null || e.event === x.event) &&
					matches(read, x.filters, e),
			);
			if (stopping) stops.push(-k);
		}
		return [...stepsOf(e), ...stops];
	};
	const byPerson = new Map<string, Array<{ e: FixtureEvent; steps: number[]; uuid: number }>>();
	fixture.events.forEach((e, uuid) => {
		if (e.timestamp < from || e.timestamp >= to || !matches(read, query.filters, e)) return;
		const steps = signedOf(e);
		// A strict funnel is fed every event, as PostHog feeds its function.
		if (steps.length === 0 && !strict) return;
		// Who goes through it: the person, or the event's group; an event in none is left out.
		const person = query.aggregation ? groupKeyOf(e, query.aggregation) : personOf(fixture, e);
		if (person === null) return;
		byPerson.set(person, [...(byPerson.get(person) ?? []), { e, steps, uuid }]);
	});

	// Each value its own funnel: every event carries its value, a strict one's others too.
	const allEvents = query.breakdown?.attribution.type === "all_events";
	const valueOf = (e: FixtureEvent) => {
		if (!query.breakdown || (strict && !allEvents && stepsOf(e).length === 0)) return null;
		if (!query.breakdown.property) return null;
		let text = propertyValue(read, query.breakdown.property, e);
		if (text !== null && query.breakdown.normalize_url) {
			const trimmed = text.replace(/[/?#]+$/, "");
			text = trimmed === "" ? "/" : trimmed;
		}
		return text === null || text === "" ? null : text.slice(0, 400);
	};
	// By cohorts: who is in each listed one now, everyone in `all`.
	const cohorts = (query.breakdown?.cohorts ?? []).map((cohort) => ({
		key: cohort.key,
		members: cohort.plan === null ? null : cohortMembers(fixture, cohort.plan),
	}));
	const results: Result[] = [];
	for (const [person, rows] of byPerson) {
		// Same-instant events by id, as the SQL orders them: PostHog's own order
		// for them is whichever its array met them in. An unordered funnel's by
		// the first step they can be first, exclusions before steps.
		rows.sort(
			(a, b) =>
				a.e.timestamp - b.e.timestamp ||
				(unordered ? firstStep(a) - firstStep(b) : 0) ||
				(a.e.event_id < b.e.event_id ? -1 : a.e.event_id > b.e.event_id ? 1 : 0),
		);
		const events: UdfEvent[] = rows.map((r) => ({
			timestamp: r.e.timestamp / 1000,
			uuid: r.uuid,
			breakdown: valueOf(r.e),
			steps: r.steps,
		}));
		const attribution = query.breakdown?.attribution;
		let values: Array<string | null> = [null];
		let breakdownStep: number | null = null;
		const [alone] = cohorts;
		if (cohorts.length === 1 && alone?.members) {
			// One cohort: its people, and the rest apart, as PostHog's `should_add_not_in_cohort_group`.
			values = [alone.members.has(person) ? alone.key : NOT_IN_COHORT];
		} else if (cohorts.length) {
			values = cohorts
				.filter((cohort) => cohort.members === null || cohort.members.has(person))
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
		} else if (attribution?.type === "all_events") {
			values = [...new Set(events.map((e) => e.breakdown))];
		} else if (attribution?.type === "step") {
			breakdownStep = attribution.step - 1;
			// An unordered funnel's first step is any step.
			const at = rows
				.filter((r) => (unordered ? firstStep(r) > 0 : r.steps.includes(attribution.step)))
				.map((r) => valueOf(r.e));
			values = at.length ? [...new Set(at)] : [null];
		}
		const optional = new Set(query.steps.flatMap((step, i) => (step.optional ? [i + 1] : [])));
		for (const value of values) {
			const own = allEvents ? events.filter((e) => e.breakdown === value) : events;
			const { step, timings, path, at, start, final, uuids } = unordered
				? unorderedOf(runUnordered(n, query.conversion_window_s, breakdownStep, value, own), n)
				: orderedOf(
						run(n, query.conversion_window_s, breakdownStep, value, own, whole, strict, optional),
						n,
					);
			// A person with no step event at all is not in the funnel; nor is one
			// left out by an exclusion, or an unordered funnel's that counted none.
			if (step === 0 && rows.every((r) => firstStep(r) === 0)) continue;
			if (step < 0 || (unordered && step === 0)) continue;
			results.push({
				person,
				value,
				step,
				timings,
				path,
				at,
				start,
				final,
				...(uuids ? { uuids } : {}),
			});
		}
	}
	return results;
}

/** A function's seconds as epoch ms. */
const ms = (seconds: number) => Math.round(seconds * 1000);

/** `run`'s result, its counted attempt's step 1 and last step in epoch ms. */
function orderedOf(got: ReturnType<typeof run>, n: number) {
	const final = got.at[n];
	return { ...got, start: ms(got.start), final: final === undefined ? null : ms(final) };
}

/** `runUnordered`'s result, its counted steps' first and last in epoch ms. */
function unorderedOf(got: ReturnType<typeof runUnordered>, n: number) {
	const [first] = got.times;
	const last = got.times[n - 1];
	return {
		step: got.step,
		timings: got.timings,
		path: 0,
		at: {},
		start: first === undefined ? 0 : ms(first),
		final: got.step === n && last !== undefined ? ms(last) : null,
		uuids: undefined,
	};
}

// ---------------------------------------------------------------------------
// PostHog's correlation runner, ported (`R`): each actor's stretch from the
// function's counted attempt, what they did in it or have now, and its
// arithmetic, with this API's differences (API.md §5.33): every candidate
// ranked, ties by their fields' bytes, a named property's missing value null.

/** A JSON value's text, as the engines give it: null for missing or null. */
function textOf(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return JSON.stringify(value);
}

/** Text in the engines' order, by its UTF-8 bytes; nulls last. */
function byBytes(a: string | null, b: string | null): number {
	if (a === b) return 0;
	if (a === null) return 1;
	if (b === null) return -1;
	return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/** A candidate: its event, its property or type, its value or chain. */
type Candidate = [event: string | null, key: string | null, value: string | null];

/** `FunnelCorrelationQueryRunner.MIN_PERSON_COUNT`, `MIN_PERSON_PERCENTAGE` and `PRIOR_COUNT`. */
const MIN_PERSON_COUNT = 25;
const MIN_PERSON_PERCENTAGE = 0.02;
const PRIOR_COUNT = 1;

/** `are_results_insignificant`. */
function areResultsInsignificant(
	success: number,
	failure: number,
	successTotal: number,
	failureTotal: number,
	minCount = MIN_PERSON_COUNT,
	minPercentage = MIN_PERSON_PERCENTAGE,
): boolean {
	const totalCount = successTotal + failureTotal;
	return success + failure < Math.min(minCount, minPercentage * totalCount);
}

/** `get_entity_odds_ratio`. */
function getEntityOddsRatio(
	success: number,
	failure: number,
	successTotal: number,
	failureTotal: number,
): number {
	return (
		((success + PRIOR_COUNT) * (failureTotal - failure + PRIOR_COUNT)) /
		((successTotal - success + PRIOR_COUNT) * (failure + PRIOR_COUNT))
	);
}

/** What PostHog's runner answers over the fixture, for a question this API asks. */
export function referenceCorrelation(fixture: Fixture, query: CorrelationQuery): CorrelationAnswer {
	const { breakdown: _breakdown, view: _view, ...funnel } = query.funnel;
	const n = funnel.steps.length;
	const optional = new Set(funnel.steps.flatMap((step, i) => (step.optional ? [i + 1] : [])));
	const on = (r: Result, j: number) =>
		optional.size ? ((r.path ?? 0) >> (j - 1)) % 2 === 1 : r.step >= j;
	// Everyone who entered, once, at the attempt the function counts.
	const actors = referenceResults(fixture, funnel, true).filter((r) => on(r, 1));
	const won = new Set(actors.filter((r) => on(r, n)).map((r) => r.person));
	const S = won.size;
	const F = actors.length - S;
	// `first_timestamp < ts < coalesce(final_timestamp, first_timestamp + window)`.
	const window = Math.round(funnel.conversion_window_s) * 1000;
	const stretches = new Map(
		actors.map((r) => [
			r.person,
			{ since: r.start, until: on(r, n) ? (r.final as number) : r.start + window },
		]),
	);
	const counts = new Map<
		string,
		{ key: Candidate; converted: Set<string>; dropped: Set<string> }
	>();
	const add = (actor: string, key: Candidate) => {
		const id = JSON.stringify(key);
		const known = counts.get(id) ?? {
			key,
			converted: new Set<string>(),
			dropped: new Set<string>(),
		};
		counts.set(id, known);
		(won.has(actor) ? known.converted : known.dropped).add(actor);
	};
	const exclude = new Set(query.exclude ?? []);
	if (query.correlate === "properties") {
		const now = personsNow(fixture);
		const groups = funnel.aggregation ? groupsNow(fixture).get(funnel.aggregation) : undefined;
		for (const r of actors) {
			const profile = funnel.aggregation ? groups?.get(r.person)?.properties : now.get(r.person);
			if (query.properties === "all") {
				for (const [key, value] of Object.entries(profile ?? {})) {
					const text = textOf(value);
					if (text !== null && !exclude.has(key)) add(r.person, [null, key, text]);
				}
			} else {
				for (const key of new Set(query.properties ?? []))
					if (!exclude.has(key)) add(r.person, [null, key, textOf(profile?.[key])]);
			}
		}
	} else {
		const read: Reading = { fixture, current: false, now: personsNow(fixture) };
		const steps = new Set(stepNames(funnel));
		const listed = new Set(query.events ?? []);
		const from = funnel.window.from.getTime();
		const to = funnel.window.to.getTime();
		for (const e of fixture.events) {
			if (e.timestamp < from || e.timestamp >= to || steps.has(e.event)) continue;
			const actor = funnel.aggregation ? groupKeyOf(e, funnel.aggregation) : personOf(fixture, e);
			const stretch = actor === null ? undefined : stretches.get(actor);
			if (
				actor === null ||
				!stretch ||
				e.timestamp <= stretch.since ||
				e.timestamp >= stretch.until
			)
				continue;
			if (query.correlate === "events") {
				if (!exclude.has(e.event)) add(actor, [e.event, null, null]);
				continue;
			}
			if (!listed.has(e.event)) continue;
			if (e.event === AUTOCAPTURE) {
				add(actor, [e.event, textOf(e.properties.$event_type), e.elements_chain ?? null]);
				continue;
			}
			// The JSON's keys and the promoted columns', each value where it is read.
			for (const key of new Set([
				...Object.keys(e.properties),
				...Object.keys(PROMOTED_PROPERTIES),
			])) {
				if (Object.hasOwn(COLUMN_PROPERTIES, key) || exclude.has(key)) continue;
				const value = Object.hasOwn(PROMOTED_PROPERTIES, key)
					? propertyValue(read, { type: "event", key }, e)
					: textOf(e.properties[key]);
				if (value !== null) add(actor, [e.event, key, value]);
			}
		}
	}
	// `_calculate_internal`: no one on a side is nothing, and skewed.
	if (!S || !F) return { converted: S, dropped: F, skewed: true, correlations: [] };
	const skewedTotals = S / F > 10 || F / S > 10;
	const rated = [...counts.values()].flatMap(({ key, converted, dropped }) => {
		const s = converted.size;
		const f = dropped.size;
		if (areResultsInsignificant(s, f, S, F, query.significance?.count, query.significance?.share))
			return [];
		// PostHog's event properties keep only what more than two had (its SQL's `HAVING`).
		if (query.correlate === "event_properties" && s + f <= 2) return [];
		return [{ key, s, f, odds_ratio: getEntityOddsRatio(s, f, S, F) }];
	});
	const ties = (a: { key: Candidate }, b: { key: Candidate }) =>
		byBytes(a.key[0], b.key[0]) || byBytes(a.key[1], b.key[1]) || byBytes(a.key[2], b.key[2]);
	// The top ten positively correlated, and the top ten negatively.
	const successes = rated
		.filter((one) => one.odds_ratio > 1)
		.sort((a, b) => b.odds_ratio - a.odds_ratio || ties(a, b))
		.slice(0, 10);
	const failures = rated
		.filter((one) => !(one.odds_ratio > 1))
		.sort((a, b) => a.odds_ratio - b.odds_ratio || ties(a, b))
		.slice(0, 10);
	const correlations = [...successes, ...failures].map(({ key, s, f, odds_ratio }): Correlation => {
		const [event, k, v] = key;
		const type = odds_ratio > 1 ? "success" : "failure";
		const numbers = { converted: s, dropped: f, odds_ratio };
		if (query.correlate === "events") return { type, event: event as string, ...numbers };
		if (query.correlate === "properties")
			return { type, property: k as string, value: v, ...numbers };
		if (event === AUTOCAPTURE) return { type, event, event_type: k, elements_chain: v, ...numbers };
		return { type, event: event as string, property: k as string, value: v, ...numbers };
	});
	return { converted: S, dropped: F, skewed: skewedTotals, correlations };
}
