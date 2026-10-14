/**
 * The trace formatter, held to PostHog's tests at `019dfc5109`:
 * `products/ai_observability/backend/text_repr/formatters/test/test_trace_formatter.py`,
 * 61 of its 74 cases, each named after PostHog's, a parameterized one's
 * rows after their ids. A budget's length is Python's: `pythonLen`.
 *
 * Left out: `TestLLMTraceToFormatterFormat`'s 13 cases of
 * `nest_children=True` (`test_nests_children_under_their_parent` and the
 * rest), which rebuilds the trace view's tree. The judges format a trace
 * flat, `llm_trace_to_formatter_format`'s default ("so existing prompts and
 * evaluations see the events they saw before"), and that is all this port
 * builds; its one test of the flat default is here.
 */

import { describe, expect, it } from "vitest";
import { pythonLen } from "../textsampling.ts";
import { LONE_SURROGATE } from "./pytext.ts";
import { type FormatterOptions, RenderBudgetExceeded, truncateContent } from "./message.ts";
import {
	formatCost,
	formatLatency,
	formatState,
	formatTraceTextRepr,
	getEventSummary,
	type LlmTraceEvent,
	llmTraceToFormatterFormat,
	renderTree,
} from "./trace.ts";

const joined = (lines: readonly string[]) => lines.join("\n");

describe("TestFormatHelpers", () => {
	it("test_format_latency", () => {
		expect(formatLatency(1.23456)).toBe("1.23s");
		expect(formatLatency(0.1)).toBe("0.10s");
		expect(formatLatency(10)).toBe("10.00s");
	});

	it("test_format_cost", () => {
		expect(formatCost(0.0023)).toBe("$0.0023");
		expect(formatCost(1.23456)).toBe("$1.2346");
		expect(formatCost(0)).toBe("$0.0000");
	});

	it("test_coerces_string_valued_metrics", () => {
		// A latency or cost sent as text is read as a number, not refused.
		expect(formatLatency("1.5")).toBe("1.50s");
		expect(formatCost("0.02")).toBe("$0.0200");
		// Text that is no number is shown as it is.
		expect(formatLatency("n/a")).toBe("n/a");
	});
});

