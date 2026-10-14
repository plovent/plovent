/**
 * The text a trace judge grades, exactly (plovent's own). PostHog's
 * formatter tests mostly look for a fragment; these hold whole transcripts
 * and the Python-specific pieces of them to what PostHog's formatters write
 * at 019dfc5109 under CPython 3.14.7, the version PostHog pins: a trace as
 * `format_trace_for_judge` (posthog/temporal/ai_observability/
 * run_trace_evaluation.py) renders it, its three tries under a render
 * budget, a trace with no events, the trace view's markers, and the
 * numbers, names and errors Python writes its own way.
 */

import { describe, expect, it } from "vitest";
import { dictToYamlLines } from "./event.ts";
import {
	type FormatterOptions,
	formatSingleToolCall,
	RenderBudgetExceeded,
	truncateContent,
} from "./message.ts";
import { pyJsonLoads } from "./pyvalue.ts";
import {
	formatCost,
	formatLatency,
	formatTraceTextRepr,
	type LlmTrace,
	llmTraceToFormatterFormat,
} from "./trace.ts";

/** `format_trace_for_judge`: whole, then with input history cut, then sampled to the budget. */
function formatForJudge(trace: LlmTrace, budget = 150_000): string {
	const [traceDict, hierarchy] = llmTraceToFormatterFormat(trace);
	const options: FormatterOptions = {
		include_markers: false,
		collapsed: false,
		preserve_generation_output: true,
		include_line_numbers: true,
		max_length: null,
		max_render_length: budget,
	};
	for (const truncated of [false, true]) {
		options.truncated = truncated;
		try {
			return formatTraceTextRepr(traceDict, hierarchy, options)[0];
		} catch (error) {
			if (!(error instanceof RenderBudgetExceeded)) throw error;
		}
	}
	delete options.max_render_length;
	options.preserve_generation_output = false;
	options.max_length = budget;
	return formatTraceTextRepr(traceDict, hierarchy, options)[0];
}

const AT = "2026-08-06T12:00:00Z";
const SUPPORT_TRACE: LlmTrace = {
	id: "trace-1",
	traceName: "support bot",
	aiSessionId: "s-1",
	inputState: null,
	outputState: null,
	events: [
		{
			id: "g1",
			event: "$ai_generation",
			createdAt: AT,
			properties: {
				$ai_span_name: "answer",
				$ai_model: "gpt-4o",
				$ai_latency: 2.675,
				$ai_total_cost_usd: 0.0125,
				$ai_time_to_first_token: "0.5",
				$ai_tools: [
					{
						type: "function",
						function: {
							name: "lookup_order",
							description: "Look up an order. Returns its status.",
							parameters: {
								type: "object",
								properties: { order_id: { type: "string" }, verbose: { type: "boolean" } },
								required: ["order_id"],
							},
						},
					},
				],
				$ai_input: [
					{ role: "system", content: "You are a support agent." },
					{
						role: "user",
						content: [
							{ type: "text", text: "Where is order 42?" },
							{ type: "image_url", image_url: { url: "https://x" } },
						],
					},
					{
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: {
									name: "lookup_order",
									arguments: '{"order_id": "42", "weight": 1.0, "2": 1, "1": 2}',
								},
							},
						],
					},
					{ role: "tool", tool_call_id: "call_1", content: "shipped" },
				],
				$ai_output_choices: [
					{ message: { role: "assistant", content: "Order 42 has shipped. \u{1f600}" } },
				],
			},
		},
		{
			id: "s1",
			event: "$ai_span",
			createdAt: AT,
			properties: {
				$ai_span_name: "retrieval \u00df",
				$ai_latency: "0.25",
				$ai_input_state: "{'query': 'order 42', 'k': 3, 'score': 1.0, 'ids': (1, 2), None: True}",
				$ai_output_state: {
					type: "tool",
					name: "search",
					status: "success",
					content: [{ type: "text", text: "3 docs" }],
				},
			},
		},
		{
			id: "e1",
			event: "$ai_embedding",
			createdAt: AT,
			properties: { $ai_model: "text-embedding-3", $ai_input: "order 42", $ai_latency: 0.1 },
		},
		{
			id: "m1",
			event: "$ai_metric",
			createdAt: AT,
			properties: { $ai_metric_name: "thumbs", $ai_metric_value: 1 },
		},
		{
			id: "g2",
			event: "$ai_generation",
			createdAt: AT,
			properties: {
				$ai_model: "gpt-4o",
				$ai_is_error: true,
				$ai_error: '{"status": 429, "error": {"message": "Rate limited", "retry_after": 1.0}}',
				$ai_input: "retry?",
			},
		},
	],
};

