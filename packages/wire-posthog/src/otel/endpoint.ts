/**
 * `/i/v0/ai/otel`: PostHog's OTLP/HTTP trace endpoint for LLM analytics, where
 * the OpenTelemetry exporters in `@posthog/ai`, posthog-python and posthog-go
 * send spans. Each AI span becomes an `$ai_*` event, and every other span is
 * dropped.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: `otel_handler` in
 * rust/capture/src/otel/mod.rs, up to the point it hands events on, with the
 * conversion PostHog's ingestion then applies (`convertRawEvent`) done here.
 *
 * Left out of PostHog's handler, as Plovent has neither: AI-gateway
 * provenance signing, and event restrictions. Its answers are kept: `{}` for a
 * success, and 400 — which an OTLP exporter does not retry — for a request
 * that can never succeed.
 *
 * One addition. PostHog gives each span's event a fresh random id, so an
 * exporter that retries a failed export writes its spans twice. Here the id is
 * derived from the project token and the span's trace and span ids, so a
 * retry writes the same events again and `event_id` deduplicates them. A span
 * whose ids are missing or all zero, which OTLP calls invalid, gets a random id.
 */

import { readBody } from "../limits.ts";
import { corsHeaders } from "../responses.ts";
import { WireDecodeError, type WireEvent } from "../types.ts";
import { convertRawEvent, type OtelEvent } from "./convert.ts";
import { expandIntoEvents, type SpanEvent } from "./fan-out.ts";
import { requestFallbackDistinctId } from "./identity.ts";
import { parseOtlpRequest } from "./ingestion.ts";
import { countSpans } from "./model.ts";

/** The endpoint, with and without its trailing slash. */
export const OTLP_PATHS: ReadonlySet<string> = new Set(["/i/v0/ai/otel", "/i/v0/ai/otel/"]);

/** The largest body, compressed or not. */
export const OTEL_BODY_SIZE = 4 * 1024 * 1024;

/**
 * The most AI spans a request may carry. Over it is a 400 that loses the
 * batch, so the SDKs cap their batches here.
 */
export const MAX_SPANS_PER_REQUEST = 100;

/**
 * The most spans of any kind, checked before any attribute is converted: set
 * well above the AI cap for exporters that send HTTP and AI spans together.
 */
export const MAX_RAW_SPANS_PER_REQUEST = 1000;

/**
 * The namespace of the event ids derived from spans. **Never change this**: a
 * retry after a change would no longer deduplicate against what landed before it.
 */
export const OTEL_EVENT_ID_NAMESPACE = "e54f791b-c434-4c18-9484-c383faf9bc39";

/** PostHog's `validate_token` (rust/capture/src/token.rs). */
const MAX_TOKEN_LENGTH = 64;

export interface OtlpExport {
	token: string;
	/** One per AI span, converted: ready for `ingest`. */
	events: WireEvent[];
	/**
	 * The stand-in distinct id of spans nothing identified. PostHog's AI lane
	 * never writes a person, and one person per anonymous export would be
	 * noise, so these events go without one and without a lookup.
	 */
	personless: ReadonlySet<string>;
	/** The decompressed body's size. */
	bytes: number;
	/** Spans in the request, AI or not. */
	spans: number;
}