describe("TestGetEventSummary", () => {
	it("test_generation_summary_full", () => {
		const summary = getEventSummary({
			event: "$ai_generation",
			properties: {
				$ai_span_name: "my-generation",
				$ai_latency: 0.45,
				$ai_total_cost_usd: 0.0023,
				$ai_model: "gpt-4",
			},
		});
		expect(summary).toContain("my-generation");
		expect(summary).toContain("0.45s");
		expect(summary).toContain("$0.0023");
		expect(summary).toContain("gpt-4");
	});

	it("test_generation_summary_minimal", () => {
		expect(getEventSummary({ event: "$ai_generation", properties: {} })).toContain("generation");
	});

	it("test_generation_summary_with_error", () => {
		const summary = getEventSummary({
			event: "$ai_generation",
			properties: { $ai_span_name: "test", $ai_is_error: true },
		});
		expect(summary).toContain("ERROR");
	});

	it("test_generation_summary_uses_model_as_fallback", () => {
		const summary = getEventSummary({
			event: "$ai_generation",
			properties: { $ai_model: "claude-3" },
		});
		expect(summary).toContain("claude-3");
	});

	it("test_span_summary_full", () => {
		const summary = getEventSummary({
			event: "$ai_span",
			properties: { $ai_span_name: "my-span", $ai_latency: 1.2 },
		});
		expect(summary).toContain("my-span");
		expect(summary).toContain("1.20s");
	});

	it("test_span_summary_with_error", () => {
		const summary = getEventSummary({
			event: "$ai_span",
			properties: { $ai_span_name: "test", $ai_is_error: true },
		});
		expect(summary).toContain("ERROR");
	});

	it.each<[string, string, unknown, string]>([
		["numeric-0", "numeric", 0, "0"],
		["numeric-7.25", "numeric", 7.25, "7.25"],
		["categorical-score2", "categorical", [], "[]"],
		["categorical-score3", "categorical", ["resolved"], "['resolved']"],
	])("test_typed_evaluation_summary[%s]", (_id, outputType, score, written) => {
		const event = {
			event: "$ai_evaluation",
			properties: {
				$ai_evaluation_result_type: outputType,
				[`$ai_evaluation_${outputType}_result`]: score,
			},
		};
		expect(getEventSummary(event)).toBe(`evaluation (${written})`);
	});

	it("test_evaluation_summary_pass", () => {
		const summary = getEventSummary({
			event: "$ai_evaluation",
			properties: { $ai_evaluation_name: "Factual accuracy", $ai_evaluation_result: true },
		});
		expect(summary).toContain("Factual accuracy (true)");
	});

	it("test_evaluation_summary_fail", () => {
		const summary = getEventSummary({
			event: "$ai_evaluation",
			properties: { $ai_evaluation_name: "Relevance", $ai_evaluation_result: false },
		});
		expect(summary).toContain("Relevance (false)");
	});

	it("test_evaluation_summary_na", () => {
		const summary = getEventSummary({
			event: "$ai_evaluation",
			properties: { $ai_evaluation_name: "Code quality", $ai_evaluation_applicable: false },
		});
		expect(summary).toContain("Code quality");
		expect(summary).toContain("N/A");
	});

	it("test_evaluation_summary_default_name", () => {
		const summary = getEventSummary({
			event: "$ai_evaluation",
			properties: { $ai_evaluation_result: true },
		});
		expect(summary).toContain("evaluation");
	});

	it("test_evaluation_summary_includes_hog_runtime", () => {
		const summary = getEventSummary({
			event: "$ai_evaluation",
			properties: {
				$ai_evaluation_name: "Length check",
				$ai_evaluation_result: true,
				$ai_evaluation_runtime: "hog",
			},
		});
		expect(summary).toContain("Length check (hog, true)");
	});

	it("test_evaluation_summary_includes_llm_judge_runtime", () => {
		const summary = getEventSummary({
			event: "$ai_evaluation",
			properties: {
				$ai_evaluation_name: "Factual accuracy",
				$ai_evaluation_result: false,
				$ai_evaluation_runtime: "llm_judge",
			},
		});
		expect(summary).toContain("Factual accuracy (llm_judge, false)");
	});

	it("test_unknown_event_type", () => {
		expect(getEventSummary({ event: "custom_event", properties: {} })).toBe("custom_event");
	});
});

describe("TestTruncateContent", () => {
	it("test_no_truncation_when_short", () => {
		const [lines, truncated] = truncateContent("Short text", { truncate_buffer: 1000 });
		expect(truncated).toBe(false);
		expect(lines).toEqual(["Short text"]);
	});

	it("test_truncation_with_marker", () => {
		const [lines, truncated] = truncateContent("a".repeat(3000), { truncate_buffer: 1000 });
		expect(truncated).toBe(true);
		expect(lines).toHaveLength(5); // [first, "", marker, "", last]
		expect(lines[0]).toBe("a".repeat(500));
		expect(lines[2]).toContain("<<<TRUNCATED|");
		expect(lines[4]).toBe("a".repeat(500));
	});

	it("test_truncation_marker_encoding", () => {
		// The marker holds the middle, encoded.
		const content = `START${"x".repeat(1000)}END`;
		const [lines, truncated] = truncateContent(content, { truncate_buffer: 100 });
		expect(truncated).toBe(true);
		expect(lines[2]).toContain("<<<TRUNCATED|");
		expect(lines[2]).toContain(">>>");
	});
});

describe("TestFormatState", () => {
	it("test_format_empty_state", () => {
		expect(formatState(null, "TEST")).toHaveLength(0);
	});

	it("test_format_string_state", () => {
		const lines = formatState("test state", "INPUT");
		expect(lines).toContain("INPUT:");
		expect(lines).toContain("test state");
	});

	it("test_format_dict_state", () => {
		const lines = formatState({ key: "value", num: 42 }, "STATE");
		expect(lines).toContain("STATE:");
		const result = joined(lines);
		expect(result).toContain("key");
		expect(result).toContain("value");
	});

	it("test_format_list_state", () => {
		const lines = formatState(["item1", "item2"], "STATE");
		expect(lines).toContain("STATE:");
		expect(joined(lines)).toContain("item1");
	});

	it("test_format_with_truncation", () => {
		// The default buffer is 1,000 characters, so this is cut.
		const result = joined(formatState("a".repeat(3000), "STATE"));
		expect(result.includes("TRUNCATED") || result.includes("truncated")).toBe(true);
	});
});

