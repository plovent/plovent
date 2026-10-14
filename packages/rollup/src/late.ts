/**
 * The late index: where events that arrived late are, so a question can read
 * them.
 *
 * A question reads the events that arrived within its lag of its window, an
 * hour, because the events table is partitioned by arrival and reading every
 * arrival since would cost more the older the window. PostHog, reading by when
 * events happened, counts a late one whenever it arrives. This keeps, for
 * every hour of arrivals, the days its late events happened on and the
 * earliest of them — a few rows a day, none for most hours — and a question
 * asks it which hours after its lag hold events of its window, and reads those
 * too (`BuildOptions.late`). A window with none costs what it did; one with
 * some, the hours they arrived in.
 *
 * An event is late when it arrived more than `LATE_MS` after it happened: a
 * question's lag, less the skew between the two clocks arrivals are kept on.
 * So every event a question's lag leaves out is in an hour indexed here.
 *
 * ## How it is kept
 *
 * Walked along arrivals like reconciliation, every five minutes, on the
 * rollup object's own alarm (`RollupDO.armLate`):
 * each hour settled once, a quarter of an hour after it ends, a week of them
 * to a query, from the first arrival there is; and the hours since, as far as
 * they have arrived, read again every run, their cells replacing the last
 * run's. A deployment's history is indexed on its first runs, sixty days a
 * run. A late event is counted by questions once a run has read it: five to
 * ten minutes after it arrives, as it lands and the next run comes round.
 *
 * A window reads an hour not yet settled only as far as the index has read
 * it (`read_to`, `readRanges`): so what a question reads, and the answer it
 * caches, changes as more of the hour is read, not only when its first late
 * event is.
 *
 * Twelve queries an hour, of three narrow columns, each billed at R2 SQL's
 * 10 MB minimum: about 86 GB a month, 22 cents.
 */

import {
	ANY_DAY,
	type TableOptions,
	eventsStart,
	lateCells,
	type LateCell,
	type LateHoursAsk,
	type LateIndex,
	lateRangesOf,
	MAX_LIMIT,
	type QueryEngine,
} from "@plovent/query";
import { epoch } from "./reconcile.ts";

const HOUR_MS = 3_600_000;

/** How often the index is walked: what has arrived since its last settled hour, read again. */
export const LATE_EVERY_MS = 5 * 60_000;

export interface LateState {
	/** The first hour indexed: nothing arrived before it. */
	since: number;
	/** Every hour of arrivals before this is settled and indexed for good. */
	indexed_to: number;
	/** How far arrivals have been read: past `indexed_to`, the hours not yet settled. */
	read_to: number;
	checked_at: number;
}

/** A range of `ingested_at` to read, epoch ms, half open. */
export interface LateRange {
	from: number;
	to: number;
}

/** Where the index is kept: `RollupDO` in a deployment, `MemoryLateStore` in the tests. */
export interface LateStore {
	lateState(): Promise<LateState | null>;
	/** Settled hours indexed: their cells replace any before, and the index reaches their end. */
	recordLate(
		range: { from: number; to: number },
		cells: LateCell[],
		now: number,
	): Promise<LateState>;
	/**
	 * The hours not yet settled, as far as `read_to`: their cells replace the
	 * last read's, and the index reaches no further for good.
	 */
	recordRecentLate(
		range: { from: number; to: number },
		cells: LateCell[],
		read_to: number,
		now: number,
	): Promise<LateState>;
	/** For each window, the ranges of arrivals to read for its late events (`lateRangesOf`). */
	lateRanges(asks: readonly LateHoursAsk[]): Promise<LateRange[][]>;
}

export interface LateOptions {
	/** How long after an hour ends before it is indexed: reconciliation's, three rolls. */
	settle_ms?: number;
	/** The widest range one query covers. Narrowed when the answer is full. */
	hours_per_query?: number;
	/** The most hours one run indexes: a long history is spread across runs. */
	max_hours?: number;
	now?: () => number;
	build?: TableOptions;
}

export interface LateReport {
	since: number | null;
	indexed_to: number | null;
	read_to: number | null;
	hours_indexed: number;
	/** Cells found in the hours settled. */
	cells: number;
	/** Cells found so far in the hours not yet settled, or null where they were not read. */
	recent_cells: number | null;
	queries: number;
	stopped: "caught_up" | "max_hours" | "empty";
}

const DEFAULTS = {
	settle_ms: 15 * 60_000,
	hours_per_query: 7 * 24,
	max_hours: 60 * 24,
};

