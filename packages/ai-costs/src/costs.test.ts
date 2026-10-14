/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: the cost cases of
 * nodejs/src/ingestion/pipelines/ai/process-ai-event.test.ts, against the same
 * mocked cost book (gpt-4 priced at $0.20 a token, so the arithmetic is legible
 * in the assertions). Each `it` names the test it ports; the cases about trace
 * properties, model parameters and tool calls belong to the parts of
 * `process-ai-event.ts` this package does not port.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { CostModelSource } from "./cost-model-matching.ts";
import type { Properties } from "./cost-utils.ts";
import { COSTED_AI_EVENTS, processCost } from "./costs.ts";
import { applyCosts } from "./index.ts";

vi.mock("./providers/index.ts", () => {
	const rows = {
		"openai/gpt-4": { prompt_token: 0.2, completion_token: 0.2 },
		"anthropic/claude-sonnet-4": {
			prompt_token: 0.000003,
			completion_token: 0.000015,
			cache_read_token: 3e-7,
			cache_write_token: 0.00000375,
		},
		"perplexity/sonar-pro": {
			prompt_token: 0.000001,
			completion_token: 0.000001,
			request: 0.005,
			web_search: 0.005,
		},
	} as const;
	const providers: Record<string, string> = {
		"openai/gpt-4": "openai",
		"anthropic/claude-sonnet-4": "anthropic",
		"perplexity/sonar-pro": "perplexity",
	};

	const openRouterCostsByModel = Object.fromEntries(
		Object.entries(rows).map(([model, cost]) => [
			model,
			{ model, cost: { default: cost, [providers[model] ?? "default"]: cost } },
		]),
	);
	return { openRouterCostsByModel, manualCostsByModel: {} };
});

/** PostHog's fixture event, as its properties bag. */
let properties: Properties;

beforeEach(() => {
	properties = {
		$ai_model: "gpt-4",
		$ai_provider: "openai",
		$ai_input_tokens: 100,
		$ai_output_tokens: 50,
	};
});

describe("event matching", () => {
	it.each(["$ai_generation", "$ai_embedding", "$ai_evaluation"])(
		"processes cost calculation for %s events",
		(event) => {
			expect(applyCosts(event, properties)).toBe(true);

			expect(properties.$ai_input_cost_usd).toBe(20);
			expect(properties.$ai_output_cost_usd).toBe(10);
			expect(properties.$ai_total_cost_usd).toBe(30);
		},
	);

	it("does not process cost for other AI events", () => {
		expect(applyCosts("$ai_span", properties)).toBe(false);
		expect(properties.$ai_total_cost_usd).toBeUndefined();
	});

	it("does not match non-AI events", () => {
		const before = { ...properties };

		expect(applyCosts("$other_event", properties)).toBe(false);
		expect(properties).toEqual(before);
	});

	it("matches exactly PostHog's COSTED_AI_EVENT_TYPES", () => {
		expect([...COSTED_AI_EVENTS].sort()).toEqual([
			"$ai_embedding",
			"$ai_evaluation",
			"$ai_generation",
		]);
	});
});

