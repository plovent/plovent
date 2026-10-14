/**
 * Behavioural cohorts in flags (FLAGS.md §5): what a person did, answered at
 * `/flags` from tallies of their events that their own object keeps, as a
 * question answers it from the events table.
 *
 * - **A tally** counts one event, narrowed by the condition's event filters:
 *   a *trail* keeps the latest such event, and where a condition needs them
 *   the earliest and the count on each day of the project's zone; a *span*
 *   counts them between two fixed instants. Conditions that ask the same
 *   thing share one.
 * - **Each is kept exactly once per event.** Its incarnation (`since`)
 *   splits the events: those ingested before it are counted from the events
 *   table once they have all landed there (`seed.ts`), and those from it on
 *   as they are ingested. Until its seed is done a tally is not ready, and a
 *   flag that needs it fails, as it would for a property it could not read.
 * - **Each is made again every day** (`store.ts`): a new incarnation, counted
 *   live beside the one answering while it is seeded, then answering in its
 *   place, with what the one before missed counted in.
 * - **A condition is answered as the question's SQL answers it**
 *   (`cohorts.ts` in `@plovent/query`), its windows resolved by the same
 *   code on the same clock (`behaviourOf`): performed, performed so many
 *   times, for the first time, stopped, restarted and regularly. A sequence
 *   needs every event's time, which no tally keeps, so a flag cannot name a
 *   cohort that asks one; nor one whose counts are by the hour, whose window
 *   reaches past `TALLY_HORIZON_DAYS`, or whose event filters compare dates.
 *   Questions can use all of those.
 */

import {
	type Behaviour,
	type Count,
	FilterProblem,
	type FilterNode,
	filterNames,
	INSTANT_FORMS,
	type InstantClock,
	instantAt,
	type PropertyFilterInput,
	readPropertyFilter,
	type TallySpec,
	UTC,
	Zone,
	type ZoneUnit,
} from "@plovent/query";
import {
	addCounts,
	type Event,
	settleCounts,
	TALLY_HORIZON_DAYS,
	TALLY_INCARNATIONS,
	type TallyCounts,
	type TallyState,
} from "@plovent/schema";
import { actionLeaf } from "./actions.ts";
import { cohortReferences } from "./cohorts.ts";
import { cohortsOf } from "./config.ts";
import { eventRow, type EventRow, matchEvent, runnable } from "./match.ts";
import type {
	BehaviouralCondition,
	CohortDefinition,
	CohortGroup,
	Config,
	Interval,
	NamedAction,
} from "./types.ts";

/** How long a change takes to reach every copy of the definitions ingest reads (`definitions.ts`), with room to spare. */
export const TALLY_PROPAGATION_MS = 60_000;

/** How long after an event is ingested the events table is known to hold it: the rollup's wait. */
export const TALLY_SETTLE_MS = 15 * 60_000;

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// Windows: what a behavioural condition asks, on a clock.

/** How a condition's parts are read, and named when one cannot be. */
export interface BehaviourReading {
	/** Where the condition was named, for a problem. */
	attr: string;
	/** The cohort it is in, for a problem. */
	id: number;
	/** An event filter, read as the asker reads one; `readPropertyFilter` by default. */
	filter?: (filter: Record<string, unknown>, attr: string) => FilterNode;
}

const UNIT: Record<Interval, string> = { hour: "h", day: "d", week: "w", month: "m", year: "y" };
const ZONE_UNIT: Record<Interval, ZoneUnit> = {
	hour: "hour",
	day: "day",
	week: "week",
	month: "month",
	year: "year",
};
/** PostHog's lengths, for a sequence's time between its events (`INTERVAL_TO_SECONDS`). */
const SECONDS: Record<Interval, number> = {
	hour: 3600,
	day: 86_400,
	week: 604_800,
	month: 2_592_000,
	year: 31_536_000,
};

/**
 * What a behavioural condition asks, its windows resolved as PostHog's
 * cohort query resolves them: `time_value` `time_interval`s back from now
 * as a relative date (`-30d`), or from `explicit_datetime`. A part that
 * cannot be read is a `FilterProblem`, at `reading.attr`.
 */
