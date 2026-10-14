/**
 * A person's tallies of their own events, for behavioural cohorts in flags
 * (FLAGS.md §5): kept on their person object, counted live as events are
 * ingested, and seeded from the events table for what came before.
 * `@plovent/flags` says which tallies a project keeps and reads them;
 * this is the state, and how it folds, which the person object needs without
 * knowing any of that.
 *
 * - **An incarnation** (`since`) splits a tally's events exactly: those
 *   ingested before it are the seed's, read from the events table, and those
 *   from it on are counted live.
 * - **A tally is made again** every day, as a new incarnation seeded while
 *   the one before still answers (`@plovent/flags`' `store.ts`), so a
 *   person's object keeps the two newest (`TALLY_INCARNATIONS`), newest
 *   first. Counts for one older than both are stale, and change nothing.
 * - **A seed** is folded once for each person it was worked out for
 *   (`seeded`), so a retry adds nothing, and a merge keeps both halves of two
 *   people seeded apart.
 * - **Days** are civil days of the project's zone, as days since 1970-01-01,
 *   kept for `TALLY_HORIZON_DAYS`.
 * - **An event dated after it was counted** (ingest takes up to 23 hours
 *   ahead) waits `ahead` until its time comes: a question's window ends at
 *   now, so it does not count before then. Each write settles those whose
 *   time has come into the rest (`tidyTallies`); a reader settles the rest
 *   as it reads.
 */

/** How far back a tally's days go, and so the longest window a flag's cohort may ask about. */
export const TALLY_HORIZON_DAYS = 400;

/** How many incarnations of a tally a person's object keeps: the one answering, and its replacement. */
export const TALLY_INCARNATIONS = 2;

const DAY_MS = 86_400_000;

/** What a tally counts of one person's events. */
export interface TallyCounts {
	/** The earliest matching event, epoch ms. */
	first?: number;
	/** The latest. */
	last?: number;
	/** Matching events per civil day of the project's zone, by days since 1970-01-01. */
	days?: Record<string, number>;
	/** Matching events in the tally's span. */
	n?: number;
	/** Matching events dated after they were counted, each waiting for its time. */
	ahead?: AheadEvent[];
}

/** An event dated after it was counted: its time, and what it adds once that time comes. */
export interface AheadEvent {
	at: number;
	/** Its day, where the tally counts days. */
	day?: number;
	/** Set where the tally counts a span's events: it adds one to `n`. */
	n?: 1;
}

export interface TallyState extends TallyCounts {
	/** The incarnation: events ingested before this instant are the seed's, from it on the live count's. */
	since: number;
	/** The people whose seed rows are folded in: one, or more once people merge. */
	seeded?: string[];
}

/** Counts added: the earliest first, the latest last, days and spans summed. */
export function addCounts(a: TallyCounts, b: TallyCounts): TallyCounts {
	const out: TallyCounts = {};
	const first = pick(a.first, b.first, Math.min);
	const last = pick(a.last, b.last, Math.max);
	if (first !== undefined) out.first = first;
	if (last !== undefined) out.last = last;
	if (a.days || b.days) {
		const days: Record<string, number> = { ...a.days };
		for (const [day, n] of Object.entries(b.days ?? {})) days[day] = (days[day] ?? 0) + n;
		out.days = days;
	}
	if (a.n !== undefined || b.n !== undefined) out.n = (a.n ?? 0) + (b.n ?? 0);
	if (a.ahead || b.ahead) out.ahead = [...(a.ahead ?? []), ...(b.ahead ?? [])];
	return out;
}

/**
 * Counts with the events whose time has come by `now` settled into the
 * rest: latest, earliest, their day, or the span's count. Those still ahead
 * wait.
 */
export function settleCounts<T extends TallyCounts>(counts: T, now: number): T {
	if (!counts.ahead) return counts;
	const due = counts.ahead.filter((event) => event.at < now);
	if (due.length === 0) return counts;
	const out: T = { ...counts };
	const waiting = counts.ahead.filter((event) => event.at >= now);
	if (waiting.length > 0) out.ahead = waiting;
	else delete out.ahead;
	for (const event of due) {
		if (event.n) {
			out.n = (out.n ?? 0) + 1;
			continue;
		}
		out.last = out.last === undefined ? event.at : Math.max(out.last, event.at);
		out.first = out.first === undefined ? event.at : Math.min(out.first, event.at);
		if (event.day !== undefined) {
			const days = { ...out.days };
			days[event.day] = (days[event.day] ?? 0) + 1;
			out.days = days;
		}
	}
	return out;
}

