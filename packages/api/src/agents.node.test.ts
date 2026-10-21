/**
 * Agents' tool calls and reported gaps through the API (API.md §5.48): a gap
 * kept with who reported it, told to the project's internal destinations,
 * refused past ten an hour a credential, and read back with
 * `activity_log:read`; tool calls the MCP server recorded, listed and added
 * up. Over a real `LibraryDO` on `node:sqlite`. How the MCP server records
 * them is `packages/mcp/src/agentcalls.test.ts`.
 */

import type { InternalEvent } from "@plovent/destinations";
import type { AgentCall } from "@plovent/library";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";

const GAP = {
	kind: "missing_tool",
	goal: "Compare signups by plan",
	tried: "the trend tool broken down by `plan`",
	problem: "No tool reads Stripe plans",
};

function project() {
	const told: Array<{ project: string; event: InternalEvent }> = [];
	const p = libraryProject(nodeSql(), {
		at: "2026-10-21T12:00:00Z",
		internalEvents: async (project, event) => {
			told.push({ project, event });
			return [];
		},
	});
	return { ...p, told };
}

const call = (fields: Partial<AgentCall>): AgentCall => ({
	at: Date.parse("2026-10-21T11:00:00Z"),
	tool: "trend",
	outcome: "ok",
	code: null,
	status: 200,
	ms: 100,
	bytes: 500,
	credential: "tok_1",
	template: "agent",
	auth: "token",
	client: "claude-code",
	client_version: "2.1.0",
	user_agent: null,
	protocol: "2026-07-28",
	arg_keys: ["series"],
	...fields,
});

describe("POST /v0/agent_gaps", () => {
	it("keeps a gap with who reported it, and tells the project's internal destinations", async () => {
		const p = project();
		const agent = await p.issue(["agent"]);
		const made = await p.call("POST", "/v0/agent_gaps", { ...GAP, tool: "trend" }, agent);
		expect(made.status).toBe(201);
		expect(made.body).toMatchObject({ id: 1, at: "2026-10-21T12:00:00.000Z" });
		expect(made.body.detail).toContain("carry on");
		expect(p.told).toHaveLength(1);
		expect(p.told[0]).toMatchObject({
			project: "test",
			event: {
				event: "$agent_gap_reported",
				properties: {
					gap_id: 1,
					kind: "missing_tool",
					goal: GAP.goal,
					tool: "trend",
					error: "",
					reported_by: "test",
					template: "agent",
					via: "api",
				},
			},
		});
		const listed = await p.call("GET", "/v0/agent_gaps", undefined, agent);
		expect(listed.status).toBe(200);
		expect(listed.body).toMatchObject({
			has_more: false,
			next_cursor: null,
			gaps: [{ id: 1, ...GAP, tool: "trend", error: null, template: "agent", via: "api" }],
		});
	});

	it("takes any token, and `other` unless a kind is said", async () => {
		const p = project();
		const narrow = await p.issue(["local_evaluation"]);
		const { kind: _kind, ...unsaid } = GAP;
		expect((await p.call("POST", "/v0/agent_gaps", unsaid, narrow)).status).toBe(201);
		// Reading them is the activity record's.
		const read = await p.call("GET", "/v0/agent_gaps", undefined, narrow);
		expect(read.status).toBe(403);
		const listed = await p.call("GET", "/v0/agent_gaps");
		expect((listed.body.gaps as Json[])[0]).toMatchObject({ kind: "other" });
	});

	it("refuses what is not a gap, naming the field", async () => {
		const p = project();
		for (const [body, attr] of [
			[{ ...GAP, goal: "" }, "goal"],
			[{ ...GAP, kind: "praise" }, "kind"],
			[{ ...GAP, problem: "x".repeat(2_001) }, "problem"],
			[{ ...GAP, secret: "x" }, "secret"],
			[{ goal: "a", tried: "b" }, "problem"],
		] as const) {
			const refused = await p.call("POST", "/v0/agent_gaps", body);
			expect(refused.status, attr).toBe(400);
			expect(refused.body.attr, attr).toBe(attr);
		}
		expect(p.told).toHaveLength(0);
	});

	it("is ten an hour a credential, then 429 with when it may again", async () => {
		const p = project();
		const agent = await p.issue(["agent"]);
		for (let i = 0; i < 10; i++) {
			expect((await p.call("POST", "/v0/agent_gaps", GAP, agent)).status).toBe(201);
			p.later(60_000);
		}
		const refused = await p.call("POST", "/v0/agent_gaps", GAP, agent);
		expect(refused.status).toBe(429);
		expect(refused.body).toMatchObject({ code: "rate_limited", retry_after: 3_000 });
		expect(refused.headers.get("retry-after")).toBe("3000");
		expect(p.told).toHaveLength(10);
		// Another credential's are its own.
		expect((await p.call("POST", "/v0/agent_gaps", GAP)).status).toBe(201);
	});

	it("is kept when no destination hears it, and when telling fails", async () => {
		const p = libraryProject(nodeSql(), {
			internalEvents: async () => {
				throw new Error("queue down");
			},
		});
		expect((await p.call("POST", "/v0/agent_gaps", GAP)).status).toBe(201);
		const quiet = libraryProject(nodeSql());
		expect((await quiet.call("POST", "/v0/agent_gaps", GAP)).status).toBe(201);
		expect(((await quiet.call("GET", "/v0/agent_gaps")).body.gaps as Json[]).length).toBe(1);
	});
});

