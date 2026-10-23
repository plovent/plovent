/**
 * PostHog's tests of its OpenAI adapter
 * (`products/ai_observability/backend/llm/providers/test/test_openai_adapter.py`
 * at 019dfc5109), the SDK's client stubbed there and `fetch` here, so each
 * failure is the answer the provider would send. 19 of its 23 cases:
 *
 * - `TestBuildAnalyticsKwargs` (4) is left out: PostHog's telemetry through
 *   its wrapped SDK clients, which nothing here has.
 * - `test_responses_only_model_is_not_picker_eligible` keeps its first half;
 *   the second is about the playground's reasoning-model list, not kept.
 * - `TestOpenAIStreamErrorSurfacing` (5) checks the copy a streamed failure
 *   carries. Nothing streams here, so the same failures are thrown by
 *   `complete`, and their copy is `userFacingErrorMessage`'s.
 * - Where PostHog's test expects the SDK's own `APIStatusError` to escape, an
 *   unmapped status here is a `ProviderHttpError` with the status and body.
 *
 * And Plovent's own, held to the openai SDK PostHog pins (2.30.0), run once
 * against a mock transport to record what it does: the request
 * `chat.completions.parse` sends and the strict schema in it (PostHog's
 * judge models among the schemas), the text of its errors, how it reads a
 * reply and its usage, its retries and their waits; the fallback for a model
 * without structured outputs; the rest of `_mapped_error`; `validate_key`,
 * which PostHog's tests leave untested; and the adapter behind AI Gateway.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { pythonJsonDumps } from "../python.ts";
import { userFacingErrorMessage } from "./errorcopy.ts";
import {
	AuthenticationError,
	ContextWindowExceededError,
	LlmError,
	ModelNotFoundError,
	ModelPermissionError,
	OutputTokenLimitError,
	ProviderConfigurationError,
	ProviderConnectionError,
	ProviderHttpError,
	QuotaExceededError,
	RateLimitError,
	RetryableRateLimitError,
	StructuredOutputParseError,
} from "./errors.ts";
import {
	chatCompletion,
	drippingResponse,
	errorResponse,
	GATEWAY_BASE,
	gatewayed,
	jsonResponse,
	stubTransport,
	Verdict,
	VerdictWithNA,
} from "./fetch.fixture.ts";
import { OPENAI_CONFIG, openaiAdapter, toStrictJsonSchema } from "./openai.ts";
import type { ChatRequest, ModelTransport } from "./types.ts";

const KEY = { api_key: "sk-test" };

const request = (overrides: Partial<ChatRequest> = {}): ChatRequest => ({
	provider: "openai",
	model: "gpt-5-mini",
	system: "s",
	messages: [{ role: "user", content: "x" }],
	...overrides,
});

/** A call run to its end with the SDK's retry waits moved on by the fake clock. */
async function settled<T>(promise: Promise<T>, ms = 10_000): Promise<T> {
	const outcome = promise.then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error }),
	);
	await vi.advanceTimersByTimeAsync(ms);
	const result = await outcome;
	if (!result.ok) throw result.error;
	return result.value;
}

/** An error of a class, with a message: errors here also carry what caused them. */
function expectError(error: unknown, kind: new (...args: never[]) => Error, message: string): void {
	expect(error).toBeInstanceOf(kind);
	expect((error as Error).message).toBe(message);
}

/** What a call threw. */
async function thrown(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("The call did not fail");
}

afterEach(() => {
	vi.useRealTimers();
});

describe("TestOpenAIRecommendedModels", () => {
	it("test_recommended_models_equals_supported_models", () => {
		expect(openaiAdapter.recommendedModels()).toEqual(new Set(OPENAI_CONFIG.SUPPORTED_MODELS));
	});
});

describe("TestOpenAIListModels", () => {
	it.each([...OPENAI_CONFIG.RESPONSES_ONLY_MODELS].sort())(
		"test_responses_only_model_is_not_picker_eligible (%s)",
		(model) => {
			expect(OPENAI_CONFIG.SUPPORTED_MODELS).not.toContain(model);
		},
	);

	it("test_list_models_without_key_returns_supported_models", async () => {
		const { transport, sent } = stubTransport([]);
		expect(await openaiAdapter.listModels(null, {}, transport)).toEqual(
			OPENAI_CONFIG.SUPPORTED_MODELS,
		);
		expect(sent).toEqual([]);
	});

	it("test_list_models_excludes_responses_only_models_from_api_discovery", async () => {
		const { transport } = stubTransport([
			jsonResponse({
				object: "list",
				data: [
					{ id: "o3-pro", created: 300 },
					{ id: "gpt-5-pro", created: 200 },
					{ id: "gpt-6-future", created: 100 },
				],
			}),
		]);
		const result = await openaiAdapter.listModels("sk-test", {}, transport);
		expect(result).toContain("gpt-6-future");
		for (const model of OPENAI_CONFIG.RESPONSES_ONLY_MODELS) expect(result).not.toContain(model);
	});
});

