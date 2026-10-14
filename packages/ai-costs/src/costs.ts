/**
 * What a call cost, put on the event.
 *
 * A costed AI event arrives with a model, a provider and token counts; this
 * turns those into `$ai_input_cost_usd`, `$ai_output_cost_usd`,
 * `$ai_request_cost_usd`, `$ai_web_search_cost_usd` and the total. Without it
 * an LLM dashboard can count calls and tokens but not spend, which is the
 * number anyone asks for first.
 *
 * Three rules carry most of the behaviour, and all three are PostHog's:
 *
 * - **A cost the client worked out is kept.** SDKs and gateways that know the
 *   price send it; recomputing it from a table would overrule the invoice.
 * - **Unknown is not zero.** A rate times no tokens is 0, which reads as "this
 *   call was free" rather than "we never learned what it used" — an aborted
 *   stream is billed for tokens whose count never arrived. Each side is priced
 *   only when that side reported something.
 * - **The arithmetic is exact.** See `decimal.ts`.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/costs/index.ts (`processCost`), without
 * its metrics. Its `extractCoreModelParams`, and the rest of
 * `process-ai-event.ts` — trace properties, error normalization, tool calls —
 * are not ported.
 */

import {
	CostModelSource,
	findCostFromModel,
	getNewModelName,
	requireSpecialCost,
} from "./cost-model-matching.ts";
import { finiteNumberOrUndefined, type Properties } from "./cost-utils.ts";
import { add, toNumber } from "./decimal.ts";
import { calculateInputCost } from "./input-costs.ts";
import { extractModalityTokens } from "./modality-tokens.ts";
import { calculateOutputCost } from "./output-costs.ts";
import type { ResolvedModelCost } from "./providers/types.ts";
import { calculateRequestCost } from "./request-costs.ts";
import { calculateWebSearchCost } from "./web-search-costs.ts";

/**
 * The events a cost is worked out for: PostHog's `COSTED_AI_EVENT_TYPES`
 * (nodejs/src/ingestion/common/ai-event-types.ts). Other `$ai_*` events —
 * spans, traces, feedback — carry no tokens to price.
 */
export const COSTED_AI_EVENTS: ReadonlySet<string> = new Set([
	"$ai_generation",
	"$ai_embedding",
	"$ai_evaluation",
]);

const COST_COMPONENT_PROPERTIES = [
	"$ai_input_cost_usd",
	"$ai_output_cost_usd",
	"$ai_request_cost_usd",
	"$ai_web_search_cost_usd",
] as const;

const PRECALCULATED_COST_PROPERTIES = [...COST_COMPONENT_PROPERTIES, "$ai_total_cost_usd"] as const;

/**
 * Every token count a calculator reads, by the side it prices. Presence is what
 * matters, not value: `0` says the model consumed nothing, while an absent
 * property says the provider never reported usage. The sides are asked
 * separately, because an interrupted stream often reports one of them —
 * Anthropic sends input tokens on `message_start` and the output count in the
 * final delta.
 */
const INPUT_TOKEN_COUNT_PROPERTIES = [
	"$ai_input_tokens",
	"$ai_cache_read_input_tokens",
	"$ai_cache_creation_input_tokens",
	"$ai_cache_creation_5m_input_tokens",
	"$ai_cache_creation_1h_input_tokens",
	"$ai_audio_input_tokens",
	"$ai_image_input_tokens",
	"$ai_cache_read_audio_tokens",
] as const;

const OUTPUT_TOKEN_COUNT_PROPERTIES = [
	"$ai_output_tokens",
	"$ai_text_output_tokens",
	"$ai_reasoning_tokens",
	"$ai_audio_output_tokens",
	"$ai_image_output_tokens",
] as const;

/**
 * Replace each cost the client sent with its parsed number, dropping the ones
 * the arithmetic cannot use so they are worked out instead of trusted.
 */
function parsePrecalculatedCosts(properties: Properties): void {
	for (const key of PRECALCULATED_COST_PROPERTIES) {
		if (properties[key] === undefined) continue;
		const parsed = finiteNumberOrUndefined(properties[key]);
		if (parsed === undefined) delete properties[key];
		else properties[key] = parsed;
	}
}

function setPropertyIfValidOrMissing(properties: Properties, key: string, value: number): void {
	if (typeof properties[key] === "number") return;
	if (!Number.isNaN(value)) properties[key] = value;
}

function hasAnyTokenCount(properties: Properties, keys: readonly string[]): boolean {
	return keys.some((key) => finiteNumberOrUndefined(properties[key]) !== undefined);
}

