/**
 * OTLP/JSON metrics, read as PostHog's capture-logs reads them
 * (`parse_otel_metrics_message` and `patch_otel_json` in
 * rust/capture-logs/src/service.rs at `6e7cc9f`, over opentelemetry-proto
 * 0.29's serde types): the shared rules are `otlp-json.ts`'s, one JSON value
 * or JSON Lines whose resource metrics are appended in order.
 *
 * What the patch and serde do to metrics in particular:
 *
 * - **A metric's data that does not read is none** — PostHog's "silencing":
 *   `Metric.data` is a flattened `Option`, so an error anywhere inside it
 *   makes the metric empty, no rows and no error, while an error in its
 *   name, description, unit or metadata refuses the request. The data is the
 *   first of `exponentialHistogram`, `gauge`, `histogram`, `sum` and
 *   `summary` present, in that order, which is serde_json's key order.
 * - **A point's value that does not read is none**, the same way: the first
 *   of `asDouble` and `asInt`, else 0 when the row is made.
 * - **64-bit numbers.** `count`, `zeroCount`, `asInt` and each of
 *   `bucketCounts` are numbers or decimal strings (the patch's coercion);
 *   a gauge's, sum's or histogram's `timeUnixNano` is a decimal string only,
 *   as 0.29 reads it; an exponential histogram's, a summary's and an
 *   exemplar's, either (the patch again).
 * - **Defaults the patch fills**: every field of an exponential histogram's
 *   point, its buckets', a summary's point's and an exemplar's but its
 *   value, which serde would otherwise require. A quantile's `quantile` and
 *   `value` are still required, and `"value": {}` is none, as everywhere.
 * - An exemplar's `value` is 0.29's externally tagged one, `{"asDouble": 1}`
 *   under `value`; the specification's `asDouble` beside the trace id is an
 *   unknown key. Neither is kept.
 */

import type {
	Buckets,
	Exemplar,
	ExponentialHistogramDataPoint,
	ExportMetricsServiceRequest,
	HistogramDataPoint,
	Metric,
	MetricData,
	NumberDataPoint,
	ResourceMetrics,
	ScopeMetrics,
	SummaryDataPoint,
	ValueAtQuantile,
} from "./metrics-model.ts";
import {
	bool,
	defaulted,
	f64,
	hexBytes,
	i64,
	int32,
	isEmptyObject,
	list,
	object,
	OtlpJsonError,
	optional,
	parseOtlpJson,
	readAttributes,
	readResource,
	readScope,
	str,
	stringU64,
	typeError,
	u64,
	uint32,
} from "./otlp-json.ts";

/** A body as JSON: one value, else JSON Lines. Throws `OtlpJsonError` where neither reads. */
export function parseMetricsJson(body: Uint8Array): ExportMetricsServiceRequest {
	return parseOtlpJson(
		body,
		readExportMetricsServiceRequest,
		() => ({ resourceMetrics: [] }),
		(into, line) => into.resourceMetrics.push(...line.resourceMetrics),
	);
}

/** A parsed request. Throws `OtlpJsonError`. */
export function readExportMetricsServiceRequest(json: unknown): ExportMetricsServiceRequest {
	const root = object(json, "ExportMetricsServiceRequest");
	// The collector's request has no `serde(default)`: its one field is required.
	if (!("resourceMetrics" in root)) throw new OtlpJsonError("missing field `resourceMetrics`");
	return {
		resourceMetrics: list(root.resourceMetrics, "resourceMetrics").map(readResourceMetrics),
	};
}

function readResourceMetrics(value: unknown): ResourceMetrics {
	const raw = object(value, "ResourceMetrics");
	if (raw.schemaUrl !== undefined) str(raw.schemaUrl, "schemaUrl");
	return {
		resource: optional(raw.resource) ? null : { attributes: readResource(raw.resource) },
		scopeMetrics: list(defaulted(raw.scopeMetrics, []), "scopeMetrics").map(readScopeMetrics),
	};
}

function readScopeMetrics(value: unknown): ScopeMetrics {
	const raw = object(value, "ScopeMetrics");
	if (raw.schemaUrl !== undefined) str(raw.schemaUrl, "schemaUrl");
	return {
		scope: optional(raw.scope) ? null : readScope(raw.scope),
		metrics: list(defaulted(raw.metrics, []), "metrics").map(readMetric),
	};
}

