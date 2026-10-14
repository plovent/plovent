/**
 * A protobuf reader for OTLP's `ExportTraceServiceRequest`, hand-written so the
 * Worker needs no protobuf runtime.
 *
 * It follows prost, which PostHog decodes with: a truncated field, a known
 * field on the wrong wire type, invalid UTF-8 in a string it reads, or nesting
 * past 100 messages is an error; unknown fields are skipped; a singular message
 * field sent twice is merged, and a repeated scalar sent twice takes the last.
 * Fields PostHog never reads (trace state, kind, links, the scope, schema URLs,
 * dropped counts) are skipped without being checked, so a malformed one that
 * prost would refuse is accepted here.
 *
 * Field numbers are opentelemetry-proto's: collector/trace/v1/trace_service.proto,
 * trace/v1/trace.proto, resource/v1/resource.proto and common/v1/common.proto.
 */

import {
	type AnyValue,
	type ExportTraceServiceRequest,
	emptySpan,
	type KeyValue,
	type Resource,
	type ResourceSpans,
	type ScopeSpans,
	type Span,
	type Status,
	type TimedEvent,
} from "./model.ts";

export class ProtobufError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProtobufError";
	}
}

export const VARINT = 0;
export const I64 = 1;
export const LEN = 2;
const SGROUP = 3;
const EGROUP = 4;
export const I32 = 5;

/** prost's default recursion limit. */
const RECURSION_LIMIT = 100;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Plain fields, not parameter properties: Node's type stripping, which runs the
// benchmark and the trace, cannot handle those.
export class Reader {
	readonly buf: Uint8Array;
	pos: number;
	readonly end: number;
	private readonly view: DataView;

	constructor(buf: Uint8Array, pos = 0, end = buf.length) {
		this.buf = buf;
		this.pos = pos;
		this.end = end;
		this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	}

	/** A varint that must fit a JavaScript number: tags and lengths. */
	uint(): number {
		let result = 0;
		let multiplier = 1;
		for (let i = 0; i < 10; i++) {
			if (this.pos >= this.end) throw new ProtobufError("buffer underflow");
			const byte = this.buf[this.pos++] as number;
			result += (byte & 0x7f) * multiplier;
			if ((byte & 0x80) === 0) {
				if (!Number.isSafeInteger(result)) throw new ProtobufError("varint too large");
				return result;
			}
			multiplier *= 128;
		}
		throw new ProtobufError("invalid varint");
	}

	/** A full 64-bit varint, unsigned. */
	uint64(): bigint {
		let result = 0n;
		let shift = 0n;
		for (let i = 0; i < 10; i++) {
			if (this.pos >= this.end) throw new ProtobufError("buffer underflow");
			const byte = this.buf[this.pos++] as number;
			result |= BigInt(byte & 0x7f) << shift;
			if ((byte & 0x80) === 0) return BigInt.asUintN(64, result);
			shift += 7n;
		}
		throw new ProtobufError("invalid varint");
	}

	fixed64(): bigint {
		if (this.end - this.pos < 8) throw new ProtobufError("buffer underflow");
		const value = this.view.getBigUint64(this.pos, true);
		this.pos += 8;
		return value;
	}

	fixed32(): number {
		if (this.end - this.pos < 4) throw new ProtobufError("buffer underflow");
		const value = this.view.getUint32(this.pos, true);
		this.pos += 4;
		return value;
	}

	double(): number {
		if (this.end - this.pos < 8) throw new ProtobufError("buffer underflow");
		const value = this.view.getFloat64(this.pos, true);
		this.pos += 8;
		return value;
	}

	/** The bounds of a length-delimited field's payload; the reader moves past it. */
	delimited(): [number, number] {
		const length = this.uint();
		if (length > this.end - this.pos) throw new ProtobufError("buffer underflow");
		const start = this.pos;
		this.pos += length;
		return [start, this.pos];
	}

	bytes(): Uint8Array {
		const [start, end] = this.delimited();
		return this.buf.slice(start, end);
	}

	string(): string {
		const [start, end] = this.delimited();
		try {
			return utf8.decode(this.buf.subarray(start, end));
		} catch {
			throw new ProtobufError("invalid string value: data is not UTF-8 encoded");
		}
	}

	/** A sub-reader over a length-delimited field. */
	message(): Reader {
		const [start, end] = this.delimited();
		return new Reader(this.buf, start, end);
	}

	/** The next field's number and wire type, or null at the end. */
	key(): [number, number] | null {
		if (this.pos >= this.end) return null;
		const key = this.uint();
		if (key > 0xffffffff) throw new ProtobufError(`invalid key value: ${key}`);
		const wireType = key & 7;
		const field = Math.floor(key / 8);
		if (field === 0) throw new ProtobufError("invalid tag value: 0");
		if (wireType > I32) throw new ProtobufError(`invalid wire type value: ${wireType}`);
		return [field, wireType];
	}

