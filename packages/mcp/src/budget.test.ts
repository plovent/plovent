/**
 * What `tools/list` costs an agent, held to a budget. The list is read into
 * the model's context whole, before the first question: at 300,000 tokens
 * for the agent template's tools it filled most agents' windows, so each
 * tool's arguments are sketched (`advertise.ts`) and no answer's schema is
 * listed. These fail if a schema or a description grows it back.
 *
 * Tokens are counted as JSON characters over four, the usual rule of thumb
 * for English and JSON with the tokenizers agents use. It is an
 * approximation, the same one each time: what it holds is the trend.
 */

import { Validator } from "@cfworker/json-schema";
import { PRESETS } from "@plovent/api";
import { SHIPPED_SKILLS, skillExamples } from "@plovent/skills";
import { describe, expect, it } from "vitest";
import { handleMcp, MODERN } from "./server.ts";
import { tools as registered, withAliases } from "./tools.ts";

type Json = Record<string, unknown>;

/**
 * The budget, in tokens: the agent template's whole list with every feature
 * on (107 tools), a token holding only `project:read` (8), and any one tool,
 * for any token. Measured at 2026-10-21 as 35,039, 1,575 and 1,159
 * (`experiment`), from 308,645, 13,705 and 32,561 before the sketches: room
 * for a few tools, not for a schema grown back. A new tool that needs more
 * raises it here, on purpose: by 800 the same day, from 36,500, for the
 * agent's definition and skill writes (`describe_event`, `describe_property`,
 * `create_skill`, `publish_skill`, about 1,490 between them), the list then
 * 37,204; and by 1,200 more, to read the destinations it may now propose
 * (`destinations`, `destination`, `destination_logs`, `destination_metrics`
 * and `destination_templates`, about 1,200), the list then 38,405; and by
 * 1,000 more for its alerts (`create_alert`, `update_alert`, `delete_alert`,
 * about 950), the list then 39,358; and by 500 more for its budget
 * (`set_budget`, about 410), the list then 39,768; and by 400 more,
 * 2026-11-04, for the AI bots report (`web_ai_bots`, about 275), the list
 * then 40,042; then the bot audit (`bots`), the list 40,125. Audited
 * 2026-11-05 for trimming: arguments are 22,824 of it, descriptions 12,218,
 * annotations 2,507 and titles about 820; arguments repeated across tools
 * (`window`, `links`, `limit`, `dry_run`…) would save about 2,100 if shared,
 * and the read-only tools' annotations stay whole, as a client may read a
 * missing `destructiveHint` as the spec's default, true. Under a tenth to
 * gain, so the budget was raised instead, by 4,600, to 45,000, for the tools
 * coming next. A tool's by 100, 2026-11-14, to 1,350, for `experiment`'s
 * `cut_variants` (about 75), the windows a guardrail's cut ends: it was
 * 1,232, and is 1,307. Then, 2026-11-14, the list was at 44,560 of its
 * 45,000 with tools still to come (findings, triage, bandits, routers, agent
 * analytics), so related tools were folded into one each, as `graduation`
 * and `global_holdout` already were: a lifecycle's writes by an `action`
 * (`update_flag`, `update_experiment`), a tool's other answers by a `view`
 * (`recording`, `heatmap`, `destinations`, `experiment`'s exposures), and a
 * list and its one by an `id` (`changes`, `insights`, `flags`…), their old
 * names still answered (`retiredTools()`); the policy and the Cloudflare pivot said
 * shorter, and the longest descriptions trimmed. The MCP spec (2026-07-28)
 * has no deferred listing, and a list must not change with other calls, so
 * nothing is hidden behind a discovery tool. The agent template's list went
 * from 121 tools and 44,560 to 80 and 36,402; `project:read`'s from 9 and
 * 1,955 to 6 and 1,528; the whole list from 153 and 53,474 to 109 and
 * 45,039. The budget stays, the room under it the next tools'. A tool's by
 * 100, to 1,450, for `experiment`, which took its exposures' `view` (1,307
 * and 627 apart; 1,417 together). The agent template's by 400, 2026-12-14,
 * to 45,400, for `ai_visibility` (about 310), whether answer engines cite
 * the site: the list was at 44,935, with no tool left to fold it into. By
 * 500, 2026-12-15, to 45,900, for live alerts (`create_live_alert` and
 * `live_alert_status`, about 500 between them), the list then 45,802.
 */
const BUDGET = { agent: 45_900, projectRead: 2_000, tool: 1_450 } as const;

