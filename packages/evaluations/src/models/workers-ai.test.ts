/**
 * Workers AI as a judge: Plovent's own provider, which PostHog has no
 * counterpart for, so every test here is Plovent's own, against Cloudflare's
 * docs read 2026-10-04 (the model pages, JSON Mode, and the error codes at
 * /workers-ai/platform/errors/) and workerd's binding (its
 * `cloudflare-internal:ai-api` module: a failed call throws an
 * `InferenceUpstreamError` whose message is `"{internalCode}: {description}"`).
 * The binding is a fake answering from a list (`binding.fixture.ts`).
 *
 * What is pinned: which `response_format` form each model is asked in, and
 * the older form's output ceiling; both answer shapes read whichever form
 * was sent; each documented error code's class; the gateway option on every
 * call; the price of a call, exactly; the curated catalogue.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { bindingTransport, GATEWAY_OPTION, inferenceError } from "./binding.fixture.ts";
import {
	ContextWindowExceededError,
	LlmError,
	ModelNotFoundError,
	ModelPermissionError,
	OutputTokenLimitError,
	ProviderConfigurationError,
	ProviderConnectionError,
	ProviderHttpError,
	QuotaExceededError,
	RetryableRateLimitError,
	StructuredOutputParseError,
	UnsupportedModelError,
} from "./errors.ts";
import { Verdict } from "./fetch.fixture.ts";
import type { ChatRequest, ModelTransport } from "./types.ts";
import {
	DEFAULT_WORKERS_AI_MODEL,
	JSON_MODE_MAX_TOKENS,
	WORKERS_AI_JUDGE_MODELS,
	workersAiAdapter,
	workersAiCost,
	workersAiError,
	workersAiErrorCode,
	workersAiForm,
} from "./workers-ai.ts";

const GEMMA = "@cf/google/gemma-4-26b-a4b-it";
const GLM = "@cf/zai-org/glm-4.7-flash";
const GPT_OSS = "@cf/openai/gpt-oss-120b";
const LLAMA = "@cf/meta/llama-4-scout-17b-16e-instruct";

/** `_Verdict`'s schema as the openai SDK makes it strict. */
const STRICT_VERDICT = {
	properties: { verdict: { title: "Verdict", type: "boolean" } },
	required: ["verdict"],
	title: "_Verdict",
	type: "object",
	additionalProperties: false,
};

const MESSAGES = [
	{ role: "system", content: "You are an evaluator." },
	{ role: "user", content: "Input: hi\nOutput: hello" },
];

const request = (overrides: Partial<ChatRequest> = {}): ChatRequest => ({
	provider: "workers_ai",
	model: GEMMA,
	system: "You are an evaluator.",
	messages: [{ role: "user", content: "Input: hi\nOutput: hello" }],
	responseFormat: Verdict,
	...overrides,
});

/** An answer in OpenAI's chat completion shape. */
const chatAnswer = (
	content: string | null,
	options: { finishReason?: string; refusal?: string | null; usage?: unknown } = {},
) => ({
	id: "chatcmpl-wai",
	object: "chat.completion",
	created: 0,
	model: GEMMA,
	choices: [
		{
			index: 0,
			finish_reason: options.finishReason ?? "stop",
			message: { role: "assistant", content, refusal: options.refusal ?? null },
		},
	],
	usage:
		options.usage === undefined
			? { prompt_tokens: 3000, completion_tokens: 200, total_tokens: 3200 }
			: options.usage,
});

/** An answer in Workers AI's older shape. */
const jsonModeAnswer = (
	response: unknown,
	usage: unknown = { prompt_tokens: 3000, completion_tokens: 200, total_tokens: 3200 },
) => ({
	response,
	usage,
});

async function complete(
	answer: unknown,
	overrides: Partial<ChatRequest> = {},
	extra: Omit<ModelTransport, "fetch" | "ai"> = {},
) {
	const { transport, calls } = bindingTransport([answer], extra);
	const response = await workersAiAdapter.complete(request(overrides), null, transport);
	return { response, calls };
}