	skip(field: number, wireType: number, depth: number): void {
		switch (wireType) {
			case VARINT:
				this.uint64();
				return;
			case I64:
				if (this.end - this.pos < 8) throw new ProtobufError("buffer underflow");
				this.pos += 8;
				return;
			case LEN:
				this.delimited();
				return;
			case I32:
				if (this.end - this.pos < 4) throw new ProtobufError("buffer underflow");
				this.pos += 4;
				return;
			case SGROUP: {
				if (depth >= RECURSION_LIMIT) throw new ProtobufError("recursion limit reached");
				for (;;) {
					const next = this.key();
					if (next === null) throw new ProtobufError("unexpected end of group");
					const [innerField, innerType] = next;
					if (innerType === EGROUP) {
						if (innerField !== field) throw new ProtobufError("unexpected end group tag");
						return;
					}
					this.skip(innerField, innerType, depth + 1);
				}
			}
			default:
				throw new ProtobufError("unexpected end group tag");
		}
	}
}

export function expect(wireType: number, expected: number): void {
	if (wireType !== expected) {
		throw new ProtobufError(`invalid wire type: ${wireType} (expected ${expected})`);
	}
}

export function nested(depth: number): number {
	if (depth + 1 > RECURSION_LIMIT) throw new ProtobufError("recursion limit reached");
	return depth + 1;
}

/** Decodes a serialized `ExportTraceServiceRequest`. Throws `ProtobufError`. */
export function decodeExportTraceServiceRequest(bytes: Uint8Array): ExportTraceServiceRequest {
	const reader = new Reader(bytes);
	const request: ExportTraceServiceRequest = { resourceSpans: [] };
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
			out.resource = readResource(
				reader.message(),
				nested(depth),
				out.resource ?? { attributes: [] },
			);
		} else if (field === 2) {
			expect(wireType, LEN);
			out.scopeSpans.push(readScopeSpans(reader.message(), nested(depth)));
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readResource(reader: Reader, depth: number, out: Resource): Resource {
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, LEN);
			out.attributes.push(readKeyValue(reader.message(), nested(depth)));
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readScopeSpans(reader: Reader, depth: number): ScopeSpans {
	const out: ScopeSpans = { spans: [] };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 2) {
			expect(wireType, LEN);
			out.spans.push(readSpan(reader.message(), nested(depth)));
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readSpan(reader: Reader, depth: number): Span {
	const out = emptySpan();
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
			case 4:
				expect(wireType, LEN);
				out.parentSpanId = reader.bytes();
				break;
			case 5:
				expect(wireType, LEN);
				out.name = reader.string();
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
			case 11:
				expect(wireType, LEN);
				out.events.push(readSpanEvent(reader.message(), nested(depth)));
				break;
			case 15:
				expect(wireType, LEN);
				out.status = readStatus(
					reader.message(),
					nested(depth),
					out.status ?? { code: 0, message: "" },
				);
				break;
			default:
				reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readSpanEvent(reader: Reader, depth: number): TimedEvent {
	const out: TimedEvent = { name: "", attributes: [] };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 2) {
			expect(wireType, LEN);
			out.name = reader.string();
		} else if (field === 3) {
			expect(wireType, LEN);
			out.attributes.push(readKeyValue(reader.message(), nested(depth)));
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readStatus(reader: Reader, depth: number, out: Status): Status {
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 2) {
			expect(wireType, LEN);
			out.message = reader.string();
		} else if (field === 3) {
			expect(wireType, VARINT);
			// An enum is an int32; out-of-range values are kept, as prost keeps them.
			out.code = Number(BigInt.asIntN(32, reader.uint64()));
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

function readKeyValue(reader: Reader, depth: number): KeyValue {
	const out: KeyValue = { key: "", value: null };
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, LEN);
			out.key = reader.string();
		} else if (field === 2) {
			expect(wireType, LEN);
			out.value = readAnyValue(reader.message(), nested(depth), out.value);
		} else {
			reader.skip(field, wireType, depth);
		}
	}
	return out;
}

/**
 * An `AnyValue`, merged over what an earlier occurrence set: the oneof takes
 * the last variant sent, and a repeated array or kvlist variant accumulates.
 */
function readAnyValue(reader: Reader, depth: number, existing: AnyValue | null): AnyValue | null {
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
				readArrayValue(reader.message(), nested(depth), values);
				value = { kind: "array", values };
				break;
			}
			case 6: {
				expect(wireType, LEN);
				const values = value?.kind === "kvlist" ? value.values : [];
				readKeyValueList(reader.message(), nested(depth), values);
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

function readArrayValue(reader: Reader, depth: number, into: Array<AnyValue | null>): void {
	for (let key = reader.key(); key !== null; key = reader.key()) {
		const [field, wireType] = key;
		if (field === 1) {
			expect(wireType, LEN);
			into.push(readAnyValue(reader.message(), nested(depth), null));
		} else {
			reader.skip(field, wireType, depth);
		}
	}
}

function readKeyValueList(reader: Reader, depth: number, into: KeyValue[]): void {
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
