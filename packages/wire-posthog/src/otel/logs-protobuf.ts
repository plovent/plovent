/**
 * A protobuf reader for OTLP's `ExportLogsServiceRequest`, on the trace
 * reader's primitives (`protobuf.ts`), following prost as PostHog's
 * capture-logs decodes it: a truncated field, a known field on the wrong wire
 * type, invalid UTF-8 in a string it reads, or nesting past 100 messages is
 * an error; unknown fields are skipped; a singular message sent twice is
 * merged, a scalar sent twice takes the last. Fields capture-logs never reads
 * (schema URLs, dropped counts, a scope's attributes, entity references) are
 * skipped unchecked.
 *
 * Field numbers are opentelemetry-proto v1.11.1's: collector/logs/v1/
 * logs_service.proto, logs/v1/logs.proto, resource/v1/resource.proto and
 * common/v1/common.proto.
 */

import {
	emptyLogRecord,
	type ExportLogsServiceRequest,
	type InstrumentationScope,
	type LogKeyValue,
	type LogRecord,
	type LogValue,
	type ResourceLogs,
	type ScopeLogs,
} from "./logs-model.ts";
import { expect, I32, I64, LEN, nested, Reader, VARINT } from "./protobuf.ts";

/** Decodes a serialized `ExportLogsServiceRequest`. Throws `ProtobufError`. */
export function decodeExportLogsServiceRequest(bytes: Uint8Array): ExportLogsServiceRequest {
	const reader = new Reader(bytes);
	const request: ExportLogsServiceRequest = { resourceLogs: [] };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, LEN);
			request.resourceLogs.push(readResourceLogs(reader.message(), 1));
		} else {
			reader.skip(field, wireType, 0);
		}
	}
	return request;
}

function readResourceLogs(reader: Reader, depth: number): ResourceLogs {
	const out: ResourceLogs = { resource: null, scopeLogs: [] };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, LEN);
			const resource = out.resource ?? { attributes: [] };
			readAttributesOf(reader.message(), nested(depth), resource.attributes);
			out.resource = resource;
		} else if (field === 2) {
			expect(wireType, LEN);
			out.scopeLogs.push(readScopeLogs(reader.message(), nested(depth)));
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

/** A `Resource`'s attributes, field 1, into `into`; a `KeyValueList`'s too. */
export function readAttributesOf(reader: Reader, depth: number, into: LogKeyValue[]): void {
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, LEN);
			into.push(readKeyValue(reader.message(), nested(depth)));
		} else {
			reader.skip(field, wireType, depth);
		}
	}
}

function readScopeLogs(reader: Reader, depth: number): ScopeLogs {
	const out: ScopeLogs = { scope: null, logRecords: [] };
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
			out.logRecords.push(readLogRecord(reader.message(), nested(depth)));
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

export function readScope(
	reader: Reader,
	depth: number,
	out: InstrumentationScope,
): InstrumentationScope {
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, LEN);
			out.name = reader.string();
		} else if (field === 2) {
			expect(wireType, LEN);
			out.version = reader.string();
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readLogRecord(reader: Reader, depth: number): LogRecord {
	const out = emptyLogRecord();
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		switch (field) {
			case 1:
				expect(wireType, I64);
				out.timeUnixNano = reader.fixed64();
				break;
			case 2:
				expect(wireType, VARINT);
				// An enum is an int32; out-of-range values are kept, as prost keeps them.
				out.severityNumber = Number(BigInt.asIntN(32, reader.uint64()));
				break;
			case 3:
				expect(wireType, LEN);
				out.severityText = reader.string();
				break;
			case 5:
				expect(wireType, LEN);
				out.body = readAnyValue(reader.message(), nested(depth), out.body ?? null);
				break;
			case 6:
				expect(wireType, LEN);
				out.attributes.push(readKeyValue(reader.message(), nested(depth)));
				break;
			case 8:
				expect(wireType, I32);
				out.flags = reader.fixed32();
				break;
			case 9:
				expect(wireType, LEN);
				out.traceId = reader.bytes();
				break;
			case 10:
				expect(wireType, LEN);
				out.spanId = reader.bytes();
				break;
			case 11:
				expect(wireType, I64);
				out.observedTimeUnixNano = reader.fixed64();
				break;
			case 12:
				expect(wireType, LEN);
				out.eventName = reader.string();
				break;
			default:
				reader.skip(field, wireType, depth);
		}
	}
	return out;
}

export function readKeyValue(reader: Reader, depth: number): LogKeyValue {
	const out: LogKeyValue = { key: "" };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, LEN);
			out.key = reader.string();
		} else if (field === 2) {
			expect(wireType, LEN);
			out.value = readAnyValue(reader.message(), nested(depth), out.value ?? null);
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

/**
 * An `AnyValue`, merged over what an earlier occurrence set: the oneof takes
 * the last variant sent, and a repeated array or kvlist variant accumulates.
 * One with no variant set is null.
 */
function readAnyValue(reader: Reader, depth: number, existing: LogValue | null): LogValue | null {
	let value = existing;
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		switch (field) {
			case 1:
				expect(wireType, LEN);
				value = { kind: "string", value: reader.string() };
				break;
			case 2:
				expect(wireType, VARINT);
				value = { kind: "bool", value: reader.uint64() !== 0n };
				break;
			case 3:
				expect(wireType, VARINT);
				value = { kind: "int", value: BigInt.asIntN(64, reader.uint64()) };
				break;
			case 4:
				expect(wireType, I64);
				value = { kind: "double", value: reader.double() };
				break;
			case 5: {
				expect(wireType, LEN);
				const values = value?.kind === "array" ? value.values : [];
				const inner = reader.message();
				const innerDepth = nested(depth);
				for (let k = inner.key(); k !== null; k = inner.key()) {
					const [f, w] = k;
					if (f === 1) {
						expect(w, LEN);
						values.push(readAnyValue(inner.message(), nested(innerDepth), null));
					} else {
						inner.skip(f, w, innerDepth);
					}
				}
				value = { kind: "array", values };
				break;
			}
			case 6: {
				expect(wireType, LEN);
				const values = value?.kind === "kvlist" ? value.values : [];
				readAttributesOf(reader.message(), nested(depth), values);
				value = { kind: "kvlist", values };
				break;
			}
			case 7:
				expect(wireType, LEN);
				value = { kind: "bytes", value: reader.bytes() };
				break;
			default:
				reader.skip(field, wireType, depth);
		}
	}
	return value;
}
