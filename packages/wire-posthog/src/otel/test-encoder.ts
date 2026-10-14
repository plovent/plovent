/**
 * Test-only: a protobuf encoder for the OTLP model, standing in for prost's
 * `encode_to_vec` in the tests ported from PostHog, which build requests in
 * code. Its output is checked against the decoder, which is itself checked
 * against the official library's decode of real exports.
 */

import type {
	AnyValue,
	ExportTraceServiceRequest,
	KeyValue,
	ResourceSpans,
	ScopeSpans,
	Span,
	TimedEvent,
} from "./model.ts";
import { emptySpan } from "./model.ts";

class Writer {
	private readonly parts: number[] = [];

	varint(value: bigint | number): this {
		let v = BigInt.asUintN(64, BigInt(value));
		while (v >= 0x80n) {
			this.parts.push(Number(v & 0x7fn) | 0x80);
			v >>= 7n;
		}
		this.parts.push(Number(v));
		return this;
	}

	key(field: number, wireType: number): this {
		return this.varint(field * 8 + wireType);
	}

	bytes(field: number, data: Uint8Array): this {
		this.key(field, 2).varint(data.length);
		for (const byte of data) this.parts.push(byte);
		return this;
	}

	string(field: number, value: string): this {
		return this.bytes(field, new TextEncoder().encode(value));
	}

	message(field: number, inner: Writer): this {
		return this.bytes(field, inner.finish());
	}

	fixed64(field: number, value: bigint): this {
		this.key(field, 1);
		const buf = new DataView(new ArrayBuffer(8));
		buf.setBigUint64(0, value, true);
		for (let i = 0; i < 8; i++) this.parts.push(buf.getUint8(i));
		return this;
	}

	double(field: number, value: number): this {
		this.key(field, 1);
		const buf = new DataView(new ArrayBuffer(8));
		buf.setFloat64(0, value, true);
		for (let i = 0; i < 8; i++) this.parts.push(buf.getUint8(i));
		return this;
	}

	finish(): Uint8Array {
		return Uint8Array.from(this.parts);
	}
}

function anyValue(value: AnyValue): Writer {
	const w = new Writer();
	switch (value.kind) {
		case "string":
			return w.string(1, value.value);
		case "bool":
			return w.key(2, 0).varint(value.value ? 1 : 0);
		case "int":
			return w.key(3, 0).varint(value.value);
		case "double":
			return w.double(4, value.value);
		case "array": {
			const array = new Writer();
			for (const item of value.values) array.message(1, item ? anyValue(item) : new Writer());
			return w.message(5, array);
		}
		case "kvlist": {
			const list = new Writer();
			for (const kv of value.values) list.message(1, keyValue(kv));
			return w.message(6, list);
		}
		case "bytes":
			return w.bytes(7, value.value);
	}
}

function keyValue(kv: KeyValue): Writer {
	const w = new Writer().string(1, kv.key);
	if (kv.value) w.message(2, anyValue(kv.value));
	return w;
}

function timedEvent(event: TimedEvent): Writer {
	const w = new Writer();
	if (event.name) w.string(2, event.name);
	for (const kv of event.attributes) w.message(3, keyValue(kv));
	return w;
}

function span(s: Span): Writer {
	const w = new Writer();
	if (s.traceId.length) w.bytes(1, s.traceId);
	if (s.spanId.length) w.bytes(2, s.spanId);
	if (s.parentSpanId.length) w.bytes(4, s.parentSpanId);
	if (s.name) w.string(5, s.name);
	if (s.startTimeUnixNano) w.fixed64(7, s.startTimeUnixNano);
	if (s.endTimeUnixNano) w.fixed64(8, s.endTimeUnixNano);
	for (const kv of s.attributes) w.message(9, keyValue(kv));
	for (const event of s.events) w.message(11, timedEvent(event));
	if (s.status) {
		const status = new Writer();
		if (s.status.message) status.string(2, s.status.message);
		if (s.status.code) status.key(3, 0).varint(s.status.code);
		w.message(15, status);
	}
	return w;
}

function scopeSpans(ss: ScopeSpans): Writer {
	const w = new Writer();
	for (const s of ss.spans) w.message(2, span(s));
	return w;
}

function resourceSpans(rs: ResourceSpans): Writer {
	const w = new Writer();
	if (rs.resource) {
		const resource = new Writer();
		for (const kv of rs.resource.attributes) resource.message(1, keyValue(kv));
		w.message(1, resource);
	}
	for (const ss of rs.scopeSpans) w.message(2, scopeSpans(ss));
	return w;
}

export function encodeExportTraceServiceRequest(request: ExportTraceServiceRequest): Uint8Array {
	const w = new Writer();
	for (const rs of request.resourceSpans) w.message(1, resourceSpans(rs));
	return w.finish();
}

// Builders shaped like the Rust tests' `make_kv` and `make_span`.

export const str = (value: string): AnyValue => ({ kind: "string", value });
export const int = (value: number | bigint): AnyValue => ({ kind: "int", value: BigInt(value) });
export const bool = (value: boolean): AnyValue => ({ kind: "bool", value });
export const dbl = (value: number): AnyValue => ({ kind: "double", value });

export function kv(key: string, value: AnyValue | null): KeyValue {
	return { key, value };
}

export function bytesOf(length: number, fill: number): Uint8Array {
	return new Uint8Array(length).fill(fill);
}

export function makeSpan(
	traceId: Uint8Array,
	spanId: Uint8Array,
	parentSpanId: Uint8Array,
	startTimeNanos: bigint,
	attributes: KeyValue[],
	options: Partial<Span> = {},
): Span {
	return {
		...emptySpan(),
		traceId,
		spanId,
		parentSpanId,
		startTimeUnixNano: startTimeNanos,
		attributes,
		...options,
	};
}

/** A request of one resource and one scope. */
export function requestOf(
	spans: Span[],
	resourceAttributes: KeyValue[] | null = null,
): ExportTraceServiceRequest {
	return {
		resourceSpans: [
			{
				resource: resourceAttributes === null ? null : { attributes: resourceAttributes },
				scopeSpans: [{ spans }],
			},
		],
	};
}
