/**
 * Anthropic's Messages API, as PostHog's judge calls it: a port of
 * products/ai_observability/backend/llm/providers/anthropic.py at
 * 019dfc5109, without streaming. Each call is the HTTP request the anthropic
 * SDK PostHog pins (0.80.0) sends for it — `POST /v1/messages`, the key as
 * `x-api-key`, `anthropic-version: 2023-06-01` — retried as that SDK retries,
 * and each failure is read as the SDK's error class would read it and mapped
 * as PostHog's `_mapped_error` maps it.
 *
 * Structured output is Anthropic's `output_config` carrying the schema the
 * SDK's `transform_schema` (`anthropic/lib/_parse/_transform.py`) makes of
 * the format's JSON Schema: what the API's schema subset cannot hold is
 * written into the description instead, so the model may still follow it.
 *
 * Not ported: streaming, thinking, tools and prompt caching, which only
 * PostHog's playground uses; PostHog's own default key, which Plovent does
 * not have; the SDK's telemetry headers.
 */

import { providerEndpoint } from "./gateway.ts";
import {
	AuthenticationError,
	ContextWindowExceededError,
	isContextWindowErrorMessage,
	isOutputLimitErrorMessage,
	LlmError,
	ModelNotFoundError,
	ModelPermissionError,
	OutputTokenLimitError,
	ProviderConfigurationError,
	ProviderConnectionError,
	ProviderHttpError,
	QuotaExceededError,
	RateLimitError,
} from "./errors.ts";
import { pythonStr, pythonValueRepr } from "../python.ts";
import { isRecord, parseStructuredOutput, tokenCount } from "./structured.ts";
import type {
	ChatRequest,
	ChatResponse,
	KeyCheck,
	ModelTransport,
	ProviderAdapter,
	Usage,
} from "./types.ts";

const CLAUDE_MODELS = [
	"claude-opus-4-8",
	"claude-opus-4-7",
	"claude-sonnet-4-6",
	"claude-opus-4-6",
	"claude-opus-4-5",
	"claude-haiku-4-5",
	"claude-sonnet-4-5",
	"claude-opus-4-1",
	"claude-opus-4-0",
	"claude-sonnet-4-0",
] as const;

/** PostHog's `AnthropicConfig`. */
export const ANTHROPIC_CONFIG = {
	MAX_TOKENS: 8192,
	MAX_THINKING_TOKENS: 4096,
	/** Seconds a call may take: the SDK client's `timeout`. */
	TIMEOUT: 300,
	SUPPORTED_MODELS: CLAUDE_MODELS,
	/** The models PostHog's own playground offers; Plovent has no playground. */
	PLAYGROUND_MODELS: ["claude-sonnet-4-6", "claude-haiku-4-5"],
	DEFAULT_MODEL: "claude-haiku-4-5",
	SUPPORTED_MODELS_WITH_CACHE_CONTROL: CLAUDE_MODELS,
	SUPPORTED_MODELS_WITH_THINKING: CLAUDE_MODELS,
} as const;

const ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";

/** The SDK's retry policy (`_constants.py`): two retries, backing off from half a second to eight. */
const MAX_RETRIES = 2;
const INITIAL_RETRY_DELAY = 0.5;
const MAX_RETRY_DELAY = 8;

/** The SDK's `APITimeoutError` message. */
const TIMEOUT_MESSAGE =
	"Request timed out or interrupted. This could be due to a network timeout, dropped connection, or request cancellation. See https://docs.anthropic.com/en/api/errors#long-requests for more details.";

/** PostHog's `_is_quota_or_billing_error`, over the SDK error's text. */
const isQuotaOrBillingError = (message: string): boolean => {
	const lowered = message.toLowerCase();
	return ["quota", "credit", "billing"].some((token) => lowered.includes(token));
};

const SUPPORTED_STRING_FORMATS = new Set([
	"date-time",
	"time",
	"date",
	"duration",
	"email",
	"hostname",
	"uri",
	"ipv4",
	"ipv6",
	"uuid",
]);

/** Python's truthiness of a JSON value: `None`, `False`, `0`, `""`, `[]` and `{}` are false. */
const truthy = (value: unknown): boolean => {
	if (value === null || value === undefined || value === false || value === 0 || value === "")
		return false;
	if (Array.isArray(value)) return value.length > 0;
	if (isRecord(value)) return Object.keys(value).length > 0;
	return true;
};

/** `dict.pop(key, None)`: the key's value, taken out; null where it was absent or null. */
function pop(schema: Record<string, unknown>, key: string): unknown {
	if (!Object.hasOwn(schema, key)) return null;
	const value = schema[key];
	delete schema[key];
	return value ?? null;
}

