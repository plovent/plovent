/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/costs/output-costs.test.ts. Each `it` names
 * the test it ports. PostHog's "returns 0 when properties is undefined" case
 * becomes an empty bag, which is what this package takes instead.
 */

import { describe, expect, it } from "vitest";
import type { Properties } from "./cost-utils.ts";
import { toNumber } from "./decimal.ts";
import { calculateOutputCost } from "./output-costs.ts";
import { resolveModelCostForProvider } from "./provider-matching.ts";
import { openRouterCostsByModel } from "./providers/index.ts";
import type { ResolvedModelCost } from "./providers/types.ts";

function createModel(
	model: string,
	provider?: string,
	promptTokenCost?: number,
	completionTokenCost?: number,
	imageOutputCost?: number,
): ResolvedModelCost {
	return {
		model,
		provider: provider ?? "default",
		cost: {
			prompt_token: promptTokenCost ?? 0.000001,
			completion_token: completionTokenCost ?? 0.000002,
			...(imageOutputCost !== undefined && { image_output: imageOutputCost }),
		},
	};
}

const expectCost = (result: string, expectedCost: number, precision = 6): void => {
	expect(toNumber(result)).toBeCloseTo(expectedCost, precision);
};

describe("calculateOutputCost(): basic output cost calculation", () => {
	const basicModel = createModel("gpt-4", "openai", 0.00003, 0.00006);

	it("calculates output cost without reasoning tokens", () => {
		const properties: Properties = {
			$ai_provider: "openai",
			$ai_model: "gpt-4",
			$ai_output_tokens: 500,
		};
		expectCost(calculateOutputCost(properties, basicModel), 0.03);
	});

	it.each([
		{ tokens: 0 as number | undefined, description: "returns 0 when output tokens is 0" },
		{ tokens: undefined, description: "returns 0 when output tokens is undefined" },
	])("$description", ({ tokens }) => {
		const properties: Properties = {
			$ai_provider: "openai",
			$ai_model: "gpt-4",
			...(tokens !== undefined && { $ai_output_tokens: tokens }),
		};
		expect(calculateOutputCost(properties, basicModel)).toBe("0");
	});

	it("handles very large output token counts", () => {
		const result = calculateOutputCost(
			{ $ai_provider: "openai", $ai_model: "gpt-4", $ai_output_tokens: 1e10 },
			basicModel,
		);
		expect(toNumber(result)).toBeGreaterThan(0);
	});
});

