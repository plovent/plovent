/**
 * OpenTelemetry metrics (API.md §5.24), read as PostHog's metrics product
 * reads them (`products/metrics/backend/` at `6e7cc9f`): a metric's points
 * over time (`MetricQueryRunner`), its raw points (`MetricEventSamplesQueryRunner`),
 * the names and attributes there are (`MetricNamesQueryRunner`,
 * `MetricAttributeKeysQueryRunner`, `MetricAttributeValuesQueryRunner`) and
 * what is arriving (`MetricsOverviewQueryRunner`, `HasMetricsQueryRunner`).
 *
 * - **A series** is its points grouped by `series_fingerprint`, its labels on
 *   each of them: where PostHog filters and groups by the labels it keeps in
 *   `metric_series`, these read each point's own, which are the same for
 *   every point of a series.
 * - **Every aggregation is per series first**: a series' last value in each
 *   bucket, then those across series; a counter's increase, point by point,
 *   resets counted as their value; a histogram's bucket counts likewise.
 * - **Buckets** are cut in the question's time zone: from the day's start in
 *   whole steps, a week from its Monday, as PostHog's `_align_to_interval`
 *   and ClickHouse's `toStartOfInterval` cut them; answers are their starts
 *   in epoch seconds.
 * - **Histogram arrays** are the JSON text intake writes, `[3,4,2,1]`, read
 *   with string functions both engines have: element `i` is the `i + 1`th
 *   comma-separated part.
 * - **Names and attribute keys** read `metric_attributes`, the rollup intake
 *   writes beside the points, by the hour.
 */

import { type Built, built, projectWhere, unique } from "./common.ts";
import { isUtc, literal, MAX_LIMIT } from "./dialect.ts";
import { ARRIVAL_SLACK_MICROS, microsSql } from "./logs.ts";
import type { BuildOptions, QueryPlan, Scan } from "./types.ts";

/** A window in epoch microseconds, from its start, included, to its end, not. */
export interface MetricsWindow {
	from: number;
	to: number;
}

/** PostHog's interval ladder, finest first, each in seconds. */
export const METRIC_INTERVALS = {
	second: 1,
	minute: 60,
	minute_5: 300,
	minute_15: 900,
	hour: 3600,
	hour_6: 21_600,
	day: 86_400,
	week: 604_800,
} as const;

export type MetricInterval = keyof typeof METRIC_INTERVALS;

/** Where a label is read: the resource's attributes, the point's, or the resource's unless empty. */
export type MetricLabelScope = "resource" | "attribute" | "auto";

export interface MetricLabel {
	key: string;
	scope: MetricLabelScope;
}

/** PostHog's `MetricFilter`: one label against a value, or a pattern. */
export interface MetricFilter extends MetricLabel {
	op: "eq" | "neq" | "regex" | "not_regex";
	value: string;
}

/** Which points a read takes. */
export interface MetricPoints {
	window: MetricsWindow;
	/** One metric, or any of these; every metric where neither is given. */
	metricNames?: readonly string[];
	metricType?: string;
	filters?: readonly MetricFilter[];
	/** Upper-case hex, as kept. */
	traceId?: string;
	spanId?: string;
}

const M = "m.";

/** The keys that name the service: both read the column intake fills. */
const SERVICE_KEYS = new Set(["service_name", "service.name"]);

/** PostHog's `attribute_field`: a missing key reads as the empty string, as a ClickHouse map's does. */
export function labelSql(label: MetricLabel, b: Built): string {
	if (SERVICE_KEYS.has(label.key)) return `${M}service_name`;
	const resource = `coalesce(${b.dialect.jsonText(`${M}resource_attributes`, literal(label.key))}, '')`;
	const point = `coalesce(${b.dialect.jsonText(`${M}attributes`, literal(label.key))}, '')`;
	if (label.scope === "resource") return resource;
	if (label.scope === "attribute") return point;
	return `CASE WHEN ${resource} <> '' THEN ${resource} ELSE ${point} END`;
}

