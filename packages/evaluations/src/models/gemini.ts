/**
 * Google's Gemini API, as PostHog's judge calls it: a port of
 * products/ai_observability/backend/llm/providers/gemini.py at 019dfc5109,
 * without streaming. Each call is the HTTP request google-genai (1.46.0, the
 * version PostHog pins) sends for `models.generate_content`: `POST
 * {base}/v1beta/models/{model}:generateContent` with the key as
 * `x-goog-api-key`, the conversation as `contents` (PostHog's
 * `convert_anthropic_messages_to_gemini`), the system prompt as
 * `systemInstruction`, a temperature of 0 unless asked, and for structured
 * output `responseMimeType: application/json` with the `responseSchema` the
 * SDK's `t_schema` makes of the format's JSON Schema. The SDK makes a single
 * attempt (PostHog gives it no retry options), so this does too; a failure is
 * the SDK's `APIError`, `"{code} {status}. {details}"`, mapped as PostHog's
 * `_mapped_error` maps it. Behind AI Gateway the provider is
 * `google-ai-studio`.
 *
 * Not ported: streaming, tools and images, which only PostHog's playground
 * sends; PostHog's own default key, which plovent does not have.
 */

import { providerEndpoint } from "./gateway.ts";
import {
	AuthenticationError,
	LlmError,
	ModelNotFoundError,
	ModelPermissionError,
	ProviderConfigurationError,
	ProviderConnectionError,
	ProviderHttpError,
	QuotaExceededError,
	RateLimitError,
} from "./errors.ts";
import { pythonStr, pythonValueRepr } from "../python.ts";
import { errorMessage, isRecord, parseStructuredOutput, tokenCount } from "./structured.ts";
import type {
	ChatRequest,
	ChatResponse,
	KeyCheck,
	ModelTransport,
	ProviderAdapter,
} from "./types.ts";

/** PostHog's `GeminiConfig`. */
export const GEMINI_CONFIG = {
	TEMPERATURE: 0,
	/** Milliseconds a call may take: the SDK's `HttpOptions(timeout=…)`. */
	TIMEOUT: 300_000,
	SUPPORTED_MODELS: [
		"gemini-3.1-pro-preview",
		"gemini-3-flash-preview",
		"gemini-2.5-flash",
		"gemini-2.5-flash-lite",
		"gemini-2.5-pro",
		"gemini-2.0-flash",
		"gemini-1.5-flash",
		"gemini-1.5-pro",
	],
	/** The models PostHog's own playground offers; plovent has no playground. */
	PLAYGROUND_MODELS: [
		"gemini-2.5-pro",
		"gemini-2.5-flash",
		"gemini-2.5-flash-lite",
		"gemini-2.0-flash",
		"gemini-1.5-flash",
	],
	DEFAULT_MODEL: "gemini-2.5-flash",
} as const;

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
const API_VERSION = "v1beta";
/** A bound the SDK's pager does not have, against a page token that never runs out. */
const MAX_MODEL_PAGES = 100;

/** google-genai's `t_model` for the Gemini API: a bare name lives under `models/`. */
export const geminiModelPath = (model: string): string =>
	model.startsWith("models/") || model.startsWith("tunedModels/") ? model : `models/${model}`;

/** Spellings `process_schema` standardizes, a dict handed to it directly may use either. */
const RENAMES = [
	["additional_properties", "additionalProperties"],
	["any_of", "anyOf"],
	["prefix_items", "prefixItems"],
	["property_ordering", "propertyOrdering"],
] as const;

function schemaRecord(value: unknown): Record<string, unknown> {
	if (!isRecord(value))
		throw new TypeError(`Expected a JSON Schema object, got ${pythonValueRepr(value)}`);
	return value;
}

/** A `$ref`'s definition, by its last path segment, as `defs[ref.split('defs/')[-1]]` finds it. */
function definition(defs: Record<string, unknown>, ref: unknown): Record<string, unknown> {
	const name = String(ref).split("defs/").at(-1) ?? "";
	if (!Object.hasOwn(defs, name)) throw new Error(`KeyError: ${pythonValueRepr(name)}`);
	return schemaRecord(defs[name]);
}

