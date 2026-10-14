/**
 * What an LLM call cost, worked out at ingest, as PostHog works it out; and
 * the rest of what PostHog does to an AI event before it is stored.
 *
 * `withAiProcessed` is what the pipeline uses: it takes an event as the SDK
 * sent it and gives back a copy whose trace ids are text, and, for a costed
 * event, whose properties carry the costs and the tools it called, leaving
 * anything that is not an AI event alone. `withCosts` is the costs alone, and
 * `applyCosts` the same in place, for a caller that already owns its
 * properties bag.
 */

import type { Properties } from "./cost-utils.ts";
import { COSTED_AI_EVENTS, processCost } from "./costs.ts";
import { processAiToolCallExtraction } from "./tool-calls.ts";
import { normalizeTraceProperties } from "./trace-properties.ts";

export { CostModelSource, findCostFromModel } from "./cost-model-matching.ts";
export type { Properties } from "./cost-utils.ts";
export { finiteNumberOrUndefined, numericProperty, stringProperty } from "./cost-utils.ts";
export { COSTED_AI_EVENTS, processCost } from "./costs.ts";
export { add, multiply, subtract, toNumber } from "./decimal.ts";
export { calculateInputCost, resolveCacheReportingExclusive } from "./input-costs.ts";
export { extractModalityTokens } from "./modality-tokens.ts";
export { calculateOutputCost, mustAddReasoningCost } from "./output-costs.ts";
export {
	normalizeProviderKey,
	PROVIDER_ALIASES,
	resolveModelCostForProvider,
	resolveProviderAliases,
} from "./provider-matching.ts";
export { manualCostsByModel, openRouterCostsByModel } from "./providers/index.ts";
export type { ModelCost, ModelCostRow, ResolvedModelCost } from "./providers/types.ts";
export {
	extractToolCallNames,
	MAX_OUTPUT_CHOICES_LENGTH,
	MAX_TOOL_NAME_LENGTH,
	MAX_TOOLS_PER_EVENT,
	processAiToolCallExtraction,
	sanitizeToolName,
} from "./tool-calls.ts";
export { normalizeTraceProperties, TRACE_PROPERTIES } from "./trace-properties.ts";

/**
 * An AI event, as PostHog's `isAiEventName` tells one: any whose name starts
 * with `$ai_`, a custom one included. The same rule as `isAiEventName` in
 * `@plovent/wire-posthog`; this package depends on nothing, so it is
 * written here too.
 */
const AI_EVENT_PREFIX = "$ai_";

/** Whether this event is one a cost is worked out for. */
export function isCostedAiEvent(event: unknown): event is string {
	return typeof event === "string" && COSTED_AI_EVENTS.has(event);
}

/** Put the costs on a properties bag, in place. Returns whether it did. */
export function applyCosts(event: unknown, properties: Properties): boolean {
	if (!isCostedAiEvent(event)) return false;
	processCost(properties);
	return true;
}

/**
 * The event with its costs on it. A copy: the event a caller handed in is
 * theirs, and replaying the same one twice must give the same answer.
 */
export function withCosts<T extends { event?: unknown; properties?: unknown }>(wire: T): T {
	if (!isCostedAiEvent(wire.event)) return wire;
	const properties: Properties =
		typeof wire.properties === "object" &&
		wire.properties !== null &&
		!Array.isArray(wire.properties)
			? { ...(wire.properties as Properties) }
			: {};
	processCost(properties);
	return { ...wire, properties };
}

/**
 * The event as PostHog's AI processing leaves it, in PostHog's order
 * (`processAiEvent`, nodejs/src/ingestion/pipelines/ai/process-ai-event.ts
 * at 938cae8f0d): every AI event's trace ids made text; then a costed one's
 * costs, and a generation's tools called. A copy, as `withCosts` gives one.
 * PostHog's normalization of error messages and its model parameters are not
 * ported: nothing here reads them.
 */
export function withAiProcessed<T extends { event?: unknown; properties?: unknown }>(wire: T): T {
	if (typeof wire.event !== "string" || !wire.event.startsWith(AI_EVENT_PREFIX)) return wire;
	const properties: Properties =
		typeof wire.properties === "object" &&
		wire.properties !== null &&
		!Array.isArray(wire.properties)
			? { ...(wire.properties as Properties) }
			: {};
	normalizeTraceProperties(properties);
	if (isCostedAiEvent(wire.event)) {
		processCost(properties);
		processAiToolCallExtraction({ event: wire.event, properties });
	}
	return { ...wire, properties };
}
