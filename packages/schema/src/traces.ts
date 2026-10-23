/**
 * Traces (API.md §5.38): one row per OpenTelemetry span, as PostHog's
 * capture-logs makes it (`KafkaTraceRow::new` in
 * `rust/capture-logs/src/trace_record.rs` at `0567622`), less its Kafka and
 * retention columns, and `project_id` for its `team_id`.
 *
 * Kept as Plovent's logs keep theirs, so a span joins a log or a metric by
 * its ids: trace and span ids upper-case hex, where PostHog keeps base64;
 * attribute values a string's contents, other values JSON. Three columns are
 * Plovent's own: `duration_nanos`, exact whatever the start's override did,
 * and `distinct_id` and `session_id`, the join keys to a person and a
 * session that posthog-js stamps on every span. `__ingest_ts`, which
 * Pipelines appends, is when a row arrived.
 */

import type { StreamColumn } from "./iceberg.ts";
import {
	LOG_ATTRIBUTE_BUCKET_MS,
	type LogAttributeRow,
	MAX_COUNTED_ATTRIBUTE_BYTES,
	utf8Length,
} from "./logs.ts";

export const SPANS_TABLE = "spans" as const;

export const SPANS_SCHEMA: readonly StreamColumn[] = [
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{
		name: "uuid",
		type: "string",
		required: true,
		doc: "A UUIDv5 of the project, trace and span, so a span sent twice keeps one id",
	},
	{
		name: "trace_id",
		type: "string",
		required: true,
		doc: "Upper-case hex; zeros where the span's is not 16 bytes",
	},
	{
		name: "span_id",
		type: "string",
		required: true,
		doc: "Upper-case hex; zeros where the span's is not 8 bytes",
	},
	{
		name: "parent_span_id",
		type: "string",
		required: true,
		doc: "Upper-case hex; zeros for a root span",
	},
	{ name: "trace_state", type: "string", required: true, doc: "W3C trace state" },
	{ name: "name", type: "string", required: true, doc: "The operation" },
	{
		name: "kind",
		type: "int32",
		required: true,
		doc: "0 unspecified, 1 internal, 2 server, 3 client, 4 producer, 5 consumer",
	},
	{ name: "trace_flags", type: "int64", required: true, doc: "The span's flags, all 32 bits" },
	{
		name: "timestamp",
		type: "timestamp",
		required: true,
		doc: "When it started, to the microsecond; arrival where unset or more than a day off",
	},
	{
		name: "end_time",
		type: "timestamp",
		required: true,
		doc: "When it ended, as sent; its start where unset",
	},
	{
		name: "duration_nanos",
		type: "int64",
		required: true,
		doc: "Its end less its start, as sent; 0 where either is unset or the end comes first",
	},
	{ name: "observed_timestamp", type: "timestamp", required: true, doc: "When it arrived" },
	{ name: "service_name", type: "string", required: true, doc: "The resource's service.name" },
	{
		name: "resource_attributes",
		type: "string",
		required: true,
		doc: "JSON: each resource attribute's value as text",
	},
	{
		name: "resource_fingerprint",
		type: "string",
		required: true,
		doc: "Identifies the resource",
	},
	{ name: "instrumentation_scope", type: "string", required: true, doc: "name@version" },
	{
		name: "attributes",
		type: "string",
		required: true,
		doc: "JSON: each attribute's value as text, $originalTimestamp where the start was overridden",
	},
	{ name: "dropped_attributes_count", type: "int32", required: true, doc: "As sent" },
	{
		name: "events",
		type: "string",
		required: true,
		doc: "JSON: each event's time_unix_nano, name, attributes and dropped_attributes_count",
	},
	{ name: "dropped_events_count", type: "int32", required: true, doc: "As sent" },
	{
		name: "links",
		type: "string",
		required: true,
		doc: "JSON: each link's trace_id, span_id, trace_state, attributes, dropped_attributes_count and flags",
	},
	{ name: "dropped_links_count", type: "int32", required: true, doc: "As sent" },
	{ name: "status_code", type: "int32", required: true, doc: "0 unset, 1 ok, 2 error" },
	{ name: "status_message", type: "string", required: true, doc: "As sent" },
	{
		name: "distinct_id",
		type: "string",
		required: true,
		doc: "The person's distinct id, where an attribute names one; else empty",
	},
	{
		name: "session_id",
		type: "string",
		required: true,
		doc: "The session's id, where an attribute names one; else empty",
	},
	{
		name: "bytes_uncompressed",
		type: "int64",
		required: true,
		doc: "capture-logs' compute_kafka_trace_row_bytes: its text's bytes",
	},
] as const;

