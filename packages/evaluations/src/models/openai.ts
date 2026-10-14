/**
 * OpenAI's chat completions as PostHog's judge calls them
 * (products/ai_observability/backend/llm/providers/openai.py at 019dfc5109,
 * without streaming): the request the openai SDK's `chat.completions.parse`
 * sends, made here through `fetch`; a model that refuses a JSON schema asked
 * again with the schema in its system prompt; and the SDK's failures sorted
 * onto PostHog's taxonomy (`_mapped_error`). Azure OpenAI, OpenRouter and
 * OpenAI-compatible endpoints are this client pointed elsewhere (`azure.ts`,
 * `openrouter.ts`, `openai-compatible.ts`), as PostHog's adapters subclass
 * this one.
 *
 * What the SDK does is the openai package's at the version PostHog pins
 * (2.30.0): its strict schema (`lib/_pydantic.py`), how it reads a reply
 * (`lib/_parsing/_completions.py`), the text of its errors and its retries
 * (`_base_client.py`). Its telemetry headers (`X-Stainless-*`, the
 * idempotency key, its user agent) are not sent, and PostHog's own
 * telemetry, the `posthoganalytics` wrapper, has no counterpart.
 */

import { pythonJsonDumps, pythonRepr, pythonValueRepr } from "../python.ts";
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
	StructuredOutputParseError,
} from "./errors.ts";
import { providerEndpoint } from "./gateway.ts";
import { errorMessage, isRecord, parseStructuredOutput, tokenCount } from "./structured.ts";
import type {
	ChatRequest,
	ChatResponse,
	KeyCheck,
	ModelTransport,
	ProviderAdapter,
	ProviderCredentials,
	ResponseFormat,
	Usage,
} from "./types.ts";

/** Where the SDK sends a client made with no base URL. */
export const OPENAI_BASE_URL = "https://api.openai.com/v1";

/** PostHog's `OpenAIConfig`, what the judge uses of it. */
export const OPENAI_CONFIG = Object.freeze({
	/** The SDK client's timeout, in seconds. */
	TIMEOUT: 300,
	/** What a completion without a structured reply runs at, unless the request sets one. */
	TEMPERATURE: 0,
	/** The curated models: offered first, and the only ones offered without a key. */
	SUPPORTED_MODELS: Object.freeze([
		"gpt-5.4",
		"gpt-5.2",
		"gpt-5.1",
		"gpt-5-nano",
		"gpt-5-mini",
		"gpt-5",
		"gpt-4.1-nano",
		"gpt-4.1-mini",
		"gpt-4.1",
		"o4-mini",
		"o3",
		"o3-mini",
	]) as readonly string[],
	/**
	 * "Pro" models only the Responses API serves: chat completions answer them
	 * 404, so the model list leaves them out.
	 */
	RESPONSES_ONLY_MODELS: new Set([
		"gpt-5.2-pro",
		"gpt-5-pro",
		"o1-pro",
		"o3-pro",
	]) as ReadonlySet<string>,
	/** What an evaluation with no model of its own runs, on an OpenAI key. */
	DEFAULT_MODEL: "gpt-5-mini",
});

/** The SDK's `DEFAULT_MAX_RETRIES`: a failed request is tried twice more. */
export const SDK_MAX_RETRIES = 2;
const INITIAL_RETRY_DELAY = 0.5;
const MAX_RETRY_DELAY = 8;

/** The SDK's messages for a reply it would not parse (`LengthFinishReasonError`, `ContentFilterFinishReasonError`). */
const LENGTH_LIMIT_MESSAGE = "Could not parse response content as the length limit was reached";
const CONTENT_FILTER_MESSAGE =
	"Could not parse response content as the request was rejected by the content filter";

/**
 * A usage object as the SDK prints its model: `CompletionUsage(...)`, the
 * fields it declares in order, `None` for those the answer left out. Fields
 * a provider adds beyond OpenAI's are not printed.
 */
