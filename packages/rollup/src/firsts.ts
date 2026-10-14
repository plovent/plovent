/**
 * The first-seen table's ledger: writing `person_event_first` from the events
 * table, checking what landed, and mending it. `FIRSTS_SCHEMA` says what the
 * table is for; this is what keeps it whole.
 *
 * ## One question, asked until it answers nothing
 *
 * `freshFirsts` asks, of some hours of arrival, which of their events are
 * earlier than anything the table holds for their person and name. Once the
 * hours have settled, that is what to write; once what was written has
 * landed, the same question is the check. It answers nothing when every row
 * landed, and otherwise what is missing — a send that never landed, events
 * that landed late — which is sent, and the hours asked again. A send that
 * landed twice leaves copies, which readers, taking the earliest, never see,
 * and the daily job drops (`scripts/compact_firsts.py`).
 *
 * Nothing needs checking again after an erasure: it takes the person's rows
 * out of this table as it does out of the events table, and no one else's
 * first changes.
 *
 * ## What it costs
 *
 * Each ask reads its hours' events — narrow twice, and whole once, since a
 * row is a whole event — and four narrow columns of the whole table. An hour
 * is asked twice when all goes well: once to write, once to check. An hour
 * with more fresh firsts than one answer holds is asked a sixteenth of its
 * people at a time; with more than sixteen answers hold, what came back is
 * written and the checks bring the rest, an answer's worth each time.
 */

import {
	type TableOptions,
	eventsStart,
	FIRST_COLUMNS,
	freshFirsts,
	type KeyShard,
	MAX_WHOLE_ROWS,
	type QueryEngine,
	type TimeWindow,
} from "@plovent/query";
import type { Coverage } from "./reconcile.ts";

const HOUR_MS = 3_600_000;

/** One row as the `person_event_first` stream receives it: an event's. Timestamps RFC 3339. */
export type FirstsRecord = Record<string, unknown>;

export interface FirstsStream {
	send(records: FirstsRecord[]): Promise<void>;
}

export interface FirstsState {
	/** The first hour anything arrived in: nothing arrived before it. */
	since: number;
	/** Every hour of arrivals before this has had its firsts written. */
	written_to: number;
	checked_at: number;
}

/** Where the ledger is kept: `RollupDO` in a deployment, `MemoryFirstsStore` in the tests. */
export interface FirstsStore {
	firstsState(): Promise<FirstsState | null>;
	/** Hours whose firsts were sent: to be checked once they have landed. */
	recordFirstsWritten(
		range: { from: number; to: number },
		since: number,
		now: number,
	): Promise<FirstsState>;
	/** Hours due a check, oldest first: written before `landed_before`, and not yet found whole. */
	firstsDue(landed_before: number, limit: number): Promise<number[]>;
	/** What a check found: hours found whole, and hours sent more, to check again. */
	recordFirstsChecked(whole: number[], mended: number[], now: number): Promise<void>;
	/** How far the table answers: every hour before `up_to` checked and found whole. */
	firstsCover(): Promise<Coverage>;
}

export interface FirstsOptions {
	/** How long after an hour ends before its firsts are written. */
	settle_ms?: number;
	/** How long after rows are sent before they are checked: Pipelines' roll, and some. */
	landed_ms?: number;
	/** The widest range one ask covers. Narrowed when the answer is full. */
	hours_per_query?: number;
	/** The most hours one run writes. */
	max_hours?: number;
	/** The most hours one run checks. */
	max_checks?: number;
	now?: () => number;
	build?: TableOptions;
}

