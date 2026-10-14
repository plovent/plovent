/**
 * OpenTelemetry logs (API.md §5.23), read as PostHog's logs product reads
 * them (`products/logs/backend/` at `6e7cc9f`): its records, a page at a
 * time (`LogsQueryRunner`), their count (`CountQueryRunner`), their volume
 * over time (`SparklineQueryRunner`, `CountRangesQueryRunner`), and the
 * attribute keys and values they hold (`LogAttributesQueryRunner`,
 * `LogValuesQueryRunner`).
 *
 * - **Windows are exact**, half open, to the microsecond, as PostHog's are:
 *   a log is not dated to a five-minute roll the way a question's events
 *   are. A record's arrival is within a day of its time, as intake keeps
 *   it, so a window reads the arrivals a day and an hour either side.
 * - **Filters** are PostHog's `filterGroup` as this API's filters: on a
 *   record's columns (`log`), attributes (`log_attribute`) and its resource's
 *   (`log_resource_attribute`). A resource filter holds of a record where it
 *   holds of its resource, which is PostHog's subquery over its attribute
 *   rollup asked of each row.
 * - **Suggestions** read `log_attributes`, the rollup intake writes beside
 *   the records, in ten-minute buckets.
 */

import { microsIso } from "@plovent/schema";
import { type Built, built, projectWhere, unique } from "./common.ts";
import { literal, MAX_LIMIT } from "./dialect.ts";
import {
	filterColumns,
	type FilterNode,
	filterSql,
	type PropertyFilter,
	type RowContext,
} from "./filters.ts";
import type { BuildOptions, QueryPlan, Scan } from "./types.ts";

/** A window in epoch microseconds, from its start, included, to its end, not. */
export interface LogsWindow {
	from: number;
	to: number;
}

/** What a logs read keeps of the records. */
export interface LogsScope {
	window: LogsWindow;
	/** PostHog's `serviceNames`: any of them. */
	services?: readonly string[];
	/** PostHog's `severityLevels`: any of them. */
	severities?: readonly string[];
	/** PostHog's `searchTerm`: in the body, any case. */
	search?: string;
	resourceFingerprint?: string;
	filters?: FilterNode;
	/** PostHog's `liveLogsCheckpoint`: records that arrived at or after it, epoch microseconds. */
	checkpoint?: number;
}

const SECOND_MICROS = 1_000_000;
const HOUR_MICROS = 3600 * SECOND_MICROS;

/**
 * How far a record's arrival may be from its time: intake moves a time more
 * than a day off to arrival, and the stream takes up to an hour more.
 */
export const ARRIVAL_SLACK_MICROS = 25 * HOUR_MICROS;

/** A time to the microsecond, as SQL. */
export function microsSql(micros: number): string {
	return `TIMESTAMP '${microsIso(micros).replace("T", " ").replace("Z", "")}'`;
}

/** A time from the engine, as epoch microseconds; null for none. */
export function readMicros(value: unknown): number | null {
	if (typeof value === "number") return value * 1000;
	if (value instanceof Date) return value.getTime() * 1000;
	const match =
		/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/.exec(
			String(value),
		);
	if (!match) return null;
	const seconds = Date.parse(`${match[1]}T${match[2]}${match[4] ?? "Z"}`);
	if (Number.isNaN(seconds)) return null;
	const fraction = Number((match[3] ?? "").slice(0, 6).padEnd(6, "0"));
	return seconds * 1000 + fraction;
}

/** A time as PostHog's API writes one: RFC 3339 in UTC, the microseconds only where there are some. */
export function microsAnswer(micros: number): string {
	const text = microsIso(micros);
	return text.endsWith(".000000Z") ? `${text.slice(0, -8)}Z` : text;
}

const ROW = "l.";

function rowContext(b: Built): RowContext {
	return { dialect: b.dialect, events: ROW };
}

/**
 * The project's records, of the arrivals a window's records can have: what
 * skips the files of every other day.
 */
