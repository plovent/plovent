/**
 * What the output side of a call costs: audio and image tokens at their own
 * rates, the text that is left at the completion rate, and — for the Gemini
 * models that bill it that way — reasoning tokens with the text.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/costs/output-costs.ts, with its warnings
 * left out as in input-costs.ts.
 */

import { numericProperty, type Properties, stringProperty } from "./cost-utils.ts";
import { add, multiply } from "./decimal.ts";
import type { ResolvedModelCost } from "./providers/types.ts";

const REASONING_COST_MODELS = [/^gemini-2\.5-/, /^gemini-3(\.\d+)?-/];

export const mustAddReasoningCost = (model: string): boolean => {
	const lowerCaseModel = model.toLowerCase();
	// Strip any provider/path prefix (e.g. the Gemini API's `models/` resource
	// prefix, or a `google/` provider prefix) before matching. The patterns are
	// start-anchored, so `models/gemini-3-flash-preview` would otherwise never
	// match and its (billed) reasoning tokens would be priced at zero. This
	// mirrors how findCostFromModel resolves the price for the same string.
	const bareModel = lowerCaseModel.includes("/")
		? (lowerCaseModel.split("/").pop() ?? lowerCaseModel)
		: lowerCaseModel;
	return REASONING_COST_MODELS.some((candidate) => candidate.test(bareModel));
};

const computeAudioOutputCost = (cost: ResolvedModelCost, audioOutputTokens: number): string => {
	if (audioOutputTokens <= 0) {
		return "0";
	}
	if (cost.cost.audio_output === undefined) {
		return multiply(cost.cost.completion_token, audioOutputTokens);
	}
	return multiply(cost.cost.audio_output, audioOutputTokens);
};

const computeImageOutputCost = (cost: ResolvedModelCost, imageOutputTokens: number): string => {
	if (imageOutputTokens <= 0) {
		return "0";
	}
	if (cost.cost.image_output === undefined) {
		return multiply(cost.cost.completion_token, imageOutputTokens);
	}
	return multiply(cost.cost.image_output, imageOutputTokens);
};

/**
 * Calculate output cost. Audio and image output tokens are billed at their
 * dedicated rates when the model exposes them, falling back to the standard
 * completion rate otherwise. Modality tokens are subtracted from the text pool
 * to avoid double-counting.
 *
 * Reasoning tokens are added to the text pool for Gemini 2.5/3 — those models
 * report reasoning separately but still bill it at the completion rate.
 */
export const calculateOutputCost = (properties: Properties, cost: ResolvedModelCost): string => {
	const audioOutputTokens = numericProperty(properties, "$ai_audio_output_tokens");
	const imageOutputTokens = numericProperty(properties, "$ai_image_output_tokens");

	const audioOutputCost = computeAudioOutputCost(cost, audioOutputTokens);
	const imageOutputCost = computeImageOutputCost(cost, imageOutputTokens);
	const modalityOutputCost = add(audioOutputCost, imageOutputCost);

	const rawTextOutputTokens = properties.$ai_text_output_tokens;
	const hasExplicitText = rawTextOutputTokens !== undefined && rawTextOutputTokens !== null;

	let textOutputTokens: number | string;
	if (hasExplicitText) {
		// Route through numericProperty so numeric strings ("100") still parse
		// but garbage ("abc") yields 0 instead of poisoning the arithmetic with NaN.
		textOutputTokens = numericProperty(properties, "$ai_text_output_tokens");
	} else {
		const totalOutputTokens = numericProperty(properties, "$ai_output_tokens");
		const derived = totalOutputTokens - audioOutputTokens - imageOutputTokens;
		// Clamp to zero when modality tokens exceed the total output count.
		// Without modality tokens, negatives flow through so callers can spot
		// data-integrity issues via negative totals (some test fixtures rely on
		// this to assert behaviour against synthetic negative inputs).
		textOutputTokens =
			audioOutputTokens > 0 || imageOutputTokens > 0 ? Math.max(0, derived) : derived;
	}

	const reasoningTokens = numericProperty(properties, "$ai_reasoning_tokens");
	const model = stringProperty(properties, "$ai_model");
	if (reasoningTokens && model && mustAddReasoningCost(model)) {
		textOutputTokens = add(textOutputTokens, reasoningTokens);
	}

	const textCost = multiply(cost.cost.completion_token, textOutputTokens);

	return add(textCost, modalityOutputCost);
};
