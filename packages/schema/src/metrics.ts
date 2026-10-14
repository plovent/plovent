/**
 * Metrics (API.md §5.24): one row per OpenTelemetry data point, as PostHog's
 * capture-logs makes it (`rust/capture-logs/src/metric_record.rs` at
 * `6e7cc9f`) and its metrics4 tables keep it
 * (`posthog/clickhouse/hcl/roles/apm/shared/sql/`), less its Kafka and
 * expiry columns, and `project_id` for its `team_id`.
 *
 * PostHog keeps a point's labels apart, once a series an hour in
 * `metrics4_series`; here they are on every point, beside the series'
 * fingerprint, so a series is its points grouped by it. Attribute values are
 * kept as PostHog's tables keep them: a string's contents, other values as
 * JSON. Exemplar ids are kept as PostHog answers them, upper-case hex, empty
 * without one. Timestamps are microseconds. `__ingest_ts`, which Pipelines
 * appends, is when a row arrived.
 */

import type { StreamColumn } from "./iceberg.ts";

export const METRICS_TABLE = "metrics" as const;

export const METRICS_SCHEMA: readonly StreamColumn[] = [
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{ name: "uuid", type: "string", required: true, doc: "A UUIDv7, made at intake" },
	{
		name: "trace_id",
		type: "string",
		required: true,
		doc: "The first exemplar with a 16-byte trace id: it, upper-case hex; empty without one",
	},
	{
		name: "span_id",
		type: "string",
		required: true,
		doc: "That exemplar's span id, upper-case hex, zeros unless 8 bytes; empty without one",
	},
	{ name: "trace_flags", type: "int64", required: true, doc: "The point's flags" },
	{
		name: "timestamp",
		type: "timestamp",
		required: true,
		doc: "The point's time, to the microsecond; arrival where unset or more than a day off",
	},
	{ name: "observed_timestamp", type: "timestamp", required: true, doc: "When it arrived" },
	{ name: "service_name", type: "string", required: true, doc: "The resource's service.name" },
	{ name: "metric_name", type: "string", required: true, doc: "The metric's name" },
	{
		name: "metric_type",
		type: "string",
		required: true,
		doc: "gauge, sum, histogram, exponential_histogram or summary",
	},
	{
		name: "value",
		type: "float64",
		required: false,
		doc: "A gauge's or sum's value; a histogram's or summary's sum; none where not finite",
	},
	{
		name: "count",
		type: "int64",
		required: true,
		doc: "1, or a histogram's or summary's count, as a signed 64-bit integer",
	},
	{
		name: "histogram_bounds",
		type: "string",
		required: true,
		doc: "JSON: a histogram's bounds; an exponential one's lower edges; a summary's quantiles",
	},
	{
		name: "histogram_counts",
		type: "string",
		required: true,
		doc: "JSON: each bucket's count; a summary's quantile values as their doubles' bits",
	},
	{ name: "unit", type: "string", required: true, doc: "The metric's unit" },
	{
		name: "aggregation_temporality",
		type: "string",
		required: true,
		doc: "delta, cumulative or unspecified; empty for a gauge or summary",
	},
	{ name: "is_monotonic", type: "bool", required: true, doc: "A sum's is_monotonic" },
	{
		name: "resource_attributes",
		type: "string",
		required: true,
		doc: "JSON: each resource attribute's value as text",
	},
	{
		name: "instrumentation_scope",
		type: "string",
		required: true,
		doc: "The scope's name@version; empty without one",
	},
	{
		name: "attributes",
		type: "string",
		required: true,
		doc: "JSON: each of the point's attributes' values as text",
	},
	{
		name: "series_fingerprint",
		type: "string",
		required: true,
		doc: "The series: a 64-bit hash of its name, type, service and labels, in decimal",
	},
] as const;

/** A row, its timestamps in epoch microseconds; the sink writes RFC 3339 and JSON. */
export interface MetricRow {
	project_id: string;
	uuid: string;
	trace_id: string;
	span_id: string;
	trace_flags: number;
	timestamp: number;
	observed_timestamp: number;
	service_name: string;
	metric_name: string;
	metric_type: string;
	/** Null where the point's was not finite. */
	value: number | null;
	count: number;
	histogram_bounds: number[];
	/** Each a decimal integer, exact: a summary's are 64-bit patterns. */
	histogram_counts: string[];
	unit: string;
	aggregation_temporality: string;
	is_monotonic: boolean;
	/** Without a prototype: a key may be named `__proto__`. */
	resource_attributes: Record<string, string>;
	instrumentation_scope: string;
	attributes: Record<string, string>;
	series_fingerprint: string;
}

export const METRIC_ATTRIBUTES_TABLE = "metric_attributes" as const;