function arrivalWhere(window: LogsWindow, b: Built): string[] {
	return [
		projectWhere(b.project, ROW),
		`${ROW}__ingest_ts >= ${microsSql(window.from - ARRIVAL_SLACK_MICROS)}`,
		`${ROW}__ingest_ts < ${microsSql(window.to + ARRIVAL_SLACK_MICROS)}`,
	];
}

/** Every filter of a scope but its time. */
function scopeWhere(scope: LogsScope, row: RowContext): string[] {
	const where: string[] = [];
	if (scope.services && scope.services.length > 0) {
		where.push(`${ROW}service_name IN (${scope.services.map(literal).join(", ")})`);
	}
	if (scope.resourceFingerprint !== undefined) {
		where.push(`${ROW}resource_fingerprint = ${literal(scope.resourceFingerprint)}`);
	}
	if (scope.filters) where.push(filterSql(scope.filters, row));
	if (scope.search) {
		where.push(`strpos(lower(${ROW}body), lower(${literal(scope.search)})) > 0`);
	}
	if (scope.severities && scope.severities.length > 0) {
		where.push(`${ROW}severity_text IN (${scope.severities.map(literal).join(", ")})`);
	}
	if (scope.checkpoint !== undefined) {
		where.push(`${ROW}observed_timestamp >= ${microsSql(scope.checkpoint)}`);
	}
	return where;
}

/** The window's records, exactly. */
function windowWhere(window: LogsWindow): string[] {
	return [
		`${ROW}timestamp >= ${microsSql(window.from)}`,
		`${ROW}timestamp < ${microsSql(window.to)}`,
	];
}

function planOf(
	sql: string,
	window: LogsWindow,
	columns: Iterable<string>,
	table: "logs" | "log_attributes" = "logs",
): QueryPlan {
	const reads = unique([...columns, "project_id", "__ingest_ts"]);
	const scan: Scan = {
		table,
		columns: reads,
		ingest: {
			from: new Date(Math.floor((window.from - ARRIVAL_SLACK_MICROS) / 1000)),
			to: new Date(Math.ceil((window.to + ARRIVAL_SLACK_MICROS) / 1000)),
		},
	};
	return { sql, reads, tables: [table], source: "raw", scans: [scan] };
}

function scopeColumns(scope: LogsScope, row: RowContext): string[] {
	return [
		"timestamp",
		...(scope.services?.length ? ["service_name"] : []),
		...(scope.resourceFingerprint === undefined ? [] : ["resource_fingerprint"]),
		...(scope.filters ? filterColumns(scope.filters, row) : []),
		...(scope.search ? ["body"] : []),
		...(scope.severities?.length ? ["severity_text"] : []),
		...(scope.checkpoint === undefined ? [] : ["observed_timestamp"]),
	];
}

// ---------------------------------------------------------------------------
// Records.

/** The columns a page shows, as PostHog's `LogMessage` names them. */
const RECORD_COLUMNS = [
	"uuid",
	"trace_id",
	"span_id",
	"body",
	"attributes",
	"timestamp",
	"observed_timestamp",
	"severity_text",
	"severity_number",
	"resource_attributes",
	"resource_fingerprint",
	"instrumentation_scope",
	"event_name",
] as const;

export interface LogsPage {
	/** `latest`, newest first, unless `earliest`. */
	order: "latest" | "earliest";
	/** The rows a page shows: one more is read, which says there is a next. */
	limit: number;
	/** The last row shown: a page starts after it. */
	after?: { timestamp: number; uuid: string };
	/** PostHog's `excludeAttributes`: the two maps answered empty. */
	excludeAttributes?: boolean;
}

/**
 * A page of records: newest or oldest first, ties by uuid, after the last
 * row of the page before, one more than shown.
 */
