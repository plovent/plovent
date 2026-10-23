/**
 * The Gemini adapter, held to PostHog's tests of it at 019dfc5109
 * (products/ai_observability/backend/llm/providers/test/
 * test_gemini_adapter.py), each test named after PostHog's, a parameterized
 * one's rows after their names. Where PostHog patches `genai.Client` and has
 * `models.generate_content` raise google-genai's `ClientError`, these stub
 * `fetch` with the HTTP answer that error is made from.
 *
 * Counts: test_gemini_adapter.py has 10 cases (a parameterized row each), 9
 * ported. Left out: `TestGeminiStreamErrorSurfacing` (1 case), as the judge
 * does not stream and PostHog's playground, which does, is not built.
 *
 * Where Plovent differs by design: a transport failure is whatever `fetch`
 * throws, where PostHog's test raises httpx's `ReadError`; a call without a
 * key is refused, where PostHog falls back to its own key.
 *
 * Plovent's own, marked `plovent:`: the request on the wire, through AI
 * Gateway too (`google-ai-studio`); the `responseSchema` google-genai 1.46.0
 * makes of a format; the answer read; one attempt only; `validateKey` and
 * `listModels`.
 */

import { describe, expect, it } from "vitest";
import {
	AuthenticationError,
	ModelNotFoundError,
	ModelPermissionError,
	ProviderConfigurationError,
	ProviderConnectionError,
	ProviderHttpError,
	QuotaExceededError,
	RateLimitError,
	StructuredOutputParseError,
} from "./errors.ts";
import {
	errorResponse,
	GATEWAY_BASE,
	gatewayed,
	jsonResponse,
	type Reply,
	stubTransport,
} from "./fetch.fixture.ts";
import { GEMINI_CONFIG, geminiAdapter, geminiResponseSchema } from "./gemini.ts";
import { isRecord } from "./structured.ts";
import type { ChatRequest, ResponseFormat } from "./types.ts";

const CREDENTIALS = { api_key: "test-key" };

const request = (overrides: Partial<ChatRequest> = {}): ChatRequest => ({
	provider: "gemini",
	model: "gemini-2.0-flash-lite",
	system: "s",
	messages: [{ role: "user", content: "hi" }],
	...overrides,
});

/** PostHog's `_make_client_error`: google-genai's `ClientError(code, {"error": {...}})`, as the API answers it. */
const clientError = (code: number, status: string, message: string) =>
	jsonResponse({ error: { code, status, message } }, code);

/** A `generateContent` answer: one candidate, its parts, and usage metadata. */
const generated = (
	parts: Record<string, unknown>[],
	usage: Record<string, unknown> | null = null,
) =>
	jsonResponse({
		candidates: [{ content: { parts, role: "model" }, finishReason: "STOP", index: 0 }],
		...(usage ? { usageMetadata: usage } : {}),
		modelVersion: "gemini-2.0-flash-lite",
	});

async function complete(replies: readonly Reply[], overrides: Partial<ChatRequest> = {}) {
	const { transport, sent } = stubTransport(replies);
	const response = await geminiAdapter.complete(request(overrides), CREDENTIALS, transport);
	return { response, sent };
}

/** PostHog's `BooleanEvalResult` as the judge's boolean format: `reasoning: str; verdict: bool`. */
const BooleanEvalResult: ResponseFormat<{ reasoning: string; verdict: boolean }> = {
	name: "BooleanEvalResult",
	schema: {
		description: "Structured output for boolean evaluation results",
		properties: {
			reasoning: { title: "Reasoning", type: "string" },
			verdict: { title: "Verdict", type: "boolean" },
		},
		required: ["reasoning", "verdict"],
		title: "BooleanEvalResult",
		type: "object",
	},
	parse(value) {
		if (
			!isRecord(value) ||
			typeof value.reasoning !== "string" ||
			typeof value.verdict !== "boolean"
		)
			throw new StructuredOutputParseError("2 validation errors for BooleanEvalResult");
		return { reasoning: value.reasoning, verdict: value.verdict };
	},
};

describe("TestGeminiRecommendedModels", () => {
	it("test_recommended_models_equals_supported_models", () => {
		expect(geminiAdapter.recommendedModels()).toEqual(new Set(GEMINI_CONFIG.SUPPORTED_MODELS));
	});
});