describe("TestRenderTree", () => {
	const markers: FormatterOptions = { include_markers: true, collapsed: false };

	it("test_render_single_node", () => {
		const nodes = [
			{ event: { id: "gen1", event: "$ai_generation", properties: { $ai_span_name: "test" } } },
		];
		const lines = renderTree(nodes, markers);
		expect(lines.length).toBeGreaterThan(0);
		expect(lines.some((line) => line.includes("[GEN]"))).toBe(true);
		expect(lines.some((line) => line.includes("└─") || line.includes("├─"))).toBe(true);
	});

	it("test_render_with_children", () => {
		const nodes = [
			{
				event: { id: "span1", event: "$ai_span", properties: { $ai_span_name: "parent" } },
				children: [
					{
						event: { id: "gen1", event: "$ai_generation", properties: { $ai_span_name: "child" } },
					},
				],
			},
		];
		const lines = renderTree(nodes, markers);
		expect(lines.some((line) => line.includes("[SPAN]"))).toBe(true);
		expect(lines.some((line) => line.includes("[GEN]"))).toBe(true);
		const result = joined(lines);
		expect(result.includes("   ") || result.includes("│")).toBe(true);
	});

	it("test_render_multiple_siblings", () => {
		const nodes = [
			{ event: { id: "gen1", event: "$ai_generation", properties: { $ai_span_name: "first" } } },
			{ event: { id: "gen2", event: "$ai_generation", properties: { $ai_span_name: "second" } } },
		];
		const lines = renderTree(nodes, markers);
		const result = joined(lines);
		expect(result).toContain("first");
		expect(result).toContain("second");
		// The first sibling takes ├─, the last └─.
		expect(lines.some((line) => line.includes("├─"))).toBe(true);
		expect(lines.some((line) => line.includes("└─"))).toBe(true);
	});

	it("test_render_collapsed", () => {
		const nodes = [
			{ event: { id: "gen1", event: "$ai_generation", properties: { $ai_span_name: "test" } } },
		];
		const result = joined(renderTree(nodes, { include_markers: true, collapsed: true }));
		expect(result).toContain("[GEN]");
		expect(result).not.toContain("GEN_EXPANDABLE");
	});

	it("test_render_with_markers", () => {
		const nodes = [
			{
				event: {
					id: "gen1",
					event: "$ai_generation",
					properties: { $ai_span_name: "test", $ai_input: "input" },
				},
			},
		];
		const result = joined(renderTree(nodes, markers));
		expect(result).toContain("<<<GEN_EXPANDABLE|");
		expect(result).toContain("gen1");
	});

	it("test_render_without_markers", () => {
		const nodes = [
			{ event: { id: "gen1", event: "$ai_generation", properties: { $ai_span_name: "test" } } },
		];
		const result = joined(renderTree(nodes, { include_markers: false, collapsed: false }));
		expect(result).toContain("[+]");
		expect(result).not.toContain("GEN_EXPANDABLE");
	});

	it("test_render_max_depth", () => {
		// Three deep, short of the limit: drawn whole.
		const nodes = [
			{
				event: { id: "1", event: "$ai_span", properties: {} },
				children: [
					{
						event: { id: "2", event: "$ai_span", properties: {} },
						children: [{ event: { id: "3", event: "$ai_span", properties: {} }, children: [] }],
					},
				],
			},
		];
		expect(joined(renderTree(nodes, markers, "", true, 0))).not.toContain("max depth");
	});

	it("test_render_deeply_nested", () => {
		const createNested = (depth: number, idStart = 0): Record<string, unknown>[] =>
			depth === 0
				? []
				: [
						{
							event: { id: `node${idStart}`, event: "$ai_span", properties: {} },
							children: createNested(depth - 1, idStart + 1),
						},
					];
		expect(renderTree(createNested(5), markers).length).toBeGreaterThan(0);
	});

	it("test_render_evaluation_node", () => {
		const nodes = [
			{
				event: {
					id: "eval1",
					event: "$ai_evaluation",
					properties: {
						$ai_evaluation_name: "Accuracy",
						$ai_evaluation_result: true,
						$ai_evaluation_reasoning: "Looks good.",
					},
				},
			},
		];
		const result = joined(renderTree(nodes, markers));
		expect(result).toContain("[EVAL]");
		expect(result).toContain("Accuracy");
	});

	it("test_render_event_link", () => {
		// Other event types link to the event.
		const nodes = [{ event: { id: "custom1", event: "custom_event", properties: {} } }];
		const result = joined(renderTree(nodes, markers));
		expect(result).toContain("<<<EVENT_LINK|");
		expect(result).toContain("custom1");
	});
});