/**
 * google-genai's `handle_null_fields`: OpenAPI has no `null` type, so a
 * `{type: "null"}` variant becomes `nullable: true`, and a union left with
 * one type is that type.
 */
function handleNullFields(schema: Record<string, unknown>): void {
	if (schema.type === "null") {
		schema.nullable = true;
		delete schema.type;
		return;
	}
	if (!Object.hasOwn(schema, "anyOf") || !Array.isArray(schema.anyOf)) return;
	const anyOf: unknown[] = schema.anyOf;
	// The live list, as Python's loop walks it while removing from it.
	for (let at = 0; at < anyOf.length; at++) {
		const item = anyOf[at];
		if (!isRecord(item) || !Object.hasOwn(item, "type") || item.type !== "null") continue;
		schema.nullable = true;
		const plain = anyOf.findIndex(
			(variant) =>
				isRecord(variant) && Object.keys(variant).length === 1 && variant.type === "null",
		);
		if (plain < 0) throw new Error("list.remove(x): x not in list");
		anyOf.splice(plain, 1);
		if (anyOf.length === 1) {
			for (const [key, value] of Object.entries(schemaRecord(anyOf[0]))) schema[key] = value;
			delete schema.anyOf;
		}
	}
}

/** Python's truthiness, for the `additionalProperties` check: `false` and `{}` pass. */
const truthyProperty = (value: unknown): boolean =>
	isRecord(value) ? Object.keys(value).length > 0 : Boolean(value);

/**
 * google-genai's `process_schema`, in place: `$defs` inlined, `null` types
 * folded into `nullable`, a one-value `const` made an `enum`, and an object
 * of several properties given `property_ordering`, so Gemini writes the
 * fields in the order the format declares them.
 */
function processSchema(
	schema: Record<string, unknown>,
	given: Record<string, unknown> | null,
): void {
	if (schema.title === "PlaceholderLiteralEnum") delete schema.title;
	if (truthyProperty(schema.additionalProperties) || truthyProperty(schema.additional_properties))
		throw new Error("additionalProperties is not supported in the Gemini API.");
	for (const [from, to] of RENAMES) {
		if (!Object.hasOwn(schema, from)) continue;
		const value = schema[from];
		delete schema[from];
		if (value !== null && value !== undefined) schema[to] = value;
	}

	let defs = given;
	if (defs === null) {
		const popped = schema.$defs;
		delete schema.$defs;
		defs = popped === undefined ? {} : schemaRecord(popped);
		for (const sub of Object.values(defs)) processSchema(schemaRecord(sub), defs);
	}
	const known = defs;

	handleNullFields(schema);

	if (Object.hasOwn(schema, "$ref")) {
		const ref = schema.$ref;
		delete schema.$ref;
		if (ref !== null && ref !== undefined) Object.assign(schema, definition(known, ref));
	}

	const recurse = (value: unknown): Record<string, unknown> => {
		let sub = schemaRecord(value);
		if (Object.hasOwn(sub, "$ref")) {
			const ref = sub.$ref;
			delete sub.$ref;
			if (ref !== null && ref !== undefined) sub = definition(known, ref);
		}
		processSchema(sub, known);
		return sub;
	};

	if (schema.anyOf !== null && schema.anyOf !== undefined) {
		if (!Array.isArray(schema.anyOf)) throw new TypeError("anyOf must be a list");
		schema.anyOf = schema.anyOf.map(recurse);
		return;
	}

	const type = typeof schema.type === "string" ? schema.type.toUpperCase() : schema.type;
	const constant = schema.const;
	if (constant !== null && constant !== undefined) {
		if (type !== "STRING") throw new Error("Literal values must be strings.");
		schema.enum = [constant];
		delete schema.const;
	}

	if (type === "OBJECT") {
		const properties = schema.properties;
		if (properties !== null && properties !== undefined) {
			const fields = schemaRecord(properties);
			for (const [name, sub] of Object.entries(fields)) fields[name] = recurse(sub);
			if (Object.keys(fields).length > 1 && !Object.hasOwn(schema, "propertyOrdering"))
				schema.property_ordering = Object.keys(fields);
		}
		const additional = schema.additionalProperties;
		if (isRecord(additional)) schema.additionalProperties = recurse(additional);
	} else if (type === "ARRAY") {
		if (schema.items !== null && schema.items !== undefined) schema.items = recurse(schema.items);
		if (Array.isArray(schema.prefixItems)) schema.prefixItems = schema.prefixItems.map(recurse);
	}
}

