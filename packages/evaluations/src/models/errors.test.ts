/**
 * PostHog's tests of its LLM error taxonomy
 * (`products/ai_observability/backend/llm/test/test_errors.py` at
 * 019dfc5109): `TestLLMErrors` and `TestErrorHierarchy`, all 26 cases. The
 * file's third class, the copy each error is shown with, is
 * `errorcopy.test.ts`'s. Python's `str(error)` is the error's `message`
 * here.
 */

import { describe, expect, it } from "vitest";
import {
	AuthenticationError,
	LlmError,
	ModelNotFoundError,
	ModelPermissionError,
	ProviderMismatchError,
	QuotaExceededError,
	RateLimitError,
	UnsupportedModelError,
	UnsupportedProviderError,
} from "./errors.ts";

describe("TestLLMErrors", () => {
	it("test_llm_error_is_exception", () => {
		const error = new LlmError("test error");
		expect(error).toBeInstanceOf(Error);
		expect(error.message).toBe("test error");
	});

	it("test_unsupported_model_error", () => {
		const error = new UnsupportedModelError("gpt-99");
		expect(error.model).toBe("gpt-99");
		expect(error.message).toContain("gpt-99");
		expect(error).toBeInstanceOf(LlmError);
	});

	it("test_unsupported_provider_error", () => {
		const error = new UnsupportedProviderError("unknown_provider");
		expect(error.provider).toBe("unknown_provider");
		expect(error.message).toContain("unknown_provider");
		expect(error).toBeInstanceOf(LlmError);
	});

	it("test_authentication_error", () => {
		const error = new AuthenticationError("Invalid API key");
		expect(error.message).toContain("Invalid API key");
		expect(error).toBeInstanceOf(LlmError);
	});

	it("test_rate_limit_error", () => {
		expect(new RateLimitError("Too many requests")).toBeInstanceOf(LlmError);
	});

	it("test_quota_exceeded_error", () => {
		expect(new QuotaExceededError("Quota exceeded")).toBeInstanceOf(LlmError);
	});

	it("test_provider_mismatch_error", () => {
		const error = new ProviderMismatchError("openai", "anthropic");
		expect(error.keyProvider).toBe("openai");
		expect(error.requestProvider).toBe("anthropic");
		expect(error.message).toContain("openai");
		expect(error.message).toContain("anthropic");
		expect(error).toBeInstanceOf(LlmError);
	});

	it("test_model_not_found_error", () => {
		const error = new ModelNotFoundError("gpt-99");
		expect(error.model).toBe("gpt-99");
		expect(error.message).toContain("gpt-99");
		expect(error.message.toLowerCase()).toContain("not found");
		expect(error).toBeInstanceOf(LlmError);
	});

	it("test_model_permission_error_with_model", () => {
		const error = new ModelPermissionError("gpt-4o");
		expect(error.model).toBe("gpt-4o");
		expect(error.message).toContain("gpt-4o");
		expect(error.message.toLowerCase()).toContain("access");
		expect(error).toBeInstanceOf(LlmError);
	});

	it("test_model_permission_error_without_model", () => {
		const error = new ModelPermissionError();
		expect(error.model).toBeNull();
		expect(error.message.toLowerCase()).toContain("access");
		expect(error).toBeInstanceOf(LlmError);
	});
});

const EVERY_ERROR: [name: string, make: () => Error][] = [
	["UnsupportedModelError", () => new UnsupportedModelError("test")],
	["UnsupportedProviderError", () => new UnsupportedProviderError("test")],
	["AuthenticationError", () => new AuthenticationError("test")],
	["RateLimitError", () => new RateLimitError("test")],
	["QuotaExceededError", () => new QuotaExceededError("test")],
	["ProviderMismatchError", () => new ProviderMismatchError("a", "b")],
	["ModelNotFoundError", () => new ModelNotFoundError("test")],
	["ModelPermissionError", () => new ModelPermissionError("test")],
];

describe("TestErrorHierarchy", () => {
	it.each(EVERY_ERROR)("test_all_errors_inherit_from_llm_error (%s)", (_name, make) => {
		const error = make();
		expect(error).toBeInstanceOf(LlmError);
		expect(error).toBeInstanceOf(Error);
	});

	it.each(EVERY_ERROR)("test_errors_can_be_caught_as_llm_error (%s)", (_name, make) => {
		let caught = false;
		try {
			throw make();
		} catch (error) {
			caught = error instanceof LlmError;
		}
		expect(caught).toBe(true);
	});
});
