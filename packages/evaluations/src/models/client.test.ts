/**
 * PostHog's tests of its unified LLM client
 * (`products/ai_observability/backend/llm/test/test_client.py` at
 * 019dfc5109): 20 of its 25 cases, and none of `test_config.py`'s 2.
 *
 * - Left out: `TestClientInitialization` (3), the analytics context
 *   PostHog's telemetry rides on; `test_config.py` (2) and the two
 *   `TestEffectiveCredentials` cases about a `ProviderConfig`, the override
 *   PostHog's playground runs its own keys with, which plovent has not.
 * - The adapters keep no state here: where PostHog builds Azure's and an
 *   OpenAI-compatible adapter from a key's `encrypted_config` and checks the
 *   adapter's attributes, the same configuration comes with each call, and
 *   the request it makes is checked.
 * - PostHog's Together AI, Fireworks, MiniMax and Zeabur providers are
 *   OpenAI-compatible keys with their base URLs here, so their names have
 *   no adapter of their own.
 * - A call without a key is refused with a `ProviderConfigurationError`:
 *   there is no PostHog-funded key to fall back on.
 *
 * And plovent's own: the eight providers' adapters, the models an
 * evaluation runs when it names none (Workers AI's among them), and the
 * key checks and model lists the client hands to each provider.
 */

import { describe, expect, it } from "vitest";
import {
	adapterOf,
	assertProviderMatch,
	complete,
	DEFAULT_MODEL_BY_PROVIDER,
	listModels,
	recommendedModels,
	validateKey,
} from "./client.ts";
import {
	ProviderConfigurationError,
	ProviderMismatchError,
	UnsupportedProviderError,
} from "./errors.ts";
import { chatCompletion, jsonResponse, stubTransport } from "./fetch.fixture.ts";
import { OPENAI_CONFIG } from "./openai.ts";
import { DISALLOWED_BASE_URL_MESSAGE, KNOWN_COMPATIBLE_BASE_URLS } from "./openai-compatible.ts";
import type { ChatRequest } from "./types.ts";

const chat = (provider: ChatRequest["provider"], model: string): ChatRequest => ({
	provider,
	model,
	system: null,
	messages: [{ role: "user", content: "hi" }],
});

async function thrown(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("The call did not fail");
}

describe("TestProviderRouting", () => {
	it.each(["openai", "anthropic", "gemini", "openrouter"])(
		"test_get_provider_returns_correct_adapter (%s)",
		(provider) => {
			expect(adapterOf(provider).name).toBe(provider);
		},
	);

	it.each(["together_ai", "fireworks", "minimax", "zeabur"])(
		"test_get_provider_returns_correct_adapter (%s, an OpenAI-compatible base URL here)",
		(provider) => {
			expect(() => adapterOf(provider)).toThrow(UnsupportedProviderError);
			expect(KNOWN_COMPATIBLE_BASE_URLS).toHaveProperty(provider);
			expect(adapterOf("openai_compatible").name).toBe("openai_compatible");
		},
	);

	it("test_get_provider_raises_for_unsupported", () => {
		let error: unknown;
		try {
			adapterOf("unsupported");
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(UnsupportedProviderError);
		expect((error as Error).message).toContain("unsupported");
	});

	it("test_get_provider_azure_openai_reads_encrypted_config", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		await complete(
			chat("azure_openai", "my-deploy"),
			{
				api_key: "irrelevant",
				azure_endpoint: "https://contoso.openai.azure.com/",
				api_version: "2025-01-01",
			},
			transport,
			"azure_openai",
		);
		expect(sent[0]?.url).toBe(
			"https://contoso.openai.azure.com/openai/deployments/my-deploy/chat/completions?api-version=2025-01-01",
		);
	});

	it("test_get_provider_azure_openai_without_provider_key_uses_defaults", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		await complete(
			chat("azure_openai", "my-deploy"),
			{ api_key: "irrelevant", azure_endpoint: "https://contoso.openai.azure.com/" },
			transport,
		);
		expect(new URL(sent[0]?.url ?? "").searchParams.get("api-version")).toBe("2024-10-21");
		const error = await thrown(
			complete(chat("azure_openai", "my-deploy"), { api_key: "irrelevant" }, transport),
		);
		expect(error).toBeInstanceOf(ProviderConfigurationError);
	});

	it("test_get_provider_openai_compatible_reads_encrypted_config", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		await complete(
			chat("openai_compatible", "qwen3-max"),
			{ api_key: "irrelevant", base_url: "https://api.example.com/v1" },
			transport,
		);
		expect(sent[0]?.url).toBe("https://api.example.com/v1/chat/completions");
	});

	it("test_get_provider_openai_compatible_without_provider_key_has_no_base_url", async () => {
		const { transport, sent } = stubTransport([]);
		const error = await thrown(
			complete(chat("openai_compatible", "qwen3-max"), { api_key: "irrelevant" }, transport),
		);
		expect(error).toBeInstanceOf(ProviderConfigurationError);
		expect((error as Error).message).toBe(DISALLOWED_BASE_URL_MESSAGE);
		expect(sent).toEqual([]);
	});
});