/**
 * Indexes every settled hour of arrivals past the index's end, up to
 * `max_hours` of them; and, once those are caught up, the hours since as far
 * as they have arrived. Safe to run more often than there is work for, and
 * twice over the same range: a range's cells replace its last.
 */
export async function indexLate(
	engine: QueryEngine,
	store: LateStore,
	options: LateOptions = {},
): Promise<LateReport> {
	const now = options.now?.() ?? Date.now();
	const settle = options.settle_ms ?? DEFAULTS.settle_ms;
	const perQuery = (options.hours_per_query ?? DEFAULTS.hours_per_query) * HOUR_MS;
	const maxHours = options.max_hours ?? DEFAULTS.max_hours;

	let state = await store.lateState();
	let queries = 0;
	let from: number;
	if (state) {
		from = state.indexed_to;
	} else {
		queries++;
		const first = (await engine.run(eventsStart(options.build))).rows[0]?.first;
		if (first === null || first === undefined) {
			return {
				since: null,
				indexed_to: null,
				read_to: null,
				hours_indexed: 0,
				cells: 0,
				recent_cells: null,
				queries,
				stopped: "empty",
			};
		}
		from = floorHour(epoch(first));
	}

	const settled = floorHour(now - settle);
	const limit = Math.min(settled, from + maxHours * HOUR_MS);
	let hours = 0;
	let cells = 0;
	while (from < limit) {
		let span = Math.min(perQuery, limit - from);
		for (;;) {
			const range = { from, to: from + span };
			queries++;
			const { rows } = await engine.run(
				lateCells({ from: new Date(range.from), to: new Date(range.to) }, options.build),
			);
			const full = rows.length >= MAX_LIMIT;
			if (full && span > HOUR_MS) {
				// More cells than one answer holds: ask for less, never record a
				// truncated answer, whose missing cells would read as none.
				span = Math.max(HOUR_MS, floorHour(span / 2));
				continue;
			}
			// An hour of more cells than that stands for every day, from the start.
			const found = full
				? [{ arrived: range.from, day: ANY_DAY, first_ts: 0, events: -1 }]
				: rows.map(cellOf);
			state = await store.recordLate(range, found, now);
			hours += span / HOUR_MS;
			cells += found.length;
			from = range.to;
			break;
		}
	}
	// The hours not yet settled, as far as they have arrived: read again each
	// run, so a late event counts minutes after it lands, not once its hour is
	// settled. Not while history is still being walked, nor where the answer
	// is more than one holds: the settled walk takes those, in smaller pieces.
	let recent: number | null = null;
	if (state && from >= settled) {
		queries++;
		const { rows } = await engine.run(
			lateCells({ from: new Date(from), to: new Date(now) }, options.build),
		);
		if (rows.length < MAX_LIMIT) {
			const found = rows.map(cellOf);
			state = await store.recordRecentLate({ from, to: floorHour(now) + HOUR_MS }, found, now, now);
			recent = found.length;
		}
	}
	return {
		since: state?.since ?? null,
		indexed_to: state?.indexed_to ?? null,
		read_to: state?.read_to ?? null,
		hours_indexed: hours,
		cells,
		recent_cells: recent,
		queries,
		stopped: from >= settled ? "caught_up" : "max_hours",
	};
}

function cellOf(row: Record<string, unknown>): LateCell {
	return {
		arrived: epoch(row.arrived),
		day: epoch(row.day),
		first_ts: epoch(row.first_ts),
		events: Number(row.events ?? 0),
	};
}

function floorHour(at: number): number {
	return Math.floor(at / HOUR_MS) * HOUR_MS;
}

/** The index in memory, for the tests: the same cells, and the same answers. */
export class MemoryLateStore implements LateStore {
	state: LateState | null = null;
	cells: LateCell[] = [];

	async lateState(): Promise<LateState | null> {
		return this.state;
	}

	async recordLate(
		range: { from: number; to: number },
		cells: LateCell[],
		now: number,
	): Promise<LateState> {
		this.cells = [
			...this.cells.filter((cell) => cell.arrived < range.from || cell.arrived >= range.to),
			...cells,
		];
		const indexed = Math.max(this.state?.indexed_to ?? 0, range.to);
		this.state = {
			since: this.state?.since ?? range.from,
			indexed_to: indexed,
			read_to: Math.max(this.state?.read_to ?? 0, indexed),
			checked_at: now,
		};
		return this.state;
	}