/**
 * The fields of google-genai's `Schema` model, in its declaration order: a
 * key is accepted by its field name or its camel-case alias, any other is
 * refused (`extra='forbid'`), and the request carries the model dumped by
 * field name, without nulls (`model_dump(exclude_none=True)`).
 */
const SCHEMA_FIELDS = [
	["additional_properties", "additionalProperties"],
	["defs", "defs"],
	["ref", "ref"],
	["any_of", "anyOf"],
	["default", "default"],
	["description", "description"],
	["enum", "enum"],
	["example", "example"],
	["format", "format"],
	["items", "items"],
	["max_items", "maxItems"],
	["max_length", "maxLength"],
	["max_properties", "maxProperties"],
	["maximum", "maximum"],
	["min_items", "minItems"],
	["min_length", "minLength"],
	["min_properties", "minProperties"],
	["minimum", "minimum"],
	["nullable", "nullable"],
	["pattern", "pattern"],
	["properties", "properties"],
	["property_ordering", "propertyOrdering"],
	["required", "required"],
	["title", "title"],
	["type", "type"],
] as const;

const ACCEPTED_KEYS = new Set<string>(SCHEMA_FIELDS.flat());

/** The members of google-genai's `Type`; another value is kept as given, as its case-insensitive enum keeps it. */
const SCHEMA_TYPES = new Set([
	"TYPE_UNSPECIFIED",
	"STRING",
	"NUMBER",
	"INTEGER",
	"BOOLEAN",
	"ARRAY",
	"OBJECT",
	"NULL",
]);

function dumpSchema(schema: Record<string, unknown>): Record<string, unknown> {
	for (const key of Object.keys(schema))
		if (!ACCEPTED_KEYS.has(key))
			throw new Error(`1 validation error for Schema\n${key}\n  Extra inputs are not permitted`);
	const dumped: Record<string, unknown> = {};
	for (const [field, alias] of SCHEMA_FIELDS) {
		const value = Object.hasOwn(schema, alias) ? schema[alias] : schema[field];
		if (value === null || value === undefined) continue;
		if (field === "type") {
			if (typeof value !== "string")
				throw new Error("1 validation error for Schema\ntype\n  Input should be a valid string");
			dumped.type = SCHEMA_TYPES.has(value.toUpperCase()) ? value.toUpperCase() : value;
		} else if (field === "items") dumped.items = dumpSchema(schemaRecord(value));
		else if (field === "any_of") {
			if (!Array.isArray(value))
				throw new Error("1 validation error for Schema\nany_of\n  Input should be a valid list");
			dumped.any_of = value.map((variant) => dumpSchema(schemaRecord(variant)));
		} else if (field === "properties" || field === "defs")
			dumped[field] = Object.fromEntries(
				Object.entries(schemaRecord(value)).map(([name, sub]) => [
					name,
					dumpSchema(schemaRecord(sub)),
				]),
			);
		else dumped[field] = value;
	}
	return dumped;
}

/**
 * The `responseSchema` google-genai sends for a format: the SDK's `t_schema`
 * of a pydantic model — its `model_json_schema()` processed for the Gemini
 * API, validated as the SDK's `Schema` and dumped by field name, so types
 * read `OBJECT`, `STRING`, and keys `property_ordering`, `any_of`.
 */
export function geminiResponseSchema(schema: Record<string, unknown>): Record<string, unknown> {
	const copy = schemaRecord(structuredClone(schema));
	processSchema(copy, null);
	return dumpSchema(copy);
}

