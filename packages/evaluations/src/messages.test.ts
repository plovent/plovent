/**
 * What the judge reads of a generation's messages and tools, held to
 * PostHog's tests at `019dfc5109`:
 * `posthog/temporal/ai_observability/test_message_utils.py` whole, its
 * `TestExtractTextFromMessages` (63 cases) and `TestFormatToolDefinitions`
 * (20), 83 of 83. Each test is named after PostHog's, a parameterized one's
 * rows after their ids. Where PostHog compares with `json.dumps(...)` of
 * the input, the text it writes is spelled out.
 *
 * PostHog has no test of `flatten_parts_message` itself
 * (`products/ai_observability/backend/text_repr/formatters/otel_parts.py`):
 * the cases above reach it through `extract_text_from_messages`, and the
 * formatter tests reach it only through the trace text formatter
 * (`formatters/test/test_message_formatter.py`'s `TestMessageContent` and
 * `TestOtelPartsMessages`), which is not ported here.
 *
 * Plovent's own, at the end: the exact text where JavaScript would write it
 * otherwise (a dict's `repr()`, `json.dumps`' escapes, a role or an id that
 * is not a string), the messages `flatten_parts_message` returns, and the
 * two inputs PostHog raises on, which raise here too. Each expected value is
 * what PostHog's functions return for the same input under CPython 3.14.7,
 * the version PostHog pins.
 */

import { describe, expect, it } from "vitest";
import { extractTextFromMessages, flattenPartsMessage, formatToolDefinitions } from "./messages.ts";

