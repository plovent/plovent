/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/costs/modality-tokens.test.ts. Each `it`
 * names the test it ports; its "extraction counter labels" block is not ported,
 * because the counters are not. PostHog's `extractModalityTokens` returns the
 * event; this one writes into the bag it is given, so each case asserts on the
 * bag afterwards.
 */

import { describe, expect, it } from "vitest";
import type { Properties } from "./cost-utils.ts";
import { extractModalityTokens } from "./modality-tokens.ts";

const extract = (usage: unknown): Properties => {
	const properties: Properties = { $ai_usage: usage };
	extractModalityTokens(properties);
	return properties;
};

describe("extractModalityTokens(): Gemini direct usage metadata", () => {
	it("extracts image and text tokens from candidatesTokensDetails array format", () => {
		const properties = extract({
			promptTokenCount: 100,
			candidatesTokenCount: 1300,
			candidatesTokensDetails: [
				{ modality: "TEXT", tokenCount: 10 },
				{ modality: "IMAGE", tokenCount: 1290 },
			],
		});

		expect(properties.$ai_image_output_tokens).toBe(1290);
		expect(properties.$ai_text_output_tokens).toBe(10);
		expect(properties.$ai_usage).toBeUndefined();
	});

	it("extracts image and text tokens from candidatesTokensDetails object format (fallback)", () => {
		const properties = extract({
			promptTokenCount: 100,
			candidatesTokenCount: 1300,
			candidatesTokensDetails: { textTokens: 10, imageTokens: 1290 },
		});

		expect(properties.$ai_image_output_tokens).toBe(1290);
		expect(properties.$ai_text_output_tokens).toBe(10);
	});

	it("extracts image and text tokens from outputTokenDetails array format", () => {
		const properties = extract({
			promptTokenCount: 100,
			candidatesTokenCount: 1300,
			outputTokenDetails: [
				{ modality: "TEXT", tokenCount: 10 },
				{ modality: "IMAGE", tokenCount: 1290 },
			],
		});

		expect(properties.$ai_image_output_tokens).toBe(1290);
		expect(properties.$ai_text_output_tokens).toBe(10);
	});

	it.each([
		{
			description: "does not set image tokens when zero (array format)",
			details: [
				{ modality: "TEXT", tokenCount: 10 },
				{ modality: "IMAGE", tokenCount: 0 },
			],
		},
		{
			description: "does not set image tokens when zero (object format)",
			details: { textTokens: 10, imageTokens: 0 },
		},
	])("$description", ({ details }) => {
		const properties = extract({ candidatesTokensDetails: details });

		expect(properties.$ai_image_output_tokens).toBeUndefined();
		expect(properties.$ai_text_output_tokens).toBe(10);
	});

	it("handles missing token details", () => {
		const properties = extract({ promptTokenCount: 100, candidatesTokenCount: 1300 });

		expect(properties.$ai_image_output_tokens).toBeUndefined();
		expect(properties.$ai_text_output_tokens).toBeUndefined();
	});

	it.each([
		{ description: "handles case-insensitive modality values", text: "text", image: "image" },
		{ description: "handles mixed case modality values", text: "Text", image: "Image" },
	])("$description", ({ text, image }) => {
		const properties = extract({
			candidatesTokensDetails: [
				{ modality: text, tokenCount: 10 },
				{ modality: image, tokenCount: 1290 },
			],
		});

		expect(properties.$ai_image_output_tokens).toBe(1290);
		expect(properties.$ai_text_output_tokens).toBe(10);
	});
});

