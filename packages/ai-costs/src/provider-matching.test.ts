/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/costs/provider-matching.test.ts. Each `it`
 * names the test it ports; its per-alias cases are folded into one table, since
 * they assert one mapping each.
 */

import { describe, expect, it } from "vitest";
import {
	normalizeProviderKey,
	resolveModelCostForProvider,
	resolveProviderAliases,
} from "./provider-matching.ts";
import type { ModelCostByProvider } from "./providers/types.ts";

const createMockCosts = (
	providers: Record<string, { prompt_token: number; completion_token: number }>,
): ModelCostByProvider => providers as ModelCostByProvider;

describe("normalizeProviderKey()", () => {
	it("lowercases provider names", () => {
		expect(normalizeProviderKey("OpenAI")).toBe("openai");
	});

	it("replaces non-alphanumeric characters with hyphens", () => {
		expect(normalizeProviderKey("google_ai_studio")).toBe("google-ai-studio");
		expect(normalizeProviderKey("amazon bedrock")).toBe("amazon-bedrock");
	});

	it("removes leading and trailing hyphens", () => {
		expect(normalizeProviderKey("_openai_")).toBe("openai");
	});

	it("handles already normalized keys", () => {
		expect(normalizeProviderKey("google-vertex")).toBe("google-vertex");
	});
});

describe("resolveProviderAliases()", () => {
	it.each([
		// Anthropic.
		["claude", "anthropic"],
		["anthropic-claude", "anthropic"],
		["CLAUDE", "anthropic"],
		// OpenAI.
		["oai", "openai"],
		["openai-api", "openai"],
		["open-ai", "openai"],
		// Google.
		["google", "google-ai-studio"],
		["gemini", "google-ai-studio"],
		["google-gemini", "google-ai-studio"],
		["google-ai", "google-ai-studio"],
		["vertex", "google-vertex"],
		["vertex-ai", "google-vertex"],
		["vertex-us", "google-vertex-us"],
		["vertex-europe", "google-vertex-europe"],
		["vertex-global", "google-vertex-global"],
		// xAI.
		["grok", "xai"],
		["x-ai", "xai"],
		["grok-fast", "xai"],
		["xai-turbo", "xai"],
		// OpenRouter is the catalog itself, so it means "the default row".
		["openrouter", "default"],
		["or", "default"],
		// The rest.
		["amazon", "amazon-bedrock"],
		["aws", "amazon-bedrock"],
		["bedrock", "amazon-bedrock"],
		["aws-bedrock", "amazon-bedrock"],
		["azure-openai", "azure"],
		["azure-ai", "azure"],
		["cohere-ai", "cohere"],
		["mistralai", "mistral"],
		["mistral-ai", "mistral"],
		["deep-seek", "deepseek"],
		["fireworks-ai", "fireworks"],
		["groq-cloud", "groq"],
		["perplexity-ai", "perplexity"],
		["pplx", "perplexity"],
		["cloudflare-workers", "cloudflare"],
		["cf-workers", "cloudflare"],
	])('resolves "%s" to "%s"', (provider, expected) => {
		expect(resolveProviderAliases(provider)).toBe(expected);
	});

	it("returns the normalized provider when no alias is found", () => {
		expect(resolveProviderAliases("some-new-provider")).toBe("some-new-provider");
	});

	it("normalizes unknown providers", () => {
		expect(resolveProviderAliases("Some_New_Provider")).toBe("some-new-provider");
	});

	it.each([
		["matches aliases regardless of casing", "OpenAI-API", "openai"],
		["matches aliases with different separators", "open_ai", "openai"],
	])("%s", (_description, provider, expected) => {
		expect(resolveProviderAliases(provider)).toBe(expected);
	});
});

describe("resolveModelCostForProvider(): alias resolution", () => {
	it("resolves provider using aliases", () => {
		const costs = createMockCosts({
			anthropic: { prompt_token: 0.000003, completion_token: 0.000015 },
			default: { prompt_token: 0.000004, completion_token: 0.000018 },
		});

		const result = resolveModelCostForProvider(costs, "claude", "claude-3-5-sonnet");

		expect(result?.provider).toBe("anthropic");
		expect(result?.model).toBe("claude-3-5-sonnet");
		expect(result?.cost.prompt_token).toBe(0.000003);
	});

	it('resolves openai using "oai" alias', () => {
		const costs = createMockCosts({
			openai: { prompt_token: 0.00003, completion_token: 0.00006 },
			default: { prompt_token: 0.00004, completion_token: 0.00008 },
		});

		const result = resolveModelCostForProvider(costs, "oai", "gpt-4");

		expect(result?.provider).toBe("openai");
		expect(result?.cost.prompt_token).toBe(0.00003);
	});

	it('resolves google using "gemini" alias', () => {
		const costs = createMockCosts({
			"google-ai-studio": { prompt_token: 0.0000001, completion_token: 0.0000004 },
			default: { prompt_token: 0.0000002, completion_token: 0.0000008 },
		});

		expect(resolveModelCostForProvider(costs, "gemini", "gemini-2.0-flash")?.provider).toBe(
			"google-ai-studio",
		);
	});

	it("resolves openrouter to default", () => {
		const costs = createMockCosts({
			anthropic: { prompt_token: 0.000003, completion_token: 0.000015 },
			default: { prompt_token: 0.000004, completion_token: 0.000018 },
		});

		const result = resolveModelCostForProvider(costs, "openrouter", "claude-3-5-sonnet");

		expect(result?.provider).toBe("default");
		expect(result?.cost.prompt_token).toBe(0.000004);
	});
});

