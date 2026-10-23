/**
 * The formatters' rules PostHog's tests hold only loosely (Plovent's own):
 * each found by breaking it and seeing PostHog's ported tests still pass.
 * Each expected value is what PostHog's formatters at 019dfc5109 return
 * for the same input under CPython 3.14.7, the version PostHog pins.
 */

import { describe, expect, it } from "vitest";
import { formatEventTextRepr, formatGenerationTextRepr } from "./event.ts";
import {
	extractTextContent,
	formatInputMessages,
	RenderBudgetExceeded,
	safeExtractText,
	truncateContent,
} from "./message.ts";
import { formatSpanTextRepr } from "./span.ts";
import { formatTools } from "./tools.ts";
import { formatTraceTextRepr, renderTree } from "./trace.ts";

const SEPARATOR = "-".repeat(80);

describe("the formatters' loose rules, exactly (Plovent's own)", () => {
	it("counts a newline between each two lines against an event's render budget", () => {
		// An event's text has no final check of its own: its lines' running total is the budget.
		const event = {
			event: "$ai_generation",
			properties: {
				$ai_input: [
					{ role: "user", content: "a\nb" },
					{ role: "assistant", content: "c" },
				],
			},
		};
		const text = formatEventTextRepr(event);
		expect(text).toHaveLength(203);
		expect(() => formatEventTextRepr(event, { max_render_length: 202 })).toThrow(
			RenderBudgetExceeded,
		);
		expect(formatEventTextRepr(event, { max_render_length: 203 })).toBe(text);
	});

	it("cuts content only past the buffer, keeping half of it, rounded down, at each end", () => {
		expect(truncateContent("abcd", { truncate_buffer: 4 })).toEqual([["abcd"], false]);
		expect(truncateContent("abcde", { truncate_buffer: 4, include_markers: false })).toEqual([
			["ab\n\n... (1 chars truncated) ...\n\nde"],
			true,
		]);
		expect(truncateContent("abcdefghij", { truncate_buffer: 5, include_markers: false })).toEqual([
			["ab\n\n... (5 chars truncated) ...\n\nij"],
			true,
		]);
	});

	it("writes a dict with no text as its JSON, and anything else as its repr, cut at 500", () => {
		expect(safeExtractText({ unknown: "structure" })).toBe('{"unknown": "structure"}');
		const repr = `[{'type': 'image', 'image_url': '${"x".repeat(600)}'}]`;
		expect(safeExtractText([{ type: "image", image_url: "x".repeat(600) }])).toBe(
			`${repr.slice(0, 500)}...`,
		);
	});

	it("reads a tool block's partial JSON where it has no input, and sets blocks a blank line apart", () => {
		expect(
			extractTextContent([
				{ type: "tool_use", name: "get_weather", partial_json: '{"city": "Paris"}' },
			]),
		).toBe('get_weather(city="Paris")');
		expect(
			extractTextContent([
				{ type: "text", text: "Hello" },
				{ type: "tool_use", name: "get", input: { a: 1 } },
				{ type: "text", text: "World" },
			]),
		).toBe("Hello\n\nget(a=1)\n\nWorld");
	});

	it("numbers messages by their place, a skipped one's number skipped too", () => {
		expect(formatInputMessages(["not a dict", { role: "user", content: "Hello" }])).toEqual([
			"",
			"INPUT:",
			"",
			"[2] USER",
			"",
			"Hello",
		]);
	});

	it("writes an input of another shape as its JSON, cut at 500", () => {
		expect(formatInputMessages({ a: 1 })).toEqual([
			"",
			"INPUT:",
			"",
			"[Unparsed input format: dict]",
			'{"a": 1}',
		]);
		const long = formatInputMessages({ a: "x".repeat(600) });
		expect(long.at(-1)).toBe(`${`{"a": "${"x".repeat(600)}"}`.slice(0, 500)}...`);
	});

	it("leaves out a tool's description that is no text, and takes no required list from text", () => {
		expect(formatTools([{ name: "t", description: ["a"] }])).toEqual([
			"",
			"AVAILABLE TOOLS: 1",
			"\n  t()",
		]);
		expect(
			formatTools([
				{ name: "s", input_schema: { properties: { q: { type: "string" } }, required: "q" } },
			]),
		).toEqual(["", "AVAILABLE TOOLS: 1", "\n  s(q?: string)"]);
	});

	it("shows a literal state JSON cannot write whole, and one that is no literal cut", () => {
		// A set raises TypeError in json.dumps, which only the state's own catch takes: it
		// shows the state's str(), uncut. A name raises ValueError, which shows the state cut.
		const head = `S\n${"=".repeat(80)}\n${SEPARATOR}\n\nINPUT STATE:\n\n`;
		const span = (state: string) => ({
			event: "$ai_span",
			properties: { $ai_span_name: "s", $ai_input_state: state },
		});
		const unwritable = `{'a': {1}, 'b': '${"x".repeat(1500)}'}`;
		expect(formatSpanTextRepr(span(unwritable), { include_markers: false })).toBe(
			head + unwritable,
		);
		const unreadable = `{'a': nan, 'b': '${"x".repeat(1500)}'}`;
		expect(formatSpanTextRepr(span(unreadable), { include_markers: false })).toBe(
			`${head}${unreadable.slice(0, 500)}\n\n... (519 chars truncated) ...\n\n${unreadable.slice(-500)}`,
		);
	});

	it("shows LangGraph's tool call with its context", () => {
		const span = {
			event: "$ai_span",
			properties: {
				$ai_span_name: "agent",
				$ai_input_state: {
					__type: "tool_call_with_context",
					state: { messages: [{ role: "user", content: "find x" }], remaining_steps: 3 },
					tool_call: { name: "search", args: { q: "x" } },
				},
			},
		};
		expect(formatSpanTextRepr(span)).toBe(
			`AGENT\n${"=".repeat(80)}\n${SEPARATOR}\n\nINPUT STATE:\n\n\n[1] USER\n\nfind x\n\nRemaining steps: 3\n\nTool Call:\n  search(q="x")`,
		);
	});

	it("keeps a generation's output whole for a judge while its input is cut", () => {
		const text = formatGenerationTextRepr(
			{ properties: { $ai_input: "i".repeat(60), $ai_output: "o".repeat(60) } },
			{ preserve_generation_output: true, include_markers: false, truncate_buffer: 20 },
		);
		expect(text).toBe(
			`${SEPARATOR}\n\nINPUT:\n\n${"i".repeat(10)}\n\n... (40 chars truncated) ...\n\n${"i".repeat(10)}\n\n${SEPARATOR}\n\nOUTPUT:\n\n${"o".repeat(60)}`,
		);
	});

	it("draws the tree ten levels deep, then says the depth was reached", () => {
		let node: Record<string, unknown> = {
			event: { id: "n12", event: "$ai_span", properties: { $ai_span_name: "d12" } },
			children: [],
		};
		for (let depth = 11; depth >= 0; depth--)
			node = {
				event: { id: `n${depth}`, event: "$ai_span", properties: { $ai_span_name: `d${depth}` } },
				children: [node],
			};
		const expected = Array.from(
			{ length: 11 },
			(_, depth) => `${"   ".repeat(depth)}└─ [SPAN] d${depth}`,
		);
		expected.push(`${"   ".repeat(11)}  [... max depth reached]`);
		expect(renderTree([node], { collapsed: true })).toEqual(expected);
	});

	it("names a trace from its API's camel-cased field, else its snake-cased one", () => {
		expect(formatTraceTextRepr({ traceName: "Named", properties: {} }, [])[0].split("\n")[0]).toBe(
			"NAMED",
		);
		expect(formatTraceTextRepr({ trace_name: "snake", properties: {} }, [])[0].split("\n")[0]).toBe(
			"SNAKE",
		);
	});
});