/**
 * claude.ai drops a tool whose `inputSchema` reaches this many characters,
 * and says nothing (PostHog's `CLAUDE_REGISTRY_INPUT_SCHEMA_CHAR_LIMIT`).
 */
const CLAUDE_INPUT_SCHEMA_CHARS = 16_384;

const tokens = (value: unknown): number =>
	value === undefined ? 0 : Math.ceil(JSON.stringify(value).length / 4);

/** Every feature a tool needs: a deployment that has them all. */
const FEATURES = [...new Set(registered().flatMap((tool) => [tool.feature ?? []].flat()))];

/**
 * A request's answer's text, for a token holding these scopes, on a
 * deployment with every feature: the API says only who the token is, as no
 * call here reads data.
 */
async function ask(scopes: readonly string[], method: string, params: Json = {}): Promise<string> {
	const api = async (request: Request) =>
		new URL(request.url).pathname === "/v0"
			? Response.json({
					features: Object.fromEntries(FEATURES.map((feature) => [feature, true])),
					parked: [],
					token: { id: "budget", scopes },
				})
			: new Response("{}", { status: 404 });
	const response = await handleMcp(
		new Request("https://example.com/v0/mcp", {
			method: "POST",
			headers: {
				authorization: "Bearer plv_budget",
				"content-type": "application/json",
				"mcp-protocol-version": MODERN,
				"mcp-method": method,
				...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method,
				params: {
					...params,
					_meta: {
						"io.modelcontextprotocol/protocolVersion": MODERN,
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
		}),
		{ api },
	);
	return response.text();
}

/** `tools/list` for a token holding these scopes, and its size. */
async function listed(scopes: readonly string[]): Promise<{ bytes: number; tools: Json[] }> {
	const text = await ask(scopes, "tools/list");
	const result = (JSON.parse(text) as { result: { tools: Json[] } }).result;
	return { bytes: text.length, tools: result.tools };
}

/** `tool_schema`'s result, for the agent template. */
async function schemaOf(args: Json): Promise<Json> {
	const text = await ask(PRESETS.agent, "tools/call", { name: "tool_schema", arguments: args });
	return (JSON.parse(text) as { result: Json }).result;
}

/** A table of the list's cost, by tool and field, for `MCP_BUDGET_REPORT=1`. */
async function report(label: string, scopes: readonly string[]): Promise<void> {
	const { bytes, tools } = await listed(scopes);
	const fields = ["description", "inputSchema", "outputSchema", "annotations"] as const;
	const rows = tools.map((tool) => ({
		name: String(tool.name),
		total: tokens(tool),
		...Object.fromEntries(fields.map((field) => [field, tokens(tool[field])])),
	})) as Array<Record<string, number> & { name: string; total: number }>;
	const sums = Object.fromEntries(
		fields.map((field) => [field, rows.reduce((sum, row) => sum + (row[field] ?? 0), 0)]),
	);
	console.log(
		[
			`${label}: ${tools.length} tools, ${bytes} bytes, ~${Math.ceil(bytes / 4)} tokens; ${JSON.stringify(sums)}`,
			...rows
				.sort((a, b) => b.total - a.total)
				.slice(0, 10)
				.map(
					(row) =>
						`  ${row.name.padEnd(24)} ${String(row.total).padStart(5)}: ${fields.map((field) => `${field} ${row[field]}`).join(", ")}`,
				),
		].join("\n"),
	);
}

describe("the tools' list", () => {
	it("costs the agent template no more than its budget, every feature on", async () => {
		if (process.env.MCP_BUDGET_REPORT) {
			await report("agent", PRESETS.agent);
			await report("project:read", ["project:read"]);
			await report("admin", ["*"]);
		}
		const { bytes, tools } = await listed(PRESETS.agent);
		expect(tools.length).toBeGreaterThan(60);
		expect(Math.ceil(bytes / 4)).toBeLessThanOrEqual(BUDGET.agent);
		const reader = await listed(["project:read"]);
		expect(Math.ceil(reader.bytes / 4)).toBeLessThanOrEqual(BUDGET.projectRead);
	});

	it("costs no more than its budget a tool, for any token", async () => {
		const { tools } = await listed(["*"]);
		expect(tools.length).toBe(registered().length);
		const over = tools
			.map((tool) => [tool.name, tokens(tool)] as const)
			.filter(([, cost]) => cost > BUDGET.tool);
		expect(over, "tools over budget: sketch their arguments, or say it once elsewhere").toEqual([]);
		const wide = tools.filter(
			(tool) => JSON.stringify(tool.inputSchema).length >= CLAUDE_INPUT_SCHEMA_CHARS,
		);
		expect(wide.map((tool) => tool.name)).toEqual([]);
	});

	it("lists no answer's schema, and no `$ref` or `$defs`: a sketch holds none", async () => {
		const { tools } = await listed(["*"]);
		for (const tool of tools) {
			expect(tool.outputSchema, String(tool.name)).toBeUndefined();
			expect(JSON.stringify(tool.inputSchema), String(tool.name)).not.toMatch(/"\$ref"|"\$defs"/);
			expect((tool.inputSchema as Json).type, String(tool.name)).toBe("object");
		}
	});
});

describe("a sketch", () => {
	it("takes every question the shipped skills show, as its tool", async () => {
		const { tools } = await listed(["*"]);
		const sketches = new Map(tools.map((tool) => [String(tool.name), tool.inputSchema as Json]));
		let checked = 0;
		for (const skill of SHIPPED_SKILLS) {
			for (const example of skillExamples(skill)) {
				if (example.kind !== "request" || example.method !== "POST") continue;
				const body = example.body as Json | undefined;
				if (example.path !== "/v0/query" || typeof body?.kind !== "string") continue;
				const { kind, ...args } = body;
				// The tool that asks this kind: its request is this body.
				const tool = registered().find((one) => {
					const asked = one.request(args);
					return (
						"method" in asked &&
						asked.path === "/v0/query" &&
						(asked as { body: Json }).body.kind === kind
					);
				});
				if (!tool) continue;
				const sketch = sketches.get(tool.name);
				expect(sketch, tool.name).toBeDefined();
				const result = new Validator(sketch as never, "2020-12", false).validate(args);
				expect(
					result.errors,
					`${skill.name} ${example.file}:${example.line}, as \`${tool.name}\``,
				).toEqual([]);
				checked++;
			}
		}
		expect(checked).toBeGreaterThan(10);
	});
});

describe("`tool_schema`", () => {
	const trend = registered().find((tool) => tool.name === "trend");
	if (!trend) throw new Error("no trend tool");

	it("says a tool's whole arguments, where the list sketches them", async () => {
		const result = await schemaOf({ name: "trend" });
		expect(result.isError).toBe(false);
		const { schema } = result.structuredContent as { schema: Json };
		expect(Object.keys(schema.properties as Json)).toEqual([
			...Object.keys(withAliases(trend, trend.inputSchema).properties as Json),
			"include_sql",
		]);
		// The filters' arms, which the sketch says only as objects.
		expect(Object.keys(schema.$defs as Json)).toEqual(
			expect.arrayContaining(["PropertyFilterInput", "BehavioralFilterInput"]),
		);
		expect(JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? "")).toEqual(
			result.structuredContent,
		);
		// Plovent's own words, as a skill's are, never cut as visitors' text is.
		expect((result._meta as Json)["dev.plovent/untrusted"]).toBe(false);
	});

	it("says one argument, with only the definitions it needs, or its answer's", async () => {
		const whole = ((await schemaOf({ name: "trend" })).structuredContent as { schema: Json })
			.schema;
		const one = (await schemaOf({ name: "trend", argument: "filters" })).structuredContent as {
			argument: string;
			schema: Json;
		};
		expect(one.argument).toBe("filters");
		const defs = Object.keys(one.schema.$defs as Json);
		expect(defs).toContain("PropertyFilterInput");
		expect(Object.keys(whole.$defs as Json)).toEqual(expect.arrayContaining(defs));
		expect(defs.length).toBeLessThan(Object.keys(whole.$defs as Json).length);
		const answer = (await schemaOf({ name: "trend", answer: true })).structuredContent as {
			schema: Json;
		};
		expect(answer.schema).toMatchObject({ type: "object" });
		expect(Object.keys(answer.schema.properties as Json)).toContain("meta");
	});

	it("refuses a tool the token is not offered, and an argument the tool does not take", async () => {
		for (const name of ["no_such_tool", "find_events"]) {
			const refused = await schemaOf({ name });
			expect(refused.isError, name).toBe(true);
			expect(JSON.stringify(refused.content), name).toContain("`tools/list` lists yours");
		}
		const wrong = await schemaOf({ name: "trend", argument: "nope" });
		expect(wrong.isError).toBe(true);
		expect(JSON.stringify(wrong.content)).toContain("`series`");
	});
});