describe("TestGeminiAdapterErrorMapping", () => {
	it.each([
		// A retired or deprecated model: Google answers a 404, or a message saying it is gone.
		["404_not_found", 404, "NOT_FOUND", "model not found", ModelNotFoundError],
		[
			"deprecated_message",
			400,
			"INVALID_ARGUMENT",
			"This model is no longer available",
			ModelNotFoundError,
		],
		["403_permission", 403, "PERMISSION_DENIED", "permission denied", ModelPermissionError],
		["401_auth", 401, "UNAUTHENTICATED", "invalid api key", AuthenticationError],
		["429_rate_limit", 429, "RESOURCE_EXHAUSTED", "rate limit exceeded", RateLimitError],
		// A cancelled call is retryable, so it shares the transport lane.
		["499_cancelled", 499, "CANCELLED", "The operation was cancelled.", ProviderConnectionError],
		["cancelled_message", 400, "UNKNOWN", "The operation was cancelled.", ProviderConnectionError],
	])("test_api_error_is_mapped_to_llm_error %s", async (_name, code, status, text, expected) => {
		await expect(complete([clientError(code, status, text)])).rejects.toBeInstanceOf(expected);
	});

	it("test_transport_error_is_mapped_to_provider_connection_error", async () => {
		// A reset connection is not an API error: unmapped, it escaped as an unknown failure.
		await expect(
			complete([new TypeError("[Errno 104] Connection reset by peer")]),
		).rejects.toBeInstanceOf(ProviderConnectionError);
	});
});

describe("Plovent: the request on the wire", () => {
	it("posts generateContent with the key, the conversation, the system prompt and a temperature of 0", async () => {
		const { sent } = await complete([generated([{ text: "hello" }])], {
			model: "gemini-2.5-flash",
			messages: [
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "hello" },
				{ role: "user", content: "again" },
			],
		});
		expect(sent[0]?.url).toBe(
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
		);
		expect(sent[0]?.method).toBe("POST");
		expect(sent[0]?.headers).toMatchObject({
			"x-goog-api-key": "test-key",
			"content-type": "application/json",
		});
		expect(sent[0]?.body).toEqual({
			contents: [
				{ parts: [{ text: "hi" }], role: "user" },
				{ parts: [{ text: "hello" }], role: "model" },
				{ parts: [{ text: "again" }], role: "user" },
			],
			systemInstruction: { parts: [{ text: "s" }], role: "user" },
			generationConfig: { temperature: 0 },
		});
	});

	it("leaves out an empty system prompt, and sends the temperature and output limit asked for", async () => {
		const { sent } = await complete([generated([{ text: "x" }])], {
			system: null,
			temperature: 0.7,
			maxTokens: 300,
		});
		const body = sent[0]?.body as Record<string, unknown>;
		expect(body).not.toHaveProperty("systemInstruction");
		expect(body.generationConfig).toEqual({ temperature: 0.7, maxOutputTokens: 300 });
	});

	it("does not prefix a model already named under models/", async () => {
		const { sent } = await complete([generated([{ text: "x" }])], {
			model: "models/gemini-2.5-pro",
		});
		expect(sent[0]?.url).toBe(
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
		);
	});

	it("asks for JSON with the schema google-genai makes of the format", async () => {
		const { sent, response } = await complete(
			[generated([{ text: '{"reasoning": "It is.", "verdict": true}' }])],
			{ responseFormat: BooleanEvalResult },
		);
		const body = sent[0]?.body as Record<string, unknown> | undefined;
		expect(body?.generationConfig).toEqual({
			temperature: 0,
			responseMimeType: "application/json",
			responseSchema: {
				description: "Structured output for boolean evaluation results",
				properties: {
					reasoning: { title: "Reasoning", type: "STRING" },
					verdict: { title: "Verdict", type: "BOOLEAN" },
				},
				property_ordering: ["reasoning", "verdict"],
				required: ["reasoning", "verdict"],
				title: "BooleanEvalResult",
				type: "OBJECT",
			},
		});
		expect(response.parsed).toEqual({ reasoning: "It is.", verdict: true });
	});

	it("goes through AI Gateway's endpoint for Google AI Studio where the deployment names one", async () => {
		const { transport, sent } = stubTransport([generated([{ text: "x" }])], gatewayed(null));
		await geminiAdapter.complete(request({ model: "gemini-2.5-flash" }), CREDENTIALS, transport);
		expect(sent[0]?.url).toBe(
			`${GATEWAY_BASE}/google-ai-studio/v1beta/models/gemini-2.5-flash:generateContent`,
		);
		expect(sent[0]?.headers["x-goog-api-key"]).toBe("test-key");
		expect(sent[0]?.headers["cf-aig-collect-log"]).toBe("false");
		expect(sent[0]?.headers).not.toHaveProperty("cf-aig-authorization");
	});

	it("refuses a call without a key", async () => {
		const { transport, sent } = stubTransport([]);
		await expect(geminiAdapter.complete(request(), null, transport)).rejects.toBeInstanceOf(
			ProviderConfigurationError,
		);
		expect(sent).toEqual([]);
	});
});