describe("Plovent: each model asked in its form", () => {
	it.each([GEMMA, GLM])(
		"asks %s in OpenAI's chat completion form, with no output ceiling",
		async (model) => {
			const { calls } = await complete(chatAnswer('{"verdict": true}'), { model });
			expect(calls[0]?.model).toBe(model);
			expect(calls[0]?.inputs).toEqual({
				messages: MESSAGES,
				response_format: {
					type: "json_schema",
					json_schema: { schema: STRICT_VERDICT, name: "_Verdict", strict: true },
				},
			});
		},
	);

	it.each([GPT_OSS, LLAMA, "@cf/meta/llama-3.3-70b-instruct-fp8-fast"])(
		"asks %s in the older JSON Mode form, the schema itself, with a 2,048-token ceiling",
		async (model) => {
			const { calls } = await complete(jsonModeAnswer('{"verdict": true}'), { model });
			expect(calls[0]?.inputs).toEqual({
				messages: MESSAGES,
				response_format: { type: "json_schema", json_schema: STRICT_VERDICT },
				max_tokens: JSON_MODE_MAX_TOKENS,
			});
			expect(JSON_MODE_MAX_TOKENS).toBe(2048);
		},
	);

	it("sends an output limit and a temperature only where asked, each in its form's name", async () => {
		const chat = await complete(chatAnswer('{"verdict": true}'), {
			maxTokens: 900,
			temperature: 0.2,
		});
		expect(chat.calls[0]?.inputs).toMatchObject({ max_completion_tokens: 900, temperature: 0.2 });
		expect(chat.calls[0]?.inputs).not.toHaveProperty("max_tokens");
		const older = await complete(jsonModeAnswer('{"verdict": true}'), {
			model: GPT_OSS,
			maxTokens: 4096,
			temperature: 0,
		});
		expect(older.calls[0]?.inputs).toMatchObject({ max_tokens: 4096, temperature: 0 });
	});

	it("asks for no format where none is wanted, and leaves out an empty system prompt", async () => {
		const { calls, response } = await complete(chatAnswer("plain words"), {
			responseFormat: undefined,
			system: null,
		});
		expect(calls[0]?.inputs).toEqual({
			messages: [{ role: "user", content: "Input: hi\nOutput: hello" }],
		});
		expect(response).toEqual({
			content: "plain words",
			model: GEMMA,
			usage: {
				input_tokens: 3000,
				output_tokens: 200,
				total_tokens: 3200,
				cache_read_tokens: 0,
				cache_write_tokens: 0,
			},
			parsed: null,
		});
	});

	it("knows each curated model's form, and asks any other in the older one", () => {
		expect(WORKERS_AI_JUDGE_MODELS.map(({ model, form }) => [model, form])).toEqual([
			[GEMMA, "chat_completions"],
			[GLM, "chat_completions"],
			[GPT_OSS, "json_mode"],
			[LLAMA, "json_mode"],
			["@cf/cloudflare/clef", "clef"],
			["@cf/cloudflare/clef-flash", "clef"],
		]);
		expect(workersAiForm("@cf/qwen/qwen3.8-27b")).toBe("json_mode");
	});
});

describe("Plovent: both answer shapes, whichever form was sent", () => {
	it("reads OpenAI's shape from a model asked in the older form", async () => {
		const { response } = await complete(chatAnswer('{"verdict": false}'), { model: GPT_OSS });
		expect(response.parsed).toEqual({ verdict: false });
		expect(response.content).toBe('{"verdict": false}');
	});

	it("reads the older shape from a model asked in OpenAI's form, its response text or object", async () => {
		const text = await complete(jsonModeAnswer('{"verdict": true}'));
		expect(text.response).toEqual({
			content: '{"verdict": true}',
			model: GEMMA,
			usage: {
				input_tokens: 3000,
				output_tokens: 200,
				total_tokens: 3200,
				cache_read_tokens: 0,
				cache_write_tokens: 0,
			},
			parsed: { verdict: true },
		});
		const object = await complete(jsonModeAnswer({ verdict: true }), { model: LLAMA });
		expect(object.response.parsed).toEqual({ verdict: true });
		expect(object.response.content).toBe('{"verdict":true}');
	});

	it("reads OpenAI's usage, cached tokens too", async () => {
		const { response } = await complete(
			chatAnswer('{"verdict": true}', {
				usage: {
					prompt_tokens: 10,
					completion_tokens: 4,
					total_tokens: 14,
					prompt_tokens_details: { cached_tokens: 6 },
				},
			}),
		);
		expect(response.usage).toEqual({
			input_tokens: 10,
			output_tokens: 4,
			total_tokens: 14,
			cache_read_tokens: 6,
			cache_write_tokens: 0,
		});
	});

	it("calls a reply cut off at the output limit an output limit, and a refusal nothing", async () => {
		await expect(complete(chatAnswer('{"verd', { finishReason: "length" }))).rejects.toBeInstanceOf(
			OutputTokenLimitError,
		);
		const refused = await complete(chatAnswer(null, { refusal: "I can't judge that." }));
		expect(refused.response.parsed).toBeNull();
		expect(refused.response.content).toBe("");
		const filtered = complete(chatAnswer("x", { finishReason: "content_filter" }));
		await expect(filtered).rejects.toBeInstanceOf(LlmError);
		await expect(filtered).rejects.toThrow("rejected by the content filter");
	});

	it.each([
		["text that is not JSON", chatAnswer("Sure! Here you go")],
		["JSON of the wrong shape", chatAnswer('{"score": 3}')],
		["an older answer that is not JSON", jsonModeAnswer("{not json")],
		["an older answer without a response", { usage: {}, response: null }],
		["neither shape", { result: { verdict: true } }],
	])("calls %s unreadable", async (_name, answer) => {
		const failure = complete(answer);
		await expect(failure).rejects.toBeInstanceOf(StructuredOutputParseError);
		await expect(failure).rejects.toThrow("Failed to parse structured output");
	});
});

