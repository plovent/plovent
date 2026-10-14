/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/costs/input-costs.test.ts. Each `it` names
 * the test it ports; a representative case of each branch is here rather than
 * all of PostHog's hundred, and the cases about its metrics counters are left
 * out with the counters. Where PostHog asserted its `js-big-decimal` string,
 * this asserts the number that string becomes, which is what is stored.
 */

import { describe, expect, it } from "vitest";
import type { Properties } from "./cost-utils.ts";
import { toNumber } from "./decimal.ts";
import { calculateInputCost, resolveCacheReportingExclusive } from "./input-costs.ts";
import type { ResolvedModelCost } from "./providers/types.ts";

function createTestModel(overrides: Partial<ResolvedModelCost> = {}): ResolvedModelCost {
	return {
		model: "test-model",
		provider: "test",
		cost: { prompt_token: 0.000001, completion_token: 0.000002 },
		...overrides,
	};
}

const anthropicEvent = (
	inputTokens: number,
	cacheReadTokens?: number,
	cacheWriteTokens?: number,
	extra: Properties = {},
): Properties => ({
	$ai_provider: "anthropic",
	$ai_model: "claude-3-5-sonnet",
	$ai_input_tokens: inputTokens,
	...(cacheReadTokens !== undefined && { $ai_cache_read_input_tokens: cacheReadTokens }),
	...(cacheWriteTokens !== undefined && { $ai_cache_creation_input_tokens: cacheWriteTokens }),
	...extra,
});

const openAiEvent = (
	inputTokens: number,
	cacheReadTokens?: number,
	extra: Properties = {},
): Properties => ({
	$ai_provider: "openai",
	$ai_model: "gpt-4o",
	$ai_input_tokens: inputTokens,
	...(cacheReadTokens !== undefined && { $ai_cache_read_input_tokens: cacheReadTokens }),
	...extra,
});

const geminiEvent = (
	inputTokens: number,
	cacheReadTokens?: number,
	extra: Properties = {},
): Properties => ({
	$ai_provider: "google",
	$ai_model: "gemini-2.5-pro",
	$ai_input_tokens: inputTokens,
	...(cacheReadTokens !== undefined && { $ai_cache_read_input_tokens: cacheReadTokens }),
	...extra,
});

const costIsCloseTo = (actual: string, expected: number, precision = 6) =>
	expect(toNumber(actual)).toBeCloseTo(expected, precision);

const ANTHROPIC_MODEL: ResolvedModelCost = {
	model: "claude-3-5-sonnet",
	provider: "anthropic",
	cost: {
		prompt_token: 0.000003,
		completion_token: 0.000015,
		cache_read_token: 3e-7,
		cache_write_token: 0.00000375,
	},
};

const OPENAI_MODEL: ResolvedModelCost = {
	model: "gpt-4o",
	provider: "openai",
	cost: { prompt_token: 0.0000025, completion_token: 0.00001, cache_read_token: 0.00000125 },
};

const GEMINI_MODEL: ResolvedModelCost = {
	model: "gemini-2.5-pro",
	provider: "google",
	cost: { prompt_token: 0.00000125, completion_token: 0.00001, cache_read_token: 3.1e-7 },
};