describe("TestOpenAIAdapterErrorMapping", () => {
	const plain = request({ model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] });

	it("test_402_is_mapped_to_quota_exceeded", async () => {
		const { transport } = stubTransport([
			errorResponse(402, "This request requires more credits, or fewer max_tokens.", { code: 402 }),
		]);
		await expect(openaiAdapter.complete(plain, KEY, transport)).rejects.toThrow(
			expect.objectContaining({
				name: "QuotaExceededError",
				message: expect.stringMatching(/credits/),
			}),
		);
	});

	it("test_non_402_status_error_is_not_swallowed", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { transport } = stubTransport([
			errorResponse(500, "server error", { code: 500 }),
			errorResponse(500, "server error", { code: 500 }),
			errorResponse(500, "server error", { code: 500 }),
		]);
		const error = await thrown(settled(openaiAdapter.complete(plain, KEY, transport)));
		expect(error).toBeInstanceOf(ProviderHttpError);
		expect((error as ProviderHttpError).status).toBe(500);
	});

	it.each([
		[
			"openai_context_length_exceeded",
			{
				message:
					"Input tokens exceed the configured limit of 272000 tokens. Your messages resulted in 300826 tokens. Please reduce the length of the messages.",
				code: "context_length_exceeded",
			},
		],
		[
			"openrouter_prompt_too_long",
			{ message: "prompt is too long: 212618 tokens > 200000 maximum" },
		],
	])(
		"test_structured_context_window_400_maps_to_context_window_exceeded (%s)",
		async (_name, body) => {
			const { transport, sent } = stubTransport([jsonResponse({ error: body }, 400)]);
			await expect(
				openaiAdapter.complete(request({ responseFormat: Verdict }), KEY, transport),
			).rejects.toBeInstanceOf(ContextWindowExceededError);
			// Not taken for a model without structured outputs: no second request.
			expect(sent).toHaveLength(1);
		},
	);

	it("names a 400 about the context window that also names response_format the context window", async () => {
		// PostHog asks about the context window before it reads `response_format` as a cue for its fallback.
		const { transport, sent } = stubTransport([
			errorResponse(
				400,
				"This model's maximum context length is 8192 tokens, but your messages and response_format resulted in 9000 tokens.",
			),
		]);
		await expect(
			openaiAdapter.complete(request({ responseFormat: Verdict }), KEY, transport),
		).rejects.toBeInstanceOf(ContextWindowExceededError);
		expect(sent).toHaveLength(1);
	});

	it("test_structured_output_parse_errors_map_to_parse_error", async () => {
		const { transport } = stubTransport([
			jsonResponse(chatCompletion(JSON.stringify({ applicable: true, verdict: null }))),
		]);
		await expect(
			openaiAdapter.complete(request({ responseFormat: VerdictWithNA }), KEY, transport),
		).rejects.toBeInstanceOf(StructuredOutputParseError);
	});

	it.each([
		[
			"length_finish_reason",
			() => jsonResponse(chatCompletion('{"verd', { finishReason: "length" })),
		],
		[
			"output_limit_400",
			() =>
				errorResponse(
					400,
					"Could not finish the message because max_tokens or model output limit was reached. Please try again with higher max_tokens.",
				),
		],
	])("test_output_limit_failures_map_to_output_token_limit (%s)", async (_name, reply) => {
		const { transport } = stubTransport([reply()]);
		await expect(
			openaiAdapter.complete(request({ responseFormat: Verdict }), KEY, transport),
		).rejects.toBeInstanceOf(OutputTokenLimitError);
	});
});

describe("TestOpenAIStreamErrorSurfacing", () => {
	it("test_model_404_yields_actionable_message_instead_of_raw_sdk_text", async () => {
		const { transport } = stubTransport([errorResponse(404, "does not exist")]);
		const error = await thrown(
			openaiAdapter.complete(
				request({ model: "gpt-4-turbo-2024-04-09", messages: [{ role: "user", content: "hi" }] }),
				KEY,
				transport,
			),
		);
		expect(error).toBeInstanceOf(ModelNotFoundError);
		const copy = userFacingErrorMessage(error);
		expect(copy).toBe(
			"Model 'gpt-4-turbo-2024-04-09' is not available. Pick a different model and try again.",
		);
		expect(copy).not.toContain("Error code: 404");
	});

	it.each([
		[
			"unsupported_temperature",
			"Unsupported value: 'temperature' does not support 0.7 with this model.",
		],
		[
			"invalid_token_limit",
			"Invalid 'max_output_tokens': integer below minimum value. Expected >= 16, got 8.",
		],
		[
			"excessive_token_limit",
			"Requested max_tokens exceeds the model output limit. Reduce max_tokens.",
		],
		[
			"higher_token_setting",
			"This model does not support higher max_tokens values. Reduce max_tokens.",
		],
	])(
		"test_unmapped_400_keeps_the_providers_reason_instead_of_telling_the_user_to_retry (%s)",
		async (_name, detail) => {
			const { transport } = stubTransport([errorResponse(400, detail)]);
			const error = await thrown(
				openaiAdapter.complete(
					request({ model: "gpt-5", messages: [{ role: "user", content: "hi" }] }),
					KEY,
					transport,
				),
			);
			expect(error).toBeInstanceOf(ProviderHttpError);
			const copy = userFacingErrorMessage(error);
			expect(copy).toContain(detail);
			expect(copy).not.toContain("Error code: 400");
		},
	);
});