describe("TestExtractTextFromMessages", () => {
	it("test_simple_string", () => {
		expect(extractTextFromMessages("Hello world")).toBe("Hello world");
	});

	it("test_empty_input", () => {
		expect(extractTextFromMessages(null)).toBe("");
		expect(extractTextFromMessages("")).toBe("");
		expect(extractTextFromMessages([])).toBe("");
	});

	it("test_openai_format", () => {
		const messages = [
			{ role: "user", content: "What is 2+2?" },
			{ role: "assistant", content: "4" },
		];
		expect(extractTextFromMessages(messages)).toBe("user: What is 2+2?\nassistant: 4");
	});

	it.each<[string, unknown, string]>([
		[
			"anthropic_text_blocks",
			[{ role: "assistant", content: [{ type: "text", text: "Hi there" }] }],
			"Hi there",
		],
		[
			"openai_responses_api",
			[{ content: [{ annotations: [], logprobs: [], text: "Improving customer experiences." }] }],
			"Improving customer experiences",
		],
		[
			"unknown_block_shape_fallback",
			[{ content: [{ some_unknown_key: "some_value", another_key: 42 }] }],
			"some_value",
		],
		["none_text_value", [{ content: [{ text: null, annotations: [] }] }], "None"],
	])("test_content_block_formats[%s]", (_label, messages, expectedSubstring) => {
		const result = extractTextFromMessages(messages);
		expect(result).toContain(expectedSubstring);
		expect(result).not.toBe("");
	});

	it("test_mixed_content_blocks", () => {
		const messages = [
			{
				role: "user",
				content: [
					{ type: "text", text: "First part" },
					{ type: "text", text: "Second part" },
				],
			},
		];
		expect(extractTextFromMessages(messages)).toBe("user: First part Second part");
	});

	it("test_output_choices_format", () => {
		const messages = [
			{
				content: "Looks like today weather decided to audition for a soap opera",
				role: "assistant",
			},
		];
		const result = extractTextFromMessages(messages);
		expect(result).toContain("soap opera");
		expect(result).toContain("assistant:");
	});

	it("test_single_dict_message", () => {
		// A single dict renders as the list does, so its role and its tool
		// call id reach the judge whether or not the caller wrapped it.
		const message = { role: "user", content: "Hello" };
		expect(extractTextFromMessages(message)).toBe("user: Hello");
	});

	it("test_single_dict_tool_result_surfaces_call_id", () => {
		const message = { role: "tool", tool_call_id: "call_42", content: "done" };
		expect(extractTextFromMessages(message)).toBe("tool[call_42]: done");
	});

	it.each<[string, unknown, string[]]>([
		[
			"openai_tool_call_no_text_content",
			[
				{
					role: "assistant",
					content: null,
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: { name: "send_email", arguments: '{"to": "user@example.com"}' },
						},
					],
				},
			],
			["assistant:", "send_email", "user@example.com"],
		],
		[
			"openai_tool_call_with_text_content",
			[
				{
					role: "assistant",
					content: "On it.",
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: { name: "update_status", arguments: '{"status": "ok"}' },
						},
					],
				},
			],
			["On it.", "update_status", '{"status": "ok"}'],
		],
		[
			"multiple_tool_calls_in_one_message",
			[
				{
					role: "assistant",
					content: null,
					tool_calls: [
						{ id: "1", type: "function", function: { name: "foo", arguments: "{}" } },
						{ id: "2", type: "function", function: { name: "bar", arguments: "{}" } },
					],
				},
			],
			["foo", "bar"],
		],
		[
			"tool_call_with_dict_arguments",
			[
				{
					role: "assistant",
					content: null,
					tool_calls: [
						{ id: "1", type: "function", function: { name: "foo", arguments: { x: 1 } } },
					],
				},
			],
			["foo", '"x"', "1"],
		],
	])("test_tool_call_rendering[%s]", (_id, messages, expectedSubstrings) => {
		const result = extractTextFromMessages(messages);
		for (const substring of expectedSubstrings)
			expect(result, `missing ${substring} in ${result}`).toContain(substring);
	});

	it("test_full_agentic_conversation_preserves_tool_calls_and_results", () => {
		const messages = [
			{ role: "system", content: "You are an agent." },
			{ role: "user", content: "Update placement status." },
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "call_1",
						type: "function",
						function: { name: "update_placement_status", arguments: '{"status": "approved"}' },
					},
				],
			},
			{ role: "tool", tool_call_id: "call_1", content: "Status updated." },
			{ role: "assistant", content: "Done." },
		];
		const result = extractTextFromMessages(messages);
		expect(result).toContain("system: You are an agent.");
		expect(result).toContain("user: Update placement status.");
		expect(result).toContain("update_placement_status");
		expect(result).toContain('{"status": "approved"}');
		// The result is paired with the call that produced it by its
		// tool_call_id, so the judge can follow a multi-step flow.
		expect(result).toContain("tool[call_1]: Status updated.");
		expect(result).toContain("tool_call call_1");
		expect(result).toContain("assistant: Done.");
	});

	it("test_tool_call_id_correlation_across_parallel_calls", () => {
		// Two parallel calls: each result can be paired with the call it answers.
		const messages = [
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{ id: "call_a", type: "function", function: { name: "lookup_user", arguments: "{}" } },
					{ id: "call_b", type: "function", function: { name: "lookup_org", arguments: "{}" } },
				],
			},
			{ role: "tool", tool_call_id: "call_b", content: "org found" },
			{ role: "tool", tool_call_id: "call_a", content: "user found" },
		];
		const result = extractTextFromMessages(messages);
		expect(result).toContain("tool_call call_a: lookup_user");
		expect(result).toContain("tool_call call_b: lookup_org");
		expect(result).toContain("tool[call_a]: user found");
		expect(result).toContain("tool[call_b]: org found");
	});

	it("test_tool_result_without_id_falls_back_to_role_only", () => {
		const messages = [{ role: "tool", content: "raw output" }];
		expect(extractTextFromMessages(messages)).toBe("tool: raw output");
	});

	it.each<[string, unknown]>([
		["not_a_list", "not-a-list"],
		["missing_function", [{ id: "1" }]],
		["empty_name", [{ function: { name: "" } }]],
		["function_not_dict", [{ function: "broken" }]],
		["tool_call_not_dict", ["broken"]],
	])("test_malformed_tool_calls_do_not_crash[%s]", (_id, toolCalls) => {
		const messages = [{ role: "assistant", content: "Hello", tool_calls: toolCalls }];
		expect(extractTextFromMessages(messages)).toContain("Hello");
	});

	it.each<[string, unknown]>([
		["empty_string", ""],
		["null", null],
		["empty_list", []],
	])("test_empty_content_with_role_preserves_slot[%s]", (_id, content) => {
		const messages = [
			{ role: "user", content: "did anything happen?" },
			{ role: "tool", tool_call_id: "1", content },
			{ role: "assistant", content: "yes" },
		];
		const result = extractTextFromMessages(messages);
		expect(result).toContain("user: did anything happen?");
		expect(result).toContain("tool[1]:");
		expect(result).toContain("assistant: yes");
	});

	it("test_completely_empty_message_is_skipped", () => {
		const messages = [{ role: "user", content: "Hi" }, {}, { role: "assistant", content: "Hello" }];
		expect(extractTextFromMessages(messages)).toBe("user: Hi\nassistant: Hello");
	});

	it("test_single_dict_renders_tool_calls", () => {
		const message = {
			role: "assistant",
			content: "Calling the tool now.",
			tool_calls: [{ id: "1", type: "function", function: { name: "foo", arguments: '{"x": 1}' } }],
		};
		const result = extractTextFromMessages(message);
		expect(result).toContain("Calling the tool now.");
		expect(result).toContain("foo");
		expect(result).toContain('{"x": 1}');
	});

	it("test_single_dict_with_only_tool_calls", () => {
		const message = {
			role: "assistant",
			content: null,
			tool_calls: [
				{ id: "1", type: "function", function: { name: "send_email", arguments: "{}" } },
			],
		};
		expect(extractTextFromMessages(message)).toContain("send_email");
	});

	it("test_structured_output_bare_dict_is_json_stringified", () => {
		// A manually captured `$ai_output_choices` holding a bare
		// structured-output payload, with no role or content, is written as
		// JSON, so the judge sees the model's answer rather than an empty
		// `Output:`.
		const message = { entities: [{ name: "Google Ads", type: "product" }] };
		const result = extractTextFromMessages(message);
		expect(result).toContain('"entities"');
		expect(result).toContain("Google Ads");
	});

	it("test_structured_output_list_of_bare_dicts_is_json_stringified", () => {
		const messages = [{ entities: [{ name: "Google Ads" }] }, { entities: [{ name: "Meta Ads" }] }];
		const result = extractTextFromMessages(messages);
		expect(result).toContain("Google Ads");
		expect(result).toContain("Meta Ads");
		expect(result.split("\n").length - 1).toBe(1);
	});

	it("test_structured_output_inside_list_alongside_messages", () => {
		const messages = [
			{ role: "user", content: "Extract brands." },
			{ some_structured_payload: { brands: ["Google Ads"] } },
		];
		const result = extractTextFromMessages(messages);
		expect(result).toContain("user: Extract brands.");
		expect(result).toContain("Google Ads");
	});

	it.each<[string, Record<string, unknown>, string]>([
		["string_parts", { parts: ["wheel", "tire"] }, '{"parts": ["wheel", "tire"]}'],
		[
			"dict_parts",
			{ parts: [{ name: "wheel", qty: 2 }] },
			'{"parts": [{"name": "wheel", "qty": 2}]}',
		],
		[
			"otel_shaped_parts",
			{ parts: [{ type: "text", content: "wheel" }] },
			'{"parts": [{"type": "text", "content": "wheel"}]}',
		],
	])("test_structured_output_with_parts_key_is_json_stringified[%s]", (_id, message, dumped) => {
		// A structured-output schema may have a `parts` array of its own.
		// Parts are flattened only beside a string `role`, as the trace view's
		// otel.yaml recipe does, so these still reach the JSON fallback.
		expect(extractTextFromMessages(message)).toBe(dumped);
	});

	it("test_otel_parts_text_message", () => {
		const messages = [
			{ role: "user", parts: [{ type: "text", content: "How long is the warranty?" }] },
		];
		expect(extractTextFromMessages(messages)).toBe("user: How long is the warranty?");
	});

	it("test_otel_parts_text_selected_by_type_not_position", () => {
		const messages = [
			{
				role: "assistant",
				parts: [
					{ type: "reasoning", content: "thinking it through" },
					{ type: "reasoning", content: "more thinking" },
					{ type: "text", content: "The warranty lasts three years." },
				],
			},
		];
		const result = extractTextFromMessages(messages);
		expect(result.split("\n")[0]).toBe("assistant: The warranty lasts three years.");
		expect(result).toContain("thinking: thinking it through");
		expect(result).toContain("thinking: more thinking");
	});

	it("test_otel_parts_multiple_text_parts_join", () => {
		const messages = [
			{
				role: "user",
				parts: [
					{ type: "text", content: "First." },
					{ type: "text", content: "Second." },
				],
			},
		];
		expect(extractTextFromMessages(messages)).toBe("user: First. Second.");
	});

	it.each<[string, Record<string, unknown>]>([
		["schema_response_key", { type: "tool_call_response", id: "call_1", response: "-10C" }],
		["example_result_key", { type: "tool_call_response", id: "call_1", result: "-10C" }],
		[
			"response_wins_over_result",
			{ type: "tool_call_response", id: "call_1", response: "-10C", result: "stale" },
		],
		[
			"null_response_falls_back_to_result",
			{ type: "tool_call_response", id: "call_1", response: null, result: "-10C" },
		],
	])(
		"test_otel_parts_agentic_conversation_correlates_calls_and_results[%s]",
		(_id, responsePart) => {
			const messages = [
				{ role: "user", parts: [{ type: "text", content: "Weather in Montreal?" }] },
				{
					role: "assistant",
					parts: [
						{ type: "reasoning", content: "need the weather tool" },
						{
							type: "tool_call",
							id: "call_1",
							name: "get_weather",
							arguments: '{"location": "Montreal"}',
						},
					],
				},
				{ role: "tool", parts: [responsePart] },
				{ role: "assistant", parts: [{ type: "text", content: "It is -10C." }] },
			];
			const result = extractTextFromMessages(messages);
			expect(result).toContain("user: Weather in Montreal?");
			expect(result).toContain('[tool_call call_1: get_weather({"location": "Montreal"})]');
			expect(result).toContain("tool[call_1]: -10C");
			expect(result).toContain("assistant: It is -10C.");
			expect(result).toContain("thinking: need the weather tool");
			expect(result).not.toContain("stale");
		},
	);

	it.each<[string, Record<string, unknown>]>([
		[
			"empty_string_response_wins_over_result",
			{ type: "tool_call_response", id: "call_1", response: "", result: "stale" },
		],
		[
			"null_result_renders_empty_not_null",
			{ type: "tool_call_response", id: "call_1", result: null },
		],
	])("test_otel_parts_tool_call_response_null_and_empty_values[%s]", (_id, responsePart) => {
		const messages = [{ role: "tool", parts: [responsePart] }];
		expect(extractTextFromMessages(messages)).toBe("tool[call_1]:");
	});

	it.each(["response", "result"])(
		"test_otel_parts_dict_tool_call_response_is_stringified[%s]",
		(field) => {
			const messages = [
				{
					role: "tool",
					parts: [{ type: "tool_call_response", id: "call_1", [field]: { temperature: 25 } }],
				},
			];
			expect(extractTextFromMessages(messages)).toBe('tool[call_1]: {"temperature": 25}');
		},
	);

	it("test_otel_parts_message_with_flat_content_is_untouched", () => {
		const messages = [
			{ role: "user", content: "flat wins", parts: [{ type: "text", content: "ignored" }] },
		];
		expect(extractTextFromMessages(messages)).toBe("user: flat wins");
	});

	it("test_otel_parts_only_reasoning_renders_thinking_without_empty_slot", () => {
		const messages = [
			{ role: "user", parts: [{ type: "text", content: "hi" }] },
			{ role: "assistant", parts: [{ type: "reasoning", content: "hmm" }] },
		];
		expect(extractTextFromMessages(messages)).toBe("user: hi\nthinking: hmm");
	});

	it("test_otel_parts_server_tool_conversation_correlates_calls_and_results", () => {
		const messages = [
			{ role: "user", parts: [{ type: "text", content: "Weather in Montreal?" }] },
			{
				role: "assistant",
				parts: [
					{
						type: "server_tool_call",
						id: "st_1",
						name: "web_search",
						server_tool_call: { type: "web_search", query: "Montreal weather" },
					},
				],
			},
			{
				role: "assistant",
				parts: [
					{
						type: "server_tool_call_response",
						id: "st_1",
						server_tool_call_response: { type: "web_search", status: "completed" },
					},
				],
			},
			{ role: "assistant", parts: [{ type: "text", content: "It is -10C." }] },
		];
		const result = extractTextFromMessages(messages);
		expect(result).toContain(
			'[tool_call st_1: web_search({"type": "web_search", "query": "Montreal weather"})]',
		);
		expect(result).toContain('tool[st_1]: {"type": "web_search", "status": "completed"}');
		expect(result).toContain("assistant: It is -10C.");
	});

	it.each<[string, Record<string, unknown>, string]>([
		[
			"image_blob_renders_marker_not_base64",
			{ type: "blob", modality: "image", mime_type: "image/png", content: "aGVsbG8=" },
			"[image]",
		],
		[
			"image_uri",
			{ type: "uri", modality: "image", uri: "https://example.com/cat.jpg" },
			"[image: https://example.com/cat.jpg]",
		],
		[
			"document_uri",
			{ type: "uri", modality: "document", uri: "https://example.com/doc.pdf" },
			"[document: https://example.com/doc.pdf]",
		],
		["file_reference", { type: "file", file_id: "file_123" }, "[file: file_123]"],
		["blob_without_modality", { type: "blob", content: "aGVsbG8=" }, "[media]"],
	])("test_otel_parts_media_render_markers[%s]", (_id, part, marker) => {
		const messages = [{ role: "user", parts: [{ type: "text", content: "Look at this." }, part] }];
		expect(extractTextFromMessages(messages)).toBe(`user: Look at this.\nuser: ${marker}`);
	});

	it.each<[string, Record<string, unknown>, string]>([
		[
			"summary_present",
			{ type: "compaction", id: "c1", content: "Earlier turns covered pricing." },
			"user: Earlier turns covered pricing.",
		],
		["summary_absent", { type: "compaction", id: "c1" }, "user: [conversation compacted]"],
	])("test_otel_parts_compaction_renders_summary[%s]", (_id, compactionPart, expected) => {
		const messages = [{ role: "user", parts: [compactionPart] }];
		expect(extractTextFromMessages(messages)).toBe(expected);
	});

	it.each<[string, unknown[]]>([
		["non_dict_part", ["not-a-dict"]],
		["text_part_without_content", [{ type: "text" }]],
		["tool_call_without_name", [{ type: "tool_call" }]],
		["part_without_type", [{ no_type: true }]],
		["unknown_part_type", [{ type: "tool_approval_response", approved: true }]],
	])("test_malformed_or_unknown_parts_do_not_crash[%s]", (_id, parts) => {
		const messages = [
			{ role: "user", parts },
			{ role: "assistant", content: "ok" },
		];
		expect(extractTextFromMessages(messages)).toContain("assistant: ok");
	});

	it("test_single_dict_parts_message", () => {
		const message = { role: "user", parts: [{ type: "text", content: "Hello" }] };
		expect(extractTextFromMessages(message)).toBe("user: Hello");
	});

	it("test_empty_dict_is_still_skipped", () => {
		// The JSON fallback must not undo the empty dict's skip: `{}` carries
		// nothing, and writes no `"{}"` line.
		expect(extractTextFromMessages({})).toBe("");
		expect(extractTextFromMessages([{}, {}])).toBe("");
	});
});

