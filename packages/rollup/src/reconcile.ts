/**
 * Checking the rollup against the events it was built from.
 *
 * A rollup that is missing events answers wrong, quickly, and gets cached.
 * Measured on a real deployment: trusted over a day it did not hold, it gave a
 * funnel ten times too small. Nothing in the table itself says it is
 * incomplete, so the only way to know is to compare it with the events table,
 * and this does, continuously. The query route then lets the rollup answer
 * only what this has checked and found to agree.
 *
 * ## By arrival, not by day
 *
 * The obvious comparison — each day's count in both tables — is not enough.
 * Both are partitioned by when events *arrived*, so which events a query
 * counts for a day depends on how late it lets them arrive, and a day checked
 * once can still gain late rows on one side. What is fixed is arrival: every
 * event arrives in exactly one request, and the rollup rows built from that
 * request carry its arrival as their `slice`. So the unit here is a **cell**:
 * the hour events arrived in, the day they happened. If every cell a window's
 * arrivals touch agrees, the rollup's answer for that window is the events
 * table's, whatever the window.
 *
 * Both sides are cut on one clock — `ingested_at` for events, `slice` for rows,
 * the same instant for a request — so an hour boundary cannot put an event on
 * one side of it and its row on the other. Within a cell, each event name's
 * count and its number of distinct people must agree; people, because counts
 * alone would pass a rollup that credits the right number of events to the
 * wrong person — which is what a rollup still holding an erased person is.
 *
 * ## What it costs
 *
 * One query of each table per range of arrivals, a day of them at a time
 * where the answer fits in one (`MAX_LIMIT`): at 100M events a month, about
 * 2 GB of events read a month, a cent. An hour is checked once both tables have
 * landed it (`settle_ms`), so the rollup can answer for arrivals up to about an
 * hour and a quarter ago — a window ending later reads raw events.
 *
 * ## Mending
 *
 * Given the rollup's stream, an hour found to disagree is mended: both tables
 * are read for it again, a row per project, day, person and event, and each
 * difference is sent as a row of its own — the events missing, or negative
 * for a send that landed twice — with the events table's first and last
 * times, which readers' `min` and `max` take whether or not the rows missing
 * held them. Once those rows have landed the hour is checked again, and
 * answers questions if it agrees.
 *
 * Two things cannot be mended so. A person the rollup holds and the events
 * table does not: a row of negative events leaves them counted among the
 * people. And an hour older than `ROLLUP_LAG_MS`, whose rows no reader looks
 * for once written that late. Both are left disagreeing, and declined, for
 * `scripts/rebuild_rollup.py` to rewrite.
 */

import type { CountsStore } from "./counts.ts";
import type { FirstsStore } from "./firsts.ts";
import type { RevenueStore } from "./revenue.ts";
import { type RollupRecord, type RollupStream, weightOf } from "./job.ts";
import {
	arrivalsOf,
	type TableOptions,
	type DerivedTable,
	eventCells,
	eventsStart,
	type KeyShard,
	MAX_LIMIT,
	type QueryEngine,
	RAW_LAG_MS,
	reconcileEvents,
	reconcileRollup,
	rollupCells,
	rollupStart,
	type TimeWindow,
} from "@plovent/query";

const HOUR_MS = 3_600_000;

/** A cell that did not agree, and what each side said. */
export interface Mismatch {
	/** Start of the hour its events arrived in, epoch milliseconds. */
	arrived: number;
	/** Midnight UTC of the day they happened. */
	day: number;
	raw_events: number;
	rollup_events: number;
	/** The event names that disagree, a few at most, for an operator to read. */
	names: Array<{
		event: string;
		raw_events: number;
		rollup_events: number;
		raw_persons: number;
		rollup_persons: number;
	}>;
}

export interface ReconcileState {
	/**
	 * The first arrival hour checked: the hour the first event or rollup row
	 * arrived in. Nothing arrived before it.
	 */
	since: number;
	/** Every arrival hour before this has been checked. */
	horizon: number;
	checked_at: number;
}

