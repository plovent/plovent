/**
 * The tools section, held to PostHog's tests at `019dfc5109`:
 * `products/ai_observability/backend/text_repr/formatters/test/test_tool_formatter.py`
 * whole, 34 of 34 cases, each named after PostHog's, a parameterized one's
 * rows after their ids.
 */

import { describe, expect, it } from "vitest";
import { formatTools } from "./tools.ts";

const joined = (lines: readonly string[]) => lines.join("\n");

describe("TestFormatTools", () => {
	it("test_empty_tools", () => {
		expect(formatTools(null)).toEqual([]);
		expect(formatTools([])).toEqual([]);
		expect(formatTools({})).toEqual([]);
	});

	it("test_array_format_openai", () => {
		const tools = [
			{
				type: "function",
				function: {
					name: "get_weather",
					description: "Get current weather for a location.",
					parameters: {
						type: "object",
						properties: { location: { type: "string" }, units: { type: "string" } },
						required: ["location"],
					},
				},
			},
		];
		const result = joined(formatTools(tools));
		expect(result).toContain("AVAILABLE TOOLS: 1");
		expect(result).toContain("get_weather(location: string, units?: string)");
		expect(result).toContain("Get current weather for a location.");
	});

	it("test_array_format_anthropic", () => {
		const tools = [
			{
				name: "read_file",
				description: "Read the contents of a file from the filesystem.",
				input_schema: {
					type: "object",
					properties: { file_path: { type: "string" }, lines: { type: "string" } },
					required: ["file_path"],
				},
			},
		];
		const result = joined(formatTools(tools));
		expect(result).toContain("AVAILABLE TOOLS: 1");
		expect(result).toContain("read_file(file_path: string, lines?: string)");
		expect(result).toContain("Read the contents of a file from the filesystem.");
	});

	it("test_dictionary_format", () => {
		const tools = {
			"lov-view": {
				name: "lov-view",
				description: "Use this tool to read the contents of a file.",
				input_schema: {
					type: "object",
					properties: {
						file_path: { type: "string", example: "src/App.tsx" },
						lines: { type: "string", example: "1-800, 1001-1500" },
					},
					required: ["file_path"],
				},
			},
			"supabase--migration": {
				name: "supabase--migration",
				description: "Create a Supabase migration file.",
				input_schema: {
					type: "object",
					properties: { migration_name: { type: "string" } },
					required: ["migration_name"],
				},
			},
		};
		const result = joined(formatTools(tools));
		expect(result).toContain("AVAILABLE TOOLS: 2");
		expect(result).toContain("lov-view(file_path: string, lines?: string)");
		expect(result).toContain("Use this tool to read the contents of a file.");
		expect(result).toContain("supabase--migration(migration_name: string)");
		expect(result).toContain("Create a Supabase migration file.");
	});

	it("test_multiple_tools_array", () => {
		const tools = [
			{ name: "tool1", description: "First tool." },
			{ name: "tool2", description: "Second tool." },
			{ name: "tool3", description: "Third tool." },
		];
		const result = joined(formatTools(tools));
		expect(result).toContain("AVAILABLE TOOLS: 3");
		expect(result).toContain("tool1()");
		expect(result).toContain("tool2()");
		expect(result).toContain("tool3()");
	});

	it("test_tool_with_no_parameters", () => {
		const tools = [
			{
				name: "ping",
				description: "Check if service is alive.",
				input_schema: { type: "object", properties: {} },
			},
		];
		expect(joined(formatTools(tools))).toContain("ping()");
	});

	it("test_tool_with_all_required_params", () => {
		const tools = [
			{
				name: "create_user",
				description: "Create a new user.",
				input_schema: {
					type: "object",
					properties: { username: { type: "string" }, email: { type: "string" } },
					required: ["username", "email"],
				},
			},
		];
		expect(joined(formatTools(tools))).toContain("create_user(username: string, email: string)");
	});

	it.each<[string, Record<string, unknown>]>([
		["missing", {}],
		["a list", { description: ["first", "second"] }],
		["an object", { description: { text: "Does things." } }],
		["a number", { description: 42 }],
	])("test_tool_with_unusable_description[%s]", (_name, descriptionField) => {
		// The signature alone, where the description is not text.
		const tools = [
			{
				name: "mystery_tool",
				input_schema: { type: "object", properties: {} },
				...descriptionField,
			},
		];
		const result = joined(formatTools(tools));
		expect(result).toContain("AVAILABLE TOOLS: 1");
		expect(result).toContain("mystery_tool()");
		expect(result).not.toContain("N/A");
	});

	it("test_tool_with_multiline_description", () => {
		const tools = [
			{
				name: "complex_tool",
				description:
					"This is the first sentence.\nThis is the second line.\nThis is the third line.",
			},
		];
		const result = joined(formatTools(tools));
		expect(result).toContain("This is the first sentence.");
		expect(result).not.toContain("second line");
		expect(result).not.toContain("third line");
	});

	it("test_google_gemini_format", () => {
		// Gemini's functionDeclarations, its malformed declarations skipped.
		const tools = [
			{
				functionDeclarations: [
					{
						name: "search",
						description: "Search the web.",
						parameters: {
							type: "object",
							properties: { query: { type: "string" } },
							required: ["query"],
						},
					},
					"not a declaration",
					null,
				],
			},
		];
		const result = joined(formatTools(tools));
		expect(result).toContain("AVAILABLE TOOLS: 1");
		expect(result).toContain("search(query: string)");
		expect(result).toContain("Search the web.");
		expect(result).not.toContain("UNKNOWN");
	});

	it("test_invalid_tool_format", () => {
		// Invalid entries are skipped, and only the tools that render are counted.
		const tools = ["not a dict", { name: "valid_tool", description: "A valid tool." }, 123];
		const result = joined(formatTools(tools));
		expect(result).toContain("AVAILABLE TOOLS: 1");
		expect(result).toContain("valid_tool()");
	});

	it("test_malformed_declarations_do_not_collapse_a_short_list", () => {
		const tools = [{ functionDeclarations: [{ name: "search" }, ...Array(5).fill("junk")] }];
		const result = joined(formatTools(tools, { include_markers: false }));
		expect(result).toContain("AVAILABLE TOOLS: 1");
		expect(result).toContain("search()");
		expect(result).not.toContain("[+]");
	});

	it("test_tool_with_nested_schema", () => {
		const tools = [
			{
				name: "update_config",
				description: "Update configuration settings.",
				input_schema: {
					type: "object",
					properties: { config: { type: "object" }, merge: { type: "boolean" } },
					required: ["config"],
				},
			},
		];
		expect(joined(formatTools(tools))).toContain("update_config(config: object, merge?: boolean)");
	});
});

