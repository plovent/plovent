/**
 * `/i/v1/metrics`: PostHog's OpenTelemetry metrics intake, where posthog-js's
 * `metrics.count`/`gauge`/`histogram`, posthog-node, PostHog's own scrape
 * agent and any OTLP/HTTP metrics exporter send. Each data point becomes a
 * row of the `metrics` table (API.md §5.24).
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2: `export_metrics_http` in
 * rust/capture-logs/src/service.rs and `flatten_metric`,
 * `build_number_row`, `compute_series_fingerprint` and
 * `flatten_exponential_buckets` in `metric_record.rs`, with the decoding the
 * metrics tables' Kafka view does of attribute values
 * (`kafka_metrics_avro4_mv.sql`). The token and the body are read as for
 * every signal (`signal.ts`); the body is decoded as protobuf, else as one
 * JSON value, else as JSON Lines.
 *
 * Its point-to-row rules are `metricRows`'.
 */

import type { MetricRow } from "@plovent/schema";
import { WireDecodeError } from "../types.ts";
import { serdeString, serdeText } from "./jsontext.ts";
import type { LogKeyValue } from "./logs-model.ts";
import { parseMetricsJson } from "./metrics-json.ts";
import type {
	Buckets,
	Exemplar,
	ExportMetricsServiceRequest,
	Metric,
	NumberDataPoint,
} from "./metrics-model.ts";
import { decodeExportMetricsServiceRequest } from "./metrics-protobuf.ts";
import { OtlpJsonError } from "./otlp-json.ts";
import { ProtobufError } from "./protobuf.ts";
import { overrideTime, rfc3339Nanos, storedAttributes, upperHex, uuidV7 } from "./signal.ts";
import { sipHash13 } from "./siphash.ts";

/** The intake, with and without its trailing slash: PostHog's route, and OTLP's default. */
export const METRICS_PATHS: ReadonlySet<string> = new Set([
	"/i/v1/metrics",
	"/i/v1/metrics/",
	"/v1/metrics",
	"/v1/metrics/",
]);

/** protobuf, else one JSON value, else JSON Lines; a 400 where none reads. */
export function decodeMetrics(body: Uint8Array): ExportMetricsServiceRequest {
	let protobuf: string;
	try {
		return decodeExportMetricsServiceRequest(body);
	} catch (error) {
		if (!(error instanceof ProtobufError)) throw error;
		protobuf = error.message;
	}
	try {
		return parseMetricsJson(body);
	} catch (error) {
		if (!(error instanceof OtlpJsonError)) throw error;
		throw new WireDecodeError(
			`Failed to decode JSON: ${error.message} or Protobuf: ${protobuf}`,
			400,
		);
	}
}

// ---------------------------------------------------------------------------
// Series identity.

const utf8 = new TextEncoder();

/** Code-point order, which is UTF-8's byte order: how Rust sorts its strings. */
function byCodePoint(a: string, b: string): number {
	const left = [...a];
	const right = [...b];
	for (let i = 0; i < Math.min(left.length, right.length); i++) {
		const x = (left[i] as string).codePointAt(0) as number;
		const y = (right[i] as string).codePointAt(0) as number;
		if (x !== y) return x - y;
	}
	return left.length - right.length;
}

/**
 * capture-logs' `compute_series_fingerprint`: SipHash-1-3, zero-keyed, over
 * the metric's name, type and service, then its resource's and its point's
 * attributes, each sorted by key, every text preceded by its byte length as
 * a little-endian u64, each map by its size. Values are their serde JSON
 * texts. PostHog keeps the hash's bits in an i64 and ClickHouse reads them
 * as a UInt64; this is that UInt64, in decimal.
 */
export function seriesFingerprint(
	metricName: string,
	metricType: string,
	serviceName: string,
	resource: ReadonlyMap<string, string>,
	attributes: ReadonlyMap<string, string>,
): string {
	const parts: Uint8Array[] = [];
	const length = (n: number) => {
		const bytes = new Uint8Array(8);
		new DataView(bytes.buffer).setBigUint64(0, BigInt(n), true);
		parts.push(bytes);
	};
	const text = (value: string) => {
		const bytes = utf8.encode(value);
		length(bytes.length);
		parts.push(bytes);
	};
	const map = (values: ReadonlyMap<string, string>) => {
		length(values.size);
		for (const key of [...values.keys()].sort(byCodePoint)) {
			text(key);
			text(values.get(key) as string);
		}
	};
	text(metricName);
	text(metricType);
	text(serviceName);
	map(resource);
	map(attributes);
	const message = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let at = 0;
	for (const part of parts) {
		message.set(part, at);
		at += part.length;
	}
	return sipHash13(message).toString();
}

