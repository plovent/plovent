/**
 * Metric rows to the `metrics` stream (API.md §5.24), as the logs sink sends
 * its rows: timestamps as RFC 3339, to the microsecond; the attribute maps
 * and the histogram arrays as JSON text, the counts' 64-bit integers
 * exactly. Beside them, each attribute counted to the `metric_attributes`
 * stream, which names, attribute keys and values read, as PostHog's views
 * keep its `metrics4_attributes`, `metrics4_names` and `metrics4_series`.
 */

import type { MetricSink } from "@plovent/ingest";
import {
	type MetricAttributeRow,
	type MetricRow,
	metricAttributeRows,
	microsIso,
} from "@plovent/schema";
import { sendChunked, type Stream } from "./chunked.ts";

/** The wire shape the `metrics` stream receives. */
export interface MetricRecordRow extends Record<string, unknown> {
	project_id: string;
	uuid: string;
	trace_id: string;
	span_id: string;
	trace_flags: number;
	timestamp: string;
	observed_timestamp: string;
	service_name: string;
	metric_name: string;
	metric_type: string;
	value: number | null;
	count: number;
	histogram_bounds: string;
	histogram_counts: string;
	unit: string;
	aggregation_temporality: string;
	is_monotonic: boolean;
	resource_attributes: string;
	instrumentation_scope: string;
	attributes: string;
	series_fingerprint: string;
}

/** The wire shape the `metric_attributes` stream receives. */
export interface MetricAttributeRecord extends Record<string, unknown> {
	project_id: string;
	time_bucket: string;
	metric_name: string;
	metric_type: string;
	unit: string;
	service_name: string;
	attribute_type: string;
	attribute_key: string;
	attribute_value: string;
	attribute_count: number;
	last_seen: string;
}

/** Bounds as JSON; one that is not finite, which JSON has no number for, as null. */
function boundsJson(bounds: readonly number[]): string {
	return `[${bounds.map((bound) => (Number.isFinite(bound) ? JSON.stringify(bound) : "null")).join(",")}]`;
}

export function toMetricRecord(row: MetricRow): MetricRecordRow {
	return {
		...row,
		timestamp: microsIso(row.timestamp),
		observed_timestamp: microsIso(row.observed_timestamp),
		histogram_bounds: boundsJson(row.histogram_bounds),
		histogram_counts: `[${row.histogram_counts.join(",")}]`,
		resource_attributes: JSON.stringify(row.resource_attributes),
		attributes: JSON.stringify(row.attributes),
	};
}

export function toMetricAttributeRecord(row: MetricAttributeRow): MetricAttributeRecord {
	return {
		...row,
		time_bucket: new Date(row.time_bucket).toISOString(),
		last_seen: microsIso(row.last_seen),
	};
}

export class PipelinesMetricSink implements MetricSink {
	private readonly stream: Stream<MetricRecordRow>;
	private readonly attributes: Stream<MetricAttributeRecord> | undefined;

	/** Without an attributes stream, names and attribute suggestions find nothing new. */
	constructor(stream: Stream<MetricRecordRow>, attributes?: Stream<MetricAttributeRecord>) {
		this.stream = stream;
		this.attributes = attributes;
	}

	async emit(rows: MetricRow[]): Promise<void> {
		// A row's size, near enough: its text fields dominate.
		await sendChunked(
			this.stream,
			rows.map(toMetricRecord),
			(record) =>
				record.attributes.length +
				record.resource_attributes.length +
				record.histogram_bounds.length +
				record.histogram_counts.length +
				record.metric_name.length +
				500,
		);
		if (this.attributes) {
			await sendChunked(
				this.attributes,
				metricAttributeRows(rows).map(toMetricAttributeRecord),
				(record) =>
					record.attribute_key.length +
					record.attribute_value.length +
					record.metric_name.length +
					300,
			);
		}
	}
}

/** For tests, and to see what a request wrote. */
export class MemoryMetricSink implements MetricSink {
	readonly rows: MetricRow[] = [];
	async emit(rows: MetricRow[]): Promise<void> {
		this.rows.push(...rows);
	}
}