describe("Plovent: the answer", () => {
	it("joins the first candidate's text parts, leaving thoughts out, and reads the usage metadata", async () => {
		const { response } = await complete([
			generated([{ text: "thinking...", thought: true }, { text: "Hello" }, { text: ", world" }], {
				promptTokenCount: 12,
				candidatesTokenCount: 4,
				totalTokenCount: 30,
			}),
		]);
		expect(response).toEqual({
			content: "Hello, world",
			model: "gemini-2.0-flash-lite",
			usage: { input_tokens: 12, output_tokens: 4, total_tokens: 30 },
			parsed: null,
		});
	});

	it("has no usage without usage metadata, and no text without candidates", async () => {
		const { response } = await complete([
			jsonResponse({ promptFeedback: { blockReason: "SAFETY" } }),
		]);
		expect(response).toEqual({
			content: "",
			model: "gemini-2.0-flash-lite",
			usage: null,
			parsed: null,
		});
	});

	it("calls a reply that is not the format's JSON unreadable", async () => {
		for (const text of ["not json", '{"reasoning": "r"}']) {
			const failure = complete([generated([{ text }])], { responseFormat: BooleanEvalResult });
			await expect(failure).rejects.toBeInstanceOf(StructuredOutputParseError);
			await expect(failure).rejects.toThrow("Failed to parse structured output");
		}
	});
});

describe("Plovent: errors", () => {
	it("keeps an error PostHog does not map as the provider's, with google-genai's message", async () => {
		const failure = complete([clientError(500, "INTERNAL", "An internal error has occurred.")]);
		await expect(failure).rejects.toBeInstanceOf(ProviderHttpError);
		await expect(failure).rejects.toMatchObject({
			status: 500,
			body: {
				error: { code: 500, status: "INTERNAL", message: "An internal error has occurred." },
			},
			message:
				"500 INTERNAL. {'error': {'code': 500, 'status': 'INTERNAL', 'message': 'An internal error has occurred.'}}",
		});
	});

	it("tells a spent quota from a rate limit, and a bad key from the message", async () => {
		await expect(
			complete([
				clientError(
					429,
					"RESOURCE_EXHAUSTED",
					"You exceeded your current quota, please check your plan and billing details.",
				),
			]),
		).rejects.toBeInstanceOf(QuotaExceededError);
		await expect(
			complete([
				clientError(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key."),
			]),
		).rejects.toBeInstanceOf(AuthenticationError);
	});

	it("reads an answer that is not JSON as its text and reason phrase", async () => {
		const failure = complete([
			new Response("upstream down", { status: 503, statusText: "Service Unavailable" }),
		]);
		await expect(failure).rejects.toMatchObject({
			status: 503,
			body: { message: "upstream down", status: "Service Unavailable" },
			message:
				"503 Service Unavailable. {'message': 'upstream down', 'status': 'Service Unavailable'}",
		});
	});

	it("makes one attempt, as google-genai does without retry options", async () => {
		const { transport, sent } = stubTransport([
			clientError(503, "UNAVAILABLE", "overloaded"),
			generated([{ text: "late" }]),
		]);
		await expect(geminiAdapter.complete(request(), CREDENTIALS, transport)).rejects.toBeInstanceOf(
			ProviderHttpError,
		);
		expect(sent).toHaveLength(1);
	});
});

describe("Plovent: the response schema", () => {
	it("folds a null variant into nullable, as handle_null_fields does", () => {
		expect(
			geminiResponseSchema({
				properties: {
					reasoning: { title: "Reasoning", type: "string" },
					score: { anyOf: [{ type: "number" }, { type: "null" }], title: "Score" },
				},
				required: ["reasoning", "score"],
				title: "NumericWithNAEvalResult",
				type: "object",
			}),
		).toEqual({
			properties: {
				reasoning: { title: "Reasoning", type: "STRING" },
				score: { nullable: true, title: "Score", type: "NUMBER" },
			},
			property_ordering: ["reasoning", "score"],
			required: ["reasoning", "score"],
			title: "NumericWithNAEvalResult",
			type: "OBJECT",
		});
	});

	it("keeps a union of several types as any_of, and drops a null default", () => {
		expect(
			geminiResponseSchema({
				anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }],
				default: null,
				title: "Mixed",
			}),
		).toEqual({
			any_of: [{ type: "STRING" }, { type: "INTEGER" }],
			nullable: true,
			title: "Mixed",
		});
	});

	it("inlines $defs, makes a one-value const an enum, and dumps by field name", () => {
		expect(
			geminiResponseSchema({
				$defs: {
					Category: {
						properties: { key: { const: "billing", title: "Key", type: "string" } },
						required: ["key"],
						title: "Category",
						type: "object",
					},
				},
				properties: {
					categories: {
						items: { $ref: "#/$defs/Category" },
						maxItems: 3,
						title: "Categories",
						type: "array",
					},
				},
				required: ["categories"],
				title: "Result",
				type: "object",
			}),
		).toEqual({
			properties: {
				categories: {
					items: {
						properties: { key: { enum: ["billing"], title: "Key", type: "STRING" } },
						required: ["key"],
						title: "Category",
						type: "OBJECT",
					},
					max_items: 3,
					title: "Categories",
					type: "ARRAY",
				},
			},
			required: ["categories"],
			title: "Result",
			type: "OBJECT",
		});
	});

	it("refuses what the Gemini API and google-genai's Schema refuse, and leaves the format alone", () => {
		expect(() =>
			geminiResponseSchema({ type: "object", additionalProperties: { type: "string" } }),
		).toThrow("additionalProperties is not supported in the Gemini API.");
		expect(() => geminiResponseSchema({ type: "number", exclusiveMinimum: 0 })).toThrow(
			"Extra inputs are not permitted",
		);
		expect(geminiResponseSchema({ type: "object", additionalProperties: false })).toEqual({
			additional_properties: false,
			type: "OBJECT",
		});
		const schema = structuredClone(BooleanEvalResult.schema);
		geminiResponseSchema(schema);
		expect(schema).toEqual(BooleanEvalResult.schema);
	});
});

