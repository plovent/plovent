/**
 * OpenTelemetry traces (API.md §5.38), read as PostHog's tracing product
 * reads them (`products/tracing/backend/` at `0567622`): the trace list and
 * the flat span list (`TraceSpansQueryRunner`, `logic.py`), one trace (the
 * `trace/` view), their count (`TraceSpansCountQueryRunner`), their volume
 * over time (`TraceSpansSparklineQueryRunner`), their durations
 * (`TraceSpansDurationHistogramQueryRunner`), whether there are any
 * (`HasSpansQueryRunner`) and the services there are
 * (`run_service_names_query`). A span's self time is `self_time.py`'s, and the
 * tree a trace makes is `aitree.ts`'s rules, by span id. Attribute keys and
 * values are logs' suggestions (`logs.ts`), of the span types.
 *
 * - **Windows are exact**, half open, to the microsecond, as logs' are: a
 *   span's arrival is within a day of its start, as intake keeps it, so a
 *   window reads the arrivals a day and an hour either side.
 * - **A root** is a span whose parent is zeros: PostHog's `is_root_span`,
 *   its parent empty or all zero bytes.
 * - **Filters** are PostHog's `filterGroup`, as this API's filters: on a
 *   span's columns (`span`), its attributes (`span_attribute`) and its
 *   resource's (`span_resource_attribute`), each read from the span's row, as
 *   PostHog's tracing reads them.
 * - **R2 SQL refuses `OFFSET`**, so every page is a keyset: PostHog's
 *   duration orders page by offset.
 */

import { NO_SPAN_ID } from "@plovent/schema";
import { compareText, forestOf, preOrder, type TreeOf } from "./aitree.ts";
import {
	type Built,
	built,
	projectArrivalWhere,
	projectWhere,
	unique,
	windowScanOf,
} from "./common.ts";
import { literal, MAX_LIMIT, timestamp } from "./dialect.ts";
import { filterColumns, type FilterNode, filterSql, type RowContext } from "./filters.ts";
import { ARRIVAL_SLACK_MICROS, bucketWhere, type LogsWindow, microsSql } from "./logs.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

const SECOND_MICROS = 1_000_000;

const ROW = "s.";

/** A root span: its parent is zeros, as intake writes a parent that is none. */
export const ROOT_SQL = `${ROW}parent_span_id = ${literal(NO_SPAN_ID)}`;

/** What a read of spans keeps: PostHog's `where()`. */
export interface SpansScope {
	window: LogsWindow;
	/** PostHog's `serviceNames`: any of them. */
	services?: readonly string[];
	/** PostHog's `statusCodes`: OpenTelemetry's, any of them. */
	statusCodes?: readonly number[];
	filters?: FilterNode;
	/** PostHog's `traceId`: one trace's spans, upper-case hex. */
	traceId?: string;
}

function rowContext(b: Built): RowContext {
	return { dialect: b.dialect, events: ROW };
}

/**
 * The project's spans, of the arrivals a window's spans can have: what skips
 * the files of every other day.
 */
function arrivalWhere(window: LogsWindow, b: Built): string[] {
	return [
		projectWhere(b.project, ROW),
		`${ROW}__ingest_ts >= ${microsSql(window.from - ARRIVAL_SLACK_MICROS)}`,
		`${ROW}__ingest_ts < ${microsSql(window.to + ARRIVAL_SLACK_MICROS)}`,
	];
}

/** The window's spans, exactly. */
function windowWhere(window: LogsWindow): string[] {
	return [
		`${ROW}timestamp >= ${microsSql(window.from)}`,
		`${ROW}timestamp < ${microsSql(window.to)}`,
	];
}

/** Every filter of a scope but its time. */
function scopeWhere(scope: SpansScope, row: RowContext): string[] {
	const where: string[] = [];
	if (scope.services && scope.services.length > 0) {
		where.push(`${ROW}service_name IN (${scope.services.map(literal).join(", ")})`);
	}
	if (scope.statusCodes && scope.statusCodes.length > 0) {
		where.push(
			`${ROW}status_code IN (${scope.statusCodes.map((code) => String(Math.trunc(code))).join(", ")})`,
		);
	}
	if (scope.filters) where.push(filterSql(scope.filters, row));
	if (scope.traceId !== undefined) where.push(`${ROW}trace_id = ${literal(scope.traceId)}`);
	return where;
}