function schemaRecord(value: unknown): Record<string, unknown> {
	if (!isRecord(value))
		throw new TypeError(`Expected a JSON Schema object, got ${pythonValueRepr(value)}`);
	return value;
}

/**
 * The anthropic SDK's `transform_schema`: the schema rewritten to the subset
 * structured outputs accept. Every object is closed (`additionalProperties:
 * false`), `oneOf` becomes `anyOf`, a string keeps only the formats the API
 * knows and an array only a `minItems` of 0 or 1, and every other keyword —
 * `default`, `minimum`, a pattern — is appended to the description as
 * Python's f-string writes it, `{minimum: 1, maximum: 10}`.
 */
export function transformSchema(schema: Record<string, unknown>): Record<string, unknown> {
	const json: Record<string, unknown> = { ...schema };
	const strict: Record<string, unknown> = {};

	const ref = pop(json, "$ref");
	if (ref !== null) {
		strict.$ref = ref;
		return strict;
	}

	const defs = pop(json, "$defs");
	if (defs !== null) {
		const strictDefs: Record<string, unknown> = {};
		strict.$defs = strictDefs;
		for (const [name, def] of Object.entries(schemaRecord(defs)))
			strictDefs[name] = transformSchema(schemaRecord(def));
	}

	const type = pop(json, "type");
	const anyOf = pop(json, "anyOf");
	const oneOf = pop(json, "oneOf");
	const allOf = pop(json, "allOf");
	const variants = (list: unknown[]) =>
		list.map((variant) => transformSchema(schemaRecord(variant)));

	if (Array.isArray(anyOf)) strict.anyOf = variants(anyOf);
	else if (Array.isArray(oneOf)) strict.anyOf = variants(oneOf);
	else if (Array.isArray(allOf)) strict.allOf = variants(allOf);
	else {
		if (type === null)
			throw new Error("Schema must have a 'type', 'anyOf', 'oneOf', or 'allOf' field.");
		strict.type = type;
	}

	const description = pop(json, "description");
	if (description !== null) strict.description = description;

	const title = pop(json, "title");
	if (title !== null) strict.title = title;

	if (type === "object") {
		const properties = schemaRecord(pop(json, "properties") ?? {});
		strict.properties = Object.fromEntries(
			Object.entries(properties).map(([key, property]) => [
				key,
				transformSchema(schemaRecord(property)),
			]),
		);
		pop(json, "additionalProperties");
		strict.additionalProperties = false;
		const required = pop(json, "required");
		if (required !== null) strict.required = required;
	} else if (type === "string") {
		const format = pop(json, "format");
		if (typeof format === "string" && SUPPORTED_STRING_FORMATS.has(format)) strict.format = format;
		// Put back, so it is written into the description with the other leftovers.
		else if (truthy(format)) json.format = format;
	} else if (type === "array") {
		const items = pop(json, "items");
		if (items !== null) strict.items = transformSchema(schemaRecord(items));
		const minItems = pop(json, "minItems");
		if (minItems === 0 || minItems === 1) strict.minItems = minItems;
		else if (minItems !== null) json.minItems = minItems;
	} else if (!["boolean", "integer", "number", "null"].includes(type as string) && type !== null) {
		// typing_extensions' `assert_never`, which the SDK reaches for any other type.
		const shown = pythonValueRepr(type);
		throw new Error(
			`Expected code to be unreachable, but got: ${shown.length > 100 ? `${shown.slice(0, 100)}...` : shown}`,
		);
	}

	if (Object.keys(json).length > 0) {
		const existing = strict.description;
		const leftovers = Object.entries(json)
			.map(([key, value]) => `${key}: ${pythonStr(value)}`)
			.join(", ");
		strict.description = `${existing !== undefined ? `${pythonStr(existing)}\n\n` : ""}{${leftovers}}`;
	}
	return strict;
}

/**
 * The body of PostHog's `messages.create`, the model left to the caller (the
 * `AI` binding takes it apart): the system prompt, empty where none is
 * given, 8,192 tokens unless asked otherwise, a temperature only where the
 * caller set one (Anthropic deprecated sampling parameters on newer models),
 * and `output_config` where a format is asked. The system prompt is not
 * touched for structured output.
 */
export function anthropicMessagesBody(request: ChatRequest): Record<string, unknown> {
	const body: Record<string, unknown> = {
		system: request.system || "",
		messages: request.messages.map(({ role, content }) => ({ role, content })),
		max_tokens: request.maxTokens || ANTHROPIC_CONFIG.MAX_TOKENS,
	};
	if (request.temperature !== undefined) body.temperature = request.temperature;
	if (request.responseFormat)
		body.output_config = {
			format: { type: "json_schema", schema: transformSchema(request.responseFormat.schema) },
		};
	return body;
}

