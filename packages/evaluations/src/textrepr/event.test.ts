/**
 * The event formatters, held to PostHog's tests at `019dfc5109`:
 * `products/ai_observability/backend/text_repr/formatters/test/test_event_formatter.py`,
 * 39 of its 46 cases, each named after PostHog's, a parameterized one's
 * rows after their ids. Where PostHog builds an error's text with
 * `json.dumps`, `pythonJsonDumps` writes it as Python does.
 *
 * Left out: `TestFormatEventTextReprFromAiEventsRow` (7), the adapter for
 * callers that read `ai_events`' separate columns. The judges format a
 * trace's events with their properties whole, as plovent's trace read
 * answers them (its moved columns put back), so nothing here needs it.
 */

import { describe, expect, it } from "vitest";
import { pythonJsonDumps } from "../python.ts";
import { MISSING_TOOL_OUTPUT_NOTE } from "./constants.ts";
import {
	dictToYamlLines,
	formatEmbeddingTextRepr,
	formatEvaluationTextRepr,
	formatEventTextRepr,
	formatGenerationTextRepr,
} from "./event.ts";

describe("TestDictToYamlLines", () => {
	it("test_simple_dict", () => {
		expect(dictToYamlLines({ key1: "value1", key2: "value2" })).toEqual([
			"key1: value1",
			"key2: value2",
		]);
	});

	it("test_nested_dict", () => {
		expect(dictToYamlLines({ outer: { inner: "value" } })).toEqual(["outer:", "  inner: value"]);
	});

	it("test_list_of_primitives", () => {
		expect(dictToYamlLines({ items: ["item1", "item2"] })).toEqual([
			"items:",
			"  - item1",
			"  - item2",
		]);
	});

	it("test_list_of_dicts", () => {
		expect(dictToYamlLines({ items: [{ name: "item1" }, { name: "item2" }] })).toEqual([
			"items:",
			"  -",
			"    name: item1",
			"  -",
			"    name: item2",
		]);
	});

	it("test_deeply_nested_structure", () => {
		expect(dictToYamlLines({ level1: { level2: { level3: "value" } } })).toEqual([
			"level1:",
			"  level2:",
			"    level3: value",
		]);
	});

	it("test_mixed_types", () => {
		const lines = dictToYamlLines({ str: "text", num: 42, bool: true, null: null });
		expect(lines).toContain("str: text");
		expect(lines).toContain("num: 42");
		expect(lines).toContain("bool: True");
		expect(lines).toContain("null: None");
	});
});

