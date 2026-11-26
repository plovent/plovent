/**
 * The pre-aggregated table, `person_event_daily`: the rows its readers take,
 * the query the rollup job builds it with, and the queries reconciliation
 * checks it with.
 *
 * It holds one row per project, UTC day, person and event name — how many
 * times, and when first and last; and how many people its person stands for,
 * sampled past a budget (`sample_interval`, the least of its events'), the
 * count weighted already: each event as many as it stands for (`weight` in
 * `common.ts`). Every query here that builds or checks it weighs them so. `trends.ts` and `retention.ts` answer from
 * it whatever needs nothing finer: a trend's `total`, `dau`, active and
 * per-person maths, and recurring retention, with no filter or breakdown, in
 * UTC, by the day or longer. A funnel never can: PostHog's definition needs
 * every event's time, and a row keeps only the first and last of a day.
 *
 * ## Why bother, when raw events were affordable
 *
 * Because affordable and fast are different questions. A 90-day funnel was
 * measured, over local Parquet, at 20.33 MB per million events in the window, which at 100M
 * events a month is ~6 GB and a several-second wait.
 *
 * What the rollup then saves, measured rather than hoped for
 * (DESIGN.md §5, third result): **25x on a trend**, which never touches a person at
 * all, and **1.3x on a retention grid** on that dataset — rising to about 2.2x
 * at a realistic session density, since how far a rollup row collapses is
 * exactly how many events a person sends on a day they are active, and the
 * lab's generator spreads them out instead of clustering them. Much of the
 * saving on person-counting questions came instead from `person_key`, which
 * the raw readers read in place of the UUID, and which is worth 1.35x there
 * on its own.
 *
 * ## What is true of every reader
 *
 * - **Rows add up.** A key may have more than one row, because a late arrival
 *   is rolled up by a later run under the day it happened. So `sum(events)`
 *   and `min(first_ts)`, never "the row for this person and day".
 * - **The window must be day-aligned.** The finest thing this table knows is a
 *   day, so a window cutting through one cannot be answered from it. The
 *   builders check, and read raw events for anything else rather than quietly
 *   answering a different question.
 * - **Persons are resolved at read time**, through the same `person_overrides`
 *   table the raw readers use, joined on `from_person_key` so the join reads no
 *   UUID column. A rollup row is keyed by the person the events were *stamped*
 *   with, so an override that arrives later never invalidates one.
 * - **The same arrivals as the raw query.** A raw query reads the events
 *   that arrived within `lag` of its window, because `__ingest_ts` is what it
 *   prunes on; one that arrived later is outside it. Each rollup row says when
 *   its events arrived — `slice`, on the clock `ingested_at` is on — and a
 *   reader here asks for exactly the same arrivals. Without that the rollup,
 *   pruned wider to find rows a backfill wrote late, counted late arrivals the
 *   raw query leaves out, and the two could not be compared.
 * - **`__ingest_ts` only prunes.** A row is written no earlier than its events
 *   arrived, and a backfill may write it up to `ROLLUP_LAG_MS` after.
 * - **The project's rows.** A reader keeps to its project, as every read
 *   does. Building the table and checking it read every project's at once,
 *   each row keeping its own: the job is the deployment's, not a project's.
 */

import {
	catalogOf,
	DATED_AHEAD_MS,
	LATE_MS,
	quantizeWindow,
	RAW_LAG_MS,
	ROLLUP_LAG_MS,
} from "./catalog.ts";
import { inList, lateOf, lateScans, lateSql, projectOf, projectWhere, weight } from "./common.ts";
import { literal, MAX_LIMIT, timestamp } from "./dialect.ts";
import type {
	BuildOptions,
	Catalog,
	KeyShard,
	QueryPlan,
	Scan,
	TableOptions,
	TimeWindow,
} from "./types.ts";

interface RollupLags {
	/** How late an event may arrive and still be counted: the raw query's lag. */
	arrival: number;
	/** How long after its events arrived a row may be written. */
	written: number;
}

function rollupOptions(given: TableOptions = {}): { catalog: Catalog; lags: RollupLags } {
	return {
		catalog: catalogOf(given),
		lags: { arrival: given.lag_ms ?? RAW_LAG_MS, written: given.rollup_lag_ms ?? ROLLUP_LAG_MS },
	};
}

