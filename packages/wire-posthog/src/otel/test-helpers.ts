/**
 * Test-only. Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/otel/test-helpers.ts.
 */

import type { OtelEvent } from "./convert.ts";

export const createEvent = (event: string, properties: Record<string, unknown>): OtelEvent => ({
	event,
	distinct_id: "user-123",
	properties,
});