describe("TestEdgeCases", () => {
	it("test_non_dict_non_list_input", () => {
		expect(formatTools("string")).toEqual([]);
		expect(formatTools(123)).toEqual([]);
		expect(formatTools(true)).toEqual([]);
	});

	it("test_empty_dictionary", () => {
		expect(formatTools({})).toEqual([]);
	});

	it("test_dictionary_with_invalid_values", () => {
		const tools = {
			tool1: { name: "tool1", description: "Valid tool." },
			tool2: "not a dict",
			tool3: null,
		};
		const result = joined(formatTools(tools));
		expect(result).toContain("AVAILABLE TOOLS:");
		expect(result).toContain("tool1()");
	});

	it("test_tool_without_name", () => {
		const result = joined(formatTools([{ description: "Tool without name" }]));
		expect(result).toContain("AVAILABLE TOOLS: 1");
	});

	it("test_long_tools_list_collapsed_with_markers", () => {
		const tools = Array.from({ length: 10 }, (_, i) => ({
			name: `tool${i}`,
			description: `Tool ${i}.`,
		}));
		const result = joined(formatTools(tools, { include_markers: true }));
		expect(result).toContain("<<<TOOLS_EXPANDABLE|");
		expect(result).toContain("AVAILABLE TOOLS: 10");
		expect(result).not.toContain("tool0()");
	});

	it("test_long_tools_list_collapsed_without_markers", () => {
		const tools = Array.from({ length: 10 }, (_, i) => ({
			name: `tool${i}`,
			description: `Tool ${i}.`,
		}));
		const result = joined(formatTools(tools, { include_markers: false }));
		expect(result).toContain("[+] AVAILABLE TOOLS: 10");
		expect(result).not.toContain("tool0()");
	});

	it("test_short_tools_list_not_collapsed", () => {
		const tools = Array.from({ length: 3 }, (_, i) => ({
			name: `tool${i}`,
			description: `Tool ${i}.`,
		}));
		const result = joined(formatTools(tools, { include_markers: true }));
		expect(result).not.toContain("<<<TOOLS_EXPANDABLE|");
		expect(result).toContain("AVAILABLE TOOLS: 3");
		expect(result).toContain("tool0()");
		expect(result).toContain("tool1()");
		expect(result).toContain("tool2()");
	});

	it("test_exactly_threshold_not_collapsed", () => {
		// Five is not more than five.
		const tools = Array.from({ length: 5 }, (_, i) => ({
			name: `tool${i}`,
			description: `Tool ${i}.`,
		}));
		const result = joined(formatTools(tools, { include_markers: true }));
		expect(result).not.toContain("<<<TOOLS_EXPANDABLE|");
		expect(result).toContain("AVAILABLE TOOLS: 5");
		expect(result).toContain("tool0()");
	});

	it.each<[string, number, number]>([
		["one bundle", 1, 6],
		["two bundles", 2, 3],
	])("test_gemini_bundles_count_their_declarations[%s]", (_name, bundleCount, perBundle) => {
		const tools = Array.from({ length: bundleCount }, (_, bundle) => ({
			functionDeclarations: Array.from({ length: perBundle }, (_, i) => ({
				name: `tool${bundle}_${i}`,
			})),
		}));
		const result = joined(formatTools(tools, { include_markers: false }));
		expect(result).toContain(`[+] AVAILABLE TOOLS: ${bundleCount * perBundle}`);
	});

	it("test_six_tools_collapsed", () => {
		const tools = Array.from({ length: 6 }, (_, i) => ({
			name: `tool${i}`,
			description: `Tool ${i}.`,
		}));
		const result = joined(formatTools(tools, { include_markers: true }));
		expect(result).toContain("<<<TOOLS_EXPANDABLE|");
		expect(result).toContain("AVAILABLE TOOLS: 6");
	});

	it("test_custom_collapse_threshold", () => {
		const tools = Array.from({ length: 3 }, (_, i) => ({
			name: `tool${i}`,
			description: `Tool ${i}.`,
		}));
		const result = joined(
			formatTools(tools, { include_markers: true, tools_collapse_threshold: 2 }),
		);
		expect(result).toContain("<<<TOOLS_EXPANDABLE|");
		expect(result).toContain("AVAILABLE TOOLS: 3");
	});

	it.each<[string, unknown, string]>([
		["list", ["query", "limit"], "search()"],
		["string", "query", "search()"],
		[
			"non-dict property value",
			{ query: "string", limit: { type: "integer" } },
			"search(limit?: integer)",
		],
	])(
		"test_unusable_properties_schema_still_renders_the_tool[%s]",
		(_name, properties, expectedSignature) => {
			const tools = [
				{ name: "search", description: "Search things.", input_schema: { properties } },
			];
			expect(joined(formatTools(tools))).toContain(expectedSignature);
		},
	);

	it.each<[string, unknown]>([
		["null", null],
		["a number", 3],
		["a boolean", true],
	])("test_unusable_required_list_marks_every_parameter_optional[%s]", (_name, required) => {
		const tools = [
			{
				name: "search",
				description: "Search things.",
				input_schema: { properties: { query: { type: "string" } }, required },
			},
		];
		expect(joined(formatTools(tools))).toContain("search(query?: string)");
	});
});