function scopeColumns(scope: SpansScope, row: RowContext): string[] {
	return [
		"timestamp",
		...(scope.services?.length ? ["service_name"] : []),
		...(scope.statusCodes?.length ? ["status_code"] : []),
		...(scope.filters ? filterColumns(scope.filters, row) : []),
		...(scope.traceId === undefined ? [] : ["trace_id"]),
	];
}

/** The project's spans of a window, exactly, as a scope keeps them. */
function spansWhere(scope: SpansScope, b: Built, row: RowContext): string[] {
	return [
		...arrivalWhere(scope.window, b),
		...windowWhere(scope.window),
		...scopeWhere(scope, row),
	];
}

/** A plan over one table; without a window, every file of it. */
function planOf(
	sql: string,
	window: LogsWindow | null,
	columns: Iterable<string>,
	table: "spans" | "log_attributes" = "spans",
): QueryPlan {
	const reads = unique([...columns, "project_id", ...(window ? ["__ingest_ts"] : [])]);
	const scan: Scan = {
		table,
		columns: reads,
		...(window
			? {
					ingest: {
						from: new Date(Math.floor((window.from - ARRIVAL_SLACK_MICROS) / 1000)),
						to: new Date(Math.ceil((window.to + ARRIVAL_SLACK_MICROS) / 1000)),
					},
				}
			: {}),
	};
	return { sql, reads, tables: [table], source: "raw", scans: [scan] };
}

// ---------------------------------------------------------------------------
// Spans, a page at a time.

/**
 * The columns a span answers with: PostHog's span list's (`_SpanSerializer`),
 * its status message, and the person and session it names.
 */
export const SPAN_COLUMNS = [
	"uuid",
	"trace_id",
	"span_id",
	"parent_span_id",
	"name",
	"kind",
	"service_name",
	"status_code",
	"status_message",
	"timestamp",
	"end_time",
	"duration_nanos",
	"attributes",
	"resource_attributes",
	"distinct_id",
	"session_id",
] as const;

/** And what one trace's spans answer besides: its state, scope, events and links. */
export const TRACE_SPAN_COLUMNS = [
	...SPAN_COLUMNS,
	"trace_state",
	"instrumentation_scope",
	"events",
	"links",
] as const;

/** The columns, as a select list: the maps as `{}` where PostHog's `excludeAttributes` asks. */
function selectList(columns: readonly string[], exclude = false, alias = ROW): string[] {
	return columns.map((column) =>
		exclude && (column === "attributes" || column === "resource_attributes")
			? `'{}' AS ${column}`
			: `${alias}${column}`,
	);
}

/** What a list is ordered by: PostHog's `orderBy` and `orderDirection`. */
export interface SpansOrder {
	orderBy: "timestamp" | "duration";
	order: "desc" | "asc";
}

/** A number as SQL, whole. */
const whole = (n: number) => String(Math.trunc(n));

export interface SpansPage extends SpansOrder {
	/** The rows a page shows: one more is read, which says there is a next. */
	limit: number;
	/** The last span shown: its start in epoch microseconds, or its duration in nanoseconds, and its uuid. */
	after?: { value: number; uuid: string };
	excludeAttributes?: boolean;
}

/**
 * PostHog's flat span list (`flatSpans`): the matching spans themselves,
 * newest (or longest) first unless `asc`, ties by uuid, after the last span
 * of the page before, one more than shown.
 */
