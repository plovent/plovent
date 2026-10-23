/**
 * AI Gateway's catalogue as a judge: Plovent's own provider, which PostHog
 * has no counterpart for, so every test here is Plovent's own, against
 * Cloudflare's docs (the binding's methods and Unified Billing, read
 * 2026-10-04; the catalogue's model pages and raw input schemas, read
 * 2026-10-07). The binding is a fake answering from a list
 * (`binding.fixture.ts`).
 *
 * What is pinned: no gateway, no catalogue; an `anthropic/…` model asked in
 * Anthropic's Messages form, every other in OpenAI's chat completions, each
 * through the gateway option with logs off; the answer read by its shape;
 * the binding's failures mapped; the curated list, PostHog's curated models
 * as the catalogue names them.
 */

import { describe, expect, it } from "vitest";
import { AI_GATEWAY_JUDGE_MODELS, aiGatewayAdapter, catalogueFormat } from "./aigateway.ts";
import { ANTHROPIC_CONFIG } from "./anthropic.ts";
import { bindingTransport, GATEWAY_OPTION, inferenceError } from "./binding.fixture.ts";
import {
	OutputTokenLimitError,
	ProviderConfigurationError,
	RetryableRateLimitError,
	StructuredOutputParseError,
} from "./errors.ts";
import { Verdict } from "./fetch.fixture.ts";
import { GEMINI_CONFIG } from "./gemini.ts";
import { OPENAI_CONFIG } from "./openai.ts";
import type { ChatRequest, ModelTransport } from "./types.ts";

const GATEWAY = { gateway: { id: "evals" } };

const request = (overrides: Partial<ChatRequest> = {}): ChatRequest => ({
	provider: "ai_gateway",
	model: "openai/gpt-5-mini",
	system: "You are an evaluator.",
	messages: [{ role: "user", content: "Input: hi\nOutput: hello" }],
	responseFormat: Verdict,
	...overrides,
});

const chatAnswer = (content: string) => ({
	id: "chatcmpl-gw",
	object: "chat.completion",
	created: 0,
	model: "gpt-5-mini-2025-08-07",
	choices: [
		{ index: 0, finish_reason: "stop", message: { role: "assistant", content, refusal: null } },
	],
	usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 },
	gatewayMetadata: { keySource: "Unified" },
});

const anthropicAnswer = (text: string, stopReason = "end_turn") => ({
	id: "msg_gw",
	type: "message",
	role: "assistant",
	model: "claude-haiku-4-5-20251001",
	content: [{ type: "text", text }],
	stop_reason: stopReason,
	usage: { input_tokens: 40, output_tokens: 9 },
	gatewayMetadata: { keySource: "Unified" },
});

async function complete(
	answer: unknown,
	overrides: Partial<ChatRequest> = {},
	extra: Omit<ModelTransport, "fetch" | "ai"> = GATEWAY,
) {
	const { transport, calls } = bindingTransport([answer], extra);
	const response = await aiGatewayAdapter.complete(request(overrides), null, transport);
	return { response, calls };
}

describe("Plovent: no gateway, no catalogue", () => {
	it("refuses to run without AI_GATEWAY, saying it must be set, before asking anything", async () => {
		const { transport, calls } = bindingTransport([chatAnswer('{"verdict": true}')]);
		const failure = aiGatewayAdapter.complete(request(), null, transport);
		await expect(failure).rejects.toBeInstanceOf(ProviderConfigurationError);
		await expect(failure).rejects.toThrow("AI_GATEWAY must be set");
		expect(calls).toEqual([]);
	});

	it("refuses to run without the AI binding", async () => {
		await expect(
			aiGatewayAdapter.complete(request(), null, {
				...GATEWAY,
				fetch: () => Promise.reject(new Error("unused")),
			}),
		).rejects.toBeInstanceOf(ProviderConfigurationError);
	});
});