describe("TestErrorFormattingGeneration", () => {
	it("test_error_with_json_string", () => {
		const errorJson = pythonJsonDumps({
			status: 400,
			message: "Invalid parameter",
			code: "invalid_request",
		});
		const result = formatGenerationTextRepr({
			properties: { $ai_error: errorJson, $ai_is_error: true },
		});
		expect(result).toContain("ERROR:");
		expect(result).toContain("status: 400");
		expect(result).toContain("message: Invalid parameter");
		expect(result).toContain("code: invalid_request");
	});

	it("test_error_with_nested_json_string", () => {
		// The nested errors OpenAI and Anthropic answer with.
		const errorJson = pythonJsonDumps({
			status: 400,
			error: {
				message:
					"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
				type: "invalid_request_error",
				param: "max_tokens",
				code: "unsupported_parameter",
			},
			code: "unsupported_parameter",
		});
		const result = formatGenerationTextRepr({
			properties: { $ai_error: errorJson, $ai_is_error: true },
		});
		expect(result).toContain("ERROR:");
		expect(result).toContain("status: 400");
		expect(result).toContain("error:");
		expect(result).toContain("message: Unsupported parameter");
		expect(result).toContain("type: invalid_request_error");
	});

	it("test_error_with_dict_directly", () => {
		const result = formatGenerationTextRepr({
			properties: { $ai_error: { message: "Connection timeout", code: 503 }, $ai_is_error: true },
		});
		expect(result).toContain("ERROR:");
		expect(result).toContain("message: Connection timeout");
		expect(result).toContain("code: 503");
	});

	it("test_error_with_plain_string", () => {
		const errorString = "Connection timeout after 30 seconds";
		const result = formatGenerationTextRepr({
			properties: { $ai_error: errorString, $ai_is_error: true },
		});
		expect(result).toContain("ERROR:");
		expect(result).toContain(errorString);
	});

	it("test_error_with_invalid_json_string", () => {
		// Text that is not JSON is shown as it is.
		const errorString = "Not valid JSON: {broken";
		const result = formatGenerationTextRepr({
			properties: { $ai_error: errorString, $ai_is_error: true },
		});
		expect(result).toContain("ERROR:");
		expect(result).toContain(errorString);
	});

	it("test_error_is_true_without_error_value", () => {
		const result = formatGenerationTextRepr({ properties: { $ai_is_error: true } });
		expect(result).toContain("ERROR:");
		expect(result).toContain("An error occurred (no details available)");
	});

	it("test_error_with_complex_nested_structure", () => {
		const errorJson = pythonJsonDumps({
			message: "Multiple validation errors",
			errors: [
				{ field: "temperature", message: "Must be between 0 and 2" },
				{ field: "max_tokens", message: "Must be positive" },
			],
		});
		const result = formatGenerationTextRepr({
			properties: { $ai_error: errorJson, $ai_is_error: true },
		});
		expect(result).toContain("ERROR:");
		expect(result).toContain("message: Multiple validation errors");
		expect(result).toContain("errors:");
		expect(
			result.replaceAll("\n", " ").includes("- field: temperature") ||
				result.includes("field: temperature"),
		).toBe(true);
	});

	it("test_no_error_section_when_no_error", () => {
		expect(formatGenerationTextRepr({ properties: { $ai_model: "gpt-4" } })).not.toContain(
			"ERROR:",
		);
	});
});

describe("TestErrorFormattingEmbedding", () => {
	it("test_embedding_error_with_json_string", () => {
		const errorJson = pythonJsonDumps({ status: 500, message: "Internal server error" });
		const result = formatEmbeddingTextRepr({
			properties: { $ai_error: errorJson, $ai_is_error: true },
		});
		expect(result).toContain("ERROR:");
		expect(result).toContain("status: 500");
		expect(result).toContain("message: Internal server error");
	});

	it("test_embedding_error_with_plain_string", () => {
		const errorString = "Rate limit exceeded";
		const result = formatEmbeddingTextRepr({
			properties: { $ai_error: errorString, $ai_is_error: true },
		});
		expect(result).toContain("ERROR:");
		expect(result).toContain(errorString);
	});
});

