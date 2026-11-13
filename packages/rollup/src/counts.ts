/**
 * The count table's ledger: writing `event_counts_15m` from the events table,
 * checking what landed, and mending it. `COUNTS_SCHEMA` says what the table is
 * for; this is what keeps it exact.
 *
 * ## Each hour of arrivals, three times at most
 *
 * 1. **Written.** Once an hour has settled — its events landed — its events
 *    are counted per quarter hour and name (`countEvents`), and the rows sent.
 * 2. **Checked.** Once those rows have landed, the hour is counted again from
 *    both tables. Where they agree, the hour is verified, and answers
 *    questions from then on. Where they do not — a send landed twice, or not
 *    at all, or events landed late — the difference is sent as rows of its
 *    own, and the hour is checked again next time.
 * 3. **Checked again after an erasure.** An erased person's events leave the
 *    events table, and this table, having no people, cannot be told whose
 *    were whose. So an erasure marks the hours it touched, and each is
 *    checked again: the difference, negative, mends it.
 *
 * Counting from the events table again when checking, rather than from what
 * was written, is what lets one mechanism mend all three.
 *
 * ## What it costs
 *
 * Two queries of the events table per range of hours — one to write, one to
 * check — reading its narrowest columns, and one of this table: at 100M
 * events a month, a few cents. Walked from the first arrival, so a
 * deployment's older events are counted as it catches up, a week of them a
 * run at most.
 */

import {
	type TableOptions,
	countEvents,
	countRows,
	eventsStart,
	MAX_LIMIT,
	type QueryEngine,
	type TimeWindow,
} from "@plovent/query";
import type { Coverage } from "./reconcile.ts";

const HOUR_MS = 3_600_000;

/** One row as the `event_counts_15m` stream receives it. Timestamps RFC 3339. */
export interface CountsRecord extends Record<string, unknown> {
	project_id: string;
	bucket: string;
	event: string;
	events: number;
	slice: string;
}

export interface CountsStream {
	send(records: CountsRecord[]): Promise<void>;
}

export interface CountsState {
	/** The first hour anything arrived in: nothing arrived before it. */
	since: number;
	/** Every hour of arrivals before this has had its counts written. */
	written_to: number;
	checked_at: number;
}

/** Where the ledger is kept: `RollupDO` in a deployment, `MemoryCountsStore` in the tests. */
export interface CountsStore {
	countsState(): Promise<CountsState | null>;
	/** Hours whose counts were sent: to be checked once they have landed. */
	recordCountsWritten(
		range: { from: number; to: number },
		since: number,
		now: number,
	): Promise<CountsState>;
	/**
	 * Hours due a check, oldest first: written before `landed_before` and not
	 * yet found to agree, or marked by an erasure.
	 */
	countsDue(landed_before: number, limit: number): Promise<number[]>;
	/** What a check found: hours that agreed, and hours mended, to check again. */
	recordCountsChecked(agreed: number[], mended: number[], now: number): Promise<void>;
	/** Hours an erasure took events from: checked again, whatever they were. */
	markCountsDirty(hours: number[]): Promise<void>;
	/**
	 * Hours of arrival whose events were stored long after they arrived, a
	 * queue's backlog or a dead batch sent again (`STORED_LATE_MS`): checked
	 * again once those have landed, as an hour mended is. One that has not
	 * been written is left: it is counted when it is. `RollupDO` marks the
	 * first-seen and revenue tables' ledgers in the same call.
	 */
	markStoredLate(hours: number[], now: number): Promise<void>;
	/** Whether every hour of these arrivals was checked and agreed. */
	countsCover(arrived: { from: number; to: number }): Promise<Coverage>;
}

export interface CountsOptions {
	/** How long after an hour ends before its events are counted. */
	settle_ms?: number;
	/** How long after rows are sent before they are checked: Pipelines' roll, and some. */
	landed_ms?: number;
	/** The widest range one query covers. Narrowed when the answer is full. */
	hours_per_query?: number;
	/** The most hours one run writes. */
	max_hours?: number;
	/** The most hours one run checks. */
	max_checks?: number;
	now?: () => number;
	build?: TableOptions;
}

