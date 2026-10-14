/**
 * What a skill's text asks of the API and the MCP server, read out of it
 * (`examples.ts`): fenced requests and queries, and the tools it names. The
 * tool references are held to PostHog's tests of its skill lint at
 * `019dfc5109` (`products/posthog_ai/scripts/test/test_build_skills.py`'s
 * `test_check_tool_references_suggests_real_tool` and
 * `…_reports_line_and_column`), its tools renamed to plovent's form and
 * backticked, as plovent's convention names a tool; there a finding warns,
 * here it fails.
 */

import { describe, expect, it } from "vitest";
import { examplesIn, fencedBlocks, toolMentions, toolProblems } from "./examples.ts";

/** PostHog's `_REF_TOOLS`, in plovent's snake case. */
const TOOLS = new Set([
	"execute_sql",
	"experiment_ship_variant",
	"feature_flag_get_all",
	"external_data_schemas_partial_update",
	"read_data_schema",
	"scout_runs_list",
	"scout_emit_signal",
]);

describe("tool references (test_build_skills.py)", () => {
	it.each([
		[
			"use the `launch` or `ship_variant` tools instead",
			"ship_variant",
			"did you mean experiment_ship_variant",
		],
		[
			"search flags with the `feature_flags_get_all` tool first",
			"feature_flags_get_all",
			"did you mean feature_flag_get_all",
		],
	])("test_check_tool_references_suggests_real_tool[%s]", (text, name, suggestion) => {
		const found = toolProblems(text, "test", TOOLS).find((problem) => problem.name === name);
		expect(found?.message).toContain(suggestion);
	});

	it("test_check_tool_references_reports_line_and_column", () => {
		const text = "intro line\nsearch with the `feature_flags_get_all` tool here\n";
		const [problem, ...rest] = toolProblems(text, "skill.md", TOOLS);
		expect(rest).toEqual([]);
		expect([problem?.line, problem?.col]).toEqual([2, 18]);
		expect(problem?.name).toBe("feature_flags_get_all");
		expect(problem?.message).toBe(
			"skill.md:2:18: 'feature_flags_get_all' looks like a tool but none exists — did you mean feature_flag_get_all?",
		);
	});

	it("names no tool that has no name like any: it still fails, with no suggestion", () => {
		const [problem] = toolProblems("use the `launch` tool", "t.md", TOOLS);
		expect(problem?.message).toBe("t.md:1:10: 'launch' looks like a tool but none exists");
	});
});

describe("plovent's convention for naming a tool", () => {
	it("finds a tool backticked before 'tool', and every one of a list before 'tools', across lines", () => {
		const text = [
			"Over MCP, the `trend`, `funnel`",
			"and `retention` tools; and the `sql` tool.",
			"The `views`, and `view_lineage`",
			"tools.",
		].join("\n");
		expect(toolMentions(text).map((mention) => mention.name)).toEqual([
			"trend",
			"funnel",
			"retention",
			"sql",
			"views",
			"view_lineage",
		]);
	});

	it("leaves prose alone: a backticked field, a tool not backticked, a word after 'tool'", () => {
		const text = "Set `limit` here. Use the trend tool. A `toolkit` and the `kind` tooling.";
		expect(toolMentions(text)).toEqual([]);
	});

	it("reads a table's column headed 'MCP tool' as tools, and no other column", () => {
		const text = [
			"| To find | Ask | MCP tool |",
			"| --- | --- | --- |",
			"| Events | `GET /v0/events` | `event_names` |",
			"| Groups | `GET /v0/group_types` | `group_types` |",
			"",
			"| Field | Means |",
			"| --- | --- |",
			"| `limit` | rows |",
		].join("\n");
		expect(toolMentions(text)).toEqual([
			{ name: "event_names", line: 3, col: 32 },
			{ name: "group_types", line: 4, col: 37 },
		]);
	});
});

describe("examples", () => {
	it("reads requests, request lines and queries, and leaves illustrations alone", () => {
		const text = [
			"```json POST /v0/query",
			'{ "kind": "trend" }',
			"```",
			"",
			"```http",
			"GET /v0/events?search=sign",
			"```",
			"",
			"```sql",
			"SELECT 1 FROM events",
			"```",
			"",
			"```json",
			'{ "illustration": true }',
			"```",
			"",
			"````text",
			"```sql",
			"not a query: inside another fence",
			"```",
			"````",
		].join("\n");
		expect(examplesIn("f.md", text)).toEqual([
			{
				kind: "request",
				file: "f.md",
				line: 1,
				method: "POST",
				path: "/v0/query",
				body: { kind: "trend" },
			},
			{ kind: "request", file: "f.md", line: 5, method: "GET", path: "/v0/events?search=sign" },
			{ kind: "sql", file: "f.md", line: 9, query: "SELECT 1 FROM events" },
		]);
		expect(fencedBlocks(text).map((block) => block.info[0])).toEqual([
			"json",
			"http",
			"sql",
			"json",
			"text",
		]);
	});

	it("refuses a request block it cannot read, saying where", () => {
		expect(() => examplesIn("f.md", "```json FETCH /v0/x\n{}\n```")).toThrow("f.md:1");
		expect(() => examplesIn("f.md", "```json POST /v0/x\nnot json\n```")).toThrow(
			"its body is not JSON",
		);
		expect(() => examplesIn("f.md", "```http\nGET /v0/a\nGET /v0/b\n```")).toThrow(
			"one request line",
		);
	});
});