describe("TestEvaluationFormatting", () => {
	it.each<[string, unknown, boolean, boolean | string, string]>([
		["numeric", 0, true, false, "0"],
		["numeric", 7.25, true, false, "7.25"],
		["numeric", null, false, false, "N/A"],
		["categorical", [], true, false, "[]"],
		["categorical", ["resolved"], true, false, "['resolved']"],
		["categorical", null, false, false, "N/A"],
		["categorical", null, false, true, "Skipped"],
		["categorical", null, false, "true", "Skipped"],
		["numeric", null, false, true, "Skipped"],
	])("test_typed_evaluation[%#]", (outputType, score, applicable, skipped, expected) => {
		const event = {
			properties: {
				$ai_evaluation_result_type: outputType,
				[`$ai_evaluation_${outputType}_result`]: score,
				$ai_evaluation_applicable: applicable,
				$ai_evaluation_skipped: skipped,
			},
		};
		expect(formatEvaluationTextRepr(event)).toContain(`Result: ${expected}`);
	});

	it("test_evaluation_pass_with_reasoning", () => {
		const result = formatEvaluationTextRepr({
			properties: {
				$ai_evaluation_name: "Factual accuracy",
				$ai_evaluation_result: true,
				$ai_evaluation_reasoning: "The response is factually correct.",
			},
		});
		expect(result).toContain(
			"EVALUATION: Factual accuracy | Result: true | Reasoning: The response is factually correct.",
		);
	});

	it("test_evaluation_fail_with_reasoning", () => {
		const result = formatEvaluationTextRepr({
			properties: {
				$ai_evaluation_name: "Relevance check",
				$ai_evaluation_result: false,
				$ai_evaluation_reasoning: "The response does not address the query.",
			},
		});
		expect(result).toContain(
			"EVALUATION: Relevance check | Result: false | Reasoning: The response does not address the query.",
		);
	});

	it("test_evaluation_na", () => {
		const result = formatEvaluationTextRepr({
			properties: {
				$ai_evaluation_name: "Code quality",
				$ai_evaluation_result: false,
				$ai_evaluation_applicable: false,
			},
		});
		expect(result).toContain("EVALUATION: Code quality | Result: N/A");
	});

	it("test_evaluation_string_result", () => {
		const result = formatEvaluationTextRepr({
			properties: { $ai_evaluation_name: "Check", $ai_evaluation_result: "true" },
		});
		expect(result).toContain("EVALUATION: Check | Result: true");
	});

	it("test_evaluation_no_reasoning", () => {
		const result = formatEvaluationTextRepr({
			properties: { $ai_evaluation_name: "Quick check", $ai_evaluation_result: true },
		});
		expect(result).toContain("EVALUATION: Quick check | Result: true");
		expect(result).not.toContain("Reasoning:");
	});

	it("test_evaluation_missing_name", () => {
		const result = formatEvaluationTextRepr({ properties: { $ai_evaluation_result: false } });
		expect(result).toContain("EVALUATION: Unknown evaluation | Result: false");
	});

	it("test_evaluation_hog_runtime", () => {
		const result = formatEvaluationTextRepr({
			properties: {
				$ai_evaluation_name: "Length check",
				$ai_evaluation_result: true,
				$ai_evaluation_runtime: "hog",
			},
		});
		expect(result).toContain("EVALUATION: Length check | Result: true (hog)");
	});

	it("test_evaluation_llm_judge_runtime_with_model", () => {
		const result = formatEvaluationTextRepr({
			properties: {
				$ai_evaluation_name: "Factual accuracy",
				$ai_evaluation_result: false,
				$ai_evaluation_runtime: "llm_judge",
				$ai_evaluation_model: "gpt-4",
				$ai_evaluation_reasoning: "Claim contradicts source.",
			},
		});
		expect(result).toContain("Result: false (llm_judge/gpt-4)");
		expect(result).toContain("Reasoning: Claim contradicts source.");
	});

	it("test_evaluation_llm_judge_runtime_without_model", () => {
		const result = formatEvaluationTextRepr({
			properties: {
				$ai_evaluation_name: "Judge",
				$ai_evaluation_result: true,
				$ai_evaluation_runtime: "llm_judge",
			},
		});
		expect(result).toContain("Result: true (llm_judge)");
	});
});

describe("TestSpanToolResultFormatting", () => {
	const span = (outputState: unknown) => ({
		event: "$ai_span",
		properties: { $ai_span_name: "search", $ai_output_state: outputState },
	});

	it.each<[string, unknown]>([
		["empty_string", ""],
		["none", null],
		["empty_list", []],
	])("test_tool_result_without_content_says_so[%s]", (_name, content) => {
		const state = { type: "tool", name: "search", status: "success", content };
		const result = formatEventTextRepr(span(state));
		expect(result).toContain("[TOOL RESULT] search (success)");
		expect(result).toContain(MISSING_TOOL_OUTPUT_NOTE);
	});

	it("test_tool_result_with_a_falsey_payload_is_kept", () => {
		const state = { type: "tool", name: "count", status: "success", content: 0 };
		const result = formatEventTextRepr(span(state));
		expect(result).toContain("0");
		expect(result).not.toContain(MISSING_TOOL_OUTPUT_NOTE);
	});

	it("test_tool_result_content_blocks_render_as_text", () => {
		const state = {
			type: "tool",
			name: "search",
			status: "success",
			content: [{ type: "text", text: "3 issues found" }],
		};
		const result = formatEventTextRepr(span(state));
		expect(result).toContain("3 issues found");
		expect(result).not.toContain("'type': 'text'");
	});
});