describe("TestFormatToolDefinitions", () => {
	it.each<[string, unknown]>([
		["none", null],
		["empty_string", ""],
		["empty_list", []],
	])("test_empty_inputs_render_as_empty[%s]", (_id, tools) => {
		expect(formatToolDefinitions(tools)).toBe("");
	});

	it("test_string_passthrough", () => {
		expect(formatToolDefinitions("custom-stringified-tools")).toBe("custom-stringified-tools");
	});

	it("test_openai_function_shape", () => {
		const tools = [
			{
				type: "function",
				function: {
					name: "send_email",
					description: "Send an email to a recipient.",
					parameters: {
						type: "object",
						properties: {
							to: { type: "string" },
							body: { type: "string" },
							subject: { type: "string" },
						},
						required: ["to", "body"],
					},
				},
			},
		];
		const result = formatToolDefinitions(tools);
		expect(result).toContain("- send_email");
		expect(result).toContain("Send an email to a recipient.");
		// The parameters' names, `?` marking the optional ones, rather than
		// the schema: no property's type reaches the prompt.
		expect(result).toContain("(to, body, subject?)");
		expect(result).not.toContain('"type": "string"');
		expect(result).not.toContain('"required"');
	});

	it("test_anthropic_input_schema_shape", () => {
		const tools = [
			{
				name: "lookup_user",
				description: "Look up a user by id.",
				input_schema: {
					type: "object",
					properties: { id: { type: "string" } },
					required: ["id"],
				},
			},
		];
		const result = formatToolDefinitions(tools);
		expect(result).toContain("- lookup_user");
		expect(result).toContain("Look up a user by id.");
		expect(result).toContain("(id)");
	});

	it("test_multiple_tools_each_on_own_line", () => {
		const tools = [
			{ type: "function", function: { name: "tool_a", description: "A" } },
			{ type: "function", function: { name: "tool_b", description: "B" } },
		];
		const lines = formatToolDefinitions(tools).split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatch(/^- tool_a/);
		expect(lines[1]).toMatch(/^- tool_b/);
	});

	it("test_single_dict_is_treated_as_one_tool", () => {
		const tools = { type: "function", function: { name: "solo", description: "Only one" } };
		const result = formatToolDefinitions(tools);
		expect(result).toMatch(/^- solo/);
		expect(result).toContain("Only one");
	});

	it("test_unrecognized_shape_is_stringified_not_dropped", () => {
		const result = formatToolDefinitions([{ weird_key: "weird_value" }]);
		expect(result).toContain("weird_key");
		expect(result).toContain("weird_value");
	});

	it("test_name_only_renders_without_description_or_params", () => {
		const tools = [{ type: "function", function: { name: "noop" } }];
		expect(formatToolDefinitions(tools)).toBe("- noop");
	});

	it("test_dict_of_tools_is_flattened", () => {
		// A `{tool_name: tool_spec}` mapping renders each value as a tool of
		// its own, rather than as one nameless tool.
		const tools = {
			"lov-view": { name: "lov-view", description: "View something" },
			"supabase-migration": { name: "supabase-migration", description: "Run a migration" },
		};
		const lines = formatToolDefinitions(tools).split("\n");
		expect(lines).toHaveLength(2);
		expect(lines.some((line) => line.startsWith("- lov-view"))).toBe(true);
		expect(lines.some((line) => line.startsWith("- supabase-migration"))).toBe(true);
	});

	it("test_gemini_function_declarations_shape", () => {
		const tools = [
			{
				functionDeclarations: [
					{
						name: "send_email",
						description: "Send an email.",
						parameters: { type: "object", properties: { to: { type: "string" } } },
					},
					{
						name: "lookup_user",
						description: "Look up a user.",
						parameters: { type: "object", properties: { id: { type: "string" } } },
					},
				],
			},
		];
		const result = formatToolDefinitions(tools);
		const lines = result.split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatch(/^- send_email/);
		expect(lines[1]).toMatch(/^- lookup_user/);
		expect(result).toContain("(to?)");
		expect(result).toContain("(id?)");
	});

	it("test_gemini_function_declarations_at_top_level", () => {
		// Some captures send Gemini's catalog as a bare dict rather than in a
		// list: `functionDeclarations` marks a tool spec in either shape.
		const tools = {
			functionDeclarations: [
				{ name: "send_email", description: "Send an email." },
				{ name: "lookup_user", description: "Look up a user." },
			],
		};
		const lines = formatToolDefinitions(tools).split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatch(/^- send_email/);
		expect(lines[1]).toMatch(/^- lookup_user/);
	});

	it("test_openai_camel_case_input_schema_shape", () => {
		const tools = [
			{
				name: "lookup_user",
				description: "Look up a user by id.",
				inputSchema: {
					type: "object",
					properties: { id: { type: "string" } },
					required: ["id"],
				},
			},
		];
		const result = formatToolDefinitions(tools);
		expect(result).toContain("- lookup_user");
		expect(result).toContain("Look up a user by id.");
		expect(result).toContain("(id)");
	});

	it("test_dict_of_tools_with_name_in_key_only", () => {
		// `{tool_name: {description, inputSchema}}` with no `name` on the
		// value: the mapping's key names the tool.
		const tools = {
			search_docs: {
				description: "Search docs",
				inputSchema: {
					type: "object",
					properties: { query: { type: "string" } },
					required: ["query"],
				},
			},
		};
		const result = formatToolDefinitions(tools);
		expect(result).toMatch(/^- search_docs: Search docs/);
		expect(result).toContain("(query)");
	});

	it("test_compact_params_omits_full_schema_payload", () => {
		// The full schema (types, each property's description) must not reach
		// the prompt, only the parameters' names: a schema a tool can push the
		// judge past its context. Checked against JSON's delimiters, which only
		// a dumped schema writes.
		const tools = [
			{
				name: "do_thing",
				input_schema: {
					type: "object",
					properties: {
						a: { type: "string", description: "A long description that should not appear" },
						b: { type: "integer", minimum: 0, maximum: 100 },
					},
					required: ["a"],
				},
			},
		];
		const result = formatToolDefinitions(tools);
		expect(result).toContain("(a, b?)");
		expect(result).not.toContain('"type"');
		expect(result).not.toContain('"minimum"');
		expect(result).not.toContain('"description"');
	});

	it("test_empty_parameters_dict_is_skipped", () => {
		// An empty schema is no parameters: the `(...)` is left off.
		const tools = [
			{
				type: "function",
				function: { name: "noop", description: "Does nothing", parameters: {} },
			},
		];
		expect(formatToolDefinitions(tools)).toBe("- noop: Does nothing");
	});

	it.each<[string, unknown, string]>([
		["int", 42, "42"],
		["float", 3.14, "3.14"],
		["bool", true, "true"],
	])("test_non_list_non_dict_falls_through_to_json[%s]", (_id, tools, dumped) => {
		// What is not a list of specs is written as JSON rather than dropped.
		expect(formatToolDefinitions(tools)).toBe(dumped);
	});
});