describe("Plovent: the error codes", () => {
	it.each([
		[3040, "Capacity temporarily exceeded, please try again.", RetryableRateLimitError],
		[3036, "You have used up your daily free allocation of 10,000 neurons.", QuotaExceededError],
		[5007, `No such model ${GEMMA} or task`, ModelNotFoundError],
		[3042, "The model name is invalid", ModelNotFoundError],
		[5018, "The account is not allowed to access this model", ModelPermissionError],
		[3041, "The account is not allowed to access this model", ModelPermissionError],
		[5016, "User has not agreed to Llama3.2 model terms", ModelPermissionError],
		[5035, "This model requires a Workers Paid plan.", ModelPermissionError],
		[3023, "Service unavailable for account", ModelPermissionError],
		[3006, "Request is too large", ContextWindowExceededError],
		[3007, "Request timeout", ProviderConnectionError],
		[3008, "Request was aborted", ProviderConnectionError],
	])("maps %s to its class", async (code, description, expected) => {
		const thrown = inferenceError(code, description);
		const failure = complete(thrown);
		await expect(failure).rejects.toBeInstanceOf(expected);
		await expect(failure).rejects.toHaveProperty("cause", thrown);
	});

	it("names the model a missing or forbidden one is", async () => {
		await expect(complete(inferenceError(5007, "No such model"))).rejects.toMatchObject({
			model: GEMMA,
		});
		await expect(complete(inferenceError(5035, "Paid plan"), { model: GLM })).rejects.toMatchObject(
			{
				model: GLM,
			},
		);
	});

	it("tells a rate limit to retry with no delay of its own", async () => {
		await expect(
			complete(inferenceError(3040, "Capacity temporarily exceeded")),
		).rejects.toMatchObject({
			retryAfter: null,
		});
	});

	it.each([
		[5004, 400],
		[3039, 400],
		[3003, 400],
		[5019, 405],
		[5005, 405],
	])("keeps %s, a request no retry fixes, as an HTTP error of its status", async (code, status) => {
		const failure = complete(inferenceError(code, "refused"));
		await expect(failure).rejects.toBeInstanceOf(ProviderHttpError);
		await expect(failure).rejects.toMatchObject({ status });
	});

	it("calls JSON Mode's failure unreadable, and a context window message what it says", async () => {
		await expect(
			complete(inferenceError(5025, "JSON Mode couldn't be met")),
		).rejects.toBeInstanceOf(StructuredOutputParseError);
		await expect(
			complete(
				inferenceError(
					5021,
					"The estimated number of input and maximum output tokens (300000) exceeded this model context window limit (256000).",
				),
			),
		).rejects.toBeInstanceOf(ContextWindowExceededError);
	});

	it("leaves anything else as the binding threw it", async () => {
		const unknown = inferenceError(9999, "Something new");
		await expect(complete(unknown)).rejects.toBe(unknown);
		const network = new TypeError("Network connection lost.");
		await expect(complete(network)).rejects.toBe(network);
	});

	it("reads the code off the front of the message only", () => {
		expect(workersAiErrorCode("3040: Capacity temporarily exceeded, please try again.")).toBe(3040);
		expect(workersAiErrorCode("Input of 3040 tokens: too long")).toBeNull();
		const mapped = workersAiError(new ProviderConnectionError("already ours"), GEMMA);
		expect(mapped).toBeInstanceOf(ProviderConnectionError);
	});
});

describe("Plovent: the gateway option on every binding call", () => {
	it.each([GEMMA, GPT_OSS])(
		"asks %s through AI Gateway where the deployment names one, logs off",
		async (model) => {
			const answer =
				model === GEMMA ? chatAnswer('{"verdict": true}') : jsonModeAnswer('{"verdict": true}');
			const { calls } = await complete(
				answer,
				{ model },
				{ gateway: { id: "evals", token: "secret" } },
			);
			expect(calls[0]?.options).toEqual(GATEWAY_OPTION);
		},
	);

	it("asks with no options where it names none", async () => {
		const { calls } = await complete(chatAnswer('{"verdict": true}'));
		expect(calls[0]?.options).toBeUndefined();
	});
});