export function behaviourOf(
	condition: BehaviouralCondition,
	clock: InstantClock,
	reading: BehaviourReading,
): Behaviour {
	const { attr, id } = reading;
	const now = new Date(clock.now);
	const instant = (value: string, role: "from" | "to") => {
		const at = instantAt(value, role, clock);
		if (at === null) {
			throw new FilterProblem("invalid_value", `\`${attr}\` must be ${INSTANT_FORMS}`, attr);
		}
		return new Date(at);
	};
	const back = (count: number | null | undefined, interval: Interval | null | undefined) =>
		instant(`-${count ?? 0}${UNIT[interval ?? "day"]}`, "from");
	const window = () => {
		if (condition.explicit_datetime) {
			const from = instant(condition.explicit_datetime, "from");
			const to = condition.explicit_datetime_to
				? instant(condition.explicit_datetime_to, "to")
				: now;
			return { from, to };
		}
		return { from: back(condition.time_value, condition.time_interval), to: now };
	};
	const read =
		reading.filter ??
		((filter: Record<string, unknown>, at: string) =>
			readPropertyFilter(filter as unknown as PropertyFilterInput, at, clock));
	// An action's events are any that are the action: it is among the filters.
	const named = (action: NamedAction | undefined, key: unknown): FilterNode => {
		if (!action) {
			throw new FilterProblem(
				"invalid_value",
				`cohort ${id} names action ${String(key)}, which is not there`,
				attr,
			);
		}
		return actionLeaf(action, read, attr);
	};
	const actions = condition.event_type === "actions";
	const own = actions ? named(condition.action, condition.key) : undefined;
	const event = actions ? null : String(condition.key);
	const ownOnly = own ? { filters: own } : {};
	const filters = () => {
		const list = condition.event_filters ?? [];
		const nodes = [...(own ? [own] : []), ...list.map((filter) => read(filter, attr))];
		if (nodes.length === 0) return {};
		return { filters: nodes.length === 1 ? (nodes[0] as FilterNode) : { all: nodes } };
	};
	switch (condition.value) {
		case "performed_event":
			return { kind: "performed", event, window: window(), ...filters() };
		case "performed_event_multiple":
			return {
				kind: "performed",
				event,
				window: window(),
				count: countOf(condition, "exact"),
				...filters(),
			};
		case "performed_event_first_time":
			return { kind: "first_time", event, window: window(), ...filters() };
		case "performed_event_sequence": {
			// Without its own, the event after is the same one, or the same action.
			const again = condition.seq_event === undefined || condition.seq_event === null;
			const nextActions = condition.seq_event_type === "actions";
			const next = nextActions
				? named(condition.seq_action, condition.seq_event)
				: again
					? own
					: undefined;
			return {
				kind: "sequence",
				event,
				...ownOnly,
				next:
					nextActions || (again && actions) ? null : again ? event : String(condition.seq_event),
				...(next ? { next_filters: next } : {}),
				window: window(),
				within_seconds:
					(condition.seq_time_value ?? 1) * SECONDS[condition.seq_time_interval ?? "day"],
			};
		}
		case "stopped_performing_event":
			return {
				kind: "stopped",
				event,
				window: { from: back(condition.time_value, condition.time_interval), to: now },
				recent: { from: back(condition.seq_time_value, condition.seq_time_interval), to: now },
				...filters(),
			};
		case "restarted_performing_event": {
			const recent = back(condition.seq_time_value, condition.seq_time_interval);
			return {
				kind: "restarted",
				event,
				...ownOnly,
				before: { from: back(condition.time_value, condition.time_interval), to: recent },
				recent: { from: recent, to: now },
			};
		}
		case "performed_event_regularly": {
			// PostHog's stickiness: periods of `time_value` intervals, counted back from the
			// start of today, over `total_periods` of them; years as twelve months.
			let interval: Interval = condition.time_interval ?? "day";
			let span = condition.time_value ?? 1;
			if (interval === "year") {
				interval = "month";
				span *= 12;
			}
			const total = condition.total_periods ?? 1;
			const zone = clock.zone ?? UTC;
			const to = zone.startOf(clock.now, "day", clock.weekStart);
			const from = back(span * total, interval).getTime();
			const periods = Array.from({ length: total }, (_, k) => ({
				from: new Date(Math.max(from, zone.add(to, ZONE_UNIT[interval], -(k + 1) * span))),
				to: new Date(zone.add(to, ZONE_UNIT[interval], -k * span)),
			})).filter((period) => period.from < period.to);
			if (periods.length === 0) {
				throw new FilterProblem(
					"invalid_value",
					`cohort ${id}'s periods are all before its window`,
					attr,
				);
			}
			return {
				kind: "regularly",
				event,
				...ownOnly,
				periods,
				count: countOf(condition, "gte"),
				min_periods: condition.min_periods ?? 1,
			};
		}
	}
}

