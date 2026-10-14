/**
 * A protobuf reader for OTLP's `ExportMetricsServiceRequest`, on the trace
 * reader's primitives (`protobuf.ts`), following prost as PostHog's
 * capture-logs decodes it: a truncated field, a known field on the wrong wire
 * type, invalid UTF-8 in a string it reads, or nesting past 100 messages is
 * an error; unknown fields are skipped; a singular message sent twice is
 * merged, a scalar sent twice takes the last; the metric's data takes the
 * last kind sent, merged with an earlier one of the same kind; a repeated
 * number is read packed or not. Fields capture-logs never reads (schema URLs,
 * descriptions, metadata, start times, minimums and maximums, the zero
 * threshold, an exemplar's time, value and attributes) are skipped on their
 * wire type, their contents unchecked.
 *
 * Field numbers are opentelemetry-proto v1.11.1's: collector/metrics/v1/
 * metrics_service.proto, metrics/v1/metrics.proto, resource/v1/resource.proto
 * and common/v1/common.proto.
 */

import { readAttributesOf, readKeyValue, readScope } from "./logs-protobuf.ts";
import {
	type Buckets,
	emptyExponentialHistogramDataPoint,
	emptyHistogramDataPoint,
	emptyNumberDataPoint,
	emptySummaryDataPoint,
	type Exemplar,
	type ExponentialHistogramDataPoint,
	type ExportMetricsServiceRequest,
	type HistogramDataPoint,
	type Metric,
	type MetricData,
	type NumberDataPoint,
	type ResourceMetrics,
	type ScopeMetrics,
	type SummaryDataPoint,
	type ValueAtQuantile,
} from "./metrics-model.ts";
import { expect, I64, LEN, nested, Reader, VARINT } from "./protobuf.ts";

/** Decodes a serialized `ExportMetricsServiceRequest`. Throws `ProtobufError`. */
export function decodeExportMetricsServiceRequest(bytes: Uint8Array): ExportMetricsServiceRequest {
	const reader = new Reader(bytes);
	const request: ExportMetricsServiceRequest = { resourceMetrics: [] };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, LEN);
			request.resourceMetrics.push(readResourceMetrics(reader.message(), 1));
		} else {
			reader.skip(field, wireType, 0);
		}
	}
	return request;
}

/** A field prost knows but capture-logs never reads: its wire type checked, then skipped. */
function skipKnown(reader: Reader, field: number, wireType: number, expected: number): void {
	expect(wireType, expected);
	reader.skip(field, wireType, 0);
}