function usageRepr(usage: Record<string, unknown>): string {
	const value = (field: unknown): string => (typeof field === "number" ? String(field) : "None");
	const model = (name: string, fields: string[], object: unknown): string =>
		isRecord(object)
			? `${name}(${fields.map((field) => `${field}=${value(object[field])}`).join(", ")})`
			: "None";
	const completion = model(
		"CompletionTokensDetails",
		[
			"accepted_prediction_tokens",
			"audio_tokens",
			"reasoning_tokens",
			"rejected_prediction_tokens",
		],
		usage.completion_tokens_details,
	);
	const prompt = model(
		"PromptTokensDetails",
		["audio_tokens", "cached_tokens"],
		usage.prompt_tokens_details,
	);
	return `CompletionUsage(completion_tokens=${value(usage.completion_tokens)}, prompt_tokens=${value(usage.prompt_tokens)}, total_tokens=${value(usage.total_tokens)}, completion_tokens_details=${completion}, prompt_tokens_details=${prompt})`;
}

type JsonObject = Record<string, unknown>;

/** An error with what caused it, as Python's `raise … from e` keeps it. */
export function withCause<E extends Error>(error: E, cause: unknown): E {
	error.cause = cause;
	return error;
}

// ---- The strict schema ---------------------------------------------------

/**
 * A pydantic model's JSON Schema made strict, as the SDK's
 * `to_strict_json_schema` makes it before sending it: every object closed to
 * properties it does not name, every property required, `None` defaults
 * dropped, a single `allOf` folded in, and a `$ref` beside other keywords
 * inlined, all the way down. OpenAI's structured outputs refuse a schema
 * that is not. The caller's schema is copied, not changed.
 */
export function toStrictJsonSchema(schema: JsonObject): JsonObject {
	const root = structuredClone(schema);
	return ensureStrict(root, [], root);
}

/** Sets a key as a data property, so a schema keyword named `__proto__` stays a keyword. */
function put(target: JsonObject, key: string, value: unknown): void {
	Object.defineProperty(target, key, {
		value,
		writable: true,
		enumerable: true,
		configurable: true,
	});
}

const pythonTuple = (path: readonly string[]): string =>
	path.length === 1
		? `(${pythonRepr(path[0] as string)},)`
		: `(${path.map((part) => pythonRepr(part)).join(", ")})`;

function ensureStrict(node: unknown, path: readonly string[], root: JsonObject): JsonObject {
	if (!isRecord(node))
		throw new TypeError(
			`Expected ${pythonValueRepr(node)} to be a dictionary; path=${pythonTuple(path)}`,
		);

	const defs = node.$defs;
	if (isRecord(defs))
		for (const [name, schema] of Object.entries(defs))
			ensureStrict(schema, [...path, "$defs", name], root);
	const definitions = node.definitions;
	if (isRecord(definitions))
		for (const [name, schema] of Object.entries(definitions))
			ensureStrict(schema, [...path, "definitions", name], root);

	if (node.type === "object" && !("additionalProperties" in node))
		node.additionalProperties = false;

	const properties = node.properties;
	if (isRecord(properties)) {
		node.required = Object.keys(properties);
		const strict: JsonObject = {};
		for (const [key, schema] of Object.entries(properties))
			put(strict, key, ensureStrict(schema, [...path, "properties", key], root));
		node.properties = strict;
	}

	const items = node.items;
	if (isRecord(items)) node.items = ensureStrict(items, [...path, "items"], root);

	const anyOf = node.anyOf;
	if (Array.isArray(anyOf))
		node.anyOf = anyOf.map((variant, index) =>
			ensureStrict(variant, [...path, "anyOf", String(index)], root),
		);

	const allOf = node.allOf;
	if (Array.isArray(allOf)) {
		if (allOf.length === 1) {
			// The one entry's keywords win over the node's own, as `dict.update` has it.
			const only = ensureStrict(allOf[0], [...path, "allOf", "0"], root);
			for (const [key, value] of Object.entries(only)) put(node, key, value);
			delete node.allOf;
		} else {
			node.allOf = allOf.map((entry, index) =>
				ensureStrict(entry, [...path, "allOf", String(index)], root),
			);
		}
	}

	// A `None` default says nothing a nullable type does not already.
	if ("default" in node && node.default === null) delete node.default;

	// A `$ref` cannot sit beside other keywords, so it is replaced by what it
	// names, the node's own keywords winning, and the result made strict again.
	const ref = node.$ref;
	if (ref && Object.keys(node).length > 1) {
		if (typeof ref !== "string")
			throw new TypeError(`Received non-string $ref - ${pythonValueRepr(ref)}`);
		const resolved = resolveRef(root, ref);
		for (const [key, value] of Object.entries({ ...resolved, ...node })) put(node, key, value);
		delete node.$ref;
		return ensureStrict(node, path, root);
	}
	return node;
}