describe("TestFormatTraceTextRepr", () => {
	it("test_format_simple_trace", () => {
		const trace = {
			properties: { $ai_trace_id: "trace123", $ai_span_name: "my-trace", $ai_latency: 2.5 },
		};
		const [result] = formatTraceTextRepr(trace, []);
		expect(result).toContain("MY-TRACE");
		expect(result).toContain("=".repeat(80));
	});

	it("test_format_trace_with_hierarchy", () => {
		const trace = { properties: { $ai_trace_id: "trace123", $ai_span_name: "test-trace" } };
		const hierarchy = [
			{
				event: { id: "gen1", event: "$ai_generation", properties: { $ai_span_name: "generation" } },
			},
		];
		const [result] = formatTraceTextRepr(trace, hierarchy, { include_markers: true });
		expect(result).toContain("TRACE HIERARCHY:");
		expect(result).toContain("[GEN]");
		expect(result).toContain("generation");
	});

	it.each<[string | null, number]>([
		[null, -1],
		[null, 0],
		["$ai_generation", -1],
		["$ai_generation", 0],
		["$ai_span", -1],
		["$ai_span", 0],
	])("test_render_budget_counts_headers_and_line_numbers[%s-%i]", (eventType, budgetDelta) => {
		const messages = Array.from({ length: 3 }, () => ({
			role: "user",
			content: `${"line\n".repeat(20)}\u{1f600}`,
		}));
		const properties = { $ai_input: messages, $ai_input_state: messages };
		const trace = { properties };
		const hierarchy = eventType ? [{ event: { event: eventType, properties } }] : [];
		const options: FormatterOptions = {
			include_markers: false,
			truncated: false,
			include_line_numbers: true,
			max_length: null,
		};
		const [expected] = formatTraceTextRepr(trace, hierarchy, options);
		options.max_render_length = pythonLen(expected) + budgetDelta;

		if (budgetDelta < 0)
			expect(() => formatTraceTextRepr(trace, hierarchy, options)).toThrow(RenderBudgetExceeded);
		else expect(formatTraceTextRepr(trace, hierarchy, options)).toEqual([expected, false]);
	});

	it("test_format_trace_with_aggregated_metrics", () => {
		const trace = { properties: {}, total_cost: 0.05, total_tokens: 1500 };
		const [result] = formatTraceTextRepr(trace, []);
		expect(result).toContain("TRACE");
		expect(result).toContain("=".repeat(80));
	});

	it("test_format_trace_with_error", () => {
		const trace = { properties: { $ai_span_name: "test", $ai_error: "Something went wrong" } };
		const [result] = formatTraceTextRepr(trace, []);
		expect(result).toContain("TRACE ERROR:");
		expect(result).toContain("Something went wrong");
	});

	it("test_format_trace_with_input_state", () => {
		const trace = {
			properties: { $ai_span_name: "test", $ai_input_state: { query: "test query" } },
		};
		const [result] = formatTraceTextRepr(trace, []);
		expect(result).toContain("TRACE INPUT");
		expect(result).toContain("query");
	});

	it("test_format_trace_with_output_state", () => {
		const trace = {
			properties: { $ai_span_name: "test", $ai_output_state: { result: "success" } },
		};
		const [result] = formatTraceTextRepr(trace, []);
		expect(result).toContain("TRACE OUTPUT");
		expect(result).toContain("result");
	});

	it("test_format_collapsed_trace", () => {
		const trace = { properties: { $ai_span_name: "test" } };
		const hierarchy = [
			{ event: { id: "gen1", event: "$ai_generation", properties: { $ai_span_name: "gen" } } },
		];
		const [result] = formatTraceTextRepr(trace, hierarchy, { collapsed: true });
		expect(result).toContain("[GEN]");
		expect(result).not.toContain("GEN_EXPANDABLE");
	});

	it("test_format_trace_with_session_id", () => {
		const trace = { properties: { $ai_span_name: "test", $ai_session_id: "session123" } };
		const [result] = formatTraceTextRepr(trace, []);
		expect(result).toContain("TEST");
		expect(result).toContain("=".repeat(80));
	});

	it("test_format_trace_fallback_trace_id", () => {
		const trace = { properties: { $ai_span_name: "test" }, trace_id: "trace456" };
		const [result] = formatTraceTextRepr(trace, []);
		expect(result).toContain("TEST");
		expect(result).toContain("=".repeat(80));
	});

	it("test_format_trace_camelcase_metrics", () => {
		const trace = { properties: {}, totalCost: 0.05, totalTokens: 1500 };
		const [result] = formatTraceTextRepr(trace, []);
		expect(result).toContain("TRACE");
		expect(result).toContain("=".repeat(80));
	});
});

