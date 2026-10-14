/**
 * Where the tables live, and how a query is told which of them to read.
 *
 * Its own module so every builder — `trends.ts`, `funnels.ts`, `retention.ts`,
 * `rollup.ts`, `discovery.ts` — can have it without importing another.
 */

import {
	CONSOLE_LOGS_TABLE,
	COUNTS_TABLE,
	EVENTS_NAMESPACE,
	EVENTS_TABLE,
	FIRSTS_TABLE,
	REVENUE_EVENTS_TABLE,
	GROUPS_TABLE,
	PERSON_DISTINCT_IDS_TABLE,
	PERSON_OVERRIDES_TABLE,
	PERSONS_TABLE,
	HEATMAPS_TABLE,
	LOG_ATTRIBUTES_TABLE,
	LOGS_TABLE,
	METRIC_ATTRIBUTES_TABLE,
	METRICS_TABLE,
	RECORDINGS_TABLE,
	ROLLUP_TABLE,
	SPANS_TABLE,
} from "@plovent/schema";
import type { Catalog, TableOptions, TimeWindow } from "./types.ts";

/**
 * Where the tables live under R2 Data Catalog.
 *
 * Built from `packages/schema`'s names rather than written out, because these
 * have to be the names `infra/provision.sh` created — it generates the sinks
 * from the same constants. Spelled by hand, they said `default.events` while
 * provisioning made `plovent.events`, and every query against a real
 * deployment answered `iceberg table not found`. Nothing caught it: the tests
 * all use `LOCAL_CATALOG` against DuckDB views, where the namespace does not
 * exist at all.
 */
export const DEFAULT_CATALOG: Catalog = {
	events: `${EVENTS_NAMESPACE}.${EVENTS_TABLE}`,
	person_overrides: `${EVENTS_NAMESPACE}.${PERSON_OVERRIDES_TABLE}`,
	persons: `${EVENTS_NAMESPACE}.${PERSONS_TABLE}`,
	person_distinct_ids: `${EVENTS_NAMESPACE}.${PERSON_DISTINCT_IDS_TABLE}`,
	groups: `${EVENTS_NAMESPACE}.${GROUPS_TABLE}`,
	rollup: `${EVENTS_NAMESPACE}.${ROLLUP_TABLE}`,
	counts: `${EVENTS_NAMESPACE}.${COUNTS_TABLE}`,
	firsts: `${EVENTS_NAMESPACE}.${FIRSTS_TABLE}`,
	revenue_events: `${EVENTS_NAMESPACE}.${REVENUE_EVENTS_TABLE}`,
	recordings: `${EVENTS_NAMESPACE}.${RECORDINGS_TABLE}`,
	console_logs: `${EVENTS_NAMESPACE}.${CONSOLE_LOGS_TABLE}`,
	heatmaps: `${EVENTS_NAMESPACE}.${HEATMAPS_TABLE}`,
	logs: `${EVENTS_NAMESPACE}.${LOGS_TABLE}`,
	log_attributes: `${EVENTS_NAMESPACE}.${LOG_ATTRIBUTES_TABLE}`,
	metrics: `${EVENTS_NAMESPACE}.${METRICS_TABLE}`,
	metric_attributes: `${EVENTS_NAMESPACE}.${METRIC_ATTRIBUTES_TABLE}`,
	spans: `${EVENTS_NAMESPACE}.${SPANS_TABLE}`,
};

/** What DuckDB is given locally: the views `query-lab/run.sh` creates. */
export const LOCAL_CATALOG: Catalog = {
	events: "events",
	person_overrides: "person_overrides",
	persons: "persons",
	person_distinct_ids: "person_distinct_ids",
	groups: "groups",
	rollup: "person_event_daily",
	counts: "event_counts_15m",
	firsts: "person_event_first",
	revenue_events: "person_event_revenue",
	recordings: "session_replay_events",
	console_logs: "console_logs",
	heatmaps: "heatmaps",
	logs: "logs",
	log_attributes: "log_attributes",
	metrics: "metrics",
	metric_attributes: "metric_attributes",
	spans: "spans",
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** An hour of ingestion lag on the raw table. See `BuildOptions.lag_ms`. */
export const RAW_LAG_MS = 60 * 60 * 1000;

/**
 * How far after its arrival an event may be dated: ingest keeps a time up to
 * 23 hours ahead (`FUTURE_CUTOFF_MS` in `@plovent/wire-posthog`). So a
 * window's events may have arrived that much, and its lag, before it began,
 * and every read of a window reaches back as far: an event counts by when it
 * is dated, however early it arrived.
 */
export const DATED_AHEAD_MS = 23 * 60 * 60 * 1000;

/**
 * How far `__ingest_ts`, Pipelines' clock, may trail `ingested_at`, the
 * Worker's: a batch reaches Pipelines within seconds, from another host.
 */
export const ARRIVAL_SKEW_MS = 5 * 60_000;

/**
 * An event is late when it arrived more than this after it happened. A
 * question reads what arrived within its lag on `__ingest_ts`; an event past
 * that arrived, on `ingested_at`'s clock, more than the lag less the skew
 * after it happened. The late index keeps the hours such events arrived in
 * (`late.ts` in `@plovent/rollup`).
 */
export const LATE_MS = RAW_LAG_MS - ARRIVAL_SKEW_MS;

/**
 * How far after the events it covers a rollup row may be written. A day's rows
 * are produced once that day's ingest partitions are complete, and a late
 * arrival adds a row later still; two days is generous for a job that runs
 * hourly, and costs two partitions a side.
 */
export const ROLLUP_LAG_MS = 2 * DAY_MS;

/** Whether a window can be answered from a table whose finest grain is a day. */
export function isDayAligned(window: { from: Date; to: Date }): boolean {
	return window.from.getTime() % DAY_MS === 0 && window.to.getTime() % DAY_MS === 0;
}

/**
 * Whether the rollup can answer a window: it must start on a UTC day, its
 * rows' grain. It may end anywhere, since what the rollup holds of a last,
 * partial day is split off by arrival (`rolledRows`).
 */
export function startsOnDay(window: { from: Date }): boolean {
	return window.from.getTime() % DAY_MS === 0;
}

export function catalogOf(given: TableOptions = {}): Catalog {
	return given.catalog ?? DEFAULT_CATALOG;
}

/**
 * How finely a query's window is allowed to be stated. Five minutes, matching
 * the sink's roll interval.
 *
 * This exists so that asking the same question twice produces the same SQL.
 * A window built from `new Date()` carries milliseconds, so "the last seven
 * days" asked twice a second apart generates two different queries — and a
 * result cache keyed on the query never hits. Rounding down to the roll
 * interval makes the key stable for five minutes at a time.
 *
 * It costs nothing in accuracy, because it is not a rounding of the answer: a
 * quantized query genuinely asks for the quantized window, and events newer
 * than the last roll are not in the table to be counted anyway. Asking to the
 * millisecond is false precision over data that lands in five-minute batches.
 */
export const QUANTIZE_MS = 5 * 60_000;

/**
 * The window a query will actually ask for. Both ends floor to the grain, so
 * the window only ever narrows — a query never claims to cover time it has
 * not. Pass `quantize_ms: 0` to ask for exactly what was given, which the
 * rollup job does because its slices must tile the timeline exactly.
 */
export function quantizeWindow(window: TimeWindow, given: TableOptions = {}): TimeWindow {
	const grain = given.quantize_ms ?? QUANTIZE_MS;
	if (grain <= 0) return window;
	const floor = (at: Date) => new Date(Math.floor(at.getTime() / grain) * grain);
	return { from: floor(window.from), to: floor(window.to) };
}