describe("extractModalityTokens(): Vercel AI SDK structure", () => {
	it("extracts tokens from providerMetadata.google structure (array format)", () => {
		const properties = extract({
			usage: { inputTokens: 100, outputTokens: 1300 },
			providerMetadata: {
				google: {
					candidatesTokensDetails: [
						{ modality: "text", tokenCount: 10 },
						{ modality: "image", tokenCount: 1290 },
					],
				},
			},
		});

		expect(properties.$ai_image_output_tokens).toBe(1290);
		expect(properties.$ai_text_output_tokens).toBe(10);
		expect(properties.$ai_usage).toBeUndefined();
	});

	it("extracts tokens from providerMetadata.google structure (object format fallback)", () => {
		const properties = extract({
			usage: { inputTokens: 100, outputTokens: 1300 },
			providerMetadata: {
				google: { candidatesTokensDetails: { textTokens: 10, imageTokens: 1290 } },
			},
		});

		expect(properties.$ai_image_output_tokens).toBe(1290);
		expect(properties.$ai_text_output_tokens).toBe(10);
	});

	it("handles non-google provider metadata", () => {
		const properties = extract({
			usage: { inputTokens: 100, outputTokens: 1300 },
			providerMetadata: { openai: { somethingElse: 42 } },
		});

		expect(properties.$ai_image_output_tokens).toBeUndefined();
		expect(properties.$ai_text_output_tokens).toBeUndefined();
	});

	it("extracts tokens from Vercel AI SDK V3 structure (rawUsage.usage.raw)", () => {
		const properties = extract({
			rawUsage: {
				usage: {
					inputTokens: { total: 11, noCache: 11, cacheRead: 0 },
					outputTokens: { total: 1304, text: 1304, reasoning: 0 },
					raw: {
						promptTokenCount: 11,
						candidatesTokenCount: 1304,
						totalTokenCount: 1315,
						candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1290 }],
					},
				},
				providerMetadata: {
					google: {
						usageMetadata: {
							promptTokenCount: 11,
							candidatesTokenCount: 1304,
							totalTokenCount: 1315,
						},
					},
				},
			},
		});

		expect(properties.$ai_image_output_tokens).toBe(1290);
		expect(properties.$ai_usage).toBeUndefined();
	});

	it("extracts tokens from Vercel AI SDK with rawResponse (rawUsage.rawResponse.usageMetadata)", () => {
		const properties = extract({
			rawUsage: {
				usage: {
					inputTokens: { total: 11, noCache: 11, cacheRead: 0 },
					outputTokens: { total: 1301, text: 1301, reasoning: 0 },
				},
				providerMetadata: {
					google: {
						usageMetadata: {
							promptTokenCount: 11,
							candidatesTokenCount: 1301,
							totalTokenCount: 1312,
						},
					},
				},
				rawResponse: {
					usageMetadata: {
						promptTokenCount: 11,
						candidatesTokenCount: 1301,
						totalTokenCount: 1312,
						candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1290 }],
					},
				},
			},
		});

		expect(properties.$ai_image_output_tokens).toBe(1290);
		expect(properties.$ai_usage).toBeUndefined();
	});
});