describe("calculateOutputCost(): reasoning token handling", () => {
	const gemini25ProModel = createModel("gemini-2.5-pro", "google", 0.00000125, 0.00001);
	const gemini25FlashModel = createModel("gemini-2.5-flash", "google", 3e-7, 0.0000025);
	const gemini3FlashModel = createModel("gemini-3-flash-preview", "google", 5e-7, 3e-6);
	const gemini31ProModel = createModel("gemini-3.1-pro-preview", "google", 2e-6, 1.2e-5);
	const gemini20FlashModel = createModel("gemini-2.0-flash", "google", 1e-7, 4e-7);

	it.each([
		{
			description: "includes reasoning tokens for gemini-2.5-pro",
			model: "gemini-2.5-pro",
			modelRow: gemini25ProModel,
			outputTokens: 100,
			reasoningTokens: 200,
			expectedCost: 0.003,
		},
		{
			description: "includes reasoning tokens for gemini-2.5-flash",
			model: "gemini-2.5-flash",
			modelRow: gemini25FlashModel,
			outputTokens: 50,
			reasoningTokens: 150,
			expectedCost: 0.0005,
		},
		{
			description: "includes reasoning tokens for gemini-3-flash-preview (issue #3160)",
			model: "gemini-3-flash-preview",
			modelRow: gemini3FlashModel,
			outputTokens: 2,
			reasoningTokens: 77,
			expectedCost: 0.000237,
		},
		{
			description: "includes reasoning tokens for gemini-3.1-pro-preview",
			model: "gemini-3.1-pro-preview",
			modelRow: gemini31ProModel,
			outputTokens: 100,
			reasoningTokens: 200,
			expectedCost: 0.0036,
		},
		{
			// The Gemini SDK reports models as `models/<name>`; the prefix has to
			// be stripped before the anchored regex, or reasoning is priced at 0.
			description: "includes reasoning tokens for models/-prefixed gemini-3-flash-preview",
			model: "models/gemini-3-flash-preview",
			modelRow: gemini3FlashModel,
			outputTokens: 2,
			reasoningTokens: 77,
			expectedCost: 0.000237,
		},
		{
			description: "does not include reasoning tokens for gemini-2.0",
			model: "gemini-2.0-flash",
			modelRow: gemini20FlashModel,
			outputTokens: 100,
			reasoningTokens: 200,
			expectedCost: 0.00004,
		},
		{
			description: "does not include reasoning tokens for gemini-2.0-flash-001",
			model: "gemini-2.0-flash-001",
			modelRow: gemini20FlashModel,
			outputTokens: 100,
			reasoningTokens: 200,
			expectedCost: 0.00004,
		},
		{
			description: "handles gemini-2.5 model variant names",
			model: "gemini-2.5-flash-exp",
			modelRow: gemini25FlashModel,
			outputTokens: 100,
			reasoningTokens: 200,
			expectedCost: 0.00075,
		},
	])("$description", ({ model, modelRow, outputTokens, reasoningTokens, expectedCost }) => {
		const result = calculateOutputCost(
			{
				$ai_provider: "google",
				$ai_model: model,
				$ai_output_tokens: outputTokens,
				$ai_reasoning_tokens: reasoningTokens,
			},
			modelRow,
		);
		expectCost(result, expectedCost, 7);
	});

	it.each<{ reasoningTokens: unknown; description: string }>([
		{ reasoningTokens: undefined, description: "handles undefined reasoning tokens" },
		{ reasoningTokens: 0, description: "handles zero reasoning tokens" },
		{ reasoningTokens: null, description: "handles null reasoning tokens for gemini-2.5" },
	])("$description", ({ reasoningTokens }) => {
		const result = calculateOutputCost(
			{
				$ai_provider: "google",
				$ai_model: "gemini-2.5-pro",
				$ai_output_tokens: 100,
				$ai_reasoning_tokens: reasoningTokens,
			},
			gemini25ProModel,
		);
		expectCost(result, 0.001);
	});

	it.each([
		{ name: "OpenAI", model: "gpt-4o", provider: "openai" },
		{ name: "Anthropic", model: "claude-3-5-sonnet", provider: "anthropic" },
	])("does not include reasoning tokens for $name", ({ model, provider }) => {
		const modelRow = createModel(model, provider, 0.0000025, 0.00001);
		const result = calculateOutputCost(
			{
				$ai_provider: provider,
				$ai_model: model,
				$ai_output_tokens: 100,
				$ai_reasoning_tokens: 200,
			},
			modelRow,
		);
		// Only the output tokens: 100 * 0.00001 = 0.001.
		expectCost(result, 0.001);
	});
});