/** The `generateContent` body google-genai builds from PostHog's call. */
export function generateContentBody(request: ChatRequest): Record<string, unknown> {
	const body: Record<string, unknown> = {
		contents: request.messages.map(({ role, content }) => ({
			parts: [{ text: content }],
			role: role === "assistant" ? "model" : "user",
		})),
	};
	if (request.system) body.systemInstruction = { parts: [{ text: request.system }], role: "user" };
	const config: Record<string, unknown> = {
		temperature: request.temperature ?? GEMINI_CONFIG.TEMPERATURE,
	};
	if (request.maxTokens !== undefined) config.maxOutputTokens = request.maxTokens;
	if (request.responseFormat) {
		config.responseMimeType = "application/json";
		config.responseSchema = geminiResponseSchema(request.responseFormat.schema);
	}
	body.generationConfig = config;
	return body;
}

/**
 * A `generateContent` answer read as google-genai's `response.text` reads
 * it — the first candidate's text parts joined, thoughts left out — with
 * the usage metadata's counts where the answer has any.
 */
export function readGenerateContent(answer: unknown, request: ChatRequest): ChatResponse {
	const response = isRecord(answer) ? answer : {};
	const [first] = Array.isArray(response.candidates) ? response.candidates : [];
	const parts =
		isRecord(first) && isRecord(first.content) && Array.isArray(first.content.parts)
			? first.content.parts
			: [];
	let content = "";
	for (const part of parts)
		if (isRecord(part) && typeof part.text === "string" && part.thought !== true)
			content += part.text;

	const metadata = response.usageMetadata;
	const usage = isRecord(metadata)
		? {
				input_tokens: tokenCount(metadata.promptTokenCount),
				output_tokens: tokenCount(metadata.candidatesTokenCount),
				total_tokens: tokenCount(metadata.totalTokenCount),
			}
		: null;
	const parsed = request.responseFormat
		? parseStructuredOutput(request.responseFormat, content)
		: null;
	return { content, model: request.model, usage, parsed };
}

/**
 * A failed answer as google-genai's `APIError` holds it: the status code,
 * the body (or the text and the reason phrase when it is not JSON), and the
 * message `str()` gives, `"404 NOT_FOUND. {'error': {...}}"`.
 */
async function apiError(
	response: Response,
): Promise<{ code: number; details: unknown; message: string }> {
	const text = await response.text();
	let details: unknown;
	try {
		details = JSON.parse(text);
	} catch {
		details = { message: text, status: response.statusText };
	}
	if (Array.isArray(details) && details.length === 1) details = details[0];
	let status: unknown = null;
	if (isRecord(details))
		status = Object.hasOwn(details, "status")
			? details.status
			: isRecord(details.error)
				? (details.error.status ?? null)
				: null;
	return {
		code: response.status,
		details,
		message: `${response.status} ${pythonStr(status)}. ${pythonStr(details)}`,
	};
}

/** PostHog's `_mapped_error` for an `APIError`; what it leaves alone stays the provider's error. */
function geminiError(
	error: { code: number; details: unknown; message: string },
	model: string,
): LlmError {
	const { code, details, message } = error;
	const lowered = message.toLowerCase();
	if (code === 401 || lowered.includes("authentication") || lowered.includes("api key"))
		return new AuthenticationError(message);
	if (code === 403 || lowered.includes("permission denied")) return new ModelPermissionError(model);
	if (code === 429 || lowered.includes("rate limit") || lowered.includes("resource exhausted")) {
		if (lowered.includes("quota") || lowered.includes("billing"))
			return new QuotaExceededError(message);
		return new RateLimitError(message);
	}
	// A retired model is a 404, or a message saying it is gone: the evaluation should say to pick another.
	if (code === 404 || lowered.includes("no longer available") || lowered.includes("not found"))
		return new ModelNotFoundError(model);
	// A cancelled call is retryable: it shares the transport lane.
	if (code === 499 || lowered.includes("cancelled") || lowered.includes("canceled"))
		return new ProviderConnectionError(message);
	return new ProviderHttpError(code, details, message);
}