describe("extractModalityTokens(): cache modality extraction", () => {
	const anthropicUsage = {
		input_tokens: 2048,
		cache_creation_input_tokens: 248,
		cache_creation: { ephemeral_5m_input_tokens: 148, ephemeral_1h_input_tokens: 100 },
	};
	const vercelBedrockUsage = {
		cacheDetails: [
			{ ttl: "T5M", inputTokens: 148 },
			{ ttl: "T1H", inputTokens: 100 },
		],
	};

	it.each([
		{ name: "direct Anthropic usage", usage: anthropicUsage, expected5m: 148, expected1h: 100 },
		{
			name: "Vercel usage.raw",
			usage: { usage: { raw: anthropicUsage } },
			expected5m: 148,
			expected1h: 100,
		},
		{
			name: "Vercel providerMetadata.anthropic.usage",
			usage: { providerMetadata: { anthropic: { usage: anthropicUsage } } },
			expected5m: 148,
			expected1h: 100,
		},
		{
			name: "Vercel providerMetadata.amazonBedrock.usage with only one-hour writes",
			usage: {
				providerMetadata: {
					amazonBedrock: { usage: { cacheDetails: [{ ttl: "T1H", inputTokens: 100 }] } },
				},
			},
			expected5m: 0,
			expected1h: 100,
		},
		{
			name: "Vercel rawUsage.providerMetadata.amazonBedrock.usage",
			usage: { rawUsage: { providerMetadata: { amazonBedrock: { usage: vercelBedrockUsage } } } },
			expected5m: 148,
			expected1h: 100,
		},
		{
			name: "legacy providerMetadata.bedrock.usage with only five-minute writes",
			usage: {
				providerMetadata: {
					bedrock: { usage: { cacheDetails: [{ ttl: "5m", inputTokens: 148 }] } },
				},
			},
			expected5m: 148,
			expected1h: 0,
		},
		{
			name: "Vercel providerMetadata with both Bedrock aliases",
			usage: {
				providerMetadata: {
					amazonBedrock: { usage: vercelBedrockUsage },
					bedrock: {
						usage: {
							cacheDetails: [
								{ ttl: "5m", inputTokens: 999 },
								{ ttl: "1h", inputTokens: 999 },
							],
						},
					},
				},
			},
			expected5m: 148,
			expected1h: 100,
		},
	])("extracts cache creation tokens by TTL from $name", ({ usage, expected5m, expected1h }) => {
		const properties = extract(usage);

		expect(properties.$ai_cache_creation_5m_input_tokens).toBe(expected5m);
		expect(properties.$ai_cache_creation_1h_input_tokens).toBe(expected1h);
		expect(properties.$ai_usage).toBeUndefined();
	});

	it("extracts cached audio tokens from Gemini cacheTokensDetails array format", () => {
		const properties = extract({
			promptTokenCount: 1000,
			cachedContentTokenCount: 300,
			cacheTokensDetails: [
				{ modality: "TEXT", tokenCount: 250 },
				{ modality: "AUDIO", tokenCount: 50 },
			],
		});

		expect(properties.$ai_cache_read_audio_tokens).toBe(50);
		expect(properties.$ai_usage).toBeUndefined();
	});

	it("extracts cached audio from Gemini cacheTokensDetails object format (defensive)", () => {
		const properties = extract({ promptTokenCount: 1000, cacheTokensDetails: { audioTokens: 50 } });

		expect(properties.$ai_cache_read_audio_tokens).toBe(50);
	});

	it("does not set $ai_cache_read_audio_tokens when cacheTokensDetails has no audio entry", () => {
		const properties = extract({ cacheTokensDetails: [{ modality: "TEXT", tokenCount: 300 }] });

		expect(properties.$ai_cache_read_audio_tokens).toBeUndefined();
	});

	it("extracts cached audio from OpenAI prompt_tokens_details.cached_tokens_details", () => {
		const properties = extract({
			prompt_tokens: 1000,
			prompt_tokens_details: {
				cached_tokens: 300,
				audio_tokens: 200,
				cached_tokens_details: { audio_tokens: 50 },
			},
		});

		expect(properties.$ai_cache_read_audio_tokens).toBe(50);
	});

	it("ignores zero or negative cached audio counts", () => {
		expect(
			extract({ cacheTokensDetails: [{ modality: "AUDIO", tokenCount: 0 }] })
				.$ai_cache_read_audio_tokens,
		).toBeUndefined();
		expect(
			extract({ cacheTokensDetails: [{ modality: "AUDIO", tokenCount: -5 }] })
				.$ai_cache_read_audio_tokens,
		).toBeUndefined();
	});
});

describe("extractModalityTokens(): input modality extraction", () => {
	it("extracts audio + text input tokens from Gemini promptTokensDetails array format", () => {
		const properties = extract({
			promptTokenCount: 200,
			promptTokensDetails: [
				{ modality: "AUDIO", tokenCount: 120 },
				{ modality: "TEXT", tokenCount: 80 },
			],
		});

		expect(properties.$ai_audio_input_tokens).toBe(120);
		expect(properties.$ai_text_input_tokens).toBe(80);
		expect(properties.$ai_usage).toBeUndefined();
	});

	it("extracts image + text input tokens from Gemini promptTokensDetails", () => {
		const properties = extract({
			promptTokensDetails: [
				{ modality: "IMAGE", tokenCount: 400 },
				{ modality: "TEXT", tokenCount: 50 },
			],
		});

		expect(properties.$ai_image_input_tokens).toBe(400);
		expect(properties.$ai_text_input_tokens).toBe(50);
	});

	it("extracts input modality from object format (defensive fallback)", () => {
		const properties = extract({ promptTokensDetails: { audioTokens: 120, textTokens: 80 } });

		expect(properties.$ai_audio_input_tokens).toBe(120);
		expect(properties.$ai_text_input_tokens).toBe(80);
	});

	it("does not set audio input when token count is zero", () => {
		const properties = extract({ promptTokensDetails: [{ modality: "AUDIO", tokenCount: 0 }] });

		expect(properties.$ai_audio_input_tokens).toBeUndefined();
	});

	it("extracts total prompt audio from OpenAI prompt_tokens_details.audio_tokens", () => {
		const properties = extract({
			prompt_tokens: 300,
			prompt_tokens_details: { audio_tokens: 200 },
		});

		expect(properties.$ai_audio_input_tokens).toBe(200);
	});

	it("extracts both total and cached audio from OpenAI prompt_tokens_details", () => {
		const properties = extract({
			prompt_tokens: 300,
			prompt_tokens_details: { audio_tokens: 200, cached_tokens_details: { audio_tokens: 50 } },
		});

		expect(properties.$ai_audio_input_tokens).toBe(200);
		expect(properties.$ai_cache_read_audio_tokens).toBe(50);
	});

	it("does not set audio input when OpenAI prompt audio_tokens is zero", () => {
		const properties = extract({ prompt_tokens_details: { audio_tokens: 0 } });

		expect(properties.$ai_audio_input_tokens).toBeUndefined();
	});
});

