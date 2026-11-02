/**
 * The job that fills `person_event_daily`.
 *
 * It walks the events table along `__ingest_ts` — the partition key — a slice
 * at a time, groups each slice to one row per project, day, person and event
 * name, and appends the result to the rollup stream. A watermark records how
 * far it has got, so consecutive runs consume disjoint slices and every event
 * is counted exactly once.
 *
 * Everything here is deliberately free of the Workers runtime: it takes a
 * `QueryEngine`, a stream and a cursor, so the whole loop can be tested
 * against DuckDB and an array. `do.ts` supplies the durable cursor and
 * `scheduled.ts` the cron entrypoint.
 *
 * ## The three constraints that shape it
 *
 * **R2 SQL returned at most 10,000 rows**, has no `OFFSET`, and ordered only
 * on partition keys — so there was no way to page through a large answer. (By
 * 2026-09-26 the cap was gone and `ORDER BY` took any column:
 * `research/r2-sql-limits-2026-09-26.md`. The halving below still guards a
 * Worker's memory.) A slice
 * that comes back exactly full has probably been truncated, and a truncated
 * answer written to the rollup is silent, permanent under-counting. So the job
 * treats a full result as a failure of that slice, halves it, and asks again.
 * That is the only lever available, and it is why the job slices by time at
 * all rather than reading a day.
 *
 * **A partition is still being written for a while after the events in it
 * happened.** Pipelines rolls on an interval and commits after that, so a
 * slice read too eagerly is read short — and the watermark would move past
 * events that had not arrived yet. `settle_ms` holds the job back from the
 * present by more than a roll interval, and is the single most important knob
 * here: too small and events are silently dropped from the rollup, too large
 * and dashboards lag.
 *
 * **Sends are at-least-once.** If a slice's rows fail partway, the watermark
 * does not move and the retry writes the landed rows again. Each row carries
 * the hour its events arrived in as its `slice`, which makes a duplicate an
 * exact copy rather than a new contribution; see `ROLLUP_SCHEMA`.
 *
 * ## What it can keep up with, measured
 *
 * One query returns at most 10,000 rows, and the job will split a slice at
 * most sixteen ways, so **a slice may hold at most ~160,000 rolled-up rows**.
 * How many events that is depends on how many distinct people send them:
 * measured on a real deployment, 90,000 events in 30 seconds came from 4,675
 * people and rolled up to roughly 28,000 rows.
 *
 * At 100M events a month — 38 events a second — a five-minute slice holds
 * about 11,000 events from a couple of thousand people, which is a few
 * thousand rows and needs no splitting at all. The design is comfortable
 * there.
 *
 * It is not comfortable at 3,000 events a second. A burst like that produces
 * slices this job cannot read in sixteen queries, and it falls behind rather
 * than catching up. If that is the shape of the traffic, aggregation belongs
 * at ingest — where the Worker already holds a batch and rollup rows are
 * additive — rather than in a job reading back through R2 SQL.
 */

import {
	aggregateSlice,
	type TableOptions,
	type KeyShard,
	MAX_LIMIT,
	type QueryEngine,
} from "@plovent/query";

/** One row as the `person_event_daily` stream receives it. Timestamps RFC 3339. */
export interface RollupRecord extends Record<string, unknown> {
	project_id: string;
	day: string;
	person_key: string;
	event: string;
	events: number;
	first_ts: string;
	last_ts: string;
	slice: string;
	/**
	 * How many people its person stands for, sampled past a budget: the least
	 * `sample_interval` of its events, null for 1. `events` is weighted.
	 */
	sample_interval: number | null;
}

export interface RollupStream {
	send(records: RollupRecord[]): Promise<void>;
}

/** Where the job has got to. Durable, and read-modify-written by one runner. */
export interface RollupCursor {
	/** The `__ingest_ts` every earlier slice has been rolled up below. */
	read(): Promise<number>;
	/** Called only after a slice's rows have all landed. */
	advance(to: number): Promise<void>;
}

/**
 * The most rows one answer is asked for: `aggregateSlice`'s `LIMIT`. A result
 * of exactly this many rows is assumed truncated — it may not be, but writing
 * a truncated slice under-counts permanently, while re-reading a whole one
 * costs a query.
 */
const MAX_ROWS = MAX_LIMIT;

/** The alphabet `person_key` is written in, and therefore splits along. */
const HEX = "0123456789abcdef";