function countOf(condition: BehaviouralCondition, fallback: Count["operator"]): Count {
	return { operator: condition.operator ?? fallback, value: condition.operator_value ?? 1 };
}

// ---------------------------------------------------------------------------
// Tallies: what a person's object keeps, and which a condition reads.

/** A tally as the project keeps it: its incarnation, and whether its seed is done. */
export interface StoredTally {
	key: string;
	spec: TallySpec;
	/** Events ingested from here on are counted live; before, by the seed. */
	since: number;
	ready: boolean;
}

/** A spec's key: a hash of what it counts, the same wherever it is worked out. */
export function tallyKey(spec: TallySpec): string {
	return fnv64(JSON.stringify(canonical(spec)));
}

/** The spec with its fields in one order, whatever order they were written in. */
function canonical(spec: TallySpec): unknown {
	const base = { kind: spec.kind, event: spec.event, filters: sorted(spec.filters) };
	return spec.kind === "trail"
		? { ...base, first: spec.first, days: spec.days }
		: { ...base, from: spec.from, to: spec.to };
}

function sorted(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sorted);
	if (value === null || typeof value !== "object") return value;
	const record = value as Record<string, unknown>;
	return Object.fromEntries(
		Object.keys(record)
			.sort()
			.map((key) => [key, sorted(record[key])]),
	);
}

/** FNV-1a, 64 bits, as 16 hex characters. */
function fnv64(text: string): string {
	let hash = 0xcbf29ce484222325n;
	for (const byte of new TextEncoder().encode(text)) {
		hash ^= BigInt(byte);
		hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
	}
	return hash.toString(16).padStart(16, "0");
}

/** A day of `zone`, as days since 1970-01-01 on its calendar. */
export function dayOf(at: number, zone: Zone): number {
	const w = zone.wall(at);
	return Date.UTC(w.year, w.month - 1, w.day) / DAY_MS;
}

/** How a condition is answered from tallies: which it reads, and what it asks of them. */
export interface LeafPlan {
	tallies: TallySpec[];
	answer(behaviour: Behaviour, counts: readonly TallyCounts[], zone: Zone): boolean;
}

/** The relative-date units, by interval. */
const UNIT_OF: Record<Interval, RelativeUnit> = {
	hour: "h",
	day: "d",
	week: "w",
	month: "m",
	year: "y",
};

type RelativeUnit = "h" | "d" | "w" | "m" | "q" | "y";

/**
 * The most days `count` units back can span, whenever it is counted: a
 * month is at most 30.5 days over any run of them, give or take a day and a
 * half, and a year 366.
 */
function longest(count: number, unit: RelativeUnit): number {
	switch (unit) {
		case "h":
			return count / 24;
		case "d":
			return count;
		case "w":
			return 7 * count;
		case "m":
			return count * 30.5 + 2;
		case "q":
			return count * 3 * 30.5 + 2;
		case "y":
			return count * 366;
	}
}

/** How many days back a relative window can start, at most: its units, and the cut to a day's start. */
function reach(count: number | null | undefined, interval: Interval | null | undefined): number {
	return Math.ceil(longest(count ?? 0, UNIT_OF[interval ?? "day"])) + 1;
}

const RELATIVE_BACK = /^-(\d{1,5})([hdwmqy])$/;

/**
 * A condition's window, as a count's tallies can hold it: `time_value`
 * `time_interval`s back, `explicit_datetime` as the same (`-30d`), or two
 * fixed instants; or why none can.
 */
