/**
 * The Anthropic adapter, held to PostHog's tests of it at 019dfc5109
 * (products/ai_observability/backend/llm/providers/test/test_anthropic.py and
 * test_anthropic_structured_output.py), each test named after PostHog's, a
 * parameterized one's rows after their names. Where PostHog patches
 * `anthropic.Anthropic` and reads the keyword arguments `messages.create` was
 * given, these stub `fetch` and read the request it was handed; where
 * PostHog's mock raises an SDK error, the stub answers the HTTP status and
 * body that error is made from.
 *
 * Counts: test_anthropic.py has 18 cases (a parameterized row each), 16
 * ported; test_anthropic_structured_output.py has 17, all ported.
 *
 * Left out:
 * - `TestAnthropicStreamErrorSurfacing` (2 cases), and the streaming halves
 *   of `test_temperature_omitted_when_not_set`,
 *   `test_explicit_temperature_forwarded` and
 *   `test_token_limit_400_preserves_the_failure_reason`: the judge does not
 *   stream, and PostHog's playground, which does, is not built.
 * - PostHog's telemetry: the `posthoganalytics` client wrapper and its
 *   analytics arguments.
 *
 * Where plovent differs by design:
 * - An SDK error is its HTTP answer: the `anthropic.BadRequestError` PostHog
 *   leaves unmapped is a `ProviderHttpError` with status 400 and the SDK's
 *   message.
 * - A call without a key is refused (`ProviderConfigurationError`), where
 *   PostHog falls back to its own key from its settings.
 * - `TestBuildOutputSchema` transforms each test model's
 *   `model_json_schema()`, written out here as pydantic writes it.
 * - `test_list_models_error_returns_supported` fails the listing with a 401,
 *   where PostHog's patched client raises before any request.
 *
 * plovent's own, marked `plovent:`: the request on the wire, through AI
 * Gateway too; the SDK's retries; `validateKey`'s answers; the rest of
 * `transform_schema`'s rules, the SDK docstring's example among them.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { ANTHROPIC_CONFIG, anthropicAdapter, transformSchema } from "./anthropic.ts";
import {
	AuthenticationError,
	ContextWindowExceededError,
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
import {
	errorResponse,
	GATEWAY_BASE,
	gatewayed,
	jsonResponse,
	type Reply,
	stubTransport,
} from "./fetch.fixture.ts";
import { isRecord } from "./structured.ts";
import type { ChatRequest, ResponseFormat } from "./types.ts";

const CREDENTIALS = { api_key: "sk-ant-test" };

/** A format that reads anything: for the tests that look only at the schema sent. */
const schemaOnly = (name: string, schema: Record<string, unknown>): ResponseFormat => ({
	name,
	schema,
	parse: (value) => value,
});

/** PostHog's `BooleanEvalResult(BaseModel): result: bool; reason: str`. */
const BooleanEvalResult: ResponseFormat<{ result: boolean; reason: string }> = {
	name: "BooleanEvalResult",
	schema: {
		properties: {
			result: { title: "Result", type: "boolean" },
			reason: { title: "Reason", type: "string" },
		},
		required: ["result", "reason"],
		title: "BooleanEvalResult",
		type: "object",
	},
	parse(value) {
		if (!isRecord(value) || typeof value.result !== "boolean" || typeof value.reason !== "string")
			throw new StructuredOutputParseError("2 validation errors for BooleanEvalResult");
		return { result: value.result, reason: value.reason };
	},
};

/** PostHog's `ScoreEvalResult(BaseModel): score: float; explanation: str; tags: list[str]`. */
const ScoreEvalResult = schemaOnly("ScoreEvalResult", {
	properties: {
		score: { title: "Score", type: "number" },
		explanation: { title: "Explanation", type: "string" },
		tags: { items: { type: "string" }, title: "Tags", type: "array" },
	},
	required: ["score", "explanation", "tags"],
	title: "ScoreEvalResult",
	type: "object",
});

/** PostHog's `ModelWithDefault(BaseModel): name: str; verdict: bool | None = None`. */
const ModelWithDefault = schemaOnly("ModelWithDefault", {
	properties: {
		name: { title: "Name", type: "string" },
		verdict: { anyOf: [{ type: "boolean" }, { type: "null" }], default: null, title: "Verdict" },
	},
	required: ["name"],
	title: "ModelWithDefault",
	type: "object",
});