describe("resolveCacheReportingExclusive()", () => {
	it.each<{ name: string; properties: Properties; expected: boolean }>([
		{
			name: "explicit true overrides auto-detect on OpenAI event",
			properties: { $ai_provider: "openai", $ai_cache_reporting_exclusive: true },
			expected: true,
		},
		{
			name: "explicit false overrides auto-detect on Anthropic event",
			properties: {
				$ai_provider: "anthropic",
				$ai_model: "claude-3-5-sonnet",
				$ai_cache_reporting_exclusive: false,
			},
			expected: false,
		},
		{
			name: "auto-detects exclusive for Anthropic provider",
			properties: { $ai_provider: "anthropic" },
			expected: true,
		},
		{
			name: "auto-detects exclusive for Claude model via Vertex",
			properties: { $ai_provider: "vertex", $ai_model: "claude-haiku-4-5" },
			expected: true,
		},
		{
			name: "auto-detects inclusive for Vercel gateway with valid token counts",
			properties: {
				$ai_provider: "gateway",
				$ai_framework: "vercel",
				$ai_model: "anthropic/claude-sonnet-4.5",
				$ai_input_tokens: 14013,
				$ai_cache_read_input_tokens: 13306,
				$ai_cache_creation_input_tokens: 701,
			},
			expected: false,
		},
		{
			name: "falls back to exclusive when Vercel gateway tokens are provably not inclusive",
			properties: {
				$ai_provider: "gateway",
				$ai_framework: "vercel",
				$ai_model: "anthropic/claude-opus-4.6",
				$ai_input_tokens: 247,
				$ai_cache_read_input_tokens: 6287,
			},
			expected: true,
		},
		{
			name: "auto-detects inclusive for OpenAI provider",
			properties: { $ai_provider: "openai" },
			expected: false,
		},
		{
			name: "falls back to exclusive for a non-Anthropic provider when cache reads exceed input tokens",
			properties: {
				$ai_provider: "openai",
				$ai_model: "xiaomi/mimo-v2.5",
				$ai_input_tokens: 149,
				$ai_cache_read_input_tokens: 23104,
			},
			expected: true,
		},
		{
			name: "stays inclusive for a non-Anthropic provider when cache reads fit within input tokens",
			properties: {
				$ai_provider: "openai",
				$ai_model: "gpt-4o",
				$ai_input_tokens: 1000,
				$ai_cache_read_input_tokens: 500,
			},
			expected: false,
		},
		{
			name: "explicit false wins over the provably-not-inclusive fallback",
			properties: {
				$ai_provider: "openai",
				$ai_model: "gpt-4o",
				$ai_cache_reporting_exclusive: false,
				$ai_input_tokens: 100,
				$ai_cache_read_input_tokens: 200,
			},
			expected: false,
		},
		{ name: "returns false when event has no properties", properties: {}, expected: false },
	])("$name", ({ properties, expected }) => {
		expect(resolveCacheReportingExclusive(properties)).toBe(expected);
	});
});

describe("calculateInputCost(): anthropic provider - cache handling", () => {
	it("calculates cost with cache read tokens using explicit costs", () => {
		// Read: 500 * 3e-7 = 0.00015; regular: 1000 * 0.000003 = 0.003.
		costIsCloseTo(calculateInputCost(anthropicEvent(1000, 500), ANTHROPIC_MODEL), 0.00315);
	});

	it("calculates cost with cache write tokens using explicit costs", () => {
		// Write: 300 * 0.00000375 = 0.001125; regular: 0.003.
		costIsCloseTo(
			calculateInputCost(anthropicEvent(1000, undefined, 300), ANTHROPIC_MODEL),
			0.004125,
		);
	});

	it("calculates cost with both read and write cache tokens", () => {
		costIsCloseTo(calculateInputCost(anthropicEvent(1000, 500, 300), ANTHROPIC_MODEL), 0.004275);
	});

	it.each([
		{
			name: "5-minute",
			cacheCreationTokens: 100,
			ttl: { $ai_cache_creation_5m_input_tokens: 100, $ai_cache_creation_1h_input_tokens: 0 },
			expected: 0.003375,
		},
		{
			name: "1-hour",
			cacheCreationTokens: 100,
			ttl: { $ai_cache_creation_5m_input_tokens: 0, $ai_cache_creation_1h_input_tokens: 100 },
			expected: 0.0036,
		},
		{
			name: "mixed-TTL",
			cacheCreationTokens: 300,
			ttl: { $ai_cache_creation_5m_input_tokens: 100, $ai_cache_creation_1h_input_tokens: 200 },
			expected: 0.004575,
		},
		{
			name: "mixed-TTL numeric strings",
			cacheCreationTokens: 300,
			ttl: { $ai_cache_creation_5m_input_tokens: "100", $ai_cache_creation_1h_input_tokens: "200" },
			expected: 0.004575,
		},
		{ name: "legacy aggregate-only", cacheCreationTokens: 300, ttl: {}, expected: 0.004125 },
	])("prices $name cache creation tokens", ({ cacheCreationTokens, ttl, expected }) => {
		const result = calculateInputCost(
			anthropicEvent(1000, undefined, cacheCreationTokens, ttl),
			ANTHROPIC_MODEL,
		);
		expect(toNumber(result)).toBe(expected);
	});

	it.each([
		{ name: "5-minute count only", ttl: { $ai_cache_creation_5m_input_tokens: 100 } },
		{ name: "1-hour count only", ttl: { $ai_cache_creation_1h_input_tokens: 200 } },
	])("uses the aggregate when the TTL breakdown has $name", ({ ttl }) => {
		const result = calculateInputCost(anthropicEvent(1000, undefined, 300, ttl), ANTHROPIC_MODEL);
		expect(toNumber(result)).toBe(0.004125);
	});

	it("uses the generic custom cache-write rate for both TTLs when no 1-hour rate is set", () => {
		const customModel = createTestModel({
			provider: "custom",
			cost: {
				prompt_token: 0.000003,
				completion_token: 0.000015,
				cache_write_token: 0.000004,
			},
		});
		const result = calculateInputCost(
			anthropicEvent(1000, undefined, 300, {
				$ai_cache_creation_5m_input_tokens: 100,
				$ai_cache_creation_1h_input_tokens: 200,
			}),
			customModel,
		);
		expect(toNumber(result)).toBe(0.0042);
	});

	it("uses 1.25x multiplier fallback for cache write when not defined", () => {
		const modelWithoutCacheWrite = createTestModel({
			model: "claude-2",
			provider: "anthropic",
			cost: { prompt_token: 0.000008, completion_token: 0.000024 },
		});
		// Write: 200 * 0.000008 * 1.25 = 0.002; regular: 1000 * 0.000008 = 0.008.
		costIsCloseTo(
			calculateInputCost(
				anthropicEvent(1000, undefined, 200, { $ai_model: "claude-2" }),
				modelWithoutCacheWrite,
			),
			0.01,
		);
	});
});