function resolveRef(root: JsonObject, ref: string): JsonObject {
	if (!ref.startsWith("#/"))
		throw new Error(`Unexpected $ref format ${pythonRepr(ref)}; Does not start with #/`);
	let resolved = root;
	for (const key of ref.slice(2).split("/")) {
		const value = Object.hasOwn(resolved, key) ? resolved[key] : undefined;
		if (!isRecord(value))
			throw new Error(`encountered non-dictionary entry while resolving ${ref}`);
		resolved = value;
	}
	return resolved;
}

// ---- The SDK's transport -------------------------------------------------

/** How a request failed before an answer was read. */
export type TransportFailureKind = "timeout" | "response_limit" | "connect" | "read";

/**
 * A request that got no answer to read: `httpx`'s transport errors, which
 * the SDK raises as `APIConnectionError` (`APITimeoutError` for a timeout)
 * with the transport's error as its cause. `response_limit` is the bounded
 * transport's refusal (`httpx.DecodingError`), `read` an answer that broke
 * off or broke the protocol.
 */
export class TransportFailure extends Error {
	override name = "TransportFailure";
	readonly kind: TransportFailureKind;
	constructor(kind: TransportFailureKind, message: string, cause?: unknown) {
		super(message, { cause });
		this.kind = kind;
	}
}

/** An answer read whole: its status, its headers and its body's text. */
export interface HttpAnswer {
	status: number;
	headers: Headers;
	text: string;
}

/**
 * How long a call may take, in ms: PostHog's limit for that call, held under
 * the transport's own where it sets one.
 */
export const callLimitMs = (transport: ModelTransport, seconds: number): number =>
	Math.min(seconds * 1000, transport.timeoutMs ?? Number.POSITIVE_INFINITY);

async function cancelBody(response: Response): Promise<void> {
	try {
		await response.body?.cancel();
	} catch {
		// The body is refused either way; a failed cancel changes nothing.
	}
}

/**
 * A body read under openai_compatible's bounds (`bounded_httpx.py`): an
 * encoded answer is refused, as one a few bytes long on the wire can expand
 * past any limit, and so is one longer than `maxBytes`, by its
 * `Content-Length` or by what arrives.
 */
async function readBounded(response: Response, maxBytes: number): Promise<string> {
	const encoding = (response.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
	if (encoding !== "identity") {
		await cancelBody(response);
		throw new TransportFailure(
			"response_limit",
			"The endpoint must return an uncompressed response.",
		);
	}
	const length = response.headers.get("content-length");
	if (length !== null) {
		if (!/^\s*[+-]?\d+\s*$/.test(length)) {
			await cancelBody(response);
			throw new TransportFailure("read", "Invalid Content-Length.");
		}
		const declared = Number(length);
		if (declared < 0 || declared > maxBytes) {
			await cancelBody(response);
			throw new TransportFailure("response_limit", "The endpoint response exceeds the size limit.");
		}
	}
	const reader = response.body?.getReader();
	if (!reader) return "";
	const decoder = new TextDecoder();
	let size = 0;
	let text = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > maxBytes) {
			await reader.cancel().catch(() => undefined);
			throw new TransportFailure("response_limit", "The endpoint response exceeds the size limit.");
		}
		text += decoder.decode(value, { stream: true });
	}
	return text + decoder.decode();
}

async function send(transport: ModelTransport, url: string, init: RequestInit): Promise<Response> {
	try {
		return await transport.fetch(url, init);
	} catch (error) {
		throw new TransportFailure("connect", errorMessage(error), error);
	}
}

async function readBody(response: Response, maxBytes: number | undefined): Promise<string> {
	try {
		if (maxBytes === undefined) return await response.text();
		return await readBounded(response, maxBytes);
	} catch (error) {
		if (error instanceof TransportFailure) throw error;
		throw new TransportFailure("read", errorMessage(error), error);
	}
}