describe("Plovent: validateKey and listModels", () => {
	it("lists the key's models to check it: any failure is an invalid key", async () => {
		const good = stubTransport([jsonResponse({ models: [{ name: "models/gemini-2.5-flash" }] })]);
		expect(await geminiAdapter.validateKey("key", {}, good.transport)).toEqual(["ok", null]);
		expect(good.sent[0]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/models");
		expect(good.sent[0]?.method).toBe("GET");
		expect(good.sent[0]?.headers["x-goog-api-key"]).toBe("key");
		for (const reply of [
			errorResponse(400, "API key not valid. Please pass a valid API key."),
			new TypeError("fetch failed"),
		]) {
			const { transport } = stubTransport([reply]);
			expect(await geminiAdapter.validateKey("key", {}, transport)).toEqual([
				"invalid",
				"Invalid API key",
			]);
		}
	});

	it("lists the curated models, then the key's other gemini models, reverse alphabetically, every page", async () => {
		const { transport, sent } = stubTransport([
			jsonResponse({
				models: [
					{ name: "models/gemini-2.5-flash" },
					{ name: "models/gemini-3.5-flash" },
					{ name: "models/embedding-001" },
					{ name: "models/gemini-exp-1206" },
				],
				nextPageToken: "page/2",
			}),
			jsonResponse({ models: [{ name: "models/gemini-2.0-flash-001" }] }),
		]);
		expect(await geminiAdapter.listModels("key", {}, transport)).toEqual([
			...GEMINI_CONFIG.SUPPORTED_MODELS,
			"gemini-exp-1206",
			"gemini-3.5-flash",
			"gemini-2.0-flash-001",
		]);
		expect(sent[1]?.url).toBe(
			"https://generativelanguage.googleapis.com/v1beta/models?pageToken=page%2F2",
		);
	});

	it("lists only the curated models without a key or when the listing fails", async () => {
		const none = stubTransport([]);
		expect(await geminiAdapter.listModels(null, {}, none.transport)).toEqual(
			GEMINI_CONFIG.SUPPORTED_MODELS,
		);
		expect(none.sent).toEqual([]);
		const failing = stubTransport([errorResponse(403, "forbidden")]);
		expect(await geminiAdapter.listModels("key", {}, failing.transport)).toEqual(
			GEMINI_CONFIG.SUPPORTED_MODELS,
		);
	});
});