export interface CountsReport {
	written_to: number | null;
	hours_written: number;
	rows_written: number;
	hours_checked: number;
	hours_mended: number;
	rows_mended: number;
	/** Hours with more cells than one answer holds: left unverified, and answered from events. */
	unreadable: number;
	queries: number;
}

const DEFAULTS = {
	settle_ms: 15 * 60_000,
	landed_ms: 15 * 60_000,
	hours_per_query: 24,
	max_hours: 7 * 24,
	max_checks: 48,
};

/**
 * How long after it arrived an event may be stored and still be counted by
 * its hour's first check: `settle_ms`, which each ledger here waits before it
 * writes an hour, checking it `landed_ms` after, when what was stored by then
 * has landed. An hour of one stored later is marked (`markStoredLate`) by the
 * ingest queue's consumer.
 */
export const STORED_LATE_MS = DEFAULTS.settle_ms;

const floorHour = (at: number) => Math.floor(at / HOUR_MS) * HOUR_MS;

/** A cell's key: project, arrival hour, quarter hour, name. */
function cellOf(row: Record<string, unknown>): string {
	return JSON.stringify([
		String(row.project_id),
		epoch(row.arrived),
		epoch(row.bucket),
		String(row.event),
	]);
}

/** R2 SQL writes `2026-09-25T12:00:00.000000Z`, DuckDB `2026-09-25 12:00:00`. */
function epoch(value: unknown): number {
	if (typeof value === "number") return value;
	const text = String(value);
	const at = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(" ", "T")}Z`);
	if (Number.isNaN(at)) throw new Error(`counts: not a time: ${text.slice(0, 40)}`);
	return at;
}

function recordOf(cell: string, events: number): CountsRecord {
	const [project_id, arrived, bucket, event] = JSON.parse(cell) as [string, number, number, string];
	return {
		project_id,
		bucket: new Date(bucket).toISOString(),
		event,
		events,
		slice: new Date(arrived).toISOString(),
	};
}

/** Every cell, summed, from an answer. */
function cellsOf(rows: ReadonlyArray<Record<string, unknown>>): Map<string, number> {
	const cells = new Map<string, number>();
	for (const row of rows) {
		const key = cellOf(row);
		cells.set(key, (cells.get(key) ?? 0) + Number(row.events ?? 0));
	}
	return cells;
}

/**
 * Writes the hours that have settled and not been written, then checks the
 * hours whose rows have landed, mending what does not agree. Safe to run
 * more often than there is work for.
 */
export async function maintainCounts(
	engine: QueryEngine,
	store: CountsStore,
	stream: CountsStream,
	options: CountsOptions = {},
): Promise<CountsReport> {
	const now = options.now?.() ?? Date.now();
	const settle = options.settle_ms ?? DEFAULTS.settle_ms;
	const perQuery = (options.hours_per_query ?? DEFAULTS.hours_per_query) * HOUR_MS;
	const report: CountsReport = {
		written_to: null,
		hours_written: 0,
		rows_written: 0,
		hours_checked: 0,
		hours_mended: 0,
		rows_mended: 0,
		unreadable: 0,
		queries: 0,
	};

	// 1. Write.
	let state = await store.countsState();
	let from: number;
	let since: number;
	if (state) {
		from = state.written_to;
		since = state.since;
	} else {
		report.queries++;
		const first = (await engine.run(eventsStart(options.build))).rows[0]?.first;
		if (first === null || first === undefined) return report;
		from = floorHour(epoch(first));
		since = from;
	}
	const settled = floorHour(now - settle);
	const limit = Math.min(settled, from + (options.max_hours ?? DEFAULTS.max_hours) * HOUR_MS);
	while (from < limit) {
		let span = Math.min(perQuery, limit - from);
		for (;;) {
			const window: TimeWindow = { from: new Date(from), to: new Date(from + span) };
			report.queries++;
			const { rows } = await engine.run(countEvents(window, options.build));
			if (rows.length >= MAX_LIMIT && span > HOUR_MS) {
				span = Math.max(HOUR_MS, floorHour(span / 2));
				continue;
			}
			// A single hour with more cells than one answer holds is written
			// all the same — it is checked, and stays unverified, answering
			// nothing, if what was read of it was short.
			const records = [...cellsOf(rows)].map(([cell, events]) => recordOf(cell, events));
			if (records.length > 0) await stream.send(records);
			state = await store.recordCountsWritten({ from, to: from + span }, since, now);
			report.hours_written += span / HOUR_MS;
			report.rows_written += records.length;
			from += span;
			break;
		}
	}
	report.written_to = state?.written_to ?? null;

	// 2. Check, in runs of consecutive hours: one query of each table a run.
	const due = await store.countsDue(
		now - (options.landed_ms ?? DEFAULTS.landed_ms),
		options.max_checks ?? DEFAULTS.max_checks,
	);
	for (const run of runsOf(due, perQuery / HOUR_MS)) {
		const window: TimeWindow = {
			from: new Date(run[0] as number),
			to: new Date((run.at(-1) as number) + HOUR_MS),
		};
		report.queries += 2;
		const [events, counts] = await Promise.all([
			engine.run(countEvents(window, options.build)),
			engine.run(countRows(window, options.build)),
		]);
		if (events.rows.length >= MAX_LIMIT || counts.rows.length >= MAX_LIMIT) {
			// Not comparable in one answer: checked an hour at a time, or, for a
			// lone hour, left unverified.
			if (run.length > 1) {
				for (const hour of run) {
					const single = await checkHours([hour], engine, options);
					report.queries += 2;
					await settleCheck(single, store, stream, report, now);
				}
			} else {
				report.unreadable++;
			}
			continue;
		}
		await settleCheck(
			compareHours(run, cellsOf(events.rows), cellsOf(counts.rows)),
			store,
			stream,
			report,
			now,
		);
	}
	return report;
}

interface Checked {
	agreed: number[];
	mended: number[];
	records: CountsRecord[];
	unreadable: boolean;
}

async function checkHours(
	hours: number[],
	engine: QueryEngine,
	options: CountsOptions,
): Promise<Checked> {
	const window: TimeWindow = {
		from: new Date(hours[0] as number),
		to: new Date((hours.at(-1) as number) + HOUR_MS),
	};
	const [events, counts] = await Promise.all([
		engine.run(countEvents(window, options.build)),
		engine.run(countRows(window, options.build)),
	]);
	if (events.rows.length >= MAX_LIMIT || counts.rows.length >= MAX_LIMIT) {
		return { agreed: [], mended: [], records: [], unreadable: true };
	}
	return compareHours(hours, cellsOf(events.rows), cellsOf(counts.rows));
}

/** Each hour's cells, the events table's against this table's: what to send to make them agree. */
function compareHours(
	hours: number[],
	events: Map<string, number>,
	counts: Map<string, number>,
): Checked {
	const records: CountsRecord[] = [];
	const mended = new Set<number>();
	for (const cell of new Set([...events.keys(), ...counts.keys()])) {
		const difference = (events.get(cell) ?? 0) - (counts.get(cell) ?? 0);
		if (difference === 0) continue;
		const arrived = (JSON.parse(cell) as [string, number])[1];
		// A cell outside the hours asked about cannot be here; if one is, it is
		// left alone rather than mended blind.
		if (!hours.includes(arrived)) continue;
		records.push(recordOf(cell, difference));
		mended.add(arrived);
	}
	return {
		agreed: hours.filter((hour) => !mended.has(hour)),
		mended: [...mended],
		records,
		unreadable: false,
	};
}

async function settleCheck(
	checked: Checked,
	store: CountsStore,
	stream: CountsStream,
	report: CountsReport,
	now: number,
): Promise<void> {
	if (checked.unreadable) {
		report.unreadable++;
		return;
	}
	if (checked.records.length > 0) await stream.send(checked.records);
	await store.recordCountsChecked(checked.agreed, checked.mended, now);
	report.hours_checked += checked.agreed.length + checked.mended.length;
	report.hours_mended += checked.mended.length;
	report.rows_mended += checked.records.length;
}

/** Hours, sorted, as runs of consecutive ones, each at most `max` long. */
function runsOf(hours: readonly number[], max: number): number[][] {
	const runs: number[][] = [];
	for (const hour of [...hours].sort((a, b) => a - b)) {
		const run = runs.at(-1);
		if (run && hour === (run.at(-1) as number) + HOUR_MS && run.length < max) run.push(hour);
		else runs.push([hour]);
	}
	return runs;
}

/**
 * The count table's coverage, from the ledger: every hour of the arrivals
 * checked and agreeing, or checked only so far — `up_to` — or not at all.
 */
export function countsCoverageOf(
	state: CountsState | null,
	arrived: { from: number; to: number },
	firstUnverified: number | null,
): Coverage {
	if (!state) {
		return { covered: false, reason: "the count table has not been written yet" };
	}
	// Before the first arrival there were no events, and nothing to count.
	const from = Math.max(arrived.from, state.since);
	const limit = Math.min(firstUnverified ?? Number.POSITIVE_INFINITY, state.written_to);
	if (arrived.to <= limit || from >= arrived.to) return { covered: true };
	const reason =
		firstUnverified !== null && firstUnverified < state.written_to
			? `the count table is not yet checked against the events table for arrivals at ${new Date(firstUnverified).toISOString()}`
			: `the count table is written up to ${new Date(state.written_to).toISOString()}, and this window reads arrivals up to ${new Date(arrived.to).toISOString()}`;
	return limit > arrived.from
		? { covered: false, up_to: limit, reason }
		: { covered: false, reason };
}

/** The ledger in memory, for the tests. */
export class MemoryCountsStore implements CountsStore {
	state: CountsState | null = null;
	/** Hour to when its rows were last sent; 0 marks one an erasure touched. */
	readonly written = new Map<number, number>();
	readonly verified = new Set<number>();

	async countsState(): Promise<CountsState | null> {
		return this.state;
	}

	async recordCountsWritten(
		range: { from: number; to: number },
		since: number,
		now: number,
	): Promise<CountsState> {
		for (let hour = range.from; hour < range.to; hour += HOUR_MS) {
			this.written.set(hour, now);
			this.verified.delete(hour);
		}
		this.state = { since: this.state?.since ?? since, written_to: range.to, checked_at: now };
		return this.state;
	}

	async countsDue(landedBefore: number, limit: number): Promise<number[]> {
		return [...this.written]
			.filter(([hour, at]) => !this.verified.has(hour) && at <= landedBefore)
			.map(([hour]) => hour)
			.sort((a, b) => a - b)
			.slice(0, limit);
	}

	async recordCountsChecked(agreed: number[], mended: number[], now: number): Promise<void> {
		for (const hour of agreed) this.verified.add(hour);
		for (const hour of mended) {
			this.verified.delete(hour);
			this.written.set(hour, now);
		}
	}

	async markCountsDirty(hours: number[]): Promise<void> {
		for (const hour of hours) {
			if (!this.written.has(hour)) continue;
			this.verified.delete(hour);
			this.written.set(hour, 0);
		}
	}

	async markStoredLate(hours: number[], now: number): Promise<void> {
		for (const hour of hours) {
			if (!this.written.has(hour)) continue;
			this.verified.delete(hour);
			this.written.set(hour, now);
		}
	}

	async countsCover(arrived: { from: number; to: number }): Promise<Coverage> {
		const unverified = [...this.written.keys()]
			.filter((hour) => hour >= arrived.from && hour < arrived.to && !this.verified.has(hour))
			.sort((a, b) => a - b);
		return countsCoverageOf(this.state, arrived, unverified[0] ?? null);
	}
}