/** Whether the rollup may answer a question, and if not, why not. */
export interface Coverage {
	/** Every arrival the question reads was checked and agreed. */
	covered: boolean;
	/**
	 * Checked and agreeing only up to here: the rollup may answer arrivals
	 * before it, and raw events those since — `BuildOptions.rollup_until`.
	 * How a window running to the present is answered from the rollup.
	 */
	up_to?: number;
	reason?: string;
	/** The revenue table's: the revenue events it holds, by name. */
	names?: string[];
}

/**
 * Where reconciliation keeps what it found. `RollupDO` in a deployment; a
 * `MemoryReconcileStore` in the tests.
 */
export interface ReconcileStore {
	reconciliation(): Promise<ReconcileState | null>;
	/**
	 * One checked range of arrivals: its mismatches replace any recorded for it
	 * before, and the horizon moves to its end.
	 */
	recordReconciliation(
		range: { from: number; to: number },
		mismatches: Mismatch[],
		now: number,
	): Promise<ReconcileState>;
	/** Whether every cell for these arrivals and days was checked and agreed. */
	covers(
		arrived: { from: number; to: number },
		days: { from: number; to: number },
	): Promise<Coverage>;
	/** Forgets what was found from this arrival hour on, so it is checked again. */
	rewindReconciliation(from: number): Promise<void>;
	/** Hours of arrivals found to disagree, but readable: what mending looks at. */
	mismatchedHours(): Promise<number[]>;
	/** Each hour mended and not yet found to agree: when last, and how often. */
	mends(): Promise<Mend[]>;
	/** A mend sent for an hour. */
	recordMend(hour: number, now: number): Promise<void>;
	/** An hour found to agree once mended. */
	forgetMend(hour: number): Promise<void>;
}

/** An hour mended, until it is found to agree. */
export interface Mend {
	hour: number;
	mended_at: number;
	attempts: number;
}

export interface ReconcileOptions {
	/**
	 * How long after an hour ends before it is checked. Both tables land on a
	 * five-minute roll, and a batch arrives at Pipelines within seconds of the
	 * Worker receiving it; fifteen minutes is three rolls.
	 */
	settle_ms?: number;
	/** The widest range one query covers. Narrowed when the answer is full. */
	hours_per_query?: number;
	/**
	 * The most hours one run checks. A first run over a long history is spread
	 * across ticks rather than attempted in one.
	 */
	max_hours?: number;
	now?: () => number;
	build?: TableOptions;
	/** The rollup's stream: given, hours found to disagree are mended through it. */
	stream?: RollupStream;
	/** How long after a mend is sent before its hour is checked again: Pipelines' roll, and some. */
	landed_ms?: number;
	/**
	 * How old an hour may be and still be mended by sending rows. Readers take
	 * rows written within `ROLLUP_LAG_MS` of their hour, and no later.
	 */
	mend_within_ms?: number;
	/** How many times an hour is mended before it is left to a rebuild. */
	max_mends?: number;
}

export interface ReconcileReport {
	since: number | null;
	horizon: number | null;
	hours_checked: number;
	mismatched: number;
	queries: number;
	stopped: "caught_up" | "max_hours" | "empty";
	/** Hours a mend was sent for, and the rows it sent. */
	hours_mended: number;
	rows_mended: number;
	/** Mended hours checked again, and how many of them now agree. */
	hours_rechecked: number;
	hours_repaired: number;
	/** Cells no appended row can mend: people the events table does not have. */
	unmendable: number;
}

const DEFAULTS = {
	settle_ms: 15 * 60_000,
	hours_per_query: 24,
	max_hours: 7 * 24,
	landed_ms: 15 * 60_000,
	mend_within_ms: 36 * HOUR_MS,
	max_mends: 3,
};

/**
 * Checks every settled hour of arrivals past the horizon, up to `max_hours` of
 * them. Safe to run more often than there is work for, and to run twice over
 * the same range: a range's findings replace, rather than add to, its last.
 */