export function spansQuery(scope: SpansScope, page: SpansPage, given: BuildOptions): QueryPlan {
	const b = built(given);
	const row = rowContext(b);
	const where = spansWhere(scope, b, row);
	const column = page.orderBy === "duration" ? `${ROW}duration_nanos` : `${ROW}timestamp`;
	const direction = page.order === "asc" ? "ASC" : "DESC";
	if (page.after) {
		const past = page.order === "asc" ? ">" : "<";
		const at = page.orderBy === "duration" ? whole(page.after.value) : microsSql(page.after.value);
		const uuid = literal(page.after.uuid);
		where.push(`(${column} ${past} ${at} OR (${column} = ${at} AND ${ROW}uuid ${past} ${uuid}))`);
	}
	const sql = `SELECT ${selectList(SPAN_COLUMNS, page.excludeAttributes).join(", ")}
FROM ${b.catalog.spans} s
WHERE ${where.join("\n  AND ")}
ORDER BY ${column} ${direction}, ${ROW}uuid ${direction}
LIMIT ${Math.max(1, Math.floor(page.limit)) + 1}`;
	return planOf(sql, scope.window, [...SPAN_COLUMNS, ...scopeColumns(scope, row)]);
}

// ---------------------------------------------------------------------------
// Traces, a page at a time: PostHog's trace list, in two reads.

export interface TracesPage extends SpansOrder {
	/** The traces a page shows: one more is read, which says there is a next. */
	limit: number;
	/** PostHog's `rootSpans`: traces whose root span matches; else any span. */
	rootSpans: boolean;
	/** The last trace shown: its key, a start in epoch microseconds or a duration in nanoseconds, and its id. */
	after?: { value: number; traceId: string };
}

/**
 * A trace's key, over its matching spans (its root, with `rootSpans`): when
 * the first started, or the longest one's duration, PostHog's
 * `min(timestamp)` and `max(duration_nano)`.
 */
const TRACE_START = `min(${ROW}timestamp)`;
const TRACE_DURATION = `max(${ROW}duration_nanos)`;

/**
 * The page's traces (PostHog's trace id subquery): each trace with a
 * matching span in the window, or a matching root with `rootSpans`, its
 * start and its longest matching span; newest first unless `asc`, or
 * longest first by `duration`, ties by trace id; after the page before's
 * last; one more than shown.
 */
export function tracesPageQuery(
	scope: SpansScope,
	page: TracesPage,
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const row = rowContext(b);
	const where = [...spansWhere(scope, b, row), ...(page.rootSpans ? [ROOT_SQL] : [])];
	const direction = page.order === "asc" ? "ASC" : "DESC";
	const byDuration = page.orderBy === "duration";
	const key = byDuration ? TRACE_DURATION : TRACE_START;
	const having: string[] = [];
	if (page.after) {
		const past = page.order === "asc" ? ">" : "<";
		const at = byDuration ? whole(page.after.value) : microsSql(page.after.value);
		const id = literal(page.after.traceId);
		having.push(`(${key} ${past} ${at} OR (${key} = ${at} AND ${ROW}trace_id ${past} ${id}))`);
	}
	const sql = `SELECT ${ROW}trace_id AS trace_id, ${TRACE_START} AS trace_start, ${TRACE_DURATION} AS trace_duration
FROM ${b.catalog.spans} s
WHERE ${where.join("\n  AND ")}
GROUP BY ${ROW}trace_id${having.length > 0 ? `\nHAVING ${having.join(" AND ")}` : ""}
ORDER BY ${byDuration ? "trace_duration" : "trace_start"} ${direction}, trace_id ${direction}
LIMIT ${Math.max(1, Math.floor(page.limit)) + 1}`;
	return planOf(sql, scope.window, [
		"trace_id",
		"duration_nanos",
		...(page.rootSpans ? ["parent_span_id"] : []),
		...scopeColumns(scope, row),
	]);
}

/** What the spans of a page's traces are read with. */
export interface TracesSpans extends SpansOrder {
	rootSpans: boolean;
	/** The page's traces, upper-case hex, in its order. */
	traces: readonly string[];
	/** PostHog's `prefetchSpans`: the spans each trace shows, its root first. */
	prefetch: number;
	excludeAttributes?: boolean;
}

/**
 * The spans of a page's traces (PostHog's outer read): every span of each in
 * the window, a span stored twice once, each with whether it matched
 * (`matched_filter`) and is the root; then `prefetch` a trace, its root
 * first, then those that matched, then by time; in the page's order, by the
 * key the page went by.
 */