describe("the judge's text, exactly as Python writes it (Plovent's own)", () => {
	it.each<[string, unknown, string]>([
		[
			"an unknown block is its repr",
			[{ content: [{ some_unknown_key: "some_value", another_key: 42 }] }],
			"{'some_unknown_key': 'some_value', 'another_key': 42}",
		],
		["a block's null text is None", [{ content: [{ text: null, annotations: [] }] }], "None"],
		[
			"a block's text or content of another type is its repr",
			[
				{
					role: "user",
					content: [
						{ text: ["a", 1, null, true, { k: "it's" }] },
						{ content: { x: 'say "hi"' } },
						"plain",
						7,
						null,
					],
				},
			],
			"user: ['a', 1, None, True, {'k': \"it's\"}] {'x': 'say \"hi\"'} plain",
		],
		[
			"a block's text is read before its content, a null content as None",
			[
				{
					role: "user",
					content: [{ text: "t", content: "c" }, { content: null }, { type: "image" }],
				},
			],
			"user: t None {'type': 'image'}",
		],
		[
			"tool calls without a name write nothing",
			[
				{
					role: "assistant",
					content: "c",
					tool_calls: [
						{ function: { name: "", arguments: "x" } },
						{ function: { arguments: "y" } },
						"s",
						{ function: "f" },
						{ id: "only" },
						{ function: null },
					],
				},
			],
			"assistant: c",
		],
		[
			"content of another type is its str, a false one left out",
			[
				{ role: "user", content: { type: "image", url: "https://x" } },
				{ role: "assistant", content: 5 },
				{ role: "assistant", content: true },
				{ role: "assistant", content: false },
			],
			"user: {'type': 'image', 'url': 'https://x'}\nassistant: 5\nassistant: True\nassistant:",
		],
		[
			"a role of another type is its str, a false one left out",
			[
				{ role: 7, content: "x" },
				{ role: null, content: "y" },
				{ role: ["r"], content: "z" },
			],
			"7: x\ny\n['r']: z",
		],
		[
			"a tool result's id of another type is its str, a false one left out",
			[
				{ role: "tool", tool_call_id: 12, content: "ok" },
				{ role: "tool", tool_call_id: 0, content: "zero" },
			],
			"tool[12]: ok\ntool: zero",
		],
		[
			"tool call arguments: a value is json.dumps'd, a missing one empty",
			[
				{
					role: "assistant",
					tool_calls: [
						{
							id: 3,
							function: { name: "f", arguments: { q: "naïve ☃", n: [1, 2.5, null, true] } },
						},
						{ function: { name: "g", arguments: null } },
						{ function: { name: "h" } },
						{ id: "", function: { name: "i", arguments: "raw" } },
						{ function: { name: ["n"], arguments: "x" } },
					],
				},
			],
			'assistant: [tool_call 3: f({"q": "na\\u00efve \\u2603", "n": [1, 2.5, null, true]})] [tool_call: g(null)] [tool_call: h()] [tool_call: i(raw)] [tool_call: [\'n\'](x)]',
		],
		[
			"the JSON fallback escapes what is past ASCII, as json.dumps does",
			{ entities: [{ name: "Café 😀", tags: ['a"b', "tab\there"] }] },
			'{"entities": [{"name": "Caf\\u00e9 \\ud83d\\ude00", "tags": ["a\\"b", "tab\\there"]}]}',
		],
		[
			"a message whose role and body are empty is JSON",
			[{ role: "", content: "" }],
			'{"role": "", "content": ""}',
		],
		[
			"a list's items that are neither dicts nor strings are skipped",
			[1, null, ["x"], "plain", { role: "user", content: "hi" }, true],
			"plain\nuser: hi",
		],
		[
			"a single dict's parts flatten as a list's",
			{
				role: "assistant",
				parts: [
					{ type: "text", content: "a" },
					{ type: "reasoning", content: "r" },
					{ type: "file" },
				],
			},
			"assistant: a\nthinking: r\nassistant: [file]",
		],
		["a false scalar is no text", 0, ""],
	])("extract_text_from_messages: %s", (_name, messages, expected) => {
		expect(extractTextFromMessages(messages)).toBe(expected);
	});

	it.each<[string, unknown, string]>([
		[
			"tools of other types are their str",
			["calc", 5, null, ["x"], { name: "t" }],
			"calc\n5\nNone\n['x']\n- t",
		],
		[
			"declarations of other types are their str, a nameless one JSON",
			[
				{
					functionDeclarations: [
						"x",
						{ name: "a", parameters: { properties: { p: {} }, required: ["p"] } },
						{},
					],
				},
			],
			"x\n- a (p)\n{}",
		],
		[
			"a mapping's values: a string as it is, a spec named by its key, an empty key no name",
			{
				a: "text spec",
				b: { description: "d", parameters: { properties: { x: {}, y: {} }, required: "x" } },
				"": { description: "nameless" },
			},
			'text spec\n- b: d (x?, y?)\n{"description": "nameless", "name": ""}',
		],
		[
			"a name or description of another type is its str, function's before the tool's",
			[
				{ name: 5, description: ["d"] },
				{ function: { name: "f", description: { k: 1 } }, description: "outer" },
			],
			"- 5: ['d']\n- f: {'k': 1}",
		],
		[
			"a tool's name is read from function first",
			[{ function: { name: "inner" }, name: "outer", description: "d" }],
			"- inner: d",
		],
		[
			"the unrecognized fallback escapes what is past ASCII",
			[{ weird: "é" }],
			'{"weird": "\\u00e9"}',
		],
		[
			"parameters are read where they are first not empty: function's, the tool's, Anthropic's, camel case",
			[
				{
					function: { name: "f", parameters: {} },
					parameters: { properties: { a: {} } },
					input_schema: { properties: { b: {} } },
				},
				{
					function: { name: "g", parameters: { properties: { p: {} } } },
					parameters: { properties: { q: {} } },
				},
				{
					name: "h",
					input_schema: { properties: { s: {} } },
					inputSchema: { properties: { t: {} } },
				},
			],
			"- f (a?)\n- g (p?)\n- h (s?)",
		],
		[
			"required items that are not strings match no parameter",
			[{ name: "t", parameters: { properties: { "1": {}, a: {} }, required: [1, "a", null] } }],
			"- t (1?, a)",
		],
		[
			"a null function still marks a tool spec",
			{ function: null, description: "top" },
			'{"function": null, "description": "top"}',
		],
	])("format_tool_definitions: %s", (_name, tools, expected) => {
		expect(formatToolDefinitions(tools)).toBe(expected);
	});

	it("raises where PostHog raises: a message that is a number or a boolean", () => {
		// `flatten_parts_message` calls `.get` on it: an AttributeError, and
		// the run fails, with no event, as PostHog's does.
		expect(() => extractTextFromMessages(5)).toThrow(TypeError);
		expect(() => extractTextFromMessages(2.5)).toThrow(TypeError);
		expect(() => extractTextFromMessages(true)).toThrow("'bool' object has no attribute 'get'");
	});

	it("raises where PostHog raises: a required item that is a list or a dict", () => {
		// `set(required)` refuses what cannot be hashed.
		const tool = (required: unknown[]) => [
			{ name: "t", parameters: { properties: { a: {} }, required } },
		];
		expect(() => formatToolDefinitions(tool([["a"]]))).toThrow("unhashable type: 'list'");
		expect(() => formatToolDefinitions(tool(["a", { a: 1 }]))).toThrow("unhashable type: 'dict'");
	});
});