export function logsQuery(scope: LogsScope, page: LogsPage, given: BuildOptions): QueryPlan {
	const b = built(given);
	const row = rowContext(b);
	const where = [
		...arrivalWhere(scope.window, b),
		...windowWhere(scope.window),
		...scopeWhere(scope, row),
	];
	const direction = page.order === "earliest" ? "ASC" : "DESC";
	if (page.after) {
		const at = microsSql(page.after.timestamp);
		const uuid = literal(page.after.uuid);
		const past = page.order === "earliest" ? ">" : "<";
		where.push(
			`(${ROW}timestamp ${past} ${at} OR (${ROW}timestamp = ${at} AND ${ROW}uuid ${past} ${uuid}))`,
		);
	}
	const select = RECORD_COLUMNS.map((column) =>
		page.excludeAttributes && (column === "attributes" || column === "resource_attributes")
			? `'{}' AS ${column}`
			: `${ROW}${column}`,
	);
	const sql = `SELECT ${select.join(", ")}
FROM ${b.catalog.logs} l
WHERE ${where.join("\n  AND ")}
ORDER BY ${ROW}timestamp ${direction}, ${ROW}uuid ${direction}
LIMIT ${Math.max(1, Math.floor(page.limit)) + 1}`;
	return planOf(sql, scope.window, [...RECORD_COLUMNS, ...scopeColumns(scope, row)]);
}

/** PostHog's `CountQueryRunner`: the window's records, exactly. */
export function logsCountQuery(scope: LogsScope, given: BuildOptions): QueryPlan {
	const b = built(given);
	const row = rowContext(b);
	const where = [
		...arrivalWhere(scope.window, b),
		...windowWhere(scope.window),
		...scopeWhere(scope, row),
	];
	const sql = `SELECT count(*) AS count
FROM ${b.catalog.logs} l
WHERE ${where.join("\n  AND ")}`;
	return planOf(sql, scope.window, scopeColumns(scope, row));
}

// ---------------------------------------------------------------------------
// Volume over time.

/** The intervals PostHog's picker chooses among, in seconds. */
const INTERVALS = [
	1,
	5,
	10,
	...[1, 2, 5, 10, 15, 30, 60, 120, 240, 360, 720, 1440].map((m) => m * 60),
];

/**
 * PostHog's adaptive interval (`LogsQueryRunnerMixin.query_date_range`):
 * the one nearest the window over `target` buckets, the shorter of two as
 * near, in seconds; whole minutes once the step is a minute or more.
 */
export function logsInterval(window: LogsWindow, target: number): number {
	const step = (window.to - window.from) / SECOND_MICROS / target;
	let best = INTERVALS[0] as number;
	for (const seconds of INTERVALS) {
		const distance = Math.abs(seconds - step);
		const bestDistance = Math.abs(best - step);
		if (distance < bestDistance || (distance === bestDistance && seconds < best)) best = seconds;
	}
	// Under a minute's step, seconds; at a minute or more, its whole minutes.
	return step >= 60 ? Math.floor(best / 60) * 60 : best;
}

/** A time's bucket: its epoch seconds, floored to the interval since 1970, as `toStartOfInterval`. */
function bucketSql(interval: number): string {
	return `CAST(floor(date_part('epoch', ${ROW}timestamp) / ${interval}.0) AS BIGINT) * ${interval}`;
}

/** PostHog's label for the values past the top ten: `BREAKDOWN_OTHER_STRING_LABEL`. */
export const BREAKDOWN_OTHER_LABEL = "$$_posthog_breakdown_other_$$";

/** The breakdown values a sparkline keeps on their own: PostHog's `SPARKLINE_TOP_BREAKDOWN_VALUES`. */
export const SPARKLINE_TOP_VALUES = 10;

export interface Sparkline {
	/** The bucket width, in seconds (`logsInterval`). */
	interval: number;
	/** `severity` or `service`. */
	breakdown: "severity" | "service";
	/** Which values keep their own line: the most records, or the most bytes. */
	rankBy: "count" | "bytes";
}

/**
 * PostHog's `SparklineQueryRunner`, but its spine: each bucket's records by
 * severity or service, the ten values with the most records (or bytes) kept
 * and the rest summed as `$$_posthog_breakdown_other_$$`. A bucket is
 * counted from the window's start floored to the interval to the bucket
 * the window's end is in, as PostHog's `time >= start AND time <= date_to`
 * counts; the buckets shown (`sparklineBuckets`) cut off the last where the
 * window ends on its start.
 */
