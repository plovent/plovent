/**
 * Agents' tool calls and reported gaps through the API (API.md §5.48): a gap
 * kept with who reported it, told to the project's internal destinations,
 * refused past ten an hour a credential, and read back with
 * `activity_log:read`; tool calls the MCP server recorded, listed and added
 * up; and REST requests by limited credentials recorded as tool calls are,
 * never a value, never a call made in-process. Over a real `LibraryDO` on
 * `node:sqlite`. How the MCP server records them is
 * `packages/mcp/src/agentcalls.test.ts`.
 */

import type { InternalEvent } from "@plovent/destinations";
import { memoryIssueStore } from "@plovent/error-tracking";
import type { AgentCall } from "@plovent/library";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { handleApi, isApiPath } from "./api.ts";
import { ADMIN, type Json, libraryProject } from "./library.fixture.ts";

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
	via: "mcp",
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

describe("a REST request by a limited credential", () => {
	/** A project whose REST requests are recorded, each once its answer is sent. */
	function recording(options: Parameters<typeof libraryProject>[1] = {}) {
		const recorded: Array<{ project: string; call: AgentCall }> = [];
		const kept: Promise<unknown>[] = [];
		const p = libraryProject(nodeSql(), {
			at: "2026-10-21T12:00:00Z",
			agentCalls: (project, call) => void recorded.push({ project, call }),
			waitUntil: (promise) => void kept.push(promise),
			...options,
		});
		const settled = async () => {
			await Promise.all(kept);
			return recorded;
		};
		return { ...p, recorded, settled };
	}

	it("is recorded as a tool call is: its operation, via the API, status, bytes as sent and time", async () => {
		const p = recording();
		const agent = await p.issue(["agent"]);
		const root = await p.call("GET", "/v0", undefined, agent);
		const id = (root.body.token as Json).id as string;
		const listed = await p.call(
			"GET",
			"/v0/agent_gaps?kind=missing_tool&from=-1d&tool=jane%40example.com",
			undefined,
			agent,
		);
		expect(listed.status).toBe(200);
		const recorded = await p.settled();
		expect(recorded.map(({ call }) => call.tool)).toEqual(["project", "listAgentGaps"]);
		expect(recorded[1]).toEqual({
			project: "test",
			call: {
				at: Date.parse("2026-10-21T12:00:00Z"),
				tool: "listAgentGaps",
				via: "api",
				outcome: "ok",
				code: null,
				status: 200,
				ms: expect.any(Number),
				bytes: JSON.stringify(listed.body).length,
				credential: id,
				template: "agent",
				auth: "token",
				client: null,
				client_version: null,
				user_agent: null,
				protocol: null,
				arg_keys: ["kind", "from", "tool"],
			},
		});
		// Never a value, nor the token.
		const text = JSON.stringify(recorded);
		for (const value of ["missing_tool", "-1d", "jane", agent]) expect(text).not.toContain(value);
	});

	it("says why it was refused or failed, by the API's code", async () => {
		const engine = {
			run: async () => {
				throw new Error("R2 SQL is down");
			},
		};
		const p = recording({ engine });
		const narrow = await p.issue(["query:read"]);
		const refused = await p.call("GET", "/v0/agent_gaps", undefined, narrow);
		expect(refused.status).toBe(403);
		const failed = await p.call(
			"POST",
			"/v0/query",
			{ kind: "trend", series: [{ event: "$pageview" }], window: { from: "-7d" } },
			narrow,
		);
		expect(failed.status).toBeGreaterThanOrEqual(500);
		const recorded = await p.settled();
		expect(recorded.map(({ call }) => [call.tool, call.outcome, call.status, call.code])).toEqual([
			["listAgentGaps", "error", 403, refused.body.code],
			["query", "error", failed.status, failed.body.code],
		]);
		expect(recorded[0]?.call.bytes).toBe(JSON.stringify(refused.body).length);
	});

	it("names its JSON body's top-level fields after its query's, never a value", async () => {
		const p = recording();
		const agent = await p.issue(["agent"]);
		const kept = await p.call("POST", "/v0/agent_gaps?project=test", GAP, agent);
		expect(kept.status).toBe(201);
		const odd = await p.call(
			"POST",
			"/v0/agent_gaps",
			{ ...GAP, "jane@example.com": "secret value", nested: { deep: "x" } },
			agent,
		);
		expect(odd.status).toBe(400);
		const recorded = await p.settled();
		expect(recorded.map(({ call }) => call.arg_keys)).toEqual([
			["project", "kind", "goal", "tried", "problem"],
			["kind", "goal", "tried", "problem", "nested", "[redacted]"],
		]);
		const text = JSON.stringify(recorded);
		for (const value of ["Stripe", "missing_tool", "jane", "secret value", "deep"])
			expect(text).not.toContain(value);
	});

	it("is a full-access token's too where the project asks, never ADMIN_TOKEN's", async () => {
		const p = recording({ id: "owners" });
		const full = await p.issue(["*"], true);
		expect((await p.call("GET", "/v0", undefined, full)).status).toBe(200);
		const on = await p.call(
			"PATCH",
			"/v0/project/settings",
			{ agent_calls: { full_access: true } },
			full,
		);
		expect(on.status).toBe(200);
		expect(on.body.agent_calls).toEqual({ full_access: true, failures_to_tell: 1 });
		expect((await p.call("GET", "/v0", undefined, full)).status).toBe(200);
		expect((await p.call("GET", "/v0", undefined, ADMIN)).status).toBe(200);
		const recorded = await p.settled();
		// The token's, by its id; ADMIN_TOKEN's never.
		expect(recorded.map(({ call }) => [call.tool, call.via, call.credential === "admin"])).toEqual([
			["project", "api", false],
		]);
		// Each setting replaces its own; off again, none.
		const threshold = await p.call(
			"PATCH",
			"/v0/project/settings",
			{ agent_calls: { failures_to_tell: 3 } },
			full,
		);
		expect(threshold.body.agent_calls).toEqual({ full_access: true, failures_to_tell: 3 });
		await p.call("PATCH", "/v0/project/settings", { agent_calls: { full_access: false } }, full);
		const before = (await p.settled()).length;
		expect((await p.call("GET", "/v0", undefined, full)).status).toBe(200);
		expect((await p.settled()).length).toBe(before);
	});

	it("is set with full access: a limited credential may not change `agent_calls`", async () => {
		const p = recording({ id: "limits" });
		const limited = await p.issue(["agent", "project:write"]);
		const refused = await p.call(
			"PATCH",
			"/v0/project/settings",
			{ agent_calls: { full_access: false } },
			limited,
		);
		expect(refused.status).toBe(403);
		expect(refused.body).toMatchObject({ code: "agent_no_limits", attr: "agent_calls" });
		const invalid = await p.call("PATCH", "/v0/project/settings", {
			agent_calls: { failures_to_tell: 0 },
		});
		expect(invalid.status).toBe(400);
		expect((await p.call("GET", "/v0/project/settings")).body.agent_calls).toEqual({
			full_access: false,
			failures_to_tell: 1,
		});
	});

	it("is not a full-access token's, ADMIN_TOKEN's, or an unauthenticated one's", async () => {
		const p = recording();
		const full = await p.issue(["*"], true);
		expect((await p.call("GET", "/v0", undefined, full)).status).toBe(200);
		expect((await p.call("GET", "/v0", undefined, ADMIN)).status).toBe(200);
		expect((await p.call("GET", "/v0", undefined, "phx_not_a_token")).status).toBe(401);
		expect((await p.call("GET", "/v0/openapi.json")).status).toBe(200);
		expect(await p.settled()).toEqual([]);
	});

	it("is never one asked in-process, with the caller or `via` the MCP server gives", async () => {
		const recorded: AgentCall[] = [];
		const p = libraryProject(nodeSql());
		const agent = await p.issue(["agent"]);
		const ask = (options: Parameters<typeof handleApi>[2]) =>
			handleApi(
				new Request("https://example.com/v0/agent_gaps", {
					headers: { authorization: `Bearer ${agent}` },
				}),
				{ ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" },
				{
					tokens: undefined,
					library: p.library,
					...options,
					agentCalls: (_, call) => recorded.push(call),
				},
			);
		const caller = {
			id: "oauth:jane",
			label: "Jane",
			scopes: ["activity_log:read" as const],
			template: "agent",
			limited: true,
		};
		for (const asked of [{ caller }, { caller, via: { via: "mcp" as const } }]) {
			const answered = await ask(asked);
			expect(answered?.status).toBe(200);
			// Its answer sent, where a record would be made.
			await answered?.text();
		}
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(recorded).toEqual([]);
	});

	it("is recorded by PostHog's paths as by `/v0`'s: posthog-cli's call, its operation and every field the same", async () => {
		const p = recording({ issues: memoryIssueStore() });
		const agent = await p.issue(["agent"]);
		// As posthog-cli asks: PostHog's path, under `/posthog` or not, its key behind `phx_`.
		const made = await p.call(
			"POST",
			"/api/environments/7/error_tracking/releases/",
			{ hash_id: "cli-hash", version: "1.0.0", project: "web" },
			`phx_${agent}`,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const cli = await p.call(
			"GET",
			"/posthog/api/projects/7/error_tracking/releases?limit=5",
			undefined,
			`phx_${agent}`,
		);
		expect(cli.status, JSON.stringify(cli.body)).toBe(200);
		const own = await p.call("GET", "/v0/error_tracking/releases?limit=5", undefined, agent);
		expect(own.body).toEqual(cli.body);
		// One no token of the deployment's asked: no call of anyone's.
		const stranger = await p.call(
			"GET",
			"/api/projects/7/error_tracking/releases",
			undefined,
			"phx_not_a_token",
		);
		expect(stranger.status).toBe(401);
		const recorded = await p.settled();
		expect(
			recorded.map(({ call }) => [call.tool, call.via, call.status, call.template, call.arg_keys]),
		).toEqual([
			["createRelease", "api", 201, "agent", ["hash_id", "version", "project"]],
			["listReleases", "api", 200, "agent", ["limit"]],
			["listReleases", "api", 200, "agent", ["limit"]],
		]);
		expect({ ...recorded[1]?.call, ms: 0 }).toEqual({ ...recorded[2]?.call, ms: 0 });
		// Never a value, nor the token.
		const text = JSON.stringify(recorded);
		for (const value of ["cli-hash", "1.0.0", "web", agent]) expect(text).not.toContain(value);
	});

	it("is asked of the API's paths, PostHog's among them, and of no other: what a deployment hands its recorder for", async () => {
		const answered = async (path: string) =>
			(await handleApi(
				new Request(`https://example.com${path}`),
				{ ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" },
				{},
			)) !== null;
		const theApis = [
			"/v0",
			"/v0/",
			"/v0/agent_gaps",
			"/v0/flags/local",
			"/v0/no/such/path",
			"/api/projects/7/error_tracking/symbol_sets",
			"/api/projects/7/error_tracking/symbol_sets/bulk_start_upload/",
			"/api/environments/7/error_tracking/releases/hash/cli-hash/",
			"/posthog/api/projects/@current/error_tracking/stack_frames/batch_get",
			"/posthog/api/environments/7/error_tracking/releases",
			"/posthog/flags/definitions",
			"/posthog/flags/definitions/",
			"/posthog/api/environments/@current/llm_prompts",
			"/posthog/api/environments/@current/llm_prompts/name/welcome/",
		];
		// Ingest's, the MCP server's and the rest of PostHog's API, which other parts answer or none does.
		const others = [
			"/",
			"/v0x",
			"/flags",
			"/posthog/flags",
			"/flags/definitions",
			"/i/v0/e/",
			"/posthog/i/v0/e/",
			"/posthog/batch",
			"/mcp",
			"/api/projects/7/feature_flags",
			"/api/projects/7/error_tracking/issues",
			"/posthog/api/projects/7/insights",
			"/posthog/api/environments/7/llm_prompts",
		];
		for (const path of theApis) {
			expect([path, isApiPath(path), await answered(path)]).toEqual([path, true, true]);
		}
		for (const path of others) {
			expect([path, isApiPath(path), await answered(path)]).toEqual([path, false, false]);
		}
	});

	it("is not a server's poll of its feeds, which are no operation: the flags', PostHog's definitions and its prompts", async () => {
		const p = recording({ env: { PROJECT_TOKEN: "phc_test" } });
		// What a server's SDK is given: PostHog's local evaluation preset, and the prompts' read.
		const server = await p.issue(["local_evaluation", "llm_prompt:read"]);
		for (const path of [
			"/posthog/flags/definitions?token=phc_test",
			"/v0/flags/local?token=phc_test",
			"/posthog/api/environments/@current/llm_prompts/?token=phc_test",
		]) {
			const polled = await p.call("GET", path, undefined, server);
			expect([path, polled.status]).toEqual([path, 200]);
		}
		// Its own request to an operation is recorded, as any limited credential's is.
		expect((await p.call("GET", "/v0", undefined, server)).status).toBe(200);
		expect((await p.settled()).map(({ call }) => call.tool)).toEqual(["project"]);
	});
});