/**
 * Slack on the pruning bound below a row's arrival. A row is written after its
 * events arrived, but the Worker's clock and Pipelines' are different hosts;
 * pruning a whole partition is cheap, and losing a row to skew is not.
 */
const SKEW_MS = 5 * 60_000;

/** A column of the rows a reader aggregates, and how raw events make it. */
export type RolledColumn =
	| "day"
	| "person_key"
	| "event"
	| "events"
	| "first_ts"
	| "last_ts"
	| "sample_interval";

/** The columns raw events make by aggregating, which a reader's rows are not grouped by. */
const AGGREGATED: ReadonlySet<RolledColumn> = new Set([
	"events",
	"first_ts",
	"last_ts",
	"sample_interval",
]);

const RAW_FORM: Record<RolledColumn, string> = {
	day: "date_trunc('day', timestamp) AS day",
	person_key: "person_key",
	event: "event",
	// Each event as many as it stands for, as ingest's rows count them.
	events: `sum(${weight()}) AS events`,
	first_ts: "min(timestamp) AS first_ts",
	last_ts: "max(timestamp) AS last_ts",
	sample_interval: "min(sample_interval) AS sample_interval",
};

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * An event's time where it keeps a rollup row of its own — dated at or after
 * the end of the hour it arrived in — and null otherwise: `rollupAheadOf` in
 * `@plovent/schema`, over the events table.
 */
const AHEAD =
	"CASE WHEN timestamp >= date_trunc('hour', ingested_at) + INTERVAL '1 hour' THEN timestamp END";

/** The same, over rollup rows: a row of its own has one time, at or after its hour's end. */
const ROW_AHEAD =
	"CASE WHEN first_ts >= date_trunc('hour', slice) + INTERVAL '1 hour' THEN first_ts END";

/**
 * The rows a reader aggregates, as a CTE named `name`: the rollup's rows for
 * the window's days whose events arrived when the raw query's must have —
 * `slice` within `lags.arrival` of the window — pruned on `__ingest_ts`, which
 * is how much later a backfill may write them. With what it reads, for the
 * estimate: the rollup's rows, and the events table's where a split reads
 * arrivals since.
 *
 * With `rollup_until`, the rollup answers only for arrivals before it and raw
 * events for arrivals after, grouped to the same shape and unioned in. That is
 * how a window running to the present is answered from the rollup at all:
 * reconciliation has checked the rollup up to an hour or so ago, and the hour
 * since is read from the events table, which is what the rollup would have to
 * agree with anyway. The split is on one clock — `slice` for rows,
 * `ingested_at` for events, the same instant for a request — so no event is on
 * both sides of it or neither.
 *
 * Late arrivals (`BuildOptions.late`) are raw events too, from the split or
 * the end of the rollup's arrivals on, so none is counted twice.
 */