export function tracesSpansQuery(
	scope: SpansScope,
	read: TracesSpans,
	given: BuildOptions,
): QueryPlan {
	if (read.traces.length === 0) throw new Error("A page's spans are of its traces");
	const b = built(given);
	const row = rowContext(b);
	const where = [
		...arrivalWhere(scope.window, b),
		...windowWhere(scope.window),
		`${ROW}trace_id IN (${read.traces.map(literal).join(", ")})`,
	];
	const test = (conditions: readonly string[]) =>
		conditions.length === 0 ? "1" : `CASE WHEN ${conditions.join(" AND ")} THEN 1 ELSE 0 END`;
	const matched = scopeWhere(scope, row);
	const keyed = read.rootSpans ? [...matched, ROOT_SQL] : matched;
	const names = SPAN_COLUMNS.join(", ");
	const direction = read.order === "asc" ? "ASC" : "DESC";
	const byDuration = read.orderBy === "duration";
	// Within a trace, PostHog's order: the root, then what matched, then by time.
	const within = `is_root_span DESC, matched_filter DESC, timestamp ${byDuration ? "ASC" : direction}, uuid ${byDuration ? "ASC" : direction}`;
	const prefetch = Math.max(1, Math.floor(read.prefetch));
	const sql = `SELECT ${names}, matched_filter, is_root_span, trace_start, trace_duration
FROM (
    SELECT ${names}, matched_filter, is_root_span,
        row_number() OVER (PARTITION BY trace_id ORDER BY ${within}) AS place,
        min(CASE WHEN keyed = 1 THEN timestamp END) OVER (PARTITION BY trace_id) AS trace_start,
        max(CASE WHEN keyed = 1 THEN duration_nanos END) OVER (PARTITION BY trace_id) AS trace_duration
    FROM (
        SELECT ${selectList(SPAN_COLUMNS, read.excludeAttributes).join(", ")},
            ${test(matched)} AS matched_filter,
            CASE WHEN ${ROOT_SQL} THEN 1 ELSE 0 END AS is_root_span,
            ${test(keyed)} AS keyed,
            row_number() OVER (PARTITION BY ${ROW}uuid ORDER BY ${ROW}__ingest_ts) AS copy
        FROM ${b.catalog.spans} s
        WHERE ${where.join("\n          AND ")}
    ) copies
    WHERE copy = 1
) ranked
WHERE place <= ${prefetch}
ORDER BY ${byDuration ? "trace_duration" : "trace_start"} ${direction}, trace_id ${direction}, place
LIMIT ${Math.min(MAX_LIMIT, read.traces.length * prefetch)}`;
	return planOf(sql, scope.window, [...SPAN_COLUMNS, ...scopeColumns(scope, row)]);
}

// ---------------------------------------------------------------------------
// How many, and when.

/**
 * PostHog's `TraceSpansCountQueryRunner`: the window's spans, exactly, and
 * the traces whose root span is among them.
 */
export function spansCountQuery(scope: SpansScope, given: BuildOptions): QueryPlan {
	const b = built(given);
	const row = rowContext(b);
	const sql = `SELECT count(*) AS count, count(DISTINCT CASE WHEN ${ROOT_SQL} THEN ${ROW}trace_id END) AS trace_count
FROM ${b.catalog.spans} s
WHERE ${spansWhere(scope, b, row).join("\n  AND ")}`;
	return planOf(sql, scope.window, ["trace_id", "parent_span_id", ...scopeColumns(scope, row)]);
}

/** A time's bucket: its epoch seconds, floored to the interval since 1970, as `toStartOfInterval`. */
function bucketSql(interval: number): string {
	return `CAST(floor(date_part('epoch', ${ROW}timestamp) / ${interval}.0) AS BIGINT) * ${interval}`;
}

/** What PostHog's sparkline counts: every span, or with `rootSpans` the traces whose root is in it. */
function countedSql(rootSpans: boolean): string {
	return rootSpans ? `count(DISTINCT CASE WHEN ${ROOT_SQL} THEN ${ROW}trace_id END)` : "count(*)";
}

