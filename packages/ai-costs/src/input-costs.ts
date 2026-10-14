/**
 * What the input side of a call costs: cached reads, cache writes (Anthropic's
 * two durations among them), audio and image tokens at their own rates, and
 * the text that is left over at the prompt rate.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/costs/input-costs.ts. Its warnings about a
 * missing modality rate and its metrics are left out — a Worker has nowhere to
 * put one per event — and the fallbacks they announced are kept exactly.
 */

import { numericProperty, type Properties, stringProperty } from "./cost-utils.ts";
import { add, multiply, subtract } from "./decimal.ts";
import type { ResolvedModelCost } from "./providers/types.ts";

const matchProvider = (properties: Properties, provider: string): boolean => {
	const normalizedProvider = provider.toLowerCase();
	const normalizedModel = stringProperty(properties, "$ai_model")?.toLowerCase();
	const eventProvider = stringProperty(properties, "$ai_provider")?.toLowerCase();

	if (eventProvider === normalizedProvider || normalizedModel?.includes(normalizedProvider)) {
		return true;
	}

	// Claude models use Anthropic-style token counting regardless of provider (e.g., via Vertex)
	if (normalizedProvider === "anthropic" && normalizedModel?.startsWith("claude")) {
		return true;
	}

	return false;
};

const usesInclusiveAnthropicInputTokens = (properties: Properties): boolean => {
	const provider = stringProperty(properties, "$ai_provider")?.toLowerCase();
	const framework = stringProperty(properties, "$ai_framework")?.toLowerCase();

	// Vercel AI Gateway reports input tokens inclusive of cache read/write tokens.
	return provider === "gateway" && framework === "vercel";
};

const hasNumericProperty = (properties: Properties, key: string): boolean => {
	const value = properties[key];
	return (
		(typeof value === "number" && Number.isFinite(value)) ||
		(typeof value === "string" && value.length > 0 && Number.isFinite(Number(value)))
	);
};

export const resolveCacheReportingExclusive = (properties: Properties): boolean => {
	const explicit = properties.$ai_cache_reporting_exclusive;
	if (typeof explicit === "boolean") {
		return explicit;
	}

	const anthropicStyle = matchProvider(properties, "anthropic");
	if (anthropicStyle && !usesInclusiveAnthropicInputTokens(properties)) {
		return true;
	}

	const inputTokens = numericProperty(properties, "$ai_input_tokens");
	const cacheReadTokens = numericProperty(properties, "$ai_cache_read_input_tokens");
	const cacheWriteTokens = numericProperty(properties, "$ai_cache_creation_input_tokens");
	const provablyExclusive = inputTokens < cacheReadTokens + cacheWriteTokens;

	return provablyExclusive;
};

/**
 * Clamp the residual text-token pool to zero when modality tokens are present
 * and the subtraction would push it negative. This guards against modality
 * counts that overlap with cache tokens or exceed the reported input total —
 * either case would otherwise produce a negative text contribution that
 * silently offsets the modality bill.
 */
const clampTextTokens = (value: string | number, hasModalityTokens: boolean): string | number => {
	if (!hasModalityTokens) {
		return value;
	}
	const num = Number(value);
	return Number.isFinite(num) && num < 0 ? "0" : value;
};

const computeAudioInputCost = (cost: ResolvedModelCost, audioInputTokens: number): string => {
	if (audioInputTokens <= 0) {
		return "0";
	}
	if (cost.cost.audio === undefined) {
		return multiply(cost.cost.prompt_token, audioInputTokens);
	}
	return multiply(cost.cost.audio, audioInputTokens);
};

const computeImageInputCost = (cost: ResolvedModelCost, imageInputTokens: number): string => {
	if (imageInputTokens <= 0) {
		return "0";
	}
	if (cost.cost.image === undefined) {
		return multiply(cost.cost.prompt_token, imageInputTokens);
	}
	return multiply(cost.cost.image, imageInputTokens);
};

/**
 * Bill cached audio input tokens at the model's audio-cache rate. Falls back
 * to the text cache rate, then to `prompt_token × 0.5`, the same default
 * multiplier the standard cache-read fallback uses.
 */
const computeCachedAudioInputCost = (
	cost: ResolvedModelCost,
	cachedAudioTokens: number,
): string => {
	if (cachedAudioTokens <= 0) {
		return "0";
	}
	if (cost.cost.input_audio_cache !== undefined) {
		return multiply(cost.cost.input_audio_cache, cachedAudioTokens);
	}
	if (cost.cost.cache_read_token !== undefined) {
		return multiply(cost.cost.cache_read_token, cachedAudioTokens);
	}
	return multiply(multiply(cost.cost.prompt_token, 0.5), cachedAudioTokens);
};