export async function reconcile(
	engine: QueryEngine,
	store: ReconcileStore,
	options: ReconcileOptions = {},
): Promise<ReconcileReport> {
	const now = options.now?.() ?? Date.now();
	const settle = options.settle_ms ?? DEFAULTS.settle_ms;
	const perQuery = (options.hours_per_query ?? DEFAULTS.hours_per_query) * HOUR_MS;
	const maxHours = options.max_hours ?? DEFAULTS.max_hours;

	let state = await store.reconciliation();
	let queries = 0;
	let from: number;
	if (state) {
		from = state.horizon;
	} else {
		// Where the first thing arrived in either table: before it both are
		// empty, and agree. From the events table's start, so a rollup switched
		// on after events were already flowing is found short for those hours,
		// as it is, until someone rebuilds them.
		queries += 2;
		const first = await firstArrival(engine, options.build);
		if (first === null) {
			return {
				since: null,
				horizon: null,
				hours_checked: 0,
				mismatched: 0,
				queries,
				stopped: "empty",
				hours_mended: 0,
				rows_mended: 0,
				hours_rechecked: 0,
				hours_repaired: 0,
				unmendable: 0,
			};
		}
		from = floorHour(first);
	}

	const settled = floorHour(now - settle);
	const limit = Math.min(settled, from + maxHours * HOUR_MS);
	let checked = 0;
	let mismatched = 0;

	while (from < limit) {
		let span = Math.min(perQuery, limit - from);
		for (;;) {
			const range = { from, to: from + span };
			const window: TimeWindow = { from: new Date(range.from), to: new Date(range.to) };
			queries += 2;
			const [events, rollup] = await Promise.all([
				engine.run(reconcileEvents(window, options.build)),
				engine.run(reconcileRollup(window, options.build)),
			]);
			const full = events.rows.length >= MAX_LIMIT || rollup.rows.length >= MAX_LIMIT;
			if (full && span > HOUR_MS) {
				// More cells than one answer holds. Ask for less, never compare a
				// truncated answer: missing rows would read as missing events.
				span = Math.max(HOUR_MS, floorHour(span / 2));
				continue;
			}
			const found = full ? unreadable(range) : compare(events.rows, rollup.rows);
			state = await store.recordReconciliation(range, found, now);
			checked += span / HOUR_MS;
			mismatched += found.length;
			from = range.to;
			break;
		}
	}

	const report: ReconcileReport = {
		since: state?.since ?? null,
		horizon: state?.horizon ?? null,
		hours_checked: checked,
		mismatched,
		queries,
		stopped: from >= settled ? "caught_up" : "max_hours",
		hours_mended: 0,
		rows_mended: 0,
		hours_rechecked: 0,
		hours_repaired: 0,
		unmendable: 0,
	};
	if (options.stream) await mend(engine, store, options.stream, options, now, report);
	return report;
}

/**
 * Mends each hour found to disagree that is young enough, checking an hour
 * already mended again first, once its rows have landed: it agrees, or it is
 * mended again, up to `max_mends` times.
 */