describe("calculateOutputCost(): image output tokens - multimodal cost calculation", () => {
	// Gemini 2.5 Flash Image: text output $2.50/1M, image output $30/1M.
	const geminiImageModel = createModel(
		"gemini-2.5-flash-image",
		"google",
		0.0000003,
		0.0000025,
		0.00003,
	);

	it("calculates separate costs for text and image output tokens", () => {
		const result = calculateOutputCost(
			{
				$ai_provider: "google",
				$ai_model: "gemini-2.5-flash-image",
				$ai_output_tokens: 1300,
				$ai_image_output_tokens: 1290,
				$ai_text_output_tokens: 10,
			},
			geminiImageModel,
		);
		// (10 * 0.0000025) + (1290 * 0.00003).
		expectCost(result, 0.038725);
	});

	it("calculates text tokens from total minus image when text tokens not explicit", () => {
		const result = calculateOutputCost(
			{
				$ai_provider: "google",
				$ai_model: "gemini-2.5-flash-image",
				$ai_output_tokens: 1300,
				$ai_image_output_tokens: 1290,
			},
			geminiImageModel,
		);
		expectCost(result, 0.038725);
	});

	it("handles only image output (no text)", () => {
		const result = calculateOutputCost(
			{
				$ai_provider: "google",
				$ai_model: "gemini-2.5-flash-image",
				$ai_output_tokens: 1290,
				$ai_image_output_tokens: 1290,
			},
			geminiImageModel,
		);
		expectCost(result, 0.0387);
	});

	it("falls back to standard calculation when no image pricing available", () => {
		const modelWithoutImagePricing = createModel(
			"some-model",
			"some-provider",
			0.000001,
			0.0000025,
		);
		const result = calculateOutputCost(
			{
				$ai_provider: "some-provider",
				$ai_model: "some-model",
				$ai_output_tokens: 1300,
				$ai_image_output_tokens: 1290,
			},
			modelWithoutImagePricing,
		);
		// 1300 * 0.0000025.
		expectCost(result, 0.00325);
	});

	it("handles image output with reasoning tokens for gemini-2.5", () => {
		const result = calculateOutputCost(
			{
				$ai_provider: "google",
				$ai_model: "gemini-2.5-flash-image",
				$ai_output_tokens: 1500,
				$ai_image_output_tokens: 1290,
				$ai_text_output_tokens: 10,
				$ai_reasoning_tokens: 200,
			},
			geminiImageModel,
		);
		// ((10 + 200) * 0.0000025) + (1290 * 0.00003).
		expectCost(result, 0.039225);
	});

	it("handles image output with reasoning tokens for gemini-3", () => {
		const gemini3ImageModel = createModel(
			"gemini-3-pro-image-preview",
			"google",
			2e-6,
			1.2e-5,
			1.2e-4,
		);
		const result = calculateOutputCost(
			{
				$ai_provider: "google",
				$ai_model: "gemini-3-pro-image-preview",
				$ai_output_tokens: 1500,
				$ai_image_output_tokens: 1290,
				$ai_text_output_tokens: 10,
				$ai_reasoning_tokens: 200,
			},
			gemini3ImageModel,
		);
		expectCost(result, 0.15732, 5);
	});

	it("handles zero image tokens with image pricing (text only)", () => {
		const result = calculateOutputCost(
			{
				$ai_provider: "google",
				$ai_model: "gemini-2.5-flash-image",
				$ai_output_tokens: 500,
				$ai_image_output_tokens: 0,
			},
			geminiImageModel,
		);
		expectCost(result, 0.00125);
	});

	it("handles multiple images (large image token count)", () => {
		const result = calculateOutputCost(
			{
				$ai_provider: "google",
				$ai_model: "gemini-2.5-flash-image",
				$ai_output_tokens: 3880,
				$ai_image_output_tokens: 3870,
				$ai_text_output_tokens: 10,
			},
			geminiImageModel,
		);
		expectCost(result, 0.116125);
	});
});

describe("calculateOutputCost(): committed cost data - image output regression", () => {
	it("bills gemini-3-pro-image-preview image output on the default variant at the image rate, not the completion fallback", () => {
		const row = openRouterCostsByModel["google/gemini-3-pro-image-preview"];
		expect(row).toBeDefined();
		if (!row) return;

		const properties: Properties = {
			$ai_provider: "unmatched-provider",
			$ai_model: "gemini-3-pro-image-preview",
			$ai_output_tokens: 1000,
			$ai_image_output_tokens: 1000,
		};
		const resolved = resolveModelCostForProvider(
			row.cost,
			properties.$ai_provider as string,
			row.model,
		);
		expect(resolved).toBeDefined();
		if (!resolved) return;

		const imageOutputRate = row.cost.default?.image_output;
		expect(imageOutputRate).toBeGreaterThan(0);
		// The whole output is image, so the total is the image rate times 1000 —
		// materially more than the completion rate would give.
		expectCost(calculateOutputCost(properties, resolved), (imageOutputRate ?? 0) * 1000, 5);
	});
});