describe("chat.completions.parse, as the SDK sends it", () => {
	it("sends the strict schema, the system prompt first, and nothing else", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion('{"verdict": true}'))]);
		await openaiAdapter.complete(
			request({ messages: [{ role: "user", content: "hi" }], responseFormat: Verdict }),
			KEY,
			transport,
		);
		expect(sent).toHaveLength(1);
		const [sentRequest] = sent;
		expect(sentRequest?.method).toBe("POST");
		expect(sentRequest?.url).toBe("https://api.openai.com/v1/chat/completions");
		expect(sentRequest?.headers).toEqual({
			accept: "application/json",
			"content-type": "application/json",
			authorization: "Bearer sk-test",
		});
		expect(sentRequest?.redirect).toBe("follow");
		// What the SDK sent for the same call, recorded.
		expect(JSON.stringify(sentRequest?.body)).toBe(
			JSON.stringify(
				JSON.parse(
					`{"messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "hi"}], "model": "gpt-5-mini", "response_format": {"type": "json_schema", "json_schema": {"schema": {"properties": {"verdict": {"title": "Verdict", "type": "boolean"}}, "required": ["verdict"], "title": "_Verdict", "type": "object", "additionalProperties": false}, "name": "_Verdict", "strict": true}}, "stream": false}`,
				),
			),
		);
	});

	it("sends no system message for an empty system prompt", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion('{"verdict": true}'))]);
		await openaiAdapter.complete(request({ system: "", responseFormat: Verdict }), KEY, transport);
		const body = sent[0]?.body as { messages: unknown[] } | undefined;
		expect(body?.messages).toEqual([{ role: "user", content: "x" }]);
	});

	it("reads the reply, the request's model, and the tokens used, the cached ones too", async () => {
		const { transport } = stubTransport([jsonResponse(chatCompletion('{"verdict": true}'))]);
		expect(
			await openaiAdapter.complete(request({ responseFormat: Verdict }), KEY, transport),
		).toEqual({
			content: '{"verdict":true}',
			model: "gpt-5-mini",
			usage: {
				input_tokens: 10,
				output_tokens: 5,
				total_tokens: 15,
				cache_read_tokens: 3,
				cache_write_tokens: 0,
			},
			parsed: { verdict: true },
		});
	});

	it("answers no usage where the reply has none", async () => {
		const { transport } = stubTransport([
			jsonResponse(chatCompletion('{"verdict": true}', { usage: null })),
		]);
		const response = await openaiAdapter.complete(
			request({ responseFormat: Verdict }),
			KEY,
			transport,
		);
		expect(response.usage).toBeNull();
	});

	it.each([
		["a refusal", chatCompletion('{"verdict": true}', { refusal: "I can't help with that." })],
		["no content", chatCompletion(null)],
	])("leaves parsed null for %s", async (_name, body) => {
		const { transport } = stubTransport([jsonResponse(body)]);
		const response = await openaiAdapter.complete(
			request({ responseFormat: Verdict }),
			KEY,
			transport,
		);
		expect(response.parsed).toBeNull();
		expect(response.content).toBe("");
	});

	it("reads a reply that is not JSON as unparsable", async () => {
		const { transport } = stubTransport([jsonResponse(chatCompletion("not json"))]);
		const error = await thrown(
			openaiAdapter.complete(request({ responseFormat: Verdict }), KEY, transport),
		);
		expect(error).toBeInstanceOf(StructuredOutputParseError);
		expect((error as Error).message).toMatch(/^Failed to parse structured output: /);
	});

	it("refuses content that is not text, as pydantic refuses JSON input that is not a string", async () => {
		// A list holding the reply's text would read as that text, were it turned into a string.
		const reply = {
			...chatCompletion(null),
			choices: [
				{
					index: 0,
					finish_reason: "stop",
					message: { role: "assistant", content: ['{"verdict": true}'] },
				},
			],
		};
		const { transport } = stubTransport([jsonResponse(reply)]);
		const error = await thrown(
			openaiAdapter.complete(request({ responseFormat: Verdict }), KEY, transport),
		);
		expect(error).toBeInstanceOf(StructuredOutputParseError);
		expect((error as Error).message).toBe(
			"Failed to parse structured output: JSON input should be string, bytes or bytearray",
		);
	});

	it("says what the SDK says of a reply cut off at the output limit, its usage too", async () => {
		const { transport } = stubTransport([
			jsonResponse(chatCompletion('{"verd', { finishReason: "length" })),
		]);
		const error = await thrown(
			openaiAdapter.complete(request({ responseFormat: Verdict }), KEY, transport),
		);
		expect((error as Error).message).toBe(
			"Could not parse response content as the length limit was reached - CompletionUsage(completion_tokens=5, prompt_tokens=10, total_tokens=15, completion_tokens_details=None, prompt_tokens_details=PromptTokensDetails(audio_tokens=None, cached_tokens=3))",
		);
	});

	it("leaves a reply the content filter stopped unnamed by the taxonomy", async () => {
		const { transport } = stubTransport([
			jsonResponse(chatCompletion(null, { finishReason: "content_filter" })),
		]);
		const error = await thrown(
			openaiAdapter.complete(request({ responseFormat: Verdict }), KEY, transport),
		);
		expect(error).toBeInstanceOf(LlmError);
		expect((error as Error).name).toBe("LlmError");
		expect((error as Error).message).toBe(
			"Could not parse response content as the request was rejected by the content filter",
		);
	});
});