async function mend(
	engine: QueryEngine,
	store: ReconcileStore,
	stream: RollupStream,
	options: ReconcileOptions,
	now: number,
	report: ReconcileReport,
): Promise<void> {
	const landed = options.landed_ms ?? DEFAULTS.landed_ms;
	const within = options.mend_within_ms ?? DEFAULTS.mend_within_ms;
	const most = options.max_mends ?? DEFAULTS.max_mends;
	const mends = new Map((await store.mends()).map((m) => [m.hour, m]));
	for (const hour of await store.mismatchedHours()) {
		const before = mends.get(hour);
		// Still landing, or too old for any reader to see a row sent now.
		if (before && before.mended_at > now - landed) continue;
		if (hour < now - within) continue;
		const window: TimeWindow = { from: new Date(hour), to: new Date(hour + HOUR_MS) };
		if (before) {
			report.queries += 2;
			const [events, rollup] = await Promise.all([
				engine.run(reconcileEvents(window, options.build)),
				engine.run(reconcileRollup(window, options.build)),
			]);
			if (events.rows.length >= MAX_LIMIT || rollup.rows.length >= MAX_LIMIT) continue;
			const found = compare(events.rows, rollup.rows);
			await store.recordReconciliation({ from: hour, to: hour + HOUR_MS }, found, now);
			report.hours_rechecked++;
			if (found.length === 0) {
				await store.forgetMend(hour);
				report.hours_repaired++;
				continue;
			}
			if (before.attempts >= most) continue;
		}
		const sent = await mendHour(engine, stream, window, options.build, report);
		if (sent === null) continue;
		await store.recordMend(hour, now);
		report.hours_mended++;
		report.rows_mended += sent;
	}
}

/** The sixteen ranges of `person_key` by its first hex digit. */
const SHARDS: KeyShard[] = [..."0123456789abcdef"].map((digit) => ({
	from: digit,
	to: String.fromCharCode(digit.charCodeAt(0) + 1),
}));

/**
 * One hour's differences, cell by cell, sent as rows: a sixteenth of its
 * people at a time where the hour is more than one answer holds. How many
 * rows were sent, or null where even a sixteenth is.
 */
async function mendHour(
	engine: QueryEngine,
	stream: RollupStream,
	hour: TimeWindow,
	build: TableOptions | undefined,
	report: ReconcileReport,
): Promise<number | null> {
	for (const shards of [[undefined], SHARDS] as Array<Array<KeyShard | undefined>>) {
		const answers = [];
		let full = false;
		for (const shard of shards) {
			report.queries += 2;
			const [events, rollup] = await Promise.all([
				engine.run(eventCells(hour, build, shard)),
				engine.run(rollupCells(hour, build, shard)),
			]);
			if (events.rows.length >= MAX_LIMIT || rollup.rows.length >= MAX_LIMIT) {
				full = true;
				break;
			}
			answers.push(differences(events.rows, rollup.rows, hour.from.getTime()));
		}
		if (full) continue;
		let sent = 0;
		for (const answer of answers) {
			report.unmendable += answer.unmendable;
			for (let i = 0; i < answer.records.length; i += 5_000) {
				await stream.send(answer.records.slice(i, i + 5_000));
			}
			sent += answer.records.length;
		}
		return sent;
	}
	return null;
}

/**
 * The rows that make the rollup's cells the events table's: each cell's
 * difference in events, with the events table's first and last times.
 */
export function differences(
	events: ReadonlyArray<Record<string, unknown>>,
	rollup: ReadonlyArray<Record<string, unknown>>,
	hour: number,
): { records: RollupRecord[]; unmendable: number } {
	// An event dated past the hour it arrived in is a cell of its own, and
	// mended as one, so no row holds events either side of it.
	const key = (row: Record<string, unknown>) =>
		JSON.stringify([
			String(row.project_id),
			epoch(row.day),
			String(row.person_key),
			String(row.event),
			row.ahead === null || row.ahead === undefined ? null : epoch(row.ahead),
		]);
	const rolled = new Map(rollup.map((row) => [key(row), Number(row.events ?? 0)]));
	const records: RollupRecord[] = [];
	for (const row of events) {
		const k = key(row);
		const difference = Number(row.events ?? 0) - (rolled.get(k) ?? 0);
		rolled.delete(k);
		if (difference === 0) continue;
		records.push({
			project_id: String(row.project_id),
			day: new Date(epoch(row.day)).toISOString(),
			person_key: String(row.person_key),
			event: String(row.event),
			events: difference,
			first_ts: new Date(epoch(row.first_ts)).toISOString(),
			last_ts: new Date(epoch(row.last_ts)).toISOString(),
			slice: new Date(hour).toISOString(),
			// Its person's least weight, as the events table holds it: the difference is weighted too.
			sample_interval: weightOf(row.sample_interval),
		});
	}
	// What is left the events table does not have at all.
	let unmendable = 0;
	for (const events of rolled.values()) if (events !== 0) unmendable++;
	return { records, unmendable };
}

