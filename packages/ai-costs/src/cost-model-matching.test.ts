/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/costs/cost-model-matching.test.ts,
 * including its mocked cost book, so the matching is tested against fixed rows
 * rather than against whatever the synced `llm-costs.json` happens to say
 * today. Each `it` names the test it ports.
 */

import { describe, expect, it, vi } from "vitest";
import {
	CostModelSource,
	findCostFromModel,
	getNewModelName,
	requireSpecialCost,
} from "./cost-model-matching.ts";
import type { Properties } from "./cost-utils.ts";

vi.mock("./providers/index.ts", () => ({
	openRouterCostsByModel: {
		"openai/gpt-4": {
			model: "openai/gpt-4",
			cost: {
				default: { prompt_token: 0.00004, completion_token: 0.00008 },
				openai: { prompt_token: 0.00003, completion_token: 0.00006 },
			},
		},
		"openai/gpt-4o-mini": {
			model: "openai/gpt-4o-mini",
			cost: {
				default: { prompt_token: 0.0000002, completion_token: 0.0000007 },
				openai: { prompt_token: 0.00000015, completion_token: 0.0000006 },
			},
		},
		// Mirrors the synced book's real gemini-3-flash-preview row: priority is a
		// literal "-priority" key, not "-fast" as on openai.
		"google/gemini-3-flash-preview": {
			model: "google/gemini-3-flash-preview",
			cost: {
				default: { prompt_token: 0.0000005, completion_token: 0.000003 },
				"google-ai-studio": { prompt_token: 0.0000005, completion_token: 0.000003 },
				"google-ai-studio-priority": { prompt_token: 0.0000009, completion_token: 0.0000054 },
			},
		},
		"openai/gpt-5-mini": {
			model: "openai/gpt-5-mini",
			cost: {
				default: { prompt_token: 0.0000003, completion_token: 0.0000024 },
				openai: { prompt_token: 0.00000025, completion_token: 0.000002, web_search: 0.01 },
				"openai-flex": { prompt_token: 0.000000125, completion_token: 0.000001, web_search: 0.01 },
				"openai-fast": { prompt_token: 0.0000005, completion_token: 0.000004 },
			},
		},
		"anthropic/claude-3.5-sonnet": {
			model: "anthropic/claude-3.5-sonnet",
			cost: {
				default: { prompt_token: 0.000004, completion_token: 0.000018 },
				anthropic: {
					prompt_token: 0.000003,
					completion_token: 0.000015,
					cache_read_token: 3e-7,
					cache_write_token: 0.00000375,
				},
			},
		},
		"anthropic/claude-bedrock-profile-test": {
			model: "anthropic/claude-bedrock-profile-test",
			cost: {
				default: { prompt_token: 0.000001, completion_token: 0.000002 },
				"amazon-bedrock-claude-on-aws": { prompt_token: 0.000003, completion_token: 0.000004 },
				"amazon-bedrock-global": { prompt_token: 0.000005, completion_token: 0.000006 },
				"amazon-bedrock-us-east-1": { prompt_token: 0.000007, completion_token: 0.000008 },
				anthropic: { prompt_token: 0.000009, completion_token: 0.00001 },
			},
		},
		"anthropic/claude-bedrock-arn-test": {
			model: "anthropic/claude-bedrock-arn-test",
			cost: {
				default: { prompt_token: 0.000011, completion_token: 0.000012 },
				"amazon-bedrock-claude-on-aws": { prompt_token: 0.000013, completion_token: 0.000014 },
				"amazon-bedrock-us-east-1": { prompt_token: 0.000015, completion_token: 0.000016 },
				"amazon-bedrock-us-west-2": { prompt_token: 0.000017, completion_token: 0.000018 },
			},
		},
		"google/gemini-2.5-pro-preview": {
			model: "google/gemini-2.5-pro-preview",
			cost: {
				default: { prompt_token: 0.0000015, completion_token: 0.000012 },
				"google-ai-studio": {
					prompt_token: 0.00000125,
					completion_token: 0.00001,
					cache_read_token: 3.1e-7,
				},
			},
		},
	},
	manualCostsByModel: {
		"gpt-3.5-turbo": {
			model: "gpt-3.5-turbo",
			cost: {
				default: { prompt_token: 0.0000005, completion_token: 0.0000015 },
				openai: { prompt_token: 0.0000005, completion_token: 0.0000015 },
			},
		},
		"claude-2": {
			model: "claude-2",
			cost: {
				default: { prompt_token: 0.000008, completion_token: 0.000024 },
				anthropic: { prompt_token: 0.000008, completion_token: 0.000024 },
			},
		},
		"claude-3-5-sonnet": {
			model: "claude-3-5-sonnet",
			cost: {
				default: {
					prompt_token: 0.000003,
					completion_token: 0.000015,
					cache_read_token: 3e-7,
					cache_write_token: 0.00000375,
				},
			},
		},
		"text-embedding-ada-002": {
			model: "text-embedding-ada-002",
			cost: { default: { prompt_token: 0.0000001, completion_token: 0 } },
		},
		"mistral-7b-instruct-v0.2": {
			model: "mistral-7b-instruct-v0.2",
			cost: {
				default: { prompt_token: 0.0000002, completion_token: 0.0000002 },
				mistral: { prompt_token: 0.0000002, completion_token: 0.0000002 },
			},
		},
		"llama-3-70b-instruct": {
			model: "llama-3-70b-instruct",
			cost: { default: { prompt_token: 0.0000006, completion_token: 0.0000006 } },
		},
	},
}));