/** Schemas and what the SDK's `to_strict_json_schema` made of them, recorded: PostHog's judge models among them. */
const STRICT_SCHEMAS: [name: string, plain: string, strict: string][] = [
	[
		"_VerdictWithNA: a None default dropped, every property required",
		`{"properties": {"applicable": {"title": "Applicable", "type": "boolean"}, "verdict": {"anyOf": [{"type": "boolean"}, {"type": "null"}], "default": null, "title": "Verdict"}}, "required": ["applicable"], "title": "_VerdictWithNA", "type": "object"}`,
		`{"properties": {"applicable": {"title": "Applicable", "type": "boolean"}, "verdict": {"anyOf": [{"type": "boolean"}, {"type": "null"}], "title": "Verdict"}}, "required": ["applicable", "verdict"], "title": "_VerdictWithNA", "type": "object", "additionalProperties": false}`,
	],
	[
		"BooleanEvalResult",
		`{"description": "Structured output for boolean evaluation results", "properties": {"reasoning": {"title": "Reasoning", "type": "string"}, "verdict": {"title": "Verdict", "type": "boolean"}}, "required": ["reasoning", "verdict"], "title": "BooleanEvalResult", "type": "object"}`,
		`{"description": "Structured output for boolean evaluation results", "properties": {"reasoning": {"title": "Reasoning", "type": "string"}, "verdict": {"title": "Verdict", "type": "boolean"}}, "required": ["reasoning", "verdict"], "title": "BooleanEvalResult", "type": "object", "additionalProperties": false}`,
	],
	[
		"NumericWithNAEvalResult",
		`{"properties": {"reasoning": {"title": "Reasoning", "type": "string"}, "score": {"anyOf": [{"type": "number"}, {"type": "null"}], "title": "Score"}}, "required": ["reasoning", "score"], "title": "NumericWithNAEvalResult", "type": "object"}`,
		`{"properties": {"reasoning": {"title": "Reasoning", "type": "string"}, "score": {"anyOf": [{"type": "number"}, {"type": "null"}], "title": "Score"}}, "required": ["reasoning", "score"], "title": "NumericWithNAEvalResult", "type": "object", "additionalProperties": false}`,
	],
	[
		"CategoricalWithNAEvalResult",
		`{"properties": {"reasoning": {"title": "Reasoning", "type": "string"}, "categories": {"anyOf": [{"items": {"type": "string"}, "type": "array"}, {"type": "null"}], "title": "Categories"}}, "required": ["reasoning", "categories"], "title": "CategoricalWithNAEvalResult", "type": "object"}`,
		`{"properties": {"reasoning": {"title": "Reasoning", "type": "string"}, "categories": {"anyOf": [{"items": {"type": "string"}, "type": "array"}, {"type": "null"}], "title": "Categories"}}, "required": ["reasoning", "categories"], "title": "CategoricalWithNAEvalResult", "type": "object", "additionalProperties": false}`,
	],
	[
		"nested models: $defs made strict, a lone $ref kept",
		`{"$defs": {"Inner": {"properties": {"key": {"title": "Key", "type": "string"}, "score": {"anyOf": [{"type": "number"}, {"type": "null"}], "default": null, "title": "Score"}}, "required": ["key"], "title": "Inner", "type": "object"}}, "properties": {"reasoning": {"title": "Reasoning", "type": "string"}, "outcome": {"enum": ["pass", "fail", "not_applicable"], "title": "Outcome", "type": "string"}, "items": {"items": {"$ref": "#/$defs/Inner"}, "title": "Items", "type": "array"}, "best": {"$ref": "#/$defs/Inner"}, "maybe": {"anyOf": [{"$ref": "#/$defs/Inner"}, {"type": "null"}], "default": null}}, "required": ["reasoning", "outcome", "items", "best"], "title": "Outer", "type": "object"}`,
		`{"$defs": {"Inner": {"properties": {"key": {"title": "Key", "type": "string"}, "score": {"anyOf": [{"type": "number"}, {"type": "null"}], "title": "Score"}}, "required": ["key", "score"], "title": "Inner", "type": "object", "additionalProperties": false}}, "properties": {"reasoning": {"title": "Reasoning", "type": "string"}, "outcome": {"enum": ["pass", "fail", "not_applicable"], "title": "Outcome", "type": "string"}, "items": {"items": {"$ref": "#/$defs/Inner"}, "title": "Items", "type": "array"}, "best": {"$ref": "#/$defs/Inner"}, "maybe": {"anyOf": [{"$ref": "#/$defs/Inner"}, {"type": "null"}]}}, "required": ["reasoning", "outcome", "items", "best", "maybe"], "title": "Outer", "type": "object", "additionalProperties": false}`,
	],
	[
		"a $ref beside a description inlined, a map's value schema kept",
		`{"$defs": {"Inner": {"properties": {"key": {"title": "Key", "type": "string"}}, "required": ["key"], "title": "Inner", "type": "object"}}, "properties": {"best": {"$ref": "#/$defs/Inner", "description": "the best one"}, "counts": {"additionalProperties": {"type": "integer"}, "title": "Counts", "type": "object"}, "open": {"additionalProperties": true, "title": "Open", "type": "object"}}, "required": ["best", "counts", "open"], "title": "Described", "type": "object"}`,
		`{"$defs": {"Inner": {"properties": {"key": {"title": "Key", "type": "string"}}, "required": ["key"], "title": "Inner", "type": "object", "additionalProperties": false}}, "properties": {"best": {"description": "the best one", "properties": {"key": {"title": "Key", "type": "string"}}, "required": ["key"], "title": "Inner", "type": "object", "additionalProperties": false}, "counts": {"additionalProperties": {"type": "integer"}, "title": "Counts", "type": "object"}, "open": {"additionalProperties": true, "title": "Open", "type": "object"}}, "required": ["best", "counts", "open"], "title": "Described", "type": "object", "additionalProperties": false}`,
	],
	[
		"a single allOf folded in",
		`{"type": "object", "properties": {"a": {"allOf": [{"type": "string", "default": null}], "description": "d"}}, "$defs": {}}`,
		`{"type": "object", "properties": {"a": {"description": "d", "type": "string"}}, "$defs": {}, "additionalProperties": false, "required": ["a"]}`,
	],
	[
		"definitions made strict, an open object left open",
		`{"type": "object", "additionalProperties": true, "properties": {"a": {"type": "object", "properties": {"b": {"type": "integer", "default": null}}}}, "definitions": {"D": {"type": "object", "properties": {"x": {"type": "string"}}}}}`,
		`{"type": "object", "additionalProperties": true, "properties": {"a": {"type": "object", "properties": {"b": {"type": "integer"}}, "additionalProperties": false, "required": ["b"]}}, "definitions": {"D": {"type": "object", "properties": {"x": {"type": "string"}}, "additionalProperties": false, "required": ["x"]}}, "required": ["a"]}`,
	],
];