type WindowShape =
	| { kind: "relative"; reach: number; hourly: boolean }
	| { kind: "fixed"; from: number; to: number | null };

function windowShape(
	condition: BehaviouralCondition,
	clock: InstantClock,
): WindowShape | { problem: string } {
	if (!condition.explicit_datetime) {
		return {
			kind: "relative",
			reach: reach(condition.time_value, condition.time_interval),
			hourly: condition.time_interval === "hour",
		};
	}
	const back = RELATIVE_BACK.exec(condition.explicit_datetime);
	if (back) {
		if (condition.explicit_datetime_to) {
			return { problem: "a window between a relative date and another is not kept for flags" };
		}
		const unit = back[2] as RelativeUnit;
		return {
			kind: "relative",
			reach: Math.ceil(longest(Number(back[1]), unit)) + 1,
			hourly: unit === "h",
		};
	}
	const fixed = (value: string, role: "from" | "to") =>
		isFixed(value, clock) ? instantAt(value, role, clock) : null;
	const from = fixed(condition.explicit_datetime, "from");
	const to = condition.explicit_datetime_to ? fixed(condition.explicit_datetime_to, "to") : null;
	if (from === null || (condition.explicit_datetime_to && to === null)) {
		return {
			problem:
				"a window from `explicit_datetime` is kept for flags when it is a date, or a relative date such as `-30d` with no end",
		};
	}
	return { kind: "fixed", from, to };
}

/** Whether an instant means the same whenever it is read: not relative to now. */
function isFixed(value: string, clock: InstantClock): boolean {
	const a = instantAt(value, "from", clock);
	const b = instantAt(value, "from", { ...clock, now: clock.now + 400 * DAY_MS });
	return a !== null && a === b;
}

const COUNT_OPS: Record<Count["operator"], (n: number, v: number) => boolean> = {
	gt: (n, v) => n > v,
	gte: (n, v) => n >= v,
	lt: (n, v) => n < v,
	lte: (n, v) => n <= v,
	exact: (n, v) => n === v,
};

/** A count as the SQL keeps it: people with none are not grouped, so none never matches. */
function counted(n: number, count: Count): boolean {
	return n > 0 && COUNT_OPS[count.operator](n, Math.trunc(count.value));
}

/** The events counted on days from `from` up to, not including, `to`. */
function daysBetween(counts: TallyCounts, from: number, to: number): number {
	let n = 0;
	for (const [day, count] of Object.entries(counts.days ?? {})) {
		const d = Number(day);
		if (d >= from && d < to) n += count;
	}
	return n;
}

/**
 * How a behavioural condition is answered from tallies, the zone's days
 * where it counts by day, or why a flag cannot answer it.
 */