export function logsSparklineQuery(
	scope: LogsScope,
	sparkline: Sparkline,
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const row = rowContext(b);
	const step = sparkline.interval * SECOND_MICROS;
	const start = Math.floor(scope.window.from / step) * step;
	const last = Math.floor(scope.window.to / step) * step;
	const read: LogsWindow = { from: start, to: last + step };
	const field = sparkline.breakdown === "service" ? "service_name" : "severity_text";
	const where = [
		...arrivalWhere(read, b),
		...windowWhere(read),
		`${ROW}timestamp <= ${microsSql(Math.max(scope.window.to, start))}`,
		...scopeWhere(scope, row),
	];
	const rank = sparkline.rankBy === "bytes" ? "bytes" : "records";
	const sql = `SELECT bucket, CASE WHEN place <= ${SPARKLINE_TOP_VALUES} THEN value ELSE ${literal(BREAKDOWN_OTHER_LABEL)} END AS value,
    sum(records) AS records, sum(bytes) AS bytes
FROM (
    SELECT bucket, value, records, bytes,
        dense_rank() OVER (ORDER BY total DESC, value ASC) AS place
    FROM (
        SELECT bucket, value, records, bytes, sum(${rank}) OVER (PARTITION BY value) AS total
        FROM (
            SELECT ${bucketSql(sparkline.interval)} AS bucket, ${ROW}${field} AS value,
                count(*) AS records, sum(${ROW}bytes_uncompressed) AS bytes
            FROM ${b.catalog.logs} l
            WHERE ${where.join("\n              AND ")}
            GROUP BY 1, 2
        ) counted
    ) totalled
) ranked
GROUP BY 1, 2
LIMIT ${MAX_LIMIT}`;
	return planOf(sql, read, [...scopeColumns(scope, row), field, "bytes_uncompressed"]);
}

/**
 * The buckets a sparkline shows, epoch seconds: from the window's start
 * floored to the interval to the bucket a second before its end is in, at
 * least one.
 */
export function sparklineBuckets(window: LogsWindow, interval: number): number[] {
	const start = Math.floor(window.from / SECOND_MICROS / interval) * interval;
	const end = Math.max(
		start,
		Math.floor((window.to - SECOND_MICROS) / SECOND_MICROS / interval) * interval,
	);
	const out: number[] = [];
	for (let at = start; at <= end; at += interval) out.push(at);
	return out;
}

/** PostHog's `CountRangesQueryRunner`: each bucket with a record in the window, exactly. */
export function logsCountRangesQuery(
	scope: LogsScope,
	interval: number,
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const row = rowContext(b);
	const where = [
		...arrivalWhere(scope.window, b),
		...windowWhere(scope.window),
		...scopeWhere(scope, row),
	];
	const sql = `SELECT ${bucketSql(interval)} AS bucket, count(*) AS records
FROM ${b.catalog.logs} l
WHERE ${where.join("\n  AND ")}
GROUP BY 1
ORDER BY 1
LIMIT ${MAX_LIMIT}`;
	return planOf(sql, scope.window, scopeColumns(scope, row));
}

/** Whether a project has a log at all: PostHog's `HasLogsQueryRunner`. */
export function hasLogsQuery(given: BuildOptions): QueryPlan {
	const b = built(given);
	return {
		sql: `SELECT 1 AS found FROM ${b.catalog.logs} l WHERE ${projectWhere(b.project, ROW)} LIMIT 1`,
		reads: ["project_id"],
		tables: ["logs"],
		source: "raw",
		scans: [{ table: "logs", columns: ["project_id"] }],
	};
}

// ---------------------------------------------------------------------------
// Attribute keys and values: the rollup.

/** The rollup's buckets, as PostHog's: ten minutes. */
const BUCKET_MICROS = 600 * SECOND_MICROS;

/**
 * What a suggestion keeps of the rollup: PostHog's `where()` of its
 * attributes and values runners. Its service names, its column filters on
 * severity and service, and its resource filters: resources with a row for
 * each positive filter, less those with a row for any negative filter's
 * contrary, which the caller has turned positive (`is_not` to `exact`).
 */