describe("to_strict_json_schema", () => {
	it.each(STRICT_SCHEMAS)("%s", (_name, plain, strict) => {
		// Compared as text, so the keys' order is the SDK's too.
		expect(JSON.stringify(toStrictJsonSchema(JSON.parse(plain)))).toBe(
			JSON.stringify(JSON.parse(strict)),
		);
	});

	it("leaves the caller's schema as it was", () => {
		const schema = JSON.parse(STRICT_SCHEMAS[0]?.[1] ?? "{}");
		const before = JSON.stringify(schema);
		toStrictJsonSchema(schema);
		expect(JSON.stringify(schema)).toBe(before);
	});
});

describe("_complete_with_json_fallback", () => {
	const refused = () =>
		jsonResponse(
			{
				error: {
					message:
						"Invalid parameter: 'response_format' of type 'json_schema' is not supported with this model.",
					type: "invalid_request_error",
					param: "response_format",
					code: null,
				},
			},
			400,
		);

	it("asks again with the schema, as `json.dumps(indent=2)` writes it, in the system prompt", async () => {
		const { transport, sent } = stubTransport([
			refused(),
			jsonResponse(chatCompletion('```json\n{"applicable": false}\n```')),
		]);
		const response = await openaiAdapter.complete(
			request({ responseFormat: VerdictWithNA }),
			KEY,
			transport,
		);
		expect(response.parsed).toEqual({ applicable: false, verdict: null });
		// The reply as it came, fences and all.
		expect(response.content).toBe('```json\n{"applicable": false}\n```');
		expect(sent).toHaveLength(2);
		// `json.dumps(_VerdictWithNA.model_json_schema(), indent=2)`, recorded.
		const dumped = `{
  "properties": {
    "applicable": {
      "title": "Applicable",
      "type": "boolean"
    },
    "verdict": {
      "anyOf": [
        {
          "type": "boolean"
        },
        {
          "type": "null"
        }
      ],
      "default": null,
      "title": "Verdict"
    }
  },
  "required": [
    "applicable"
  ],
  "title": "_VerdictWithNA",
  "type": "object"
}`;
		expect(pythonJsonDumps(VerdictWithNA.schema, { indent: 2 })).toBe(dumped);
		expect(sent[1]?.body).toEqual({
			messages: [
				{
					role: "system",
					content: `s\n\nYou must respond with valid JSON that matches this schema:\n${dumped}\n\nReturn ONLY the JSON object, no other text or markdown formatting.`,
				},
				{ role: "user", content: "x" },
			],
			model: "gpt-5-mini",
			max_completion_tokens: null,
			temperature: 0,
		});
	});

	it("keeps the request's temperature and output limit", async () => {
		const { transport, sent } = stubTransport([
			refused(),
			jsonResponse(chatCompletion('{"verdict": false}')),
		]);
		await openaiAdapter.complete(
			request({ responseFormat: Verdict, temperature: 0.3, maxTokens: 50, system: null }),
			KEY,
			transport,
		);
		expect(sent[1]?.body).toMatchObject({ temperature: 0.3, max_completion_tokens: 50 });
		const body = sent[1]?.body as { messages: { content: string }[] } | undefined;
		expect(body?.messages[0]?.content).toMatch(/^\n\nYou must respond with valid JSON/);
	});

	it.each([
		["a closed fence", '```json\n{"verdict": true}\n```'],
		["an open fence", '```\n{"verdict": true}'],
		["no fence, with space round it", '  {"verdict": true}\n'],
	])("reads a reply with %s", async (_name, content) => {
		const { transport } = stubTransport([refused(), jsonResponse(chatCompletion(content))]);
		const response = await openaiAdapter.complete(
			request({ responseFormat: Verdict }),
			KEY,
			transport,
		);
		expect(response.parsed).toEqual({ verdict: true });
	});

	it.each([
		["not JSON", "I think it passes."],
		["JSON the format refuses", '{"applicable": true}'],
	])("refuses a reply that is %s", async (_name, content) => {
		const { transport } = stubTransport([refused(), jsonResponse(chatCompletion(content))]);
		const error = await thrown(
			openaiAdapter.complete(request({ responseFormat: VerdictWithNA }), KEY, transport),
		);
		expect(error).toBeInstanceOf(StructuredOutputParseError);
		expect((error as Error).message).toMatch(/^Failed to parse structured output: /);
	});

	it("maps the second request's failure as the first's would be", async () => {
		const { transport } = stubTransport([
			refused(),
			errorResponse(401, "Incorrect API key provided"),
		]);
		await expect(
			openaiAdapter.complete(request({ responseFormat: Verdict }), KEY, transport),
		).rejects.toBeInstanceOf(AuthenticationError);
	});

	it("leaves a 400 naming neither the format nor the schema as the provider's", async () => {
		const { transport, sent } = stubTransport([errorResponse(400, "Invalid 'messages': empty.")]);
		const error = await thrown(
			openaiAdapter.complete(request({ responseFormat: Verdict }), KEY, transport),
		);
		expect(error).toBeInstanceOf(ProviderHttpError);
		expect(sent).toHaveLength(1);
	});
});