/**
 * PostHog's `metrics4_attributes` and `metrics4_names`, and what its
 * `metrics4_series` is read for, as one rollup: how many points had each
 * attribute key and value, by the hour of their time, metric and service.
 * PostHog keeps them with views on its points; here intake writes them
 * beside the rows, a request's points counted together.
 *
 * - `metric`: a point's attribute, where its key and value are both under
 *   256 bytes; `resource`: its resource's, always. PostHog's
 *   `metric_attributes`.
 * - `series`: each key a series has, its point's or its resource's, with
 *   the value a filter in scope `auto` reads (the resource's unless empty)
 *   and `service_name`'s from the column, and `service_name` itself: what
 *   PostHog's attribute keys for one metric read from `metric_series`, and,
 *   by `service_name`, its `metric_names`.
 */
export const METRIC_ATTRIBUTES_SCHEMA: readonly StreamColumn[] = [
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{
		name: "time_bucket",
		type: "timestamp",
		required: true,
		doc: "The hour the points happened in",
	},
	{ name: "metric_name", type: "string", required: true, doc: "Their metric" },
	{ name: "metric_type", type: "string", required: true, doc: "Its type" },
	{ name: "unit", type: "string", required: true, doc: "Its unit" },
	{ name: "service_name", type: "string", required: true, doc: "Their service.name" },
	{ name: "attribute_type", type: "string", required: true, doc: "metric, resource or series" },
	{ name: "attribute_key", type: "string", required: true, doc: "The key" },
	{ name: "attribute_value", type: "string", required: true, doc: "Its value, as text" },
	{ name: "attribute_count", type: "int64", required: true, doc: "How many points had it" },
	{ name: "last_seen", type: "timestamp", required: true, doc: "The latest of their times" },
] as const;

/** A row, its bucket and last time in epoch milliseconds and microseconds. */
export interface MetricAttributeRow {
	project_id: string;
	time_bucket: number;
	metric_name: string;
	metric_type: string;
	unit: string;
	service_name: string;
	attribute_type: "metric" | "resource" | "series";
	attribute_key: string;
	attribute_value: string;
	attribute_count: number;
	last_seen: number;
}

/** PostHog's buckets: an hour. */
export const METRIC_ATTRIBUTE_BUCKET_MS = 3_600_000;

/** The longest key or value of a point's attribute counted: under 256 bytes, as PostHog's view keeps. */
const MAX_COUNTED_BYTES = 255;

/** Bytes in a text as UTF-8; a lone surrogate, the replacement character's three. */
function utf8Length(text: string): number {
	let bytes = 0;
	for (const char of text) {
		const code = char.codePointAt(0) as number;
		bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
	}
	return bytes;
}

/** The keys that name the service: both read the column, as PostHog's filters do. */
const SERVICE_KEYS = new Set(["service_name", "service.name"]);

/**
 * Each attribute of these points counted as the rollup counts them: by
 * hour, metric, type, unit, service, attribute type, key and value.
 */
export function metricAttributeRows(rows: readonly MetricRow[]): MetricAttributeRow[] {
	const counted = new Map<string, MetricAttributeRow>();
	const count = (
		row: MetricRow,
		type: MetricAttributeRow["attribute_type"],
		key: string,
		value: string,
	) => {
		const bucket =
			Math.floor(row.timestamp / 1000 / METRIC_ATTRIBUTE_BUCKET_MS) * METRIC_ATTRIBUTE_BUCKET_MS;
		const id = JSON.stringify([
			bucket,
			row.metric_name,
			row.metric_type,
			row.unit,
			row.service_name,
			type,
			key,
			value,
		]);
		const found = counted.get(id);
		if (found) {
			found.attribute_count++;
			found.last_seen = Math.max(found.last_seen, row.timestamp);
			return;
		}
		counted.set(id, {
			project_id: row.project_id,
			time_bucket: bucket,
			metric_name: row.metric_name,
			metric_type: row.metric_type,
			unit: row.unit,
			service_name: row.service_name,
			attribute_type: type,
			attribute_key: key,
			attribute_value: value,
			attribute_count: 1,
			last_seen: row.timestamp,
		});
	};
	for (const row of rows) {
		const points = row.attributes;
		const resource = row.resource_attributes;
		for (const key of Object.keys(points)) {
			const value = points[key] as string;
			if (utf8Length(key) > MAX_COUNTED_BYTES || utf8Length(value) > MAX_COUNTED_BYTES) continue;
			count(row, "metric", key, value);
		}
		for (const key of Object.keys(resource)) count(row, "resource", key, resource[key] as string);
		const keys = new Set([...Object.keys(points), ...Object.keys(resource), "service_name"]);
		for (const key of keys) {
			const fromResource = Object.hasOwn(resource, key) ? (resource[key] as string) : "";
			const fromPoint = Object.hasOwn(points, key) ? (points[key] as string) : "";
			const value = SERVICE_KEYS.has(key)
				? row.service_name
				: fromResource !== ""
					? fromResource
					: fromPoint;
			count(row, "series", key, value);
		}
	}
	return [...counted.values()];
}
