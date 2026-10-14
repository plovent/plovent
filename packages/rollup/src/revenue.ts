/**
 * The revenue table's ledger: writing `person_event_revenue` from the events
 * table, checking what landed, and mending it, as the first-seen table's is
 * kept (`firsts.ts`). `REVENUE_EVENTS_SCHEMA` says what the table is for.
 *
 * ## One question, asked until it answers nothing
 *
 * `freshRevenueEvents` asks, of some hours of arrival, which of their events
 * of the project's revenue events the table does not hold yet. Once the
 * hours have settled, that is what to write; once what was written has
 * landed, the same question is the check, which answers nothing when every
 * row landed, and otherwise what is missing — a send that never landed,
 * events that landed late — which is sent, and the hours asked again.
 *
 * ## Which events
 *
 * Those the project's settings name as revenue, as written: naming one more
 * starts the ledger again from the first hour, which writes that event's
 * history and nothing it already holds; naming one fewer leaves its rows,
 * which readers pass over, and a name dropped and named again starts it
 * again too. The coverage says which names it holds, and a reader whose
 * project names another reads the events table for all of history instead.
 *
 * ## Erased with the person
 *
 * Its rows are the events', `person_id` and all: an erasure hides and deletes
 * them the same way, and nothing needs checking again after one.
 */

import {
	type TableOptions,
	eventsStart,
	freshRevenueEvents,
	type KeyShard,
	MAX_WHOLE_ROWS,
	type QueryEngine,
	type TimeWindow,
} from "@plovent/query";
import { type FirstsRecord, toFirstsRecord } from "./firsts.ts";
import type { Coverage } from "./reconcile.ts";

const HOUR_MS = 3_600_000;

/** One row as the `person_event_revenue` stream receives it: an event's, as the first-seen table's. */
export type RevenueRecord = FirstsRecord;

export interface RevenueStream {
	send(records: RevenueRecord[]): Promise<void>;
}

export interface RevenueState {
	/** The first hour anything arrived in: nothing arrived before it. */
	since: number;
	/** Every hour of arrivals before this has had its revenue events written. */
	written_to: number;
	checked_at: number;
	/** The revenue events' names it was written for, sorted. */
	names: string[];
}

/** Where the ledger is kept: `RollupDO` in a deployment, `MemoryRevenueStore` in the tests. */
export interface RevenueStore {
	revenueState(): Promise<RevenueState | null>;
	/** Starts again from the first hour, for these names: every hour unwritten and unchecked. */
	resetRevenue(names: readonly string[], now: number): Promise<void>;
	/** Hours whose rows were sent: to be checked once they have landed. */
	recordRevenueWritten(
		range: { from: number; to: number },
		since: number,
		names: readonly string[],
		now: number,
	): Promise<RevenueState>;
	/** Hours due a check, oldest first: written before `landed_before`, and not yet found whole. */
	revenueDue(landed_before: number, limit: number): Promise<number[]>;
	/** What a check found: hours found whole, and hours sent more, to check again. */
	recordRevenueChecked(whole: number[], mended: number[], now: number): Promise<void>;
	/** How far the table answers, and for which names. */
	revenueCover(): Promise<Coverage>;
}