describe("service tier pricing", () => {
	it("prices a served flex tier from the openai-flex row", () => {
		// Silently pricing flex at standard rates overstates every flex call 2x.
		const result = findCostFromModel("gpt-5-mini", {
			$ai_provider: "openai",
			$ai_service_tier: "flex",
		});

		expect(result?.cost.provider).toBe("openai-flex");
		expect(result?.cost.cost.prompt_token).toBe(0.000000125);
		expect(result?.cost.cost.web_search).toBe(0.01);
	});

	it("prices a served priority tier from the openai-fast row", () => {
		const result = findCostFromModel("gpt-5-mini", {
			$ai_provider: "openai",
			$ai_service_tier: "priority",
		});

		expect(result?.cost.provider).toBe("openai-fast");
		expect(result?.cost.cost.prompt_token).toBe(0.0000005);
	});

	it("prices a served priority tier from the provider-literal key when the book names it so", () => {
		// Tier-key naming is per-provider; probing only "-fast" here falls back to
		// the standard row and underreports by 44%.
		const result = findCostFromModel("gemini-3-flash-preview", {
			$ai_provider: "gemini",
			$ai_service_tier: "priority",
		});

		expect(result?.cost.provider).toBe("google-ai-studio-priority");
		expect(result?.cost.cost.prompt_token).toBe(0.0000009);
	});

	it("falls back to the standard row, not default, when the tier key is missing", () => {
		// The default key can carry promotional pricing, so a missing tier key
		// must not reach it.
		const result = findCostFromModel("gpt-4", { $ai_provider: "openai", $ai_service_tier: "flex" });

		expect(result?.cost.provider).toBe("openai");
		expect(result?.cost.cost.prompt_token).toBe(0.00003);
	});

	it.each(["auto", "default", undefined, "__proto__", "constructor"])(
		"prices tier %p at standard rates",
		(tier) => {
			const result = findCostFromModel("gpt-5-mini", {
				$ai_provider: "openai",
				$ai_service_tier: tier,
			});

			expect(result?.cost.provider).toBe("openai");
			expect(result?.cost.cost.prompt_token).toBe(0.00000025);
		},
	);

	it("prices an error event by its explicit tier", () => {
		// A flex stream that dies mid-way is still billed at flex for its partial
		// tokens.
		const result = findCostFromModel("gpt-5-mini", {
			$ai_provider: "openai",
			$ai_is_error: true,
			$ai_service_tier: "flex",
		});

		expect(result?.cost.provider).toBe("openai-flex");
	});

	it("never prices from model parameters", () => {
		// Released SDKs wrote the *requested* tier there; a request can be
		// refused, so that key has no served-side provenance.
		const result = findCostFromModel("gpt-5-mini", {
			$ai_provider: "openai",
			$ai_model_parameters: { service_tier: "flex" },
		});

		expect(result?.cost.provider).toBe("openai");
		expect(result?.cost.cost.prompt_token).toBe(0.00000025);
	});
});

