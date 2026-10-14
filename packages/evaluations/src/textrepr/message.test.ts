/**
 * The message formatter, held to PostHog's tests at `019dfc5109`:
 * `products/ai_observability/backend/text_repr/formatters/test/test_message_formatter.py`,
 * 109 of its 110 cases, each named after PostHog's, a parameterized one's
 * rows after their ids.
 *
 * Left out: `TestSafeExtractText.test_unable_to_parse_marker`, which feeds
 * a Python `object()`, a value no JSON can carry.
 *
 * Where Python asserts that text cannot be encoded as UTF-8
 * (`text.encode("utf-8")` raising), `encodeURIComponent` stands in: it
 * refuses a lone surrogate as UTF-8 does.
 */

import { describe, expect, it } from "vitest";
import {
	MISSING_REASONING_NOTE,
	MISSING_TOOL_OUTPUT_NOTE,
	MISSING_TOOLS_NOTE,
} from "./constants.ts";
import {
	extractTextContent,
	extractToolCallsFromContent,
	formatInputMessages,
	formatOutputMessages,
	formatSingleToolCall,
	formatToolCalls,
	hasMessageContent,
	safeExtractText,
	sanitizeSurrogates,
	truncateContent,
} from "./message.ts";

const joined = (lines: readonly string[]) => lines.join("\n");

describe("TestTruncateContent", () => {
	it("test_no_truncation_when_disabled", () => {
		const content = "a".repeat(2000);
		const [lines, truncated] = truncateContent(content, { truncated: false });
		expect(truncated).toBe(false);
		expect(lines).toEqual([content]);
	});

	it("test_no_truncation_when_short", () => {
		const content = "Short content";
		const [lines, truncated] = truncateContent(content, { truncated: true, truncate_buffer: 1000 });
		expect(truncated).toBe(false);
		expect(lines).toEqual([content]);
	});

	it("test_truncation_with_markers", () => {
		const content = "a".repeat(3000);
		const [lines, truncated] = truncateContent(content, {
			truncated: true,
			truncate_buffer: 1000,
			include_markers: true,
		});
		expect(truncated).toBe(true);
		expect(lines).toHaveLength(5); // [first, "", marker, "", last]
		expect(lines[0]).toBe("a".repeat(500)); // Half of the buffer.
		expect(lines[2]).toMatch(/^<<<TRUNCATED\|/);
		expect(lines[2]).toContain("2000>>>"); // 3000 - 1000 characters cut.
		expect(lines[4]).toBe("a".repeat(500));
	});

	it("test_truncation_without_markers", () => {
		const content = "a".repeat(3000);
		const [lines, truncated] = truncateContent(content, {
			truncated: true,
			truncate_buffer: 1000,
			include_markers: false,
		});
		expect(truncated).toBe(true);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("... (2000 chars truncated) ...");
	});

	it("test_truncation_custom_buffer", () => {
		const content = "a".repeat(5000);
		const [lines, truncated] = truncateContent(content, {
			truncated: true,
			truncate_buffer: 500,
			include_markers: true,
		});
		expect(truncated).toBe(true);
		expect(lines[0]).toBe("a".repeat(250));
		expect(lines[4]).toBe("a".repeat(250));
		expect(lines[2]).toContain("4500>>>");
	});
});