describe("TestProviderMismatchValidation", () => {
	it("test_provider_mismatch_raises_error", async () => {
		const { transport, sent } = stubTransport([]);
		const error = await thrown(
			complete(
				chat("anthropic", "claude-sonnet-4-5"),
				{ api_key: "test-key" },
				transport,
				"openai",
			),
		);
		expect(error).toBeInstanceOf(ProviderMismatchError);
		expect((error as Error).message).toContain("openai");
		expect((error as Error).message).toContain("anthropic");
		// The key went nowhere.
		expect(sent).toEqual([]);
	});

	it("test_matching_provider_does_not_raise", async () => {
		expect(() => assertProviderMatch("openai", "openai")).not.toThrow();
		const { transport } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		const response = await complete(
			chat("openai", "gpt-5-mini"),
			{ api_key: "sk-test" },
			transport,
			"openai",
		);
		expect(response.content).toBe("hi");
	});

	it("test_no_provider_key_allows_any_provider", () => {
		for (const provider of [
			"openai",
			"anthropic",
			"gemini",
			"together_ai",
			"openrouter",
			"fireworks",
			"minimax",
			"zeabur",
		]) {
			expect(() => assertProviderMatch(undefined, provider)).not.toThrow();
			expect(() => assertProviderMatch(null, provider)).not.toThrow();
		}
	});
});

describe("TestApiKeyExtraction", () => {
	it("test_get_api_key_with_provider_key", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		await complete(chat("openai", "gpt-5-mini"), { api_key: "sk-secret-key" }, transport, "openai");
		expect(sent[0]?.headers.authorization).toBe("Bearer sk-secret-key");
	});

	it("test_get_api_key_without_provider_key", async () => {
		const { transport, sent } = stubTransport([]);
		const error = await thrown(complete(chat("openai", "gpt-5-mini"), null, transport));
		expect(error).toBeInstanceOf(ProviderConfigurationError);
		expect(sent).toEqual([]);
	});
});

describe("TestEffectiveCredentials", () => {
	it("test_credentials_from_provider_key_when_no_config", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		await complete(chat("openai", "gpt-5-mini"), { api_key: "provider-key" }, transport, "openai");
		expect(sent[0]?.url).toBe("https://api.openai.com/v1/chat/completions");
		expect(sent[0]?.headers.authorization).toBe("Bearer provider-key");
	});

	it("test_no_credentials_when_neither_config_nor_provider_key", async () => {
		const { transport, sent } = stubTransport([]);
		await expect(complete(chat("openrouter", "openai/gpt-4o"), null, transport)).rejects.toThrow();
		// Only OpenRouter's catalogue, read on any failure; no key went anywhere.
		expect(sent.every(({ headers }) => !("authorization" in headers))).toBe(true);
	});
});

describe("the eight providers", () => {
	it.each([
		"openai",
		"anthropic",
		"gemini",
		"azure_openai",
		"openrouter",
		"openai_compatible",
		"workers_ai",
		"ai_gateway",
	])("routes %s to its adapter", (provider) => {
		expect(adapterOf(provider).name).toBe(provider);
	});

	it.each(["constructor", "__proto__", "toString", "", "OpenAI", "system_one"])(
		"has no adapter named %j",
		(provider) => {
			expect(() => adapterOf(provider)).toThrow(UnsupportedProviderError);
		},
	);

	it("checks the key's provider before its name", async () => {
		// A key of one provider is never sent for another, whatever the other is.
		const error = await thrown(
			complete(chat("openai", "x"), { api_key: "k" }, stubTransport([]).transport, "anthropic"),
		);
		expect(error).toBeInstanceOf(ProviderMismatchError);
		const unsupported = await thrown(
			complete(
				{ ...chat("openai", "x"), provider: "cohere" as "openai" },
				null,
				stubTransport([]).transport,
			),
		);
		expect(unsupported).toBeInstanceOf(UnsupportedProviderError);
		const both = await thrown(
			complete(
				{ ...chat("openai", "x"), provider: "cohere" as "openai" },
				{ api_key: "k" },
				stubTransport([]).transport,
				"openai",
			),
		);
		expect(both).toBeInstanceOf(ProviderMismatchError);
	});
});

describe("DEFAULT_MODEL_BY_PROVIDER", () => {
	it("names PostHog's three defaults and Workers AI's", () => {
		expect(DEFAULT_MODEL_BY_PROVIDER).toEqual({
			openai: "gpt-5-mini",
			anthropic: "claude-haiku-4-5",
			gemini: "gemini-2.5-flash",
			workers_ai: "@cf/google/gemma-4-26b-a4b-it",
		});
	});
});

describe("Client.validate_key, list_models, recommended_models", () => {
	it("hands a key check to its provider", async () => {
		const { transport, sent } = stubTransport([]);
		expect(await validateKey("openai", "pk-123", {}, transport)).toEqual([
			"invalid",
			"Invalid key format (should start with 'sk-' or 'sk-proj-')",
		]);
		expect(await validateKey("openai_compatible", "k", {}, transport)).toEqual([
			"invalid",
			"Base URL is required",
		]);
		expect(sent).toEqual([]);
	});

	it("hands a model list to its provider", async () => {
		const { transport } = stubTransport([]);
		expect(await listModels("openai", null, {}, transport)).toEqual(OPENAI_CONFIG.SUPPORTED_MODELS);
		expect(await listModels("azure_openai", null, {}, transport)).toEqual([]);
	});

	it("answers a provider's curated models", () => {
		expect(recommendedModels("openai")).toEqual(new Set(OPENAI_CONFIG.SUPPORTED_MODELS));
		expect(recommendedModels("openrouter")).toEqual(new Set());
	});

	it("refuses a provider with no adapter", async () => {
		await expect(validateKey("cohere", "k", {}, stubTransport([]).transport)).rejects.toThrow(
			UnsupportedProviderError,
		);
		expect(() => recommendedModels("cohere")).toThrow(UnsupportedProviderError);
	});
});