export interface SuggestionScope {
	window: LogsWindow;
	services?: readonly string[];
	/** `log` filters on `severity_text` and `service_name`, the rollup's own columns. */
	columns?: FilterNode;
	resource?: { positive: PropertyFilter[]; negative: PropertyFilter[] };
}

/**
 * Which attributes a suggestion reads of the rollup: a log record's (`log`)
 * or its resource's (`resource`), or a span's (`span`) or its resource's
 * (`span_resource`), which spans' intake counts into the same table.
 */
export type AttributeType = "log" | "resource" | "span" | "span_resource";

/** The rollup's buckets a window reads: from its start's bucket to the one after its end's. */
export function bucketWhere(window: LogsWindow, alias: string): string[] {
	const from = Math.floor(window.from / BUCKET_MICROS) * BUCKET_MICROS;
	const to = Math.floor(window.to / BUCKET_MICROS) * BUCKET_MICROS + BUCKET_MICROS;
	return [`${alias}time_bucket >= ${microsSql(from)}`, `${alias}time_bucket <= ${microsSql(to)}`];
}

/** A scope's services and column filters, over the rollup row `alias` names. */
function rollupWhere(scope: SuggestionScope, b: Built, alias: string): string[] {
	const where: string[] = [];
	if (scope.services && scope.services.length > 0) {
		where.push(`${alias}service_name IN (${scope.services.map(literal).join(", ")})`);
	}
	if (scope.columns) where.push(filterSql(scope.columns, { dialect: b.dialect, events: alias }));
	return where;
}

/**
 * A resource filter, over a rollup row: its key's row, and, but for
 * `is_set`, its value as the filter asks.
 */
function rollupResourceTest(filter: PropertyFilter, b: Built): string {
	const key = `r.attribute_type = 'resource' AND r.attribute_key = ${literal(filter.key)}`;
	if (filter.operator === "is_set") return `(${key})`;
	const value = filterSql({ ...filter, type: "log", key: "attribute_value" } as PropertyFilter, {
		dialect: b.dialect,
		events: "r.",
	});
	return `(${key} AND ${value})`;
}

/**
 * PostHog's resource filter over the rollup (`_generate_resource_attribute_filters`):
 * resources with a row matching each positive filter, less those with a row
 * matching any negative one's contrary, each in the window and the scope.
 */
function resourceWhere(scope: SuggestionScope, b: Built, alias: string): string[] {
	const resource = scope.resource;
	if (!resource) return [];
	const subquery = (filters: PropertyFilter[], having: "AND" | "OR") => {
		const tests = filters.map((filter) => rollupResourceTest(filter, b));
		const where = [
			projectWhere(b.project, "r."),
			...bucketWhere(scope.window, "r."),
			...rollupWhere(scope, b, "r."),
			`(${tests.join(" OR ")})`,
		];
		return `SELECT r.resource_fingerprint FROM ${b.catalog.log_attributes} r
        WHERE ${where.join(" AND ")}
        GROUP BY r.resource_fingerprint
        HAVING ${tests.map((test) => `sum(CASE WHEN ${test} THEN 1 ELSE 0 END) > 0`).join(` ${having} `)}`;
	};
	const out: string[] = [];
	if (resource.positive.length > 0) {
		out.push(`${alias}resource_fingerprint IN (${subquery(resource.positive, "AND")})`);
	}
	if (resource.negative.length > 0) {
		out.push(`${alias}resource_fingerprint NOT IN (${subquery(resource.negative, "OR")})`);
	}
	return out;
}

/** The project's rollup rows a suggestion reads. */
function suggestionWhere(scope: SuggestionScope, b: Built): string[] {
	return [
		projectWhere(b.project, "a."),
		...bucketWhere(scope.window, "a."),
		...rollupWhere(scope, b, "a."),
		...resourceWhere(scope, b, "a."),
	];
}

/** Where a key is searched for, as PostHog's `ILIKE '%search%'`, its wildcards taken literally. */
function containsSql(column: string, search: string): string {
	return `strpos(lower(${column}), lower(${literal(search)})) > 0`;
}

