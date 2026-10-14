/**
 * The rules a provider key meets before any provider sees it, held to the
 * rows of PostHog's API tests that pin them
 * (`products/ai_observability/backend/api/test/test_provider_keys.py` at
 * 019dfc5109): the mask a key is shown with
 * (`test_can_retrieve_single_provider_key`, `posthog/models/utils.py`'s
 * `mask_key_value`), the formats refused before a live check
 * (`test_invalid_api_key_format_rejected`,
 * `test_zeabur_key_rejects_invalid_format`, and the providers whose keys
 * `…_accepts_any_format`), and the field a live check's failure lands on
 * (`_validation_error_field`). Those tests run through PostHog's API, which
 * the API's port runs through plovent's; here are the rules alone, so they
 * are counted there.
 *
 * Where plovent differs: Zeabur AI Hub is an OpenAI-compatible key at
 * Zeabur's base URL, so its format is checked by that base URL.
 */

import { describe, expect, it } from "vitest";
import { keyPrefixError, maskKeyValue, validationErrorField } from "./keys.ts";
import { KNOWN_COMPATIBLE_BASE_URLS } from "./openai-compatible.ts";

describe("mask_key_value", () => {
	it.each([
		["long_key", "sk-test-key-12345", "sk-t...2345"],
		["short_key", "sk-short-key", "********"],
		["fifteen characters", "sk-123456789012", "********"],
		["sixteen characters", "sk-1234567890123", "sk-1...0123"],
		["characters past one code unit, counted as one each", "sk-𝔸𝔸𝔸𝔸𝔸𝔸𝔸𝔸𝔸𝔸𝔸𝔸𝔸", "sk-𝔸...𝔸𝔸𝔸𝔸"],
	])("masks a %s", (_name, key, masked) => {
		expect(maskKeyValue(key)).toBe(masked);
	});
});

describe("validate_api_key", () => {
	it.each([
		[
			"openai",
			"invalid-key",
			null,
			"Invalid OpenAI API key format. Key should start with 'sk-' or 'sk-proj-'.",
		],
		["openai", "sk-test-key-12345", null, null],
		["openai", "sk-proj-abc", null, null],
		[
			"anthropic",
			"sk-test-key",
			null,
			"Invalid Anthropic API key format. Key should start with 'sk-ant-'.",
		],
		["anthropic", "sk-ant-api03-abc", null, null],
		[
			"openai_compatible",
			"no-prefix-key",
			KNOWN_COMPATIBLE_BASE_URLS.zeabur,
			"Invalid Zeabur AI Hub API key format. Key should start with 'sk-'.",
		],
		["openai_compatible", "sk-zeabur-test-key-12345", KNOWN_COMPATIBLE_BASE_URLS.zeabur, null],
		[
			"openai_compatible",
			"no-prefix-key",
			"https://sfo1.aihub.zeabur.ai/",
			"Invalid Zeabur AI Hub API key format. Key should start with 'sk-'.",
		],
		["openai_compatible", "any-format-key", KNOWN_COMPATIBLE_BASE_URLS.fireworks, null],
		["openai_compatible", "any-format-key", KNOWN_COMPATIBLE_BASE_URLS.together_ai, null],
		["openai_compatible", "any-format-key", KNOWN_COMPATIBLE_BASE_URLS.minimax, null],
		["openai_compatible", "any-format-key", "https://api.example.com/v1", null],
		["openai_compatible", "any-format-key", null, null],
		["openrouter", "any-format-key", null, null],
		["gemini", "any-format-key", null, null],
		["azure_openai", "any-format-key", null, null],
	])("%s key %s at %s: %s", (provider, key, baseUrl, error) => {
		expect(keyPrefixError(provider, key, baseUrl)).toBe(error);
	});
});

describe("_validation_error_field", () => {
	it.each([
		["azure_openai", "Azure endpoint not found — check the URL", "azure_endpoint"],
		["azure_openai", "Invalid API key", "api_key"],
		["azure_openai", "Rate limited, please try again later", null],
		["openai_compatible", "Could not connect to the endpoint", "base_url"],
		["openai_compatible", "Invalid API key", "api_key"],
		["openai", "Invalid API key", null],
		["anthropic", "Could not connect to the endpoint", null],
		["azure_openai", null, null],
	])("%s: %s", (provider, message, field) => {
		expect(validationErrorField(provider, message)).toBe(field);
	});
});