describe("Plovent: pricing", () => {
	// One judged generation of 3,000 input and 200 output tokens, as the spec's cost table prices it.
	it.each([
		[GEMMA, 0.0003, 0.00006],
		[GLM, 0.0001815, 0.00008],
		[GPT_OSS, 0.00105, 0.00015],
		[LLAMA, 0.00081, 0.00017],
		["@cf/cloudflare/clef", 0.00072, 0],
		["@cf/cloudflare/clef-flash", 0.00027, 0],
	])("prices %s at its list price", (model, input, output) => {
		expect(workersAiCost(model, { input_tokens: 3000, output_tokens: 200 })).toEqual({
			input_cost_usd: input,
			output_cost_usd: output,
		});
	});

	it("prices exactly, not in floating point", () => {
		// 1,048,576 × $0.0605 per million: 0.063438848, where 1048576 * 0.0605 / 1e6 is not.
		expect(workersAiCost(GLM, { input_tokens: 1_048_576, output_tokens: 0 })?.input_cost_usd).toBe(
			0.063438848,
		);
	});

	it("prices nothing it does not know: another model, or a call whose usage is unknown", () => {
		expect(
			workersAiCost("@cf/qwen/qwen3.8-27b", { input_tokens: 10, output_tokens: 10 }),
		).toBeNull();
		expect(workersAiCost(GEMMA, null)).toBeNull();
		expect(workersAiCost(GEMMA, { input_tokens: -1, output_tokens: 0 })).toBeNull();
	});
});

describe("Plovent: the catalogue and the adapter", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("defaults to Gemma 4, lists the six curated judges, and needs no key", async () => {
		expect(DEFAULT_WORKERS_AI_MODEL).toBe(GEMMA);
		const { transport } = bindingTransport([]);
		const ids = WORKERS_AI_JUDGE_MODELS.map((entry) => entry.model);
		expect(await workersAiAdapter.listModels(null, {}, transport)).toEqual(ids);
		expect(workersAiAdapter.recommendedModels()).toEqual(new Set(ids));
		expect(await workersAiAdapter.validateKey("", {}, transport)).toEqual(["ok", null]);
		expect(workersAiAdapter.name).toBe("workers_ai");
	});

	it("keeps each model's context window and prices from its page", () => {
		expect(WORKERS_AI_JUDGE_MODELS).toEqual([
			{
				model: GEMMA,
				form: "chat_completions",
				context_window: 256_000,
				input_usd_per_million: 0.1,
				output_usd_per_million: 0.3,
			},
			{
				model: GLM,
				form: "chat_completions",
				context_window: 131_072,
				input_usd_per_million: 0.0605,
				output_usd_per_million: 0.4,
			},
			{
				model: GPT_OSS,
				form: "json_mode",
				context_window: 128_000,
				input_usd_per_million: 0.35,
				output_usd_per_million: 0.75,
			},
			{
				model: LLAMA,
				form: "json_mode",
				context_window: 131_000,
				input_usd_per_million: 0.27,
				output_usd_per_million: 0.85,
			},
			{
				model: "@cf/cloudflare/clef",
				form: "clef",
				context_window: 65_536,
				input_usd_per_million: 0.24,
				output_usd_per_million: null,
			},
			{
				model: "@cf/cloudflare/clef-flash",
				form: "clef",
				context_window: 65_536,
				input_usd_per_million: 0.09,
				output_usd_per_million: null,
			},
		]);
	});

	it("refuses to chat with Clef, and to run without the binding", async () => {
		const { transport, calls } = bindingTransport([chatAnswer("x")]);
		await expect(
			workersAiAdapter.complete(request({ model: "@cf/cloudflare/clef" }), null, transport),
		).rejects.toBeInstanceOf(UnsupportedModelError);
		expect(calls).toEqual([]);
		await expect(
			workersAiAdapter.complete(request(), null, {
				fetch: () => Promise.reject(new Error("unused")),
			}),
		).rejects.toBeInstanceOf(ProviderConfigurationError);
	});

	it("gives up on a call that does not answer within the transport's timeout", async () => {
		vi.useFakeTimers();
		const transport: ModelTransport = {
			fetch: () => Promise.reject(new Error("unused")),
			ai: { run: () => new Promise(() => {}) },
			timeoutMs: 5_000,
		};
		const failure = workersAiAdapter
			.complete(request(), null, transport)
			.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(await failure).toEqual(
			new ProviderConnectionError("The model did not answer within 5 seconds."),
		);
		expect(await failure).toBeInstanceOf(ProviderConnectionError);
	});
});