/**
 * One request and its answer, read whole within `limitMs` from the start:
 * the deadline covers the body as well as the headers, as the bounded
 * transport's does, so an endpoint that answers and then drips its body
 * cannot hold the call open. `maxBytes` applies openai_compatible's bounds.
 */
export async function exchange(
	transport: ModelTransport,
	url: string,
	init: RequestInit,
	limitMs: number,
	maxBytes?: number,
): Promise<HttpAnswer> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			// Rejected before the abort, so the race sees the deadline, not the aborted fetch.
			reject(new TransportFailure("timeout", "The endpoint exceeded the total request deadline."));
			controller.abort();
		}, limitMs);
	});
	void deadline.catch(() => undefined);
	try {
		const response = await Promise.race([
			send(transport, url, { ...init, signal: controller.signal }),
			deadline,
		]);
		const text = await Promise.race([readBody(response, maxBytes), deadline]);
		return { status: response.status, headers: response.headers, text };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * A non-2xx answer: the SDK's `APIStatusError`, its status, the body as the
 * provider sent it (parsed where it is JSON), and the SDK's message for it,
 * `Error code: 400 - {'error': {...}}` with the body as Python prints it.
 */
export class StatusFailure extends Error {
	override name = "StatusFailure";
	readonly status: number;
	readonly body: unknown;
	readonly headers: Headers;
	constructor(answer: HttpAnswer) {
		const text = answer.text.trim();
		let body: unknown = text;
		let message = text || `Error code: ${answer.status}`;
		try {
			body = JSON.parse(text);
			message = `Error code: ${answer.status} - ${pythonValueRepr(body)}`;
		} catch {
			// Not JSON: the text itself is the body and the message.
		}
		super(message);
		this.status = answer.status;
		this.body = body;
		this.headers = answer.headers;
	}
}

/** A `Retry-After`'s wait in seconds, as the SDK reads one: `retry-after-ms`, seconds, or an HTTP date. */
function retryAfterSeconds(headers: Headers | null, now: number): number | null {
	if (!headers) return null;
	const asNumber = (text: string): number | null => {
		const trimmed = text.trim();
		const value = Number(trimmed);
		return trimmed === "" || Number.isNaN(value) ? null : value;
	};
	const milliseconds = headers.get("retry-after-ms");
	if (milliseconds !== null) {
		const value = asNumber(milliseconds);
		if (value !== null) return value / 1000;
	}
	const header = headers.get("retry-after");
	if (header === null) return null;
	const seconds = asNumber(header);
	if (seconds !== null) return seconds;
	const date = Date.parse(header);
	return Number.isNaN(date) ? null : (date - now) / 1000;
}

/**
 * How long the SDK waits before another attempt: what the provider asked,
 * when that is up to a minute, else half a second doubling to eight, less up
 * to a quarter of it.
 */
function retryDelaySeconds(taken: number, headers: Headers | null, now: number): number {
	const asked = retryAfterSeconds(headers, now);
	if (asked !== null && asked > 0 && asked <= 60) return asked;
	const backoff = Math.min(INITIAL_RETRY_DELAY * 2 ** Math.min(taken, 1000), MAX_RETRY_DELAY);
	return Math.max(backoff * (1 - 0.25 * Math.random()), 0);
}

/** Whether the SDK tries a failed answer again: as the provider says, else a timeout, conflict, rate limit or server error. */
function shouldRetry(answer: HttpAnswer): boolean {
	const said = answer.headers.get("x-should-retry");
	if (said === "true") return true;
	if (said === "false") return false;
	return (
		answer.status === 408 || answer.status === 409 || answer.status === 429 || answer.status >= 500
	);
}

const sleep = (seconds: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, seconds * 1000);
	});

/** One API request, as the SDK makes it. */
export interface SdkRequest {
	method: "GET" | "POST";
	url: string;
	headers: Record<string, string>;
	/** Sent as JSON. */
	body?: unknown;
}

/** How a client sends: its retries, its limit, and openai_compatible's bounds. */
export interface SdkOptions {
	/** The SDK's `max_retries`. */
	maxRetries: number;
	/** How long one attempt may take, in ms. */
	limitMs: number;
	/**
	 * openai_compatible's bounded transport: an answer longer than this, or
	 * encoded, is refused; identity encoding is asked for; and no redirect is
	 * followed, as the endpoint it would lead to was never checked.
	 */
	maxBytes?: number;
}

