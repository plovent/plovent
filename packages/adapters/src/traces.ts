/**
 * Span rows to the `spans` stream (API.md §5.38), as logs' sink sends theirs
 * (`logs.ts`): timestamps as RFC 3339 to the microsecond, maps and the event
 * and link arrays as JSON text. Beside them, each attribute counted to the
 * `log_attributes` stream as `span` and `span_resource`, which suggestions
 * read.
 *
 * A span carries what its instrumentation put on it, and an AI library's can
 * put a whole prompt there: one too big for a Pipelines request on its own is
 * dropped and said, as the events sink drops an event.
 */

import type { TraceSink } from "@plovent/ingest";
import { microsIso, type SpanRow, spanAttributeRows } from "@plovent/schema";
import { sendChunked, type Stream } from "./chunked.ts";
import { type LogAttributeRecord, toLogAttributeRecord } from "./logs.ts";

/** The wire shape the `spans` stream receives. */
export interface SpanRecordRow extends Record<string, unknown> {
	project_id: string;
	uuid: string;
	trace_id: string;
	span_id: string;
	parent_span_id: string;
	trace_state: string;
	name: string;
	kind: number;
	trace_flags: number;
	timestamp: string;
	end_time: string;
	duration_nanos: number;
	observed_timestamp: string;
	service_name: string;
	resource_attributes: string;
	resource_fingerprint: string;
	instrumentation_scope: string;
	attributes: string;
	dropped_attributes_count: number;
	events: string;
	dropped_events_count: number;
	links: string;
	dropped_links_count: number;
	status_code: number;
	status_message: string;
	distinct_id: string;
	session_id: string;
	bytes_uncompressed: number;
}

export function toSpanRecord(row: SpanRow): SpanRecordRow {
	return {
		...row,
		timestamp: microsIso(row.timestamp),
		end_time: microsIso(row.end_time),
		observed_timestamp: microsIso(row.observed_timestamp),
		resource_attributes: JSON.stringify(row.resource_attributes),
		attributes: JSON.stringify(row.attributes),
		events: JSON.stringify(row.events),
		links: JSON.stringify(row.links),
	};
}

/** A record's size, near enough: its text fields dominate. */
function sizeOf(record: SpanRecordRow): number {
	return (
		record.attributes.length +
		record.resource_attributes.length +
		record.events.length +
		record.links.length +
		record.name.length +
		record.status_message.length +
		600
	);
}

/** The most one span may be: what a send carries (`chunked.ts`). */
const MAX_SPAN_BYTES = 4_000_000;

export class PipelinesTraceSink implements TraceSink {
	private readonly stream: Stream<SpanRecordRow>;
	private readonly attributes: Stream<LogAttributeRecord> | undefined;
	private readonly retentionDays: number | undefined;

	/**
	 * Without the attributes stream, suggestions find nothing new. The counts
	 * share `log_attributes` with logs', whose rows each say their days, so
	 * spans' say theirs: `retentionDays`, the deployment's for traces.
	 */
	constructor(
		stream: Stream<SpanRecordRow>,
		attributes?: Stream<LogAttributeRecord>,
		retentionDays?: number,
	) {
		this.stream = stream;
		this.attributes = attributes;
		this.retentionDays = retentionDays;
	}

	async emit(rows: SpanRow[]): Promise<void> {
		const records: SpanRecordRow[] = [];
		for (const record of rows.map(toSpanRecord)) {
			if (sizeOf(record) > MAX_SPAN_BYTES) {
				console.warn(
					`Dropped span ${record.trace_id}/${record.span_id}: ${sizeOf(record)} bytes on its own, over a Pipelines request's limit`,
				);
				continue;
			}
			records.push(record);
		}
		await sendChunked(this.stream, records, sizeOf);
		if (this.attributes) {
			const days = this.retentionDays;
			await sendChunked(
				this.attributes,
				spanAttributeRows(rows).map((row) =>
					toLogAttributeRecord(days === undefined ? row : { ...row, retention_days: days }),
				),
				(record) => record.attribute_key.length + record.attribute_value.length + 300,
			);
		}
	}
}

/** For tests, and to see what a request wrote. */
export class MemoryTraceSink implements TraceSink {
	readonly rows: SpanRow[] = [];
	async emit(rows: SpanRow[]): Promise<void> {
		this.rows.push(...rows);
	}
}