function readMetric(value: unknown): Metric {
	const raw = object(value, "Metric");
	const name = str(defaulted(raw.name, ""), "name");
	if (raw.description !== undefined) str(raw.description, "description");
	const unit = str(defaulted(raw.unit, ""), "unit");
	if (raw.metadata !== undefined) readAttributes(raw.metadata, 0);
	return { name, unit, data: readData(raw) };
}

/** The data's keys in serde_json's order: the first present is the one read. */
const VARIANTS = ["exponentialHistogram", "gauge", "histogram", "sum", "summary"] as const;

/** The metric's data, or none where it is missing or does not read. */
function readData(raw: Record<string, unknown>): MetricData | null {
	const variant = VARIANTS.find((name) => name in raw);
	if (variant === undefined) return null;
	try {
		return readVariant(variant, raw[variant]);
	} catch (error) {
		if (error instanceof OtlpJsonError) return null;
		throw error;
	}
}

function readVariant(variant: (typeof VARIANTS)[number], value: unknown): MetricData {
	const raw = object(value, variant);
	const points = list(defaulted(raw.dataPoints, []), "dataPoints");
	const temporality = () =>
		raw.aggregationTemporality === undefined
			? 0
			: int32(raw.aggregationTemporality, "aggregationTemporality");
	switch (variant) {
		case "gauge":
			return { kind: "gauge", dataPoints: points.map(readNumberDataPoint) };
		case "sum":
			return {
				kind: "sum",
				dataPoints: points.map(readNumberDataPoint),
				aggregationTemporality: temporality(),
				isMonotonic: raw.isMonotonic === undefined ? false : bool(raw.isMonotonic, "isMonotonic"),
			};
		case "histogram":
			return {
				kind: "histogram",
				dataPoints: points.map(readHistogramDataPoint),
				aggregationTemporality: temporality(),
			};
		case "exponentialHistogram":
			return {
				kind: "exponential_histogram",
				dataPoints: points.map(readExponentialHistogramDataPoint),
				aggregationTemporality: temporality(),
			};
		case "summary":
			return { kind: "summary", dataPoints: points.map(readSummaryDataPoint) };
	}
}

/** An optional `f64`: missing or `null` is none. */
function optionalF64(value: unknown, what: string): number | null {
	return optional(value) ? null : f64(value, what);
}

/** A `u64` the patch coerces, or fills with 0 where missing. */
function filledU64(value: unknown, what: string): bigint {
	return value === undefined ? 0n : u64(value, what);
}

function readExemplars(value: unknown): Exemplar[] {
	return list(defaulted(value, []), "exemplars").map(readExemplar);
}

/** An exemplar's trace context; the rest checked as serde reads it after the patch. */
function readExemplar(value: unknown): Exemplar {
	const raw = object(value, "Exemplar");
	if (raw.filteredAttributes !== undefined) readAttributes(raw.filteredAttributes, 0);
	filledU64(raw.timeUnixNano, "timeUnixNano");
	const out: Exemplar = {
		traceId: raw.traceId === undefined ? new Uint8Array(0) : hexBytes(raw.traceId, "traceId"),
		spanId: raw.spanId === undefined ? new Uint8Array(0) : hexBytes(raw.spanId, "spanId"),
	};
	// The 0.29 exemplar's value: `null` or `{}` none, else one key naming its kind.
	if (!optional(raw.value) && !isEmptyObject(raw.value)) {
		const tagged = object(raw.value, "exemplar value");
		const keys = Object.keys(tagged);
		if (keys.length !== 1) throw typeError("exemplar value", "map with a single key");
		const [kind] = keys as [string];
		if (kind === "asDouble") f64(tagged[kind], kind);
		else if (kind === "asInt") i64(tagged[kind], kind);
		else throw new OtlpJsonError(`unknown variant \`${kind}\`, expected \`asDouble\` or \`asInt\``);
	}
	return out;
}

/** A point's value, the first of `asDouble` and `asInt`; none where it does not read. */
function numberValue(raw: Record<string, unknown>): NumberDataPoint["value"] {
	try {
		if (raw.asDouble !== undefined) return { kind: "double", value: f64(raw.asDouble, "asDouble") };
		if (raw.asInt !== undefined) return { kind: "int", value: i64(raw.asInt, "asInt") };
	} catch (error) {
		if (error instanceof OtlpJsonError) return null;
		throw error;
	}
	return null;
}