describe("_mapped_error", () => {
	const plain = request();

	it.each([
		["401", errorResponse(401, "Incorrect API key provided"), AuthenticationError],
		[
			"403",
			errorResponse(403, "You are not allowed to sample from this model"),
			ModelPermissionError,
		],
		["404", errorResponse(404, "The model `gpt-5-mini` does not exist"), ModelNotFoundError],
		["402", errorResponse(402, "Insufficient credits"), QuotaExceededError],
		[
			"400 naming the output limit",
			errorResponse(
				400,
				"Could not finish the message because max_tokens or model output limit was reached.",
			),
			OutputTokenLimitError,
		],
		[
			"400 naming the context window",
			errorResponse(400, "This model's maximum context length is 128000 tokens."),
			ContextWindowExceededError,
		],
	])("maps a %s", async (_name, reply, expected) => {
		const { transport } = stubTransport([reply]);
		await expect(openaiAdapter.complete(plain, KEY, transport)).rejects.toBeInstanceOf(expected);
	});

	it("names the request's model where a model was refused or not found", async () => {
		const permission = await thrown(
			openaiAdapter.complete(plain, KEY, stubTransport([errorResponse(403, "no")]).transport),
		);
		expectError(
			permission,
			ModelPermissionError,
			"API key doesn't have access to model 'gpt-5-mini'",
		);
		const missing = await thrown(
			openaiAdapter.complete(plain, KEY, stubTransport([errorResponse(404, "no")]).transport),
		);
		expect((missing as ModelNotFoundError).model).toBe("gpt-5-mini");
	});

	it.each([
		["insufficient_quota", "insufficient_quota", QuotaExceededError],
		["any other code", "rate_limit_exceeded", RateLimitError],
	])("maps a 429 with %s, once the SDK's retries are spent", async (_name, code, expected) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const reply = () => errorResponse(429, "Slow down", { code });
		const { transport, sent } = stubTransport([reply(), reply(), reply()]);
		const error = await thrown(settled(openaiAdapter.complete(plain, KEY, transport)));
		expect(error).toBeInstanceOf(expected);
		// Never the retryable kind: only OpenAI-compatible endpoints leave retries to the queue.
		expect(error).not.toBeInstanceOf(RetryableRateLimitError);
		expect(sent).toHaveLength(3);
	});

	it("keeps an unmapped answer's status, its body as sent, and the SDK's text for it", async () => {
		const body = {
			error: {
				message:
					"Invalid parameter: 'response_format' of type 'json_schema' is not supported with this model.",
				type: "invalid_request_error",
				param: "response_format",
				code: null,
			},
		};
		const { transport } = stubTransport([jsonResponse(body, 400)]);
		const error = (await thrown(
			openaiAdapter.complete(plain, KEY, transport),
		)) as ProviderHttpError;
		expect(error).toBeInstanceOf(ProviderHttpError);
		expect(error.status).toBe(400);
		expect(error.body).toEqual(body);
		// What the SDK said of the same answer, recorded.
		expect(error.message).toBe(
			`Error code: 400 - {'error': {'message': "Invalid parameter: 'response_format' of type 'json_schema' is not supported with this model.", 'type': 'invalid_request_error', 'param': 'response_format', 'code': None}}`,
		);
	});

	it.each([
		["text", new Response("upstream timed out", { status: 422 }), "upstream timed out"],
		["nothing", new Response("", { status: 422 }), "Error code: 422"],
	])("uses an answer's %s as its message where it is not JSON", async (_name, reply, message) => {
		const { transport } = stubTransport([reply]);
		const error = (await thrown(
			openaiAdapter.complete(plain, KEY, transport),
		)) as ProviderHttpError;
		expect(error.message).toBe(message);
		expect(error.status).toBe(422);
	});

	it.each([
		["a connection that failed", () => new TypeError("fetch failed"), "Connection error."],
		[
			"a request that never finished",
			() => () => new Promise<Response>(() => undefined),
			"Request timed out.",
		],
	])("maps %s, once the SDK's retries are spent", async (_name, reply, message) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { transport, sent } = stubTransport([reply(), reply(), reply()], { timeoutMs: 1_000 });
		const error = await thrown(settled(openaiAdapter.complete(plain, KEY, transport)));
		expectError(error, ProviderConnectionError, message);
		expect(sent).toHaveLength(3);
	});

	it("reads a 200 that is not a completion as an error the taxonomy does not name", async () => {
		const { transport } = stubTransport([new Response("<html>", { status: 200 })]);
		const error = await thrown(openaiAdapter.complete(plain, KEY, transport));
		expect((error as Error).name).toBe("LlmError");
	});
});