/**
 * A request sent as the SDK sends it (`SyncAPIClient.request`): tried again
 * after a transport failure or a status the SDK retries, while retries
 * remain, then answered with its 2xx answer or thrown as the last failure.
 * PostHog's adapters lean on these retries: a rate limit that outlasts them
 * is what turns a BYOK evaluation off.
 */
export async function sdkRequest(
	transport: ModelTransport,
	request: SdkRequest,
	options: SdkOptions,
): Promise<HttpAnswer> {
	const bounded = options.maxBytes !== undefined;
	const init: RequestInit = {
		method: request.method,
		headers: {
			Accept: "application/json",
			// The SDK drops its JSON content type from a GET, which has no body.
			...(request.method === "GET" ? {} : { "Content-Type": "application/json" }),
			...(bounded ? { "Accept-Encoding": "identity" } : {}),
			...request.headers,
		},
		redirect: bounded ? "manual" : "follow",
	};
	if (request.body !== undefined) init.body = JSON.stringify(request.body);
	const now = () => transport.now?.() ?? Date.now();
	for (let taken = 0; ; taken++) {
		const remaining = options.maxRetries - taken;
		let answer: HttpAnswer;
		try {
			answer = await exchange(transport, request.url, init, options.limitMs, options.maxBytes);
		} catch (error) {
			if (remaining > 0 && error instanceof TransportFailure) {
				await sleep(retryDelaySeconds(taken, null, now()));
				continue;
			}
			throw error;
		}
		if (answer.status >= 200 && answer.status < 300) return answer;
		if (remaining > 0 && shouldRetry(answer)) {
			await sleep(retryDelaySeconds(taken, answer.headers, now()));
			continue;
		}
		throw new StatusFailure(answer);
	}
}

// ---- The client --------------------------------------------------------------

/**
 * An OpenAI-family client as one call configures it: PostHog's
 * `_create_client`, and its adapter's `_mapped_error`.
 */
export interface OpenAIClient extends SdkOptions {
	/** The URL of an API path, `/chat/completions` or `/models`; Azure's names the model's deployment in it. */
	url(path: string, model?: string): string;
	/** What every request sends beside the SDK's own headers: the key, and the gateway's where it goes through one. */
	headers: Record<string, string>;
	/** A failure in PostHog's taxonomy, or null to keep it as it is. */
	mapError(error: unknown, model: string): LlmError | null;
}

/** The key a call runs with: refused before any request where the credentials hold none, as no provider here has a default key. */
export function requireKey(credentials: ProviderCredentials | null, byokMessage: string): string {
	const apiKey = credentials?.api_key;
	if (!apiKey) throw new ProviderConfigurationError(byokMessage);
	return apiKey;
}

/** The SDK's auth header: none for an empty key, which it could not encode. */
export const bearer = (apiKey: string): Record<string, string> =>
	apiKey ? { Authorization: `Bearer ${apiKey}` } : {};

/** The code a 429's body names: the SDK's body is the answer's `error` member where it has one. */
function errorCode(body: unknown): unknown {
	const data = isRecord(body) && "error" in body ? body.error : body;
	if (!isRecord(data)) return undefined;
	if (data.code) return data.code;
	return isRecord(data.error) ? data.error.code : undefined;
}

/**
 * OpenAI's `_mapped_error`: the SDK's failures as PostHog's taxonomy names
 * them, by status and body, or null where it names none. A 402 is
 * OpenRouter's answer to a key that cannot pay for the reply, which no retry
 * mends, so it counts as a spent quota.
 */
export function openAIMappedError(error: unknown, model: string): LlmError | null {
	if (error instanceof TransportFailure)
		return new ProviderConnectionError(
			error.kind === "timeout" ? "Request timed out." : "Connection error.",
		);
	if (!(error instanceof StatusFailure)) return null;
	switch (error.status) {
		case 401:
			return new AuthenticationError(error.message);
		case 404:
			return new ModelNotFoundError(model);
		case 403:
			return new ModelPermissionError(model);
		case 429:
			return errorCode(error.body) === "insufficient_quota"
				? new QuotaExceededError(error.message)
				: new RateLimitError(error.message);
		case 400:
			if (isContextWindowErrorMessage(error.message))
				return new ContextWindowExceededError(error.message);
			if (isOutputLimitErrorMessage(error.message)) return new OutputTokenLimitError(error.message);
			return null;
		case 402:
			return new QuotaExceededError(error.message);
		default:
			return null;
	}
}