export interface FirstsReport {
	written_to: number | null;
	hours_written: number;
	rows_written: number;
	hours_checked: number;
	hours_mended: number;
	rows_mended: number;
	/** Hours with more fresh firsts than sixteen answers hold: written in part, and checked for the rest. */
	crowded: number;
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
 * Well under Pipelines' 5 MB a request, as the events sink keeps its chunks:
 * a row is a whole event, properties and all.
 */
const MAX_CHUNK_BYTES = 4_000_000;
const MAX_CHUNK_RECORDS = 5_000;

const floorHour = (at: number) => Math.floor(at / HOUR_MS) * HOUR_MS;

/** R2 SQL writes `2026-09-25T12:00:00.000000Z`, DuckDB `2026-09-25 12:00:00`. */
function epoch(value: unknown): number {
	if (typeof value === "number") return value;
	if (value instanceof Date) return value.getTime();
	const text = String(value);
	const at = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(" ", "T")}Z`);
	if (Number.isNaN(at)) throw new Error(`firsts: not a time: ${text.slice(0, 40)}`);
	return at;
}

const TIMES = new Set(["timestamp", "ingested_at", "person_created_at"]);

/**
 * A row as the engine answered it, made what the stream takes: the events
 * table's columns, times as RFC 3339. In place — the row is a whole event,
 * and a copy of ten thousand of them is memory a Worker does not have spare.
 */
export function toFirstsRecord(row: Record<string, unknown>): FirstsRecord {
	for (const column of Object.keys(row)) {
		if (!FIRST_COLUMNS.includes(column)) delete row[column];
	}
	for (const column of FIRST_COLUMNS) {
		const value = row[column] ?? null;
		row[column] =
			value !== null && TIMES.has(column) ? new Date(epoch(value)).toISOString() : value;
	}
	return row;
}

/** Sends in chunks a request can carry, one after another: a stream takes 5 MB/s. */
async function send(stream: FirstsStream, records: FirstsRecord[]): Promise<void> {
	let chunk: FirstsRecord[] = [];
	let bytes = 0;
	for (const record of records) {
		const size = JSON.stringify(record).length + 1;
		if (chunk.length > 0 && (bytes + size > MAX_CHUNK_BYTES || chunk.length >= MAX_CHUNK_RECORDS)) {
			await stream.send(chunk);
			chunk = [];
			bytes = 0;
		}
		chunk.push(record);
		bytes += size;
	}
	if (chunk.length > 0) await stream.send(chunk);
}

/** The sixteen ranges of `person_key` by its first hex digit, as `aggregateSlice`'s job splits. */
const SHARDS: KeyShard[] = [..."0123456789abcdef"].map((digit) => ({
	from: digit,
	to: String.fromCharCode(digit.charCodeAt(0) + 1),
}));

/** What an ask found and sent: never the rows themselves, which are whole events. */
interface Asked {
	rows: number;
	/** The hours of arrival the rows were of. */
	hours: Set<number>;
	/** Whether every fresh first came back: false when an answer was full. */
	complete: boolean;
}

/**
 * Finds the fresh firsts of some hours of arrival, and sends them. Null,
 * having sent nothing, when there are more than one answer holds and the
 * hours can be split; a single hour is asked a sixteenth of its people at a
 * time instead.
 *
 * Each answer is sent as it comes and let go. A row is a whole event — a
 * kilobyte each on the test deployment, so an answer is up to 11 MB of JSON —
 * and sixteen of them held at once took the Worker past its 128 MB,
 * measured on 2026-09-26.
 */
async function ask(
	engine: QueryEngine,
	stream: FirstsStream,
	window: TimeWindow,
	report: FirstsReport,
	build: TableOptions | undefined,
	since?: Date,
): Promise<Asked | null> {
	const asked: Asked = { rows: 0, hours: new Set(), complete: true };
	const take = async (rows: Array<Record<string, unknown>>) => {
		if (rows.length === 0) return;
		for (const row of rows) asked.hours.add(floorHour(epoch(toFirstsRecord(row).ingested_at)));
		await send(stream, rows);
		asked.rows += rows.length;
	};
	report.queries++;
	const whole = (await engine.run(freshFirsts(window, build, undefined, since))).rows;
	if (whole.length < MAX_WHOLE_ROWS) {
		await take(whole);
		return asked;
	}
	if (window.to.getTime() - window.from.getTime() > HOUR_MS) return null;
	for (const shard of SHARDS) {
		report.queries++;
		const part = (await engine.run(freshFirsts(window, build, shard, since))).rows;
		if (part.length >= MAX_WHOLE_ROWS) asked.complete = false;
		await take(part);
	}
	return asked;
}

/**
 * Writes the hours that have settled and not been written, then checks the
 * hours whose rows have landed, sending what is missing. Safe to run more
 * often than there is work for.
 */
export async function maintainFirsts(
	engine: QueryEngine,
	store: FirstsStore,
	stream: FirstsStream,
	options: FirstsOptions = {},
): Promise<FirstsReport> {
	const now = options.now?.() ?? Date.now();
	const settle = options.settle_ms ?? DEFAULTS.settle_ms;
	const perQuery = (options.hours_per_query ?? DEFAULTS.hours_per_query) * HOUR_MS;
	const report: FirstsReport = {
		written_to: null,
		hours_written: 0,
		rows_written: 0,
		hours_checked: 0,
		hours_mended: 0,
		rows_mended: 0,
		crowded: 0,
		queries: 0,
	};

	// 1. Write.
	let state = await store.firstsState();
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
	// What this run writes has not landed when its next piece is asked: the
	// pieces before count as written (`freshFirsts`).
	const start = new Date(from);
	while (from < limit) {
		let span = Math.min(perQuery, limit - from);
		for (;;) {
			const asked = await ask(
				engine,
				stream,
				{ from: new Date(from), to: new Date(from + span) },
				report,
				options.build,
				start,
			);
			if (!asked) {
				span = Math.max(HOUR_MS, floorHour(span / 2));
				continue;
			}
			// Written in part when crowded: the checks bring the rest.
			if (!asked.complete) report.crowded++;
			state = await store.recordFirstsWritten({ from, to: from + span }, since, now);
			report.hours_written += span / HOUR_MS;
			report.rows_written += asked.rows;
			from += span;
			break;
		}
	}
	report.written_to = state?.written_to ?? null;

	// 2. Check, in runs of consecutive hours: one ask a run, if it fits.
	const due = await store.firstsDue(
		now - (options.landed_ms ?? DEFAULTS.landed_ms),
		options.max_checks ?? DEFAULTS.max_checks,
	);
	for (const run of runsOf(due, perQuery / HOUR_MS)) {
		await check(run, engine, store, stream, report, now, options.build);
	}
	return report;
}

/** Checks a run of hours; a run whose answer is full, an hour at a time. */
async function check(
	run: number[],
	engine: QueryEngine,
	store: FirstsStore,
	stream: FirstsStream,
	report: FirstsReport,
	now: number,
	build: TableOptions | undefined,
): Promise<void> {
	const window = {
		from: new Date(run[0] as number),
		to: new Date((run.at(-1) as number) + HOUR_MS),
	};
	const asked = await ask(engine, stream, window, report, build);
	if (!asked) {
		for (const hour of run) await check([hour], engine, store, stream, report, now, build);
		return;
	}
	if (!asked.complete) report.crowded++;
	// An hour something was missing from is checked again once that lands;
	// every hour, when the answer was full and cannot say which.
	const mended = asked.complete ? run.filter((hour) => asked.hours.has(hour)) : run;
	const whole = asked.complete ? run.filter((hour) => !asked.hours.has(hour)) : [];
	await store.recordFirstsChecked(whole, mended, now);
	report.hours_checked += run.length;
	report.hours_mended += mended.length;
	report.rows_mended += asked.rows;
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
 * The first-seen table's coverage, from the ledger. A first-time question
 * reads all of history, so the table answers it only up to the first hour not
 * yet found whole — always somewhere before now, as the last hour is never
 * checked yet — and the events that arrived since answer the rest (`up_to`).
 */
export function firstsCoverageOf(
	state: FirstsState | null,
	firstUnchecked: number | null,
): Coverage {
	if (!state) return { covered: false, reason: "the first-seen table has not been written yet" };
	const limit = Math.min(firstUnchecked ?? Number.POSITIVE_INFINITY, state.written_to);
	if (limit > state.since) return { covered: false, up_to: limit };
	return {
		covered: false,
		reason:
			firstUnchecked !== null && firstUnchecked < state.written_to
				? `the first-seen table is not yet checked against the events table for arrivals at ${new Date(firstUnchecked).toISOString()}`
				: "the first-seen table holds no checked hour yet",
	};
}

/** The ledger in memory, for the tests. */
export class MemoryFirstsStore implements FirstsStore {
	state: FirstsState | null = null;
	/** Hour to when its rows were last sent. */
	readonly written = new Map<number, number>();
	readonly whole = new Set<number>();

	async firstsState(): Promise<FirstsState | null> {
		return this.state;
	}

	async recordFirstsWritten(
		range: { from: number; to: number },
		since: number,
		now: number,
	): Promise<FirstsState> {
		for (let hour = range.from; hour < range.to; hour += HOUR_MS) {
			this.written.set(hour, now);
			this.whole.delete(hour);
		}
		this.state = { since: this.state?.since ?? since, written_to: range.to, checked_at: now };
		return this.state;
	}

	async firstsDue(landedBefore: number, limit: number): Promise<number[]> {
		return [...this.written]
			.filter(([hour, at]) => !this.whole.has(hour) && at <= landedBefore)
			.map(([hour]) => hour)
			.sort((a, b) => a - b)
			.slice(0, limit);
	}

	async recordFirstsChecked(whole: number[], mended: number[], now: number): Promise<void> {
		for (const hour of whole) this.whole.add(hour);
		for (const hour of mended) {
			this.whole.delete(hour);
			this.written.set(hour, now);
		}
		if (this.state) this.state = { ...this.state, checked_at: now };
	}

	async firstsCover(): Promise<Coverage> {
		const unchecked = [...this.written.keys()]
			.filter((hour) => !this.whole.has(hour))
			.sort((a, b) => a - b);
		return firstsCoverageOf(this.state, unchecked[0] ?? null);
	}
}