/**
 * PostHog's `LogAttributesQueryRunner`, keys only: each key of `type` in the
 * window, with how many records had it, those whose name holds `search`.
 * The answer orders and pages them (`orderKeys`).
 */
export function logAttributeKeysQuery(
	scope: SuggestionScope,
	ask: { type: AttributeType; search?: string; keys?: readonly string[] },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const where = [
		...suggestionWhere(scope, b),
		`a.attribute_type = ${literal(ask.type)}`,
		...(ask.search ? [containsSql("a.attribute_key", ask.search)] : []),
		...(ask.keys && ask.keys.length > 0
			? [`a.attribute_key IN (${ask.keys.map(literal).join(", ")})`]
			: []),
	];
	const sql = `SELECT a.attribute_key AS name, sum(a.attribute_count) AS records
FROM ${b.catalog.log_attributes} a
WHERE ${where.join("\n  AND ")}
GROUP BY a.attribute_key
LIMIT ${MAX_LIMIT}`;
	return planOf(
		sql,
		scope.window,
		["time_bucket", "attribute_type", "attribute_key", "attribute_count"],
		"log_attributes",
	);
}

/**
 * The value search's other half: keys whose values hold `search` and whose
 * names do not, each with its most frequent such value.
 */
export function logAttributeValueMatchesQuery(
	scope: SuggestionScope,
	ask: { type: AttributeType; search: string; keys?: readonly string[] },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const where = [
		...suggestionWhere(scope, b),
		`a.attribute_type = ${literal(ask.type)}`,
		containsSql("a.attribute_value", ask.search),
		`NOT ${containsSql("a.attribute_key", ask.search)}`,
		...(ask.keys && ask.keys.length > 0
			? [`a.attribute_key IN (${ask.keys.map(literal).join(", ")})`]
			: []),
	];
	const sql = `SELECT a.attribute_key AS name, a.attribute_value AS value, sum(a.attribute_count) AS records
FROM ${b.catalog.log_attributes} a
WHERE ${where.join("\n  AND ")}
GROUP BY a.attribute_key, a.attribute_value
LIMIT ${MAX_LIMIT}`;
	return planOf(
		sql,
		scope.window,
		["time_bucket", "attribute_type", "attribute_key", "attribute_value", "attribute_count"],
		"log_attributes",
	);
}

/** PostHog's `LogValuesQueryRunner`: a key's values in the window, those holding `search`. */
export function logAttributeValuesQuery(
	scope: SuggestionScope,
	ask: { type: AttributeType; key: string; search?: string },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const where = [
		...suggestionWhere(scope, b),
		`a.attribute_type = ${literal(ask.type)}`,
		`a.attribute_key = ${literal(ask.key)}`,
		...(ask.search ? [containsSql("a.attribute_value", ask.search)] : []),
	];
	const sql = `SELECT a.attribute_value AS name, sum(a.attribute_count) AS records
FROM ${b.catalog.log_attributes} a
WHERE ${where.join("\n  AND ")}
GROUP BY a.attribute_value
LIMIT ${MAX_LIMIT}`;
	return planOf(
		sql,
		scope.window,
		["time_bucket", "attribute_type", "attribute_key", "attribute_value", "attribute_count"],
		"log_attributes",
	);
}

/**
 * ClickHouse's `splitByNonAlpha(lower(text))`: the text cut at every
 * character that is not an ASCII letter or digit, the empty pieces left out.
 */
export function nonAlphaTokens(text: string): string[] {
	return text
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((token) => token !== "");
}

/**
 * PostHog's order of suggested names: the one that is the search, then
 * those with it as a word, then the most records, then by name.
 */
