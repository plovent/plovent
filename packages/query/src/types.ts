/**
 * What a dashboard asks for, and what comes back.
 *
 * A question is a value, not a string of SQL: the SQL is built from it, for
 * the engine that will run it. Nothing here knows how to reach a database.
 */

import type { ChannelRule } from "./channels.ts";
import type { RevenueReads } from "./person-revenue.ts";

/** A half-open window, `[from, to)`, as every query here reads one. */
export interface TimeWindow {
	from: Date;
	to: Date;
}

/** The periods a UTC day can be cut into, as `truncate` takes them. */
export type Interval = "day" | "week" | "month";

/**
 * The day a week starts on. `date_trunc` starts weeks on Monday; PostHog
 * starts them on Sunday unless a project says otherwise (`week_start_day`).
 */
export type WeekStart = "sunday" | "monday";

/** Where the tables live. R2 SQL needs them qualified by namespace. */
export interface Catalog {
	events: string;
	person_overrides: string;
	persons: string;
	/** Which person each distinct id belongs to, a row a version. See `PERSON_DISTINCT_IDS_SCHEMA`. */
	person_distinct_ids: string;
	/** Groups as they are now, for a query that filters or breaks down by one. */
	groups: string;
	/** The pre-aggregated table. See `rollup.ts` and `ROLLUP_SCHEMA`. */
	rollup: string;
	/** Events per quarter hour, no people. See `counts.ts` and `COUNTS_SCHEMA`. */
	counts: string;
	/** Each person's first event of each name. See `firsts.ts` and `FIRSTS_SCHEMA`. */
	firsts: string;
	/** Each revenue event, once. See `person-revenue.ts` and `REVENUE_EVENTS_SCHEMA`. */
	revenue_events: string;
	/** Session replay's summary rows, a row a block. See `recordings.ts` and `RECORDINGS_SCHEMA`. */
	recordings: string;
	/** Recordings' console lines, a row a line of a block. See `recordings.ts` and `CONSOLE_LOGS_SCHEMA`. */
	console_logs: string;
	/** Heatmap points, a row a point. See `heatmaps.ts` and `HEATMAPS_SCHEMA`. */
	heatmaps: string;
	/** OpenTelemetry log records, a row a record. See `logs.ts` and `LOGS_SCHEMA`. */
	logs: string;
	/** Logs' attributes counted. See `logs.ts` and `LOG_ATTRIBUTES_SCHEMA`. */
	log_attributes: string;
	/** OpenTelemetry metric points, a row a point. See `metrics.ts` and `METRICS_SCHEMA`. */
	metrics: string;
	/** Metrics' attributes counted. See `metrics.ts` and `METRIC_ATTRIBUTES_SCHEMA`. */
	metric_attributes: string;
	/** OpenTelemetry spans, a row a span. See `traces.ts` and `SPANS_SCHEMA`; their attributes are counted in `log_attributes`. */
	spans: string;
}

/** A table derived from events, which answers only what reconciliation vouches for. */
export type DerivedTable = "rollup" | "counts" | "firsts" | "revenue";

/**
 * A contiguous range of `person_key`, as the bounds of a hex prefix — `0` to
 * `1` is every key beginning `0`. How the rollup job splits a slice that is
 * too dense to read in one answer; see `aggregateSlice`.
 */
export interface KeyShard {
	from: string;
	/** Exclusive. One past the prefix, so `f` becomes `g`. */
	to: string;
}

/** Which table a question is answered from. */
export type Source = "raw" | "rollup";

/**
 * How a question's plan is built: whose rows it reads, where the tables are,
 * and for which engine.
 */
export interface BuildOptions {
	/**
	 * The project whose rows the plan reads. Every table is shared by every
	 * project a deployment serves, so every read of one keeps to it, as the
	 * SQL compiler's virtual tables do (`projectWhere`).
	 */
	project: string;
	catalog?: Catalog;
	dialect?: "r2sql" | "duckdb";
	/**
	 * How far behind `timestamp` an event's `__ingest_ts` may be and still be
	 * read. Pipelines rolls every five minutes; an hour is generous, and the
	 * cost of widening is one partition a side.
	 */
	lag_ms?: number;
	/** How long after its events arrived a rollup row may be written. */
	rollup_lag_ms?: number;
	/**
	 * How far the rollup may answer: arrivals before this come from it, and
	 * arrivals since from raw events, in one query. An hour boundary — the
	 * furthest reconciliation has checked the rollup to. See `rolled` in
	 * `rollup.ts`.
	 */
	rollup_until?: Date;
	/**
	 * How finely the window may be stated, in milliseconds. Defaults to the
	 * roll interval; `0` asks for exactly the window given. See
	 * `quantizeWindow` — this is what makes a result cache possible.
	 */
	quantize_ms?: number;
	/**
	 * Which table to read. The default, `auto`, takes the rollup whenever it
	 * can answer the question exactly — a day-aligned window, and nothing asked
	 * for that only raw events hold — and raw events otherwise. `raw` forces the
	 * events table, which is what the equivalence tests compare against.
	 */
	source?: Source | "auto";
	/**
	 * Which derived tables `auto` may read. Both, unless reconciliation has
	 * not vouched for one over the window, when `choose` asks again without it.
	 */
	derived?: Partial<Record<DerivedTable, boolean>>;
	/**
	 * Where a window's events arrived after its lag: the late index's hours
	 * (`late.ts` in `@plovent/rollup`). Without it a window reads only
	 * the arrivals within its lag, and an event arriving later is left out.
	 */
	late?: LateArrivals;
	/**
	 * The project's own channel types (`custom_channel_type_rules`), before
	 * PostHog's default rules, wherever a session's channel type is read.
	 */
	channel_rules?: readonly ChannelRule[];
	/**
	 * What a person's and a group's revenue now are read with, where a
	 * question reads `$virt_revenue` or `$virt_mrr` (`person-revenue.ts`).
	 */
	revenue?: RevenueReads;
}

