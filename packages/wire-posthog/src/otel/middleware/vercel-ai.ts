/**
 * The Vercel AI SDK, and Eve on top of it.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/otel/middleware/vercel-ai.ts, with the three
 * helpers it takes from PostHog's cost code: `COSTED_AI_EVENT_TYPES`
 * (nodejs/src/ingestion/common/ai-event-types.ts), `finiteNumberOrUndefined`
 * (pipelines/ai/costs/cost-utils.ts) and `mustAddReasoningCost`
 * (pipelines/ai/costs/output-costs.ts).
 */

import type { OtelEvent } from "../convert.ts";
import { promotePosthogCustomMetadata } from "./custom-metadata.ts";
import { usableStopReason } from "./stop-reason.ts";
import type { OtelLibraryMiddleware } from "./types.ts";

// Provider-specific and standard attributes to strip after processing.
const STRIP_KEYS = [
	// Vercel AI SDK and Eve-specific
	"ai.operationId",
	"ai.telemetry.functionId",
	"ai.model.id",
	"ai.model.provider",
	"ai.settings.maxRetries",
	"ai.settings.maxOutputTokens",
	"ai.settings.output",
	"ai.usage.promptTokens",
	"ai.usage.completionTokens",
	"ai.usage.tokens",
	"ai.usage.inputTokenDetails.noCacheTokens",
	"ai.usage.outputTokenDetails.textTokens",
	"ai.usage.outputTokenDetails.reasoningTokens",
	"ai.response.id",
	"ai.response.model",
	"ai.response.timestamp",
	"ai.response.providerMetadata",
	"ai.response.avgCompletionTokensPerSecond",
	"ai.response.msToFirstChunk",
	"ai.response.msToFinish",
	"ai.response.reasoning",
	"ai.response.object",
	"ai.response.toolCalls",
	"ai.prompt",
	"ai.prompt.tools",
	"ai.prompt.toolChoice",
	"ai.value",
	"ai.embedding",
	"ai.values",
	"ai.embeddings",
	"ai.schema",
	"ai.schema.name",
	"ai.schema.description",
	"operation.name",
	"resource.name",
	"eve.session.id",
	// Standard GenAI semantic convention attributes not mapped to $ai_* properties
	"gen_ai.request.max_tokens",
	"gen_ai.response.id",
];

const STRING_AI_CONTEXT_KEYS = ["$ai_session_id", "$ai_prompt_name"];
const AI_PROMPT_VERSION_KEY = "$ai_prompt_version";
const AI_TELEMETRY_METADATA_PREFIX = "ai.telemetry.metadata.";
const AI_RUNTIME_CONTEXT_PREFIX = "ai.settings.context.";
const AI_CONTEXT_PREFIXES = [AI_TELEMETRY_METADATA_PREFIX, AI_RUNTIME_CONTEXT_PREFIX];
const EVE_MARKER_KEYS = ["eve.version", "eve.session.id"];
const EVE_TURN_SPAN_NAME = "ai.eve.turn";

/** The AI events that carry a cost; anything writing one must gate on this. */
const COSTED_AI_EVENT_TYPES = new Set(["$ai_generation", "$ai_embedding", "$ai_evaluation"]);

// Deliberately narrower than `Number()`, which reads `'0x10'` as 16 and `''` as 0.
const DECIMAL_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

