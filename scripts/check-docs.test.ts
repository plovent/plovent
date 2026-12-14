/**
 * The docs-drift check: the repository's docs pass it, and each check catches
 * the drift it is for, planted in text.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tools } from "../packages/mcp/src/tools.ts";
import {
	apiSectionRefs,
	apiSections,
	documentedRoutes,
	documentedTools,
	problems,
	ROOT,
	registeredTools,
	TOOL_FILES,
	routeProblems,
	scopeMentions,
	sectionProblems,
	skillListProblems,
	skillMentions,
	toolMentions,
	toolProblems,
} from "./check-docs.ts";

const API_HEAD =
	"## 2. Endpoints\n\n| | Method and path | Scope | What it does |\n| --- | --- | --- | --- |\n";

describe("the docs", () => {
	it("match the code", async () => {
		expect(await problems()).toEqual([]);
	});

	it("read the tools registered as `tools()` lists them", () => {
		const names = TOOL_FILES.flatMap((path) =>
			registeredTools(readFileSync(join(ROOT, path), "utf8")),
		);
		expect(names.sort()).toEqual(
			tools()
				.map((tool) => tool.name)
				.sort(),
		);
	});
});

describe("MCP tools", () => {
	it("catches a tool left out of API.md's table, and a stale name in it", () => {
		const api =
			"### The MCP server\n\n| Tool | Calls | Needs |\n| --- | --- | --- |\n| `flags`, `flag` | `GET /v0/flags` | x |\n| `old_tool` | x | x |\n";
		expect(toolProblems(["flag", "flags", "new_tool"], documentedTools(api))).toEqual([
			"tool `new_tool` is registered, but API.md's MCP table does not list it",
			"API.md's MCP table lists `old_tool`, which no tool is registered as",
		]);
	});

	it("reads tools named as tools, in lists, and leaves other servers' alone", () => {
		expect(
			toolMentions(
				"the `create_flag` tool; the `a`, `b` and `c`\ntools; PostHog's `query_run` tool; `sql`, not a tool",
			),
		).toEqual(["create_flag", "a", "b", "c"]);
	});
});

describe("routes", () => {
	const operations = [
		{ method: "GET", path: "/v0/flags" },
		{ method: "POST", path: "/v0/flags" },
		{ method: "GET", path: "/v0/flags/{key}" },
		{ method: "PATCH", path: "/v0/flags/{key}" },
		{ method: "POST", path: "/v0/flags/{key}/enable" },
		{ method: "POST", path: "/v0/flags/{key}/disable" },
		{ method: "GET", path: "/v0/error_tracking/suppression_rules" },
	];

	it("reads the table's abbreviations: shared methods, `…`, siblings, trailing methods, `{kind}`", () => {
		const api = `${API_HEAD}| Flags | \`GET\`, \`POST /v0/flags\`; \`GET /v0/flags/{key}\`; \`PATCH\` | x | x |\n| | \`POST …/{key}/enable\`, \`/disable\` | x | x |\n| | \`GET /v0/error_tracking/{kind}_rules\` | x | x |\n`;
		expect(routeProblems(operations, documentedRoutes(api))).toEqual([]);
	});

	it("catches an operation the table leaves out, and a row naming none", () => {
		const api = `${API_HEAD}| Flags | \`GET\`, \`POST /v0/flags\`; \`GET\`, \`PATCH /v0/flags/{key}\`; \`POST …/{key}/enable\`, \`/archive\` | x | x |\n| | \`GET /v0/error_tracking/{kind}_rules\` | x | x |\n`;
		expect(routeProblems(operations, documentedRoutes(api))).toEqual([
			expect.stringContaining("names `/archive` for POST, which no operation is"),
			"`POST /v0/flags/{key}/disable` is an operation, but API.md's table of endpoints (§2) does not name it",
		]);
	});

	it("tells a param from a written segment", () => {
		const api = `${API_HEAD}| Flags | \`GET /v0/flags/{key}\` | x | x |\n`;
		expect(
			routeProblems([{ method: "GET", path: "/v0/flags/local" }], documentedRoutes(api)),
		).toEqual([
			expect.stringContaining("names `GET /v0/flags/{key}`"),
			"`GET /v0/flags/local` is an operation, but API.md's table of endpoints (§2) does not name it",
		]);
	});
});

describe("skills", () => {
	it("reads skills named by URI, as skills, and by Plovent's own shape", () => {
		expect(
			skillMentions(
				"`skill://plovent/querying-plovent-data/SKILL.md`; the `running-measured-changes` skill; `installing-plovent-site`; PostHog's `modeling-conversion-metrics` skill",
			),
		).toEqual(["querying-plovent-data", "running-measured-changes", "installing-plovent-site"]);
	});

	it("catches a skill missing from the site's table or API.md §5.44", () => {
		const agents = "| Skill | For |\n| --- | --- |\n| `a-skill` | x |\n| `gone-skill` | x |\n";
		const api = "### 5.44 Skills\n\n`a-skill`\n";
		expect(skillListProblems(["a-skill", "b-skill"], agents, api)).toEqual([
			"apps/site/content/docs/agents.mdx's table of skills leaves out `b-skill`",
			"apps/site/content/docs/agents.mdx's table of skills lists `gone-skill`, not shipped",
			"API.md §5.44 does not name Plovent's skill `b-skill`",
		]);
	});
});

describe("scopes and sections", () => {
	it("reads scopes, but not PostHog's own on a line that names it", () => {
		expect(
			scopeMentions(
				'`flag:read`, "query:read"\nPostHog\'s `event_definition:read`\n`object:write`',
			),
		).toEqual(["flag:read", "query:read"]);
	});

	it("catches a pointer into API.md at no heading", () => {
		const sections = apiSections("## 4. Discovery\n### 4.6 Definitions you write **[built]**\n");
		expect(apiSectionRefs("§4.6, FLAGS.md §5, API.md §4.9", false)).toEqual(["4.9"]);
		expect(
			sectionProblems(sections, [{ path: "API.md", text: "(§4.6), (§4.7), FLAGS.md §9" }]),
		).toEqual(["API.md points at API.md §4.7, which has no such heading"]);
	});
});
