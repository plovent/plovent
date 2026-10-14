/**
 * Logs (API.md §5.23): one row per OpenTelemetry log record, as PostHog's
 * capture-logs makes it (`rust/capture-logs/src/log_record.rs` at `6e7cc9f`)
 * and its `logs34` table keeps it (`posthog/clickhouse/logs/logs34.py`), less
 * its Kafka, billing and pattern columns, and `project_id` for its `team_id`.
 *
 * Attribute values are kept as PostHog's table keeps them: a string's
 * contents, other values as JSON. PostHog keeps trace and span ids as base64
 * and answers them as upper-case hex; they are kept here as they are
 * answered. Timestamps are microseconds, as PostHog's are. `__ingest_ts`,
 * which Pipelines appends, is when a row arrived.
 */

import type { StreamColumn } from "./iceberg.ts";

export const LOGS_TABLE = "logs" as const;

/** A trace id that is not one: 16 zero bytes, as hex. */
export const NO_TRACE_ID = "0".repeat(32);
/** A span id that is not one: 8 zero bytes, as hex. */
export const NO_SPAN_ID = "0".repeat(16);

export const LOGS_SCHEMA: readonly StreamColumn[] = [
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{ name: "uuid", type: "string", required: true, doc: "A UUIDv7, made at intake" },
	{
		name: "trace_id",
		type: "string",
		required: true,
		doc: "Upper-case hex; zeros where the record's is not 16 bytes",
	},
	{
		name: "span_id",
		type: "string",
		required: true,
		doc: "Upper-case hex; zeros where the record's is not 8 bytes",
	},
	{ name: "trace_flags", type: "int64", required: true, doc: "The record's flags, all 32 bits" },
	{
		name: "timestamp",
		type: "timestamp",
		required: true,
		doc: "When it happened, to the microsecond; arrival where unset or more than a day off",
	},
	{ name: "observed_timestamp", type: "timestamp", required: true, doc: "When it arrived" },
	{ name: "body", type: "string", required: true, doc: "A string's text, else its JSON" },
	{
		name: "severity_text",
		type: "string",
		required: true,
		doc: "trace, debug, info, warn, error, fatal or unknown",
	},
	{ name: "severity_number", type: "int32", required: true, doc: "OTLP's, 1 to 24" },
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
		doc: "A 64-bit hash of the resource attributes, in decimal",
	},
	{
		name: "instrumentation_scope",
		type: "string",
		required: true,
		doc: "The scope's name@version; empty without one",
	},
	{ name: "event_name", type: "string", required: true, doc: "The record's event_name" },
	{
		name: "attributes",
		type: "string",
		required: true,
		doc: "JSON: each attribute's value as text",
	},
	{
		name: "bytes_uncompressed",
		type: "int64",
		required: true,
		doc: "The record's size as capture-logs counts it: body, attribute keys and values",
	},
	{
		name: "retention_days",
		type: "int32",
		required: false,
		doc: "How many days it is kept past the day it arrived: its rule's, its project's or the deployment's, stamped at intake",
	},
] as const;

/** A row, its timestamps in epoch microseconds; the sink writes RFC 3339. */
export interface LogRow {
	project_id: string;
	uuid: string;
	trace_id: string;
	span_id: string;
	trace_flags: number;
	timestamp: number;
	observed_timestamp: number;
	body: string;
	severity_text: string;
	severity_number: number;
	service_name: string;
	/** Without a prototype: a key may be named `__proto__`. */
	resource_attributes: Record<string, string>;
	resource_fingerprint: string;
	instrumentation_scope: string;
	event_name: string;
	attributes: Record<string, string>;
	/** capture-logs' `compute_kafka_log_row_bytes`: what PostHog bills a record by. */
	bytes_uncompressed: number;
	/**
	 * How many days it is kept past the day it arrived, stamped at intake
	 * (`@plovent/logs`); unset, the daily job's own days.
	 */
	retention_days?: number;
}

export const LOG_ATTRIBUTES_TABLE = "log_attributes" as const;

/**
 * PostHog's `log_attributes3` (`posthog/clickhouse/logs/log_attributes3.py`):
 * how many records had each attribute key and value, in ten-minute buckets
 * of their time, by service, resource and severity, which key and value
 * suggestions and attribute facets read. PostHog keeps it with views on its
 * logs table; here intake writes it beside the rows, a request's records
 * counted together. A record's attribute is counted where its key and value
 * are both under 256 bytes; a resource's, always.
 */