export function rolledRows(
	window: TimeWindow,
	columns: readonly RolledColumn[],
	given: BuildOptions,
	names?: readonly string[],
	name = "rolled",
): { cte: string; scans: Scan[]; window: TimeWindow } {
	const { catalog, lags } = rollupOptions(given);
	const project = projectWhere(projectOf(given));
	const asked = quantizeWindow(window, given);
	const arrivedFrom = asked.from.getTime() - lags.arrival - DATED_AHEAD_MS;
	const arrivedTo = asked.to.getTime() + lags.arrival;
	const until = given.rollup_until?.getTime();
	const ranges = lateOf(asked, lags.arrival, given.late);
	// A window ending inside a day — one running to now, say — ends inside its
	// last day's rows, which hold that day's events past the end. So the
	// rollup answers only arrivals before the last hour at or before the end,
	// and raw events the rest: an event arrives after it happens, so every
	// event in those rows happened before the end. Unless it was dated ahead
	// of its arrival (`DATED_AHEAD_MS`): a row whose first event is after the
	// end is left out, so no one counts before their first event's time. One
	// dated after the end of the hour it arrived in has a row of its own, at
	// its own time (`aheadKey`), so no row holds events either side of it.
	const end = asked.to.getTime();
	const cap = end % DAY_MS === 0 ? undefined : Math.floor(end / HOUR_MS) * HOUR_MS;
	const limit = cap === undefined ? until : until === undefined ? cap : Math.min(until, cap);
	const split =
		limit === undefined || limit >= arrivedTo
			? null
			: // Nothing of the window before the cap: raw events answer all of it.
				Math.max(limit, Math.floor(arrivedFrom / HOUR_MS) * HOUR_MS);
	// A backfilled row stands for a whole hour of arrivals, so a split inside one
	// would count that hour's events on both sides.
	if (split !== null && split % HOUR_MS !== 0) {
		throw new Error("rollup_until must fall on an hour: a backfilled row covers a whole one");
	}
	const only = names?.length ? `\n      AND event IN (${inList(names)})` : "";
	const at = (ms: number) => timestamp(new Date(ms));

	const rollup = `    SELECT ${columns.join(", ")}
    FROM ${catalog.rollup}
    WHERE ${project}
      AND __ingest_ts >= ${at(arrivedFrom - SKEW_MS)}
      AND __ingest_ts < ${at(asked.to.getTime() + lags.written)}
      AND slice >= ${at(arrivedFrom)}
      AND slice < ${at(split ?? arrivedTo)}
      AND day >= ${at(asked.from.getTime())}
      AND day < ${at(asked.to.getTime())}
      AND first_ts < ${at(asked.to.getTime())}${only}`;
	const rollupScan: Scan = {
		table: "rollup",
		columns: [
			...new Set([
				...columns,
				"project_id",
				"slice",
				"day",
				"first_ts",
				...(only ? ["event"] : []),
				"__ingest_ts",
			]),
		],
		ingest: {
			from: new Date(arrivedFrom - SKEW_MS),
			to: new Date(asked.to.getTime() + lags.written),
		},
		bounds: {
			slice: { from: new Date(arrivedFrom), to: new Date(split ?? arrivedTo) },
			day: { from: asked.from, to: asked.to },
		},
		...(names?.length ? { names } : {}),
	};
	if (split === null && ranges.length === 0)
		return { cte: `${name} AS (\n${rollup}\n)`, scans: [rollupScan], window: asked };

	const keys = columns.flatMap((column, index) => (AGGREGATED.has(column) ? [] : [index + 1]));
	// What the rollup's rows leave to raw events: arrivals from the split to the
	// lag's end, and late ones from wherever the rows' arrivals end.
	const start = split ?? arrivedTo;
	const within =
		split === null
			? []
			: [`__ingest_ts >= ${at(split - SKEW_MS)}`, `__ingest_ts < ${at(arrivedTo)}`];
	const arrived =
		ranges.length === 0
			? [...within, `ingested_at >= ${at(start)}`]
			: [
					`(${[...(within.length ? [`(${within.join(" AND ")})`] : []), ...ranges.map((range) => lateSql(range))].join("\n        OR ")})`,
					`ingested_at >= ${at(start)}`,
				];
	const events = `    SELECT ${columns.map((column) => RAW_FORM[column]).join(", ")}
    FROM ${catalog.events}
    WHERE ${[project, ...arrived, `timestamp >= ${at(asked.from.getTime())}`, `timestamp < ${at(asked.to.getTime())}`].join("\n      AND ")}${only}
    GROUP BY ${keys.join(", ")}`;
	const late = lateScans(ranges);
	const eventsScan: Scan = {
		table: "events",
		columns: [
			...new Set([
				...columns.map((column) =>
					column === "day" || column === "first_ts"
						? "timestamp"
						: column === "events"
							? "sample_interval"
							: column,
				),
				"project_id",
				"ingested_at",
				"timestamp",
				...(only ? ["event"] : []),
				"__ingest_ts",
			]),
		],
		...(names?.length ? { names } : {}),
		...(split === null
			? { ingest: late[0] as TimeWindow, late: late.slice(1) }
			: {
					ingest: { from: new Date(split - SKEW_MS), to: new Date(arrivedTo) },
					...(late.length ? { late } : {}),
				}),
	};
	return {
		cte: `${name} AS (\n${rollup}\n    UNION ALL\n${events}\n)`,
		scans: [rollupScan, eventsScan],
		window: asked,
	};
}