function pick(
	a: number | undefined,
	b: number | undefined,
	choose: (x: number, y: number) => number,
): number | undefined {
	if (a === undefined) return b;
	if (b === undefined) return a;
	return choose(a, b);
}

/** A state's counts alone. */
function countsOf(state: TallyState): TallyCounts {
	const { since: _since, seeded: _seeded, ...counts } = state;
	return counts;
}

/**
 * One incarnation of a person's tally changed, or begun: kept only while it
 * is among the newest. Null when nothing changed: stale, or no change.
 */
function place(
	states: readonly TallyState[] | undefined,
	since: number,
	change: (state: TallyState) => TallyState | null,
): TallyState[] | null {
	const list = [...(states ?? [])];
	const at = list.findIndex((state) => state.since === since);
	if (at >= 0) {
		const changed = change(list[at] as TallyState);
		if (!changed) return null;
		list[at] = changed;
		return list;
	}
	const begun = change({ since });
	if (!begun) return null;
	const kept = newest([...list, begun]);
	return kept.includes(begun) ? kept : null;
}

/** The newest incarnations, newest first. */
function newest(states: TallyState[]): TallyState[] {
	return states.sort((a, b) => b.since - a.since).slice(0, TALLY_INCARNATIONS);
}

/** Live events' counts, folded into their incarnation. Null when stale. */
export function foldLive(
	states: readonly TallyState[] | undefined,
	since: number,
	counts: TallyCounts,
): TallyState[] | null {
	return place(states, since, (state) => ({
		...addCounts(countsOf(state), counts),
		since,
		...seededOf(state),
	}));
}

/**
 * A seed's counts for the events the events table put on `person`, folded
 * into their incarnation once. Null when nothing changed: stale, or folded
 * already.
 */
export function foldSeed(
	states: readonly TallyState[] | undefined,
	since: number,
	counts: TallyCounts,
	person: string,
): TallyState[] | null {
	return place(states, since, (state) =>
		state.seeded?.includes(person)
			? null
			: {
					...addCounts(countsOf(state), counts),
					since,
					seeded: [...(state.seeded ?? []), person],
				},
	);
}

/** Two people's incarnations of one tally, as a merge joins them: each summed, the newest kept. */
export function joinTallies(a: readonly TallyState[], b: readonly TallyState[]): TallyState[] {
	const bySince = new Map<number, TallyState>();
	for (const state of [...a, ...b]) {
		const known = bySince.get(state.since);
		bySince.set(state.since, known ? joinState(known, state) : state);
	}
	return newest([...bySince.values()]);
}

function joinState(a: TallyState, b: TallyState): TallyState {
	const seeded = [...new Set([...(a.seeded ?? []), ...(b.seeded ?? [])])];
	return {
		...addCounts(countsOf(a), countsOf(b)),
		since: a.since,
		...(seeded.length > 0 ? { seeded } : {}),
	};
}

/**
 * A person's incarnations of a tally as they are written: each event whose
 * time has come settled in, and days older than the horizon dropped,
 * counted back from `now`'s UTC day, with a day to spare for zones either
 * side of UTC.
 */
export function tidyTallies(states: readonly TallyState[], now: number): TallyState[] {
	return states.map((state) => pruneState(settleCounts(state, now), now));
}

function pruneState(state: TallyState, now: number): TallyState {
	if (!state.days) return state;
	const oldest = Math.floor(now / DAY_MS) - TALLY_HORIZON_DAYS - 2;
	const days: Record<string, number> = {};
	for (const [day, n] of Object.entries(state.days)) if (Number(day) >= oldest) days[day] = n;
	return { ...state, days };
}

function seededOf(state: { seeded?: string[] }): { seeded?: string[] } {
	return state.seeded ? { seeded: state.seeded } : {};
}