describe("cost calculation", () => {
	it("calculates correct cost for prompt and completion tokens", () => {
		processCost(properties);

		expect(properties.$ai_total_cost_usd as number).toBeGreaterThan(0);
	});

	// Absent and zero token counts describe different calls, so they must not
	// price the same. Zero is a usage report of nothing; absent is no report.
	it.each([
		{ counts: "absent", tokens: {}, expected: undefined },
		{ counts: "zero", tokens: { $ai_input_tokens: 0, $ai_output_tokens: 0 }, expected: 0 },
	])("records $expected cost when token counts are $counts", ({ tokens, expected }) => {
		delete properties.$ai_input_tokens;
		delete properties.$ai_output_tokens;
		Object.assign(properties, tokens);

		processCost(properties);

		expect(properties.$ai_total_cost_usd).toBe(expected);
		expect(properties.$ai_input_cost_usd).toBe(expected);
		expect(properties.$ai_output_cost_usd).toBe(expected);
	});

	// The properties are named here rather than read from the token count lists,
	// so narrowing either list to the plain input/output counts fails these.
	it.each(["$ai_cache_read_input_tokens", "$ai_audio_input_tokens", "$ai_reasoning_tokens"])(
		"treats %s on its own as a usage report",
		(property) => {
			delete properties.$ai_input_tokens;
			delete properties.$ai_output_tokens;
			properties[property] = 100;

			processCost(properties);

			expect(properties.$ai_total_cost_usd).toBeDefined();
		},
	);

	// Each side is a rate times its own counts, so one reported side must not
	// fabricate a $0 for the other: Anthropic sends input tokens on
	// `message_start` and the output count in the final delta, and an aborted
	// stream carries only the first.
	it.each([
		{
			reported: "input",
			tokens: { $ai_input_tokens: 100 },
			priced: "$ai_input_cost_usd",
			absent: "$ai_output_cost_usd",
		},
		{
			reported: "output",
			tokens: { $ai_output_tokens: 50 },
			priced: "$ai_output_cost_usd",
			absent: "$ai_input_cost_usd",
		},
	])("prices only the $reported side when only it reported usage", ({ tokens, priced, absent }) => {
		delete properties.$ai_input_tokens;
		delete properties.$ai_output_tokens;
		Object.assign(properties, tokens);

		processCost(properties);

		expect(properties[priced]).toBeGreaterThan(0);
		expect(properties[absent]).toBeUndefined();
	});
});

describe("model cost tracking", () => {
	it("sets $ai_model_cost_used to track which model was used for cost calculation", () => {
		processCost(properties);

		expect(properties.$ai_model_cost_used).toBe("openai/gpt-4");
		expect(properties.$ai_cost_model_source).toBe(CostModelSource.OpenRouter);
		expect(properties.$ai_cost_model_provider).toBe("openai");
	});

	it("does not set model_cost_used when no match found", () => {
		properties.$ai_model = "completely-unknown-model-xyz";

		processCost(properties);

		expect(properties.$ai_model_cost_used).toBeUndefined();
		expect(properties.$ai_total_cost_usd).toBeUndefined();
	});
});