export function leafPlan(
	condition: BehaviouralCondition,
	zone: Zone,
	clock: InstantClock = { now: Date.now(), weekStart: "sunday", zone },
): LeafPlan | { problem: string } {
	const kind = condition.value;
	if (kind === "performed_event_sequence") {
		return {
			problem:
				"a sequence needs the time of every event, which is not kept for flags: questions can use it",
		};
	}
	let filters: FilterNode | null = null;
	const list = condition.event_filters ?? [];
	if (list.length > 0) {
		try {
			const nodes = list.map((filter) =>
				readPropertyFilter(filter as unknown as PropertyFilterInput, "", clock),
			);
			filters = nodes.length === 1 ? (nodes[0] as FilterNode) : { all: nodes };
		} catch {
			return { problem: "its event filters cannot be read" };
		}
		if (!runnable(filters)) {
			return {
				problem:
					"its event filters compare dates, or read a property kept in a column of its own, which is not done for flags: questions can use it",
			};
		}
	}
	// An action: any event that is it, matched as each event arrives.
	if (condition.event_type === "actions") {
		if (!condition.action)
			return { problem: `there is no action with the id ${String(condition.key)}` };
		let leaf: FilterNode;
		try {
			leaf = actionLeaf(
				condition.action,
				(filter, at) => readPropertyFilter(filter as unknown as PropertyFilterInput, at, clock),
				"",
			);
		} catch {
			return { problem: "its action's filters cannot be read" };
		}
		if (!runnable(leaf)) {
			return {
				problem:
					"its action reads what is not read for flags — a person's or a group's property, a cohort, a date, or a pattern RE2 cannot run: questions can use it",
			};
		}
		filters = filters ? { all: [leaf, filters] } : leaf;
	}
	const event = condition.event_type === "actions" ? null : String(condition.key);
	const trail = (first: boolean, days: boolean): TallySpec => ({
		kind: "trail",
		event,
		filters,
		first,
		days: days ? zone.name : null,
	});
	const tooFar = `its window reaches back more than the ${TALLY_HORIZON_DAYS} days kept for flags`;
	const hourly = "counts by the hour are not kept for flags: count by days, weeks, months or years";
	const shape = windowShape(condition, clock);
	// A first time is kept whatever the window; stopped, restarted and regularly read
	// only `time_*` and `seq_time_*`.
	if ("problem" in shape && (kind === "performed_event" || kind === "performed_event_multiple")) {
		return shape;
	}
	switch (kind) {
		case "performed_event": {
			const w = shape as WindowShape;
			if (w.kind === "fixed") {
				return {
					tallies: [{ kind: "span", event, filters, from: w.from, to: w.to }],
					answer: (_, [span]) => (span?.n ?? 0) > 0,
				};
			}
			if (w.reach > TALLY_HORIZON_DAYS) return { problem: tooFar };
			return {
				tallies: [trail(false, false)],
				answer: (b, [t]) =>
					b.kind === "performed" && t?.last !== undefined && t.last >= b.window.from.getTime(),
			};
		}
		case "performed_event_multiple": {
			const w = shape as WindowShape;
			if (w.kind === "fixed") {
				return {
					tallies: [{ kind: "span", event, filters, from: w.from, to: w.to }],
					answer: (b, [span]) =>
						b.kind === "performed" && b.count !== undefined && counted(span?.n ?? 0, b.count),
				};
			}
			if (w.hourly) return { problem: hourly };
			if (w.reach > TALLY_HORIZON_DAYS) return { problem: tooFar };
			return {
				tallies: [trail(false, true)],
				answer: (b, [t], z) => {
					if (b.kind !== "performed" || !b.count || !t) return false;
					const n = daysBetween(
						t,
						dayOf(b.window.from.getTime(), z),
						dayOf(b.window.to.getTime(), z) + 1,
					);
					return counted(n, b.count);
				},
			};
		}
		case "performed_event_first_time":
			// The first such event ever: kept whatever the window.
			return {
				tallies: [trail(true, false)],
				answer: (b, [t]) =>
					b.kind === "first_time" &&
					t?.first !== undefined &&
					t.first >= b.window.from.getTime() &&
					t.first < b.window.to.getTime(),
			};
		case "stopped_performing_event": {
			if (
				Math.max(
					reach(condition.time_value, condition.time_interval),
					reach(condition.seq_time_value, condition.seq_time_interval),
				) > TALLY_HORIZON_DAYS
			) {
				return { problem: tooFar };
			}
			// In the window and not in its recent end: the latest is before the recent end starts.
			return {
				tallies: [trail(false, false)],
				answer: (b, [t]) =>
					b.kind === "stopped" &&
					t?.last !== undefined &&
					t.last >= b.window.from.getTime() &&
					t.last < b.recent.from.getTime(),
			};
		}
		case "restarted_performing_event": {
			if (condition.time_interval === "hour" || condition.seq_time_interval === "hour") {
				return { problem: hourly };
			}
			if (
				Math.max(
					reach(condition.time_value, condition.time_interval),
					reach(condition.seq_time_value, condition.seq_time_interval),
				) > TALLY_HORIZON_DAYS
			) {
				return { problem: tooFar };
			}
			// Lately, not for the first time, and not in the days before.
			return {
				tallies: [trail(true, true)],
				answer: (b, [t], z) => {
					if (b.kind !== "restarted" || !t || t.last === undefined || t.first === undefined) {
						return false;
					}
					const recent = b.recent.from.getTime();
					const before = daysBetween(
						t,
						dayOf(b.before.from.getTime(), z),
						dayOf(b.before.to.getTime(), z),
					);
					return t.last >= recent && t.first < recent && before === 0;
				},
			};
		}
		case "performed_event_regularly": {
			if (condition.time_interval === "hour") return { problem: hourly };
			const periods = (condition.time_value ?? 1) * (condition.total_periods ?? 1);
			if (reach(periods, condition.time_interval) > TALLY_HORIZON_DAYS) {
				return { problem: tooFar };
			}
			return {
				tallies: [trail(false, true)],
				answer: (b, [t], z) => {
					if (b.kind !== "regularly" || !t) return false;
					const regular = b.periods.filter((p) =>
						counted(daysBetween(t, dayOf(p.from.getTime(), z), dayOf(p.to.getTime(), z)), b.count),
					);
					return regular.length >= Math.trunc(b.min_periods);
				},
			};
		}
	}
}

