/**
 * Log rows to the `logs` stream (API.md §5.23), as the other sinks send
 * theirs: timestamps as RFC 3339, to the microsecond, since a `timestamp`
 * column reads a bare number as seconds, milliseconds or microseconds by its
 * magnitude; the attribute maps as JSON text. Beside them, each attribute
 * counted to the `log_attributes` stream, which suggestions read, as
 * PostHog's views keep its `log_attributes3`.
 *
 * A request may carry 10 MiB of records, so its rows are sent in chunks
 * well inside the stream's 5 MB a request.
 */

import type { LogSink } from "@plovent/ingest";
import { type LogAttributeRow, type LogRow, logAttributeRows, microsIso } from "@plovent/schema";
import { sendChunked, type Stream } from "./chunked.ts";

/** The wire shape the `logs` stream receives. */
export interface LogRecordRow extends Record<string, unknown> {
	project_id: string;
	uuid: string;
	trace_id: string;
	span_id: string;
	trace_flags: number;
	timestamp: string;
	observed_timestamp: string;
	body: string;
	severity_text: string;
	severity_number: number;
	service_name: string;
	resource_attributes: string;
	resource_fingerprint: string;
	instrumentation_scope: string;
	event_name: string;
	attributes: string;
	/** Its days, stamped at intake; absent, the daily job's own. */
	retention_days?: number;
}

/** The wire shape the `log_attributes` stream receives. */
export interface LogAttributeRecord extends Record<string, unknown> {
	project_id: string;
	time_bucket: string;
	service_name: string;
	resource_fingerprint: string;
	severity_text: string;
	attribute_type: string;
	attribute_key: string;
	attribute_value: string;
	attribute_count: number;
	/** The days of the records counted; absent, the daily job's own. */
	retention_days?: number;
}

export function toLogAttributeRecord(row: LogAttributeRow): LogAttributeRecord {
	return { ...row, time_bucket: new Date(row.time_bucket).toISOString() };
}

export function toLogRecord(row: LogRow): LogRecordRow {
	return {
		...row,
		timestamp: microsIso(row.timestamp),
		observed_timestamp: microsIso(row.observed_timestamp),
		resource_attributes: JSON.stringify(row.resource_attributes),
		attributes: JSON.stringify(row.attributes),
	};
}

export class PipelinesLogSink implements LogSink {
	private readonly stream: Stream<LogRecordRow>;
	private readonly attributes: Stream<LogAttributeRecord> | undefined;

	/** Without an attributes stream, suggestions find nothing new. */
	constructor(stream: Stream<LogRecordRow>, attributes?: Stream<LogAttributeRecord>) {
		this.stream = stream;
		this.attributes = attributes;
	}

	async emit(rows: LogRow[]): Promise<void> {
		// A record's size, near enough: its text fields dominate.
		await sendChunked(
			this.stream,
			rows.map(toLogRecord),
			(record) =>
				record.body.length + record.attributes.length + record.resource_attributes.length + 400,
		);
		if (this.attributes) {
			await sendChunked(
				this.attributes,
				logAttributeRows(rows).map(toLogAttributeRecord),
				(record) => record.attribute_key.length + record.attribute_value.length + 300,
			);
		}
	}
}

/** For tests, and to see what a request wrote. */
export class MemoryLogSink implements LogSink {
	readonly rows: LogRow[] = [];
	async emit(rows: LogRow[]): Promise<void> {
		this.rows.push(...rows);
	}
}