// ---------------------------------------------------------------------------
// Building the table, rather than reading it.
// ---------------------------------------------------------------------------

/**
 * The query the rollup job runs: one slice of the events table, grouped.
 *
 * Half-open on `__ingest_ts`, which is both the partition key and the column
 * the job's watermark advances along — so a slice prunes to the partitions it
 * covers and consecutive slices are disjoint, which is what makes each event
 * counted exactly once.
 *
 * Grouped by the day the events **happened** while sliced by when they
 * **arrived**: a late arrival is aggregated under its own day by whichever run
 * picks it up, which is why rows add up rather than replace.
 *
 * And grouped by the **hour they arrived in**, on `ingested_at`'s clock, which
 * becomes the row's `slice`. A backfilled row then says which arrivals it
 * holds as exactly as a row built at ingest does, so a reader can ask it for
 * the same arrivals it asks the events table for, and reconciliation can
 * compare it hour by hour. It costs rows: measured on a local million events, splitting by
 * arrival hour makes 970,056 rows of what was 794,880.
 *
 * And an event dated at or after the end of the hour it arrived in is a row
 * of its own, at its own time, as a row built at ingest keeps it
 * (`ROLLUP_SCHEMA`): grouped by `AHEAD`, which is null for the rest.
 *
 * `LIMIT` is the most rows one answer is asked for (`MAX_LIMIT`: R2 SQL's own
 * cap when this was written, a Worker's memory now). A slice that returns
 * exactly that many rows has almost certainly been truncated, and the job
 * narrows it and asks again rather than writing a partial answer: there is no
 * `OFFSET` to page with.
 *
 * Narrowing by time alone is not enough. Measured on a real deployment: a
 * 30-second slice of a stream running at 3,000 events/s held 90,000 events
 * across 4,675 people, which rolls up to roughly 28,000 rows — nearly three
 * times the ceiling, at the narrowest slice the job will cut. So the job can
 * also narrow by **`person_key`**, which is uniform hex and therefore splits
 * evenly: one sixteenth of that slice came to 1,155 rows. `shard` is that
 * range.
 */
export function aggregateSlice(
	slice: TimeWindow,
	given?: TableOptions,
	shard?: KeyShard,
): QueryPlan {
	const { catalog } = rollupOptions(given);
	// A range rather than a LIKE or a substr — all three work, and a range is
	// the one an engine can answer from a column's min/max statistics.
	const within = shard
		? `\n  AND person_key >= ${literal(shard.from)}\n  AND person_key < ${literal(shard.to)}`
		: "";
	const sql = `SELECT
    project_id,
    date_trunc('day', timestamp) AS day,
    person_key,
    event,
    date_trunc('hour', ingested_at) AS arrived,
    sum(${weight()}) AS events,
    min(timestamp) AS first_ts,
    max(timestamp) AS last_ts,
    min(sample_interval) AS sample_interval
FROM ${catalog.events}
WHERE __ingest_ts >= ${timestamp(slice.from)}
  AND __ingest_ts < ${timestamp(slice.to)}${within}
GROUP BY 1, 2, 3, 4, 5, ${AHEAD}
LIMIT ${MAX_LIMIT}`;

	return {
		sql,
		reads: [
			"project_id",
			"person_key",
			"event",
			"timestamp",
			"ingested_at",
			"sample_interval",
			"__ingest_ts",
		],
		tables: [],
		source: "raw",
	};
}

// ---------------------------------------------------------------------------
// Checking the table against the events it was built from.
// ---------------------------------------------------------------------------

/**
 * Reconciliation's events side: the events that **arrived** in a range, by
 * the hour they arrived in, the day they happened and their name.
 *
 * Cut on `ingested_at`, which for a request is the same instant as its rollup
 * rows' `slice`, so the two sides are cut on one clock: an hour boundary cannot
 * put an event on one side of it and its row on the other. `__ingest_ts` —
 * Pipelines' clock, a different host — only prunes, with slack either side.
 *
 * `persons` is there because counts alone would pass a rollup that credits the
 * right number of events to the wrong people; a person-level question reads
 * who, not how many.
 */