/**
 * The question the query route asks before letting the rollup answer: did
 * every cell the window's arrivals touch agree?
 *
 * A raw query reads the events that arrived within its lag of the window, and
 * the rollup's readers ask for the same arrivals, so those are the cells.
 */
export function rollupCoverage(
	store: Pick<ReconcileStore, "covers"> &
		Partial<
			Pick<CountsStore, "countsCover"> &
				Pick<FirstsStore, "firstsCover"> &
				Pick<RevenueStore, "revenueCover">
		>,
	lag_ms: number = RAW_LAG_MS,
): (window: TimeWindow, table?: DerivedTable) => Promise<Coverage> {
	// A mismatch is recorded against the UTC day its events happened on, and a
	// window that starts or ends inside a day reads that day's rows: so every
	// day it touches, whole. Unrounded, a window from New York's midnight —
	// 04:00 UTC — passed over a short hour on its own first day, measured
	// 2026-09-25, when the rollup answered it two people short.
	return async (window, table = "rollup") => {
		const arrivals = arrivalsOf(window, lag_ms);
		const arrived = { from: arrivals.from.getTime(), to: arrivals.to.getTime() };
		if (table === "counts") {
			return store.countsCover
				? store.countsCover(arrived)
				: { covered: false, reason: "nothing keeps the count table's ledger here" };
		}
		// All of history, whatever the window: the table up to its first
		// unchecked hour, and events after it.
		if (table === "firsts") {
			return store.firstsCover
				? store.firstsCover()
				: { covered: false, reason: "nothing keeps the first-seen table's ledger here" };
		}
		if (table === "revenue") {
			return store.revenueCover
				? store.revenueCover()
				: { covered: false, reason: "nothing keeps the revenue table's ledger here" };
		}
		return store.covers(arrived, {
			from: Math.floor(window.from.getTime() / DAY_MS) * DAY_MS,
			to: Math.ceil(window.to.getTime() / DAY_MS) * DAY_MS,
		});
	};
}

const DAY_MS = 86_400_000;

/** How long a location trusts a coverage answer it already has. */
export const COVERAGE_MEMORY_MS = 60_000;

type Kept = Map<string, { coverage: Coverage; until: number }>;

/** Per isolate: an isolate serves one deployment. */
const kept: Kept = new Map();

/**
 * `rollupCoverage`, remembered for a minute.
 *
 * Asking the object on every question put a round trip in front of every
 * answer, cached ones included. Measured on the test deployment on
 * 2026-09-25, a cached trend came back in 40 ms when the rollup was not in
 * question and in 255 ms when it was. The object lives wherever it was first
 * made, and the cron that made it can run anywhere.
 *
 * Remembered in two places. This isolate's memory is free but mostly misses,
 * because a location spreads requests across isolates: remembering there
 * alone changed nothing, measured. The location's cache (`cache`, the
 * Workers Cache API) is shared by every isolate in it.
 *
 * What reconciliation vouches for changes when it runs, which is hourly, or
 * when an operator rewinds it. So an answer a minute old is as good as a new
 * one, and a rewind reaches every location within a minute. It is the answer
 * that is kept, not the object's stub, which cannot outlive the request that
 * made it. A failed ask is not kept.
 */
