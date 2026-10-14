/**
 * The ids that tie an AI event into its trace, made text before it is stored.
 *
 * A trace is put together by comparing these as text: a span whose
 * `$ai_parent_id` is the number `12345` belongs under the trace `"12345"`,
 * and a session is one value however an SDK typed it. So a number, a boolean
 * or a bigint is kept as its text, and an object or an array, which names
 * nothing, is dropped, with a warning. A null is left as it is.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 938cae8f0d403267592e654158ea34577669c714:
 * nodejs/src/ingestion/pipelines/ai/process-ai-event.ts
 * (`normalizeTraceProperties`), which every `$ai_*` event passes through.
 * Its logger is the runtime's console.
 */

import type { Properties } from "./cost-utils.ts";

/** The properties a trace's tree and its session are read from. */
export const TRACE_PROPERTIES = [
	"$ai_trace_id",
	"$ai_parent_id",
	"$ai_span_id",
	"$ai_generation_id",
	"$ai_session_id",
] as const;

/** PostHog's `logger.warn`: the runtime's console, where it has one; this package types none. */
function warn(message: string): void {
	(globalThis as { console?: { warn?(message: string): void } }).console?.warn?.(message);
}

/** Each trace property as text, or dropped where it is not a scalar. In place; returns the bag. */
export function normalizeTraceProperties(properties: Properties): Properties {
	for (const key of TRACE_PROPERTIES) {
		const value: unknown = properties[key];
		if (value === null || value === undefined) continue;
		const type = typeof value;
		if (type === "string" || type === "number" || type === "boolean" || type === "bigint") {
			properties[key] = String(value as string | number | boolean | bigint);
		} else {
			properties[key] = undefined;
			warn(`Unexpected type for trace property ${key}: ${type}`);
		}
	}
	return properties;
}