export function reconcileEvents(arrivals: TimeWindow, given?: TableOptions): QueryPlan {
	const { catalog } = rollupOptions(given);
	const sql = `SELECT
    date_trunc('hour', ingested_at) AS arrived,
    date_trunc('day', timestamp) AS day,
    event,
    sum(${weight()}) AS events,
    count(DISTINCT person_key) AS persons
FROM ${catalog.events}
WHERE __ingest_ts >= ${timestamp(new Date(arrivals.from.getTime() - SKEW_MS))}
  AND __ingest_ts < ${timestamp(new Date(arrivals.to.getTime() + SKEW_MS))}
  AND ingested_at >= ${timestamp(arrivals.from)}
  AND ingested_at < ${timestamp(arrivals.to)}
GROUP BY 1, 2, 3
LIMIT ${MAX_LIMIT}`;
	return {
		sql,
		reads: ["ingested_at", "timestamp", "event", "person_key", "sample_interval", "__ingest_ts"],
		tables: [],
		source: "raw",
	};
}

/**
 * The late index's cells (`late.ts` in `@plovent/rollup`): of the
 * events that arrived in a range, those that arrived more than `LATE_MS` after
 * they happened, by the hour they arrived in and the day they happened, with
 * the earliest of them. Cut on `ingested_at`, as reconciliation's cells are;
 * `__ingest_ts` only prunes. Three narrow columns, and a row a cell: a
 * deployment's late events are few, and most hours have none.
 */
export function lateCells(arrivals: TimeWindow, given?: TableOptions): QueryPlan {
	const { catalog } = rollupOptions(given);
	const ingest = {
		from: new Date(arrivals.from.getTime() - SKEW_MS),
		to: new Date(arrivals.to.getTime() + SKEW_MS),
	};
	const sql = `SELECT
    date_trunc('hour', ingested_at) AS arrived,
    date_trunc('day', timestamp) AS day,
    min(timestamp) AS first_ts,
    count(*) AS events
FROM ${catalog.events}
WHERE __ingest_ts >= ${timestamp(ingest.from)}
  AND __ingest_ts < ${timestamp(ingest.to)}
  AND ingested_at >= ${timestamp(arrivals.from)}
  AND ingested_at < ${timestamp(arrivals.to)}
  AND timestamp < ingested_at - INTERVAL '${LATE_MS / 60_000} minutes'
GROUP BY 1, 2
LIMIT ${MAX_LIMIT}`;
	const columns = ["ingested_at", "timestamp", "__ingest_ts"];
	return {
		sql,
		reads: columns,
		tables: [],
		source: "raw",
		scans: [{ table: "events", columns, ingest }],
	};
}

/**
 * Reconciliation's rollup side: the same cells, from the rows built for them.
 *
 * Only rows written within `ROLLUP_LAG_MS` of the range's start are counted —
 * the least any reader allows — so a backfill written too late for some reader
 * to find is reported missing rather than counted as present.
 */
export function reconcileRollup(arrivals: TimeWindow, given?: TableOptions): QueryPlan {
	const { catalog, lags } = rollupOptions(given);
	const sql = `SELECT
    date_trunc('hour', slice) AS arrived,
    day,
    event,
    CAST(sum(events) AS BIGINT) AS events,
    count(DISTINCT person_key) AS persons
FROM ${catalog.rollup}
WHERE __ingest_ts >= ${timestamp(new Date(arrivals.from.getTime() - SKEW_MS))}
  AND __ingest_ts < ${timestamp(new Date(arrivals.from.getTime() + lags.written))}
  AND slice >= ${timestamp(arrivals.from)}
  AND slice < ${timestamp(arrivals.to)}
GROUP BY 1, 2, 3
LIMIT ${MAX_LIMIT}`;
	return {
		sql,
		reads: ["slice", "day", "event", "events", "person_key", "__ingest_ts"],
		tables: [],
		source: "rollup",
	};
}

/**
 * An hour of arrivals, a row per project, day, person and event name, as the
 * events table says the rollup should hold it: how many, and when first and
 * last; an event dated past the hour it arrived in apart, as `ahead`
 * (`ROLLUP_SCHEMA`). What mending a short hour compares, cell by cell, with
 * `rollupCells`. Narrow rows; `shard` splits an hour with more than one
 * answer holds.
 */