/** One request to the Gemini API; a transport failure the SDK leaves unwrapped is a connection error. */
async function geminiFetch(
	transport: ModelTransport,
	url: string,
	apiKey: string,
	headers: Record<string, string>,
	body?: Record<string, unknown>,
): Promise<Response> {
	try {
		return await transport.fetch(url, {
			method: body === undefined ? "GET" : "POST",
			headers: {
				...headers,
				...(body === undefined ? {} : { "content-type": "application/json" }),
				"x-goog-api-key": apiKey,
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(transport.timeoutMs ?? GEMINI_CONFIG.TIMEOUT),
		});
	} catch (error) {
		throw new ProviderConnectionError(errorMessage(error), { cause: error });
	}
}

async function readJson(response: Response): Promise<unknown> {
	const text = await response.text();
	if (text === "") return {};
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new LlmError("Gemini answered with a body that is not JSON.", { cause: error });
	}
}

/** Every model the key lists, `GET /v1beta/models` page by page, as the SDK's pager walks it; throws on any failure. */
async function listGeminiModels(transport: ModelTransport, apiKey: string): Promise<unknown[]> {
	const endpoint = await providerEndpoint(transport, "gemini", GEMINI_BASE_URL);
	const models: unknown[] = [];
	let pageToken = "";
	for (let page = 0; page < MAX_MODEL_PAGES; page++) {
		const query = pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : "";
		const response = await geminiFetch(
			transport,
			`${endpoint.base}/${API_VERSION}/models${query}`,
			apiKey,
			endpoint.headers,
		);
		if (response.status !== 200) throw geminiError(await apiError(response), "");
		const body = await readJson(response);
		if (isRecord(body) && Array.isArray(body.models)) models.push(...body.models);
		pageToken = isRecord(body) && typeof body.nextPageToken === "string" ? body.nextPageToken : "";
		if (!pageToken) break;
	}
	return models;
}

export const geminiAdapter: ProviderAdapter = {
	name: "gemini",

	async complete(request, credentials, transport) {
		const apiKey = credentials?.api_key;
		if (!apiKey) throw new ProviderConfigurationError("A Gemini model needs a Gemini API key.");
		const endpoint = await providerEndpoint(transport, "gemini", GEMINI_BASE_URL);
		const body = generateContentBody(request);
		const response = await geminiFetch(
			transport,
			`${endpoint.base}/${API_VERSION}/${geminiModelPath(request.model)}:generateContent`,
			apiKey,
			endpoint.headers,
			body,
		);
		// The SDK takes only a 200 as an answer.
		if (response.status !== 200) throw geminiError(await apiError(response), request.model);
		return readGenerateContent(await readJson(response), request);
	},

	/** Listing the key's models, as PostHog checks a key: any failure is an invalid key. */
	async validateKey(apiKey, _extra, transport): Promise<KeyCheck> {
		try {
			await listGeminiModels(transport, apiKey);
			return ["ok", null];
		} catch {
			return ["invalid", "Invalid API key"];
		}
	},

	/**
	 * The curated models, then the key's other `gemini-` models, reverse
	 * alphabetically (newest first by Google's naming: the API gives no
	 * creation time); the curated ones alone without a key or when the
	 * listing fails.
	 */
	async listModels(apiKey, _extra, transport) {
		const supported: string[] = [...GEMINI_CONFIG.SUPPORTED_MODELS];
		if (!apiKey) return supported;
		let models: unknown[];
		try {
			models = await listGeminiModels(transport, apiKey);
		} catch {
			return supported;
		}
		const known = new Set(supported);
		const others = models
			.map((model) => (isRecord(model) ? model.name : undefined))
			.filter(
				(name): name is string =>
					typeof name === "string" &&
					name.startsWith("models/gemini-") &&
					!known.has(name.slice("models/".length)),
			)
			.map((name) => name.slice("models/".length))
			.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
		return [...supported, ...others];
	},

	recommendedModels() {
		return new Set(GEMINI_CONFIG.SUPPORTED_MODELS);
	},
};