/** Each pair's serde JSON text, a pair sent without a value as `""`, a repeated key's last. */
function serdeTexts(values: readonly LogKeyValue[]): Map<string, string> {
	const out = new Map<string, string>();
	for (const kv of values) out.set(kv.key, serdeText(kv.value));
	return out;
}

// ---------------------------------------------------------------------------
// Points to rows.

/** capture-logs' `temporality_str`. */
export function temporalityText(temporality: number): "delta" | "cumulative" | "unspecified" {
	return temporality === 1 ? "delta" : temporality === 2 ? "cumulative" : "unspecified";
}

/**
 * capture-logs' `flatten_exponential_buckets`: a bucket of 0 for the zero
 * count where there is one, then each negative bucket at `-base^index`, then
 * each positive one at `base^index`, `base` being 2^(2^-scale) and `index`
 * the offset plus the bucket's place. Each bound is its bucket's lower edge.
 */
export function exponentialBuckets(
	scale: number,
	zeroCount: bigint,
	positive: Buckets | null,
	negative: Buckets | null,
): { bounds: number[]; counts: bigint[] } {
	const bounds: number[] = [];
	const counts: bigint[] = [];
	if (zeroCount > 0n) {
		bounds.push(0);
		counts.push(BigInt.asIntN(64, zeroCount));
	}
	const base = 2 ** (2 ** -scale);
	for (const [buckets, sign] of [
		[negative, -1],
		[positive, 1],
	] as const) {
		if (!buckets) continue;
		buckets.bucketCounts.forEach((count, i) => {
			bounds.push(sign * base ** (buckets.offset + i));
			counts.push(BigInt.asIntN(64, count));
		});
	}
	return { bounds, counts };
}

/** A double's bits as an i64, as `f64::to_bits() as i64`. */
function bitsOf(value: number): bigint {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, value);
	return view.getBigInt64(0);
}

/** capture-logs' `number_value`: the double, the integer as a double, or 0. */
function numberValue(value: NumberDataPoint["value"]): number {
	if (value === null) return 0;
	return value.kind === "double" ? value.value : Number(value.value);
}

/** The first exemplar with a 16-byte trace id: its ids as hex, the span's zeros unless 8 bytes. */
function exemplarIds(exemplars: readonly Exemplar[]): { trace_id: string; span_id: string } {
	const found = exemplars.find((exemplar) => exemplar.traceId.length === 16);
	if (!found) return { trace_id: "", span_id: "" };
	return {
		trace_id: upperHex(found.traceId),
		span_id: found.spanId.length === 8 ? upperHex(found.spanId) : "0".repeat(16),
	};
}

/** What every point of a metric shares. */
interface Shared {
	project: string;
	now: number;
	metricName: string;
	unit: string;
	serviceName: string;
	instrumentationScope: string;
	resource: Record<string, string>;
	resourceTexts: Map<string, string>;
}

/** What one point gives its row. */
interface Point {
	attributes: readonly LogKeyValue[];
	timeUnixNano: bigint;
	value: number;
	count: bigint;
	bounds: readonly number[];
	counts: readonly bigint[];
	exemplars: readonly Exemplar[];
	flags: number;
	temporality: string;
	isMonotonic: boolean;
}

/**
 * capture-logs' `build_number_row`, and its attributes as PostHog's tables
 * keep them. The fingerprint is taken before `$originalTimestamp` is added,
 * so a point more than a day off arrival stays in its series. A value that
 * is not finite is kept as none: JSON, which the stream takes, has no such
 * numbers.
 */