describe("calculateOutputCost(): audio output tokens - modality cost calculation", () => {
	const audioModel: ResolvedModelCost = {
		model: "gpt-4o-audio-preview",
		provider: "openai",
		cost: {
			prompt_token: 0.0000025,
			completion_token: 0.00001,
			audio: 0.00004,
			audio_output: 0.00008,
		},
	};

	it("bills audio output at the audio_output rate, separate from text", () => {
		const result = calculateOutputCost(
			{
				$ai_provider: "openai",
				$ai_model: "gpt-4o-audio-preview",
				$ai_output_tokens: 1000,
				$ai_audio_output_tokens: 800,
			},
			audioModel,
		);
		// Text (1000 - 800) * 0.00001 = 0.002; audio 800 * 0.00008 = 0.064.
		expectCost(result, 0.066, 5);
	});

	it("falls back to completion rate when no audio_output rate is defined", () => {
		const modelWithoutAudioOutput: ResolvedModelCost = {
			model: "some-model",
			provider: "unknown",
			cost: { prompt_token: 0.000001, completion_token: 0.000002 },
		};
		const result = calculateOutputCost(
			{
				$ai_provider: "unknown",
				$ai_model: "some-model",
				$ai_output_tokens: 1000,
				$ai_audio_output_tokens: 800,
			},
			modelWithoutAudioOutput,
		);
		expectCost(result, 0.002);
	});

	it("combines audio output with image output for fully multimodal models", () => {
		const multiModalModel: ResolvedModelCost = {
			model: "multi-modal",
			provider: "imaginary",
			cost: {
				prompt_token: 0.000001,
				completion_token: 0.000002,
				image_output: 0.00003,
				audio_output: 0.00004,
			},
		};
		const result = calculateOutputCost(
			{
				$ai_provider: "imaginary",
				$ai_model: "multi-modal",
				$ai_output_tokens: 2000,
				$ai_audio_output_tokens: 800,
				$ai_image_output_tokens: 1000,
			},
			multiModalModel,
		);
		// Text 200 * 0.000002 + audio 800 * 0.00004 + image 1000 * 0.00003.
		expectCost(result, 0.0624, 5);
	});
});

describe("calculateOutputCost(): text output tokens type handling", () => {
	const basicModel: ResolvedModelCost = {
		model: "test-model",
		provider: "openai",
		cost: { prompt_token: 0.000001, completion_token: 0.000002 },
	};

	it("uses explicit numeric $ai_text_output_tokens when provided", () => {
		expectCost(
			calculateOutputCost(
				{
					$ai_provider: "openai",
					$ai_model: "test-model",
					$ai_output_tokens: 999,
					$ai_text_output_tokens: 100,
				},
				basicModel,
			),
			0.0002,
		);
	});

	it("uses string-encoded $ai_text_output_tokens (some SDKs serialise as strings)", () => {
		expectCost(
			calculateOutputCost(
				{
					$ai_provider: "openai",
					$ai_model: "test-model",
					$ai_output_tokens: 999,
					$ai_text_output_tokens: "100",
				},
				basicModel,
			),
			0.0002,
		);
	});

	it("falls back to derivation when $ai_text_output_tokens is null", () => {
		expectCost(
			calculateOutputCost(
				{
					$ai_provider: "openai",
					$ai_model: "test-model",
					$ai_output_tokens: 100,
					$ai_text_output_tokens: null,
				},
				basicModel,
			),
			0.0002,
		);
	});

	it("treats unparseable $ai_text_output_tokens as zero rather than poisoning the total", () => {
		// A malformed SDK payload must not turn the total into NaN.
		expectCost(
			calculateOutputCost(
				{
					$ai_provider: "openai",
					$ai_model: "test-model",
					$ai_output_tokens: 100,
					$ai_text_output_tokens: "abc",
				},
				basicModel,
			),
			0,
		);
	});
});

describe("calculateOutputCost(): edge cases", () => {
	const testModel = createModel("test-model");

	it("returns 0 when properties is empty", () => {
		expect(calculateOutputCost({}, testModel)).toBe("0");
	});

	it.each([
		{ value: null, description: "handles null output tokens" },
		{ value: undefined, description: "handles undefined output tokens" },
	])("$description", ({ value }) => {
		expect(calculateOutputCost({ $ai_output_tokens: value }, testModel)).toBe("0");
	});

	it("handles negative output tokens", () => {
		expect(toNumber(calculateOutputCost({ $ai_output_tokens: -100 }, testModel))).toBeLessThan(0);
	});

	it("handles negative reasoning tokens for gemini-2.5", () => {
		const gemini25Model = createModel("gemini-2.5-pro", undefined, 0.00000125, 0.00001);
		const result = calculateOutputCost(
			{ $ai_model: "gemini-2.5-pro", $ai_output_tokens: 100, $ai_reasoning_tokens: -50 },
			gemini25Model,
		);
		// (100 - 50) * 0.00001.
		expectCost(result, 0.0005);
	});

	it("handles missing model field for reasoning check", () => {
		const gemini25Model = createModel("gemini-2.5-pro", undefined, 0.00000125, 0.00001);
		const result = calculateOutputCost(
			{ $ai_output_tokens: 100, $ai_reasoning_tokens: 200 },
			gemini25Model,
		);
		// Without `$ai_model` the reasoning tokens are not added: 100 * 0.00001.
		expectCost(result, 0.001);
	});
});