/**
 * PostHog's `TraceSpansSparklineQueryRunner`, its counts: each bucket's
 * spans by service, or with `rootSpans` its traces by their roots. A bucket
 * is counted from the window's start floored to the interval to the bucket
 * the window's end is in, as logs' sparkline reads its own
 * (`logsSparklineQuery`); the Worker keeps each bucket's ten busiest
 * services, and shows a bucket with none.
 */
export function spansSparklineQuery(
	scope: SpansScope,
	sparkline: { interval: number; rootSpans: boolean },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const row = rowContext(b);
	const step = sparkline.interval * SECOND_MICROS;
	const start = Math.floor(scope.window.from / step) * step;
	const last = Math.floor(scope.window.to / step) * step;
	const read: LogsWindow = { from: start, to: last + step };
	const where = [
		...arrivalWhere(read, b),
		...windowWhere(read),
		`${ROW}timestamp <= ${microsSql(Math.max(scope.window.to, start))}`,
		...scopeWhere(scope, row),
	];
	const sql = `SELECT ${bucketSql(sparkline.interval)} AS bucket, ${ROW}service_name AS service, ${countedSql(sparkline.rootSpans)} AS count
FROM ${b.catalog.spans} s
WHERE ${where.join("\n  AND ")}
GROUP BY 1, 2
LIMIT ${MAX_LIMIT}`;
	return planOf(sql, read, [
		"service_name",
		...(sparkline.rootSpans ? ["trace_id", "parent_span_id"] : []),
		...scopeColumns(scope, row),
	]);
}

/**
 * PostHog's `duration_bucket_expr`: a duration on the 1-2-5 series, by its
 * digits, where PostHog's takes powers of ten as floats: its leading digit
 * one, two to four, or five to nine, times ten to the power of its digits
 * less one. A duration of nothing is a nanosecond.
 */
function durationBucketSql(b: Built): string {
	const digits = `CAST(greatest(${ROW}duration_nanos, 1) AS VARCHAR)`;
	return `CAST(CASE substr(${digits}, 1, 1) WHEN '1' THEN 1 WHEN '2' THEN 2 WHEN '3' THEN 2 WHEN '4' THEN 2 ELSE 5 END * power(10, ${b.dialect.textLength(digits)} - 1) AS BIGINT)`;
}

/**
 * PostHog's `TraceSpansDurationHistogramQueryRunner`: the window's spans,
 * exactly, the roots alone unless `rootSpans` is false, counted by the
 * duration bucket they fall in and their service. Only buckets with one.
 */
export function spansDurationHistogramQuery(
	scope: SpansScope,
	histogram: { rootSpans: boolean },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const row = rowContext(b);
	const where = [...spansWhere(scope, b, row), ...(histogram.rootSpans ? [ROOT_SQL] : [])];
	const sql = `SELECT ${durationBucketSql(b)} AS bucket_ns, ${ROW}service_name AS service, count(*) AS count
FROM ${b.catalog.spans} s
WHERE ${where.join("\n  AND ")}
GROUP BY 1, 2
LIMIT ${MAX_LIMIT}`;
	return planOf(sql, scope.window, [
		"duration_nanos",
		"service_name",
		...(histogram.rootSpans ? ["parent_span_id"] : []),
		...scopeColumns(scope, row),
	]);
}

/** Whether a project has a span at all: PostHog's `HasSpansQueryRunner`. */
export function hasSpansQuery(given: BuildOptions): QueryPlan {
	const b = built(given);
	return {
		sql: `SELECT 1 AS found FROM ${b.catalog.spans} s WHERE ${projectWhere(b.project, ROW)} LIMIT 1`,
		reads: ["project_id"],
		tables: ["spans"],
		source: "raw",
		scans: [{ table: "spans", columns: ["project_id"] }],
	};
}

// ---------------------------------------------------------------------------
// What the spans hold.

/** Where a text holds `search`, any case, as PostHog's escaped `ILIKE '%search%'`. */
function containsSql(column: string, search: string): string {
	return `strpos(lower(${column}), lower(${literal(search)})) > 0`;
}