	async recordRecentLate(
		range: { from: number; to: number },
		cells: LateCell[],
		read_to: number,
		now: number,
	): Promise<LateState> {
		this.cells = [
			...this.cells.filter((cell) => cell.arrived < range.from || cell.arrived >= range.to),
			...cells,
		];
		const state = this.state ?? {
			since: range.from,
			indexed_to: range.from,
			read_to,
			checked_at: now,
		};
		this.state = { ...state, read_to: Math.max(read_to, state.indexed_to), checked_at: now };
		return this.state;
	}

	async lateRanges(asks: readonly LateHoursAsk[]): Promise<LateRange[][]> {
		return asks.map((ask) =>
			lateRangesOf(this.cells, ask, this.state?.read_to ?? null).map((range): LateRange => ({
				from: range.from.getTime(),
				to: range.to.getTime(),
			})),
		);
	}
}

/** How long a location trusts what it was told of a window's late arrivals. */
export const LATE_MEMORY_MS = 60_000;

type Kept = Map<string, { ranges: LateRange[]; until: number }>;

/** Per isolate: an isolate serves one deployment. */
const kept: Kept = new Map();

/**
 * The index as a question asks it (`LateIndex`), each window's answer
 * remembered for a minute, as reconciliation's coverage is
 * (`rememberedCoverage`): in the isolate, and in the location's cache, which
 * every isolate there shares. The index changes every five minutes, when the
 * cron reads what has arrived, so an answer a minute old is as good as a new
 * one. Windows no location remembers are asked of the store together.
 */
export function rememberedLate(
	store: Pick<LateStore, "lateRanges">,
	options: { ttl_ms?: number; now?: () => number; memory?: Kept; cache?: Cache } = {},
): LateIndex {
	const memory = options.memory ?? kept;
	const ttl = options.ttl_ms ?? LATE_MEMORY_MS;
	const now = options.now ?? Date.now;
	return async (asks) => {
		const at = now();
		const keys = asks.map(
			(ask) => `late-read/${ask.window.from.getTime()}/${ask.window.to.getTime()}/${ask.after}`,
		);
		const ranges: Array<LateRange[] | undefined> = keys.map((key) => {
			const hit = memory.get(key);
			return hit && hit.until > at ? hit.ranges : undefined;
		});
		const unknown = keys.flatMap((_, i) => (ranges[i] === undefined ? [i] : []));
		const cached = await Promise.all(
			unknown.map((i) => fromCache(options.cache, keys[i] as string)),
		);
		for (const [j, i] of unknown.entries()) ranges[i] = cached[j] ?? undefined;
		const asked = keys.flatMap((_, i) => (ranges[i] === undefined ? [i] : []));
		if (asked.length > 0) {
			const found = await store.lateRanges(
				asked.map((i) => {
					const ask = asks[i] as (typeof asks)[number];
					return { from: ask.window.from.getTime(), to: ask.window.to.getTime(), after: ask.after };
				}),
			);
			for (const [j, i] of asked.entries()) ranges[i] = found[j] ?? [];
			await Promise.all(
				asked.map((i) => toCache(options.cache, keys[i] as string, ranges[i] as LateRange[], ttl)),
			);
		}
		// Windows are rounded to five minutes, so few distinct ones recur; a
		// bound keeps a long-lived isolate from collecting them for ever. Only
		// what was not remembered is: a hit keeps its own minute.
		if (memory.size >= 512) memory.clear();
		for (const i of unknown) {
			memory.set(keys[i] as string, { ranges: ranges[i] ?? [], until: at + ttl });
		}
		return ranges.map((list) =>
			(list ?? []).map((range) => ({ from: new Date(range.from), to: new Date(range.to) })),
		);
	};
}

function cacheKey(key: string): Request {
	return new Request(`https://late.plovent.invalid/${key}`);
}

async function fromCache(cache: Cache | undefined, key: string): Promise<LateRange[] | null> {
	if (!cache) return null;
	try {
		const hit = await cache.match(cacheKey(key));
		return hit ? ((await hit.json()) as LateRange[]) : null;
	} catch {
		return null;
	}
}

async function toCache(
	cache: Cache | undefined,
	key: string,
	ranges: LateRange[],
	ttl_ms: number,
): Promise<void> {
	if (!cache) return;
	const response = new Response(JSON.stringify(ranges), {
		headers: {
			"content-type": "application/json",
			"cache-control": `max-age=${Math.round(ttl_ms / 1000)}`,
		},
	});
	await cache.put(cacheKey(key), response).catch(() => undefined);
}