describe("calculateInputCost(): openai provider - cache handling", () => {
	it.each([
		{
			name: "prices inclusive cache reads and writes at distinct rates",
			inputTokens: 1000,
			exclusive: false,
			cacheWriteRate: 0.00000125 as number | undefined,
			expected: 0.000895,
		},
		{
			name: "prices cache writes below the prompt rate",
			inputTokens: 1000,
			exclusive: false,
			cacheWriteRate: 0.00000025,
			expected: 0.000595,
		},
		{
			name: "adds cache buckets to explicitly exclusive input",
			inputTokens: 500,
			exclusive: true,
			cacheWriteRate: 0.00000125,
			expected: 0.000895,
		},
		{
			name: "falls back to the prompt rate for cache writes",
			inputTokens: 1000,
			exclusive: false,
			cacheWriteRate: undefined,
			expected: 0.00082,
		},
		{
			name: "preserves an explicit zero cache-write rate",
			inputTokens: 1000,
			exclusive: false,
			cacheWriteRate: 0,
			expected: 0.00052,
		},
	])("$name", ({ inputTokens, exclusive, cacheWriteRate, expected }) => {
		const model = createTestModel({
			model: "gpt-4o",
			provider: "openai",
			cost: {
				prompt_token: 0.000001,
				completion_token: 0.000002,
				cache_read_token: 0.0000001,
				...(cacheWriteRate !== undefined && { cache_write_token: cacheWriteRate }),
			},
		});
		const properties = openAiEvent(inputTokens, 200, {
			$ai_cache_creation_input_tokens: 300,
			$ai_cache_reporting_exclusive: exclusive,
		});

		costIsCloseTo(calculateInputCost(properties, model), expected);
	});

	it("uses 0.5x multiplier fallback when cache_read_token not defined", () => {
		const modelWithoutCacheRead = createTestModel({
			model: "gpt-4",
			provider: "openai",
			cost: { prompt_token: 0.00003, completion_token: 0.00006 },
		});
		// Regular: 600 * 0.00003 = 0.018; read: 400 * 0.00003 * 0.5 = 0.006.
		costIsCloseTo(
			calculateInputCost(openAiEvent(1000, 400, { $ai_model: "gpt-4" }), modelWithoutCacheRead),
			0.024,
		);
	});

	it("handles zero cache read tokens", () => {
		costIsCloseTo(calculateInputCost(openAiEvent(1000, 0), OPENAI_MODEL), 0.0025);
	});

	it("handles undefined cache read tokens", () => {
		costIsCloseTo(calculateInputCost(openAiEvent(1000), OPENAI_MODEL), 0.0025);
	});

	it("matches provider in model string for gateway", () => {
		// The OpenAI path, not the Anthropic one: (1000 - 400) * 0.0000025 plus
		// 400 * 0.00000125.
		costIsCloseTo(
			calculateInputCost(
				{
					$ai_provider: "gateway",
					$ai_model: "openai/gpt-4o",
					$ai_input_tokens: 1000,
					$ai_cache_read_input_tokens: 400,
				},
				OPENAI_MODEL,
			),
			0.002,
		);
	});
});