describe("TestEdgeCases", () => {
	it("test_empty_hierarchy", () => {
		const [result] = formatTraceTextRepr({ properties: { $ai_span_name: "test" } }, []);
		expect(result).toContain("TEST");
	});

	it("test_malformed_event", () => {
		const [result] = formatTraceTextRepr({ properties: { $ai_span_name: "test" } }, [
			{ invalid: "structure" },
		]);
		expect(typeof result).toBe("string");
	});

	it("test_none_options", () => {
		const [result] = formatTraceTextRepr({ properties: { $ai_span_name: "test" } }, [], null);
		expect(typeof result).toBe("string");
	});

	it("test_missing_properties", () => {
		const [result] = formatTraceTextRepr({}, []);
		expect(typeof result).toBe("string");
	});

	it("test_complex_error_object", () => {
		const trace = {
			properties: {
				$ai_span_name: "test",
				$ai_error: { message: "error", code: 500, details: { info: "test" } },
			},
		};
		const [result] = formatTraceTextRepr(trace, []);
		expect(result).toContain("TRACE ERROR:");
		expect(result.includes("message") || result.includes("error")).toBe(true);
	});
});

describe("TestLLMTraceToFormatterFormat", () => {
	const TRACE_ID = "trace-1";
	const event = (
		id: string,
		properties: Record<string, unknown>,
		type = "$ai_span",
		createdAt = "2026-08-06T12:00:00Z",
	): LlmTraceEvent => ({ id, event: type, createdAt, properties });

	it("test_defaults_to_a_flat_hierarchy", () => {
		const trace = {
			id: TRACE_ID,
			events: [
				event("span-1", { $ai_span_id: "span-1", $ai_trace_id: TRACE_ID }),
				event("gen-1", { $ai_parent_id: "span-1" }, "$ai_generation"),
			],
		};
		const [, hierarchy] = llmTraceToFormatterFormat(trace);
		expect(hierarchy.map((node) => node.event.id)).toEqual(["span-1", "gen-1"]);
		expect(hierarchy.every((node) => node.children.length === 0)).toBe(true);
	});
});

describe("TestSurrogateSafety", () => {
	it("test_trace_text_repr_encodes_as_utf8", () => {
		// Content captured with half an emoji still makes text UTF-8 can encode.
		const trace = { properties: { $ai_span_name: "broken \ud83c" } };
		const hierarchy = [
			{
				event: {
					event: "$ai_generation",
					properties: { $ai_input: [{ role: "user", content: "hello \ud83c" }] },
				},
				children: [],
			},
		];
		const [text] = formatTraceTextRepr(trace, hierarchy);
		expect(LONE_SURROGATE.test(text)).toBe(false);
		expect(text).not.toContain("\ud83c");
	});
});
