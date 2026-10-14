/**
 * `/i/v1/traces`: PostHog's OpenTelemetry traces intake, where posthog-js's
 * tracing, a Cloudflare Worker's trace export and any OTLP/HTTP span exporter
 * send. Each span becomes a row of the `spans` table (API.md §5.38).
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 056762243c882d4a998a5e8e4fb8bcab9c294fb0: `export_traces_http` in
 * rust/capture-logs/src/service.rs and `KafkaTraceRow::new`
 * (`trace_record.rs`). The token and the body are read as for every signal
 * (`signal.ts`); the body is decoded as protobuf, else as one JSON value,
 * else as JSON Lines.
 *
 * Its span-to-row rules are `spanRow`'s.
 */

import { NO_SPAN_ID, NO_TRACE_ID, type SpanRow } from "@plovent/schema";
import { WireDecodeError } from "../types.ts";
import { uuidv5 } from "./endpoint.ts";
import { attributeBytes, resourceFingerprint } from "./logs.ts";
import type { InstrumentationScope, LogKeyValue } from "./logs-model.ts";
import { serdeString, serdeText } from "./jsontext.ts";
import { OtlpJsonError } from "./otlp-json.ts";
import { ProtobufError } from "./protobuf.ts";
import {
	BadSignalInput,
	I64_MAX,
	overrideTime,
	rfc3339Nanos,
	signalBody,
	signalToken,
	storedAttributes,
	upperHex,
	uuidV7,
} from "./signal.ts";
import { parseTracesJson } from "./traces-json.ts";
import type { ExportTracesRequest, TraceSpan } from "./traces-model.ts";
import { decodeExportTracesRequest } from "./traces-protobuf.ts";

/** The intake, with and without its trailing slash: PostHog's route, and OTLP's default. */
export const TRACES_PATHS: ReadonlySet<string> = new Set([
	"/i/v1/traces",
	"/i/v1/traces/",
	"/v1/traces",
	"/v1/traces/",
]);

/** The namespace a span row's id is made in, from its project, trace and span. */
export const SPAN_ROW_ID_NAMESPACE = "a368314d-eeca-4a40-ad8d-059199ae7870";

/** What an export's body says, and who sent it. */
export interface OtlpTraces {
	token: string;
	request: ExportTracesRequest;
	/** The body's size once decompressed. */
	bytes: number;
}

/** protobuf, else one JSON value, else JSON Lines; a 400 where none reads. */
export function decodeTraces(body: Uint8Array): ExportTracesRequest {
	let protobuf: string;
	try {
		return decodeExportTracesRequest(body);
	} catch (error) {
		if (!(error instanceof ProtobufError)) throw error;
		protobuf = error.message;
	}
	try {
		return parseTracesJson(body);
	} catch (error) {
		if (!(error instanceof OtlpJsonError)) throw error;
		throw new WireDecodeError(
			`Failed to decode JSON: ${error.message} or Protobuf: ${protobuf}`,
			400,
		);
	}
}

/** Reads, authenticates and decodes an export. Refusals are `WireDecodeError`s. */
export async function readOtlpTraces(request: Request): Promise<OtlpTraces> {
	const token = signalToken(request);
	const body = await signalBody(request);
	return { token, request: decodeTraces(body), bytes: body.length };
}

// ---------------------------------------------------------------------------
// Spans to rows.

/**
 * The attributes a span names its person by, first found first: posthog-js's
 * own, then OpenTelemetry's conventions for an end user.
 */
export const DISTINCT_ID_ATTRIBUTES = [
	"posthogDistinctId",
	"posthog.distinct_id",
	"$distinct_id",
	"user.id",
	"enduser.id",
] as const;

/** The attributes a span names its session by: posthog-js's own, then others'. */
export const SESSION_ID_ATTRIBUTES = [
	"sessionId",
	"$session_id",
	"posthog.session_id",
	"session.id",
] as const;

/** The first of `keys` a span's attributes, then its resource's, give a value. */
function joinKey(
	keys: readonly string[],
	attributes: Record<string, string>,
	resource: Record<string, string>,
): string {
	for (const from of [attributes, resource]) {
		for (const key of keys) {
			const value = from[key];
			if (value !== undefined && value !== "") return value;
		}
	}
	return "";
}

const utf8 = new TextEncoder();
const byteLength = (text: string) => utf8.encode(text).length;

/** Ids as PostHog keeps them, base64: what its byte count counts. */
const BASE64_TRACE_ID_BYTES = 24;
const BASE64_SPAN_ID_BYTES = 12;

const traceIdOf = (bytes: Uint8Array) => (bytes.length === 16 ? upperHex(bytes) : NO_TRACE_ID);
const spanIdOf = (bytes: Uint8Array) => (bytes.length === 8 ? upperHex(bytes) : NO_SPAN_ID);

/** A time past i64 nanoseconds is no time: PostHog's `try_into()?`. */
function checkedNanos(nanos: bigint): bigint {
	if (nanos > I64_MAX) throw new BadSignalInput();
	return nanos;
}

/**
 * One span as capture-logs makes its row (`KafkaTraceRow::new`):
 *
 * - **ids**: kept where 16 and 8 bytes long, else zeros; a root's parent is zeros.
 * - **timestamp**: the span's start, or arrival where unset; a start more
 *   than a day from arrival is arrival, the span's own kept in the attribute
 *   `$originalTimestamp`. **end_time**: as sent, or the start where unset.
 * - **service_name**: the resource's `service.name`; **instrumentation_scope**
 *   `name@version`.
 * - **events** and **links**: each with its attributes, as PostHog's arrays
 *   of JSON hold them, kept here as one JSON array each.
 * - **status**: its code, 0 where none was sent, and message.
 *
 * And plovent's: `duration_nanos`, the end less the start as sent;
 * `distinct_id` and `session_id`, from the span's attributes, then its
 * resource's; and an id made from the project, trace and span, so a span an
 * exporter resends keeps it.
 */