/** Why a flag cannot name a cohort, for each behavioural condition it reaches that tallies cannot answer. */
export function tallyProblems(
	id: number,
	cohorts: ReadonlyMap<number, Pick<CohortDefinition, "filters">>,
): string[] {
	const problems: string[] = [];
	for (const { cohort, condition } of behaviouralConditions([id], cohorts)) {
		const plan = leafPlan(condition, UTC);
		if ("problem" in plan) {
			problems.push(
				`cohort ${cohort}'s ${condition.value} condition on ${condition.key}: ${plan.problem}`,
			);
		}
	}
	return problems;
}

/** Each behavioural condition in the cohorts named and every cohort they name, with its cohort. */
function behaviouralConditions(
	ids: readonly number[],
	cohorts: ReadonlyMap<number, Pick<CohortDefinition, "filters">>,
): { cohort: number; condition: BehaviouralCondition }[] {
	const found: { cohort: number; condition: BehaviouralCondition }[] = [];
	const seen = new Set<number>();
	const pending = [...ids];
	for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
		if (seen.has(id)) continue;
		seen.add(id);
		const cohort = cohorts.get(id);
		if (!cohort?.filters) continue;
		const walk = (group: CohortGroup) => {
			for (const item of group.values) {
				if (item.type === "AND" || item.type === "OR") walk(item);
				else if (item.type === "behavioral") found.push({ cohort: id, condition: item });
			}
		};
		walk(cohort.filters.properties);
		pending.push(...cohortReferences(cohort));
	}
	return found;
}

/**
 * The keys of the tallies a cohort's behavioural conditions read, and those
 * of every cohort it names, for the ones tallies can answer.
 */
export function cohortTallyKeys(
	id: number,
	cohorts: ReadonlyMap<number, Pick<CohortDefinition, "filters">>,
	zone: Zone,
	clock?: InstantClock,
): string[] {
	const keys = new Set<string>();
	for (const { condition } of behaviouralConditions([id], cohorts)) {
		const plan = leafPlan(condition, zone, clock);
		if ("problem" in plan) continue;
		for (const spec of plan.tallies) keys.add(tallyKey(spec));
	}
	return [...keys];
}

/**
 * Every tally the project's flags need, by key: those of each behavioural
 * condition in a cohort a flag names, directly or through other cohorts,
 * that tallies can answer. Inactive flags keep theirs, so turning one back
 * on finds them ready.
 */
export function neededTallies(
	flags: readonly { filters: Config }[],
	cohorts: readonly CohortDefinition[],
	zone: Zone,
	clock?: InstantClock,
): Map<string, TallySpec> {
	const byId = new Map(cohorts.map((cohort) => [cohort.id, cohort]));
	const named = [...new Set(flags.flatMap((flag) => cohortsOf(flag.filters)))];
	const specs = new Map<string, TallySpec>();
	for (const { condition } of behaviouralConditions(named, byId)) {
		const plan = leafPlan(condition, zone, clock);
		if ("problem" in plan) continue;
		for (const spec of plan.tallies) specs.set(tallyKey(spec), spec);
	}
	return specs;
}

/** What the project's tallies should be, and the zone flags answer them in. */
export interface TallyPlan {
	/** The tallies to keep, by key: made where missing, and every other one dropped. */
	keep: Map<string, TallySpec>;
	/** The zone behavioural conditions are answered in: the one their tallies count days in. */
	answering: string;
}