/** An Anthropic message: one text block, a stop reason, usage. */
const message = (
	text: string,
	stopReason = "end_turn",
	usage = { input_tokens: 10, output_tokens: 20 },
) =>
	jsonResponse({
		id: "msg_test",
		type: "message",
		role: "assistant",
		model: "claude-haiku-4-5",
		content: [{ type: "text", text }],
		stop_reason: stopReason,
		stop_sequence: null,
		usage,
	});

/** PostHog's `_make_bad_request_error`: a 400 whose body is `{"error": {"message": ...}}`. */
const badRequest = (text: string) => errorResponse(400, text);

/** PostHog's `_make_anthropic_bad_request`: Anthropic's full error body. */
const anthropicBadRequest = (text: string) =>
	jsonResponse(
		{
			type: "error",
			error: { type: "invalid_request_error", message: text },
			request_id: "req_test",
		},
		400,
	);

const request = (overrides: Partial<ChatRequest> = {}): ChatRequest => ({
	provider: "anthropic",
	model: "claude-haiku-4-5",
	system: "s",
	messages: [{ role: "user", content: "hi" }],
	...overrides,
});

async function complete(replies: readonly Reply[], overrides: Partial<ChatRequest> = {}) {
	const { transport, sent } = stubTransport(replies);
	const response = await anthropicAdapter.complete(request(overrides), CREDENTIALS, transport);
	return { response, sent };
}

/** The body of the one request a completion sent. */
async function sentBody(overrides: Partial<ChatRequest>, reply: Response = message("yes")) {
	const { sent } = await complete([reply], overrides);
	expect(sent).toHaveLength(1);
	return sent[0]?.body as Record<string, unknown>;
}

describe("TestAnthropicListModels", () => {
	it("test_list_models_without_key_returns_supported", async () => {
		const { transport, sent } = stubTransport([]);
		expect(await anthropicAdapter.listModels(null, {}, transport)).toEqual(
			ANTHROPIC_CONFIG.SUPPORTED_MODELS,
		);
		expect(sent).toEqual([]);
	});

	it("test_list_models_with_key_returns_supported_plus_api_models_newest_first", async () => {
		const { transport, sent } = stubTransport([
			jsonResponse({
				data: [
					{ id: "claude-opus-4-5", created_at: "2025-06-01T00:00:00Z" },
					{ id: "claude-5-opus", created_at: "2026-03-01T00:00:00Z" },
					{ id: "claude-3-haiku-20240307", created_at: "2024-03-07T00:00:00Z" },
				],
			}),
		]);
		const models = await anthropicAdapter.listModels("sk-ant-test-key", {}, transport);
		// Supported models first, then API models sorted by created_at newest first.
		expect(models).toEqual([
			...ANTHROPIC_CONFIG.SUPPORTED_MODELS,
			"claude-5-opus",
			"claude-3-haiku-20240307",
		]);
		expect(sent[0]?.url).toBe("https://api.anthropic.com/v1/models?limit=1000");
		expect(sent[0]?.method).toBe("GET");
		expect(sent[0]?.headers["x-api-key"]).toBe("sk-ant-test-key");
	});

	it("test_list_models_filters_non_claude_models", async () => {
		const { transport } = stubTransport([
			jsonResponse({ data: [{ id: "claude-instant-1.2" }, { id: "some-other-model" }] }),
		]);
		const models = await anthropicAdapter.listModels("sk-ant-test-key", {}, transport);
		expect(models).toContain("claude-instant-1.2");
		expect(models).not.toContain("some-other-model");
	});

	it("test_list_models_error_returns_supported", async () => {
		const { transport } = stubTransport([errorResponse(401, "invalid x-api-key")]);
		expect(await anthropicAdapter.listModels("sk-ant-test-key", {}, transport)).toEqual(
			ANTHROPIC_CONFIG.SUPPORTED_MODELS,
		);
	});
});