describe("extractModalityTokens(): snake_case Gemini metadata (posthog-python shape)", () => {
	// posthog-python forwards Gemini's protobuf usage_metadata through to_dict(),
	// which gives snake_case keys. Python traces only ever use this shape.
	it("extracts audio + text input from snake_case prompt_tokens_details", () => {
		const properties = extract({
			prompt_token_count: 1348,
			prompt_tokens_details: [
				{ modality: "AUDIO", token_count: 750 },
				{ modality: "TEXT", token_count: 598 },
			],
		});

		expect(properties.$ai_audio_input_tokens).toBe(750);
		expect(properties.$ai_text_input_tokens).toBe(598);
		expect(properties.$ai_usage).toBeUndefined();
	});

	it("extracts output modality from snake_case candidates_tokens_details", () => {
		const properties = extract({
			candidates_tokens_details: [
				{ modality: "TEXT", token_count: 100 },
				{ modality: "IMAGE", token_count: 1290 },
			],
		});

		expect(properties.$ai_text_output_tokens).toBe(100);
		expect(properties.$ai_image_output_tokens).toBe(1290);
	});

	it("extracts cached audio from snake_case cache_tokens_details", () => {
		const properties = extract({ cache_tokens_details: [{ modality: "AUDIO", token_count: 50 }] });

		expect(properties.$ai_cache_read_audio_tokens).toBe(50);
	});

	it("handles snake_case input + output + cache together (full Gemini event)", () => {
		const properties = extract({
			prompt_token_count: 1348,
			candidates_token_count: 100,
			cached_content_token_count: 50,
			prompt_tokens_details: [
				{ modality: "AUDIO", token_count: 750 },
				{ modality: "TEXT", token_count: 598 },
			],
			candidates_tokens_details: [{ modality: "TEXT", token_count: 100 }],
			cache_tokens_details: [{ modality: "AUDIO", token_count: 50 }],
		});

		expect(properties.$ai_audio_input_tokens).toBe(750);
		expect(properties.$ai_text_input_tokens).toBe(598);
		expect(properties.$ai_text_output_tokens).toBe(100);
		expect(properties.$ai_cache_read_audio_tokens).toBe(50);
	});
});

describe("extractModalityTokens(): edge cases", () => {
	it.each([
		{ description: "returns properties unchanged when $ai_usage is undefined", usage: undefined },
		{ description: "returns properties unchanged when $ai_usage is null", usage: null },
		{
			description: "returns properties unchanged when $ai_usage is not an object",
			usage: "some string",
		},
	])("$description", ({ usage }) => {
		const properties = extract(usage);

		expect(properties.$ai_image_output_tokens).toBeUndefined();
		expect(properties.$ai_text_output_tokens).toBeUndefined();
	});

	it("handles non-numeric imageTokens gracefully", () => {
		const properties = extract({
			candidatesTokensDetails: { textTokens: 10, imageTokens: "not a number" },
		});

		expect(properties.$ai_image_output_tokens).toBeUndefined();
		expect(properties.$ai_text_output_tokens).toBe(10);
	});

	it("handles non-numeric textTokens gracefully", () => {
		const properties = extract({
			candidatesTokensDetails: { textTokens: "not a number", imageTokens: 1290 },
		});

		expect(properties.$ai_image_output_tokens).toBe(1290);
		expect(properties.$ai_text_output_tokens).toBeUndefined();
	});

	it("always removes $ai_usage from properties", () => {
		// The raw usage blob is an unbounded payload; it is read for what it says
		// about modalities and then dropped, whatever it held.
		expect(extract({ some: "data" }).$ai_usage).toBeUndefined();
	});
});