describe("findCostFromModel(): exact matching", () => {
	it("finds exact match in primary costs with provider", () => {
		const result = findCostFromModel("gpt-4", { $ai_provider: "openai" });

		expect(result?.cost.model).toBe("openai/gpt-4");
		expect(result?.source).toBe(CostModelSource.OpenRouter);
		expect(result?.cost.cost.prompt_token).toBe(0.00003);
	});

	it("finds exact match in manual costs without provider", () => {
		const result = findCostFromModel("gpt-3.5-turbo", {});

		expect(result?.cost.model).toBe("gpt-3.5-turbo");
		expect(result?.source).toBe(CostModelSource.Manual);
		expect(result?.cost.cost.prompt_token).toBe(0.0000005);
	});

	it("finds manual cost when model has provider prefix", () => {
		const result = findCostFromModel("openai/gpt-3.5-turbo", {});

		expect(result?.cost.model).toBe("gpt-3.5-turbo");
		expect(result?.source).toBe(CostModelSource.Manual);
	});

	it("finds manual cost with provider prefix and provider property", () => {
		const result = findCostFromModel("anthropic/claude-2", { $ai_provider: "openrouter" });

		expect(result?.cost.model).toBe("claude-2");
		expect(result?.source).toBe(CostModelSource.Manual);
		expect(result?.cost.cost.prompt_token).toBe(0.000008);
	});

	it("is case-insensitive for exact matches", () => {
		const result = findCostFromModel("GPT-4", { $ai_provider: "openai" });

		expect(result?.cost.model).toBe("openai/gpt-4");
		expect(result?.source).toBe(CostModelSource.OpenRouter);
	});

	it("matches with uppercase provider", () => {
		const result = findCostFromModel("claude-3-5-sonnet", { $ai_provider: "ANTHROPIC" });

		expect(result?.cost.model).toBe("claude-3-5-sonnet");
		expect(result?.source).toBe(CostModelSource.Manual);
	});

	it("prefers manual costs over primary costs when both exist", () => {
		const result = findCostFromModel("claude-3-5-sonnet", { $ai_provider: "anthropic" });

		expect(result?.cost.model).toBe("claude-3-5-sonnet");
		expect(result?.source).toBe(CostModelSource.Manual);
	});
});

describe("findCostFromModel(): substring matching - known model in input model", () => {
	it("matches when known model is substring of input (gpt-4 in gpt-4-turbo)", () => {
		const result = findCostFromModel("gpt-4-turbo-2024-04-09", { $ai_provider: "openai" });

		expect(result?.cost.model).toBe("openai/gpt-4");
		expect(result?.source).toBe(CostModelSource.OpenRouter);
	});

	it("matches longest known model when multiple match", () => {
		const result = findCostFromModel("gpt-4o-mini-2024-07-18", { $ai_provider: "openai" });

		expect(result?.cost.model).toBe("openai/gpt-4o-mini");
	});

	it("matches anthropic claude variants when punctuation differs", () => {
		const result = findCostFromModel("claude-3-5-sonnet-20241022", { $ai_provider: "anthropic" });

		expect(result?.cost.model).toBe("anthropic/claude-3.5-sonnet");
		expect(result?.cost.provider).toBe("anthropic");
		expect(result?.source).toBe(CostModelSource.OpenRouter);
	});

	it("does not match manual costs by substring", () => {
		expect(findCostFromModel("claude-2.1", {})).toBeUndefined();
	});

	it("requires exact manual match when input extends known model name", () => {
		expect(findCostFromModel("mistral-7b-instruct-v0.2-custom", {})).toBeUndefined();
	});
});