describe("TestAnthropicRecommendedModels", () => {
	it("test_recommended_models_equals_supported_models", () => {
		expect(anthropicAdapter.recommendedModels()).toEqual(
			new Set(ANTHROPIC_CONFIG.SUPPORTED_MODELS),
		);
	});
});

describe("TestAnthropicTemperature", () => {
	// Evals never set a temperature; none may be injected (Anthropic's guidance
	// is to omit it, and an injected 0 is what was refused on models that
	// deprecated it).
	it.each(["claude-haiku-4-5", "claude-opus-4-8", "claude-fable-5"])(
		"test_temperature_omitted_when_not_set %s",
		async (model) => {
			expect(await sentBody({ model })).not.toHaveProperty("temperature");
		},
	);

	it.each(["claude-haiku-4-5", "claude-opus-4-6"])(
		"test_explicit_temperature_forwarded %s",
		async (model) => {
			expect((await sentBody({ model, temperature: 0.5 })).temperature).toBe(0.5);
		},
	);
});

describe("TestAnthropicErrorMapping", () => {
	it.each([
		["prompt_too_long", "prompt is too long: 300000 tokens > 200000 maximum"],
		["input_tokens_exceed", "input tokens exceed the maximum allowed for this model"],
	])("test_context_window_400_maps_to_context_window_exceeded %s", async (_name, text) => {
		await expect(complete([badRequest(text)])).rejects.toBeInstanceOf(ContextWindowExceededError);
	});

	it.each([
		[
			"truncated_reply",
			"Could not finish the message because max_tokens or model output limit was reached.",
			OutputTokenLimitError,
		],
		[
			"invalid_token_limit",
			"max_tokens: 8192 > 4096, which is the maximum allowed number of output tokens for this model",
			ProviderHttpError,
		],
	])("test_token_limit_400_preserves_the_failure_reason %s", async (_name, text, expected) => {
		const failure = complete([badRequest(text)]);
		await expect(failure).rejects.toBeInstanceOf(expected);
		if (expected === ProviderHttpError)
			await expect(failure).rejects.toMatchObject({
				status: 400,
				body: { error: { message: text } },
			});
	});

	it("test_model_404_maps_to_model_not_found", async () => {
		// A retired or misspelled model is a 404: unmapped, an evaluation spent
		// its retries instead of disabling itself with a reason.
		const failure = complete([errorResponse(404, "model: claude-3-sonnet-20240229")], {
			model: "claude-3-sonnet-20240229",
		});
		await expect(failure).rejects.toBeInstanceOf(ModelNotFoundError);
		await expect(failure).rejects.toMatchObject({ model: "claude-3-sonnet-20240229" });
	});

	it("test_model_403_maps_to_model_permission_error", async () => {
		// A 403 disables the evaluation and marks the key errored, so this
		// mapping decides more than a message's wording.
		const failure = complete(
			[errorResponse(403, "Your API key does not have access to claude-opus-4-5")],
			{ model: "claude-opus-4-5" },
		);
		await expect(failure).rejects.toBeInstanceOf(ModelPermissionError);
		await expect(failure).rejects.toMatchObject({ model: "claude-opus-4-5" });
	});
});

describe("TestBuildOutputSchema", () => {
	it("test_schema_contains_properties", () => {
		const schema = transformSchema(BooleanEvalResult.schema);
		expect(schema.type).toBe("object");
		expect(schema.properties).toHaveProperty("result");
		expect(schema.properties).toHaveProperty("reason");
	});

	it("test_schema_sets_additional_properties_false", () => {
		expect(transformSchema(BooleanEvalResult.schema).additionalProperties).toBe(false);
	});

	it("test_schema_preserves_field_types", () => {
		const properties = transformSchema(ScoreEvalResult.schema).properties as Record<
			string,
			Record<string, unknown>
		>;
		expect(properties.score?.type).toBe("number");
		expect(properties.explanation?.type).toBe("string");
		expect(properties.tags?.type).toBe("array");
	});

	it("test_schema_strips_default_keyword", () => {
		const properties = transformSchema(ModelWithDefault.schema).properties as Record<
			string,
			Record<string, unknown>
		>;
		expect(properties.verdict).not.toHaveProperty("default");
	});
});