export function rememberedCoverage(
	store: Pick<ReconcileStore, "covers"> &
		Partial<
			Pick<CountsStore, "countsCover"> &
				Pick<FirstsStore, "firstsCover"> &
				Pick<RevenueStore, "revenueCover">
		>,
	options: {
		lag_ms?: number;
		ttl_ms?: number;
		now?: () => number;
		memory?: Kept;
		cache?: Cache;
	} = {},
): (window: TimeWindow, table?: DerivedTable) => Promise<Coverage> {
	const lag = options.lag_ms ?? RAW_LAG_MS;
	const ask = rollupCoverage(store, lag);
	const memory = options.memory ?? kept;
	const ttl = options.ttl_ms ?? COVERAGE_MEMORY_MS;
	const now = options.now ?? Date.now;
	return async (window, table = "rollup") => {
		const key = `${table}/${window.from.getTime()}/${window.to.getTime()}/${lag}`;
		const at = now();
		const hit = memory.get(key);
		if (hit && hit.until > at) return hit.coverage;
		const cached = await fromCache(options.cache, key);
		const coverage = cached ?? (await ask(window, table));
		if (!cached) await toCache(options.cache, key, coverage, ttl);
		// Windows are rounded to five minutes, so few distinct ones recur; a
		// bound keeps a long-lived isolate from collecting them for ever.
		if (memory.size >= 512) memory.clear();
		memory.set(key, { coverage, until: at + ttl });
		return coverage;
	};
}

function coverageKey(key: string): Request {
	return new Request(`https://coverage.plovent.invalid/${key}`);
}

async function fromCache(cache: Cache | undefined, key: string): Promise<Coverage | null> {
	if (!cache) return null;
	try {
		const hit = await cache.match(coverageKey(key));
		return hit ? ((await hit.json()) as Coverage) : null;
	} catch {
		return null;
	}
}

async function toCache(
	cache: Cache | undefined,
	key: string,
	coverage: Coverage,
	ttl_ms: number,
): Promise<void> {
	if (!cache) return;
	const response = new Response(JSON.stringify(coverage), {
		headers: {
			"content-type": "application/json",
			"cache-control": `max-age=${Math.round(ttl_ms / 1000)}`,
		},
	});
	await cache.put(coverageKey(key), response).catch(() => undefined);
}

/** Every cell where the two sides disagree, on counts or on people. */
export function compare(
	events: ReadonlyArray<Record<string, unknown>>,
	rollup: ReadonlyArray<Record<string, unknown>>,
): Mismatch[] {
	interface Side {
		events: number;
		persons: number;
	}
	const cells = new Map<
		string,
		{ arrived: number; day: number; names: Map<string, [Side, Side]> }
	>();
	const empty = (): Side => ({ events: 0, persons: 0 });

	const add = (rows: ReadonlyArray<Record<string, unknown>>, side: 0 | 1) => {
		for (const row of rows) {
			const arrived = epoch(row.arrived);
			const day = epoch(row.day);
			const key = `${arrived}|${day}`;
			let cell = cells.get(key);
			if (!cell) {
				cell = { arrived, day, names: new Map() };
				cells.set(key, cell);
			}
			const name = String(row.event ?? "");
			const pair = cell.names.get(name) ?? [empty(), empty()];
			pair[side].events += Number(row.events ?? 0);
			pair[side].persons += Number(row.persons ?? 0);
			cell.names.set(name, pair);
		}
	};
	add(events, 0);
	add(rollup, 1);

	const mismatches: Mismatch[] = [];
	for (const cell of cells.values()) {
		let rawEvents = 0;
		let rollupEvents = 0;
		const names: Mismatch["names"] = [];
		for (const [event, [raw, rolled]] of cell.names) {
			rawEvents += raw.events;
			rollupEvents += rolled.events;
			if (raw.events !== rolled.events || raw.persons !== rolled.persons) {
				names.push({
					event,
					raw_events: raw.events,
					rollup_events: rolled.events,
					raw_persons: raw.persons,
					rollup_persons: rolled.persons,
				});
			}
		}
		if (names.length > 0) {
			names.sort(
				(a, b) =>
					Math.abs(b.raw_events - b.rollup_events) - Math.abs(a.raw_events - a.rollup_events),
			);
			mismatches.push({
				arrived: cell.arrived,
				day: cell.day,
				raw_events: rawEvents,
				rollup_events: rollupEvents,
				names: names.slice(0, 5),
			});
		}
	}
	return mismatches.sort((a, b) => a.arrived - b.arrived || a.day - b.day);
}