/**
 * How many characters of `person_key` the job may split on: **one**, so at
 * most sixteen queries for a slice.
 *
 * Two characters was tried against a real deployment and is worse than
 * useless. Splitting 256 ways made R2 SQL answer `Too many requests`, and
 * because a failed slice does not advance the watermark, the next tick tried
 * the same 256 queries a minute later — a stampede that never finishes. It
 * would not have been affordable if it had: R2 SQL bills a 10 MB minimum per
 * query, so 256 queries to aggregate 30 seconds of events is 2.5 GB billed for
 * about 90,000 events.
 *
 * So sixteen is the ceiling, and a slice too dense for that is reported as
 * `too_dense` rather than attacked. That is an operational signal with a
 * meaning: **events are arriving faster than this job can aggregate them.**
 * The lever is `min_slice_ms`, and past a point there is no lever — see the
 * capacity note on `runRollup`.
 */
const MAX_SHARD_DEPTH = 1;

/**
 * The sixteen sub-ranges of a key prefix, as bounds.
 *
 * The upper bound is the prefix with its last character incremented, which
 * works because every character after `f` in ASCII sorts above every hex
 * digit: the range `["9", ":")` holds exactly the keys beginning `9`, and
 * `["f", "g")` exactly those beginning `f`.
 */
function shardsOf(prefix: string): KeyShard[] {
	return [...HEX].map((digit) => {
		const from = prefix + digit;
		const to = from.slice(0, -1) + String.fromCharCode(from.charCodeAt(from.length - 1) + 1);
		return { from, to };
	});
}

export interface RollupOptions {
	/**
	 * How much of the ingest timeline one slice covers. Five minutes matches
	 * the roll interval, and at any volume where a five-minute slice exceeds
	 * 10,000 rolled-up rows the job halves it on the spot.
	 */
	slice_ms?: number;
	/**
	 * How far behind the present to stay. A slice may only be read once its
	 * partitions are certainly complete: Pipelines rolls every 300 s and
	 * commits after that, so anything under about ten minutes risks reading a
	 * slice short and then moving the watermark past it.
	 */
	settle_ms?: number;
	/**
	 * How narrow a slice may get before the job gives up on it. A slice this
	 * small that still returns 10,000 rows is a real problem — a single minute
	 * with that many distinct person-event pairs — and silently skipping it
	 * would be worse than stopping.
	 */
	min_slice_ms?: number;
	/** Slices per run. A run that stops early resumes at the next tick. */
	max_slices?: number;
	/** How long one run may take before it stops and leaves the rest. */
	budget_ms?: number;
}

const DEFAULTS = {
	slice_ms: 5 * 60_000,
	settle_ms: 15 * 60_000,
	min_slice_ms: 30_000,
	max_slices: 12,
	budget_ms: 20_000,
} satisfies Required<RollupOptions>;

export interface RollupDeps {
	engine: QueryEngine;
	stream: RollupStream;
	cursor: RollupCursor;
	now: () => number;
	/** Passed to the plan builder, for the catalog and dialect. */
	build?: TableOptions;
	options?: RollupOptions;
}

export interface RollupReport {
	/** Slices read and sent. */
	slices: number;
	rows: number;
	events: number;
	/** Where the watermark ended up. */
	watermark: number;
	/** Slices that came back full and had to be narrowed. */
	narrowed: number;
	/** Why the run stopped, which is how an operator tells healthy from stuck. */
	stopped: "caught_up" | "budget" | "max_slices" | "too_dense";
}

/**
 * Rolls up as much as it can, and says where it got to.
 *
 * Never throws for an empty slice or for being caught up — those are the
 * normal states. A query or send that fails does throw, leaving the watermark
 * where it was so the next run repeats the slice.
 */