describe("GET /v0/agent_calls", () => {
	it("lists the calls the MCP server recorded, the newest first, a page at a time", async () => {
		const p = project();
		await p.library.recordAgentCalls([
			call({ tool: "trend" }),
			call({ tool: "funnel", outcome: "error", code: "invalid_value", status: 400 }),
			call({ tool: "sql", credential: "tok_2" }),
		]);
		const first = await p.call("GET", "/v0/agent_calls?limit=2");
		expect(first.status).toBe(200);
		expect(first.body).toMatchObject({
			has_more: true,
			next_cursor: 2,
			calls: [
				{ id: 3, tool: "sql", at: "2026-10-21T11:00:00.000Z" },
				{ id: 2, tool: "funnel", outcome: "error", code: "invalid_value", arg_keys: ["series"] },
			],
		});
		const next = await p.call("GET", "/v0/agent_calls?limit=2&cursor=2");
		expect(next.body).toMatchObject({ has_more: false, calls: [{ id: 1, tool: "trend" }] });
		const errors = await p.call("GET", "/v0/agent_calls?outcome=error");
		expect((errors.body.calls as Json[]).map((one) => one.tool)).toEqual(["funnel"]);
		const before = await p.call("GET", "/v0/agent_calls?to=2026-10-21T10:00:00Z");
		expect(before.body.calls).toEqual([]);
	});

	it("adds them up by a field", async () => {
		const p = project();
		await p.library.recordAgentCalls([
			call({ tool: "trend", ms: 100 }),
			call({ tool: "trend", ms: 300, outcome: "error", code: "x" }),
			call({ tool: "sql", ms: 50 }),
		]);
		const totals = await p.call("GET", "/v0/agent_calls?breakdown=tool");
		expect(totals.body).toEqual({
			breakdown: "tool",
			groups: [
				{
					key: "trend",
					calls: 2,
					errors: 1,
					ms_mean: 200,
					ms_p95: 300,
					bytes: 1000,
					last_at: "2026-10-21T11:00:00.000Z",
				},
				{
					key: "sql",
					calls: 1,
					errors: 0,
					ms_mean: 50,
					ms_p95: 50,
					bytes: 500,
					last_at: "2026-10-21T11:00:00.000Z",
				},
			],
		});
		expect((await p.call("GET", "/v0/agent_calls?breakdown=tool&cursor=3")).status).toBe(400);
		expect((await p.call("GET", "/v0/agent_calls?breakdown=args")).body.attr).toBe("breakdown");
	});

	it("needs `activity_log:read`, which the agent template holds", async () => {
		const p = project();
		expect(
			(await p.call("GET", "/v0/agent_calls", undefined, await p.issue(["agent"]))).status,
		).toBe(200);
		expect(
			(await p.call("GET", "/v0/agent_calls", undefined, await p.issue(["query:read"]))).status,
		).toBe(403);
	});
});
