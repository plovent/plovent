/**
 * Whose span it is: a span attribute, else a resource attribute, else one
 * stand-in id for the whole request.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: rust/capture/src/otel/identity.rs.
 */

import type { KeyValue, Resource } from "./model.ts";

/**
 * Span-level keys checked in order. AI SDK metadata and runtime context are
 * both per-call, so they can identify spans from multi-tenant processes.
 */
const SPAN_DISTINCT_ID_KEYS = [
	"ai.telemetry.metadata.posthog_distinct_id",
	"ai.settings.context.posthog_distinct_id",
	"posthog.distinct_id",
	"user.id",
];

/** Resource-level keys: the per-process fallback when no span sets one. */
const RESOURCE_DISTINCT_ID_KEYS = ["posthog.distinct_id", "user.id"];

function getStringAttr(attrs: readonly KeyValue[], key: string): string | null {
	// The first attribute with the key decides, as PostHog's `find` does.
	const value = attrs.find((attr) => attr.key === key)?.value;
	return value?.kind === "string" && value.value !== "" ? value.value : null;
}

/**
 * The span's distinct id. A single request can carry spans for many users
 * (serverless and multi-tenant runtimes), so it is resolved per span.
 */
export function extractDistinctIdForSpan(
	spanAttrs: readonly KeyValue[],
	resource: Resource | null,
	fallback: string,
): string {
	for (const key of SPAN_DISTINCT_ID_KEYS) {
		const id = getStringAttr(spanAttrs, key);
		if (id !== null) return id;
	}
	if (resource) {
		for (const key of RESOURCE_DISTINCT_ID_KEYS) {
			const id = getStringAttr(resource.attributes, key);
			if (id !== null) return id;
		}
	}
	return fallback;
}

/**
 * One UUID per request, for spans nothing identifies: sharing it keeps a
 * request's anonymous spans on one distinct id rather than one each.
 */
export function requestFallbackDistinctId(): string {
	return crypto.randomUUID();
}