/**
 * The tallies a project's flags need, in the zone they answer in; and, once
 * the project's zone is another, those they need in it, seeded beside them.
 * Flags answer in the old zone until every tally the new one needs is
 * ready, then in the new, and the old zone's go: a zone change costs no
 * flag an answer, where making them all again at once would fail each for
 * the quarter of an hour a seed takes.
 */
export function planTallies(input: {
	flags: readonly { filters: Config }[];
	cohorts: readonly CohortDefinition[];
	/** The project's zone now. */
	zone: Zone;
	/** The zone flags answer in, as last kept; none before any was. */
	answering: Zone | null;
	/** The project's tallies as kept: which are ready. */
	tallies: readonly StoredTally[];
	now: number;
}): TallyPlan {
	const clock = (zone: Zone): InstantClock => ({ now: input.now, weekStart: "sunday", zone });
	const wanted = neededTallies(input.flags, input.cohorts, input.zone, clock(input.zone));
	const answering = input.answering ?? input.zone;
	if (answering.name === input.zone.name) return { keep: wanted, answering: input.zone.name };
	const ready = new Set(input.tallies.filter((tally) => tally.ready).map((tally) => tally.key));
	if ([...wanted.keys()].every((key) => ready.has(key))) {
		return { keep: wanted, answering: input.zone.name };
	}
	const keep = neededTallies(input.flags, input.cohorts, answering, clock(answering));
	for (const [key, spec] of wanted) keep.set(key, spec);
	return { keep, answering: answering.name };
}

// ---------------------------------------------------------------------------
// Answering, at `/flags`.

/** What answering a behavioural condition reads: the project's tallies, and the person's. */
export interface TallyReading {
	/** The project's tallies, by key: the incarnation each answers from (`currentTallies`). */
	tallies: ReadonlyMap<string, Pick<StoredTally, "since" | "ready">>;
	/**
	 * The person's, by key, each its incarnations newest first; empty for a
	 * person with none, or nobody stored.
	 */
	states: Readonly<Record<string, readonly TallyState[]>>;
	clock: InstantClock;
}

/**
 * The incarnation each tally answers from: its newest ready one, while a
 * newer is being seeded to replace it; before any is ready, its newest.
 */
export function currentTallies(
	tallies: readonly StoredTally[],
): Map<string, Pick<StoredTally, "since" | "ready">> {
	const current = new Map<string, StoredTally>();
	for (const tally of tallies) {
		const known = current.get(tally.key);
		const better =
			!known ||
			(tally.ready && !known.ready) ||
			(tally.ready === known.ready && tally.since > known.since);
		if (better) current.set(tally.key, tally);
	}
	return current;
}

const plans = new WeakMap<BehaviouralCondition, Map<string, LeafPlan | { problem: string }>>();

/**
 * Whether the person did what a condition asks, before its `negation`; or
 * why that cannot be said: a tally is not ready, or tallies cannot answer
 * it at all.
 */
export function answerBehaviour(
	condition: BehaviouralCondition,
	reading: TallyReading,
): boolean | "unready" | "behavioural" {
	const zone = reading.clock.zone ?? UTC;
	let byZone = plans.get(condition);
	if (!byZone) {
		byZone = new Map();
		plans.set(condition, byZone);
	}
	let plan = byZone.get(zone.name);
	if (!plan) {
		plan = leafPlan(condition, zone, reading.clock);
		byZone.set(zone.name, plan);
	}
	if ("problem" in plan) return "behavioural";
	const counts: TallyCounts[] = [];
	for (const spec of plan.tallies) {
		const key = tallyKey(spec);
		const tally = reading.tallies.get(key);
		if (!tally?.ready) return "unready";
		const states = reading.states[key] ?? [];
		const state = states.find((s) => s.since === tally.since);
		// None for it, beside as many newer as are kept: it was dropped for them, and this
		// copy of the definitions is older than any should be.
		if (
			!state &&
			states.length >= TALLY_INCARNATIONS &&
			states.every((s) => s.since > tally.since)
		) {
			return "unready";
		}
		counts.push(countsAt(state ?? {}, spec, reading.clock.now));
	}
	let behaviour: Behaviour;
	try {
		behaviour = behaviourOf(condition, reading.clock, { attr: "", id: 0 });
	} catch {
		return "behavioural";
	}
	return plan.answer(behaviour, counts, zone);
}