/**
 * A Messages API reply read as PostHog reads one: the text blocks joined,
 * input and output tokens, and where a format was asked, the text parsed —
 * unless the model stopped at its output limit, when the JSON is cut short
 * and the run is a skip of its own kind.
 */
export function readAnthropicMessage(answer: unknown, request: ChatRequest): ChatResponse {
	const message = isRecord(answer) ? answer : {};
	const usageBody = isRecord(message.usage) ? message.usage : {};
	const input = tokenCount(usageBody.input_tokens);
	const output = tokenCount(usageBody.output_tokens);
	const usage: Usage = { input_tokens: input, output_tokens: output, total_tokens: input + output };

	let content = "";
	for (const block of Array.isArray(message.content) ? message.content : [])
		if (isRecord(block) && typeof block.text === "string") content += block.text;

	let parsed: unknown = null;
	if (request.responseFormat) {
		if (message.stop_reason === "max_tokens")
			throw new OutputTokenLimitError("The model reached its output token limit.");
		parsed = parseStructuredOutput(request.responseFormat, content);
	}
	return { content, model: request.model, usage, parsed };
}

type CallOutcome =
	| { kind: "ok"; body: unknown }
	| { kind: "status"; status: number; body: unknown; message: string }
	| { kind: "connection"; message: string };

const sleep = (seconds: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, seconds * 1000);
	});

const isTimeout = (error: unknown): boolean =>
	typeof error === "object" &&
	error !== null &&
	(error as { name?: unknown }).name === "TimeoutError";

/** Python's `float()` of a header, which takes surrounding spaces and nothing else. */
function headerSeconds(text: string | null): number | null {
	if (text === null || text.trim() === "") return null;
	const value = Number(text.trim());
	return Number.isNaN(value) ? null : value;
}

/** The SDK's `_calculate_retry_timeout`: the server's `retry-after` when it is under a minute, else a jittered backoff. */
function retryDelay(retriesTaken: number, headers: Headers | null): number {
	let retryAfter: number | null = null;
	if (headers) {
		const milliseconds = headerSeconds(headers.get("retry-after-ms"));
		if (milliseconds !== null) retryAfter = milliseconds / 1000;
		else {
			const header = headers.get("retry-after");
			retryAfter = headerSeconds(header);
			if (retryAfter === null && header) {
				const at = Date.parse(header);
				if (!Number.isNaN(at)) retryAfter = (at - Date.now()) / 1000;
			}
		}
	}
	if (retryAfter !== null && retryAfter > 0 && retryAfter <= 60) return retryAfter;
	const backoff = Math.min(INITIAL_RETRY_DELAY * 2 ** retriesTaken, MAX_RETRY_DELAY);
	return Math.max(0, backoff * (1 - 0.25 * Math.random()));
}

/** The SDK's `_should_retry`: as the server says, else timeouts, lock timeouts, rate limits and server errors. */
function shouldRetry(response: Response): boolean {
	const header = response.headers.get("x-should-retry");
	if (header === "true") return true;
	if (header === "false") return false;
	return (
		response.status === 408 ||
		response.status === 409 ||
		response.status === 429 ||
		response.status >= 500
	);
}

/**
 * One SDK call: the request, its retries, and what came of it. A failed
 * status carries the message the SDK's error would (`Error code: 400 -
 * {...}`, the body as Python writes it), which is what PostHog's mapping
 * searches for "credit" or "prompt is too long".
 */