function pointRow(
	shared: Shared,
	metricType: string,
	point: Point,
): { row: MetricRow; overridden: boolean } {
	const { nanos, sent, overridden } = overrideTime(point.timeUnixNano, shared.now);
	const attributes = storedAttributes(point.attributes);
	const fingerprint = seriesFingerprint(
		shared.metricName,
		metricType,
		shared.serviceName,
		shared.resourceTexts,
		serdeTexts(point.attributes),
	);
	if (overridden) attributes.$originalTimestamp = rfc3339Nanos(sent);
	return {
		row: {
			project_id: shared.project,
			uuid: uuidV7(shared.now),
			...exemplarIds(point.exemplars),
			trace_flags: point.flags,
			timestamp: Number(nanos / 1000n),
			observed_timestamp: shared.now * 1000,
			service_name: shared.serviceName,
			metric_name: shared.metricName,
			metric_type: metricType,
			value: Number.isFinite(point.value) ? point.value : null,
			count: Number(BigInt.asIntN(64, point.count)),
			histogram_bounds: [...point.bounds],
			histogram_counts: point.counts.map((count) => count.toString()),
			unit: shared.unit,
			aggregation_temporality: point.temporality,
			is_monotonic: point.isMonotonic,
			resource_attributes: shared.resource,
			instrumentation_scope: shared.instrumentationScope,
			attributes,
			series_fingerprint: fingerprint,
		},
		overridden,
	};
}

/** capture-logs' `flatten_metric`: each of a metric's points as a row. */
function metricPoints(metric: Metric): Array<{ type: string; point: Point }> {
	const data = metric.data;
	if (!data) return [];
	const plain = { bounds: [], counts: [] };
	switch (data.kind) {
		case "gauge":
			return data.dataPoints.map((dp) => ({
				type: "gauge",
				point: {
					...dp,
					value: numberValue(dp.value),
					count: 1n,
					...plain,
					temporality: "",
					isMonotonic: false,
				},
			}));
		case "sum":
			return data.dataPoints.map((dp) => ({
				type: "sum",
				point: {
					...dp,
					value: numberValue(dp.value),
					count: 1n,
					...plain,
					temporality: temporalityText(data.aggregationTemporality),
					isMonotonic: data.isMonotonic,
				},
			}));
		case "histogram":
			return data.dataPoints.map((dp) => ({
				type: "histogram",
				point: {
					...dp,
					value: dp.sum ?? 0,
					bounds: dp.explicitBounds,
					counts: dp.bucketCounts.map((count) => BigInt.asIntN(64, count)),
					temporality: temporalityText(data.aggregationTemporality),
					isMonotonic: false,
				},
			}));
		case "exponential_histogram":
			return data.dataPoints.map((dp) => {
				const { bounds, counts } = exponentialBuckets(
					dp.scale,
					dp.zeroCount,
					dp.positive,
					dp.negative,
				);
				return {
					type: "exponential_histogram",
					point: {
						...dp,
						value: dp.sum ?? 0,
						bounds,
						counts,
						temporality: temporalityText(data.aggregationTemporality),
						isMonotonic: false,
					},
				};
			});
		case "summary":
			// The quantiles as bounds, and each quantile's value as its double's bits.
			return data.dataPoints.map((dp) => ({
				type: "summary",
				point: {
					...dp,
					value: dp.sum,
					bounds: dp.quantileValues.map((q) => q.quantile),
					counts: dp.quantileValues.map((q) => bitsOf(q.value)),
					exemplars: [],
					temporality: "",
					isMonotonic: false,
				},
			}));
	}
}

/**
 * Every point of an export as a row, and how many had their time
 * overridden: capture-logs' handler over `flatten_metric`. The resource's
 * `service.name` names the service (a string's text, else its JSON); the
 * scope is `name@version`.
 */
export function metricRows(
	request: ExportMetricsServiceRequest,
	project: string,
	now: number,
): { rows: MetricRow[]; overridden: number } {
	const rows: MetricRow[] = [];
	let overridden = 0;
	for (const resourceMetrics of request.resourceMetrics) {
		const attributes = resourceMetrics.resource?.attributes ?? [];
		const named = attributes.findLast((kv) => kv.key === "service.name");
		const resource = storedAttributes(attributes);
		const resourceTexts = serdeTexts(attributes);
		for (const scopeMetrics of resourceMetrics.scopeMetrics) {
			const scope = scopeMetrics.scope;
			for (const metric of scopeMetrics.metrics) {
				const shared: Shared = {
					project,
					now,
					metricName: metric.name,
					unit: metric.unit,
					serviceName: named ? serdeString(named.value) : "",
					instrumentationScope: scope ? `${scope.name}@${scope.version}` : "",
					resource,
					resourceTexts,
				};
				for (const { type, point } of metricPoints(metric)) {
					const made = pointRow(shared, type, point);
					rows.push(made.row);
					if (made.overridden) overridden++;
				}
			}
		}
	}
	return { rows, overridden };
}
