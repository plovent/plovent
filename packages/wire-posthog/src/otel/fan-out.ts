/**
 * An OTLP export as events: one per AI span, carrying its resource's and its
 * own attributes plus the trace ids, timings and error status PostHog adds.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: rust/capture/src/otel/fan_out.rs.
 */

import { attributesToMap, setOwn } from "./attributes.ts";
import { applyErrorStatusProperties } from "./error-status.ts";
import { extractDistinctIdForSpan } from "./identity.ts";
import { type ExportTraceServiceRequest, type KeyValue, toHex } from "./model.ts";
import { getProviderRaw } from "./providers.ts";

export interface SpanEvent {
	event_name: string;
	distinct_id: string;
	properties: Record<string, unknown>;
	/** When the span started, in epoch milliseconds, or null when it does not say. */
	timestamp: number | null;
	/** The span's own ids, kept for its event id. */
	trace_id: string;
	span_id: string;
}

/**
 * OTel SDK auto-detected resource attribute prefixes that are noise for AI
 * events. User-set resource attributes (`user.id`, `posthog.ai.debug`) pass
 * through, since they match none of these.
 */
const NOISY_RESOURCE_PREFIXES = ["host.", "process.", "os.", "telemetry."];

function filterResourceAttributes(attrs: readonly KeyValue[]): Record<string, unknown> {
	return attributesToMap(
		attrs.filter((kv) => !NOISY_RESOURCE_PREFIXES.some((prefix) => kv.key.startsWith(prefix))),
	);
}

/**
 * Spans come from servers, where a GeoIP lookup would locate the server, so
 * it is off unless the span asks for it: `$geoip_disable`, or the resource
 * alias `posthog.geoip_disable`, which is consumed either way.
 */
function applyGeoipDefault(properties: Record<string, unknown>): void {
	const alias = properties["posthog.geoip_disable"];
	const hadAlias = Object.hasOwn(properties, "posthog.geoip_disable");
	delete properties["posthog.geoip_disable"];
	if (Object.hasOwn(properties, "$geoip_disable")) return;
	properties.$geoip_disable = hadAlias ? alias : true;
}

/** A span's start, as epoch milliseconds; null for the unset 0. */
export function nanosToMillis(nanos: bigint): number | null {
	return nanos === 0n ? null : Number(nanos / 1_000_000n);
}

/**
 * One event per AI span. `requestFallbackDistinctId` is used only when neither
 * the span nor its resource names a distinct id; see `extractDistinctIdForSpan`.
 */
export function expandIntoEvents(
	request: ExportTraceServiceRequest,
	requestFallbackDistinctId: string,
): SpanEvent[] {
	const events: SpanEvent[] = [];

	for (const rs of request.resourceSpans) {
		const resourceAttrs = rs.resource ? filterResourceAttributes(rs.resource.attributes) : {};

		for (const ss of rs.scopeSpans) {
			for (const span of ss.spans) {
				const provider = getProviderRaw(span.attributes);
				if (!provider) continue;

				const distinctId = extractDistinctIdForSpan(
					span.attributes,
					rs.resource,
					requestFallbackDistinctId,
				);
				const spanAttrs = attributesToMap(span.attributes);
				const eventName = provider.classify(spanAttrs);

				const properties: Record<string, unknown> = { ...resourceAttrs };
				for (const [key, value] of Object.entries(spanAttrs)) setOwn(properties, key, value);

				applyGeoipDefault(properties);

				const traceId = toHex(span.traceId);
				const spanId = toHex(span.spanId);
				properties.$ai_trace_id = traceId;
				properties.$ai_span_id = spanId;
				if (span.parentSpanId.length > 0) properties.$ai_parent_id = toHex(span.parentSpanId);
				properties.$ai_ingestion_source = "otel";

				if (span.name !== "") properties.$otel_span_name = span.name;
				properties.$otel_start_time_unix_nano = span.startTimeUnixNano.toString();
				properties.$otel_end_time_unix_nano = span.endTimeUnixNano.toString();
				applyErrorStatusProperties(span, properties);

				events.push({
					event_name: eventName,
					distinct_id: distinctId,
					properties,
					timestamp: nanosToMillis(span.startTimeUnixNano),
					trace_id: traceId,
					span_id: spanId,
				});
			}
		}
	}

	return events;
}
