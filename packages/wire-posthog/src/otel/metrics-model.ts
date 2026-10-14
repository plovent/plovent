/**
 * An OTLP metrics export, `ExportMetricsServiceRequest` (opentelemetry-proto
 * v1.11.1: collector/metrics/v1, metrics/v1, common/v1, resource/v1), with
 * the fields PostHog's capture-logs reads (`metric_record.rs`). The protobuf
 * and JSON readers both make it. Attributes are the logs model's key-value
 * pairs, which tell a value not sent from an empty one.
 */

import type { InstrumentationScope, LogKeyValue } from "./logs-model.ts";

/** An exemplar's trace context: all `flatten_metric` reads of one. */
export interface Exemplar {
	traceId: Uint8Array;
	spanId: Uint8Array;
}

/** A gauge's or a sum's point; its value `asDouble`, `asInt`, or none sent. */
export interface NumberDataPoint {
	attributes: LogKeyValue[];
	/** Unsigned 64-bit nanoseconds; 0 when unset. */
	timeUnixNano: bigint;
	value: { kind: "double"; value: number } | { kind: "int"; value: bigint } | null;
	exemplars: Exemplar[];
	flags: number;
}

export interface HistogramDataPoint {
	attributes: LogKeyValue[];
	timeUnixNano: bigint;
	count: bigint;
	sum: number | null;
	bucketCounts: bigint[];
	explicitBounds: number[];
	exemplars: Exemplar[];
	flags: number;
}

/** An exponential histogram's buckets on one side of zero. */
export interface Buckets {
	offset: number;
	bucketCounts: bigint[];
}

export interface ExponentialHistogramDataPoint {
	attributes: LogKeyValue[];
	timeUnixNano: bigint;
	count: bigint;
	sum: number | null;
	scale: number;
	zeroCount: bigint;
	positive: Buckets | null;
	negative: Buckets | null;
	exemplars: Exemplar[];
	flags: number;
}

export interface ValueAtQuantile {
	quantile: number;
	value: number;
}

export interface SummaryDataPoint {
	attributes: LogKeyValue[];
	timeUnixNano: bigint;
	count: bigint;
	sum: number;
	quantileValues: ValueAtQuantile[];
	flags: number;
}

/** A metric's data, the oneof; `aggregationTemporality` OTLP's number, unknown ones kept. */
export type MetricData =
	| { kind: "gauge"; dataPoints: NumberDataPoint[] }
	| {
			kind: "sum";
			dataPoints: NumberDataPoint[];
			aggregationTemporality: number;
			isMonotonic: boolean;
	  }
	| { kind: "histogram"; dataPoints: HistogramDataPoint[]; aggregationTemporality: number }
	| {
			kind: "exponential_histogram";
			dataPoints: ExponentialHistogramDataPoint[];
			aggregationTemporality: number;
	  }
	| { kind: "summary"; dataPoints: SummaryDataPoint[] };

export interface Metric {
	name: string;
	unit: string;
	/** Null where none was sent, or, in JSON, where it did not read (PostHog's silencing). */
	data: MetricData | null;
}

export interface ScopeMetrics {
	scope: InstrumentationScope | null;
	metrics: Metric[];
}

export interface ResourceMetrics {
	/** The resource's attributes, or null where no resource was sent. */
	resource: { attributes: LogKeyValue[] } | null;
	scopeMetrics: ScopeMetrics[];
}

export interface ExportMetricsServiceRequest {
	resourceMetrics: ResourceMetrics[];
}

export function emptyNumberDataPoint(): NumberDataPoint {
	return { attributes: [], timeUnixNano: 0n, value: null, exemplars: [], flags: 0 };
}

export function emptyHistogramDataPoint(): HistogramDataPoint {
	return {
		attributes: [],
		timeUnixNano: 0n,
		count: 0n,
		sum: null,
		bucketCounts: [],
		explicitBounds: [],
		exemplars: [],
		flags: 0,
	};
}

export function emptyExponentialHistogramDataPoint(): ExponentialHistogramDataPoint {
	return {
		attributes: [],
		timeUnixNano: 0n,
		count: 0n,
		sum: null,
		scale: 0,
		zeroCount: 0n,
		positive: null,
		negative: null,
		exemplars: [],
		flags: 0,
	};
}

export function emptySummaryDataPoint(): SummaryDataPoint {
	return { attributes: [], timeUnixNano: 0n, count: 0n, sum: 0, quantileValues: [], flags: 0 };
}

/** How many points an export holds: the rows it would make. */
export function countDataPoints(request: ExportMetricsServiceRequest): number {
	let count = 0;
	for (const rm of request.resourceMetrics) {
		for (const sm of rm.scopeMetrics) {
			for (const metric of sm.metrics) count += metric.data?.dataPoints.length ?? 0;
		}
	}
	return count;
}