/** What is left of a failure no adapter mapped: a provider's answer as `ProviderHttpError`, the rest as it is. */
function unmapped(error: unknown): unknown {
	if (error instanceof StatusFailure)
		return withCause(new ProviderHttpError(error.status, error.body, error.message), error);
	if (error instanceof TransportFailure)
		return withCause(new ProviderConnectionError("Connection error."), error);
	return error;
}

// ---- A completion --------------------------------------------------------------

interface Choice {
	finish_reason: unknown;
	message: JsonObject;
}

interface Completion {
	choices: Choice[];
	usage: unknown;
}

const unreadable = (why: string, cause?: unknown): LlmError =>
	withCause(new LlmError(`The model provider's answer could not be read: ${why}`), cause);

function completionOf(answer: HttpAnswer): Completion {
	let body: unknown;
	try {
		body = JSON.parse(answer.text);
	} catch (error) {
		throw unreadable("it is not JSON", error);
	}
	if (!isRecord(body) || !Array.isArray(body.choices)) throw unreadable("it has no choices");
	const choices = body.choices.map((choice: unknown): Choice => {
		if (!isRecord(choice) || !isRecord(choice.message)) throw unreadable("a choice has no message");
		return { finish_reason: choice.finish_reason, message: choice.message };
	});
	return { choices, usage: body.usage };
}

/** The tokens a call used (`_extract_usage`): prompt, completion and total, and the prompt's cached part. */
export function usageOf(usage: unknown): Usage | null {
	if (!isRecord(usage)) return null;
	const details = usage.prompt_tokens_details;
	return {
		input_tokens: tokenCount(usage.prompt_tokens),
		output_tokens: tokenCount(usage.completion_tokens),
		total_tokens: tokenCount(usage.total_tokens),
		cache_read_tokens: isRecord(details) ? tokenCount(details.cached_tokens) : 0,
		cache_write_tokens: 0,
	};
}

/** The request's messages, its system prompt first where it has one (`_build_messages`). */
function messagesOf(request: ChatRequest): JsonObject[] {
	const messages: JsonObject[] = [];
	if (request.system) messages.push({ role: "system", content: request.system });
	for (const message of request.messages) messages.push({ ...message });
	return messages;
}

/**
 * What one choice's message parses to (`maybe_parse_content`): nothing where
 * the model refused or said nothing, else its content as the format reads it.
 */
function parsedContent(format: ResponseFormat, message: JsonObject): unknown {
	const content = message.content;
	if (!content || message.refusal) return null;
	if (typeof content !== "string")
		throw new StructuredOutputParseError(
			"Failed to parse structured output: JSON input should be string, bytes or bytearray",
		);
	return parseStructuredOutput(format, content);
}

/** `chat.completions.parse`: the format's strict schema asked for, and the reply read by it. */
async function parseCompletion(
	client: OpenAIClient,
	request: ChatRequest,
	format: ResponseFormat,
	transport: ModelTransport,
): Promise<ChatResponse> {
	const answer = await sdkRequest(
		transport,
		{
			method: "POST",
			url: client.url("/chat/completions", request.model),
			headers: client.headers,
			body: {
				messages: messagesOf(request),
				model: request.model,
				response_format: {
					type: "json_schema",
					json_schema: {
						schema: toStrictJsonSchema(format.schema),
						name: format.name,
						strict: true,
					},
				},
				stream: false,
			},
		},
		client,
	);
	const completion = completionOf(answer);
	const parsed: unknown[] = [];
	for (const choice of completion.choices) {
		// A reply cut off at the output limit carries truncated JSON: the limit,
		// not the unreadable JSON, is what happened.
		if (choice.finish_reason === "length")
			throw new OutputTokenLimitError(
				isRecord(completion.usage)
					? `${LENGTH_LIMIT_MESSAGE} - ${usageRepr(completion.usage)}`
					: LENGTH_LIMIT_MESSAGE,
			);
		if (choice.finish_reason === "content_filter") throw new LlmError(CONTENT_FILTER_MESSAGE);
		parsed.push(parsedContent(format, choice.message));
	}
	if (completion.choices.length === 0) throw unreadable("it has no choices");
	const first = parsed[0] ?? null;
	return {
		content: first === null ? "" : JSON.stringify(first),
		model: request.model,
		usage: usageOf(completion.usage),
		parsed: first,
	};
}