export const calculateInputCost = (properties: Properties, cost: ResolvedModelCost): string => {
	const exclusive = resolveCacheReportingExclusive(properties);
	properties.$ai_cache_reporting_exclusive = exclusive;

	const inputTokens = numericProperty(properties, "$ai_input_tokens");
	const cacheReadTokens = numericProperty(properties, "$ai_cache_read_input_tokens");
	const audioInputTokens = numericProperty(properties, "$ai_audio_input_tokens");
	const imageInputTokens = numericProperty(properties, "$ai_image_input_tokens");

	// Cached audio is a subset of both audio_input and cache_read_input.
	// Clamp defensively so a malformed event can't produce a deduction that
	// exceeds either parent pool. The clamp is load-bearing — `cachedTextTokens`
	// below relies on `cachedAudioInputTokens <= cacheReadTokens` to stay
	// non-negative. This assumes audio_input is reported as the *total* audio
	// (cached + uncached), matching the OpenAI/Gemini convention; providers
	// that report audio_input as uncached-only with a disjoint cached pool
	// would under-bill here.
	const rawCachedAudioTokens = numericProperty(properties, "$ai_cache_read_audio_tokens");
	const cachedAudioInputTokens = Math.max(
		0,
		Math.min(rawCachedAudioTokens, audioInputTokens, cacheReadTokens),
	);

	// Audio/image input tokens are reported by providers (OpenAI, Gemini) as a subset
	// of the total input token count. We bill them separately at modality rates and
	// subtract them from the text pool to avoid double-counting at the prompt rate.
	// For audio, split further into cached / uncached so cached audio bills at the
	// (typically much cheaper) audio-cache rate.
	const uncachedAudioInputTokens = audioInputTokens - cachedAudioInputTokens;
	const audioInputCost = computeAudioInputCost(cost, uncachedAudioInputTokens);
	const cachedAudioInputCost = computeCachedAudioInputCost(cost, cachedAudioInputTokens);
	const imageInputCost = computeImageInputCost(cost, imageInputTokens);
	const modalityInputCost = add(add(audioInputCost, cachedAudioInputCost), imageInputCost);
	const hasModalityTokens = audioInputTokens > 0 || imageInputTokens > 0;

	// Text-only portion of the cache pool. Subtracting cached_audio gives us
	// the cached-text count, which we bill at the standard cache_read rate.
	const cachedTextTokens = cacheReadTokens - cachedAudioInputTokens;

	if (matchProvider(properties, "anthropic")) {
		const aggregateCacheWriteTokens = numericProperty(
			properties,
			"$ai_cache_creation_input_tokens",
		);
		const cacheWrite5mTokens = numericProperty(properties, "$ai_cache_creation_5m_input_tokens");
		const cacheWrite1hTokens = numericProperty(properties, "$ai_cache_creation_1h_input_tokens");
		const hasCacheWriteBreakdown =
			hasNumericProperty(properties, "$ai_cache_creation_5m_input_tokens") &&
			hasNumericProperty(properties, "$ai_cache_creation_1h_input_tokens");
		const cacheWriteTokens = hasCacheWriteBreakdown
			? cacheWrite5mTokens + cacheWrite1hTokens
			: aggregateCacheWriteTokens;

		const cacheWrite5mRate = cost.cost.cache_write_token ?? multiply(cost.cost.prompt_token, 1.25);
		const cacheWrite1hRate =
			cost.cost.cache_write_1h_token ??
			(cost.provider === "custom" && cost.cost.cache_write_token !== undefined
				? cost.cost.cache_write_token
				: multiply(cost.cost.prompt_token, 2));
		const writeCost = hasCacheWriteBreakdown
			? add(
					multiply(cacheWrite5mRate, cacheWrite5mTokens),
					multiply(cacheWrite1hRate, cacheWrite1hTokens),
				)
			: multiply(cacheWrite5mRate, cacheWriteTokens);

		const cacheReadCost =
			cost.cost.cache_read_token !== undefined
				? multiply(cost.cost.cache_read_token, cachedTextTokens)
				: multiply(multiply(cost.cost.prompt_token, 0.1), cachedTextTokens);

		const totalCacheCost = add(writeCost, cacheReadCost);
		const baseUncachedTokens = exclusive
			? inputTokens
			: subtract(subtract(inputTokens, cachedTextTokens), cacheWriteTokens);
		const uncachedTextTokens = clampTextTokens(
			subtract(subtract(baseUncachedTokens, audioInputTokens), imageInputTokens),
			hasModalityTokens,
		);
		const uncachedCost = multiply(cost.cost.prompt_token, uncachedTextTokens);

		return add(add(totalCacheCost, uncachedCost), modalityInputCost);
	}

	const cacheWriteTokens = numericProperty(properties, "$ai_cache_creation_input_tokens");
	// Gemini's catalog write rate covers storage, not the input charge. Keep writes
	// in normal input pricing (including audio/image rates); storage needs a known duration.
	// https://cloud.google.com/vertex-ai/generative-ai/docs/context-cache/context-cache-overview#caching_storage_costs
	const isGeminiCatalogCost =
		cost.provider !== "custom" && /(^|\/)gemini-/.test(cost.model.toLowerCase());
	const separateCacheWriteTokens = isGeminiCatalogCost ? 0 : cacheWriteTokens;
	const baseRegularTokens = exclusive
		? add(inputTokens, isGeminiCatalogCost ? cacheWriteTokens : 0)
		: subtract(subtract(inputTokens, cachedTextTokens), separateCacheWriteTokens);
	const regularTextTokens = clampTextTokens(
		subtract(subtract(baseRegularTokens, audioInputTokens), imageInputTokens),
		hasModalityTokens,
	);

	let cacheReadCost: string;

	if (cost.cost.cache_read_token !== undefined) {
		// Use explicit cache read cost if available
		cacheReadCost = multiply(cost.cost.cache_read_token, cachedTextTokens);
	} else {
		// Use default multiplier of 0.5 for all providers when cache_read_token is not defined
		const multiplier = 0.5;

		cacheReadCost = multiply(multiply(cost.cost.prompt_token, multiplier), cachedTextTokens);
	}

	const cacheWriteRate = cost.cost.cache_write_token ?? cost.cost.prompt_token;
	const cacheWriteCost = multiply(cacheWriteRate, separateCacheWriteTokens);
	const regularCost = multiply(cost.cost.prompt_token, regularTextTokens);

	return add(add(add(cacheReadCost, cacheWriteCost), regularCost), modalityInputCost);
};