describe("the SDK's retries", () => {
	const plain = request();

	it("tries a server error again after half a second, then about one", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		vi.spyOn(Math, "random").mockReturnValue(0);
		const { transport, sent } = stubTransport([
			errorResponse(500, "boom"),
			errorResponse(503, "boom"),
			jsonResponse(chatCompletion("fine")),
		]);
		const pending = openaiAdapter.complete(plain, KEY, transport);
		await vi.advanceTimersByTimeAsync(499);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(sent).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(999);
		expect(sent).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(sent).toHaveLength(3);
		expect((await pending).content).toBe("fine");
		vi.mocked(Math.random).mockRestore();
	});

	it("waits out a rate limit's Retry-After", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { transport, sent } = stubTransport([
			errorResponse(429, "Slow down", { code: "rate_limit_exceeded" }, { "retry-after": "2" }),
			jsonResponse(chatCompletion("fine")),
		]);
		const pending = openaiAdapter.complete(plain, KEY, transport);
		await vi.advanceTimersByTimeAsync(1_999);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(sent).toHaveLength(2);
		expect((await pending).content).toBe("fine");
	});

	it("waits out a retry-after-ms first, to the millisecond", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { transport, sent } = stubTransport([
			errorResponse(429, "Slow down", {}, { "retry-after-ms": "1500", "retry-after": "30" }),
			jsonResponse(chatCompletion("fine")),
		]);
		const pending = openaiAdapter.complete(plain, KEY, transport);
		await vi.advanceTimersByTimeAsync(1_499);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(sent).toHaveLength(2);
		expect((await pending).content).toBe("fine");
	});

	it("waits until a Retry-After date, by the transport's clock", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const now = Date.UTC(2026, 9, 4, 12, 0, 0);
		const { transport, sent } = stubTransport(
			[
				errorResponse(503, "busy", {}, { "retry-after": new Date(now + 3_000).toUTCString() }),
				jsonResponse(chatCompletion("fine")),
			],
			{ now: () => now },
		);
		const pending = openaiAdapter.complete(plain, KEY, transport);
		await vi.advanceTimersByTimeAsync(2_999);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(sent).toHaveLength(2);
		expect((await pending).content).toBe("fine");
	});

	it.each([[408], [409]])("tries a %i again", async (status) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { transport, sent } = stubTransport([
			errorResponse(status, "again"),
			jsonResponse(chatCompletion("fine")),
		]);
		expect((await settled(openaiAdapter.complete(plain, KEY, transport))).content).toBe("fine");
		expect(sent).toHaveLength(2);
	});

	it("stops where the provider says not to retry", async () => {
		const { transport, sent } = stubTransport([
			errorResponse(500, "boom", {}, { "x-should-retry": "false" }),
		]);
		await expect(openaiAdapter.complete(plain, KEY, transport)).rejects.toBeInstanceOf(
			ProviderHttpError,
		);
		expect(sent).toHaveLength(1);
	});

	it.each([[400], [401], [402], [403], [404], [422]])("does not try a %i again", async (status) => {
		const { transport, sent } = stubTransport([errorResponse(status, "no")]);
		await expect(openaiAdapter.complete(plain, KEY, transport)).rejects.toBeInstanceOf(LlmError);
		expect(sent).toHaveLength(1);
	});
});

describe("a completion without a format", () => {
	it("sends PostHog's temperature and no output limit, and reads the text", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hello"))]);
		const response = await openaiAdapter.complete(request(), KEY, transport);
		expect(sent[0]?.body).toEqual({
			messages: [
				{ role: "system", content: "s" },
				{ role: "user", content: "x" },
			],
			model: "gpt-5-mini",
			max_completion_tokens: null,
			temperature: 0,
		});
		expect(response).toMatchObject({ content: "hello", parsed: null, model: "gpt-5-mini" });
	});
});