describe("findCostFromModel(): manual reverse substring matching is disabled", () => {
	it("does not match when input is substring of manual model name", () => {
		expect(findCostFromModel("mistral-7b-instruct", {})).toBeUndefined();
	});

	it("does not match llama variant without exact manual name", () => {
		expect(findCostFromModel("llama-3", {})).toBeUndefined();
	});
});

describe("findCostFromModel(): Bedrock inference profiles", () => {
	it.each([
		["us", "bedrock", "amazon-bedrock-us-east-1"],
		["us", "amazon_bedrock", "amazon-bedrock-us-east-1"],
		["global", "bedrock", "amazon-bedrock-global"],
		["global", "amazon_bedrock", "amazon-bedrock-global"],
	])(
		"uses the %s profile and %s provider alias to select %s pricing",
		(profile, provider, expectedProvider) => {
			const result = findCostFromModel(`${profile}.anthropic.claude-bedrock-profile-test`, {
				$ai_provider: provider,
			});

			expect(result?.cost.model).toBe("anthropic/claude-bedrock-profile-test");
			expect(result?.cost.provider).toBe(expectedProvider);
		},
	);

	it("keeps an explicit Bedrock provider authoritative over the model profile", () => {
		const result = findCostFromModel("us.anthropic.claude-bedrock-profile-test", {
			$ai_provider: "amazon-bedrock-global",
		});

		expect(result?.cost.provider).toBe("amazon-bedrock-global");
	});

	it("uses the ARN region to select pricing when a US profile spans multiple regions", () => {
		const result = findCostFromModel(
			"arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.anthropic.claude-bedrock-arn-test",
			{ $ai_provider: "bedrock" },
		);

		expect(result?.cost.model).toBe("anthropic/claude-bedrock-arn-test");
		expect(result?.cost.provider).toBe("amazon-bedrock-us-west-2");
	});

	it.each(["au", "unknown"])(
		"preserves generic Bedrock fallback when the %s profile has no catalog provider",
		(profile) => {
			const result = findCostFromModel(`${profile}.anthropic.claude-bedrock-profile-test`, {
				$ai_provider: "amazon_bedrock",
			});

			expect(result?.cost.provider).toBe("amazon-bedrock-claude-on-aws");
		},
	);

	it("does not infer a Bedrock provider for another provider", () => {
		const result = findCostFromModel("us.anthropic.claude-bedrock-profile-test", {
			$ai_provider: "anthropic",
		});

		expect(result?.cost.provider).toBe("anthropic");
	});
});

describe("findCostFromModel(): gateway provider scenarios", () => {
	it("finds manual cost when model has provider prefix, even with gateway provider", () => {
		const result = findCostFromModel("anthropic/claude-3-5-sonnet", { $ai_provider: "gateway" });

		expect(result?.cost.model).toBe("claude-3-5-sonnet");
		expect(result?.cost.provider).toBe("default");
		expect(result?.source).toBe(CostModelSource.Manual);
	});

	it("falls back to OpenRouter when no manual cost exists for prefixed model", () => {
		const result = findCostFromModel("openai/gpt-4", { $ai_provider: "gateway" });

		expect(result?.cost.model).toBe("openai/gpt-4");
		expect(result?.cost.provider).toBe("default");
		expect(result?.source).toBe(CostModelSource.OpenRouter);
	});

	it("matches model without provider prefix", () => {
		const result = findCostFromModel("claude-3-5-sonnet", { $ai_provider: "anthropic" });

		expect(result?.cost.model).toBe("claude-3-5-sonnet");
		expect(result?.source).toBe(CostModelSource.Manual);
		expect(result?.cost.provider).toBe("default");
	});
});