/** The most services one answer lists: PostHog's `LIMIT 1000`. */
export const MAX_SERVICES = 1000;

/**
 * PostHog's `run_service_names_query`: the services that sent spans in the
 * window, those holding `search`, by name. Read from the rollup the spans'
 * attributes are counted in, where PostHog reads the spans: a span's service
 * is its resource's `service.name`, which the rollup counts.
 */
export function spanServicesQuery(
	window: LogsWindow,
	search: string | undefined,
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const where = [
		projectWhere(b.project, "a."),
		...bucketWhere(window, "a."),
		"a.attribute_type IN ('span', 'span_resource')",
		...(search ? [containsSql("a.service_name", search)] : []),
	];
	const sql = `SELECT a.service_name AS name
FROM ${b.catalog.log_attributes} a
WHERE ${where.join("\n  AND ")}
GROUP BY a.service_name
ORDER BY name
LIMIT ${MAX_SERVICES}`;
	return planOf(sql, window, ["time_bucket", "attribute_type", "service_name"], "log_attributes");
}

/**
 * PostHog's values of the `span` type's `name`: the operations in the
 * window, those holding `search`, each with its spans. Read from the spans,
 * where PostHog's rollup counts them: this one counts no names.
 */
export function spanNamesQuery(
	window: LogsWindow,
	search: string | undefined,
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const where = [
		...arrivalWhere(window, b),
		...windowWhere(window),
		...(search ? [containsSql(`${ROW}name`, search)] : []),
	];
	const sql = `SELECT ${ROW}name AS name, count(*) AS records
FROM ${b.catalog.spans} s
WHERE ${where.join("\n  AND ")}
GROUP BY ${ROW}name
LIMIT ${MAX_LIMIT}`;
	return planOf(sql, window, ["timestamp", "name"]);
}

// ---------------------------------------------------------------------------
// One trace.

/** What one trace is read by: its id, and its window, or none for every retained span. */
export interface TraceRead {
	traceId: string;
	window: LogsWindow | null;
	/** The spans it answers at most: one more is read, which says it has more. */
	limit: number;
	excludeAttributes?: boolean;
}

/**
 * A trace's spans (PostHog's `trace/` view): every one, earliest first, ties
 * by uuid, in the window, or in every file without one, as PostHog finds a
 * trace without a date range.
 */
export function traceSpansQuery(read: TraceRead, given: BuildOptions): QueryPlan {
	const b = built(given);
	const where = read.window
		? [...arrivalWhere(read.window, b), ...windowWhere(read.window)]
		: [projectWhere(b.project, ROW)];
	where.push(`${ROW}trace_id = ${literal(read.traceId)}`);
	const sql = `SELECT ${selectList(TRACE_SPAN_COLUMNS, read.excludeAttributes).join(", ")}
FROM ${b.catalog.spans} s
WHERE ${where.join("\n  AND ")}
ORDER BY ${ROW}timestamp, ${ROW}uuid
LIMIT ${Math.max(1, Math.floor(read.limit)) + 1}`;
	return planOf(sql, read.window, TRACE_SPAN_COLUMNS);
}

/** The LLM analytics events PostHog places on a trace's spans: those that carry a latency. */
export const TRACE_AI_EVENTS = ["$ai_generation", "$ai_span", "$ai_embedding"] as const;

/**
 * How many of PostHog's AI events carry a trace's id as their
 * `$ai_trace_id` (`fetch_trace_ai_events`), between two times: by any of
 * `traceIds`, the forms the id is written in; an event stored twice, once.
 */
export function traceAiEventsQuery(
	read: { traceIds: readonly string[]; window: TimeWindow },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const where = [
		...projectArrivalWhere(read.window, b, "e."),
		`e.timestamp >= ${timestamp(read.window.from)}`,
		`e.timestamp < ${timestamp(read.window.to)}`,
		`e.event IN (${TRACE_AI_EVENTS.map(literal).join(", ")})`,
		`${b.dialect.jsonText("e.properties", literal("$ai_trace_id"))} IN (${read.traceIds.map(literal).join(", ")})`,
	];
	const sql = `SELECT count(DISTINCT e.event_id) AS ai_events
FROM ${b.catalog.events} e
WHERE ${where.join("\n  AND ")}`;
	const scan: Scan = {
		table: "events",
		columns: ["project_id", "event", "timestamp", "__ingest_ts", "properties", "event_id"],
		...windowScanOf(read.window, b.lag, b.late),
		names: [...TRACE_AI_EVENTS],
	};
	return { sql, reads: scan.columns, tables: ["events"], source: "raw", scans: [scan] };
}