export async function spanRow(
	span: TraceSpan,
	resource: Record<string, string>,
	serviceName: string,
	fingerprint: string,
	scope: InstrumentationScope | null,
	project: string,
	now: number,
	/** The resource's attributes' bytes, as `attributeBytes` counts them. */
	resourceBytes = 0,
): Promise<{ row: SpanRow; overridden: boolean }> {
	const traceId = traceIdOf(span.traceId);
	const spanId = spanIdOf(span.spanId);
	const attributes = storedAttributes(span.attributes);
	let attributesBytes = attributeBytes(span.attributes);

	const start = overrideTime(span.startTimeUnixNano, now);
	if (start.overridden) {
		const original = rfc3339Nanos(start.sent);
		const given = span.attributes.findLast((kv) => kv.key === "$originalTimestamp");
		if (given) attributesBytes -= byteLength(given.key) + byteLength(serdeText(given.value));
		attributesBytes += byteLength("$originalTimestamp") + byteLength(original);
		attributes.$originalTimestamp = original;
	}
	const end = checkedNanos(span.endTimeUnixNano);
	const duration =
		span.startTimeUnixNano > 0n && end > 0n && end >= span.startTimeUnixNano
			? end - span.startTimeUnixNano
			: 0n;

	const events = span.events.map((event) => ({
		time_unix_nano: event.timeUnixNano.toString(),
		name: event.name,
		attributes: storedAttributes(event.attributes),
		dropped_attributes_count: event.droppedAttributesCount,
	}));
	const links = span.links.map((link) => ({
		trace_id: traceIdOf(link.traceId),
		span_id: spanIdOf(link.spanId),
		trace_state: link.traceState,
		attributes: storedAttributes(link.attributes),
		dropped_attributes_count: link.droppedAttributesCount,
		flags: link.flags,
	}));
	const statusMessage = span.status?.message ?? "";
	const instrumentationScope = scope ? `${scope.name}@${scope.version}` : "";
	const uuid =
		/[^0]/.test(traceId) && /[^0]/.test(spanId)
			? await uuidv5(SPAN_ROW_ID_NAMESPACE, `${project}:${traceId}:${spanId}`)
			: uuidV7(now);

	// capture-logs' `compute_kafka_trace_row_bytes`: its text's bytes, ids as base64.
	const bytes =
		byteLength(uuid) +
		BASE64_TRACE_ID_BYTES +
		BASE64_SPAN_ID_BYTES * 2 +
		byteLength(span.traceState) +
		byteLength(span.name) +
		byteLength(serviceName) +
		byteLength(instrumentationScope) +
		byteLength(statusMessage) +
		resourceBytes +
		attributesBytes +
		events.reduce((sum, event) => sum + byteLength(JSON.stringify(event)), 0) +
		links.reduce((sum, link) => sum + byteLength(JSON.stringify(link)), 0);

	return {
		row: {
			project_id: project,
			uuid,
			trace_id: traceId,
			span_id: spanId,
			parent_span_id: spanIdOf(span.parentSpanId),
			trace_state: span.traceState,
			name: span.name,
			kind: span.kind,
			trace_flags: span.flags,
			timestamp: Number(start.nanos / 1000n),
			end_time: end === 0n ? Number(start.nanos / 1000n) : Number(end / 1000n),
			duration_nanos: Number(duration),
			observed_timestamp: now * 1000,
			service_name: serviceName,
			resource_attributes: resource,
			resource_fingerprint: fingerprint,
			instrumentation_scope: instrumentationScope,
			attributes,
			dropped_attributes_count: span.droppedAttributesCount,
			events,
			dropped_events_count: span.droppedEventsCount,
			links,
			dropped_links_count: span.droppedLinksCount,
			status_code: span.status?.code ?? 0,
			status_message: statusMessage,
			distinct_id: joinKey(DISTINCT_ID_ATTRIBUTES, attributes, resource),
			session_id: joinKey(SESSION_ID_ATTRIBUTES, attributes, resource),
			bytes_uncompressed: bytes,
		},
		overridden: start.overridden,
	};
}

/** Every span of an export as a row, and how many had their start overridden. */
export async function spanRows(
	request: ExportTracesRequest,
	project: string,
	now: number,
): Promise<{ rows: SpanRow[]; overridden: number }> {
	const rows: SpanRow[] = [];
	let overridden = 0;
	for (const resourceSpans of request.resourceSpans) {
		const attributes: LogKeyValue[] = resourceSpans.resource?.attributes ?? [];
		const resource = storedAttributes(attributes);
		const named = attributes.findLast((kv) => kv.key === "service.name");
		const serviceName = named ? serdeString(named.value) : "";
		const fingerprint = await resourceFingerprint(resource);
		const resourceBytes = attributeBytes(attributes);
		for (const scopeSpans of resourceSpans.scopeSpans) {
			for (const span of scopeSpans.spans) {
				const made = await spanRow(
					span,
					resource,
					serviceName,
					fingerprint,
					scopeSpans.scope,
					project,
					now,
					resourceBytes,
				);
				rows.push(made.row);
				if (made.overridden) overridden++;
			}
		}
	}
	return { rows, overridden };
}