async function anthropicCall(
	transport: ModelTransport,
	apiKey: string,
	method: "GET" | "POST",
	path: string,
	body?: Record<string, unknown>,
): Promise<CallOutcome> {
	const endpoint = await providerEndpoint(transport, "anthropic", ANTHROPIC_BASE_URL);
	const headers: Record<string, string> = {
		...endpoint.headers,
		accept: "application/json",
		"anthropic-version": ANTHROPIC_VERSION,
		"x-api-key": apiKey,
	};
	if (body !== undefined) headers["content-type"] = "application/json";
	const payload = body === undefined ? undefined : JSON.stringify(body);
	const timeoutMs = transport.timeoutMs ?? ANTHROPIC_CONFIG.TIMEOUT * 1000;

	for (let retriesTaken = 0; ; retriesTaken++) {
		const remaining = MAX_RETRIES - retriesTaken;
		let response: Response;
		try {
			response = await transport.fetch(`${endpoint.base}${path}`, {
				method,
				headers,
				body: payload,
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (error) {
			if (remaining > 0) {
				await sleep(retryDelay(retriesTaken, null));
				continue;
			}
			return {
				kind: "connection",
				message: isTimeout(error) ? TIMEOUT_MESSAGE : "Connection error.",
			};
		}
		if (!response.ok) {
			if (remaining > 0 && shouldRetry(response)) {
				await response.body?.cancel();
				await sleep(retryDelay(retriesTaken, response.headers));
				continue;
			}
			const text = (await response.text()).trim();
			try {
				const parsed: unknown = JSON.parse(text);
				return {
					kind: "status",
					status: response.status,
					body: parsed,
					message: `Error code: ${response.status} - ${pythonStr(parsed)}`,
				};
			} catch {
				return {
					kind: "status",
					status: response.status,
					body: text,
					message: text || `Error code: ${response.status}`,
				};
			}
		}
		const text = await response.text();
		try {
			return { kind: "ok", body: JSON.parse(text) };
		} catch (error) {
			throw new LlmError("Anthropic answered with a body that is not JSON.", { cause: error });
		}
	}
}

/** PostHog's `_mapped_error`, for a failed status; what it leaves alone stays the provider's error. */
function anthropicError(
	outcome: Extract<CallOutcome, { kind: "status" }>,
	model: string,
): LlmError {
	const { status, body, message } = outcome;
	if (status === 401) return new AuthenticationError(message);
	// A retired or misspelled model is a 404: the evaluation should say to pick another.
	if (status === 404) return new ModelNotFoundError(model);
	if (status === 403) return new ModelPermissionError(model);
	if (status === 400) {
		if (isQuotaOrBillingError(message)) return new QuotaExceededError(message);
		if (isContextWindowErrorMessage(message)) return new ContextWindowExceededError(message);
		if (isOutputLimitErrorMessage(message)) return new OutputTokenLimitError(message);
	} else if (status === 429) {
		if (isQuotaOrBillingError(message)) return new QuotaExceededError(message);
		return new RateLimitError(message);
	}
	return new ProviderHttpError(status, body, message);
}

export const anthropicAdapter: ProviderAdapter = {
	name: "anthropic",

	async complete(request, credentials, transport) {
		const apiKey = credentials?.api_key;
		if (!apiKey)
			throw new ProviderConfigurationError("An Anthropic model needs an Anthropic API key.");
		const outcome = await anthropicCall(transport, apiKey, "POST", "/v1/messages", {
			model: request.model,
			...anthropicMessagesBody(request),
		});
		if (outcome.kind === "connection") throw new ProviderConnectionError(outcome.message);
		if (outcome.kind === "status") throw anthropicError(outcome, request.model);
		return readAnthropicMessage(outcome.body, request);
	},

	/** A one-token message to the cheapest model, as PostHog checks a key. */
	async validateKey(apiKey, _extra, transport): Promise<KeyCheck> {
		if (!apiKey.startsWith("sk-ant-"))
			return ["invalid", "Invalid key format (should start with 'sk-ant-')"];
		const outcome = await anthropicCall(transport, apiKey, "POST", "/v1/messages", {
			model: "claude-haiku-4-5",
			max_tokens: 1,
			messages: [{ role: "user", content: "hi" }],
		});
		if (outcome.kind === "ok") return ["ok", null];
		if (outcome.kind === "connection") return ["error", "Could not connect to Anthropic"];
		if (outcome.status === 401) return ["invalid", "Invalid API key"];
		if (outcome.status === 429) return ["error", "Rate limited, please try again later"];
		return ["error", "Validation failed, please try again"];
	},

	/**
	 * The curated models, then the key's other Claude models from the first
	 * page of `GET /v1/models` (`limit=1000`), newest first; the curated ones
	 * alone without a key or when the listing fails.
	 */
	async listModels(apiKey, _extra, transport) {
		const supported: string[] = [...ANTHROPIC_CONFIG.SUPPORTED_MODELS];
		if (!apiKey) return supported;
		const outcome = await anthropicCall(transport, apiKey, "GET", "/v1/models?limit=1000");
		if (outcome.kind !== "ok" || !isRecord(outcome.body) || !Array.isArray(outcome.body.data))
			return supported;
		const known = new Set(supported);
		const created = (model: Record<string, unknown>) => {
			const at = typeof model.created_at === "string" ? Date.parse(model.created_at) : Number.NaN;
			return Number.isNaN(at) ? Number.NEGATIVE_INFINITY : at;
		};
		const others = outcome.body.data
			.filter(isRecord)
			.filter(
				(model): model is Record<string, unknown> & { id: string } =>
					typeof model.id === "string" && !known.has(model.id) && model.id.startsWith("claude-"),
			)
			.sort((a, b) => {
				const [left, right] = [created(a), created(b)];
				return left === right ? 0 : right > left ? 1 : -1;
			});
		return [...supported, ...others.map((model) => model.id)];
	},

	recommendedModels() {
		return new Set(ANTHROPIC_CONFIG.SUPPORTED_MODELS);
	},
};