/** Reads, authenticates, decodes and converts an export. Refusals are `WireDecodeError`s. */
export async function readOtlpExport(request: Request): Promise<OtlpExport> {
	const body = await readBody(request, OTEL_BODY_SIZE);
	if (body.length === 0) throw new WireDecodeError("request missing data payload", 400);

	const authorization = request.headers.get("authorization") ?? "";
	if (!authorization.startsWith("Bearer ")) {
		throw new WireDecodeError("event submitted without an api_key", 401);
	}
	const token = authorization.slice(7);
	const problem = invalidToken(token);
	if (problem) throw new WireDecodeError(`API key is not valid: ${problem}`, 401);

	const parsed = await parseOtlpRequest(body, request.headers, OTEL_BODY_SIZE);
	const spans = countSpans(parsed.request);
	const nothing: OtlpExport = {
		token,
		events: [],
		personless: new Set(),
		bytes: parsed.bytes,
		spans,
	};
	if (spans === 0) return nothing;

	// Capped before any attribute is converted: compact protobuf packs many spans into 4 MB.
	if (spans > MAX_RAW_SPANS_PER_REQUEST) {
		throw new WireDecodeError(
			`failed to parse request: Too many spans: ${spans} exceeds limit of ${MAX_RAW_SPANS_PER_REQUEST}`,
			400,
		);
	}

	const fallback = requestFallbackDistinctId();
	const spanEvents = expandIntoEvents(parsed.request, fallback);
	if (spanEvents.length === 0) return nothing;
	if (spanEvents.length > MAX_SPANS_PER_REQUEST) {
		throw new WireDecodeError(
			`failed to parse request: Too many AI spans: ${spanEvents.length} exceeds limit of ${MAX_SPANS_PER_REQUEST}`,
			400,
		);
	}

	const events = await Promise.all(spanEvents.map((spanEvent) => toWireEvent(spanEvent, token)));
	const anonymous = events.some((event) => event.distinct_id === fallback);
	return {
		token,
		events,
		personless: new Set(anonymous ? [fallback] : []),
		bytes: parsed.bytes,
		spans,
	};
}

async function toWireEvent(spanEvent: SpanEvent, token: string): Promise<WireEvent> {
	const event: OtelEvent = {
		event: spanEvent.event_name,
		distinct_id: spanEvent.distinct_id,
		properties: spanEvent.properties,
	};
	convertRawEvent(event);

	const wire: WireEvent = {
		event: event.event,
		distinct_id: event.distinct_id,
		properties: event.properties ?? {},
	};
	// Without a start time the event is timestamped on arrival, as PostHog does.
	if (spanEvent.timestamp !== null) wire.timestamp = new Date(spanEvent.timestamp).toISOString();
	const uuid = await spanEventId(token, spanEvent.trace_id, spanEvent.span_id);
	if (uuid !== null) wire.uuid = uuid;
	return wire;
}

/** The span's event id, or null for a span OTLP would call invalid. */
export async function spanEventId(
	token: string,
	traceId: string,
	spanId: string,
): Promise<string | null> {
	if (!/[^0]/.test(traceId) || !/[^0]/.test(spanId)) return null;
	return uuidv5(OTEL_EVENT_ID_NAMESPACE, `${token}:${traceId}:${spanId}`);
}

/** RFC 9562 UUIDv5, as `personIdFor` computes person ids. */
export async function uuidv5(namespace: string, name: string): Promise<string> {
	const ns = namespace.replaceAll("-", "");
	const nameBytes = new TextEncoder().encode(name);
	const data = new Uint8Array(16 + nameBytes.length);
	for (let i = 0; i < 16; i++) data[i] = Number.parseInt(ns.slice(i * 2, i * 2 + 2), 16);
	data.set(nameBytes, 16);
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", data));
	hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
	hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
	const hex = Array.from(hash.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function invalidToken(token: string): string | null {
	if (token === "") return "empty";
	if (new TextEncoder().encode(token).length > MAX_TOKEN_LENGTH) return "too_long";
	// oxlint-disable-next-line eslint/no-control-regex -- ASCII is exactly the check.
	if (!/^[\x00-\x7f]*$/.test(token)) return "not_ascii";
	if (token.startsWith("phx_")) return "personal_api_key";
	if (token.includes("\0")) return "null_byte";
	return null;
}

const JSON_HEADERS = { "content-type": "application/json" };

/** A successful export: `{}`, whatever the request's encoding, as PostHog answers. */
export function otlpOk(request: Request): Response {
	return new Response("{}", { status: 200, headers: { ...JSON_HEADERS, ...corsHeaders(request) } });
}

/**
 * A refusal the exporter must not retry: 400 with `{"error": ...}`, PostHog's
 * `non_retryable_rejection`. OTLP exporters retry only 429, 502, 503 and 504.
 */
export function otlpRejected(request: Request, message: string): Response {
	return new Response(JSON.stringify({ error: message }), {
		status: 400,
		headers: { ...JSON_HEADERS, ...corsHeaders(request) },
	});
}
