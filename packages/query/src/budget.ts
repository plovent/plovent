/**
 * What a query will read, before it is run.
 *
 * R2 SQL bills the compressed bytes it reads from R2, and refuses a query up
 * front whose estimated scan is too large for it. Both make the size of a
 * query something to know before asking it: a dashboard that would read a
 * hundred gigabytes should be told so, not discover it in a bill.
 *
 * The estimate is column bytes per event times events in the window. Column
 * pruning is the whole game — identifiers are two thirds of the table and no
 * dashboard query reads `event_id` — so the columns a query reads decide its
 * cost far more than the window does.
 */

import type { QueryPlan, TimeWindow } from "./types.ts";

/**
 * Compressed bytes per event, per column, measured with DuckDB from
 * `query-lab`'s dataset: 1,005,265 events in 96.63 MB of zstd Parquet, day
 * partitioned, UUIDv7 ids, a ~400-byte property bag. Re-measure with
 * `./query-lab/run.sh`; a real table's mix will differ, which is why
 * `estimateScan` takes these rather than assuming them.
 */
export const MEASURED_COLUMN_BYTES: Readonly<Record<string, number>> = {
	event_id: 17.195,
	person_id: 15.404,
	properties: 12.372,
	session_id: 9.19,
	window_id: 9.189,
	distinct_id: 8.604,
	person_key: 7.928,
	timestamp: 4.769,
	ingested_at: 4.455,
	__ingest_ts: 4.455,
	person_properties: 0.775,
	url: 0.402,
	pathname: 0.4,
	country: 0.381,
	event: 0.294,
	referrer: 0.14,
	person_mode: 0.132,
	host: 0.007,
	project_id: 0.007,
	lib_version: 0.007,
	lib: 0.006,
	groups: 0.006,
	region: 0.003,
	decision_id: 0.003,
	sample_interval: 0.01,
	elements_chain: 0.003,
	city: 0.003,
	// Not in `query-lab`'s dataset. A handful of values each, as `country` has,
	// so as `country` until measured there: the test deployment's, with one
	// browser and one OS, stored 0.03.
	browser: 0.381,
	os: 0.381,
	device_type: 0.381,
	referring_domain: 0.381,
	utm_source: 0.381,
	utm_medium: 0.381,
	utm_campaign: 0.381,
	utm_term: 0.381,
	utm_content: 0.381,
};

/**
 * The same, for `person_event_daily`, and still **per event of the source
 * table** so that both sources scale on one number — `events_per_day` — and
 * the two estimates can be compared directly.
 *
 * That makes these the most traffic-dependent numbers in this file. A rollup
 * row covers one person, one day, one event name and one hour of arrival, so
 * how many events it covers is how densely that product's users are active;
 * `query-lab`'s seed spreads a person's events across the window instead of
 * clustering them into sessions, so its 1.04 events per rollup row is a
 * pessimistic floor for rows the backfill builds. Rows built at ingest are one
 * per request, not per hour, and have not been measured at volume.
 * `query-lab/ROLLUP.md` measures the sensitivity to density rather than leaving
 * it to be guessed.
 */
export const MEASURED_ROLLUP_COLUMN_BYTES: Readonly<Record<string, number>> = {
	person_key: 8.337,
	first_ts: 3.674,
	last_ts: 3.673,
	event: 0.295,
	events: 0.038,
	slice: 0.025,
	day: 0.007,
	project_id: 0.007,
	__ingest_ts: 0.006,
};

/** A column this table has never seen. Costed as the widest one measured. */
const UNKNOWN_COLUMN_BYTES = Math.max(...Object.values(MEASURED_COLUMN_BYTES));

function bytesFor(source: QueryPlan["source"]): Readonly<Record<string, number>> {
	return source === "rollup" ? MEASURED_ROLLUP_COLUMN_BYTES : MEASURED_COLUMN_BYTES;
}

/** Bytes per event of every column together, for what a query does not prune. */
export const WHOLE_ROW_BYTES = Object.values(MEASURED_COLUMN_BYTES).reduce((a, b) => a + b, 0);

/** The same for the rollup: what a reader pays that does not prune. */
export const WHOLE_ROLLUP_ROW_BYTES = Object.values(MEASURED_ROLLUP_COLUMN_BYTES).reduce(
	(a, b) => a + b,
	0,
);

/** R2 SQL's floor: "Minimum per query: 10 MB". */
export const MIN_BILLED_BYTES = 10 * 1000 * 1000;

/** R2 SQL's price, $2.50 per TB scanned, with 10 GB a month included. */
export const PRICE_PER_BYTE = 2.5 / 1e12;
export const INCLUDED_BYTES_PER_MONTH = 10 * 1e9;

export interface ScanInput {
	plan: QueryPlan;
	window: TimeWindow;
	/** Events a day in the table — the whole table's, not this query's. */
	events_per_day: number;
	/** Rows in the tables a query reads whole, such as `person_overrides`. */
	rows_in?: Readonly<Record<string, number>>;
	column_bytes?: Readonly<Record<string, number>>;
}

export interface ScanEstimate {
	/** Bytes the query reads. */
	bytes: number;
	/** Bytes it is billed for, which is never under the minimum. */
	billed_bytes: number;
	/** Dollars, once the monthly allowance is spent. */
	cost_usd: number;
	/** What the same query would read without column pruning. */
	whole_table_bytes: number;
}

/** Bytes per row of a table read whole. Both are narrow; measured as above. */
const SIDE_TABLE_BYTES: Readonly<Record<string, number>> = {
	person_overrides: 90,
	persons: 120,
};

export function estimateScan(input: ScanInput): ScanEstimate {
	// Which table the plan reads decides what its columns cost: the rollup's
	// `person_key` and the events table's are the same column name over very
	// different numbers of rows.
	const columns = input.column_bytes ?? bytesFor(input.plan.source);
	const days = Math.max(0, input.window.to.getTime() - input.window.from.getTime()) / 86_400_000;
	const events = days * input.events_per_day;

	const perEvent = input.plan.reads.reduce(
		(total, column) => total + (columns[column] ?? UNKNOWN_COLUMN_BYTES),
		0,
	);
	// The side tables read whole, and the overrides however a plan bounds them:
	// this cannot price a bound, so prices them whole.
	const sides = new Set(input.plan.tables);
	if (input.plan.scans?.some((scan) => scan.table === "person_overrides")) {
		sides.add("person_overrides");
	}
	const side = [...sides].reduce(
		(total, table) => total + (SIDE_TABLE_BYTES[table] ?? 0) * (input.rows_in?.[table] ?? 0),
		0,
	);

	const bytes = events * perEvent + side;
	const billed = Math.max(bytes, MIN_BILLED_BYTES);
	return {
		bytes,
		billed_bytes: billed,
		cost_usd: billed * PRICE_PER_BYTE,
		whole_table_bytes:
			events * (input.plan.source === "rollup" ? WHOLE_ROLLUP_ROW_BYTES : WHOLE_ROW_BYTES) + side,
	};
}

/**
 * Whether a query is worth running, given what a deployment will pay for one.
 * A dashboard asks this before asking R2 SQL, which would otherwise refuse a
 * large query itself — later, and without saying what to change.
 */
export function withinBudget(estimate: ScanEstimate, budget_bytes: number): boolean {
	return estimate.bytes <= budget_bytes;
}