describe("calculateInputCost(): gemini provider - cache handling", () => {
	it.each([
		{ inputTokens: 100000, exclusive: false },
		{ inputTokens: 50000, exclusive: true },
	])("prices cache writes as input with exclusive=$exclusive", ({ inputTokens, exclusive }) => {
		const model = createTestModel({
			model: "google/gemini-2.5-flash",
			provider: "google-vertex",
			cost: {
				prompt_token: 3e-7,
				completion_token: 0.0000025,
				cache_read_token: 3e-8,
				cache_write_token: 8.333333333e-8,
			},
		});
		const properties = geminiEvent(inputTokens, 20000, {
			$ai_model: "gemini-2.5-flash",
			$ai_provider: "vertex",
			$ai_cache_creation_input_tokens: 30000,
			$ai_cache_reporting_exclusive: exclusive,
		});

		costIsCloseTo(calculateInputCost(properties, model), 0.0246);
		expect(properties.$ai_cache_reporting_exclusive).toBe(exclusive);
	});

	it("calculates cost with cache read tokens using explicit costs", () => {
		costIsCloseTo(calculateInputCost(geminiEvent(10000, 4000), GEMINI_MODEL), 0.00874);
	});

	it("handles zero cache read tokens", () => {
		costIsCloseTo(calculateInputCost(geminiEvent(10000, 0), GEMINI_MODEL), 0.0125);
	});
});

describe("calculateInputCost(): default provider - cache handling", () => {
	const customModel = createTestModel();

	it("uses 0.5x multiplier for cache read when provider unknown", () => {
		costIsCloseTo(
			calculateInputCost(
				{
					$ai_provider: "custom-provider",
					$ai_model: "custom-model",
					$ai_input_tokens: 1000,
					$ai_cache_read_input_tokens: 400,
				},
				customModel,
			),
			0.0008,
		);
	});

	it("handles no provider field", () => {
		costIsCloseTo(
			calculateInputCost(
				{ $ai_model: "custom-model", $ai_input_tokens: 1000, $ai_cache_read_input_tokens: 400 },
				customModel,
			),
			0.0008,
		);
	});
});

describe("calculateInputCost(): edge cases", () => {
	const testModel = createTestModel();

	it("returns 0 when properties is undefined", () => {
		expect(calculateInputCost({}, testModel)).toBe("0");
	});

	it("returns 0 when input tokens is 0", () => {
		expect(toNumber(calculateInputCost({ $ai_input_tokens: 0 }, testModel))).toBe(0);
	});

	it("resolves to exclusive accounting when cache read tokens exceed input tokens", () => {
		// 100 input, 200 cached: the counts cannot be inclusive, so input is not
		// reduced by them. Read: 200 * 0.000001 * 0.5 = 0.0001, regular: 0.0001.
		costIsCloseTo(
			calculateInputCost(
				{ $ai_model: "m", $ai_input_tokens: 100, $ai_cache_read_input_tokens: 200 },
				testModel,
			),
			0.0002,
		);
	});

	it("writes resolved value back to event properties", () => {
		const properties = anthropicEvent(1000, 500);
		calculateInputCost(properties, ANTHROPIC_MODEL);
		expect(properties.$ai_cache_reporting_exclusive).toBe(true);
	});
});