export interface RevenueOptions {
	/** How long after an hour ends before its rows are written. */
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

export interface RevenueReport {
	written_to: number | null;
	hours_written: number;
	rows_written: number;
	hours_checked: number;
	hours_mended: number;
	rows_mended: number;
	/** Whether the names changed, and the ledger started again from the first hour. */
	restarted: boolean;
	queries: number;
}

const DEFAULTS = {
	settle_ms: 15 * 60_000,
	landed_ms: 15 * 60_000,
	hours_per_query: 24,
	max_hours: 7 * 24,
	max_checks: 48,
};

/** As the first-seen table's: well under Pipelines' 5 MB a request. */
const MAX_CHUNK_BYTES = 4_000_000;
const MAX_CHUNK_RECORDS = 5_000;

const floorHour = (at: number) => Math.floor(at / HOUR_MS) * HOUR_MS;

/** R2 SQL writes `2026-09-25T12:00:00.000000Z`, DuckDB `2026-09-25 12:00:00`. */
function epoch(value: unknown): number {
	if (typeof value === "number") return value;
	if (value instanceof Date) return value.getTime();
	const text = String(value);
	const at = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(" ", "T")}Z`);
	if (Number.isNaN(at)) throw new Error(`revenue: not a time: ${text.slice(0, 40)}`);
	return at;
}

/** Sends in chunks a request can carry, one after another. */
async function send(stream: RevenueStream, records: RevenueRecord[]): Promise<void> {
	let chunk: RevenueRecord[] = [];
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

/** The sixteen ranges of `person_key` by its first hex digit. */
const SHARDS: KeyShard[] = [..."0123456789abcdef"].map((digit) => ({
	from: digit,
	to: String.fromCharCode(digit.charCodeAt(0) + 1),
}));

/** What an ask found and sent. */
interface Asked {
	rows: number;
	hours: Set<number>;
	/** Whether every missing row came back: false when an answer was full. */
	complete: boolean;
}

/**
 * Finds the revenue events of some hours of arrival the table lacks, and
 * sends them. Null, having sent nothing, when there are more than one answer
 * holds and the hours can be split; a single hour is asked a sixteenth of
 * its people at a time instead.
 */
async function ask(
	engine: QueryEngine,
	stream: RevenueStream,
	window: TimeWindow,
	names: readonly string[],
	report: RevenueReport,
	build: TableOptions | undefined,
): Promise<Asked | null> {
	const asked: Asked = { rows: 0, hours: new Set(), complete: true };
	const take = async (rows: Array<Record<string, unknown>>) => {
		if (rows.length === 0) return;
		for (const row of rows) asked.hours.add(floorHour(epoch(toFirstsRecord(row).ingested_at)));
		await send(stream, rows);
		asked.rows += rows.length;
	};
	report.queries++;
	const whole = (await engine.run(freshRevenueEvents(window, names, build))).rows;
	if (whole.length < MAX_WHOLE_ROWS) {
		await take(whole);
		return asked;
	}
	if (window.to.getTime() - window.from.getTime() > HOUR_MS) return null;
	for (const shard of SHARDS) {
		report.queries++;
		const part = (await engine.run(freshRevenueEvents(window, names, build, shard))).rows;
		if (part.length >= MAX_WHOLE_ROWS) asked.complete = false;
		await take(part);
	}
	return asked;
}

/** Whether every one of `names` is among `held`. */
const holds = (held: readonly string[], names: readonly string[]) =>
	names.every((name) => held.includes(name));

/**
 * Writes the hours that have settled and not been written, then checks the
 * hours whose rows have landed, sending what is missing, for the revenue
 * events `names`. Safe to run more often than there is work for; does
 * nothing for no names.
 */
export async function maintainRevenueEvents(
	engine: QueryEngine,
	store: RevenueStore,
	stream: RevenueStream,
	given: readonly string[],
	options: RevenueOptions = {},
): Promise<RevenueReport> {
	const now = options.now?.() ?? Date.now();
	const names = [...new Set(given)].sort();
	const report: RevenueReport = {
		written_to: null,
		hours_written: 0,
		rows_written: 0,
		hours_checked: 0,
		hours_mended: 0,
		rows_mended: 0,
		restarted: false,
		queries: 0,
	};
	if (names.length === 0) return report;
	const settle = options.settle_ms ?? DEFAULTS.settle_ms;
	const perQuery = (options.hours_per_query ?? DEFAULTS.hours_per_query) * HOUR_MS;

	// A name it was not written for: its history is written from the first hour.
	let state = await store.revenueState();
	if (state && !holds(state.names, names)) {
		await store.resetRevenue(names, now);
		state = await store.revenueState();
		report.restarted = true;
	}

	// 1. Write.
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
			const asked = await ask(
				engine,
				stream,
				{ from: new Date(from), to: new Date(from + span) },
				names,
				report,
				options.build,
			);
			if (!asked) {
				span = Math.max(HOUR_MS, floorHour(span / 2));
				continue;
			}
			state = await store.recordRevenueWritten({ from, to: from + span }, since, names, now);
			report.hours_written += span / HOUR_MS;
			report.rows_written += asked.rows;
			from += span;
			break;
		}
	}
	report.written_to = state?.written_to ?? null;

	// 2. Check, in runs of consecutive hours: one ask a run, if it fits.
	const due = await store.revenueDue(
		now - (options.landed_ms ?? DEFAULTS.landed_ms),
		options.max_checks ?? DEFAULTS.max_checks,
	);
	for (const run of runsOf(due, perQuery / HOUR_MS)) {
		await check(run, engine, store, stream, names, report, now, options.build);
	}
	return report;
}

/** Checks a run of hours; a run whose answer is full, an hour at a time. */
async function check(
	run: number[],
	engine: QueryEngine,
	store: RevenueStore,
	stream: RevenueStream,
	names: readonly string[],
	report: RevenueReport,
	now: number,
	build: TableOptions | undefined,
): Promise<void> {
	const window = {
		from: new Date(run[0] as number),
		to: new Date((run.at(-1) as number) + HOUR_MS),
	};
	const asked = await ask(engine, stream, window, names, report, build);
	if (!asked) {
		for (const hour of run) await check([hour], engine, store, stream, names, report, now, build);
		return;
	}
	const mended = asked.complete ? run.filter((hour) => asked.hours.has(hour)) : run;
	const whole = asked.complete ? run.filter((hour) => !asked.hours.has(hour)) : [];
	await store.recordRevenueChecked(whole, mended, now);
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
 * The revenue table's coverage, from the ledger: up to the first hour not
 * yet found whole, for the names it was written for. A person's revenue
 * reads all of history, so the table answers it only that far, and the
 * events that arrived since answer the rest (`up_to`).
 */
export function revenueCoverageOf(
	state: RevenueState | null,
	firstUnchecked: number | null,
): Coverage {
	if (!state) return { covered: false, reason: "the revenue table has not been written yet" };
	const limit = Math.min(firstUnchecked ?? Number.POSITIVE_INFINITY, state.written_to);
	if (limit > state.since) return { covered: false, up_to: limit, names: [...state.names] };
	return {
		covered: false,
		reason:
			firstUnchecked !== null && firstUnchecked < state.written_to
				? `the revenue table is not yet checked against the events table for arrivals at ${new Date(firstUnchecked).toISOString()}`
				: "the revenue table holds no checked hour yet",
	};
}

/** The ledger in memory, for the tests. */
export class MemoryRevenueStore implements RevenueStore {
	state: RevenueState | null = null;
	/** Hour to when its rows were last sent. */
	readonly written = new Map<number, number>();
	readonly whole = new Set<number>();

	async revenueState(): Promise<RevenueState | null> {
		return this.state;
	}

	async resetRevenue(names: readonly string[], now: number): Promise<void> {
		this.written.clear();
		this.whole.clear();
		if (this.state) {
			this.state = {
				...this.state,
				written_to: this.state.since,
				checked_at: now,
				names: [...names].sort(),
			};
		}
	}

	async recordRevenueWritten(
		range: { from: number; to: number },
		since: number,
		names: readonly string[],
		now: number,
	): Promise<RevenueState> {
		for (let hour = range.from; hour < range.to; hour += HOUR_MS) {
			this.written.set(hour, now);
			this.whole.delete(hour);
		}
		this.state = {
			since: this.state?.since ?? since,
			written_to: Math.max(this.state?.written_to ?? range.to, range.to),
			checked_at: now,
			names: [...names].sort(),
		};
		return this.state;
	}

	async revenueDue(landedBefore: number, limit: number): Promise<number[]> {
		return [...this.written]
			.filter(([hour, at]) => !this.whole.has(hour) && at <= landedBefore)
			.map(([hour]) => hour)
			.sort((a, b) => a - b)
			.slice(0, limit);
	}

	async recordRevenueChecked(whole: number[], mended: number[], now: number): Promise<void> {
		for (const hour of whole) this.whole.add(hour);
		for (const hour of mended) {
			this.whole.delete(hour);
			this.written.set(hour, now);
		}
		if (this.state) this.state = { ...this.state, checked_at: now };
	}

	async revenueCover(): Promise<Coverage> {
		const unchecked = [...this.written.keys()]
			.filter((hour) => !this.whole.has(hour))
			.sort((a, b) => a - b);
		return revenueCoverageOf(this.state, unchecked[0] ?? null);
	}
}