/**
 * An hour with more cells than one answer holds cannot be compared, so it is
 * recorded as not agreeing, for every day: the rollup does not answer for any
 * window its arrivals touch. It takes ten thousand combinations of day and
 * event name arriving in one hour to get here. `UNREADABLE` marks it.
 */
function unreadable(range: { from: number; to: number }): Mismatch[] {
	return [{ arrived: range.from, day: UNREADABLE, raw_events: -1, rollup_events: -1, names: [] }];
}

/** The `day` of an hour that could not be compared: it blocks every day. */
export const UNREADABLE = -1;

/** Whether a recorded mismatch stands in the way of these days. */
export function blocks(mismatch: Mismatch, days: { from: number; to: number }): boolean {
	return mismatch.day === UNREADABLE || (mismatch.day >= days.from && mismatch.day < days.to);
}

/**
 * The answer to `covers`, worded for whoever reads the query's response: the
 * reason the rollup did not answer is the first thing to know when a number
 * comes back slower than it did yesterday.
 */
export function coverageOf(
	state: ReconcileState | null,
	arrived: { from: number; to: number },
	blocking: { count: number; first: Mismatch | null },
): Coverage {
	if (!state) {
		return {
			covered: false,
			reason: "the rollup has not been checked against the events table yet",
		};
	}
	// Arrivals before `since` need no check: it is the first arrival in either
	// table, so before it both are empty and agree.
	const first = blocking.first;
	if (blocking.count > 0 && first) {
		const hours = blocking.count === 1 ? "one hour" : `${blocking.count} hours`;
		const detail =
			first.day === UNREADABLE
				? "too many to compare in one answer"
				: `${first.rollup_events} events for ${iso(first.day).slice(0, 10)} against the events table's ${first.raw_events}`;
		return {
			covered: false,
			reason: `the rollup disagrees with the events table in ${hours} of arrivals this window reads — the first at ${iso(first.arrived)}: ${detail}`,
		};
	}
	if (arrived.to > state.horizon) {
		const reason = `the rollup is checked up to ${iso(state.horizon)}, and this window reads arrivals up to ${iso(arrived.to)}`;
		// Everything checked agreed, so the rollup can answer that far and raw
		// events the rest — unless nothing of this window was checked at all.
		return state.horizon > arrived.from
			? { covered: false, up_to: state.horizon, reason }
			: { covered: false, reason };
	}
	return { covered: true };
}

function iso(at: number): string {
	return new Date(at).toISOString();
}

async function firstArrival(engine: QueryEngine, build?: TableOptions): Promise<number | null> {
	const [events, rollup] = await Promise.all([
		engine.run(eventsStart(build)),
		engine.run(rollupStart(build)),
	]);
	const firsts = [events.rows[0]?.first, rollup.rows[0]?.first]
		.filter((value) => value !== null && value !== undefined)
		.map(epoch);
	return firsts.length > 0 ? Math.min(...firsts) : null;
}

function floorHour(at: number): number {
	return Math.floor(at / HOUR_MS) * HOUR_MS;
}

/**
 * A timestamp as the engine returned it. R2 SQL says `2026-09-21T19:00:00.000000Z`
 * and DuckDB `2026-09-21 19:00:00`; both mean UTC.
 */
export function epoch(value: unknown): number {
	if (value instanceof Date) return value.getTime();
	if (typeof value === "number") return value;
	const text = String(value ?? "").replace(" ", "T");
	const zoned = /[Zz]|[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text}Z`;
	// Microseconds are more than `Date.parse` promises to read.
	const parsed = Date.parse(zoned.replace(/(\.\d{3})\d+/, "$1"));
	if (Number.isNaN(parsed)) throw new Error(`not a timestamp: ${String(value)}`);
	return parsed;
}
