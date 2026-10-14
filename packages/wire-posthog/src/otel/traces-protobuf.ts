/**
 * A protobuf reader for OTLP's `ExportTraceServiceRequest`, whole, on the
 * logs reader's rules (`logs-protobuf.ts`): prost's, as PostHog's
 * capture-logs decodes its traces. Unknown fields are skipped, a singular
 * message sent twice is merged, a scalar sent twice takes the last. Schema
 * URLs and a scope's attributes are skipped unchecked.
 *
 * Field numbers are opentelemetry-proto v1.11.1's: collector/trace/v1/
 * trace_service.proto, trace/v1/trace.proto.
 */

import { readAttributesOf, readKeyValue, readScope } from "./logs-protobuf.ts";
import { expect, I32, I64, LEN, nested, Reader, VARINT } from "./protobuf.ts";
import {
	emptyTraceSpan,
	type ExportTracesRequest,
	type ResourceSpans,
	type ScopeSpans,
	type SpanEvent,
	type SpanLink,
	type SpanStatus,
	type TraceSpan,
} from "./traces-model.ts";

/** Decodes a serialized `ExportTraceServiceRequest`. Throws `ProtobufError`. */
export function decodeExportTracesRequest(bytes: Uint8Array): ExportTracesRequest {
	const reader = new Reader(bytes);
	const request: ExportTracesRequest = { resourceSpans: [] };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, LEN);
			request.resourceSpans.push(readResourceSpans(reader.message(), 1));
		} else {
			reader.skip(field, wireType, 0);
		}
	}
	return request;
}

function readResourceSpans(reader: Reader, depth: number): ResourceSpans {
	const out: ResourceSpans = { resource: null, scopeSpans: [] };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, LEN);
			const resource = out.resource ?? { attributes: [] };
			readAttributesOf(reader.message(), nested(depth), resource.attributes);
			out.resource = resource;
		} else if (field === 2) {
			expect(wireType, LEN);
			out.scopeSpans.push(readScopeSpans(reader.message(), nested(depth)));
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readScopeSpans(reader: Reader, depth: number): ScopeSpans {
	const out: ScopeSpans = { scope: null, spans: [] };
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
			out.spans.push(readSpan(reader.message(), nested(depth)));
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

/** An enum or a `uint32` as prost keeps it: the low 32 bits, an enum's signed. */
const int32Of = (reader: Reader) => Number(BigInt.asIntN(32, reader.uint64()));
const uint32Of = (reader: Reader) => Number(BigInt.asUintN(32, reader.uint64()));

function readSpan(reader: Reader, depth: number): TraceSpan {
	const out = emptyTraceSpan();
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		switch (field) {
			case 1:
				expect(wireType, LEN);
				out.traceId = reader.bytes();
				break;
			case 2:
				expect(wireType, LEN);
				out.spanId = reader.bytes();
				break;
			case 3:
				expect(wireType, LEN);
				out.traceState = reader.string();
				break;
			case 4:
				expect(wireType, LEN);
				out.parentSpanId = reader.bytes();
				break;
			case 5:
				expect(wireType, LEN);
				out.name = reader.string();
				break;
			case 6:
				expect(wireType, VARINT);
				out.kind = int32Of(reader);
				break;
			case 7:
				expect(wireType, I64);
				out.startTimeUnixNano = reader.fixed64();
				break;
			case 8:
				expect(wireType, I64);
				out.endTimeUnixNano = reader.fixed64();
				break;
			case 9:
				expect(wireType, LEN);
				out.attributes.push(readKeyValue(reader.message(), nested(depth)));
				break;
			case 10:
				expect(wireType, VARINT);
				out.droppedAttributesCount = uint32Of(reader);
				break;
			case 11:
				expect(wireType, LEN);
				out.events.push(readEvent(reader.message(), nested(depth)));
				break;
			case 12:
				expect(wireType, VARINT);
				out.droppedEventsCount = uint32Of(reader);
				break;
			case 13:
				expect(wireType, LEN);
				out.links.push(readLink(reader.message(), nested(depth)));
				break;
			case 14:
				expect(wireType, VARINT);
				out.droppedLinksCount = uint32Of(reader);
				break;
			case 15:
				expect(wireType, LEN);
				out.status = readStatus(reader.message(), nested(depth), out.status);
				break;
			case 16:
				expect(wireType, I32);
				out.flags = reader.fixed32();
				break;
			default:
				reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readEvent(reader: Reader, depth: number): SpanEvent {
	const out: SpanEvent = { timeUnixNano: 0n, name: "", attributes: [], droppedAttributesCount: 0 };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		switch (field) {
			case 1:
				expect(wireType, I64);
				out.timeUnixNano = reader.fixed64();
				break;
			case 2:
				expect(wireType, LEN);
				out.name = reader.string();
				break;
			case 3:
				expect(wireType, LEN);
				out.attributes.push(readKeyValue(reader.message(), nested(depth)));
				break;
			case 4:
				expect(wireType, VARINT);
				out.droppedAttributesCount = uint32Of(reader);
				break;
			default:
				reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readLink(reader: Reader, depth: number): SpanLink {
	const out: SpanLink = {
		traceId: new Uint8Array(0),
		spanId: new Uint8Array(0),
		traceState: "",
		attributes: [],
		droppedAttributesCount: 0,
		flags: 0,
	};
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		switch (field) {
			case 1:
				expect(wireType, LEN);
				out.traceId = reader.bytes();
				break;
			case 2:
				expect(wireType, LEN);
				out.spanId = reader.bytes();
				break;
			case 3:
				expect(wireType, LEN);
				out.traceState = reader.string();
				break;
			case 4:
				expect(wireType, LEN);
				out.attributes.push(readKeyValue(reader.message(), nested(depth)));
				break;
			case 5:
				expect(wireType, VARINT);
				out.droppedAttributesCount = uint32Of(reader);
				break;
			case 6:
				expect(wireType, I32);
				out.flags = reader.fixed32();
				break;
			default:
				reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readStatus(reader: Reader, depth: number, existing: SpanStatus | null): SpanStatus {
	const out: SpanStatus = existing ?? { message: "", code: 0 };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 2) {
			expect(wireType, LEN);
			out.message = reader.string();
		} else if (field === 3) {
			expect(wireType, VARINT);
			out.code = int32Of(reader);
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}