function finiteNumberOrUndefined(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value === "string" && DECIMAL_NUMBER.test(value.trim())) {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

const REASONING_COST_MODELS = [/^gemini-2\.5-/, /^gemini-3(\.\d+)?-/];

/** Models whose reasoning tokens are billed on top of their text output tokens. */
function mustAddReasoningCost(model: string): boolean {
	const lowerCaseModel = model.toLowerCase();
	// Strip a provider or path prefix (`models/`, `google/`) before matching.
	const bareModel = lowerCaseModel.includes("/")
		? (lowerCaseModel.split("/").pop() ?? lowerCaseModel)
		: lowerCaseModel;
	return REASONING_COST_MODELS.some((candidate) => candidate.test(bareModel));
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isPromptVersion(value: unknown): value is string | number {
	return (
		isNonEmptyString(value) || (typeof value === "number" && Number.isInteger(value) && value > 0)
	);
}

function getAiContextValue(props: Record<string, unknown>, key: string): unknown {
	for (const prefix of AI_CONTEXT_PREFIXES) {
		const value = props[`${prefix}${key}`];
		if (value !== undefined) return value;
	}
	return undefined;
}

function normalizeEveRuntimeContext(props: Record<string, unknown>): void {
	const eveRuntimeContextPrefix = `${AI_RUNTIME_CONTEXT_PREFIX}eve.`;
	for (const key of Object.keys(props)) {
		if (!key.startsWith(eveRuntimeContextPrefix)) continue;
		const eveKey = key.slice(AI_RUNTIME_CONTEXT_PREFIX.length);
		props[eveKey] ??= props[key];
		delete props[key];
	}
}

function promotePosthogContext(props: Record<string, unknown>): void {
	for (const prefix of AI_CONTEXT_PREFIXES) promotePosthogCustomMetadata(props, prefix);
}

function stripProcessedContext(props: Record<string, unknown>): void {
	for (const key of Object.keys(props)) {
		if (
			key.startsWith(AI_TELEMETRY_METADATA_PREFIX) ||
			key.startsWith(AI_RUNTIME_CONTEXT_PREFIX) ||
			key.startsWith("ai.request.headers.")
		) {
			delete props[key];
		}
	}
}

function isEveSpan(props: Record<string, unknown>): boolean {
	return EVE_MARKER_KEYS.some((key) => props[key] !== undefined);
}

function isEveTurnSpan(props: Record<string, unknown>): boolean {
	return (
		isEveSpan(props) &&
		(props.$otel_span_name === EVE_TURN_SPAN_NAME || props.$ai_span_name === EVE_TURN_SPAN_NAME)
	);
}

// Top-level spans (ai.generateText/ai.streamText/ai.*Object) record ai.prompt as
// a { system?, prompt?, messages? } object, not a bare messages array. Flatten it
// into a messages array so it maps to $ai_input. Older SDK versions (and
// provider-level spans) sent a bare array or raw string, which are still accepted.
function promptToMessages(prompt: unknown): unknown[] | null {
	if (Array.isArray(prompt)) return prompt;
	if (typeof prompt === "string") return [{ role: "user", content: prompt }];
	if (prompt !== null && typeof prompt === "object") {
		const { system, prompt: rawPrompt, messages } = prompt as Record<string, unknown>;
		const result: unknown[] = [];
		if (isNonEmptyString(system)) result.push({ role: "system", content: system });
		if (Array.isArray(messages)) {
			result.push(...messages);
		} else if (isNonEmptyString(rawPrompt)) {
			result.push({ role: "user", content: rawPrompt });
		}
		return result.length > 0 ? result : null;
	}
	return null;
}

// Vercel AI Gateway reports the real charged cost at providerMetadata.gateway.cost.
// The OTel attribute arrives as a JSON string, but a parsed object is accepted too.
function extractGatewayCost(providerMetadata: unknown): number | undefined {
	let parsed = providerMetadata;
	if (typeof parsed === "string") {
		try {
			parsed = JSON.parse(parsed);
		} catch {
			return undefined;
		}
	}
	if (parsed === null || typeof parsed !== "object") return undefined;
	const gateway = (parsed as Record<string, unknown>).gateway;
	if (gateway === null || typeof gateway !== "object") return undefined;
	return finiteNumberOrUndefined((gateway as Record<string, unknown>).cost);
}

function numericValue(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function parsedOr(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

function process(event: OtelEvent, next: () => void): void {
	if (!event.properties) {
		next();
		return;
	}
	const props = event.properties;
	normalizeEveRuntimeContext(props);
	const eveSpan = isEveSpan(props);

	// Eve's Workflow parent is filtered before ingestion, so the turn must become the logical trace root.
	if (isEveTurnSpan(props)) delete props.$ai_parent_id;

	// Captured before next(), since STRIP_KEYS deletes it afterward.
	const opId = props["ai.operationId"];
	const hasAiSdkV7CacheUsage =
		props["gen_ai.usage.cache_read.input_tokens"] !== undefined ||
		props["gen_ai.usage.cache_creation.input_tokens"] !== undefined ||
		props["ai.usage.inputTokenDetails.noCacheTokens"] !== undefined;
	const aiSdkV7TextOutputTokens = props["ai.usage.outputTokenDetails.textTokens"];
	const aiSdkV7ReasoningTokens = props["ai.usage.outputTokenDetails.reasoningTokens"];
	const hasAiSdkV7ReasoningDetails = aiSdkV7ReasoningTokens !== undefined;

	if (props.$ai_cache_reporting_exclusive === undefined && hasAiSdkV7CacheUsage) {
		props.$ai_cache_reporting_exclusive = false;
	}

	// ai.prompt.messages → gen_ai.input.messages before the standard mapping runs,
	// so it becomes $ai_input. Provider-level spans (doGenerate/doStream) carry
	// ai.prompt.messages; top-level wrapper spans carry ai.prompt.
	if (props["ai.prompt.messages"] !== undefined && props["gen_ai.input.messages"] === undefined) {
		props["gen_ai.input.messages"] = props["ai.prompt.messages"];
	} else if (props["ai.prompt"] !== undefined && props["gen_ai.input.messages"] === undefined) {
		const messages = promptToMessages(parsedOr(props["ai.prompt"]));
		if (messages) props["gen_ai.input.messages"] = messages;
	}
	delete props["ai.prompt.messages"];

	// gen_ai.output.messages from ai.response.text, so it becomes $ai_output_choices.
	if (props["ai.response.text"] !== undefined && props["gen_ai.output.messages"] === undefined) {
		props["gen_ai.output.messages"] = [{ role: "assistant", content: props["ai.response.text"] }];
	}
	delete props["ai.response.text"];

	// Legacy AI SDK telemetry sends the tool catalog as ai.prompt.tools, an array
	// of individually stringified tool definitions.
	if (props["ai.prompt.tools"] !== undefined && props["gen_ai.tool.definitions"] === undefined) {
		const tools = props["ai.prompt.tools"];
		if (Array.isArray(tools)) props["gen_ai.tool.definitions"] = tools.map(parsedOr);
	}

	// Promote groups before the generic mapper runs so it can parse the JSON value.
	const groupsMetadata = getAiContextValue(props, "$groups");
	if (props.$groups === undefined && isNonEmptyString(groupsMetadata))
		props.$groups = groupsMetadata;

	next();

	// For trace-level spans (top-level generateText/streamText), set input/output
	// state. A positive allowlist, so new operations default to non-top-level.
	const TOP_LEVEL_OPS = [
		"ai.generateText",
		"ai.streamText",
		"ai.generateObject",
		"ai.streamObject",
	];
	const isTopLevel =
		event.event === "$ai_trace" || (typeof opId === "string" && TOP_LEVEL_OPS.includes(opId));
	if (isTopLevel && event.event !== "$ai_generation") {
		if (props.$ai_input !== undefined && props.$ai_input_state === undefined) {
			const input = props.$ai_input;
			if (Array.isArray(input)) {
				// The most recent user turn, so multi-turn traces show the current message.
				const userMsg = input.findLast(
					(m: unknown) =>
						typeof m === "object" && m !== null && (m as Record<string, unknown>).role === "user",
				);
				if (userMsg) props.$ai_input_state = userMsg;
			}
		}
		if (props.$ai_output_choices !== undefined && props.$ai_output_state === undefined) {
			const output = props.$ai_output_choices;
			if (Array.isArray(output) && output.length > 0)
				props.$ai_output_state = output[output.length - 1];
		}
	}

	if (opId === "ai.toolCall") {
		if (props["ai.toolCall.name"] !== undefined) props.$ai_span_name = props["ai.toolCall.name"];
		if (props["ai.toolCall.args"] !== undefined)
			props.$ai_input_state = parsedOr(props["ai.toolCall.args"]);
		if (props["ai.toolCall.result"] !== undefined) {
			props.$ai_output_state = parsedOr(props["ai.toolCall.result"]);
		}
		delete props["ai.toolCall.name"];
		delete props["ai.toolCall.id"];
		delete props["ai.toolCall.args"];
		delete props["ai.toolCall.result"];
	}

	const functionId = props["ai.telemetry.functionId"];
	if (props.functionId === undefined && typeof functionId === "string" && functionId) {
		props.functionId = functionId;
	}

	// The functionId names the whole trace's purpose, so only the top-level event takes it.
	if (isTopLevel && typeof functionId === "string" && functionId) props.$ai_span_name = functionId;

	const posthogDistinctId = getAiContextValue(props, "posthog_distinct_id");
	if (typeof posthogDistinctId === "string" && posthogDistinctId) {
		if (props.posthog_distinct_id === undefined) props.posthog_distinct_id = posthogDistinctId;
		event.distinct_id = posthogDistinctId;
	}

	for (const aiKey of STRING_AI_CONTEXT_KEYS) {
		const value = getAiContextValue(props, aiKey);
		if (props[aiKey] === undefined && isNonEmptyString(value)) props[aiKey] = value;
	}

	const promptVersion = getAiContextValue(props, AI_PROMPT_VERSION_KEY);
	if (props[AI_PROMPT_VERSION_KEY] === undefined && isPromptVersion(promptVersion)) {
		props[AI_PROMPT_VERSION_KEY] = promptVersion;
	}

	// Vercel repeats context across provider spans, so only rename the top-level event.
	const spanNameOverride = getAiContextValue(props, "$ai_span_name");
	if (isTopLevel && isNonEmptyString(spanNameOverride)) props.$ai_span_name = spanNameOverride;

	promotePosthogContext(props);

	stripProcessedContext(props);

	// An unusable finish reason falls through to the next source instead of winning by position.
	if (props.$ai_stop_reason === undefined) {
		const vercelReason = usableStopReason(props["ai.response.finishReason"]);
		const genAiReasons = props["gen_ai.response.finish_reasons"];
		// One reason per choice. The first choice is the one the trace view renders first.
		const firstGenAiReason = Array.isArray(genAiReasons)
			? usableStopReason(genAiReasons[0])
			: undefined;
		if (vercelReason !== undefined) {
			props.$ai_stop_reason = vercelReason;
		} else if (firstGenAiReason !== undefined) {
			props.$ai_stop_reason = firstGenAiReason;
		}
	}
	delete props["ai.response.finishReason"];
	delete props["gen_ai.response.finish_reasons"];

	// The gateway reports only a total, with no input/output split, so passthrough
	// is flagged. The parent ai.generateText span carries the same metadata but is
	// not a costed event, so the gate keeps the cost on the generation.
	if (COSTED_AI_EVENT_TYPES.has(event.event) && props.$ai_total_cost_usd === undefined) {
		const gatewayCost = extractGatewayCost(props["ai.response.providerMetadata"]);
		if (gatewayCost !== undefined) {
			props.$ai_total_cost_usd = gatewayCost;
			props.$ai_cost_passthrough = true;
		}
	}

	if (eveSpan) {
		const eveSessionId = props["eve.session.id"];
		if (props.$ai_session_id === undefined && isNonEmptyString(eveSessionId)) {
			props.$ai_session_id = eveSessionId;
		}
	}

	props.$ai_lib = "opentelemetry/vercel-ai";
	props.$ai_framework ??= eveSpan ? "eve" : "vercel";

	if (props.$ai_reasoning_tokens === undefined && aiSdkV7ReasoningTokens !== undefined) {
		props.$ai_reasoning_tokens = aiSdkV7ReasoningTokens;
	}

	const shouldSplitReasoningTokens =
		typeof props.$ai_model === "string" && mustAddReasoningCost(props.$ai_model);
	if (props.$ai_text_output_tokens === undefined && shouldSplitReasoningTokens) {
		const textOutputTokens = numericValue(aiSdkV7TextOutputTokens);
		if (textOutputTokens !== null) {
			props.$ai_text_output_tokens = textOutputTokens;
		} else if (hasAiSdkV7ReasoningDetails) {
			const outputTokens = numericValue(props.$ai_output_tokens);
			const reasoningTokens = numericValue(props.$ai_reasoning_tokens);
			if (outputTokens !== null && reasoningTokens !== null) {
				props.$ai_text_output_tokens = Math.max(0, outputTokens - reasoningTokens);
			}
		}
	}

	for (const key of STRIP_KEYS) delete props[key];
}

// Any Vercel AI SDK or Eve span, by attribute namespace: AI SDK 7's gen_ai-native
// integration drops ai.operationId but still emits ai.* supplemental attributes.
// The other middlewares run first and own their own namespaces.
const MARKER_PREFIXES = ["ai.", "eve."];

export const vercelAi: OtelLibraryMiddleware = {
	name: "vercel-ai",
	matches: (event) =>
		event.properties !== undefined &&
		Object.keys(event.properties).some((key) =>
			MARKER_PREFIXES.some((prefix) => key.startsWith(prefix)),
		),
	process,
};
