/**
 * The part of an OTLP trace export that PostHog reads: `ExportTraceServiceRequest`
 * from opentelemetry-proto's collector/trace/v1 and trace/v1, with only the
 * fields `rust/capture/src/otel/` uses. The protobuf and JSON readers both
 * produce this, so everything after them is encoding-blind.
 */

/** An `AnyValue` with its oneof set. An `AnyValue` with none set is `null`. */
export type AnyValue =
	| { kind: "string"; value: string }
	| { kind: "bool"; value: boolean }
	| { kind: "int"; value: bigint }
	| { kind: "double"; value: number }
	| { kind: "bytes"; value: Uint8Array }
	| { kind: "array"; values: Array<AnyValue | null> }
	| { kind: "kvlist"; values: KeyValue[] };

export interface KeyValue {
	key: string;
	value: AnyValue | null;
}

/** A span's event (`Span.Event`): `exception` is the one PostHog reads. */
export interface TimedEvent {
	name: string;
	attributes: KeyValue[];
}

/** `Status.code`: unset, ok, or error. */
export const STATUS_CODE_ERROR = 2;

export interface Status {
	code: number;
	message: string;
}

export interface Span {
	traceId: Uint8Array;
	spanId: Uint8Array;
	parentSpanId: Uint8Array;
	name: string;
	/** Unsigned 64-bit nanoseconds; 0 when unset. */
	startTimeUnixNano: bigint;
	endTimeUnixNano: bigint;
	attributes: KeyValue[];
	events: TimedEvent[];
	status: Status | null;
}

export interface Resource {
	attributes: KeyValue[];
}

export interface ScopeSpans {
	spans: Span[];
}

export interface ResourceSpans {
	resource: Resource | null;
	scopeSpans: ScopeSpans[];
}

export interface ExportTraceServiceRequest {
	resourceSpans: ResourceSpans[];
}

export function emptySpan(): Span {
	return {
		traceId: new Uint8Array(0),
		spanId: new Uint8Array(0),
		parentSpanId: new Uint8Array(0),
		name: "",
		startTimeUnixNano: 0n,
		endTimeUnixNano: 0n,
		attributes: [],
		events: [],
		status: null,
	};
}

export function toHex(bytes: Uint8Array): string {
	let out = "";
	for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
	return out;
}

export function countSpans(request: ExportTraceServiceRequest): number {
	let count = 0;
	for (const rs of request.resourceSpans) for (const ss of rs.scopeSpans) count += ss.spans.length;
	return count;
}