/** A span's event, as its row keeps it. */
export interface SpanEventRow {
	/** Nanoseconds since the epoch, as decimal text: a JSON number would lose them. */
	time_unix_nano: string;
	name: string;
	attributes: Record<string, string>;
	dropped_attributes_count: number;
}

/** A span's link, as its row keeps it. */
export interface SpanLinkRow {
	trace_id: string;
	span_id: string;
	trace_state: string;
	attributes: Record<string, string>;
	dropped_attributes_count: number;
	flags: number;
}

/** A row, its timestamps in epoch microseconds; the sink writes RFC 3339. */
export interface SpanRow {
	project_id: string;
	uuid: string;
	trace_id: string;
	span_id: string;
	parent_span_id: string;
	trace_state: string;
	name: string;
	kind: number;
	trace_flags: number;
	timestamp: number;
	end_time: number;
	duration_nanos: number;
	observed_timestamp: number;
	service_name: string;
	/** Without a prototype: a key may be named `__proto__`. */
	resource_attributes: Record<string, string>;
	resource_fingerprint: string;
	instrumentation_scope: string;
	attributes: Record<string, string>;
	dropped_attributes_count: number;
	events: SpanEventRow[];
	dropped_events_count: number;
	links: SpanLinkRow[];
	dropped_links_count: number;
	status_code: number;
	status_message: string;
	distinct_id: string;
	session_id: string;
	bytes_uncompressed: number;
}

/** A span's status as text: what its attribute counts keep as the severity. */
export function spanStatusText(code: number): "unset" | "ok" | "error" {
	return code === 1 ? "ok" : code === 2 ? "error" : "unset";
}

/**
 * Each attribute of these spans counted into `log_attributes`, as logs' are
 * (`logAttributeRows`): `span` and `span_resource` keep them apart from logs'
 * own, and the span's status stands in for a severity. A span's attribute is
 * counted where its key and value are both under 256 bytes; a resource's,
 * always.
 */
export function spanAttributeRows(rows: readonly SpanRow[]): LogAttributeRow[] {
	const counted = new Map<string, LogAttributeRow>();
	const count = (row: SpanRow, type: "span" | "span_resource", key: string, value: string) => {
		const bucket =
			Math.floor(row.timestamp / 1000 / LOG_ATTRIBUTE_BUCKET_MS) * LOG_ATTRIBUTE_BUCKET_MS;
		const status = spanStatusText(row.status_code);
		const id = JSON.stringify([
			bucket,
			row.service_name,
			row.resource_fingerprint,
			status,
			type,
			key,
			value,
		]);
		const found = counted.get(id);
		if (found) {
			found.attribute_count++;
			return;
		}
		counted.set(id, {
			project_id: row.project_id,
			time_bucket: bucket,
			service_name: row.service_name,
			resource_fingerprint: row.resource_fingerprint,
			severity_text: status,
			attribute_type: type,
			attribute_key: key,
			attribute_value: value,
			attribute_count: 1,
		});
	};
	for (const row of rows) {
		for (const key of Object.keys(row.attributes)) {
			const value = row.attributes[key] as string;
			if (utf8Length(key) > MAX_COUNTED_ATTRIBUTE_BYTES) continue;
			if (utf8Length(value) > MAX_COUNTED_ATTRIBUTE_BYTES) continue;
			count(row, "span", key, value);
		}
		for (const key of Object.keys(row.resource_attributes)) {
			count(row, "span_resource", key, row.resource_attributes[key] as string);
		}
	}
	return [...counted.values()];
}