describe("TestStructuredOutputComplete", () => {
	const judged = (overrides: Partial<ChatRequest> = {}) =>
		request({
			messages: [{ role: "user", content: "Is the sky blue?" }],
			system: "You are a judge.",
			responseFormat: BooleanEvalResult,
			...overrides,
		});

	async function completeJudged(reply: Response, overrides: Partial<ChatRequest> = {}) {
		const { transport, sent } = stubTransport([reply]);
		const response = await anthropicAdapter.complete(judged(overrides), CREDENTIALS, transport);
		return { response, body: sent[0]?.body as Record<string, unknown> };
	}

	it("test_structured_output_passes_output_config", async () => {
		const { body } = await completeJudged(message('{"result": true, "reason": "The sky is blue"}'));
		expect(body).toHaveProperty("output_config");
		const format = (
			body.output_config as { format: { type: string; schema: Record<string, unknown> } }
		).format;
		expect(format.type).toBe("json_schema");
		expect(format.schema.properties).toHaveProperty("result");
		expect(format.schema.properties).toHaveProperty("reason");
	});

	it("test_structured_output_parses_valid_json", async () => {
		const { response } = await completeJudged(
			message('{"result": true, "reason": "The sky is blue"}'),
		);
		expect(response.parsed).toEqual({ result: true, reason: "The sky is blue" });
	});

	it.each([
		[
			"invalid_json",
			"not valid json at all",
			"end_turn",
			StructuredOutputParseError,
			"Failed to parse structured output",
		],
		[
			"truncated_json",
			'{"result": true, "reason": "The sky',
			"max_tokens",
			OutputTokenLimitError,
			"output token limit",
		],
		[
			"valid_json_at_limit",
			'{"result": true, "reason": "The sky is blue"}',
			"max_tokens",
			OutputTokenLimitError,
			"output token limit",
		],
	])(
		"test_structured_output_distinguishes_parse_errors_from_output_limits %s",
		async (_name, text, stopReason, expected, expectedMessage) => {
			const failure = completeJudged(message(text, stopReason));
			await expect(failure).rejects.toBeInstanceOf(expected);
			await expect(failure).rejects.toThrow(expectedMessage);
		},
	);

	it("test_structured_output_raises_on_schema_mismatch", async () => {
		await expect(completeJudged(message('{"wrong_field": 123}'))).rejects.toBeInstanceOf(
			StructuredOutputParseError,
		);
	});

	it.each(["end_turn", "max_tokens"])(
		"test_non_structured_output_returns_text %s",
		async (stopReason) => {
			const { response } = await completeJudged(message("The sky is blue.", stopReason), {
				responseFormat: undefined,
			});
			expect(response.content).toBe("The sky is blue.");
			expect(response.parsed).toBeNull();
		},
	);

	it("test_non_structured_output_does_not_pass_output_config", async () => {
		const { body } = await completeJudged(message("The sky is blue."), {
			responseFormat: undefined,
		});
		expect(body).not.toHaveProperty("output_config");
	});

	it("test_system_prompt_not_modified_for_structured_output", async () => {
		const { body } = await completeJudged(message('{"result": true, "reason": "yes"}'));
		expect(body.system).toBe("You are a judge.");
		expect(body.system).not.toContain("JSON");
		expect(body.system).not.toContain("schema");
	});

	it("test_structured_output_preserves_content_in_response", async () => {
		const raw = '{"result": false, "reason": "It is night"}';
		const { response } = await completeJudged(message(raw));
		expect(response.content).toBe(raw);
		expect(response.parsed).toEqual({ result: false, reason: "It is night" });
	});
});

describe("TestAnthropicAdapterErrorMapping", () => {
	it("test_low_credit_bad_request_is_mapped_to_quota_exceeded", async () => {
		const failure = complete([
			anthropicBadRequest("Your credit balance is too low to access the Anthropic API."),
		]);
		await expect(failure).rejects.toBeInstanceOf(QuotaExceededError);
		await expect(failure).rejects.toThrow("credit balance");
	});

	it("test_other_bad_request_is_not_swallowed", async () => {
		const failure = complete([anthropicBadRequest("Request payload is invalid.")]);
		await expect(failure).rejects.toBeInstanceOf(ProviderHttpError);
		await expect(failure).rejects.toThrow("Request payload is invalid");
		await expect(failure).rejects.toMatchObject({ status: 400 });
	});
});