describe("Plovent: each catalogue model asked in its format", () => {
	it.each(["openai/gpt-5-mini", "google/gemini-2.5-flash"])(
		"asks %s in OpenAI's chat completion form, through the gateway, logs off",
		async (model) => {
			const { calls, response } = await complete(chatAnswer('{"verdict": true}'), { model });
			expect(calls[0]).toEqual({
				model,
				inputs: {
					messages: [
						{ role: "system", content: "You are an evaluator." },
						{ role: "user", content: "Input: hi\nOutput: hello" },
					],
					response_format: {
						type: "json_schema",
						json_schema: {
							schema: {
								properties: { verdict: { title: "Verdict", type: "boolean" } },
								required: ["verdict"],
								title: "_Verdict",
								type: "object",
								additionalProperties: false,
							},
							name: "_Verdict",
							strict: true,
						},
					},
				},
				options: GATEWAY_OPTION,
			});
			expect(response).toEqual({
				content: '{"verdict": true}',
				model,
				usage: {
					input_tokens: 40,
					output_tokens: 9,
					total_tokens: 49,
					cache_read_tokens: 0,
					cache_write_tokens: 0,
				},
				parsed: { verdict: true },
			});
		},
	);

	it("asks an Anthropic model in Messages form, as the Anthropic adapter asks Claude, the model left to the binding", async () => {
		const { calls, response } = await complete(anthropicAnswer('{"verdict": false}'), {
			model: "anthropic/claude-haiku-4.5",
		});
		expect(calls[0]).toEqual({
			model: "anthropic/claude-haiku-4.5",
			inputs: {
				system: "You are an evaluator.",
				messages: [{ role: "user", content: "Input: hi\nOutput: hello" }],
				max_tokens: ANTHROPIC_CONFIG.MAX_TOKENS,
				output_config: {
					format: {
						type: "json_schema",
						schema: {
							type: "object",
							title: "_Verdict",
							properties: { verdict: { type: "boolean", title: "Verdict" } },
							additionalProperties: false,
							required: ["verdict"],
						},
					},
				},
			},
			options: GATEWAY_OPTION,
		});
		expect(response).toEqual({
			content: '{"verdict": false}',
			model: "anthropic/claude-haiku-4.5",
			usage: { input_tokens: 40, output_tokens: 9, total_tokens: 49 },
			parsed: { verdict: false },
		});
	});

	it("reads an Anthropic reply as the Anthropic adapter does: stopped at the limit is an output limit", async () => {
		await expect(
			complete(anthropicAnswer('{"verd', "max_tokens"), { model: "anthropic/claude-sonnet-4.6" }),
		).rejects.toBeInstanceOf(OutputTokenLimitError);
	});

	it("tells the formats apart by the model's author", () => {
		expect(catalogueFormat("anthropic/claude-opus-4.8")).toBe("anthropic_messages");
		expect(catalogueFormat("openai/o3")).toBe("chat_completions");
		expect(catalogueFormat("google/gemini-3-flash")).toBe("chat_completions");
		expect(catalogueFormat("xai/grok-4")).toBe("chat_completions");
	});
});

describe("Plovent: the answer, by its shape", () => {
	it("reads whichever shape came back, whatever was asked", async () => {
		const { response } = await complete(anthropicAnswer('{"verdict": true}'), {
			model: "openai/gpt-4.1",
		});
		expect(response.parsed).toEqual({ verdict: true });
	});

	it("calls an answer of neither shape unreadable, or empty without a format", async () => {
		await expect(complete({ candidates: [] })).rejects.toBeInstanceOf(StructuredOutputParseError);
		const { response } = await complete({ candidates: [] }, { responseFormat: undefined });
		expect(response).toEqual({
			content: "",
			model: "openai/gpt-5-mini",
			usage: null,
			parsed: null,
		});
	});

	it("maps the binding's failures as a Workers AI call's", async () => {
		await expect(
			complete(inferenceError(3040, "Capacity temporarily exceeded, please try again.")),
		).rejects.toBeInstanceOf(RetryableRateLimitError);
	});
});

describe("Plovent: the curated catalogue", () => {
	it("needs no key and lists the curated judges", async () => {
		const { transport } = bindingTransport([], GATEWAY);
		expect(aiGatewayAdapter.name).toBe("ai_gateway");
		expect(await aiGatewayAdapter.validateKey("", {}, transport)).toEqual(["ok", null]);
		expect(await aiGatewayAdapter.listModels(null, {}, transport)).toEqual([
			...AI_GATEWAY_JUDGE_MODELS,
		]);
		expect(aiGatewayAdapter.recommendedModels()).toEqual(new Set(AI_GATEWAY_JUDGE_MODELS));
	});

	it("is PostHog's curated OpenAI, Anthropic and Gemini models as the catalogue names them, where it has them", () => {
		const catalogued = new Set(AI_GATEWAY_JUDGE_MODELS);
		const expected = [
			...OPENAI_CONFIG.SUPPORTED_MODELS.filter((model) => model !== "gpt-5.2").map(
				(model) => `openai/${model}`,
			),
			...ANTHROPIC_CONFIG.SUPPORTED_MODELS.filter(
				(model) => !["claude-opus-4-1", "claude-opus-4-0", "claude-sonnet-4-0"].includes(model),
			).map((model) => `anthropic/${model.replace(/-(\d)$/, ".$1")}`),
			...GEMINI_CONFIG.SUPPORTED_MODELS.filter((model) => !/^gemini-(1\.5|2\.0)-/.test(model)).map(
				(model) => `google/${model.replace(/-preview$/, "")}`,
			),
		];
		expect(AI_GATEWAY_JUDGE_MODELS).toEqual(expected);
		expect(catalogued.size).toBe(AI_GATEWAY_JUDGE_MODELS.length);
	});
});