/** What a span is to its trace's tree, timeline and self time. */
export interface SpanTiming {
	uuid: string;
	span_id: string;
	parent_span_id: string;
	/** When it started and ended, in epoch microseconds. */
	start: number;
	end: number;
	duration_nanos: number;
}

/** A key no span names as its parent: a span whose id is none is no one's parent. */
const keyOf = (span: SpanTiming) =>
	span.span_id === NO_SPAN_ID ? `\u0000${span.uuid}` : span.span_id;

/**
 * PostHog's `annotate_self_time`: each span's duration less what its
 * children cover, their intervals clipped to it and joined, so overlapping
 * or parallel children count once; a leaf's is its duration. In
 * nanoseconds, as the spans are given.
 */
export function selfTimes(spans: readonly SpanTiming[]): number[] {
	const children = new Map<string, SpanTiming[]>();
	for (const span of spans) {
		const bucket = children.get(span.parent_span_id);
		if (bucket) bucket.push(span);
		else children.set(span.parent_span_id, [span]);
	}
	return spans.map((span) => {
		const intervals = (children.get(keyOf(span)) ?? [])
			.filter((child) => child.start < span.end && child.end > span.start)
			.map((child) => [Math.max(child.start, span.start), Math.min(child.end, span.end)] as const)
			.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
		let covered = 0;
		let cursor = span.start;
		for (const [from, to] of intervals) {
			const begun = Math.max(from, cursor);
			if (to > begun) {
				covered += (to - begun) * 1000;
				cursor = to;
			}
		}
		return Math.max(span.duration_nanos - covered, 0);
	});
}

/**
 * The tree a trace's spans make, by their ids: a span is a root when its
 * parent is none, itself, or no span of the trace, as when its parent was
 * not sent; members of a parent cycle are kept; siblings go by when they
 * started, the longer first on a tie, then by uuid (`forestOf`).
 */
export function spanTree<T extends SpanTiming>(spans: readonly T[]): TreeOf<T>[] {
	const ordered = [...spans].sort(
		(a, b) =>
			a.start - b.start || b.duration_nanos - a.duration_nanos || compareText(a.uuid, b.uuid),
	);
	const known = new Set(ordered.map(keyOf));
	return forestOf<T>(
		ordered,
		{ id: (span) => span.uuid, key: keyOf, parent: (span) => span.parent_span_id },
		(span) =>
			span.parent_span_id === NO_SPAN_ID ||
			span.parent_span_id === keyOf(span) ||
			!known.has(span.parent_span_id),
	);
}

export interface SpanTimelineRow<T> {
	span: T;
	depth: number;
	/** From the trace's earliest start. */
	start_ms: number;
	duration_ms: number;
}

/** Each span, in tree order: its depth, its start from the earliest, and its duration. */
export function spanTimeline<T extends SpanTiming>(
	roots: readonly TreeOf<T>[],
): { rows: SpanTimelineRow<T>[]; total_ms: number } {
	const walked = preOrder(roots);
	if (walked.length === 0) return { rows: [], total_ms: 0 };
	const origin = walked.reduce(
		(least, { node }) => Math.min(least, node.event.start),
		Number.POSITIVE_INFINITY,
	);
	const rows = walked.map(({ node, depth }) => ({
		span: node.event,
		depth,
		start_ms: (node.event.start - origin) / 1000,
		duration_ms: node.event.duration_nanos / 1e6,
	}));
	return {
		rows,
		total_ms: rows.reduce((most, row) => Math.max(most, row.start_ms + row.duration_ms), 0),
	};
}