export function eventCells(hour: TimeWindow, given?: TableOptions, shard?: KeyShard): QueryPlan {
	const { catalog } = rollupOptions(given);
	const sql = `SELECT
    project_id,
    date_trunc('day', timestamp) AS day,
    person_key,
    event,
    ${AHEAD} AS ahead,
    sum(${weight()}) AS events,
    min(timestamp) AS first_ts,
    max(timestamp) AS last_ts,
    min(sample_interval) AS sample_interval
FROM ${catalog.events}
WHERE __ingest_ts >= ${timestamp(new Date(hour.from.getTime() - SKEW_MS))}
  AND __ingest_ts < ${timestamp(new Date(hour.to.getTime() + SKEW_MS))}
  AND ingested_at >= ${timestamp(hour.from)}
  AND ingested_at < ${timestamp(hour.to)}${keysIn(shard)}
GROUP BY 1, 2, 3, 4, 5
LIMIT ${MAX_LIMIT}`;
	return {
		sql,
		reads: [
			"project_id",
			"timestamp",
			"person_key",
			"event",
			"ingested_at",
			"sample_interval",
			"__ingest_ts",
		],
		tables: [],
		source: "raw",
	};
}

/**
 * The rollup's side of the same cells: the rows it holds for the hour, summed,
 * as reconciliation counts them — written within `ROLLUP_LAG_MS` of it.
 */
export function rollupCells(hour: TimeWindow, given?: TableOptions, shard?: KeyShard): QueryPlan {
	const { catalog, lags } = rollupOptions(given);
	const sql = `SELECT
    project_id,
    day,
    person_key,
    event,
    ${ROW_AHEAD} AS ahead,
    CAST(sum(events) AS BIGINT) AS events,
    min(first_ts) AS first_ts,
    max(last_ts) AS last_ts
FROM ${catalog.rollup}
WHERE __ingest_ts >= ${timestamp(new Date(hour.from.getTime() - SKEW_MS))}
  AND __ingest_ts < ${timestamp(new Date(hour.from.getTime() + lags.written))}
  AND slice >= ${timestamp(hour.from)}
  AND slice < ${timestamp(hour.to)}${keysIn(shard)}
GROUP BY 1, 2, 3, 4, 5
LIMIT ${MAX_LIMIT}`;
	return {
		sql,
		reads: ["project_id", "day", "person_key", "event", "events", "first_ts", "last_ts", "slice"],
		tables: [],
		source: "rollup",
	};
}

/** A range of person keys, as a predicate: nothing, for every key. */
function keysIn(shard?: KeyShard): string {
	return shard
		? `
  AND person_key >= ${literal(shard.from)}
  AND person_key < ${literal(shard.to)}`
		: "";
}

/**
 * Where reconciliation starts: the earliest arrival the rollup holds. Nothing
 * before it is in the table, so checking earlier would only find it empty.
 */
export function rollupStart(given?: TableOptions): QueryPlan {
	const { catalog } = rollupOptions(given);
	return {
		sql: `SELECT min(slice) AS first FROM ${catalog.rollup}`,
		reads: ["slice"],
		tables: [],
		source: "rollup",
	};
}

/**
 * The earliest arrival the events table holds. With `rollupStart`, where
 * reconciliation begins: before the first arrival in either table, both are
 * empty, and agree.
 */
export function eventsStart(given?: TableOptions): QueryPlan {
	const { catalog } = rollupOptions(given);
	return {
		sql: `SELECT min(ingested_at) AS first FROM ${catalog.events}`,
		reads: ["ingested_at"],
		tables: [],
		source: "raw",
	};
}

/** The smallest window holding all of these: what a plan's rollup reads span. */
export function spanning(windows: readonly TimeWindow[]): TimeWindow | undefined {
	if (windows.length === 0) return undefined;
	return {
		from: new Date(Math.min(...windows.map((w) => w.from.getTime()))),
		to: new Date(Math.max(...windows.map((w) => w.to.getTime()))),
	};
}