/** PostHog's `_filter_condition`: negative operators hold of a series without the key. */
function filterSql(filter: MetricFilter, b: Built): string {
	const field = labelSql(filter, b);
	const value = literal(filter.value);
	switch (filter.op) {
		case "eq":
			return `${field} = ${value}`;
		case "neq":
			return `${field} <> ${value}`;
		case "regex":
			return b.dialect.regex(field, value);
		case "not_regex":
			return `NOT ${b.dialect.regex(field, value)}`;
	}
}

/**
 * The project's rows, of the arrivals a window's points can have: intake
 * keeps a point within a day of its arrival.
 */
function arrivalWhere(window: MetricsWindow, b: Built, alias = M): string[] {
	return [
		projectWhere(b.project, alias),
		`${alias}__ingest_ts >= ${microsSql(window.from - ARRIVAL_SLACK_MICROS)}`,
		`${alias}__ingest_ts < ${microsSql(window.to + ARRIVAL_SLACK_MICROS)}`,
	];
}

function pointsWhere(points: MetricPoints, b: Built): string[] {
	const where = [
		...arrivalWhere(points.window, b),
		`${M}timestamp >= ${microsSql(points.window.from)}`,
		`${M}timestamp < ${microsSql(points.window.to)}`,
	];
	const names = points.metricNames ?? [];
	if (names.length === 1) where.push(`${M}metric_name = ${literal(names[0] as string)}`);
	else if (names.length > 1) where.push(`${M}metric_name IN (${names.map(literal).join(", ")})`);
	if (points.metricType !== undefined)
		where.push(`${M}metric_type = ${literal(points.metricType)}`);
	for (const filter of points.filters ?? []) where.push(filterSql(filter, b));
	if (points.traceId !== undefined) where.push(`${M}trace_id = ${literal(points.traceId)}`);
	if (points.spanId !== undefined) where.push(`${M}span_id = ${literal(points.spanId)}`);
	return where;
}

function pointsColumns(points: MetricPoints): string[] {
	const labels = (points.filters ?? []).flatMap((filter) =>
		SERVICE_KEYS.has(filter.key) ? ["service_name"] : ["resource_attributes", "attributes"],
	);
	return [
		"timestamp",
		"metric_name",
		...(points.metricType === undefined ? [] : ["metric_type"]),
		...labels,
		...(points.traceId === undefined ? [] : ["trace_id"]),
		...(points.spanId === undefined ? [] : ["span_id"]),
	];
}

function labelColumns(labels: readonly MetricLabel[]): string[] {
	return labels.flatMap((label) =>
		SERVICE_KEYS.has(label.key) ? ["service_name"] : ["resource_attributes", "attributes"],
	);
}

