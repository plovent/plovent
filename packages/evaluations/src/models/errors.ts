/**
 * What a model provider's failure is, whichever provider it came from:
 * PostHog's taxonomy (products/ai_observability/backend/llm/errors.py at
 * 019dfc5109). Each adapter maps its provider's statuses and bodies onto
 * these, so the judge decides what a failure does — retried, skipped, or
 * the evaluation turned off — from its class alone.
 */

export class LlmError extends Error {
	override name = "LlmError";
}

export class UnsupportedModelError extends LlmError {
	override name = "UnsupportedModelError";
	readonly model: string;
	constructor(model: string) {
		super(`Unsupported model: ${model}`);
		this.model = model;
	}
}

export class UnsupportedProviderError extends LlmError {
	override name = "UnsupportedProviderError";
	readonly provider: string;
	constructor(provider: string) {
		super(`Unsupported provider: ${provider}`);
		this.provider = provider;
	}
}

/** The key was refused. */
export class AuthenticationError extends LlmError {
	override name = "AuthenticationError";
}

/** Too many requests. */
export class RateLimitError extends LlmError {
	override name = "RateLimitError";
}

/**
 * Too many requests, for now: a 429 that says when to ask again, its
 * `Retry-After` as seconds or an HTTP date, held to 1 to 60 seconds.
 */
export class RetryableRateLimitError extends RateLimitError {
	override name = "RetryableRateLimitError";
	readonly retryAfter: number | null = null;
	constructor(message: string, retryAfter?: string | null, now: number = Date.now()) {
		super(message);
		if (!retryAfter) return;
		let delay = Number(retryAfter.trim());
		if (retryAfter.trim() === "" || Number.isNaN(delay)) {
			const at = Date.parse(retryAfter);
			if (Number.isNaN(at)) return;
			delay = (at - now) / 1000;
		}
		if (Number.isFinite(delay)) this.retryAfter = Math.max(1, Math.min(delay, 60));
	}
}

/** The key's quota or credit is spent. */
export class QuotaExceededError extends LlmError {
	override name = "QuotaExceededError";
}

/**
 * A transient transport failure — a reset connection, a timeout, a name that
 * did not resolve — which the next attempt usually gets past.
 */
export class ProviderConnectionError extends LlmError {
	override name = "ProviderConnectionError";
}

export class ProviderTimeoutError extends ProviderConnectionError {
	override name = "ProviderTimeoutError";
	constructor(timeoutSeconds: number) {
		super(
			`The endpoint did not finish within ${timeoutSeconds} seconds. Check the endpoint's response time before trying again.`,
		);
	}
}

export const RESPONSE_LIMIT_MESSAGE =
	"The endpoint returned a compressed or oversized response. Configure it to return uncompressed responses no larger than 1 MiB.";

/** A refusal no retry can fix, its message safe to show. */
export class ProviderRequestRejectedError extends LlmError {
	override name = "ProviderRequestRejectedError";
}

/** A key's stored configuration cannot be used as it stands: a base URL no longer allowed, an endpoint never set. */
export class ProviderConfigurationError extends LlmError {
	override name = "ProviderConfigurationError";
}

export class ProviderMismatchError extends LlmError {
	override name = "ProviderMismatchError";
	readonly keyProvider: string;
	readonly requestProvider: string;
	constructor(keyProvider: string, requestProvider: string) {
		super(`Provider key is for '${keyProvider}' but request specifies '${requestProvider}'`);
		this.keyProvider = keyProvider;
		this.requestProvider = requestProvider;
	}
}

export class ModelNotFoundError extends LlmError {
	override name = "ModelNotFoundError";
	readonly model: string;
	constructor(model: string) {
		super(`Model '${model}' not found`);
		this.model = model;
	}
}

/** The reply could not be read as the schema asked. */
export class StructuredOutputParseError extends LlmError {
	override name = "StructuredOutputParseError";
}

/** The prompt was longer than the model's context window. */
export class ContextWindowExceededError extends LlmError {
	override name = "ContextWindowExceededError";
}

const CONTEXT_WINDOW_MARKERS = [
	"context_length_exceeded",
	"maximum context length",
	"input tokens exceed",
	"reduce the length of the messages",
	"prompt is too long",
	"context window",
	"exceed context limit",
];

export const isContextWindowErrorMessage = (message: string): boolean => {
	const lowered = message.toLowerCase();
	return CONTEXT_WINDOW_MARKERS.some((marker) => lowered.includes(marker));
};

/** The model stopped at its output limit, so the reply is cut short. */
export class OutputTokenLimitError extends LlmError {
	override name = "OutputTokenLimitError";
}

const OUTPUT_LIMIT_MARKERS = ["output limit was reached"];

export const isOutputLimitErrorMessage = (message: string): boolean => {
	const lowered = message.toLowerCase();
	return OUTPUT_LIMIT_MARKERS.some((marker) => lowered.includes(marker));
};

/** The key may not use the model. */
export class ModelPermissionError extends LlmError {
	override name = "ModelPermissionError";
	readonly model: string | null;
	constructor(model?: string | null) {
		super(
			model
				? `API key doesn't have access to model '${model}'`
				: "API key doesn't have access to this model",
		);
		this.model = model ?? null;
	}
}

/**
 * A provider's answer no class above names: its status and the body it sent,
 * which PostHog's SDK errors carry as `status_code` and `body`. The judge
 * reads the status to tell a request no retry can fix (a 4xx) from one a
 * retry may (a 5xx).
 */
export class ProviderHttpError extends LlmError {
	override name = "ProviderHttpError";
	readonly status: number;
	readonly body: unknown;
	constructor(status: number, body: unknown, message?: string) {
		super(message ?? `Error code: ${status}`);
		this.status = status;
		this.body = body;
	}
}

/**
 * The provider's own sentence, without the `Error code: NNN - {...}` its SDK
 * wraps it in (`provider_error_detail`): the body's `error.message`, or its
 * `error` where that is the sentence, else the provider error's message.
 * Only a provider's error carries one, as only an SDK's has a `message`.
 */
export function providerErrorDetail(error: unknown): string | null {
	if (!(error instanceof ProviderHttpError)) return null;
	const body = error.body;
	if (body !== null && typeof body === "object" && !Array.isArray(body)) {
		let detail = (body as Record<string, unknown>).error;
		if (detail !== null && typeof detail === "object" && !Array.isArray(detail))
			detail = (detail as Record<string, unknown>).message;
		if (typeof detail === "string" && detail.trim()) return detail.trim();
	}
	return error.message.trim() || null;
}
