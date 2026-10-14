/**
 * PostHog's tests of what a provider's failure says to a person
 * (`products/ai_observability/backend/llm/test/test_errors.py` at
 * 019dfc5109, `TestUserFacingErrorMessage`): all 21 cases. Where PostHog's
 * test passes an SDK's error, here it is the `ProviderHttpError` the
 * adapters make of one, its body as the provider sent it. google-genai's
 * error, whose reason is only in its `message`, is a `ProviderHttpError`
 * without a body here; a plain `Error`'s message is not a provider's reason,
 * as a Python exception has no `message` at all.
 *
 * And plovent's own: every class's copy word for word, which PostHog's
 * tests check only for not being the generic one; and the prefix tables
 * that place a key check's failure on a form field (`error_field_for_message`).
 */

import { describe, expect, it } from "vitest";
import { pythonValueRepr } from "../python.ts";
import { errorFieldForMessage, userFacingErrorMessage } from "./errorcopy.ts";
import {
	AuthenticationError,
	ContextWindowExceededError,
	ModelNotFoundError,
	ModelPermissionError,
	OutputTokenLimitError,
	ProviderConnectionError,
	ProviderHttpError,
	ProviderMismatchError,
	ProviderRequestRejectedError,
	ProviderTimeoutError,
	QuotaExceededError,
	RateLimitError,
	RESPONSE_LIMIT_MESSAGE,
	RetryableRateLimitError,
	StructuredOutputParseError,
	UnsupportedModelError,
	UnsupportedProviderError,
} from "./errors.ts";

const GENERIC_MESSAGE = "The request to the model provider failed. Try again.";

describe("TestUserFacingErrorMessage", () => {
	it.each([
		["ModelNotFoundError", new ModelNotFoundError("gpt-4-turbo")],
		["UnsupportedModelError", new UnsupportedModelError("gpt-99")],
		["UnsupportedProviderError", new UnsupportedProviderError("cohere")],
		["ModelPermissionError with a model", new ModelPermissionError("o3-pro")],
		["ModelPermissionError without one", new ModelPermissionError()],
		["ProviderMismatchError", new ProviderMismatchError("openai", "anthropic")],
		["AuthenticationError", new AuthenticationError("401")],
		["QuotaExceededError", new QuotaExceededError("insufficient_quota")],
		["RateLimitError", new RateLimitError("429")],
		["ContextWindowExceededError", new ContextWindowExceededError("too long")],
		["OutputTokenLimitError", new OutputTokenLimitError("output limit was reached")],
		["ProviderConnectionError", new ProviderConnectionError("reset by peer")],
		["StructuredOutputParseError", new StructuredOutputParseError("bad json")],
	])("test_every_error_in_the_taxonomy_gets_its_own_copy (%s)", (_name, error) => {
		expect(userFacingErrorMessage(error)).not.toBe(GENERIC_MESSAGE);
	});

	it.each([
		["ModelNotFoundError", new ModelNotFoundError("gpt-4-turbo")],
		["UnsupportedModelError", new UnsupportedModelError("gpt-99")],
		["ModelPermissionError", new ModelPermissionError("o3-pro")],
	])("test_copy_about_a_model_names_the_model (%s)", (_name, error) => {
		expect(userFacingErrorMessage(error)).toContain(error.model);
	});

	it("test_unmapped_provider_error_keeps_the_providers_reason", () => {
		// A request the provider refused for a reason of its own: retrying it
		// fails the same way, so its sentence is the one thing left to act on.
		const detail = "Unsupported value: 'temperature' does not support 0.7 with this model.";
		const body = { error: { message: detail } };
		const error = new ProviderHttpError(400, body, `Error code: 400 - ${pythonValueRepr(body)}`);

		const message = userFacingErrorMessage(error);

		expect(message).toContain(detail);
		expect(message).not.toContain("Error code: 400");
	});

	it("test_google_style_error_exposes_its_reason_through_the_message_attribute", () => {
		const error = new ProviderHttpError(
			404,
			null,
			"models/gemini-1.0-pro is not found for API version v1beta",
		);
		expect(userFacingErrorMessage(error)).toContain("models/gemini-1.0-pro is not found");
	});

	it.each([
		["None", null],
		["RuntimeError('boom')", new Error("boom")],
		["ValueError('')", new Error("")],
	])(
		"test_error_with_no_readable_reason_falls_back_to_the_generic_message (%s)",
		(_name, error) => {
			expect(userFacingErrorMessage(error)).toBe(GENERIC_MESSAGE);
		},
	);
});

describe("user_facing_error_message, word for word", () => {
	it.each([
		[
			new ModelNotFoundError("gpt-4-turbo"),
			"Model 'gpt-4-turbo' is not available. Pick a different model and try again.",
		],
		[
			new UnsupportedModelError("gpt-99"),
			"Model 'gpt-99' is not supported. Pick a different model and try again.",
		],
		[
			new ModelPermissionError("o3-pro"),
			"Your API key does not have access to 'o3-pro'. Pick a different model, or use a key with access to it.",
		],
		[
			new ModelPermissionError(),
			"Your API key does not have access to this model. Pick a different model, or use a key with access to it.",
		],
		[
			new AuthenticationError("401"),
			"Your provider API key was rejected. Check the key in AI observability settings.",
		],
		[
			new QuotaExceededError("insufficient_quota"),
			"Your provider API key is out of quota. Check your billing with the provider, then try again.",
		],
		[
			new RateLimitError("429"),
			"The provider is rate limiting this key. Wait a moment, then try again.",
		],
		[
			new RetryableRateLimitError("429", "5"),
			"The provider is rate limiting this key. Wait a moment, then try again.",
		],
		[
			new ContextWindowExceededError("too long"),
			"This conversation is too long for the model's context window. Shorten it, then try again.",
		],
		[
			new OutputTokenLimitError("cut off"),
			"The model ran out of room before it finished its reply. Ask for a shorter answer, then try again.",
		],
		[new ProviderTimeoutError(60), new ProviderTimeoutError(60).message],
		[new ProviderRequestRejectedError(RESPONSE_LIMIT_MESSAGE), RESPONSE_LIMIT_MESSAGE],
		[
			new ProviderConnectionError("reset by peer"),
			"Could not reach the model provider. Try again.",
		],
		[
			new StructuredOutputParseError("bad json"),
			"The model returned a response we could not read. Try again.",
		],
		[
			new UnsupportedProviderError("cohere"),
			"Provider 'cohere' is not supported. Pick a model from another provider.",
		],
		[
			new ProviderMismatchError("openai", "anthropic"),
			"This key is for openai, but the request asks for anthropic. Pick a model from the key's provider, or switch keys.",
		],
		[
			new ProviderHttpError(400, { error: "Bad things" }, "Error code: 400"),
			"The model provider rejected this request: Bad things",
		],
	])("%s", (error, copy) => {
		expect(userFacingErrorMessage(error)).toBe(copy);
	});
});

describe("error_field_for_message", () => {
	const table = [
		["Base URL", "base_url"],
		["Base URL is required", "never"],
		["Invalid API key", "api_key"],
	] as const;

	it.each([
		["the first matching prefix", "Base URL is required", "base_url"],
		["a prefix, not a word inside", "The Base URL", null],
		["another row", "Invalid API key", "api_key"],
		["no row", "Rate limited, please try again later", null],
		["an empty message", "", null],
		["no message", null, null],
	])("finds %s", (_name, message, field) => {
		expect(errorFieldForMessage(table, message)).toBe(field);
	});
});