describe("cost optimization bypass", () => {
	it("skips calculation when costs are pre-calculated", () => {
		properties.$ai_input_cost_usd = 10.5;
		properties.$ai_output_cost_usd = 5.5;

		processCost(properties);

		expect(properties.$ai_input_cost_usd).toBe(10.5);
		expect(properties.$ai_output_cost_usd).toBe(5.5);
		expect(properties.$ai_total_cost_usd).toBe(16);
		expect(properties.$ai_model_cost_used).toBeUndefined();
		expect(properties.$ai_cost_model_provider).toBeUndefined();
		// Marked as passthrough, so a reader knows the pipeline did not price it.
		expect(properties.$ai_cost_model_source).toBe(CostModelSource.Passthrough);
	});

	it("calculates total when input/output exist but total is missing", () => {
		properties.$ai_input_cost_usd = 3.5;
		properties.$ai_output_cost_usd = 2.5;

		processCost(properties);

		expect(properties.$ai_total_cost_usd).toBe(6);
	});

	it("preserves existing total cost when all costs are present", () => {
		properties.$ai_input_cost_usd = 3;
		properties.$ai_output_cost_usd = 2;
		properties.$ai_total_cost_usd = 10; // Intentionally not the sum.

		processCost(properties);

		expect(properties.$ai_total_cost_usd).toBe(10);
	});

	it("preserves user-provided web_search_cost when model-based calculation happens", () => {
		properties.$ai_web_search_cost_usd = 0.035;

		processCost(properties);

		expect(properties.$ai_web_search_cost_usd).toBe(0.035);
	});

	it("preserves user-provided total_cost when model-based calculation happens", () => {
		properties.$ai_total_cost_usd = 0.5;

		processCost(properties);

		expect(properties.$ai_total_cost_usd).toBe(0.5);
		// Without the passthrough flag a supplied total does not skip the
		// estimate: the input/output split is still computed from the model.
		expect(properties.$ai_input_cost_usd).toBe(20);
		expect(properties.$ai_output_cost_usd).toBe(10);
		expect(properties.$ai_cost_model_source).not.toBe(CostModelSource.Passthrough);
	});

	it("preserves user-provided request_cost when model-based calculation happens", () => {
		properties.$ai_request_cost_usd = 0.02;

		processCost(properties);

		expect(properties.$ai_request_cost_usd).toBe(0.02);
	});

	// "0x10" earns its place next to "abc": `Number()` reads it as 16, so a check
	// that does not also replace the value lets the original string through.
	it.each([
		"$ai_input_cost_usd",
		"$ai_output_cost_usd",
		"$ai_request_cost_usd",
		"$ai_web_search_cost_usd",
		"$ai_total_cost_usd",
	])("recomputes costs when the pre-calculated %s is unusable", (property) => {
		for (const value of ["abc", "0x10", "1_000", "Infinity"]) {
			const candidate: Properties = {
				$ai_model: "gpt-4",
				$ai_provider: "openai",
				$ai_input_tokens: 100,
				$ai_output_tokens: 50,
				[property]: value,
			};

			processCost(candidate);

			expect(candidate.$ai_input_cost_usd).toBeCloseTo(20, 6);
			expect(candidate.$ai_output_cost_usd).toBeCloseTo(10, 6);
			expect(candidate.$ai_total_cost_usd).toBeCloseTo(30, 6);
		}
	});

	// Valid input and output costs short-circuit to a passthrough, where the
	// total is only recomputed when falsy, so an unusable one would be kept.
	it.each(["abc", "0x10"])("recomputes a passthrough total of %p", (total) => {
		properties.$ai_input_cost_usd = 3;
		properties.$ai_output_cost_usd = 2;
		properties.$ai_total_cost_usd = total;

		processCost(properties);

		expect(properties.$ai_total_cost_usd).toBe(5);
		expect(properties.$ai_cost_model_source).toBe(CostModelSource.Passthrough);
	});

	it.each([true, "true"])("passes the total through when $ai_cost_passthrough is %p", (flag) => {
		properties.$ai_cost_passthrough = flag;
		properties.$ai_total_cost_usd = 0.000372;

		processCost(properties);

		expect(properties.$ai_total_cost_usd).toBe(0.000372);
		expect(properties.$ai_cost_model_source).toBe(CostModelSource.Passthrough);
		expect(properties.$ai_input_cost_usd).toBeUndefined();
		expect(properties.$ai_output_cost_usd).toBeUndefined();
	});

	it("passes a zero total through, which a BYOK gateway reports", () => {
		properties.$ai_cost_passthrough = true;
		properties.$ai_total_cost_usd = 0;

		processCost(properties);

		expect(properties.$ai_total_cost_usd).toBe(0);
		expect(properties.$ai_cost_model_source).toBe(CostModelSource.Passthrough);
	});

	it("ignores $ai_cost_passthrough when no usable total is present", () => {
		properties.$ai_cost_passthrough = true;

		processCost(properties);

		expect(properties.$ai_total_cost_usd).toBe(30);
		expect(properties.$ai_cost_model_source).not.toBe(CostModelSource.Passthrough);
	});

	// "false" must read as off, not as a truthy string.
	it("treats a non-truthy $ai_cost_passthrough as off", () => {
		properties.$ai_cost_passthrough = "false";

		processCost(properties);

		expect(properties.$ai_input_cost_usd).toBe(20);
		expect(properties.$ai_cost_model_source).not.toBe(CostModelSource.Passthrough);
	});

	// The same with a total present, where a truthiness check on the flag would
	// pass a client total straight through instead of pricing the call.
	it("prices the call when a non-truthy $ai_cost_passthrough comes with a total", () => {
		properties.$ai_cost_passthrough = "false";
		properties.$ai_total_cost_usd = 0.000372;

		processCost(properties);

		expect(properties.$ai_input_cost_usd).toBe(20);
		expect(properties.$ai_cost_model_source).toBe(CostModelSource.OpenRouter);
	});

	// A total of zero is a total: a call the provider billed nothing for is not
	// a call nobody priced, so the computed sum must not overwrite it.
	it("keeps a client-supplied total of zero", () => {
		properties.$ai_total_cost_usd = 0;

		processCost(properties);

		expect(properties.$ai_total_cost_usd).toBe(0);
		expect(properties.$ai_input_cost_usd).toBe(20);
	});

	// A usable cost has to come out as the parsed number, not the original
	// string, since these properties are read as floats downstream.
	it("parses pre-calculated costs supplied as numeric strings", () => {
		properties.$ai_input_cost_usd = "3";
		properties.$ai_output_cost_usd = " 2.5 ";

		processCost(properties);

		expect(properties.$ai_input_cost_usd).toBe(3);
		expect(properties.$ai_output_cost_usd).toBe(2.5);
		expect(properties.$ai_total_cost_usd).toBe(5.5);
	});
});

