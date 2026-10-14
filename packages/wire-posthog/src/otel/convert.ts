/**
 * A span event's OTel attributes, turned into PostHog's `$ai_*` properties:
 * the generic mapping, wrapped by the first library middleware that
 * recognises the span.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: nodejs/src/ingestion/pipelines/ai/
 * otel/index.ts and convert-raw-event.ts, less their Prometheus counters.
 */

import { mapOtelAttributes } from "./attribute-mapping.ts";
import { pydanticAi } from "./middleware/pydantic-ai.ts";
import { traceloop } from "./middleware/traceloop.ts";
import type { OtelLibraryMiddleware } from "./middleware/types.ts";
import { vercelAi } from "./middleware/vercel-ai.ts";

/** The fields of PostHog's `PluginEvent` that the conversion reads and writes. */
export interface OtelEvent {
	event: string;
	distinct_id: string;
	properties?: Record<string, unknown>;
}

// Checked in order, first match wins.
const MIDDLEWARES: OtelLibraryMiddleware[] = [pydanticAi, traceloop, vercelAi];

export function convertOtelEvent(event: OtelEvent): void {
	const middleware = MIDDLEWARES.find((mw) => mw.matches(event));
	if (middleware) {
		middleware.process(event, () => mapOtelAttributes(event));
	} else {
		mapOtelAttributes(event);
	}
}

/**
 * Converts an event that came in over OTLP; any other event is left alone.
 * `posthog.ai.debug` on the span keeps a copy of what arrived, in `$ai_debug_data`.
 */
export function convertRawEvent(event: OtelEvent): void {
	if (event.properties?.$ai_ingestion_source !== "otel") return;
	const debug = !!event.properties["posthog.ai.debug"];
	const rawProperties = debug ? structuredClone(event.properties) : undefined;

	convertOtelEvent(event);

	if (debug) {
		event.properties.$ai_debug = true;
		event.properties.$ai_debug_data = rawProperties;
	}
}