describe("the judge's transcript, exactly as PostHog writes it (plovent's own)", () => {
	it("writes a trace whole: tools, messages, a tool call's JSON, a span's Python literal, an error's JSON", () => {
		expect(formatForJudge(SUPPORT_TRACE).split("\n")).toEqual(SUPPORT_LINES);
	});

	it("falls back to sampled lines under a small budget, after both tries run past it", () => {
		expect(formatForJudge(SUPPORT_TRACE, 1400).split("\n")).toEqual(SMALL_BUDGET_LINES);
	});

	it("shows a trace with no events by its input and output states", () => {
		const trace: LlmTrace = {
			id: "trace-2",
			inputState: [{ role: "user", content: "Summarise this." }],
			outputState: { summary: "Short.", tokens: 12, ratio: 0.5 },
			events: [],
		};
		expect(formatForJudge(trace).split("\n")).toEqual(STATES_LINES);
	});

	it("writes the trace view's markers by default", () => {
		const hierarchy = [
			{
				event: {
					id: "g1",
					event: "$ai_generation",
					properties: { $ai_span_name: "gen", $ai_input: "hi" },
				},
				children: [],
			},
			{ event: { id: "x1", event: "$ai_feedback", properties: {} }, children: [] },
		];
		expect(
			formatTraceTextRepr({ properties: { $ai_span_name: "with markers" } }, hierarchy),
		).toEqual([
			"WITH MARKERS\n" +
				"=".repeat(80) +
				"\n\n" +
				"-".repeat(80) +
				"\n\nTRACE HIERARCHY:\n\n" +
				"\u251c\u2500 <<<GEN_EXPANDABLE|g1|[GEN] gen|LS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KCklOUFVUOgoKaGk=>>>\n" +
				"\u2514\u2500 <<<EVENT_LINK|x1|[EVENT]>>> $ai_feedback",
			false,
		]);
		expect(truncateContent("abcdefghij", { truncate_buffer: 4 })).toEqual([
			["ab", "", "<<<TRUNCATED|Y2RlZmdo|6>>>", "", "ij"],
			true,
		]);
	});

	it("writes a tool call's JSON arguments as Python reads them", () => {
		expect(
			[
				'{"x": 1.0, "n": 12345678901234567890}',
				'{"2": 1, "1": 2}',
				'{"a": NaN, "b": -0.0}',
				"{}",
				"[1, 2]",
				'{"q": "na\u00efve"}',
				"",
			].map((args) => formatSingleToolCall("f", args)),
		).toEqual([
			"f(x=1.0, n=12345678901234567890)",
			"f(2=1, 1=2)",
			"f(a=NaN, b=-0.0)",
			"f({})",
			"f([1, 2])",
			'f(q="na\\u00efve")',
			"f()",
		]);
	});

	it("writes latencies and costs as Python's format() rounds them", () => {
		expect(
			[2.675, 0.125, "\u0661\u0662", " 3 ", true, [1], "1_000", "inf", "nan", null].map(
				formatLatency,
			),
		).toEqual([
			"2.67s",
			"0.12s",
			"12.00s",
			"3.00s",
			"1.00s",
			"[1]",
			"1000.00s",
			"infs",
			"nans",
			"None",
		]);
		expect([1.00005, 0.00015, "2", -0].map(formatCost)).toEqual([
			"$1.0001",
			"$0.0001",
			"$2.0000",
			"$-0.0000",
		]);
	});

	it("writes an error's JSON as YAML-like lines, its floats and ints as Python does", () => {
		const parsed = pyJsonLoads(
			'{"code": 1.0, "n": 12345678901234567890, "ok": true, "none": null, "list": [1.5, {"a": 2.0}]}',
		);
		expect(dictToYamlLines(parsed)).toEqual([
			"code: 1.0",
			"n: 12345678901234567890",
			"ok: True",
			"none: None",
			"list:",
			"  - 1.5",
			"  -",
			"    a: 2.0",
		]);
	});
});