export const LOG_ATTRIBUTES_SCHEMA: readonly StreamColumn[] = [
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{
		name: "time_bucket",
		type: "timestamp",
		required: true,
		doc: "The ten minutes the records happened in",
	},
	{ name: "service_name", type: "string", required: true, doc: "The records' service.name" },
	{ name: "resource_fingerprint", type: "string", required: true, doc: "Their resource's" },
	{ name: "severity_text", type: "string", required: true, doc: "Their severity" },
	{
		name: "attribute_type",
		type: "string",
		required: true,
		doc: "log or resource; span or span_resource, for traces' spans",
	},
	{ name: "attribute_key", type: "string", required: true, doc: "The key" },
	{ name: "attribute_value", type: "string", required: true, doc: "Its value, as text" },
	{ name: "attribute_count", type: "int64", required: true, doc: "How many records had it" },
	{
		name: "retention_days",
		type: "int32",
		required: false,
		doc: "How many days the records counted are kept past the day they arrived; a span's, the deployment's for traces",
	},
] as const;

/** A row, its bucket in epoch milliseconds. */
export interface LogAttributeRow {
	project_id: string;
	time_bucket: number;
	service_name: string;
	resource_fingerprint: string;
	severity_text: string;
	/** A log's or its resource's; a span's or its resource's (`traces.ts`). */
	attribute_type: "log" | "resource" | "span" | "span_resource";
	attribute_key: string;
	attribute_value: string;
	attribute_count: number;
	/** The records' days, counted apart from others' (`LogRow`'s); unset where theirs is. */
	retention_days?: number;
}

/** PostHog's buckets: ten minutes. */
export const LOG_ATTRIBUTE_BUCKET_MS = 600_000;

/** The longest key or value of a record's attribute counted: under 256 bytes, as PostHog's view keeps. */
export const MAX_COUNTED_ATTRIBUTE_BYTES = 255;

/** Bytes in a text as UTF-8; a lone surrogate, the replacement character's three. */
export function utf8Length(text: string): number {
	let bytes = 0;
	for (const char of text) {
		const code = char.codePointAt(0) as number;
		bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
	}
	return bytes;
}

/**
 * Each attribute of these rows counted as PostHog's views count them: by
 * bucket, service, resource, severity, type, key and value.
 */
export function logAttributeRows(rows: readonly LogRow[]): LogAttributeRow[] {
	const counted = new Map<string, LogAttributeRow>();
	const count = (row: LogRow, type: "log" | "resource", key: string, value: string) => {
		const bucket =
			Math.floor(row.timestamp / 1000 / LOG_ATTRIBUTE_BUCKET_MS) * LOG_ATTRIBUTE_BUCKET_MS;
		const id = JSON.stringify([
			bucket,
			row.service_name,
			row.resource_fingerprint,
			row.severity_text,
			type,
			key,
			value,
			// Records kept for different times are counted apart, each count expiring with them.
			row.retention_days ?? null,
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
			severity_text: row.severity_text,
			attribute_type: type,
			attribute_key: key,
			attribute_value: value,
			attribute_count: 1,
			...(row.retention_days === undefined ? {} : { retention_days: row.retention_days }),
		});
	};
	for (const row of rows) {
		for (const key of Object.keys(row.attributes)) {
			const value = row.attributes[key] as string;
			if (utf8Length(key) > MAX_COUNTED_ATTRIBUTE_BYTES) continue;
			if (utf8Length(value) > MAX_COUNTED_ATTRIBUTE_BYTES) continue;
			count(row, "log", key, value);
		}
		for (const key of Object.keys(row.resource_attributes)) {
			count(row, "resource", key, row.resource_attributes[key] as string);
		}
	}
	return [...counted.values()];
}

/** Epoch microseconds as RFC 3339, to the microsecond, in UTC. */
export function microsIso(micros: number): string {
	const ms = Math.floor(micros / 1000);
	const rest = micros - ms * 1000;
	return `${new Date(ms).toISOString().slice(0, 23)}${String(rest).padStart(3, "0")}Z`;
}