describe("TestSafeExtractText", () => {
	it("test_extract_from_string", () => {
		expect(safeExtractText("hello")).toBe("hello");
	});

	it("test_extract_from_dict_with_text_key", () => {
		expect(safeExtractText({ text: "hello" })).toBe("hello");
	});

	it("test_extract_from_dict_with_content_key", () => {
		expect(safeExtractText({ content: "hello" })).toBe("hello");
	});

	it("test_extract_from_nested_content", () => {
		expect(safeExtractText({ content: { text: "hello" } })).toBe("hello");
	});

	it("test_extract_from_array_of_blocks", () => {
		const content = [
			{ type: "text", text: "First line" },
			{ type: "text", text: "Second line" },
		];
		expect(safeExtractText(content)).toBe("First line\n\nSecond line");
	});

	it("test_extract_from_mixed_array", () => {
		const content = [
			{ type: "text", text: "Text block" },
			"Plain string",
			{ text: "Dict with text" },
		];
		const result = safeExtractText(content);
		expect(result).toContain("Text block");
		expect(result).toContain("Plain string");
		expect(result).toContain("Dict with text");
	});

	it("test_fallback_for_unparseable", () => {
		expect(safeExtractText({ unknown: "structure" })).toMatch(/^\{/); // Its JSON.
	});

	it("test_extract_from_tool_result_block", () => {
		const content = [
			{
				type: "tool_result",
				content: "Checking PostHog documentation...",
				tool_use_id: "toolu_123",
			},
		];
		expect(safeExtractText(content)).toBe("[TOOL_RESULT]\n\nChecking PostHog documentation...");
	});
});

describe("TestExtractToolCallsFromContent", () => {
	it("test_extract_from_tool_call_format", () => {
		const content = [
			{ type: "tool-call", function: { name: "test_func", arguments: '{"arg": "val"}' } },
		];
		const toolCalls = extractToolCallsFromContent(content);
		expect(toolCalls).toHaveLength(1);
		expect(toolCalls[0]?.function.name).toBe("test_func");
	});

	it("test_extract_from_anthropic_function_format", () => {
		const content = [
			{ type: "function", function: { name: "get_weather", arguments: { latitude: 53.3498 } } },
		];
		const toolCalls = extractToolCallsFromContent(content);
		expect(toolCalls).toHaveLength(1);
		expect(toolCalls[0]?.function.name).toBe("get_weather");
	});

	it("test_extract_multiple_tool_calls", () => {
		const content = [
			{ type: "tool-call", function: { name: "func1", arguments: "{}" } },
			{ type: "function", function: { name: "func2", arguments: "{}" } },
		];
		expect(extractToolCallsFromContent(content)).toHaveLength(2);
	});

	it("test_skip_non_tool_blocks", () => {
		const content = [
			{ type: "text", text: "Some text" },
			{ type: "tool-call", function: { name: "func1", arguments: "{}" } },
		];
		expect(extractToolCallsFromContent(content)).toHaveLength(1);
	});

	it("test_empty_content", () => {
		expect(extractToolCallsFromContent([])).toEqual([]);
		expect(extractToolCallsFromContent(null)).toEqual([]);
		expect(extractToolCallsFromContent("not a list")).toEqual([]);
	});
});

describe("TestExtractTextContent", () => {
	it("test_extract_simple_string", () => {
		expect(extractTextContent("hello")).toBe("hello");
	});

	it("test_skip_tool_call_blocks", () => {
		const content = [
			{ type: "text", text: "Hello" },
			{ type: "tool-call", function: { name: "test" } },
			{ type: "text", text: "World" },
		];
		const result = extractTextContent(content);
		expect(result).toContain("Hello");
		expect(result).toContain("World");
		expect(result).not.toContain("tool-call");
	});

	it("test_skip_function_blocks", () => {
		const content = [
			{ type: "text", text: "Hello" },
			{ type: "function", function: { name: "test" } },
			{ type: "text", text: "World" },
		];
		const result = extractTextContent(content);
		expect(result).toContain("Hello");
		expect(result).toContain("World");
		expect(result).not.toContain("function");
	});

	it.each<[string, Record<string, unknown>]>([
		["without_partial_json", {}],
		["dict_partial_json", { partial_json: { city: "Paris" } }],
		["int_partial_json", { partial_json: 5 }],
	])("test_extract_from_tool_use_block[%s]", (_name, extraFields) => {
		const content = [{ type: "tool_use", name: "get_weather", ...extraFields }];
		expect(extractTextContent(content)).toContain("get_weather()");
	});

	it("test_extract_from_tool_use_block_with_args", () => {
		const content = [
			{
				type: "tool_use",
				name: "tell_joke",
				input: {
					setup: "Why don't scientists trust atoms?",
					punchline: "Because they make up everything!",
				},
			},
		];
		const result = extractTextContent(content);
		expect(result).toContain("tell_joke(");
		expect(result).toContain("setup=");
		expect(result).toContain("Why don't scientists trust atoms?");
		expect(result).toContain("punchline=");
		expect(result).toContain("Because they make up everything!");
	});

	it("test_mixed_content_blocks", () => {
		const content = [
			{ type: "text", text: "I'll check the weather" },
			{ type: "function", function: { name: "get_weather" } },
		];
		const result = extractTextContent(content);
		expect(result).toContain("I'll check the weather");
		expect(result).not.toContain("get_weather"); // The function block is skipped.
	});
});

describe("TestFormatSingleToolCall", () => {
	it("test_format_with_dict_args", () => {
		expect(formatSingleToolCall("test_func", { arg1: "val1", arg2: 42 })).toBe(
			'test_func(arg1="val1", arg2=42)',
		);
	});

	it("test_format_with_json_string_args", () => {
		expect(formatSingleToolCall("test_func", '{"arg1": "val1"}')).toBe('test_func(arg1="val1")');
	});

	it("test_format_with_no_args", () => {
		expect(formatSingleToolCall("test_func", {})).toBe("test_func()");
	});

	it("test_format_with_none_args", () => {
		expect(formatSingleToolCall("test_func", null)).toBe("test_func()");
	});

	it("test_format_with_unparseable_args", () => {
		expect(formatSingleToolCall("test_func", "not json")).toBe("test_func(not json)");
	});

	it("test_format_with_nested_objects", () => {
		expect(formatSingleToolCall("test_func", { obj: { nested: "value" } })).toContain(
			'obj={"nested": "value"}',
		);
	});
});

describe("TestFormatToolCalls", () => {
	it("test_format_openai_format", () => {
		const toolCalls = [
			{ function: { name: "func1", arguments: '{"arg": "val"}' } },
			{ function: { name: "func2", arguments: "" } }, // An empty string, not "{}".
		];
		const result = joined(formatToolCalls(toolCalls));
		expect(result).toContain("Tool calls: 2");
		expect(result).toContain("func1(");
		expect(result).toContain("func2()");
	});

	it("test_format_langchain_format", () => {
		const toolCalls = [
			{ name: "func1", args: { arg: "val" } },
			{ name: "func2", args: null },
		];
		const result = joined(formatToolCalls(toolCalls));
		expect(result).toContain("Tool calls: 2");
		expect(result).toContain("func1(");
		expect(result).toContain("func2()");
	});

	it("test_format_empty_list", () => {
		// An empty list still says "Tool calls: 0". PostHog asserts
		// `len(lines) > 0 or lines == []`, which holds whatever it returns;
		// this holds it to what the comment says.
		expect(formatToolCalls([])).toEqual(["Tool calls: 0"]);
	});

	it("test_tolerates_string_and_malformed_entries", () => {
		// A string entry, or a `function` that is not a dict, must not fail the render.
		const toolCalls = [
			"raw string call",
			{ function: "not a dict" },
			{ name: "func", args: { a: 1 } },
		];
		const result = joined(formatToolCalls(toolCalls));
		expect(result).toContain("raw string call");
		expect(result).toContain("func(a=1)");
	});
});

describe("TestFormatInputMessages", () => {
	it("test_format_simple_string_input", () => {
		const lines = formatInputMessages("Hello, world!");
		expect(lines).toContain("INPUT:");
		expect(lines).toContain("Hello, world!");
	});

	it("test_format_empty_input", () => {
		expect(formatInputMessages(null)).toEqual([]);
		expect(formatInputMessages([])).toEqual([]);
	});

	it("test_format_message_array", () => {
		const messages = [
			{ role: "user", content: "Hello" },
			{ role: "assistant", content: "Hi there" },
		];
		const lines = formatInputMessages(messages);
		expect(lines).toContain("INPUT:");
		expect(lines).toContain("[1] USER");
		expect(lines).toContain("Hello");
		expect(lines).toContain("[2] ASSISTANT");
		expect(lines).toContain("Hi there");
	});

	it("test_format_with_tool_calls", () => {
		const messages = [
			{
				role: "assistant",
				content: "I'll help",
				tool_calls: [{ function: { name: "test", arguments: "" } }], // An empty string.
			},
		];
		const result = joined(formatInputMessages(messages));
		expect(result).toContain("Tool calls: 1");
		expect(result).toContain("test()");
	});

	it("test_format_with_truncation", () => {
		const content = "a".repeat(3000);
		const lines = formatInputMessages(content, { truncated: true, truncate_buffer: 1000 });
		expect(lines.some((line) => line.includes("TRUNCATED"))).toBe(true);
	});

	it.each<[string, unknown]>([
		["dict", { name: "user" }],
		["list", ["user"]],
	])("test_non_string_role_still_renders_the_message[%s]", (_name, role) => {
		const messages = [{ role, content: "Hello" }];
		expect(joined(formatInputMessages(messages))).toContain("Hello");
	});
});

describe("TestFormatOutputMessages", () => {
	it("test_format_simple_string_output", () => {
		const lines = formatOutputMessages("Response text", null);
		expect(lines).toContain("OUTPUT:");
		expect(lines).toContain("Response text");
	});

	it("test_format_openai_choices", () => {
		const choices = [{ message: { role: "assistant", content: "Hello" } }];
		const lines = formatOutputMessages(null, choices);
		expect(lines).toContain("OUTPUT:");
		expect(lines).toContain("[1] ASSISTANT");
		expect(lines).toContain("Hello");
	});

	it("test_format_anthropic_choices", () => {
		// The choice is the message.
		const choices = [{ role: "assistant", content: "Hello" }];
		const lines = formatOutputMessages(null, choices);
		expect(lines).toContain("OUTPUT:");
		expect(lines).toContain("[1] ASSISTANT");
		expect(lines).toContain("Hello");
	});

	it("test_format_with_tool_calls_in_message", () => {
		const choices = [
			{
				message: {
					role: "assistant",
					content: "Testing",
					tool_calls: [{ function: { name: "test", arguments: "" } }], // An empty string.
				},
			},
		];
		const result = joined(formatOutputMessages(null, choices));
		expect(result).toContain("Tool calls: 1");
		expect(result).toContain("test()");
	});

	it("test_format_with_tool_calls_in_content", () => {
		const choices = [
			{
				role: "assistant",
				content: [
					{ type: "text", text: "I'll check" },
					{ type: "function", function: { name: "get_weather", arguments: "" } }, // An empty string.
				],
			},
		];
		const result = joined(formatOutputMessages(null, choices));
		expect(result).toContain("I'll check");
		expect(result).toContain("Tool calls: 1");
		expect(result).toContain("get_weather()");
	});

	it("test_format_wrapped_choices", () => {
		const choicesObject = { choices: [{ message: { role: "assistant", content: "Hello" } }] };
		const lines = formatOutputMessages(null, choicesObject);
		expect(lines).toContain("OUTPUT:");
		expect(lines).toContain("Hello");
	});

	it("test_format_empty_output", () => {
		expect(formatOutputMessages(null, null)).toHaveLength(0);
	});

	it("test_format_multiple_choices", () => {
		const choices = [
			{ message: { role: "assistant", content: "First" } },
			{ message: { role: "assistant", content: "Second" } },
		];
		const lines = formatOutputMessages(null, choices);
		expect(lines).toContain("[1] ASSISTANT");
		expect(lines).toContain("[2] ASSISTANT");
		expect(lines).toContain("First");
		expect(lines).toContain("Second");
	});
});

describe("TestEdgeCases", () => {
	it("test_handle_circular_references", () => {
		// A value that is neither text, dict nor list is its repr.
		const result = safeExtractText(123);
		expect(typeof result).toBe("string");
		expect(result).toBe("123");
	});

	it("test_handle_non_dict_message", () => {
		// The first item is skipped, the second rendered.
		const messages = ["not a dict", { role: "user", content: "Hello" }];
		expect(joined(formatInputMessages(messages))).toContain("Hello");
	});

	it("test_handle_missing_role", () => {
		const result = joined(formatInputMessages([{ content: "Hello" }]));
		expect(result.includes("UNKNOWN") || result.includes("USER")).toBe(true);
	});

	it("test_handle_none_values", () => {
		expect(formatInputMessages(null)).toEqual([]);
		expect(formatOutputMessages(null, null)).toEqual([]);
		expect(extractToolCallsFromContent(null)).toEqual([]);
	});

	it("test_handle_empty_strings", () => {
		expect(safeExtractText("")).toBe("");
		// An empty string is no input.
		expect(formatInputMessages("")).toHaveLength(0);
	});

	it("test_malformed_message_does_not_stop_the_render", () => {
		const messages = [
			{ role: "assistant", content: "first", tool_calls: 5 },
			{ role: "user", content: "second" },
		];
		const result = joined(formatInputMessages(messages));
		expect(result).toContain("first");
		expect(result).toContain("second");
	});

	it.each<[string, unknown]>([
		["dict", { kind: "oops" }],
		["list", ["oops"]],
		["int", 5],
	])("test_large_malformed_block_keeps_the_blocks_after_it[%s]", (_name, blockType) => {
		const content = [
			{ type: blockType, text: "A".repeat(1200) },
			{ type: "text", text: "keep me" },
		];
		const result = extractTextContent(content);
		expect(result).toContain("A".repeat(1200));
		expect(result).toContain("keep me");
	});

	it.each<[string, unknown]>([
		["dict", { a: 1 }],
		["list", ["a"]],
		["int", 5],
	])("test_non_string_item_type_keeps_its_payload[%s]", (_name, itemType) => {
		const item = { type: itemType, name: "search", arguments: '{"q":"x"}', status: "completed" };
		expect(joined(formatInputMessages([item]))).toContain('search(q="x")');
		expect(joined(formatOutputMessages(null, [item]))).toContain('search(q="x")');
	});
});

describe("TestResponsesApiItems", () => {
	it.each<[string, Record<string, unknown>, string[]]>([
		[
			"custom_tool_call",
			{
				call_id: "call_1",
				input: "const r = await tools.foo(); text(r)",
				name: "exec",
				status: "completed",
				type: "custom_tool_call",
			},
			["exec(const r = await tools.foo(); text(r))"],
		],
		[
			"custom_tool_call_with_json_like_input",
			{ call_id: "call_1", input: '{"a": 1}', name: "exec", type: "custom_tool_call" },
			['exec({"a": 1})'],
		],
		[
			"custom_tool_call_output",
			{
				call_id: "call_1",
				output: [{ text: "channel|sessions\nDirect|21800", type: "input_text" }],
				type: "custom_tool_call_output",
			},
			["Direct|21800"],
		],
		[
			"function_call",
			{
				call_id: "call_2",
				name: "execute_sql",
				arguments: '{"query": "select 1"}',
				type: "function_call",
			},
			['execute_sql(query="select 1")'],
		],
		[
			"function_call_output",
			{
				call_id: "call_2",
				output: [{ text: "event|c_7d\nnot_found|4", type: "input_text" }],
				type: "function_call_output",
			},
			["not_found|4"],
		],
		[
			"reasoning",
			{ type: "reasoning", summary: [{ text: "Checking the error rate.", type: "summary_text" }] },
			["Checking the error rate."],
		],
		[
			"string_output",
			{ call_id: "call_3", output: "London", type: "function_call_output" },
			["London"],
		],
		[
			"unrecognized_item_type",
			{ id: "f1", status: "completed", whatever: [1, 2], type: "some_future_call" },
			["some_future_call() (completed)", '"whatever"'],
		],
		[
			"builtin_web_search_call",
			{ id: "ws1", status: "completed", type: "web_search_call" },
			["web_search_call() (completed)"],
		],
		[
			"builtin_code_interpreter_call",
			{ id: "ci1", status: "completed", code: 'print("hi")', type: "code_interpreter_call" },
			["code_interpreter_call() (completed)", "print"],
		],
		[
			"builtin_mcp_call",
			{ id: "m1", name: "get_thing", arguments: '{"x": 1}', output: "done", type: "mcp_call" },
			["get_thing(x=1)", "done"],
		],
	])("test_renders_payload_held_outside_content[%s]", (_name, message, expected) => {
		const result = joined(formatInputMessages([message]));
		for (const fragment of expected) expect(result).toContain(fragment);
	});

	it.each<[string, Record<string, unknown>]>([
		["empty_list", { call_id: "call_1", type: "function_call_output", output: [] }],
		["explicit_none", { call_id: "call_1", type: "function_call_output", output: null }],
		["key_absent", { call_id: "call_1", type: "function_call_output" }],
		["empty_string", { call_id: "call_1", type: "function_call_output", output: "" }],
	])("test_tool_output_without_payload_says_so[%s]", (_name, message) => {
		expect(joined(formatInputMessages([message]))).toContain(MISSING_TOOL_OUTPUT_NOTE);
	});

	it.each<[string, number, string[]]>([
		["short_list_is_expanded", 2, ["AVAILABLE TOOLS: 2", "tool_0()"]],
		["long_list_collapses_to_a_count", 7, ["[+] AVAILABLE TOOLS: 7"]],
	])("test_additional_tools_catalog_is_summarized[%s]", (_name, toolCount, expected) => {
		const message = {
			role: "developer",
			type: "additional_tools",
			tools: Array.from({ length: toolCount }, (_, i) => ({
				name: `tool_${i}`,
				description: "Does a thing.",
			})),
		};
		const result = joined(formatInputMessages([message], { include_markers: false }));
		for (const fragment of expected) expect(result).toContain(fragment);
	});

	it("test_additional_tools_without_a_catalog_says_so", () => {
		const result = joined(formatInputMessages([{ role: "developer", type: "additional_tools" }]));
		expect(result).toContain(MISSING_TOOLS_NOTE);
	});

	it("test_oversized_item_field_is_summarized_rather_than_embedded", () => {
		const message = {
			id: "img",
			status: "completed",
			type: "image_generation_call",
			result: "A".repeat(200_000),
		};
		const result = joined(formatInputMessages([message]));
		expect(result).toContain("200,000 chars not shown");
		expect(result).not.toContain("A".repeat(3_000));
	});

	it("test_message_keyed_by_type_keeps_its_tool_calls", () => {
		const message = {
			type: "assistant",
			tool_calls: [{ function: { name: "search", arguments: '{"q": "x"}' } }],
		};
		const result = joined(formatInputMessages([message]));
		expect(result).toContain("Tool calls: 1");
		expect(result).toContain('search(q="x")');
	});

	it("test_anthropic_tool_use_uses_the_existing_block_renderer", () => {
		const choices = [{ type: "tool_use", id: "t1", name: "get_weather", input: { city: "Paris" } }];
		expect(joined(formatOutputMessages(null, choices))).toContain('get_weather(city="Paris")');
	});

	it("test_empty_responses_output_falls_back_to_string_output", () => {
		const result = joined(
			formatOutputMessages("the model refused", { object: "response", output: [] }),
		);
		expect(result).toContain("OUTPUT:");
		expect(result).toContain("the model refused");
	});

	it("test_reasoning_without_summary_says_so", () => {
		const message = { type: "reasoning", encrypted_content: "gAAAA", summary: [] };
		expect(joined(formatInputMessages([message]))).toContain(MISSING_REASONING_NOTE);
	});

	it("test_legacy_choice_objects_still_route_to_the_message_path", () => {
		const choices = [
			{ index: 0, message: { role: "assistant", content: "Hi" }, finish_reason: "stop" },
		];
		const result = joined(formatOutputMessages(null, choices));
		expect(result).toContain("[1] ASSISTANT");
		expect(result).toContain("Hi");
	});

	it("test_falsey_tool_output_is_not_reported_as_missing", () => {
		const message = { call_id: "call_1", output: 0, type: "function_call_output" };
		const result = joined(formatInputMessages([message]));
		expect(result).toContain("0");
		expect(result).not.toContain(MISSING_TOOL_OUTPUT_NOTE);
	});

	it("test_top_level_output_items_are_rendered", () => {
		const outputChoices = [
			{ call_id: "c1", name: "get_weather", arguments: '{"city": "Paris"}', type: "function_call" },
			{ call_id: "c1", output: "22C, sunny", type: "function_call_output" },
		];
		const result = joined(formatOutputMessages(null, outputChoices));
		expect(result).toContain('get_weather(city="Paris")');
		expect(result).toContain("22C, sunny");
	});

	it("test_responses_output_object_is_unwrapped", () => {
		const outputChoices = {
			object: "response",
			status: "completed",
			output: [
				{ type: "reasoning", summary: [{ text: "Time to query.", type: "summary_text" }] },
				{
					call_id: "c9",
					input: "text(1)",
					name: "exec",
					status: "completed",
					type: "custom_tool_call",
				},
			],
		};
		const result = joined(formatOutputMessages(null, outputChoices));
		expect(result).toContain("OUTPUT:");
		expect(result).toContain("Time to query.");
		expect(result).toContain("exec(text(1))");
	});

	it("test_chat_completions_messages_are_unaffected", () => {
		const messages = [
			{ role: "user", content: "Hello" },
			{
				role: "assistant",
				content: "Hi",
				tool_calls: [{ function: { name: "test", arguments: "" } }],
			},
		];
		const result = joined(formatInputMessages(messages));
		expect(result).toContain("Hello");
		expect(result).toContain("Tool calls: 1");
		expect(result).toContain("test()");
	});

	it("test_plain_text_blocks_are_not_labelled", () => {
		const messages = [{ role: "user", content: [{ type: "input_text", text: "Run the scout" }] }];
		const result = joined(formatInputMessages(messages));
		expect(result).toContain("Run the scout");
		expect(result).not.toContain("[INPUT_TEXT]");
	});
});

describe("TestMessageContent", () => {
	it.each<[unknown[], boolean]>([
		[[{ role: "user", content: " ".repeat(2000) }], false],
		[[{ role: "user", content: [{ type: "text", text: "\n" }] }], false],
		[[{ role: "user", parts: [] }], false],
		[[{ role: "assistant", parts: [{ type: "text", content: " " }] }], false],
		[
			[
				{ role: "user", content: "" },
				{ role: "assistant", content: "4" },
			],
			true,
		],
		[
			[
				{
					role: "assistant",
					tool_calls: [{ function: { name: "get_weather", arguments: {} } }],
				},
			],
			true,
		],
		[[{ role: "assistant", parts: [{ type: "text", content: "4" }] }], true],
		[
			[{ role: "assistant", parts: [{ type: "tool_call", name: "get_weather", arguments: {} }] }],
			true,
		],
		[[{ role: "tool", parts: [{ type: "tool_call_response", response: { temp_c: 0 } }] }], true],
		[[{ role: "user", parts: [{ type: "blob", modality: "image" }] }], true],
	])("test_ignores_empty_bodies_but_keeps_renderable_content[%#]", (messages, expected) => {
		expect(hasMessageContent(messages)).toBe(expected);
	});
});

describe("TestOtelPartsMessages", () => {
	it.each<[string, (messages: unknown[]) => string[], unknown[], string[]]>([
		[
			"input",
			(messages) => formatInputMessages(messages),
			[
				{ role: "user", parts: [{ type: "text", content: "What is the weather in Paris?" }] },
				{
					role: "assistant",
					parts: [
						{ type: "tool_call", id: "call_1", name: "get_weather", arguments: { city: "Paris" } },
					],
				},
				{
					role: "tool",
					parts: [{ type: "tool_call_response", id: "call_1", response: { temp_c: 21 } }],
				},
			],
			["What is the weather in Paris?", 'get_weather(city="Paris")', '"temp_c": 21'],
		],
		[
			"output",
			(messages) => formatOutputMessages(null, messages),
			[
				{
					role: "assistant",
					parts: [{ type: "text", content: "It is 21C in Paris." }],
					finish_reason: "stop",
				},
			],
			["[1] ASSISTANT", "It is 21C in Paris."],
		],
	])("test_renders_text_held_in_parts[%s]", (_name, render, messages, expected) => {
		const result = joined(render(messages));
		for (const fragment of expected) expect(result).toContain(fragment);
	});
});

describe("TestSanitizeSurrogates", () => {
	it("test_leaves_clean_text_untouched", () => {
		const text = "plain text with a valid emoji \u{1f600} and accents é";
		expect(sanitizeSurrogates(text)).toBe(text);
	});

	it("test_replaces_lone_surrogate", () => {
		// Half an emoji becomes the replacement character.
		expect(sanitizeSurrogates("hi \ud83c world")).toBe("hi � world");
	});

	it("test_result_encodes_as_utf8", () => {
		const text = "L001: output \ud83c";
		expect(() => encodeURIComponent(text)).toThrow(URIError);
		expect(() => encodeURIComponent(sanitizeSurrogates(text))).not.toThrow();
	});

	it("test_recombines_a_split_pair", () => {
		expect(sanitizeSurrogates("hi 😀")).toBe("hi \u{1f600}");
	});

	it("test_keeps_the_rest_of_the_text", () => {
		expect(sanitizeSurrogates("before \ud83c after \u{1f600}")).toBe("before � after \u{1f600}");
	});
});
