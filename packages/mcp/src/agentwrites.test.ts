/**
 * MCP's flag and experiment writes (API.md §9, §5.45), on the wire: each a
 * narrow write held to the project's agent policy, its hints honest, and what
 * it writes recorded with the tool, the client and the writer's own words.
 */

import { type ApiEnv, type ApiOptions, handleApi, MemoryTokenStore } from "@plovent/api";
import { describe, expect, it } from "vitest";
import { MemoryFlagStore } from "../../flags/src/index.ts";
import { handleMcp, MODERN, TOOLS } from "./index.ts";

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-10-08T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const URL_ = "https://example.com/v0/mcp";

type Json = Record<string, unknown>;

const META = {
	"io.modelcontextprotocol/protocolVersion": MODERN,
	"io.modelcontextprotocol/clientCapabilities": {},
	"io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "2.4" },
};

function setup() {
	const tokens = new MemoryTokenStore();
	let now = NOW;
	const options: ApiOptions = { tokens, now: () => now, flags: new MemoryFlagStore() };
	// As the Worker answers MCP's in-process calls: the caller OAuth named, and how the call came.
	const api: Parameters<typeof handleMcp>[1]["api"] = async (request, caller, via) =>
		(await handleApi(request, ENV, {
			...options,
			...(caller ? { caller } : {}),
			...(via ? { via } : {}),
		})) ?? new Response(null, { status: 404 });
	const mcp = (request: Request) => handleMcp(request, { api });
	const call = async (method: string, path: string, body?: unknown) => {
		const response = (await api(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
		)) as Response;
		return (await response.json()) as Json;
	};
	const issue = async (scopes: string[], agent: boolean) =>
		(
			await call("POST", "/v0/tokens", {
				label: agent ? "ci agent" : "mcp",
				scopes,
				// An agent's token is limited, as every token is unless it says; a person's has full access.
				...(agent ? {} : { full_access: true }),
			})
		).token as string;
	const tool = async (token: string, name: string, args: Json) => {
		const response = await mcp(
			new Request(URL_, {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					"mcp-protocol-version": MODERN,
					"mcp-method": "tools/call",
					"mcp-name": name,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { _meta: META, name, arguments: args },
				}),
			}),
		);
		return ((await response.json()) as { result: Json }).result;
	};
	const list = async (token: string) => {
		const response = await mcp(
			new Request(URL_, {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					"mcp-protocol-version": MODERN,
					"mcp-method": "tools/list",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/list",
					params: { _meta: META },
				}),
			}),
		);
		return ((await response.json()) as { result: { tools: Json[] } }).result.tools;
	};
	return { call, issue, tool, list, later: (ms: number) => (now += ms) };
}

const AGENT_SCOPES = ["feature_flag:write", "experiment:write", "activity_log:read"];