function setCostsOnEvent(properties: Properties, cost: ResolvedModelCost): void {
	// Neither of these reads a token count. A per-request charge bills for the
	// call itself, and a web search charge bills a count the provider reported,
	// so both stay known when the token counts are not.
	const requestCost = calculateRequestCost(properties, cost);
	const webSearchCost = calculateWebSearchCost(properties, cost);
	const hasNonTokenCost = toNumber(requestCost) > 0 || toNumber(webSearchCost) > 0;

	// A cost the client computed is a cost we know. One-sided costs never reach
	// the passthrough return, which needs both sides, so they are caught here.
	const hasClientCost = PRECALCULATED_COST_PROPERTIES.some(
		(key) => typeof properties[key] === "number",
	);

	const hasInputTokenCount = hasAnyTokenCount(properties, INPUT_TOKEN_COUNT_PROPERTIES);
	const hasOutputTokenCount = hasAnyTokenCount(properties, OUTPUT_TOKEN_COUNT_PROPERTIES);

	// Nothing priced this call: leave every cost unset, so a reader can tell
	// "we do not know" from "it was free".
	if (!hasInputTokenCount && !hasOutputTokenCount && !hasNonTokenCost && !hasClientCost) {
		return;
	}

	if (hasInputTokenCount) {
		const inputCost = calculateInputCost(properties, cost);
		setPropertyIfValidOrMissing(properties, "$ai_input_cost_usd", toNumber(inputCost));
	}
	if (hasOutputTokenCount) {
		const outputCost = calculateOutputCost(properties, cost);
		setPropertyIfValidOrMissing(properties, "$ai_output_cost_usd", toNumber(outputCost));
	}
	setPropertyIfValidOrMissing(properties, "$ai_request_cost_usd", toNumber(requestCost));
	setPropertyIfValidOrMissing(properties, "$ai_web_search_cost_usd", toNumber(webSearchCost));

	if (typeof properties.$ai_total_cost_usd === "number") return;

	// A sum over the components that are known is still a known total; the
	// unset ones stay unset rather than contributing a zero nobody asserted.
	let total = "0";
	for (const key of COST_COMPONENT_PROPERTIES) {
		const value = properties[key];
		if (typeof value === "number") total = add(total, String(value));
	}
	properties.$ai_total_cost_usd = toNumber(total);
}

/** Ingestion can deliver the flag JSON-serialized, so `"true"` counts as set. */
const isCostPassthrough = (value: unknown): boolean => value === true || value === "true";

/**
 * Work out what this call cost and put it on `properties`, in place. Does
 * nothing for an event that is not costed, or that carries nothing to price.
 */
export function processCost(properties: Properties): void {
	extractModalityTokens(properties);
	parsePrecalculatedCosts(properties);

	const inputCost = properties.$ai_input_cost_usd;
	const outputCost = properties.$ai_output_cost_usd;

	// Both sides already priced by the client: total them and keep them.
	if (inputCost && outputCost) {
		if (!properties.$ai_total_cost_usd) {
			let total = add(inputCost as number, outputCost as number);
			const requestCost = properties.$ai_request_cost_usd;
			if (requestCost) total = add(total, requestCost as number);
			const webSearchCost = properties.$ai_web_search_cost_usd;
			if (webSearchCost) total = add(total, webSearchCost as number);
			properties.$ai_total_cost_usd = toNumber(total);
		}
		properties.$ai_cost_model_source = CostModelSource.Passthrough;
		return;
	}

	// `$ai_cost_passthrough` keeps a caller-reported total and skips pricing.
	// Zero is a usable total here — a gateway charging nothing, under BYOK,
	// reports zero — where the branch above reads a zero side as absent.
	if (isCostPassthrough(properties.$ai_cost_passthrough)) {
		if (typeof properties.$ai_total_cost_usd === "number") {
			properties.$ai_cost_model_source = CostModelSource.Passthrough;
			return;
		}
	}

	// Prices the client set for this call, which beat the table.
	const inputTokenPrice = finiteNumberOrUndefined(properties.$ai_input_token_price);
	const outputTokenPrice = finiteNumberOrUndefined(properties.$ai_output_token_price);

	if (inputTokenPrice !== undefined && outputTokenPrice !== undefined) {
		const customCost: ResolvedModelCost = {
			model: "custom",
			provider: "custom",
			cost: {
				prompt_token: inputTokenPrice,
				completion_token: outputTokenPrice,
				cache_read_token: finiteNumberOrUndefined(properties.$ai_cache_read_token_price),
				cache_write_token: finiteNumberOrUndefined(properties.$ai_cache_write_token_price),
				cache_write_1h_token: finiteNumberOrUndefined(properties.$ai_cache_write_1h_token_price),
				request: finiteNumberOrUndefined(properties.$ai_request_price),
				web_search: finiteNumberOrUndefined(properties.$ai_web_search_price),
			},
		};

		setCostsOnEvent(properties, customCost);
		properties.$ai_model_cost_used = "custom";
		properties.$ai_cost_model_source = CostModelSource.Custom;
		properties.$ai_cost_model_provider = "custom";
		return;
	}

	const model = properties.$ai_model;
	if (typeof model !== "string" || model === "") return;

	const parsedModel = requireSpecialCost(model)
		? getNewModelName(model, properties.$ai_input_tokens)
		: model;

	const costResult = findCostFromModel(parsedModel, properties);
	if (!costResult) return;

	const { cost, source } = costResult;
	setCostsOnEvent(properties, cost);
	properties.$ai_model_cost_used = cost.model;
	properties.$ai_cost_model_source = source;
	properties.$ai_cost_model_provider = cost.provider;
}