/** `chat.completions.create`, with PostHog's temperature unless the request sets one. */
async function createCompletion(
	client: OpenAIClient,
	request: ChatRequest,
	messages: JsonObject[],
	transport: ModelTransport,
): Promise<{ content: string; usage: Usage | null }> {
	const answer = await sdkRequest(
		transport,
		{
			method: "POST",
			url: client.url("/chat/completions", request.model),
			headers: client.headers,
			body: {
				messages,
				model: request.model,
				max_completion_tokens: request.maxTokens ?? null,
				temperature: request.temperature ?? OPENAI_CONFIG.TEMPERATURE,
			},
		},
		client,
	);
	const completion = completionOf(answer);
	const first = completion.choices[0];
	if (!first) throw unreadable("it has no choices");
	const content = first.message.content;
	return { content: typeof content === "string" ? content : "", usage: usageOf(completion.usage) };
}

/**
 * For a model that refuses a JSON schema (`_complete_with_json_fallback`):
 * the schema written into the system prompt, the reply read as JSON once any
 * code fence round it is taken off.
 */
async function completeWithJsonFallback(
	client: OpenAIClient,
	request: ChatRequest,
	format: ResponseFormat,
	transport: ModelTransport,
): Promise<ChatResponse> {
	const system = `${request.system ?? ""}

You must respond with valid JSON that matches this schema:
${pythonJsonDumps(format.schema, { indent: 2 })}

Return ONLY the JSON object, no other text or markdown formatting.`;
	const messages: JsonObject[] = [{ role: "system", content: system }];
	for (const message of request.messages) messages.push({ ...message });
	const { content, usage } = await createCompletion(client, request, messages, transport);
	let clean = content.trim();
	if (clean.startsWith("```")) {
		const lines = clean.split("\n");
		clean = (lines.at(-1)?.trim() === "```" ? lines.slice(1, -1) : lines.slice(1)).join("\n");
	}
	return { content, model: request.model, usage, parsed: parseStructuredOutput(format, clean) };
}

/**
 * A completion through an OpenAI-family client (`OpenAIAdapter.complete`):
 * with a format, the strict schema; a 400 naming the context window or the
 * output limit is that; one naming `response_format` or `json_schema` is a
 * model without structured outputs, asked again with the schema in its
 * prompt. Without a format, a plain completion. Failures leave mapped.
 */
export async function completeWith(
	client: OpenAIClient,
	request: ChatRequest,
	transport: ModelTransport,
): Promise<ChatResponse> {
	try {
		const format = request.responseFormat;
		if (!format) {
			const { content, usage } = await createCompletion(
				client,
				request,
				messagesOf(request),
				transport,
			);
			return { content, model: request.model, usage, parsed: null };
		}
		try {
			return await parseCompletion(client, request, format, transport);
		} catch (error) {
			if (!(error instanceof StatusFailure) || error.status !== 400) throw error;
			if (isContextWindowErrorMessage(error.message))
				throw withCause(new ContextWindowExceededError(error.message), error);
			if (isOutputLimitErrorMessage(error.message))
				throw withCause(new OutputTokenLimitError(error.message), error);
			const lowered = error.message.toLowerCase();
			if (!lowered.includes("response_format") && !lowered.includes("json_schema")) throw error;
			return await completeWithJsonFallback(client, request, format, transport);
		}
	} catch (error) {
		const mapped = client.mapError(error, request.model);
		if (mapped) throw withCause(mapped, error);
		throw unmapped(error);
	}
}

// ---- Models --------------------------------------------------------------------

/** One model a `/models` answer lists. */
export interface ModelEntry {
	id: string;
	/** Unix seconds; null where the endpoint leaves it out. */
	created: number | null;
}