/**
 * A person's counts as a question would count them now: each event dated
 * ahead once its time has come, as a window ends at now. But in a span with
 * an end, whose window runs to that end, every one; and in the earliest,
 * which a question takes over every event there is, every one.
 */
function countsAt(counts: TallyCounts, spec: TallySpec, now: number): TallyCounts {
	const ahead = counts.ahead ?? [];
	if (ahead.length === 0) return counts;
	if (spec.kind === "span" && spec.to !== null) {
		const { ahead: _ahead, ...rest } = counts;
		return { ...rest, n: (counts.n ?? 0) + ahead.length };
	}
	const settled = settleCounts(counts, now);
	if (spec.kind === "trail" && spec.first) {
		const earliest = Math.min(...ahead.map((event) => event.at));
		return {
			...settled,
			first: settled.first === undefined ? earliest : Math.min(settled.first, earliest),
		};
	}
	return settled;
}

// ---------------------------------------------------------------------------
// Counting live, at ingest.

/** One person's live counts for one tally, from a batch of events. */
export interface TallyDelta {
	key: string;
	since: number;
	counts: TallyCounts;
}

/**
 * What a batch of stored events adds to its people's tallies, by person id:
 * each event with a person, ingested from its tally's incarnation on, that
 * its tally counts. An event whose visitor has no person is left out, as no
 * cohort holds them.
 */
export function tallyDeltas(
	events: readonly Event[],
	tallies: readonly StoredTally[],
): Map<string, TallyDelta[]> {
	// By the event names each counts: an action's, its steps'; one that can be any event, apart.
	const byEvent = new Map<string, StoredTally[]>();
	const anyEvent: StoredTally[] = [];
	for (const tally of tallies) {
		const { spec } = tally;
		const names = spec.event === null ? filterNames(spec.filters ?? undefined) : [spec.event];
		if (names === null) anyEvent.push(tally);
		for (const name of names ?? []) {
			const list = byEvent.get(name) ?? [];
			list.push(tally);
			byEvent.set(name, list);
		}
	}
	// Keyed by tally and incarnation: one being made again counts in both.
	const out = new Map<string, Map<string, TallyDelta>>();
	for (const event of events) {
		const named = byEvent.get(event.event);
		const candidates = named ? [...named, ...anyEvent] : anyEvent;
		if (candidates.length === 0 || event.person_created_at === null) continue;
		let row: EventRow | null = null;
		for (const tally of candidates) {
			if (event.ingested_at < tally.since) continue;
			const { spec } = tally;
			if (spec.filters) {
				row ??= eventRow(event);
				if (!matchEvent(spec.filters, row)) continue;
			}
			let counts: TallyCounts;
			const day =
				spec.kind === "trail" && spec.days ? dayOf(event.timestamp, Zone.of(spec.days)) : null;
			if (
				spec.kind === "span" &&
				(event.timestamp < spec.from || (spec.to !== null && event.timestamp >= spec.to))
			) {
				continue;
			}
			if (event.timestamp > event.ingested_at) {
				// Dated after it arrived: it waits for its time, as a question's window ends at now.
				counts = {
					ahead: [
						spec.kind === "span"
							? { at: event.timestamp, n: 1 }
							: { at: event.timestamp, ...(day === null ? {} : { day }) },
					],
				};
			} else if (spec.kind === "span") {
				counts = { n: 1 };
			} else {
				counts = { last: event.timestamp };
				if (spec.first) counts.first = event.timestamp;
				if (day !== null) counts.days = { [day]: 1 };
			}
			const person = out.get(event.person_id) ?? new Map<string, TallyDelta>();
			out.set(event.person_id, person);
			const which = `${tally.key}@${tally.since}`;
			const known = person.get(which);
			if (known) known.counts = addCounts(known.counts, counts);
			else person.set(which, { key: tally.key, since: tally.since, counts });
		}
	}
	return new Map([...out].map(([person, deltas]) => [person, [...deltas.values()]]));
}