describe("flatten_parts_message (Plovent's own)", () => {
	it.each<[string, Record<string, unknown>]>([
		["a role that is not a string", { role: 1, parts: [{ type: "text", content: "a" }] }],
		["parts that are not a list", { role: "user", parts: "x" }],
		["flat content", { role: "user", content: "c", parts: [{ type: "text", content: "a" }] }],
		["tool calls", { role: "user", tool_calls: [1], parts: [{ type: "text", content: "a" }] }],
	])("passes a message through as it is: %s", (_name, message) => {
		const flattened = flattenPartsMessage(message);
		expect(flattened).toHaveLength(1);
		expect(flattened[0]).toBe(message);
	});

	it("keeps the message's other keys in place, its parts left out", () => {
		const message = {
			role: "assistant",
			content: "",
			parts: [
				{ type: "text", content: "a" },
				{ type: "text", content: "" },
				{ type: "text", content: 5 },
				{ type: "tool_call", name: "f" },
				{
					type: "server_tool_call",
					id: "s",
					name: "web",
					server_tool_call: { q: 1 },
					arguments: "ignored",
				},
				{ type: "text", content: "b" },
			],
			finish_reason: "stop",
		};
		const flattened = flattenPartsMessage(message);
		expect(flattened).toEqual([
			{
				role: "assistant",
				content: "a b",
				finish_reason: "stop",
				tool_calls: [
					{ id: null, function: { name: "f", arguments: "" } },
					{ id: "s", function: { name: "web", arguments: { q: 1 } } },
				],
			},
		]);
		// In Python's order: `content` where the message had it, the calls last.
		expect(Object.keys(flattened[0] ?? {})).toEqual([
			"role",
			"content",
			"finish_reason",
			"tool_calls",
		]);
	});

	it("follows the primary with each part's message, in the parts' order", () => {
		const message = {
			role: "user",
			parts: [
				{ type: "uri", modality: "image", uri: "" },
				{ type: "tool_call_response", id: "c", response: false },
				{ type: "reasoning", content: "" },
				{ type: "compaction", content: 3 },
				{ type: "text", content: "t" },
				{ type: "blob", modality: "" },
				{ type: "server_tool_call_response", server_tool_call_response: [1] },
				{ type: "file", file_id: 9 },
				{ type: "tool_call_response", id: "d" },
			],
		};
		expect(flattenPartsMessage(message)).toEqual([
			{ role: "user", content: "t" },
			{ role: "user", content: "[image]" },
			{ role: "tool", content: "false", tool_call_id: "c" },
			{ role: "user", content: "[conversation compacted]" },
			{ role: "user", content: "[media]" },
			{ role: "tool", content: "[1]", tool_call_id: null },
			{ role: "user", content: "[file]" },
			{ role: "tool", content: "", tool_call_id: "d" },
		]);
	});

	it("keeps an empty primary only where nothing follows it", () => {
		expect(flattenPartsMessage({ role: "user", parts: [] })).toEqual([{ role: "user" }]);
		expect(
			flattenPartsMessage({ role: "user", parts: [{ type: "reasoning", content: "r" }] }),
		).toEqual([{ role: "thinking", content: "r" }]);
	});
});