describe("plovent: the request on the wire", () => {
	it("posts PostHog's messages.create to /v1/messages with the key and API version", async () => {
		const { sent } = await complete([message("yes")]);
		expect(sent[0]?.url).toBe("https://api.anthropic.com/v1/messages");
		expect(sent[0]?.method).toBe("POST");
		expect(sent[0]?.headers).toMatchObject({
			"x-api-key": "sk-ant-test",
			"anthropic-version": "2023-06-01",
			"content-type": "application/json",
		});
		expect(sent[0]?.body).toEqual({
			model: "claude-haiku-4-5",
			system: "s",
			messages: [{ role: "user", content: "hi" }],
			max_tokens: 8192,
		});
	});

	it("sends an empty system prompt where none is given, and the output limit asked for", async () => {
		const body = await sentBody({ system: null, maxTokens: 512 });
		expect(body.system).toBe("");
		expect(body.max_tokens).toBe(512);
	});

	it("sends the transformed schema as output_config", async () => {
		const body = await sentBody(
			{ responseFormat: BooleanEvalResult },
			message('{"result": true, "reason": "r"}'),
		);
		expect(body.output_config).toEqual({
			format: {
				type: "json_schema",
				schema: {
					type: "object",
					title: "BooleanEvalResult",
					properties: {
						result: { type: "boolean", title: "Result" },
						reason: { type: "string", title: "Reason" },
					},
					additionalProperties: false,
					required: ["result", "reason"],
				},
			},
		});
	});

	it("reads the text blocks, joined, and the usage", async () => {
		const { transport } = stubTransport([
			jsonResponse({
				type: "message",
				content: [
					{ type: "thinking", thinking: "hmm", signature: "sig" },
					{ type: "text", text: "Hello" },
					{ type: "text", text: ", world" },
				],
				stop_reason: "end_turn",
				usage: { input_tokens: 7, output_tokens: 3 },
			}),
		]);
		const response = await anthropicAdapter.complete(request(), CREDENTIALS, transport);
		expect(response).toEqual({
			content: "Hello, world",
			model: "claude-haiku-4-5",
			usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
			parsed: null,
		});
	});

	it("goes through AI Gateway's endpoint for Anthropic where the deployment names one", async () => {
		const { transport, sent } = stubTransport([message("yes")], gatewayed());
		await anthropicAdapter.complete(request(), CREDENTIALS, transport);
		expect(sent[0]?.url).toBe(`${GATEWAY_BASE}/anthropic/v1/messages`);
		expect(sent[0]?.headers).toMatchObject({
			"x-api-key": "sk-ant-test",
			"cf-aig-authorization": "Bearer gateway-token",
			"cf-aig-collect-log": "false",
		});
	});

	it("refuses a call without a key", async () => {
		const { transport, sent } = stubTransport([]);
		await expect(anthropicAdapter.complete(request(), null, transport)).rejects.toBeInstanceOf(
			ProviderConfigurationError,
		);
		expect(sent).toEqual([]);
	});

	it("maps a 401 to an authentication error, and a 429 to a rate limit unless it is about credit", async () => {
		await expect(complete([errorResponse(401, "invalid x-api-key")])).rejects.toBeInstanceOf(
			AuthenticationError,
		);
		const limited = { "retry-after-ms": "1" };
		const rateLimited = complete([
			errorResponse(429, "Number of requests has exceeded your rate limit", {}, limited),
			errorResponse(429, "Number of requests has exceeded your rate limit", {}, limited),
			errorResponse(429, "Number of requests has exceeded your rate limit", {}, limited),
		]);
		await expect(rateLimited).rejects.toBeInstanceOf(RateLimitError);
		await expect(rateLimited).rejects.not.toBeInstanceOf(QuotaExceededError);
		const unpaid = complete([
			errorResponse(429, "Your credit balance is too low", {}, limited),
			errorResponse(429, "Your credit balance is too low", {}, limited),
			errorResponse(429, "Your credit balance is too low", {}, limited),
		]);
		await expect(unpaid).rejects.toBeInstanceOf(QuotaExceededError);
	});
});

