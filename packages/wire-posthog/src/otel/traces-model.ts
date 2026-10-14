/**
 * An OTLP traces export, `ExportTraceServiceRequest` (opentelemetry-proto
 * v1.11.1: collector/trace/v1, trace/v1, common/v1, resource/v1), whole, as
 * PostHog's capture-logs reads it for its traces intake. The protobuf and
 * JSON readers both make it. Attribute values are the logs model's, which
 * tell a value not sent from an empty one.
 *
 * The AI intake's model (`model.ts`) keeps only what an AI span needs; this
 * one keeps every field a span row stores.
 */

import type { InstrumentationScope, LogKeyValue } from "./logs-model.ts";

export interface SpanEvent {
	/** Unsigned 64-bit nanoseconds; 0 when unset. */
	timeUnixNano: bigint;
	name: string;
	attributes: LogKeyValue[];
	droppedAttributesCount: number;
}

export interface SpanLink {
	traceId: Uint8Array;
	spanId: Uint8Array;
	traceState: string;
	attributes: LogKeyValue[];
	droppedAttributesCount: number;
	/** A fixed32: the W3C trace flags and the context's remote bits. */
	flags: number;
}

export interface SpanStatus {
	message: string;
	/** 0 unset, 1 ok, 2 error; out-of-range values kept. */
	code: number;
}

export interface TraceSpan {
	traceId: Uint8Array;
	spanId: Uint8Array;
	traceState: string;
	parentSpanId: Uint8Array;
	/** A fixed32: the W3C trace flags and the context's remote bits. */
	flags: number;
	name: string;
	/** 0 unspecified, 1 internal, 2 server, 3 client, 4 producer, 5 consumer. */
	kind: number;
	startTimeUnixNano: bigint;
	endTimeUnixNano: bigint;
	attributes: LogKeyValue[];
	droppedAttributesCount: number;
	events: SpanEvent[];
	droppedEventsCount: number;
	links: SpanLink[];
	droppedLinksCount: number;
	/** Null where none was sent. */
	status: SpanStatus | null;
}

export interface ScopeSpans {
	scope: InstrumentationScope | null;
	spans: TraceSpan[];
}

export interface ResourceSpans {
	/** The resource's attributes, or null where no resource was sent. */
	resource: { attributes: LogKeyValue[] } | null;
	scopeSpans: ScopeSpans[];
}

export interface ExportTracesRequest {
	resourceSpans: ResourceSpans[];
}

export function emptyTraceSpan(): TraceSpan {
	return {
		traceId: new Uint8Array(0),
		spanId: new Uint8Array(0),
		traceState: "",
		parentSpanId: new Uint8Array(0),
		flags: 0,
		name: "",
		kind: 0,
		startTimeUnixNano: 0n,
		endTimeUnixNano: 0n,
		attributes: [],
		droppedAttributesCount: 0,
		events: [],
		droppedEventsCount: 0,
		links: [],
		droppedLinksCount: 0,
		status: null,
	};
}

export function countSpans(request: ExportTracesRequest): number {
	let count = 0;
	for (const rs of request.resourceSpans) for (const ss of rs.scopeSpans) count += ss.spans.length;
	return count;
}