describe("the flag and experiment writes", () => {
	it("are offered with honest hints: what changes something already there may destroy it", async () => {
		const { issue, list } = setup();
		const tools = await list(await issue(AGENT_SCOPES, true));
		const hints = (name: string) => tools.find((tool) => tool.name === name)?.annotations as Json;
		expect(hints("create_flag")).toMatchObject({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
		});
		for (const name of ["set_flag_rollout", "disable_flag", "launch_experiment", "revert_change"]) {
			expect(hints(name), name).toMatchObject({
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: true,
			});
		}
		expect(hints("changes")).toMatchObject({ readOnlyHint: true });
		// A writing tool's answer is what it made, or what refused it, its code kept.
		const output = tools.find((tool) => tool.name === "set_flag_rollout")?.outputSchema as Json;
		expect(output.type).toBe("object");
		const either = output.anyOf as Json[];
		expect(either).toHaveLength(2);
		expect(either[1]).toMatchObject({ required: ["refused"] });
		const reading = tools.find((tool) => tool.name === "flags");
		expect(reading).toBeDefined();
		expect((reading?.outputSchema as Json | undefined)?.anyOf).toBeUndefined();
		// A reader is offered none of them.
		const reader = await list(await issue(["feature_flag:read"], false));
		expect(reader.map((tool) => tool.name)).toEqual(expect.arrayContaining(["flags", "flag"]));
		expect(reader.map((tool) => tool.name)).not.toContain("set_flag_rollout");
	});

	it("record what they write with the tool, the client, and the writer's own words", async () => {
		const { issue, tool, call } = setup();
		const agent = await issue(AGENT_SCOPES, true);
		const made = await tool(agent, "create_flag", {
			key: "checkout-fix",
			name: "The fix for issue 12",
			reason: "ship the fix — behind a flag ✓",
			links: { issue: "12", change: "https://github.com/o/r/pull/7" },
		});
		expect(made.isError, JSON.stringify(made)).toBe(false);
		expect(made.structuredContent).toMatchObject({ key: "checkout-fix", active: true });
		const widened = await tool(agent, "set_flag_rollout", {
			key: "checkout-fix",
			rollout_percentage: 1,
			reason: "first rung",
		});
		expect(widened.isError, JSON.stringify(widened)).toBe(false);
		const { entries } = (await call("GET", "/v0/activity")) as { entries: Json[] };
		expect(
			entries.map((entry) => [entry.activity, entry.tool, entry.client, entry.reason]),
		).toEqual([
			["rolled_out", "set_flag_rollout", "claude-code 2.4", "first rung"],
			["created", "create_flag", "claude-code 2.4", "ship the fix — behind a flag ✓"],
		]);
		expect(entries[1]).toMatchObject({
			limited: true,
			via: "mcp",
			principal: { label: "ci agent" },
			links: { issue: "12", change: "https://github.com/o/r/pull/7" },
		});
	});

	it("say why the policy refuses, as a tool error the model can act on", async () => {
		const { issue, tool, later } = setup();
		const agent = await issue(AGENT_SCOPES, true);
		await tool(agent, "create_flag", { key: "slow" });
		await tool(agent, "set_flag_rollout", { key: "slow", rollout_percentage: 1 });
		const early = await tool(agent, "set_flag_rollout", { key: "slow", rollout_percentage: 5 });
		expect(early.isError).toBe(true);
		const text = (early.content as Array<{ text: string }>)[0]?.text ?? "";
		expect(text).toContain("agent_dwell");
		expect(text).toContain("Retry after 1800 s.");
		// Its code kept where a client reads it, not only in the words (§5.45).
		expect(early.structuredContent).toMatchObject({
			refused: { status: 429, code: "agent_dwell", detail: expect.any(String) },
		});
		later(30 * 60_000);
		expect(
			(await tool(agent, "set_flag_rollout", { key: "slow", rollout_percentage: 5 })).isError,
		).toBe(false);
		const skip = await tool(agent, "set_flag_rollout", { key: "slow", rollout_percentage: 50 });
		expect((skip.content as Array<{ text: string }>)[0]?.text).toContain("the next rung is 10%");
	});

	it("put a change back, and list the caller's own", async () => {
		const { issue, tool, later } = setup();
		const agent = await issue(AGENT_SCOPES, true);
		await tool(agent, "create_flag", { key: "oops", rollout_percentage: 1 });
		const off = (await tool(agent, "disable_flag", { key: "oops" })).structuredContent as Json;
		const mine = (await tool(agent, "changes", { principal: "me" })).structuredContent as {
			entries: Json[];
		};
		expect(mine.entries.map((entry) => entry.activity)).toEqual(["disabled", "created"]);
		const shown = await tool(agent, "change", { id: off.activity_id });
		expect(shown.structuredContent).toMatchObject({ revertible: { now: true, why: null } });
		// Turning it back on widens it again: held to the dwell since it was made at 1%.
		const early = await tool(agent, "revert_change", { id: off.activity_id });
		expect((early.content as Array<{ text: string }>)[0]?.text).toContain("agent_dwell");
		later(30 * 60_000);
		const back = await tool(agent, "revert_change", { id: off.activity_id, reason: "wrong flag" });
		expect(back.isError, JSON.stringify(back)).toBe(false);
		expect(back.structuredContent).toMatchObject({ changed: true, exposure: "increase" });
	});
});

describe("the tools' list", () => {
	it("holds every write the agent policy covers, each needing a write scope", () => {
		for (const tool of TOOLS.filter((one) => one.writes && one.name !== "create_annotation")) {
			expect(tool.feature, tool.name).toEqual(["flags", "agent_writes"]);
			expect(
				tool.scopes.every(
					(scope) => scope === "feature_flag:write" || scope === "experiment:write",
				),
				tool.name,
			).toBe(true);
			expect(tool.description, tool.name).toContain("agent policy");
		}
	});
});