function planOf(
	sql: string,
	window: MetricsWindow,
	columns: Iterable<string>,
	table: "metrics" | "metric_attributes" = "metrics",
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

/**
 * A point's bucket, as epoch seconds: in UTC, its time floored to whole
 * steps; elsewhere, its day's start in the zone and whole steps on from it,
 * a day its start, a week its Monday's.
 */
export function bucketSql(
	interval: MetricInterval,
	zone: string,
	b: Built,
	column = `${M}timestamp`,
): string {
	const step = METRIC_INTERVALS[interval];
	const epoch = (value: string) => `date_part('epoch', ${value})`;
	if (interval === "week") {
		return isUtc(zone)
			? `CAST(${epoch(`date_trunc('week', ${column})`)} AS BIGINT)`
			: `CAST(${epoch(b.dialect.periodStart("week", column, zone, "monday"))} AS BIGINT)`;
	}
	if (isUtc(zone)) return `CAST(floor(${epoch(column)} / ${step}.0) AS BIGINT) * ${step}`;
	const day = epoch(b.dialect.periodStart("day", column, zone, "monday"));
	if (interval === "day") return `CAST(${day} AS BIGINT)`;
	return `CAST(${day} + floor((${epoch(column)} - ${day}) / ${step}.0) * ${step} AS BIGINT)`;
}

/** What a time series read groups by: the bucket's interval and zone, and labels. */
export interface MetricSeriesShape {
	interval: MetricInterval;
	zone: string;
	groupBy: readonly MetricLabel[];
}

/** The rows a time series read may answer before it is refused: PostHog's `_ROW_LIMIT`. */
export const METRIC_ROW_LIMIT = 10_000;

const groupNames = (shape: MetricSeriesShape) => shape.groupBy.map((_, i) => `g${i}`);

/**
 * A value where it is finite, else none: PostHog's `_finite_or_none`, in the
 * engine, since a sum past the largest double is no number JSON carries.
 * Only a finite number less itself is zero.
 */
function finite(value: string): string {
	return `CASE WHEN (${value}) - (${value}) = 0 THEN ${value} END`;
}

// ---------------------------------------------------------------------------
// Time series.

export type InstantAggregation = "sum" | "avg" | "count" | "min" | "max" | "p95";

/**
 * PostHog's `_build_simple_query`: each series' last value in a bucket,
 * then `aggregation` across the series. `count` counts the series; `p95`
 * is ClickHouse's `quantile(0.95)` over them, linear between the two
 * nearest. Each row says the units its series had, the least and greatest.
 */
export function metricInstantQuery(
	points: MetricPoints,
	shape: MetricSeriesShape,
	aggregation: InstantAggregation,
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const groups = groupNames(shape);
	const labels = shape.groupBy.map((label, i) => `${labelSql(label, b)} AS g${i}`);
	const inner = `SELECT ${bucketSql(shape.interval, shape.zone, b)} AS bucket, ${M}series_fingerprint AS series,
            ${[...labels, ""].join(", ")}${b.dialect.last(`${M}value`, `${M}timestamp, ${M}uuid`)} AS series_value,
            min(${M}unit) AS unit_low, max(${M}unit) AS unit_high
        FROM ${b.catalog.metrics} m
        WHERE ${pointsWhere(points, b).join("\n          AND ")}
        GROUP BY ${["1", "2", ...shape.groupBy.map((_, i) => String(i + 3))].join(", ")}`;
	const keys = ["bucket", ...groups].join(", ");
	let sql: string;
	if (aggregation === "p95") {
		// ClickHouse's `quantileInterpolated`: the value at 0.95 × (n − 1),
		// between the two nearest by their distances from it.
		const position = "0.95 * (max(n) - 1)";
		const lowAt = "max(low_place)";
		const low = "max(CASE WHEN place = low_place THEN series_value END)";
		const high = "max(CASE WHEN place = low_place + 1 THEN series_value END)";
		const value = `CASE WHEN ${lowAt} + 1 >= max(n) THEN ${low}
         ELSE ${low} * (${lowAt} + 1 - ${position}) + ${high} * (${position} - ${lowAt}) END`;
		sql = `SELECT ${keys}, ${finite(value)} AS value,
    min(unit_low) AS unit_low, max(unit_high) AS unit_high
FROM (
    SELECT counted.*, floor(0.95 * (n - 1)) AS low_place
    FROM (
        SELECT s.*, row_number() OVER (PARTITION BY ${keys} ORDER BY series_value) - 1 AS place,
            count(*) OVER (PARTITION BY ${keys}) AS n
        FROM (
            ${inner}
        ) s
        WHERE series_value IS NOT NULL
    ) counted
) ranked
GROUP BY ${keys}
ORDER BY bucket
LIMIT ${METRIC_ROW_LIMIT}`;
	} else {
		const across = aggregation === "count" ? "count(*)" : `${aggregation}(series_value)`;
		sql = `SELECT ${keys}, ${finite(across)} AS value, min(unit_low) AS unit_low, max(unit_high) AS unit_high
FROM (
    ${inner}
) s
GROUP BY ${keys}
ORDER BY bucket
LIMIT ${METRIC_ROW_LIMIT}`;
	}
	return planOf(sql, points.window, [
		...pointsColumns(points),
		"series_fingerprint",
		"value",
		"uuid",
		"unit",
		...labelColumns(shape.groupBy),
	]);
}

/**
 * PostHog's `_build_counter_query`: each point's increase over the one
 * before it in its series, as read from the window's start (the lookback
 * included): a delta point's own value; none for a series' first; a value
 * below the one before, a reset, as itself. Summed over each bucket from
 * `from` on, and for `rate` divided by its seconds; a bucket with nothing
 * to sum is left out, not zero.
 */
export function metricCounterQuery(
	points: MetricPoints,
	shape: MetricSeriesShape,
	counter: { rate: boolean; from: number },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const groups = groupNames(shape);
	const labels = shape.groupBy.map((label, i) => `${labelSql(label, b)} AS g${i}`);
	const keys = ["bucket", ...groups].join(", ");
	const divisor = counter.rate ? `${METRIC_INTERVALS[shape.interval]}.0` : "1.0";
	const sql = `SELECT ${keys}, ${finite(`sum(contribution) / ${divisor}`)} AS value,
    min(unit) AS unit_low, max(unit) AS unit_high
FROM (
    SELECT bucket, ${[...groups, ""].join(", ")}unit, point_at,
        CASE WHEN temporality = 'delta' THEN point_value
             WHEN previous IS NULL THEN NULL
             WHEN point_value >= previous THEN point_value - previous
             ELSE point_value END AS contribution
    FROM (
        SELECT ${bucketSql(shape.interval, shape.zone, b)} AS bucket, ${[...labels, ""].join(", ")}${M}unit AS unit,
            ${M}timestamp AS point_at, ${M}value AS point_value, ${M}aggregation_temporality AS temporality,
            lag(${M}value) OVER (PARTITION BY ${M}series_fingerprint ORDER BY ${M}timestamp, ${M}uuid) AS previous
        FROM ${b.catalog.metrics} m
        WHERE ${pointsWhere(points, b).join("\n          AND ")}
    ) p
) c
WHERE point_at >= ${microsSql(counter.from)}
GROUP BY ${keys}
HAVING sum(contribution) IS NOT NULL
ORDER BY bucket
LIMIT ${METRIC_ROW_LIMIT}`;
	return planOf(sql, points.window, [
		...pointsColumns(points),
		"series_fingerprint",
		"value",
		"uuid",
		"unit",
		"aggregation_temporality",
		...labelColumns(shape.groupBy),
	]);
}

/** The most buckets a histogram may have here: an exponential one's two sides of 160 and its zero. */
export const MAX_HISTOGRAM_BUCKETS = 512;

/** How many elements a JSON array of numbers, as intake writes it, has. */
function arrayLength(text: string, b: Built): string {
	const length = b.dialect.textLength;
	return `CASE WHEN ${text} = '[]' THEN 0 ELSE ${length(text)} - ${length(`replace(${text}, ',', '')`)} + 1 END`;
}

/** Element `i` of such an array, as a double; none past its end. */
function arrayElement(text: string, i: number, b: Built): string {
	return `try_cast(nullif(split_part(substr(${text}, 2, ${b.dialect.textLength(text)} - 2), ',', ${i + 1}), '') AS DOUBLE)`;
}

/** How many buckets the histograms in the window have, at most. */
export function metricHistogramWidthQuery(points: MetricPoints, given: BuildOptions): QueryPlan {
	const b = built(given);
	const sql = `SELECT max(${arrayLength(`${M}histogram_counts`, b)}) AS width
FROM ${b.catalog.metrics} m
WHERE ${[...pointsWhere(points, b), `${M}histogram_counts <> '[]'`].join("\n  AND ")}`;
	return planOf(sql, points.window, [...pointsColumns(points), "histogram_counts"]);
}

/**
 * PostHog's `_build_histogram_query`: each point's bucket counts over the
 * ones before it in its series — a delta point's as they are; zeros for a
 * series' first; as they are where the layout changed or any count fell —
 * summed element by element over each bucket from `from` on (`sumForEach`),
 * `c0` to `c{width - 1}`, an element none of the bucket's points has
 * none. Each row says the least and greatest bounds its points had, empty
 * ones aside, which must agree.
 */
export function metricHistogramQuery(
	points: MetricPoints,
	shape: MetricSeriesShape,
	histogram: { from: number; width: number },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const groups = groupNames(shape);
	const labels = shape.groupBy.map((label, i) => `${labelSql(label, b)} AS g${i}`);
	const keys = ["bucket", ...groups].join(", ");
	const width = Math.max(1, Math.min(histogram.width, MAX_HISTOGRAM_BUCKETS));
	const elements = Array.from({ length: width }, (_, i) => i);
	const extracted = elements.flatMap((i) => [
		`${arrayElement("counts", i, b)} AS x${i}`,
		`${arrayElement("previous", i, b)} AS p${i}`,
	]);
	const allRose = elements.map((i) => `(${i} >= size OR x${i} >= p${i})`).join(" AND ");
	const contributions = elements.map(
		(i) => `CASE WHEN ${i} >= size THEN NULL
             WHEN temporality = 'delta' THEN x${i}
             WHEN previous IS NULL THEN 0.0
             WHEN previous_size <> size THEN x${i}
             WHEN rose THEN x${i} - p${i}
             ELSE x${i} END AS c${i}`,
	);
	const sql = `SELECT ${keys},
    min(CASE WHEN bounds <> '[]' THEN bounds END) AS bounds_low,
    max(CASE WHEN bounds <> '[]' THEN bounds END) AS bounds_high,
    ${elements.map((i) => `sum(c${i}) AS c${i}`).join(", ")},
    min(unit) AS unit_low, max(unit) AS unit_high
FROM (
    SELECT bucket, ${[...groups, ""].join(", ")}unit, bounds, point_at,
        ${contributions.join(",\n        ")}
    FROM (
        SELECT e.*, ${allRose} AS rose
        FROM (
            SELECT p.*, ${arrayLength("counts", b)} AS size,
                CASE WHEN previous IS NULL THEN 0 ELSE ${arrayLength("previous", b)} END AS previous_size,
                ${extracted.join(", ")}
            FROM (
                SELECT ${bucketSql(shape.interval, shape.zone, b)} AS bucket, ${[...labels, ""].join(", ")}${M}unit AS unit,
                    ${M}timestamp AS point_at, ${M}histogram_bounds AS bounds, ${M}histogram_counts AS counts,
                    ${M}aggregation_temporality AS temporality,
                    lag(${M}histogram_counts) OVER (PARTITION BY ${M}series_fingerprint ORDER BY ${M}timestamp, ${M}uuid) AS previous
                FROM ${b.catalog.metrics} m
                WHERE ${[...pointsWhere(points, b), `${M}histogram_counts <> '[]'`].join("\n                  AND ")}
            ) p
        ) e
    ) r
) c
WHERE point_at >= ${microsSql(histogram.from)}
GROUP BY ${keys}
ORDER BY bucket
LIMIT ${METRIC_ROW_LIMIT}`;
	return planOf(sql, points.window, [
		...pointsColumns(points),
		"series_fingerprint",
		"uuid",
		"unit",
		"histogram_bounds",
		"histogram_counts",
		"aggregation_temporality",
		...labelColumns(shape.groupBy),
	]);
}

// ---------------------------------------------------------------------------
// Points as they are.

/** The fields a sample shows, as PostHog's `MetricEventSample` names them. */
const SAMPLE_COLUMNS = [
	"timestamp",
	"metric_name",
	"metric_type",
	"value",
	"count",
	"unit",
	"aggregation_temporality",
	"is_monotonic",
	"service_name",
	"trace_id",
	"span_id",
	"attributes",
	"resource_attributes",
] as const;

/** PostHog's `MetricEventSamplesQueryRunner`: the window's points, the newest first. */
export function metricSamplesQuery(
	points: MetricPoints,
	limit: number,
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const sql = `SELECT ${SAMPLE_COLUMNS.map((column) => `${M}${column}`).join(", ")}
FROM ${b.catalog.metrics} m
WHERE ${pointsWhere(points, b).join("\n  AND ")}
ORDER BY ${M}timestamp DESC, ${M}uuid DESC
LIMIT ${Math.max(1, Math.floor(limit))}`;
	return planOf(sql, points.window, [...SAMPLE_COLUMNS, ...pointsColumns(points), "uuid"]);
}

// ---------------------------------------------------------------------------
// The rollup: names, attribute keys and values.

const HOUR_MICROS = 3_600_000_000;

/** A rollup read's arrivals: a row arrives within a day of its points, its bucket an hour. */
function rollupWindow(from: number, to: number): MetricsWindow {
	return { from: from - HOUR_MICROS, to };
}

function rollupPlan(sql: string, from: number, to: number, columns: string[]): QueryPlan {
	return planOf(sql, rollupWindow(from, to), columns, "metric_attributes");
}

/** Where a name holds `search`, any case: PostHog's `ILIKE '%search%'`, its wildcards taken literally. */
function containsSql(column: string, search: string): string {
	return `strpos(lower(${column}), lower(${literal(search)})) > 0`;
}

/** The names a project's points had since `since`, with the services that sent each (`metric_names`). */
export function metricNamesQuery(
	ask: {
		since: number;
		now: number;
		search?: string;
		names?: readonly string[];
		services?: readonly string[];
	},
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const where = [
		...arrivalWhere({ from: ask.since, to: ask.now }, b, "a."),
		`a.attribute_type = 'series'`,
		`a.attribute_key = 'service_name'`,
		`a.time_bucket >= ${microsSql(ask.since)}`,
		...(ask.search ? [containsSql("a.metric_name", ask.search)] : []),
		...(ask.names?.length ? [`a.metric_name IN (${ask.names.map(literal).join(", ")})`] : []),
		...(ask.services?.length
			? [`a.service_name IN (${ask.services.map(literal).join(", ")})`]
			: []),
	];
	const sql = `SELECT a.metric_name AS name, count(DISTINCT a.service_name) AS services
FROM ${b.catalog.metric_attributes} a
WHERE ${where.join("\n  AND ")}
GROUP BY a.metric_name
LIMIT ${MAX_LIMIT}`;
	return rollupPlan(sql, ask.since, ask.now, [
		"attribute_type",
		"attribute_key",
		"time_bucket",
		"metric_name",
		"service_name",
	]);
}

/** Each name's type, unit and last point since `since` (PostHog's details from `metric_series`). */
export function metricNameDetailsQuery(
	ask: { since: number; now: number; names: readonly string[]; services?: readonly string[] },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const where = [
		...arrivalWhere({ from: ask.since, to: ask.now }, b, "a."),
		`a.attribute_type = 'series'`,
		`a.attribute_key = 'service_name'`,
		`a.last_seen >= ${microsSql(ask.since)}`,
		`a.metric_name IN (${ask.names.map(literal).join(", ")})`,
		...(ask.services?.length
			? [`a.service_name IN (${ask.services.map(literal).join(", ")})`]
			: []),
	];
	const sql = `SELECT a.metric_name AS name, min(a.metric_type) AS metric_type, max(a.unit) AS unit,
    max(a.last_seen) AS last_seen
FROM ${b.catalog.metric_attributes} a
WHERE ${where.join("\n  AND ")}
GROUP BY a.metric_name
LIMIT ${MAX_LIMIT}`;
	return rollupPlan(sql, ask.since, ask.now, [
		"attribute_type",
		"attribute_key",
		"last_seen",
		"metric_name",
		"metric_type",
		"unit",
		"service_name",
	]);
}

/**
 * PostHog's catalog sparklines: each name's points' average in each of
 * the window's `buckets`, which are counted in whole seconds from its start.
 */
export function metricSparklinesQuery(
	ask: {
		window: MetricsWindow;
		bucketSeconds: number;
		names: readonly string[];
		services?: readonly string[];
	},
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const start = Math.floor(ask.window.from / 1_000_000);
	const where = [
		...pointsWhere({ window: ask.window, metricNames: ask.names }, b),
		...(ask.services?.length
			? [`${M}service_name IN (${ask.services.map(literal).join(", ")})`]
			: []),
	];
	const sql = `SELECT ${M}metric_name AS name,
    CAST(floor((floor(date_part('epoch', ${M}timestamp)) - ${start}) / ${ask.bucketSeconds}.0) AS BIGINT) AS bucket,
    avg(${M}value) AS value
FROM ${b.catalog.metrics} m
WHERE ${where.join("\n  AND ")}
GROUP BY 1, 2
ORDER BY 1, 2
LIMIT ${MAX_LIMIT}`;
	return planOf(sql, ask.window, ["timestamp", "metric_name", "service_name", "value"]);
}

/**
 * PostHog's attribute keys across every metric: each key's distinct values
 * in the rollup's points' and resources' attributes since `since`, and
 * `service_name`'s, by the services.
 */
export function metricAttributeKeysQuery(
	ask: { since: number; now: number; search: string },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const where = [
		...arrivalWhere({ from: ask.since, to: ask.now }, b, "a."),
		`a.attribute_type IN ('metric', 'resource')`,
		`a.time_bucket >= ${microsSql(ask.since)}`,
	];
	const service =
		ask.search === "" ||
		"service_name".includes(ask.search.toLowerCase()) ||
		"service.name".includes(ask.search.toLowerCase());
	const sql = `SELECT a.attribute_key AS name, count(DISTINCT a.attribute_value) AS value_count
FROM ${b.catalog.metric_attributes} a
WHERE ${[...where, ...(ask.search ? [containsSql("a.attribute_key", ask.search)] : [])].join("\n  AND ")}
GROUP BY a.attribute_key${
		service
			? `
UNION ALL
SELECT 'service_name' AS name, count(DISTINCT a.service_name) AS value_count
FROM ${b.catalog.metric_attributes} a
WHERE ${where.join("\n  AND ")}
HAVING count(DISTINCT a.service_name) > 0`
			: ""
	}
LIMIT ${MAX_LIMIT}`;
	return rollupPlan(sql, ask.since, ask.now, [
		"attribute_type",
		"time_bucket",
		"attribute_key",
		"attribute_value",
		"service_name",
	]);
}

/**
 * PostHog's attribute keys for one metric: each key its series have, with
 * how many values it has among the series with a point since `since`.
 */
export function metricSeriesKeysQuery(
	ask: { since: number; now: number; metricName: string; search: string },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const where = [
		...arrivalWhere({ from: ask.since, to: ask.now }, b, "a."),
		`a.attribute_type = 'series'`,
		`a.metric_name = ${literal(ask.metricName)}`,
		`a.last_seen >= ${microsSql(ask.since)}`,
		...(ask.search
			? [
					`(${containsSql("a.attribute_key", ask.search)} OR (a.attribute_key = 'service_name' AND ${containsSql("'service.name'", ask.search)}))`,
				]
			: []),
	];
	const sql = `SELECT a.attribute_key AS name, count(DISTINCT a.attribute_value) AS value_count
FROM ${b.catalog.metric_attributes} a
WHERE ${where.join("\n  AND ")}
GROUP BY a.attribute_key
LIMIT ${MAX_LIMIT}`;
	return rollupPlan(sql, ask.since, ask.now, [
		"attribute_type",
		"metric_name",
		"last_seen",
		"attribute_key",
		"attribute_value",
	]);
}

/**
 * PostHog's `MetricAttributeValuesQueryRunner`: a key's values in the
 * rollup's buckets from `from` to before `to`, with how many points had
 * each; `service_name` and `service.name` the services, counted over every
 * attribute.
 */
export function metricAttributeValuesQuery(
	ask: { from: number; to: number; key: string; search: string },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const service = SERVICE_KEYS.has(ask.key);
	const column = service ? "a.service_name" : "a.attribute_value";
	const where = [
		...arrivalWhere({ from: ask.from, to: ask.to }, b, "a."),
		`a.attribute_type IN ('metric', 'resource')`,
		`a.time_bucket >= ${microsSql(ask.from)}`,
		`a.time_bucket < ${microsSql(ask.to)}`,
		...(service ? [] : [`a.attribute_key = ${literal(ask.key)}`]),
		...(ask.search ? [containsSql(column, ask.search)] : []),
	];
	const sql = `SELECT ${column} AS name, sum(a.attribute_count) AS total
FROM ${b.catalog.metric_attributes} a
WHERE ${where.join("\n  AND ")}
GROUP BY ${column}
LIMIT ${MAX_LIMIT}`;
	return rollupPlan(sql, ask.from, ask.to, [
		"attribute_type",
		"time_bucket",
		"attribute_key",
		"attribute_value",
		"attribute_count",
		"service_name",
	]);
}

// ---------------------------------------------------------------------------
// What is arriving.

/**
 * PostHog's overview, by service: the names, series and latest point of
 * each service's points after `since`.
 */
export function metricsOverviewQuery(
	ask: { since: number; now: number },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const window = { from: ask.since, to: ask.now };
	const sql = `SELECT ${M}service_name AS service_name, count(DISTINCT ${M}metric_name) AS metric_names,
    count(DISTINCT ${M}series_fingerprint) AS series, max(${M}timestamp) AS last_seen
FROM ${b.catalog.metrics} m
WHERE ${[...arrivalWhere(window, b), `${M}timestamp > ${microsSql(ask.since)}`].join("\n  AND ")}
GROUP BY 1
LIMIT ${MAX_LIMIT}`;
	return planOf(sql, window, ["service_name", "metric_name", "series_fingerprint", "timestamp"]);
}

/** How many names had a point in an hour from `since`'s on (`metric_names`). */
export function metricNamesCountQuery(
	ask: { since: number; now: number },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const sql = `SELECT count(DISTINCT a.metric_name) AS metric_names
FROM ${b.catalog.metric_attributes} a
WHERE ${[
		...arrivalWhere({ from: ask.since, to: ask.now }, b, "a."),
		`a.attribute_type = 'series'`,
		`a.attribute_key = 'service_name'`,
		`a.time_bucket >= ${microsSql(ask.since)}`,
	].join("\n  AND ")}`;
	return rollupPlan(sql, ask.since, ask.now, [
		"attribute_type",
		"attribute_key",
		"time_bucket",
		"metric_name",
	]);
}

/** The latest point a project ever had, as the rollup counts them. */
export function metricsFreshnessQuery(given: BuildOptions): QueryPlan {
	const b = built(given);
	return {
		sql: `SELECT max(a.last_seen) AS last_seen FROM ${b.catalog.metric_attributes} a
WHERE ${projectWhere(b.project, "a.")} AND a.attribute_type = 'series' AND a.attribute_key = 'service_name'`,
		reads: ["project_id", "attribute_type", "attribute_key", "last_seen"],
		tables: ["metric_attributes"],
		source: "raw",
		scans: [
			{
				table: "metric_attributes",
				columns: ["project_id", "attribute_type", "attribute_key", "last_seen"],
			},
		],
	};
}

/** Whether a project has a metric at all: PostHog's `HasMetricsQueryRunner`. */
export function hasMetricsQuery(given: BuildOptions): QueryPlan {
	const b = built(given);
	return {
		sql: `SELECT 1 AS found FROM ${b.catalog.metrics} m WHERE ${projectWhere(b.project, M)} LIMIT 1`,
		reads: ["project_id"],
		tables: ["metrics"],
		source: "raw",
		scans: [{ table: "metrics", columns: ["project_id"] }],
	};
}