const SUPPORT_LINES = [
	"L001: SUPPORT BOT",
	"L002: ================================================================================",
	"L003: ",
	"L004: --------------------------------------------------------------------------------",
	"L005: ",
	"L006: TRACE HIERARCHY:",
	"L007: ",
	"L008: ├─ [+] [GEN] answer (2.67s, TTFT: 0.50s, $0.0125, gpt-4o)",
	"L009: │      --------------------------------------------------------------------------------",
	"L010: │      ",
	"L011: │      AVAILABLE TOOLS: 1",
	"L012: │      ",
	"L013: │        lookup_order(order_id: string, verbose?: boolean)",
	"L014: │          Look up an order.",
	"L015: │      ",
	"L016: │      --------------------------------------------------------------------------------",
	"L017: │      ",
	"L018: │      INPUT:",
	"L019: │      ",
	"L020: │      [1] SYSTEM",
	"L021: │      ",
	"L022: │      You are a support agent.",
	"L023: │      ",
	"L024: │      --------------------------------------------------------------------------------",
	"L025: │      ",
	"L026: │      [2] USER",
	"L027: │      ",
	"L028: │      Where is order 42?",
	"L029: │      ",
	"L030: │      --------------------------------------------------------------------------------",
	"L031: │      ",
	"L032: │      [3] ASSISTANT",
	"L033: │      ",
	"L034: │      ",
	"L035: │      Tool calls: 1",
	'L036: │        - lookup_order(order_id="42", weight=1.0, 2=1, 1=2)',
	"L037: │      ",
	"L038: │      --------------------------------------------------------------------------------",
	"L039: │      ",
	"L040: │      [4] TOOL",
	"L041: │      ",
	"L042: │      shipped",
	"L043: │      ",
	"L044: │      --------------------------------------------------------------------------------",
	"L045: │      ",
	"L046: │      OUTPUT:",
	"L047: │      ",
	"L048: │      [1] ASSISTANT",
	"L049: │      ",
	"L050: │      Order 42 has shipped. 😀",
	"L051: ├─ [+] [SPAN] retrieval ß (0.25s)",
	"L052: │      RETRIEVAL SS",
	"L053: │      ================================================================================",
	"L054: │      --------------------------------------------------------------------------------",
	"L055: │      ",
	"L056: │      INPUT STATE:",
	"L057: │      ",
	"L058: │      {",
	'L059: │        "query": "order 42",',
	'L060: │        "k": 3,',
	'L061: │        "score": 1.0,',
	'L062: │        "ids": [',
	"L063: │          1,",
	"L064: │          2",
	"L065: │        ],",
	'L066: │        "null": true',
	"L067: │      }",
	"L068: │      --------------------------------------------------------------------------------",
	"L069: │      ",
	"L070: │      OUTPUT STATE:",
	"L071: │      ",
	"L072: │      [TOOL RESULT] search (success)",
	"L073: │      ",
	"L074: │      3 docs",
	"L075: ├─ [+] [EMBED] text-embedding-3 (0.10s, text-embedding-3)",
	"L076: │      --------------------------------------------------------------------------------",
	"L077: │      ",
	"L078: │      INPUT:",
	"L079: │      ",
	"L080: │      order 42",
	"L081: │      ",
	"L082: │      --------------------------------------------------------------------------------",
	"L083: │      ",
	"L084: │      OUTPUT:",
	"L085: │      ",
	"L086: │      Embedding vector generated",
	"L087: │      ",
	"L088: ├─ [EVENT] $ai_metric",
	"L089: └─ [+] [GEN] gpt-4o (gpt-4o, ERROR)",
	"L090:        --------------------------------------------------------------------------------",
	"L091:        ",
	"L092:        INPUT:",
	"L093:        ",
	"L094:        retry?",
	"L095:        ",
	"L096:        ",
	"L097:        --------------------------------------------------------------------------------",
	"L098:        ",
	"L099:        ERROR:",
	"L100:        ",
	"L101:        status: 429",
	"L102:        error:",
	"L103:          message: Rate limited",
	"L104:          retry_after: 1.0",
	"L105:        ",
];

const SMALL_BUDGET_LINES = [
	"L001: SUPPORT BOT",
	"L002: ================================================================================",
	"[SAMPLED VIEW: Showing ~28% of 105 lines. Gaps in line numbers indicate omitted content.]",
	"L003: ",
	"L004: --------------------------------------------------------------------------------",
	"L005: ",
	"L006: TRACE HIERARCHY:",
	"L009: │      --------------------------------------------------------------------------------",
	"L013: │        lookup_order(order_id: string, verbose?: boolean)",
	"L016: │      --------------------------------------------------------------------------------",
	"L020: │      [1] SYSTEM",
	"L023: │      ",
	"L027: │      ",
	"L031: │      ",
	"L034: │      ",
	"L038: │      --------------------------------------------------------------------------------",
	"L041: │      ",
	"L045: │      ",
	"L048: │      [1] ASSISTANT",
	"L052: │      RETRIEVAL SS",
	"L056: │      INPUT STATE:",
	'L059: │        "query": "order 42",',
	"L063: │          1,",
	'L066: │        "null": true',
	"L070: │      OUTPUT STATE:",
	"L073: │      ",
	"L077: │      ",
	"L081: │      ",
	"L084: │      OUTPUT:",
	"L088: ├─ [EVENT] $ai_metric",
	"L091:        ",
	"L095:        ",
	"L098:        ",
	"L102:        error:",
];

const STATES_LINES = [
	"L01: TRACE",
	"L02: ================================================================================",
	"L03: ",
	"L04: --------------------------------------------------------------------------------",
	"L05: ",
	"L06: INPUT:",
	"L07: ",
	"L08: [1] USER",
	"L09: ",
	"L10: Summarise this.",
	"L11: ",
	"L12: --------------------------------------------------------------------------------",
	"L13: ",
	"L14: TRACE OUTPUT:",
	"L15: ",
	"L16: {",
	'L17:   "summary": "Short.",',
	'L18:   "tokens": 12,',
	'L19:   "ratio": 0.5',
	"L20: }",
];