describe("plovent: the SDK's retries", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	const quickly = { "retry-after-ms": "1" };

	it("retries a 429 twice before giving up, honoring retry-after-ms", async () => {
		const { transport, sent } = stubTransport([
			errorResponse(429, "rate limited", {}, quickly),
			errorResponse(429, "rate limited", {}, quickly),
			errorResponse(429, "rate limited", {}, quickly),
		]);
		await expect(
			anthropicAdapter.complete(request(), CREDENTIALS, transport),
		).rejects.toBeInstanceOf(RateLimitError);
		expect(sent).toHaveLength(3);
	});

	it.each([408, 409, 500, 529])("retries a %s and answers from the retry", async (status) => {
		const { transport, sent } = stubTransport([
			errorResponse(status, "try again", {}, quickly),
			message("yes"),
		]);
		const response = await anthropicAdapter.complete(request(), CREDENTIALS, transport);
		expect(response.content).toBe("yes");
		expect(sent).toHaveLength(2);
	});

	it("does not retry a 400, or anything the server says not to", async () => {
		const once = stubTransport([badRequest("bad")]);
		await expect(
			anthropicAdapter.complete(request(), CREDENTIALS, once.transport),
		).rejects.toBeInstanceOf(ProviderHttpError);
		expect(once.sent).toHaveLength(1);
		const told = stubTransport([errorResponse(500, "no", {}, { "x-should-retry": "false" })]);
		await expect(
			anthropicAdapter.complete(request(), CREDENTIALS, told.transport),
		).rejects.toMatchObject({
			status: 500,
		});
		expect(told.sent).toHaveLength(1);
	});

	it("retries what the server says to, whatever its status", async () => {
		const { transport, sent } = stubTransport([
			errorResponse(400, "flaky", {}, { "x-should-retry": "true", ...quickly }),
			message("yes"),
		]);
		expect((await anthropicAdapter.complete(request(), CREDENTIALS, transport)).content).toBe(
			"yes",
		);
		expect(sent).toHaveLength(2);
	});

	it("retries a dropped connection with backoff, then calls it a connection error", async () => {
		vi.useFakeTimers();
		const { transport, sent } = stubTransport([
			new TypeError("Network connection lost."),
			new TypeError("Network connection lost."),
			new TypeError("Network connection lost."),
		]);
		const failure = anthropicAdapter
			.complete(request(), CREDENTIALS, transport)
			.catch((error: unknown) => error);
		await vi.runAllTimersAsync();
		const error = await failure;
		expect(error).toBeInstanceOf(ProviderConnectionError);
		expect(error).toHaveProperty("message", "Connection error.");
		expect(sent).toHaveLength(3);
	});

	it("calls a timeout the SDK's timeout error", async () => {
		vi.useFakeTimers();
		const timedOut = () =>
			new DOMException("The operation was aborted due to timeout", "TimeoutError");
		const { transport } = stubTransport([timedOut(), timedOut(), timedOut()]);
		const failure = anthropicAdapter
			.complete(request(), CREDENTIALS, transport)
			.catch((error: unknown) => error);
		await vi.runAllTimersAsync();
		const error = await failure;
		expect(error).toBeInstanceOf(ProviderConnectionError);
		expect((error as Error).message).toMatch(/^Request timed out or interrupted\./);
	});
});