describe("findCostFromModel(): edge cases", () => {
	it("returns undefined for completely unknown model", () => {
		expect(findCostFromModel("completely-unknown-model-xyz-123", { $ai_provider: "unknown" })).toBe(
			undefined,
		);
	});

	it("handles empty string model name", () => {
		expect(findCostFromModel("", { $ai_provider: "openai" })).toBeUndefined();
	});

	it("handles model name with special characters", () => {
		expect(findCostFromModel("gpt-4@latest", { $ai_provider: "openai" })?.cost.model).toBe(
			"openai/gpt-4",
		);
	});

	it("handles model name with slashes", () => {
		expect(findCostFromModel("models/gpt-4", { $ai_provider: "openai" })?.cost.model).toBe(
			"openai/gpt-4",
		);
	});

	it("throws when properties object is undefined", () => {
		expect(() => findCostFromModel("gpt-3.5-turbo", undefined as unknown as Properties)).toThrow(
			TypeError,
		);
	});

	it("handles properties without provider field", () => {
		expect(findCostFromModel("claude-2", { $ai_model: "claude-2" })?.source).toBe(
			CostModelSource.Manual,
		);
	});

	it("handles null provider", () => {
		expect(findCostFromModel("gpt-3.5-turbo", { $ai_provider: null })?.source).toBe(
			CostModelSource.Manual,
		);
	});
});

describe("findCostFromModel(): cost data completeness", () => {
	it("returns model with cache costs when available", () => {
		const result = findCostFromModel("claude-3-5-sonnet", { $ai_provider: "anthropic" });

		expect(result?.source).toBe(CostModelSource.Manual);
		expect(result?.cost.cost.cache_read_token).toBe(3e-7);
		expect(result?.cost.cost.cache_write_token).toBe(0.00000375);
	});

	it("returns model without cache costs for models that do not support it", () => {
		const result = findCostFromModel("gpt-3.5-turbo", {});

		expect(result?.cost.cost.cache_read_token).toBeUndefined();
		expect(result?.cost.cost.cache_write_token).toBeUndefined();
	});

	it("returns embedding model with zero completion cost", () => {
		expect(findCostFromModel("text-embedding-ada-002", {})?.cost.cost.completion_token).toBe(0);
	});
});

describe("requireSpecialCost()", () => {
	it("returns true for gemini-2.5-pro-preview", () => {
		expect(requireSpecialCost("gemini-2.5-pro-preview")).toBe(true);
	});

	it("returns true for gemini-2.5-pro-preview variants", () => {
		expect(requireSpecialCost("gemini-2.5-pro-preview-0514")).toBe(true);
	});

	it("is case-insensitive", () => {
		expect(requireSpecialCost("GEMINI-2.5-PRO-PREVIEW")).toBe(true);
		expect(requireSpecialCost("Gemini-2.5-Pro-Preview")).toBe(true);
	});

	it("returns false for other gemini models", () => {
		expect(requireSpecialCost("gemini-2.0-flash")).toBe(false);
		expect(requireSpecialCost("gemini-1.5-pro")).toBe(false);
	});

	it("returns false for non-gemini models", () => {
		expect(requireSpecialCost("gpt-4")).toBe(false);
		expect(requireSpecialCost("claude-3-5-sonnet")).toBe(false);
	});

	it("returns false for empty string", () => {
		expect(requireSpecialCost("")).toBe(false);
	});
});

describe("getNewModelName(): gemini-2.5-pro-preview threshold logic", () => {
	it.each<{ description: string; inputTokens: unknown; expected: string }>([
		{
			description: "returns standard model name for input tokens <= 200k",
			inputTokens: 200000,
			expected: "gemini-2.5-pro-preview",
		},
		{
			description: "returns large model name for input tokens > 200k",
			inputTokens: 200001,
			expected: "gemini-2.5-pro-preview:large",
		},
		{
			description: "handles significantly large input tokens",
			inputTokens: 1000000,
			expected: "gemini-2.5-pro-preview:large",
		},
		{
			description: "returns standard model when input tokens is undefined",
			inputTokens: undefined,
			expected: "gemini-2.5-pro-preview",
		},
		{
			description: "returns standard model when input tokens is 0",
			inputTokens: 0,
			expected: "gemini-2.5-pro-preview",
		},
	])("$description", ({ inputTokens, expected }) => {
		expect(getNewModelName("gemini-2.5-pro-preview", inputTokens)).toBe(expected);
	});
});