function readNumberDataPoint(value: unknown): NumberDataPoint {
	const raw = object(value, "NumberDataPoint");
	if (raw.startTimeUnixNano !== undefined) stringU64(raw.startTimeUnixNano, "startTimeUnixNano");
	return {
		attributes: readAttributes(defaulted(raw.attributes, []), 0),
		timeUnixNano: raw.timeUnixNano === undefined ? 0n : stringU64(raw.timeUnixNano, "timeUnixNano"),
		exemplars: readExemplars(raw.exemplars),
		flags: raw.flags === undefined ? 0 : uint32(raw.flags, "flags"),
		value: numberValue(raw),
	};
}

function readHistogramDataPoint(value: unknown): HistogramDataPoint {
	const raw = object(value, "HistogramDataPoint");
	if (raw.startTimeUnixNano !== undefined) stringU64(raw.startTimeUnixNano, "startTimeUnixNano");
	optionalF64(raw.min, "min");
	optionalF64(raw.max, "max");
	return {
		attributes: readAttributes(defaulted(raw.attributes, []), 0),
		timeUnixNano: raw.timeUnixNano === undefined ? 0n : stringU64(raw.timeUnixNano, "timeUnixNano"),
		count: filledU64(raw.count, "count"),
		sum: optionalF64(raw.sum, "sum"),
		bucketCounts: list(defaulted(raw.bucketCounts, []), "bucketCounts").map((count) =>
			u64(count, "bucketCounts"),
		),
		explicitBounds: list(defaulted(raw.explicitBounds, []), "explicitBounds").map((bound) =>
			f64(bound, "explicitBounds"),
		),
		exemplars: readExemplars(raw.exemplars),
		flags: raw.flags === undefined ? 0 : uint32(raw.flags, "flags"),
	};
}

/** An exponential histogram's buckets, missing fields filled by the patch. */
function readBuckets(value: unknown, what: string): Buckets | null {
	if (optional(value)) return null;
	const raw = object(value, what);
	return {
		offset: raw.offset === undefined ? 0 : int32(raw.offset, "offset"),
		bucketCounts: list(defaulted(raw.bucketCounts, []), "bucketCounts").map((count) =>
			u64(count, "bucketCounts"),
		),
	};
}

function readExponentialHistogramDataPoint(value: unknown): ExponentialHistogramDataPoint {
	const raw = object(value, "ExponentialHistogramDataPoint");
	filledU64(raw.startTimeUnixNano, "startTimeUnixNano");
	optionalF64(raw.min, "min");
	optionalF64(raw.max, "max");
	if (raw.zeroThreshold !== undefined) f64(raw.zeroThreshold, "zeroThreshold");
	return {
		attributes: readAttributes(defaulted(raw.attributes, []), 0),
		timeUnixNano: filledU64(raw.timeUnixNano, "timeUnixNano"),
		count: filledU64(raw.count, "count"),
		sum: optionalF64(raw.sum, "sum"),
		scale: raw.scale === undefined ? 0 : int32(raw.scale, "scale"),
		zeroCount: filledU64(raw.zeroCount, "zeroCount"),
		positive: readBuckets(raw.positive, "positive"),
		negative: readBuckets(raw.negative, "negative"),
		exemplars: readExemplars(raw.exemplars),
		flags: raw.flags === undefined ? 0 : uint32(raw.flags, "flags"),
	};
}

function readValueAtQuantile(value: unknown): ValueAtQuantile {
	const raw = object(value, "ValueAtQuantile");
	if (!("quantile" in raw)) throw new OtlpJsonError("missing field `quantile`");
	if (!("value" in raw)) throw new OtlpJsonError("missing field `value`");
	// The patch makes `"value": {}` null, which no `f64` is.
	return { quantile: f64(raw.quantile, "quantile"), value: f64(raw.value, "value") };
}

function readSummaryDataPoint(value: unknown): SummaryDataPoint {
	const raw = object(value, "SummaryDataPoint");
	filledU64(raw.startTimeUnixNano, "startTimeUnixNano");
	return {
		attributes: readAttributes(defaulted(raw.attributes, []), 0),
		timeUnixNano: filledU64(raw.timeUnixNano, "timeUnixNano"),
		count: filledU64(raw.count, "count"),
		sum: raw.sum === undefined ? 0 : f64(raw.sum, "sum"),
		quantileValues: list(defaulted(raw.quantileValues, []), "quantileValues").map(
			readValueAtQuantile,
		),
		flags: raw.flags === undefined ? 0 : uint32(raw.flags, "flags"),
	};
}