describe("validate_key", () => {
	it("refuses a key of the wrong format without a request", async () => {
		const { transport, sent } = stubTransport([]);
		expect(await openaiAdapter.validateKey("pk-123", {}, transport)).toEqual([
			"invalid",
			"Invalid key format (should start with 'sk-' or 'sk-proj-')",
		]);
		expect(sent).toEqual([]);
	});

	it("lists the models with the key", async () => {
		const { transport, sent } = stubTransport([jsonResponse({ object: "list", data: [] })]);
		expect(await openaiAdapter.validateKey("sk-proj-abc", {}, transport)).toEqual(["ok", null]);
		expect(sent[0]).toMatchObject({
			method: "GET",
			url: "https://api.openai.com/v1/models",
			headers: { accept: "application/json", authorization: "Bearer sk-proj-abc" },
		});
		expect(sent[0]?.headers).not.toHaveProperty("content-type");
	});

	it.each([
		["a refused key", [errorResponse(401, "Incorrect API key")], ["invalid", "Invalid API key"]],
		[
			"a rate limit",
			[errorResponse(429, "Slow"), errorResponse(429, "Slow"), errorResponse(429, "Slow")],
			["error", "Rate limited, please try again later"],
		],
		[
			"no connection",
			[new TypeError("fetch failed"), new TypeError("fetch failed"), new TypeError("fetch failed")],
			["error", "Could not connect to OpenAI"],
		],
		[
			"any other failure",
			[errorResponse(403, "no")],
			["error", "Validation failed, please try again"],
		],
		[
			"an answer that is not JSON",
			[new Response("<html>", { status: 200 })],
			["error", "Validation failed, please try again"],
		],
	])("answers %s", async (_name, replies, expected) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { transport } = stubTransport(replies);
		expect(await settled(openaiAdapter.validateKey("sk-test", {}, transport))).toEqual(expected);
	});

	it("falls back to the curated models when the list cannot be read", async () => {
		const { transport } = stubTransport([errorResponse(401, "Incorrect API key")]);
		expect(await openaiAdapter.listModels("sk-test", {}, transport)).toEqual(
			OPENAI_CONFIG.SUPPORTED_MODELS,
		);
	});

	it("lists the curated models first, then the key's other chat models newest first", async () => {
		const { transport } = stubTransport([
			jsonResponse({
				data: [
					{ id: "gpt-4o", created: 100 },
					{ id: "gpt-5-mini", created: 999 },
					{ id: "text-embedding-3-small", created: 500 },
					{ id: "chatgpt-4o-latest", created: 300 },
					{ id: "o1", created: 200 },
				],
			}),
		]);
		expect(await openaiAdapter.listModels("sk-test", {}, transport)).toEqual([
			...OPENAI_CONFIG.SUPPORTED_MODELS,
			"chatgpt-4o-latest",
			"o1",
			"gpt-4o",
		]);
	});
});

describe("a key, or none", () => {
	it("sends the credentials' key", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		await openaiAdapter.complete(request(), { api_key: "sk-secret-key" }, transport);
		expect(sent[0]?.headers.authorization).toBe("Bearer sk-secret-key");
	});

	it.each([
		["no credentials", null],
		["an empty key", { api_key: "" }],
	])("refuses a call with %s before any request", async (_name, credentials) => {
		const { transport, sent } = stubTransport([]);
		const error = await thrown(openaiAdapter.complete(request(), credentials, transport));
		expectError(
			error,
			ProviderConfigurationError,
			"OpenAI is BYOKEY-only. No default API key is available.",
		);
		expect(sent).toEqual([]);
	});
});

describe("through AI Gateway", () => {
	const viaGateway = (token: string | null = "gateway-token"): Omit<ModelTransport, "fetch"> =>
		gatewayed(token);

	it("sends a completion to the gateway's OpenAI endpoint, with its token and logs off", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))], viaGateway());
		await openaiAdapter.complete(request(), KEY, transport);
		expect(sent[0]?.url).toBe(`${GATEWAY_BASE}/openai/chat/completions`);
		expect(sent[0]?.headers).toMatchObject({
			authorization: "Bearer sk-test",
			"cf-aig-authorization": "Bearer gateway-token",
			"cf-aig-collect-log": "false",
		});
	});

	it("checks a key and lists models through it too", async () => {
		const { transport, sent } = stubTransport(
			[jsonResponse({ data: [] }), jsonResponse({ data: [] })],
			viaGateway(),
		);
		await openaiAdapter.validateKey("sk-test", {}, transport);
		await openaiAdapter.listModels("sk-test", {}, transport);
		expect(sent.map(({ url }) => url)).toEqual([
			`${GATEWAY_BASE}/openai/models`,
			`${GATEWAY_BASE}/openai/models`,
		]);
	});

	it("sends no token to a gateway without one", async () => {
		const { transport, sent } = stubTransport(
			[jsonResponse(chatCompletion("hi"))],
			viaGateway(null),
		);
		await openaiAdapter.complete(request(), KEY, transport);
		expect(sent[0]?.headers).not.toHaveProperty("cf-aig-authorization");
		expect(sent[0]?.headers["cf-aig-collect-log"]).toBe("false");
	});

	it("goes to OpenAI itself, with no gateway header, when the binding has no gateway", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))], {
			gateway: { id: "evals", token: "gateway-token" },
		});
		await openaiAdapter.complete(request(), KEY, transport);
		expect(sent[0]?.url).toBe("https://api.openai.com/v1/chat/completions");
		expect(Object.keys(sent[0]?.headers ?? {}).some((name) => name.startsWith("cf-aig"))).toBe(
			false,
		);
	});
});

describe("the deadline", () => {
	it("holds a request to the transport's limit, body and all", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { transport, sent } = stubTransport(
			[drippingResponse(), drippingResponse(), drippingResponse()],
			{ timeoutMs: 2_000 },
		);
		const error = await thrown(settled(openaiAdapter.complete(request(), KEY, transport)));
		expectError(error, ProviderConnectionError, "Request timed out.");
		expect(sent).toHaveLength(3);
	});
});