describe("calculateInputCost(): modality", () => {
	const audioModel = createTestModel({
		cost: { prompt_token: 0.000001, completion_token: 0.000002, audio: 0.00001 },
	});

	it("bills audio input tokens at the audio rate, not the prompt rate", () => {
		// 1000 audio at 0.00001 = 0.01, and no text left over.
		costIsCloseTo(
			calculateInputCost(
				{ $ai_model: "m", $ai_input_tokens: 1000, $ai_audio_input_tokens: 1000 },
				audioModel,
			),
			0.01,
		);
	});

	it("falls back to prompt rate when no audio rate is defined", () => {
		costIsCloseTo(
			calculateInputCost(
				{ $ai_model: "m", $ai_input_tokens: 1000, $ai_audio_input_tokens: 1000 },
				createTestModel(),
			),
			0.001,
		);
	});

	it("clamps the text pool to zero when modality tokens exceed it", () => {
		// 500 reported input but 1000 audio tokens: the leftover text pool would
		// be negative, which would refund part of the audio bill.
		costIsCloseTo(
			calculateInputCost(
				{ $ai_model: "m", $ai_input_tokens: 500, $ai_audio_input_tokens: 1000 },
				audioModel,
			),
			0.01,
		);
	});

	it("bills cached audio at the cache rate and uncached audio at the audio rate", () => {
		const model = createTestModel({
			cost: {
				prompt_token: 0.000001,
				completion_token: 0.000002,
				audio: 0.00001,
				cache_read_token: 0.0000005,
				input_audio_cache: 0.000001,
			},
		});
		// 200 cached audio at 0.000001 = 0.0002, 800 uncached... capped by the
		// pools: audio 1000 of 1000 input, 300 cache reads of which 200 audio.
		const result = calculateInputCost(
			{
				$ai_model: "m",
				$ai_input_tokens: 1000,
				$ai_audio_input_tokens: 1000,
				$ai_cache_read_input_tokens: 300,
				$ai_cache_read_audio_tokens: 200,
			},
			model,
		);
		// Uncached audio: 800 * 0.00001 = 0.008; cached audio: 200 * 0.000001 =
		// 0.0002; cached text: 100 * 0.0000005 = 0.00005.
		costIsCloseTo(result, 0.00825);
	});

	it("falls back to half the prompt rate for cached audio when no cache rate is defined", () => {
		// Neither an audio-cache nor a text-cache rate: the cached share is still
		// cheaper than fresh audio, so it bills at half the prompt rate rather
		// than at the full audio rate.
		const model = createTestModel({
			cost: { prompt_token: 0.000002, completion_token: 0.000004, audio: 0.00001 },
		});
		const result = calculateInputCost(
			{
				$ai_model: "m",
				$ai_input_tokens: 1000,
				$ai_audio_input_tokens: 1000,
				$ai_cache_read_input_tokens: 200,
				$ai_cache_read_audio_tokens: 200,
			},
			model,
		);
		// Uncached audio 800 * 0.00001 = 0.008; cached audio 200 * 0.000001.
		costIsCloseTo(result, 0.0082);
	});

	it("clamps cached_audio when it exceeds audio_input", () => {
		const model = createTestModel({
			cost: {
				prompt_token: 0.000001,
				completion_token: 0.000002,
				audio: 0.00001,
				input_audio_cache: 0.000001,
				cache_read_token: 0.0000005,
			},
		});
		const result = calculateInputCost(
			{
				$ai_model: "m",
				$ai_input_tokens: 1000,
				$ai_audio_input_tokens: 100,
				$ai_cache_read_input_tokens: 500,
				$ai_cache_read_audio_tokens: 900,
			},
			model,
		);
		// Cached audio clamps to 100: 100 * 0.000001 = 0.0001; cached text 400 *
		// 0.0000005 = 0.0002; text 500 * 0.000001 = 0.0005.
		costIsCloseTo(result, 0.0008);
	});
});
