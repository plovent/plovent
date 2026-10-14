/**
 * OTLP/JSON traces, read as PostHog's capture-logs reads them
 * (`parse_otel_traces_message`): the shared rules are `otlp-json.ts`'s, one
 * JSON value or JSON Lines whose resource spans are appended in order. Ids
 * are hex, as the OTLP specification has them in JSON; enums are integers.
 *
 * **One departure**, as for logs: times are taken as numbers too, as the OTLP
 * specification requires of a receiver.
 */

import {
	defaulted,
	hexBytes,
	int32,
	list,
	object,
	OtlpJsonError,
	optional,
	parseOtlpJson,
	readAttributes,
	readResource,
	readScope,
	str,
	u64,
	uint32,
} from "./otlp-json.ts";
import {
	emptyTraceSpan,
	type ExportTracesRequest,
	type ResourceSpans,
	type ScopeSpans,
	type SpanEvent,
	type SpanLink,
	type TraceSpan,
} from "./traces-model.ts";

/** A body as JSON: one value, else JSON Lines. Throws `OtlpJsonError` where neither reads. */
export function parseTracesJson(body: Uint8Array): ExportTracesRequest {
	return parseOtlpJson(
		body,
		readExportTracesRequest,
		() => ({ resourceSpans: [] }),
		(into, line) => into.resourceSpans.push(...line.resourceSpans),
	);
}

/** A parsed request. Throws `OtlpJsonError`. */
export function readExportTracesRequest(json: unknown): ExportTracesRequest {
	const root = object(json, "ExportTraceServiceRequest");
	if (!("resourceSpans" in root)) throw new OtlpJsonError("missing field `resourceSpans`");
	return { resourceSpans: list(root.resourceSpans, "resourceSpans").map(readResourceSpans) };
}

function readResourceSpans(value: unknown): ResourceSpans {
	const raw = object(value, "ResourceSpans");
	if (raw.schemaUrl !== undefined) str(raw.schemaUrl, "schemaUrl");
	return {
		resource: optional(raw.resource) ? null : { attributes: readResource(raw.resource) },
		scopeSpans: list(defaulted(raw.scopeSpans, []), "scopeSpans").map(readScopeSpans),
	};
}

function readScopeSpans(value: unknown): ScopeSpans {
	const raw = object(value, "ScopeSpans");
	if (raw.schemaUrl !== undefined) str(raw.schemaUrl, "schemaUrl");
	return {
		scope: optional(raw.scope) ? null : readScope(raw.scope),
		spans: list(defaulted(raw.spans, []), "spans").map(readSpan),
	};
}

function readSpan(value: unknown): TraceSpan {
	const raw = object(value, "Span");
	const span = emptyTraceSpan();
	if (raw.traceId !== undefined) span.traceId = hexBytes(raw.traceId, "traceId");
	if (raw.spanId !== undefined) span.spanId = hexBytes(raw.spanId, "spanId");
	span.traceState = str(defaulted(raw.traceState, ""), "traceState");
	if (raw.parentSpanId !== undefined)
		span.parentSpanId = hexBytes(raw.parentSpanId, "parentSpanId");
	if (raw.flags !== undefined) span.flags = uint32(raw.flags, "flags");
	span.name = str(defaulted(raw.name, ""), "name");
	if (raw.kind !== undefined) span.kind = int32(raw.kind, "kind");
	if (raw.startTimeUnixNano !== undefined) {
		span.startTimeUnixNano = u64(raw.startTimeUnixNano, "startTimeUnixNano");
	}
	if (raw.endTimeUnixNano !== undefined) {
		span.endTimeUnixNano = u64(raw.endTimeUnixNano, "endTimeUnixNano");
	}
	span.attributes = readAttributes(defaulted(raw.attributes, []), 0);
	if (raw.droppedAttributesCount !== undefined) {
		span.droppedAttributesCount = uint32(raw.droppedAttributesCount, "droppedAttributesCount");
	}
	span.events = list(defaulted(raw.events, []), "events").map(readEvent);
	if (raw.droppedEventsCount !== undefined) {
		span.droppedEventsCount = uint32(raw.droppedEventsCount, "droppedEventsCount");
	}
	span.links = list(defaulted(raw.links, []), "links").map(readLink);
	if (raw.droppedLinksCount !== undefined) {
		span.droppedLinksCount = uint32(raw.droppedLinksCount, "droppedLinksCount");
	}
	if (!optional(raw.status)) {
		const status = object(raw.status, "Status");
		span.status = {
			message: str(defaulted(status.message, ""), "message"),
			code: status.code === undefined ? 0 : int32(status.code, "code"),
		};
	}
	return span;
}

function readEvent(value: unknown): SpanEvent {
	const raw = object(value, "Event");
	return {
		timeUnixNano: raw.timeUnixNano === undefined ? 0n : u64(raw.timeUnixNano, "timeUnixNano"),
		name: str(defaulted(raw.name, ""), "name"),
		attributes: readAttributes(defaulted(raw.attributes, []), 0),
		droppedAttributesCount:
			raw.droppedAttributesCount === undefined
				? 0
				: uint32(raw.droppedAttributesCount, "droppedAttributesCount"),
	};
}

function readLink(value: unknown): SpanLink {
	const raw = object(value, "Link");
	return {
		traceId: raw.traceId === undefined ? new Uint8Array(0) : hexBytes(raw.traceId, "traceId"),
		spanId: raw.spanId === undefined ? new Uint8Array(0) : hexBytes(raw.spanId, "spanId"),
		traceState: str(defaulted(raw.traceState, ""), "traceState"),
		attributes: readAttributes(defaulted(raw.attributes, []), 0),
		droppedAttributesCount:
			raw.droppedAttributesCount === undefined
				? 0
				: uint32(raw.droppedAttributesCount, "droppedAttributesCount"),
		flags: raw.flags === undefined ? 0 : uint32(raw.flags, "flags"),
	};
}