describe("resolveModelCostForProvider(): exact and partial matching", () => {
	it("matches exact provider key without aliases", () => {
		const costs = createMockCosts({
			fireworks: { prompt_token: 0.0000002, completion_token: 0.0000002 },
			default: { prompt_token: 0.0000003, completion_token: 0.0000003 },
		});

		expect(resolveModelCostForProvider(costs, "fireworks", "llama-3-8b")?.provider).toBe(
			"fireworks",
		);
	});

	it("matches with case normalization", () => {
		const costs = createMockCosts({ openai: { prompt_token: 0.00003, completion_token: 0.00006 } });

		expect(resolveModelCostForProvider(costs, "OpenAI", "gpt-4")?.provider).toBe("openai");
	});

	it("matches partial provider keys", () => {
		const costs = createMockCosts({
			"deepinfra-fp8": { prompt_token: 0.0000001, completion_token: 0.0000002 },
			default: { prompt_token: 0.0000004, completion_token: 0.0000008 },
		});

		expect(resolveModelCostForProvider(costs, "deepinfra", "llama-3-70b")?.provider).toMatch(
			/deepinfra/,
		);
	});

	it("finds first partial match when multiple providers contain the search string", () => {
		const costs = createMockCosts({
			"openai-turbo": { prompt_token: 0.00001, completion_token: 0.00002 },
			"openai-standard": { prompt_token: 0.00003, completion_token: 0.00004 },
			"openai-fast": { prompt_token: 0.00005, completion_token: 0.00006 },
		});

		expect(resolveModelCostForProvider(costs, "openai", "gpt-4")?.provider).toMatch(/openai/);
	});

	it("partial match is case insensitive", () => {
		const costs = createMockCosts({
			"deepinfra-turbo": { prompt_token: 0.00001, completion_token: 0.00002 },
		});

		expect(resolveModelCostForProvider(costs, "DeepInfra", "llama-3")?.provider).toBe(
			"deepinfra-turbo",
		);
	});

	it("partial matches against the canonical alias key, not just the raw provider name", () => {
		const costs = createMockCosts({
			default: { prompt_token: 0.000001, completion_token: 0.00001 },
			"google-ai-studio-global": { prompt_token: 0.000002, completion_token: 0.000012 },
			"google-vertex-global": { prompt_token: 0.000003, completion_token: 0.000014 },
		});

		const result = resolveModelCostForProvider(costs, "gemini", "gemini-3-pro-image-preview");

		expect(result?.provider).toBe("google-ai-studio-global");
		expect(result?.cost.prompt_token).toBe(0.000002);
		expect(result?.cost.completion_token).toBe(0.000012);
	});
});

describe("resolveModelCostForProvider(): fallback behavior", () => {
	it("falls back to default when provider is not found", () => {
		const costs = createMockCosts({
			openai: { prompt_token: 0.00003, completion_token: 0.00006 },
			default: { prompt_token: 0.00004, completion_token: 0.00008 },
		});

		const result = resolveModelCostForProvider(costs, "unknown-provider", "some-model");

		expect(result?.provider).toBe("default");
		expect(result?.cost.prompt_token).toBe(0.00004);
	});

	it("falls back to default when no provider is specified", () => {
		const costs = createMockCosts({
			openai: { prompt_token: 0.00003, completion_token: 0.00006 },
			default: { prompt_token: 0.00004, completion_token: 0.00008 },
		});

		expect(resolveModelCostForProvider(costs, undefined, "some-model")?.provider).toBe("default");
	});

	it("falls back to first available cost when no default exists", () => {
		const costs = createMockCosts({ openai: { prompt_token: 0.00003, completion_token: 0.00006 } });

		expect(resolveModelCostForProvider(costs, undefined, "gpt-4")?.provider).toBe("openai");
	});

	it("returns undefined when cost model is empty", () => {
		expect(resolveModelCostForProvider(createMockCosts({}), "openai", "gpt-4")).toBeUndefined();
	});

	it("handles null provider costs", () => {
		expect(
			resolveModelCostForProvider(null as unknown as ModelCostByProvider, "openai", "gpt-4"),
		).toBeUndefined();
	});

	it("handles empty string provider", () => {
		const costs = createMockCosts({
			openai: { prompt_token: 0.00003, completion_token: 0.00006 },
			default: { prompt_token: 0.00004, completion_token: 0.00008 },
		});

		expect(resolveModelCostForProvider(costs, "", "some-model")?.provider).toBe("default");
	});

	it("includes the correct model name in the result", () => {
		const costs = createMockCosts({ openai: { prompt_token: 0.00003, completion_token: 0.00006 } });

		expect(resolveModelCostForProvider(costs, "openai", "gpt-4-turbo")?.model).toBe("gpt-4-turbo");
	});
});

describe("resolveModelCostForProvider(): candidate iteration order", () => {
	it("tries normalized provider first", () => {
		const costs = createMockCosts({
			"custom-provider": { prompt_token: 0.00001, completion_token: 0.00002 },
			Custom_Provider: { prompt_token: 0.00003, completion_token: 0.00004 },
		});

		expect(resolveModelCostForProvider(costs, "Custom_Provider", "some-model")?.provider).toBe(
			"custom-provider",
		);
	});

	it("falls back to lowercase if normalized not found", () => {
		const costs = createMockCosts({
			customProvider: { prompt_token: 0.00001, completion_token: 0.00002 },
		});

		expect(resolveModelCostForProvider(costs, "CustomProvider", "some-model")?.provider).toBe(
			"customProvider",
		);
	});

	it("uses original casing as last resort before partial matching", () => {
		const costs = createMockCosts({
			CustomProvider: { prompt_token: 0.00001, completion_token: 0.00002 },
		});

		expect(resolveModelCostForProvider(costs, "CustomProvider", "some-model")?.provider).toBe(
			"CustomProvider",
		);
	});
});