describe("custom token pricing", () => {
	it("uses custom pricing when provided", () => {
		properties.$ai_input_token_price = 0.001;
		properties.$ai_output_token_price = 0.002;

		processCost(properties);

		expect(properties.$ai_input_cost_usd).toBeCloseTo(0.1, 6);
		expect(properties.$ai_output_cost_usd).toBeCloseTo(0.1, 6);
		expect(properties.$ai_total_cost_usd).toBeCloseTo(0.2, 6);
		expect(properties.$ai_model_cost_used).toBe("custom");
		expect(properties.$ai_cost_model_source).toBe(CostModelSource.Custom);
		expect(properties.$ai_cost_model_provider).toBe("custom");
	});

	it("uses custom pricing even when model is unknown", () => {
		properties.$ai_model = "some-unknown-model";
		properties.$ai_input_token_price = 0.001;
		properties.$ai_output_token_price = 0.002;

		processCost(properties);

		expect(properties.$ai_total_cost_usd).toBeCloseTo(0.2, 6);
		expect(properties.$ai_model_cost_used).toBe("custom");
	});

	it("custom pricing takes precedence over model matching", () => {
		properties.$ai_input_token_price = 0.001;
		properties.$ai_output_token_price = 0.002;

		processCost(properties);

		// Not the book's $0.20 a token.
		expect(properties.$ai_input_cost_usd).toBeCloseTo(0.1, 6);
		expect(properties.$ai_model_cost_used).toBe("custom");
	});

	it("pre-calculated costs take precedence over custom pricing", () => {
		properties.$ai_input_cost_usd = 1;
		properties.$ai_output_cost_usd = 2;
		properties.$ai_input_token_price = 0.001;
		properties.$ai_output_token_price = 0.002;

		processCost(properties);

		expect(properties.$ai_input_cost_usd).toBe(1);
		expect(properties.$ai_output_cost_usd).toBe(2);
		expect(properties.$ai_cost_model_source).toBe(CostModelSource.Passthrough);
	});

	it("falls back to multipliers when cache prices not provided", () => {
		properties.$ai_input_token_price = 0.001;
		properties.$ai_output_token_price = 0.002;
		properties.$ai_cache_read_input_tokens = 40;

		processCost(properties);

		// 60 * 0.001 + 40 * 0.001 * 0.5.
		expect(properties.$ai_input_cost_usd).toBeCloseTo(0.08, 6);
		expect(properties.$ai_output_cost_usd).toBeCloseTo(0.1, 6);
		expect(properties.$ai_total_cost_usd).toBeCloseTo(0.18, 6);
	});

	it("handles zero custom prices", () => {
		properties.$ai_input_token_price = 0;
		properties.$ai_output_token_price = 0;

		processCost(properties);

		expect(properties.$ai_input_cost_usd).toBe(0);
		expect(properties.$ai_output_cost_usd).toBe(0);
		expect(properties.$ai_total_cost_usd).toBe(0);
		expect(properties.$ai_model_cost_used).toBe("custom");
		expect(properties.$ai_cost_model_provider).toBe("custom");
	});

	it("requires both input and output prices to use custom pricing", () => {
		properties.$ai_input_token_price = 0.001;

		processCost(properties);

		expect(properties.$ai_model_cost_used).toBe("openai/gpt-4");
		expect(properties.$ai_cost_model_source).toBe(CostModelSource.OpenRouter);
		expect(properties.$ai_cost_model_provider).toBe("openai");
	});

	// A price the arithmetic cannot parse counts as unset, so the event bills at
	// model rates rather than throwing or silently billing at a rate of zero.
	it.each<{ description: string; inputPrice: unknown; outputPrice: unknown }>([
		{ description: "non-numeric string input price", inputPrice: "$0.001", outputPrice: 0.002 },
		{ description: "whitespace-only input price", inputPrice: " ", outputPrice: 0.002 },
		{ description: "null input price", inputPrice: null, outputPrice: 0.002 },
		{ description: "object input price", inputPrice: { value: 0.001 }, outputPrice: 0.002 },
		{ description: "boolean input price", inputPrice: true, outputPrice: 0.002 },
		{ description: "non-numeric string output price", inputPrice: 0.001, outputPrice: "$0.002" },
		{ description: "NaN output price", inputPrice: 0.001, outputPrice: Number.NaN },
	])("falls back to model pricing for $description", ({ inputPrice, outputPrice }) => {
		properties.$ai_input_token_price = inputPrice;
		properties.$ai_output_token_price = outputPrice;

		processCost(properties);

		expect(properties.$ai_model_cost_used).toBe("openai/gpt-4");
		expect(properties.$ai_input_cost_usd).toBe(20);
	});

	it("ignores unusable optional prices and keeps custom pricing", () => {
		properties.$ai_input_token_price = 0.001;
		properties.$ai_output_token_price = 0.002;
		properties.$ai_cache_read_token_price = "$0.10";
		properties.$ai_request_price = Number.NaN;
		properties.$ai_web_search_price = " ";
		properties.$ai_cache_read_input_tokens = 40;
		properties.$ai_request_count = 3;
		properties.$ai_web_search_count = 2;

		processCost(properties);

		expect(properties.$ai_model_cost_used).toBe("custom");
		// Cache reads fall back to the 0.5 multiplier: 60 * 0.001 + 40 * 0.0005.
		expect(properties.$ai_input_cost_usd).toBeCloseTo(0.08, 6);
		expect(properties.$ai_output_cost_usd).toBeCloseTo(0.1, 6);
		expect(properties.$ai_request_cost_usd).toBe(0);
		expect(properties.$ai_web_search_cost_usd).toBe(0);
		expect(properties.$ai_total_cost_usd).toBeCloseTo(0.18, 6);
	});

	// Only the Anthropic TTL path consumes the 1-hour cache-write rate, and only
	// when both TTL counts are present.
	it("ignores unusable cache write prices on an Anthropic event", () => {
		Object.assign(properties, {
			$ai_model: "claude-sonnet-4",
			$ai_provider: "anthropic",
			$ai_input_token_price: 0.001,
			$ai_output_token_price: 0.002,
			$ai_cache_write_token_price: "abc",
			$ai_cache_write_1h_token_price: { value: 0.1 },
			$ai_input_tokens: 1000,
			$ai_cache_creation_5m_input_tokens: 100,
			$ai_cache_creation_1h_input_tokens: 200,
			$ai_output_tokens: 50,
		});

		processCost(properties);

		expect(properties.$ai_model_cost_used).toBe("custom");
		// Both writes fall back to prompt-rate multipliers, 1.25 for 5m and 2 for
		// 1h: 1000 * 0.001 + 100 * 0.00125 + 200 * 0.002.
		expect(properties.$ai_input_cost_usd).toBeCloseTo(1.525, 6);
		expect(properties.$ai_output_cost_usd).toBeCloseTo(0.1, 6);
	});

	it("treats a null cache read price as unset rather than free", () => {
		properties.$ai_input_token_price = 0.001;
		properties.$ai_output_token_price = 0.002;
		properties.$ai_cache_read_token_price = null;
		properties.$ai_cache_read_input_tokens = 40;

		processCost(properties);

		expect(properties.$ai_input_cost_usd).toBeCloseTo(0.08, 6);
	});

	it("accepts numeric-string custom prices", () => {
		properties.$ai_input_token_price = "0.001";
		properties.$ai_output_token_price = "0.002";

		processCost(properties);

		expect(properties.$ai_input_cost_usd).toBeCloseTo(0.1, 6);
		expect(properties.$ai_model_cost_used).toBe("custom");
	});

	it.each([
		{ description: "works without provider when using custom pricing", missing: "$ai_provider" },
		{ description: "works without model when using custom pricing", missing: "$ai_model" },
	])("$description", ({ missing }) => {
		delete properties[missing];
		properties.$ai_input_token_price = 0.001;
		properties.$ai_output_token_price = 0.002;

		processCost(properties);

		expect(properties.$ai_total_cost_usd).toBeCloseTo(0.2, 6);
		expect(properties.$ai_model_cost_used).toBe("custom");
	});
});