function readResourceMetrics(reader: Reader, depth: number): ResourceMetrics {
	const out: ResourceMetrics = { resource: null, scopeMetrics: [] };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, LEN);
			const resource = out.resource ?? { attributes: [] };
			readAttributesOf(reader.message(), nested(depth), resource.attributes);
			out.resource = resource;
		} else if (field === 2) {
			expect(wireType, LEN);
			out.scopeMetrics.push(readScopeMetrics(reader.message(), nested(depth)));
		} else if (field === 3) {
			expect(wireType, LEN);
			reader.string();
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readScopeMetrics(reader: Reader, depth: number): ScopeMetrics {
	const out: ScopeMetrics = { scope: null, metrics: [] };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, LEN);
			out.scope = readScope(
				reader.message(),
				nested(depth),
				out.scope ?? { name: "", version: "" },
			);
		} else if (field === 2) {
			expect(wireType, LEN);
			out.metrics.push(readMetric(reader.message(), nested(depth)));
		} else if (field === 3) {
			expect(wireType, LEN);
			reader.string();
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

/** The metric's data fields, by number, and the kind each is. */
const DATA_FIELDS: Readonly<Record<number, MetricData["kind"]>> = {
	5: "gauge",
	7: "sum",
	9: "histogram",
	10: "exponential_histogram",
	11: "summary",
};

function readMetric(reader: Reader, depth: number): Metric {
	const out: Metric = { name: "", unit: "", data: null };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		const kind = DATA_FIELDS[field];
		if (kind !== undefined) {
			expect(wireType, LEN);
			const existing = out.data?.kind === kind ? out.data : null;
			out.data = readData(kind, reader.message(), nested(depth), existing);
			continue;
		}
		switch (field) {
			case 1:
				expect(wireType, LEN);
				out.name = reader.string();
				break;
			case 2:
				expect(wireType, LEN);
				reader.string();
				break;
			case 3:
				expect(wireType, LEN);
				out.unit = reader.string();
				break;
			case 12:
				expect(wireType, LEN);
				readKeyValue(reader.message(), nested(depth));
				break;
			default:
				reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function emptyData(kind: MetricData["kind"]): MetricData {
	switch (kind) {
		case "gauge":
			return { kind, dataPoints: [] };
		case "sum":
			return { kind, dataPoints: [], aggregationTemporality: 0, isMonotonic: false };
		case "histogram":
		case "exponential_histogram":
			return { kind, dataPoints: [], aggregationTemporality: 0 } as MetricData;
		case "summary":
			return { kind, dataPoints: [] };
	}
}

/** One of the data messages, merged into what an earlier one of its kind set. */
function readData(
	kind: MetricData["kind"],
	reader: Reader,
	depth: number,
	existing: MetricData | null,
): MetricData {
	const out = existing ?? emptyData(kind);
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, LEN);
			const point = reader.message();
			const inner = nested(depth);
			switch (out.kind) {
				case "gauge":
				case "sum":
					out.dataPoints.push(readNumberDataPoint(point, inner));
					break;
				case "histogram":
					out.dataPoints.push(readHistogramDataPoint(point, inner));
					break;
				case "exponential_histogram":
					out.dataPoints.push(readExponentialHistogramDataPoint(point, inner));
					break;
				case "summary":
					out.dataPoints.push(readSummaryDataPoint(point, inner));
					break;
			}
		} else if (field === 2 && out.kind !== "gauge" && out.kind !== "summary") {
			expect(wireType, VARINT);
			// An enum is an int32; out-of-range values are kept, as prost keeps them.
			out.aggregationTemporality = Number(BigInt.asIntN(32, reader.uint64()));
		} else if (field === 3 && out.kind === "sum") {
			expect(wireType, VARINT);
			out.isMonotonic = reader.uint64() !== 0n;
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

/** A `uint32`, as prost reads one from a varint: its low 32 bits. */
function uint32(reader: Reader): number {
	return Number(BigInt.asUintN(32, reader.uint64()));
}

/** A `sint32`: zigzag over the varint's low 32 bits. */
function sint32(reader: Reader): number {
	const raw = Number(BigInt.asUintN(32, reader.uint64()));
	return (raw >>> 1) ^ -(raw & 1);
}

function sfixed64(reader: Reader): bigint {
	return BigInt.asIntN(64, reader.fixed64());
}

/**
 * A repeated number into `into`: packed, a length-delimited run of them, or
 * one alone on the element's own wire type.
 */
function repeated<T>(
	reader: Reader,
	wireType: number,
	element: number,
	read: (reader: Reader) => T,
	into: T[],
): void {
	if (wireType === LEN) {
		const packed = reader.message();
		while (packed.pos < packed.end) into.push(read(packed));
		return;
	}
	expect(wireType, element);
	into.push(read(reader));
}

function readExemplar(reader: Reader, depth: number): Exemplar {
	const out: Exemplar = { traceId: new Uint8Array(0), spanId: new Uint8Array(0) };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		switch (field) {
			case 2:
			case 3:
			case 6:
				skipKnown(reader, field, wireType, I64);
				break;
			case 4:
				expect(wireType, LEN);
				out.spanId = reader.bytes();
				break;
			case 5:
				expect(wireType, LEN);
				out.traceId = reader.bytes();
				break;
			case 7:
				expect(wireType, LEN);
				readKeyValue(reader.message(), nested(depth));
				break;
			default:
				reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readNumberDataPoint(reader: Reader, depth: number): NumberDataPoint {
	const out = emptyNumberDataPoint();
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		switch (field) {
			case 7:
				expect(wireType, LEN);
				out.attributes.push(readKeyValue(reader.message(), nested(depth)));
				break;
			case 2:
				skipKnown(reader, field, wireType, I64);
				break;
			case 3:
				expect(wireType, I64);
				out.timeUnixNano = reader.fixed64();
				break;
			case 4:
				expect(wireType, I64);
				out.value = { kind: "double", value: reader.double() };
				break;
			case 6:
				expect(wireType, I64);
				out.value = { kind: "int", value: sfixed64(reader) };
				break;
			case 5:
				expect(wireType, LEN);
				out.exemplars.push(readExemplar(reader.message(), nested(depth)));
				break;
			case 8:
				expect(wireType, VARINT);
				out.flags = uint32(reader);
				break;
			default:
				reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readHistogramDataPoint(reader: Reader, depth: number): HistogramDataPoint {
	const out = emptyHistogramDataPoint();
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		switch (field) {
			case 9:
				expect(wireType, LEN);
				out.attributes.push(readKeyValue(reader.message(), nested(depth)));
				break;
			case 2:
			case 11:
			case 12:
				skipKnown(reader, field, wireType, I64);
				break;
			case 3:
				expect(wireType, I64);
				out.timeUnixNano = reader.fixed64();
				break;
			case 4:
				expect(wireType, I64);
				out.count = reader.fixed64();
				break;
			case 5:
				expect(wireType, I64);
				out.sum = reader.double();
				break;
			case 6:
				repeated(reader, wireType, I64, (r) => r.fixed64(), out.bucketCounts);
				break;
			case 7:
				repeated(reader, wireType, I64, (r) => r.double(), out.explicitBounds);
				break;
			case 8:
				expect(wireType, LEN);
				out.exemplars.push(readExemplar(reader.message(), nested(depth)));
				break;
			case 10:
				expect(wireType, VARINT);
				out.flags = uint32(reader);
				break;
			default:
				reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readBuckets(reader: Reader, depth: number, out: Buckets): Buckets {
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, VARINT);
			out.offset = sint32(reader);
		} else if (field === 2) {
			repeated(reader, wireType, VARINT, (r) => r.uint64(), out.bucketCounts);
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readExponentialHistogramDataPoint(
	reader: Reader,
	depth: number,
): ExponentialHistogramDataPoint {
	const out = emptyExponentialHistogramDataPoint();
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		switch (field) {
			case 1:
				expect(wireType, LEN);
				out.attributes.push(readKeyValue(reader.message(), nested(depth)));
				break;
			case 2:
			case 12:
			case 13:
			case 14:
				skipKnown(reader, field, wireType, I64);
				break;
			case 3:
				expect(wireType, I64);
				out.timeUnixNano = reader.fixed64();
				break;
			case 4:
				expect(wireType, I64);
				out.count = reader.fixed64();
				break;
			case 5:
				expect(wireType, I64);
				out.sum = reader.double();
				break;
			case 6:
				expect(wireType, VARINT);
				out.scale = sint32(reader);
				break;
			case 7:
				expect(wireType, I64);
				out.zeroCount = reader.fixed64();
				break;
			case 8:
				expect(wireType, LEN);
				out.positive = readBuckets(
					reader.message(),
					nested(depth),
					out.positive ?? { offset: 0, bucketCounts: [] },
				);
				break;
			case 9:
				expect(wireType, LEN);
				out.negative = readBuckets(
					reader.message(),
					nested(depth),
					out.negative ?? { offset: 0, bucketCounts: [] },
				);
				break;
			case 10:
				expect(wireType, VARINT);
				out.flags = uint32(reader);
				break;
			case 11:
				expect(wireType, LEN);
				out.exemplars.push(readExemplar(reader.message(), nested(depth)));
				break;
			default:
				reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readValueAtQuantile(reader: Reader, depth: number): ValueAtQuantile {
	const out: ValueAtQuantile = { quantile: 0, value: 0 };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, I64);
			out.quantile = reader.double();
		} else if (field === 2) {
			expect(wireType, I64);
			out.value = reader.double();
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readSummaryDataPoint(reader: Reader, depth: number): SummaryDataPoint {
	const out = emptySummaryDataPoint();
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		switch (field) {
			case 7:
				expect(wireType, LEN);
				out.attributes.push(readKeyValue(reader.message(), nested(depth)));
				break;
			case 2:
				skipKnown(reader, field, wireType, I64);
				break;
			case 3:
				expect(wireType, I64);
				out.timeUnixNano = reader.fixed64();
				break;
			case 4:
				expect(wireType, I64);
				out.count = reader.fixed64();
				break;
			case 5:
				expect(wireType, I64);
				out.sum = reader.double();
				break;
			case 6:
				expect(wireType, LEN);
				out.quantileValues.push(readValueAtQuantile(reader.message(), nested(depth)));
				break;
			case 8:
				expect(wireType, VARINT);
				out.flags = uint32(reader);
				break;
			default:
				reader.skip(field, wireType, depth);
		}
	}
	return out;
}