describe("plovent: validateKey", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("refuses a key without Anthropic's prefix before any request", async () => {
		const { transport, sent } = stubTransport([]);
		expect(await anthropicAdapter.validateKey("sk-proj-123", {}, transport)).toEqual([
			"invalid",
			"Invalid key format (should start with 'sk-ant-')",
		]);
		expect(sent).toEqual([]);
	});

	it("sends a one-token message to claude-haiku-4-5", async () => {
		const { transport, sent } = stubTransport([message("h")]);
		expect(await anthropicAdapter.validateKey("sk-ant-good", {}, transport)).toEqual(["ok", null]);
		expect(sent[0]?.body).toEqual({
			model: "claude-haiku-4-5",
			max_tokens: 1,
			messages: [{ role: "user", content: "hi" }],
		});
	});

	it.each([
		[errorResponse(401, "invalid x-api-key"), ["invalid", "Invalid API key"]],
		[errorResponse(403, "forbidden"), ["error", "Validation failed, please try again"]],
	])("answers a refusal: %#", async (reply, expected) => {
		const { transport } = stubTransport([reply]);
		expect(await anthropicAdapter.validateKey("sk-ant-x", {}, transport)).toEqual(expected);
	});

	it("answers a rate limit and a lost connection as errors to try again", async () => {
		const quickly = { "retry-after-ms": "1" };
		const limited = stubTransport([
			errorResponse(429, "slow down", {}, quickly),
			errorResponse(429, "slow down", {}, quickly),
			errorResponse(429, "slow down", {}, quickly),
		]);
		expect(await anthropicAdapter.validateKey("sk-ant-x", {}, limited.transport)).toEqual([
			"error",
			"Rate limited, please try again later",
		]);
		vi.useFakeTimers();
		const lost = stubTransport([
			new TypeError("lost"),
			new TypeError("lost"),
			new TypeError("lost"),
		]);
		const check = anthropicAdapter.validateKey("sk-ant-x", {}, lost.transport);
		await vi.runAllTimersAsync();
		expect(await check).toEqual(["error", "Could not connect to Anthropic"]);
	});
});

describe("plovent: transform_schema's other rules", () => {
	it("writes keywords the API cannot hold into the description (the SDK docstring's example)", () => {
		expect(
			transformSchema({ type: "integer", minimum: 1, maximum: 10, description: "A number" }),
		).toEqual({ type: "integer", description: "A number\n\n{minimum: 1, maximum: 10}" });
	});

	it("moves a default into the description as Python writes it", () => {
		const properties = transformSchema(ModelWithDefault.schema).properties as Record<
			string,
			unknown
		>;
		expect(properties.verdict).toEqual({
			anyOf: [{ type: "boolean" }, { type: "null" }],
			title: "Verdict",
			description: "{default: None}",
		});
	});

	it("makes oneOf anyOf, keeps a lone $ref, and transforms $defs", () => {
		expect(transformSchema({ oneOf: [{ type: "string" }, { type: "integer" }] })).toEqual({
			anyOf: [{ type: "string" }, { type: "integer" }],
		});
		expect(transformSchema({ $ref: "#/$defs/Inner", description: "dropped" })).toEqual({
			$ref: "#/$defs/Inner",
		});
		expect(
			transformSchema({
				$defs: { Inner: { type: "object", properties: { a: { type: "string" } } } },
				type: "object",
				properties: { inner: { $ref: "#/$defs/Inner" } },
			}),
		).toEqual({
			$defs: {
				Inner: {
					type: "object",
					properties: { a: { type: "string" } },
					additionalProperties: false,
				},
			},
			type: "object",
			properties: { inner: { $ref: "#/$defs/Inner" } },
			additionalProperties: false,
		});
	});

	it("keeps the string formats the API knows and describes the others", () => {
		expect(transformSchema({ type: "string", format: "date-time" })).toEqual({
			type: "string",
			format: "date-time",
		});
		expect(transformSchema({ type: "string", format: "binary", maxLength: 5 })).toEqual({
			type: "string",
			description: "{maxLength: 5, format: binary}",
		});
	});

	it("keeps a minItems of 0 or 1 and describes a larger one", () => {
		expect(transformSchema({ type: "array", items: { type: "string" }, minItems: 1 })).toEqual({
			type: "array",
			items: { type: "string" },
			minItems: 1,
		});
		expect(transformSchema({ type: "array", items: { type: "string" }, minItems: 2 })).toEqual({
			type: "array",
			items: { type: "string" },
			description: "{minItems: 2}",
		});
	});

	it("refuses a schema with no type and no union, and leaves the caller's schema alone", () => {
		expect(() => transformSchema({ description: "nothing" })).toThrow(
			"Schema must have a 'type', 'anyOf', 'oneOf', or 'allOf' field.",
		);
		const schema = structuredClone(ModelWithDefault.schema);
		transformSchema(schema);
		expect(schema).toEqual(ModelWithDefault.schema);
	});
});