export function orderSuggestions<T extends { name: string; records: number }>(
	rows: readonly T[],
	search: string,
): T[] {
	const exact = search.toLowerCase();
	const rank = (row: T) => [
		row.name.toLowerCase() === exact ? 1 : 0,
		nonAlphaTokens(row.name).includes(exact) ? 1 : 0,
	];
	return [...rows].sort((a, b) => {
		const [ea, ta] = rank(a) as [number, number];
		const [eb, tb] = rank(b) as [number, number];
		return (
			eb - ea ||
			tb - ta ||
			b.records - a.records ||
			(a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
		);
	});
}

/** A row's number from the engine. */
export function countOf(value: unknown): number {
	return typeof value === "bigint" ? Number(value) : Number(value ?? 0);
}

// ---------------------------------------------------------------------------
// Logs alerts' checks (API.md §5.41): PostHog's `BatchedAlertCheckQuery` and
// `AlertCheckQuery` (`products/logs/backend/alert_check_query.py` at
// `019dfc5109`). One query a project a tick counts every due alert's records
// in each of its windows; the `WHERE` is the project, the union of the
// alerts' scopes, their lookback and its arrivals, so it is priced as a
// logs question is.

/** What a logs alert counts: §5.23's scope, its window apart. */
export type LogsAlertScope = Pick<LogsScope, "services" | "severities" | "filters">;

const MINUTE_MICROS = 60 * SECOND_MICROS;

/** PostHog's `rolling_check_lookback_minutes`: the newest window, and a cadence for each window before it. */
export function logsAlertLookbackMinutes(
	windowMinutes: number,
	cadenceMinutes: number,
	periods: number,
): number {
	return windowMinutes + (periods - 1) * cadenceMinutes;
}

/**
 * PostHog's `_rolling_check_ranges`: M windows of `windowMinutes` ending at
 * `dateTo`, a cadence earlier, …, oldest first, half open; epoch µs.
 */
export function logsAlertRanges(
	dateTo: number,
	windowMinutes: number,
	periods: number,
	cadenceMinutes = 5,
): LogsWindow[] {
	const ranges: LogsWindow[] = [];
	for (let k = periods - 1; k >= 0; k--) {
		const to = dateTo - k * cadenceMinutes * MINUTE_MICROS;
		ranges.push({ from: to - windowMinutes * MINUTE_MICROS, to });
	}
	return ranges;
}

/** One alert's predicate: its scope, its filters and severities as a logs question's. */
function alertWhere(scope: LogsAlertScope, row: RowContext): string {
	const where = scopeWhere({ window: { from: 0, to: 0 }, ...scope }, row);
	return where.length > 0 ? where.join(" AND ") : "TRUE";
}

/** The span every alert's windows cover between them. */
function spanOf(ranges: readonly LogsWindow[]): LogsWindow {
	return {
		from: Math.min(...ranges.map((range) => range.from)),
		to: Math.max(...ranges.map((range) => range.to)),
	};
}

/**
 * `execute_rolling_checks`, batched: one row, `alert_{i}_period_{j}` the
 * records of alert i in its window j, each half open. The outer `WHERE` is
 * the project, the arrivals of the span, the span, and the union of the
 * alerts' scopes, so the files of every other day and service are skipped.
 */
export function logsAlertCountsQuery(
	alerts: ReadonlyArray<{ scope: LogsAlertScope; ranges: readonly LogsWindow[] }>,
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const row = rowContext(b);
	const ranges = alerts.flatMap((alert) => alert.ranges);
	// PostHog's `BatchedAlertCheckQuery` refuses an empty cohort; without a window there is no span.
	if (ranges.length === 0) throw new Error("a logs alerts' check counts at least one alert");
	const span = spanOf(ranges);
	const predicates = alerts.map((alert) => alertWhere(alert.scope, row));
	const columns = alerts.flatMap((alert, i) =>
		alert.ranges.map(
			(range, j) =>
				`sum(CASE WHEN (${predicates[i]}) AND ${windowWhere(range).join(" AND ")} THEN 1 ELSE 0 END) AS alert_${i}_period_${j}`,
		),
	);
	const where = [
		...arrivalWhere(span, b),
		...windowWhere(span),
		`(${predicates.map((one) => `(${one})`).join(" OR ")})`,
	];
	const sql = `SELECT ${columns.join(",\n  ")}
FROM ${b.catalog.logs} l
WHERE ${where.join("\n  AND ")}`;
	const read = alerts.flatMap((alert) => scopeColumns({ window: span, ...alert.scope }, row));
	return planOf(sql, span, read);
}

/** The batched query's row read: each alert's count in each of its windows, oldest first; 0 without a row. */
export function logsAlertCounts(
	row: Record<string, unknown> | undefined,
	alerts: ReadonlyArray<{ ranges: readonly LogsWindow[] }>,
): number[][] {
	return alerts.map((alert, i) =>
		alert.ranges.map((_, j) => (row ? countOf(row[`alert_${i}_period_${j}`]) : 0)),
	);
}

/**
 * `execute_bucketed`, for a simulation: an alert's records a bucket of
 * `intervalMinutes`, the buckets cut from the epoch, as PostHog's
 * `toStartOfInterval` cuts them from midnight UTC; only buckets with records.
 */
export function logsAlertBucketsQuery(
	scope: LogsAlertScope,
	window: LogsWindow,
	intervalMinutes: number,
	given: BuildOptions,
	limit = 10_000,
): QueryPlan {
	const b = built(given);
	const row = rowContext(b);
	const where = [...arrivalWhere(window, b), ...windowWhere(window), alertWhere(scope, row)];
	const sql = `SELECT ${bucketSql(intervalMinutes * 60)} AS bucket, count(*) AS records
FROM ${b.catalog.logs} l
WHERE ${where.join("\n  AND ")}
GROUP BY 1
ORDER BY 1
LIMIT ${Math.max(1, Math.floor(limit))}`;
	return planOf(sql, window, scopeColumns({ window, ...scope }, row));
}

/**
 * The buckets a simulation replays, PostHog's `_fill_empty_buckets`: every
 * bucket from the one `window.from` is in to the one `window.to` is in,
 * those before `window.from` left out, 0 where there were no records; µs.
 */
export function logsAlertBuckets(
	rows: ReadonlyArray<Record<string, unknown>>,
	window: LogsWindow,
	intervalMinutes: number,
): Array<{ start: number; count: number }> {
	const step = intervalMinutes * MINUTE_MICROS;
	const counts = new Map<number, number>();
	for (const one of rows) counts.set(countOf(one.bucket) * SECOND_MICROS, countOf(one.records));
	const buckets: Array<{ start: number; count: number }> = [];
	for (let at = Math.floor(window.from / step) * step; at <= window.to; at += step) {
		const count = counts.get(at);
		if (count !== undefined) buckets.push({ start: at, count });
		else if (at >= window.from) buckets.push({ start: at, count: 0 });
	}
	return buckets;
}

/** How far behind a check's due time the newest arrival may be and still end its window: logs land on a five-minute roll. */
export const LOGS_ALERT_MAX_STALENESS_MS = 10 * 60_000;

/**
 * PostHog's `resolve_alert_date_to`: a check's windows end at its due time,
 * or at the newest committed arrival where that is earlier and within ten
 * minutes of it (PostHog's Kafka checkpoint, within five). Epoch ms.
 */
export function resolveLogsAlertDateTo(
	nextCheckAt: number,
	newestArrival: number | null,
	maxStalenessMs = LOGS_ALERT_MAX_STALENESS_MS,
): number {
	if (newestArrival === null || nextCheckAt - newestArrival > maxStalenessMs) return nextCheckAt;
	return Math.min(nextCheckAt, newestArrival);
}

/**
 * The newest arrival a table's live files hold, epoch ms: the largest
 * `__ingest_ts` bound of its data files, what R2 SQL can read up to now;
 * null where none says. Delete files are left out: one without bounds of
 * its own stands in its partition's whole day. A logs alert's check ends
 * its windows there, read from the manifests the estimator keeps anyway.
 */
export function newestArrival(files: {
	files: ReadonlyArray<{ content: number; ingest: { max: number } | null }>;
}): number | null {
	let newest: number | null = null;
	for (const file of files.files) {
		if (file.content !== 0 || !file.ingest) continue;
		if (newest === null || file.ingest.max > newest) newest = file.ingest.max;
	}
	return newest;
}