/**
 * How a plan that reads every project's rows is built: the deployment's own
 * jobs, which build the derived tables and check them for all of its
 * projects at once (the rollup's, reconciliation's, the late index's), and
 * the SQL compiler, which is told its project with the query.
 */
export type TableOptions = Omit<BuildOptions, "project">;

/**
 * The ranges of `ingested_at` holding events of a window that arrived after
 * `after`, where its lag ends: runs of whole hours, in order. A superset: a
 * range may hold none, and the window's `timestamp` bounds keep what counts.
 */
export type LateArrivals = (window: TimeWindow, after: number) => readonly TimeWindow[];

/**
 * A synced table, as a scan names it (API.md §5.27): `warehouse:` and where
 * its Iceberg table is, `<namespace>.<table>`.
 */
export type SyncedTable = `warehouse:${string}`;

/**
 * One table a plan reads, and how much of it: what pricing a plan before it
 * runs needs (`estimate.ts`). R2 SQL reads the named columns of every file
 * whose `__ingest_ts` bounds meet `ingest`, and every file's footer.
 */
export interface Scan {
	table: keyof Catalog | SyncedTable;
	/**
	 * The columns read, partition key included: only those the answer uses,
	 * since R2 SQL reads no column a query selects and never uses.
	 */
	columns: string[];
	/** The `__ingest_ts` range the plan prunes to, half open. Absent: every file. */
	ingest?: TimeWindow;
	/** More `__ingest_ts` ranges read beside `ingest`: a window's late arrivals. */
	late?: TimeWindow[];
	/**
	 * The event names its predicate reads, where it names them: a file whose
	 * `event` bounds hold none of them is skipped. Absent: any.
	 */
	names?: readonly string[];
	/** More columns it prunes on, by name: a derived table's own `slice`, `bucket`, `day`. */
	bounds?: Partial<Record<string, TimeWindow>>;
	/**
	 * The `timestamp` range it prunes to, half open: R2 SQL skips files by any
	 * column's bounds. Only where nothing else prunes — the first-seen table,
	 * whose rows arrive long after they happened.
	 */
	happened?: TimeWindow;
}

/**
 * A query, ready to run: the SQL, and the columns it reads — which is what the
 * scan is billed on, and what `estimateScan` needs.
 */
export interface QueryPlan {
	sql: string;
	/** Columns read from whichever table `source` names, partition key included. */
	reads: string[];
	/** Other tables read whole, such as `person_overrides`. */
	tables: string[];
	/** Which table this plan reads. `estimateScan` prices the two differently. */
	source: Source;
	/**
	 * Every table read, with its columns and pruning, for the estimate from
	 * the tables' manifests. Builders that have not said leave it out, and are
	 * priced by `estimateScan`'s per-column model instead.
	 */
	scans?: Scan[];
	/**
	 * Each derived table the plan reads, and the window of it: wider than the
	 * question's where a math looks back — `weekly_active` reads six days
	 * before it — or a zone's first local day starts inside a UTC one. What
	 * reconciliation must have vouched for.
	 */
	derived?: Array<{ table: DerivedTable; window: TimeWindow }>;
}

export interface QueryResult {
	rows: Array<Record<string, unknown>>;
	/** Compressed bytes read, where the engine says. What R2 SQL bills on. */
	scanned_bytes?: number;
	/**
	 * How many files the engine opened. R2 SQL reports it beside the bytes, and
	 * it is the number that says whether compaction is keeping up: the same
	 * query over the same data reading ten times the files is a table that has
	 * not been compacted, which costs Class B operations rather than bytes.
	 */
	files_scanned?: number;
	/** Whether this answer came from a cache rather than the engine. */
	cached?: boolean;
	/** When the engine computed it, epoch ms: the same for every cached copy. */
	computed_at?: number;
}

/** Somewhere to run a plan: R2 SQL in a deployment, DuckDB in a test. */
export interface QueryEngine {
	run(plan: QueryPlan): Promise<QueryResult>;
	/**
	 * The answer a row at a time, as it arrives, where the engine can: what a
	 * list too big for a Worker to hold is read with. See `streamOf`.
	 */
	stream?(plan: QueryPlan): Promise<StreamedAnswer>;
	/** The same, each row as its JSON text: what an export writes without reading it. */
	streamText?(plan: QueryPlan): Promise<TextAnswer>;
}

/** An answer as `StreamedAnswer`, each row as its JSON text. */
export interface TextAnswer extends Omit<StreamedAnswer, "rows"> {
	rows: AsyncIterable<string>;
}

/** An answer read as it arrives: its rows, then what it read. */
export interface StreamedAnswer {
	rows: AsyncIterable<Record<string, unknown>>;
	/**
	 * Its columns, in order, where the engine describes them: known once the
	 * first row has been taken, or the rows have ended.
	 */
	columns?(): Array<{ name: string; type: string }> | null;
	/** What it read: known once every row has been taken. */
	tail(): Pick<QueryResult, "scanned_bytes" | "files_scanned">;
}