/** `GET /models` as the SDK's `models.list()` sends it, its answer's JSON. */
export async function fetchModels(
	client: OpenAIClient,
	transport: ModelTransport,
): Promise<unknown> {
	const answer = await sdkRequest(
		transport,
		{ method: "GET", url: client.url("/models"), headers: client.headers },
		client,
	);
	const body: unknown = JSON.parse(answer.text);
	if (typeof body !== "object" || body === null)
		throw new TypeError("The model list is not a JSON object");
	return body;
}

/**
 * The models a `/models` answer lists: OpenAI's page (`{data: [...]}`) or,
 * as Together AI answers, the list itself. An entry without an id makes the
 * whole answer unreadable, as iterating the SDK's page fails on it.
 */
export function modelEntries(body: unknown): ModelEntry[] {
	const data = Array.isArray(body) ? body : isRecord(body) ? (body.data ?? []) : null;
	if (!Array.isArray(data)) throw new TypeError("The model list is not a list");
	return data.map((entry: unknown): ModelEntry => {
		if (!isRecord(entry) || typeof entry.id !== "string")
			throw new TypeError("A model in the list has no id");
		return { id: entry.id, created: typeof entry.created === "number" ? entry.created : null };
	});
}

/** Newest first; an entry without a creation time counts as the oldest. */
export const newestFirst = (a: ModelEntry, b: ModelEntry): number =>
	(b.created ?? 0) - (a.created ?? 0);

// ---- The adapter ---------------------------------------------------------------

async function openAIClient(apiKey: string, transport: ModelTransport): Promise<OpenAIClient> {
	const endpoint = await providerEndpoint(transport, "openai", OPENAI_BASE_URL);
	return {
		url: (path) => `${endpoint.base}${path}`,
		headers: { ...bearer(apiKey), ...endpoint.headers },
		maxRetries: SDK_MAX_RETRIES,
		limitMs: callLimitMs(transport, OPENAI_CONFIG.TIMEOUT),
		mapError: openAIMappedError,
	};
}

const CHAT_MODEL_PREFIXES = ["gpt-", "o1", "o3", "o4", "chatgpt-"];

/** OpenAI, through AI Gateway where the deployment names one: PostHog's `OpenAIAdapter`. */
export const openaiAdapter: ProviderAdapter = {
	name: "openai",

	async complete(request, credentials, transport) {
		const apiKey = requireKey(
			credentials,
			"OpenAI is BYOKEY-only. No default API key is available.",
		);
		return completeWith(await openAIClient(apiKey, transport), request, transport);
	},

	/** The key's format, then a model list read with it. */
	async validateKey(apiKey, _extra, transport): Promise<KeyCheck> {
		if (!apiKey.startsWith("sk-") && !apiKey.startsWith("sk-proj-"))
			return ["invalid", "Invalid key format (should start with 'sk-' or 'sk-proj-')"];
		try {
			await fetchModels(await openAIClient(apiKey, transport), transport);
			return ["ok", null];
		} catch (error) {
			if (error instanceof StatusFailure && error.status === 401)
				return ["invalid", "Invalid API key"];
			if (error instanceof StatusFailure && error.status === 429)
				return ["error", "Rate limited, please try again later"];
			if (error instanceof TransportFailure) return ["error", "Could not connect to OpenAI"];
			return ["error", "Validation failed, please try again"];
		}
	},

	/**
	 * The curated models, then the key's other chat models newest first, less
	 * those only the Responses API serves; the curated ones alone without a
	 * key, or when the list cannot be read.
	 */
	async listModels(apiKey, _extra, transport) {
		const curated = [...OPENAI_CONFIG.SUPPORTED_MODELS];
		if (!apiKey) return curated;
		try {
			const entries = modelEntries(
				await fetchModels(await openAIClient(apiKey, transport), transport),
			);
			const supported = new Set(curated);
			const others = entries.filter(
				({ id }) =>
					!supported.has(id) &&
					!OPENAI_CONFIG.RESPONSES_ONLY_MODELS.has(id) &&
					CHAT_MODEL_PREFIXES.some((prefix) => id.startsWith(prefix)),
			);
			others.sort(newestFirst);
			return [...curated, ...others.map(({ id }) => id)];
		} catch {
			return curated;
		}
	},

	recommendedModels: () => new Set(OPENAI_CONFIG.SUPPORTED_MODELS),
};
