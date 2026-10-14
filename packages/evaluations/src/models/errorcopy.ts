/**
 * What a model provider's failure says to a person, and which form field a
 * key check's failure belongs to: the part of PostHog's LLM error module
 * (products/ai_observability/backend/llm/errors.py at 019dfc5109) that is
 * not the taxonomy itself, which is `errors.ts`. `stream_error_chunk` is
 * left out: nothing here streams.
 */

import {
	AuthenticationError,
	ContextWindowExceededError,
	ModelNotFoundError,
	ModelPermissionError,
	OutputTokenLimitError,
	ProviderConnectionError,
	ProviderMismatchError,
	ProviderRequestRejectedError,
	ProviderTimeoutError,
	providerErrorDetail,
	QuotaExceededError,
	RateLimitError,
	StructuredOutputParseError,
	UnsupportedModelError,
	UnsupportedProviderError,
} from "./errors.ts";

/**
 * A provider failure as copy someone can act on (`user_facing_error_message`).
 * Each class in the taxonomy says what to do next. A failure with no class
 * keeps the provider's own sentence, because most of those are requests the
 * provider refused for a reason of their own, such as an unsupported
 * parameter, where "try again" cannot work and the provider's reason is the
 * only thing to act on.
 */
export function userFacingErrorMessage(error: unknown): string {
	if (error instanceof ModelNotFoundError)
		return `Model '${error.model}' is not available. Pick a different model and try again.`;
	if (error instanceof UnsupportedModelError)
		return `Model '${error.model}' is not supported. Pick a different model and try again.`;
	if (error instanceof ModelPermissionError) {
		if (error.model)
			return `Your API key does not have access to '${error.model}'. Pick a different model, or use a key with access to it.`;
		return "Your API key does not have access to this model. Pick a different model, or use a key with access to it.";
	}
	if (error instanceof AuthenticationError)
		return "Your provider API key was rejected. Check the key in AI observability settings.";
	if (error instanceof QuotaExceededError)
		return "Your provider API key is out of quota. Check your billing with the provider, then try again.";
	if (error instanceof RateLimitError)
		return "The provider is rate limiting this key. Wait a moment, then try again.";
	if (error instanceof ContextWindowExceededError)
		return "This conversation is too long for the model's context window. Shorten it, then try again.";
	if (error instanceof OutputTokenLimitError)
		return "The model ran out of room before it finished its reply. Ask for a shorter answer, then try again.";
	// These two already say what to do, in words written for the person reading them.
	if (error instanceof ProviderTimeoutError || error instanceof ProviderRequestRejectedError)
		return error.message;
	if (error instanceof ProviderConnectionError)
		return "Could not reach the model provider. Try again.";
	if (error instanceof StructuredOutputParseError)
		return "The model returned a response we could not read. Try again.";
	if (error instanceof UnsupportedProviderError)
		return `Provider '${error.provider}' is not supported. Pick a model from another provider.`;
	if (error instanceof ProviderMismatchError)
		return `This key is for ${error.keyProvider}, but the request asks for ${error.requestProvider}. Pick a model from the key's provider, or switch keys.`;
	const detail = providerErrorDetail(error);
	if (detail) return `The model provider rejected this request: ${detail}`;
	return "The request to the model provider failed. Try again.";
}

/** Which form field messages starting with a prefix belong to: `[prefix, field]` pairs, first match wins. */
export type ErrorFieldTable = readonly (readonly [prefix: string, field: string])[];

/**
 * The form field a key check's message belongs to, or null where it names
 * none (`error_field_for_message`). Each provider keeps its own table, as
 * the messages are its own, and its `validateKey`'s messages must start
 * with the prefixes its table lists: a message reworded there without its
 * table falls through to no field at all.
 */
export function errorFieldForMessage(
	table: ErrorFieldTable,
	errorMessage: string | null | undefined,
): string | null {
	if (!errorMessage) return null;
	return table.find(([prefix]) => errorMessage.startsWith(prefix))?.[1] ?? null;
}