describe("request and web search cost handling", () => {
	beforeEach(() => {
		properties.$ai_provider = "perplexity";
		properties.$ai_model = "sonar-pro";
	});

	it("calculates request cost with model-based pricing and default count", () => {
		processCost(properties);

		// Tokens 0.00015; request 1 * 0.005, the count defaulting to 1.
		expect(properties.$ai_input_cost_usd).toBeCloseTo(0.0001, 6);
		expect(properties.$ai_output_cost_usd).toBeCloseTo(0.00005, 6);
		expect(properties.$ai_request_cost_usd).toBeCloseTo(0.005, 6);
		expect(properties.$ai_total_cost_usd).toBeCloseTo(0.00515, 6);
	});

	it("calculates request cost with explicit request count", () => {
		properties.$ai_request_count = 3;

		processCost(properties);

		expect(properties.$ai_request_cost_usd).toBeCloseTo(0.015, 6);
		expect(properties.$ai_total_cost_usd).toBeCloseTo(0.01515, 6);
	});

	it("calculates request cost with zero count", () => {
		properties.$ai_request_count = 0;

		processCost(properties);

		expect(properties.$ai_request_cost_usd).toBe(0);
		expect(properties.$ai_total_cost_usd).toBeCloseTo(0.00015, 6);
	});

	it("does not calculate request cost for models without request pricing", () => {
		properties.$ai_provider = "openai";
		properties.$ai_model = "gpt-4";
		properties.$ai_request_count = 5;

		processCost(properties);

		expect(properties.$ai_request_cost_usd).toBe(0);
		expect(properties.$ai_total_cost_usd).toBe(30);
	});

	it("uses custom request pricing when provided", () => {
		properties.$ai_input_token_price = 0.000001;
		properties.$ai_output_token_price = 0.000001;
		properties.$ai_request_price = 0.01;
		properties.$ai_request_count = 2;

		processCost(properties);

		expect(properties.$ai_request_cost_usd).toBeCloseTo(0.02, 6);
		expect(properties.$ai_total_cost_usd).toBeCloseTo(0.02015, 6);
		expect(properties.$ai_model_cost_used).toBe("custom");
	});

	it("prices web searches the provider reported, with no token counts at all", () => {
		// A search charge is billed per search, so it stays known when the token
		// counts never arrived.
		delete properties.$ai_input_tokens;
		delete properties.$ai_output_tokens;
		properties.$ai_web_search_count = 4;

		processCost(properties);

		expect(properties.$ai_web_search_cost_usd).toBeCloseTo(0.02, 6);
		expect(properties.$ai_input_cost_usd).toBeUndefined();
		expect(properties.$ai_total_cost_usd).toBeCloseTo(0.025, 6);
	});
});

describe("modality tokens end to end", () => {
	it("extracts Gemini audio input tokens from $ai_usage before pricing", () => {
		// The usage blob is read for its modality split, then dropped.
		const audio: Properties = {
			$ai_model: "gpt-4",
			$ai_provider: "openai",
			$ai_input_tokens: 100,
			$ai_output_tokens: 50,
			$ai_usage: {
				prompt_token_count: 100,
				prompt_tokens_details: [
					{ modality: "AUDIO", token_count: 60 },
					{ modality: "TEXT", token_count: 40 },
				],
			},
		};

		processCost(audio);

		expect(audio.$ai_audio_input_tokens).toBe(60);
		expect(audio.$ai_usage).toBeUndefined();
		// No audio rate on this row, so audio bills at the prompt rate and the
		// total is unchanged: 100 * 0.2 + 50 * 0.2.
		expect(audio.$ai_total_cost_usd).toBe(30);
	});
});