export async function runRollup(deps: RollupDeps): Promise<RollupReport> {
	const options = { ...DEFAULTS, ...deps.options };
	const started = deps.now();

	let watermark = await deps.cursor.read();
	const report: RollupReport = {
		slices: 0,
		rows: 0,
		events: 0,
		watermark,
		narrowed: 0,
		stopped: "caught_up",
	};

	for (let slice = 0; slice < options.max_slices; slice++) {
		// Never read into the window that is still being written.
		const ceiling = deps.now() - options.settle_ms;
		if (watermark >= ceiling) {
			report.stopped = "caught_up";
			break;
		}
		if (deps.now() - started > options.budget_ms) {
			report.stopped = "budget";
			break;
		}

		let width = Math.min(options.slice_ms, ceiling - watermark);
		let rows: Array<Record<string, unknown>> | null = null;

		// Narrow by time until the answer fits, then by key.
		for (;;) {
			const window = { from: new Date(watermark), to: new Date(watermark + width) };
			const result = await deps.engine.run(aggregateSlice(window, deps.build));
			if (result.rows.length < MAX_ROWS) {
				rows = result.rows;
				break;
			}
			if (width > options.min_slice_ms) {
				width = Math.max(options.min_slice_ms, Math.floor(width / 2));
				report.narrowed++;
				continue;
			}
			// As narrow in time as the job will go, and still truncated. Split
			// the same window by `person_key` instead — the rows are disjoint
			// either way, so reading them in pieces reads them all exactly once.
			const sharded = await byKey(deps, window, "", report);
			if (!sharded) {
				// Stopping is the right answer: writing a truncated slice would
				// under-count for ever, and moving past it would lose the events.
				report.stopped = "too_dense";
				report.watermark = watermark;
				return report;
			}
			rows = sharded;
			break;
		}

		const records = rows.map((row) => toRollupRecord(row));
		if (records.length > 0) await deps.stream.send(records);

		watermark += width;
		await deps.cursor.advance(watermark);

		report.slices++;
		report.rows += records.length;
		report.events += records.reduce((total, record) => total + record.events, 0);
		report.watermark = watermark;
	}

	if (report.slices >= options.max_slices) report.stopped = "max_slices";
	return report;
}

/**
 * One window read in sixteen pieces by `person_key`, recursing on any piece
 * that is itself too big. `null` when even the finest split will not fit,
 * which the caller turns into a refusal rather than a partial answer.
 *
 * Every shard is a separate query, and R2 SQL bills a 10 MB minimum per
 * query — so splitting is not free, and the job splits only when it must.
 */
async function byKey(
	deps: RollupDeps,
	window: { from: Date; to: Date },
	prefix: string,
	report: RollupReport,
): Promise<Array<Record<string, unknown>> | null> {
	if (prefix.length >= MAX_SHARD_DEPTH) return null;

	const collected: Array<Record<string, unknown>> = [];
	for (const shard of shardsOf(prefix)) {
		const result = await deps.engine.run(aggregateSlice(window, deps.build, shard));
		report.narrowed++;
		if (result.rows.length < MAX_ROWS) {
			collected.push(...result.rows);
			continue;
		}
		const deeper = await byKey(deps, window, shard.from, report);
		if (!deeper) return null;
		collected.push(...deeper);
	}
	return collected;
}

/**
 * A row as the engine returns it, as the stream wants it.
 *
 * Timestamps go as RFC 3339 for the same reason the events sink sends them
 * that way: a `timestamp` column accepts a number too, but reads it as
 * seconds, milliseconds or microseconds depending on magnitude, and that is
 * not a guess worth taking on the columns every query sorts and groups by.
 */
/**
 * A row of `aggregateSlice`, as the stream takes it. Its `slice` is the hour
 * its events arrived in, which the query grouped by — not the range of
 * `__ingest_ts` the job happened to read it in, which says nothing a reader or
 * reconciliation can use.
 */
export function toRollupRecord(row: Record<string, unknown>): RollupRecord {
	return {
		project_id: String(row.project_id ?? ""),
		day: rfc3339(row.day),
		person_key: String(row.person_key ?? ""),
		event: String(row.event ?? ""),
		events: Number(row.events ?? 0),
		first_ts: rfc3339(row.first_ts),
		last_ts: rfc3339(row.last_ts),
		slice: rfc3339(row.arrived),
		sample_interval: weightOf(row.sample_interval),
	};
}

/** A row's `sample_interval` as the stream takes it: a whole number, or null for 1. */
export function weightOf(value: unknown): number | null {
	return value === null || value === undefined ? null : Number(value);
}

/**
 * Whatever the engine gave back, as RFC 3339. R2 SQL returns a timestamp as a
 * string and DuckDB as `YYYY-MM-DD HH:MM:SS`; neither is guaranteed to carry a
 * zone, and both mean UTC.
 */
function rfc3339(value: unknown): string {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "number") return new Date(value).toISOString();
	const text = String(value ?? "");
	if (text === "") return new Date(0).toISOString();
	const iso = text.includes("T") ? text : text.replace(" ", "T");
	const zoned = /[Zz]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`;
	const parsed = Date.parse(zoned);
	return Number.isNaN(parsed) ? text : new Date(parsed).toISOString();
}
