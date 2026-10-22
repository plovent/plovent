/**
 * The record of each tool call (API.md §5.48), as the MCP server hands it on
 * once a call is answered: a call that answered and one that failed, each with
 * its tool, outcome and code, time, size, credential and client, and its
 * arguments' names, never their values nor the answer; and `report_gap`,
 * which any credential calls, kept, told to the project's internal
 * destinations and read back with `agent_gaps`. That none of the server's
 * own calls to the API is recorded as a REST request too, whatever the API is
 * handed. Then the batches the deployment writes them in.
 */

import { type ApiOptions, type Caller, handleApi, MemoryTokenStore, type Via } from "@plovent/api";
import { describe, expect, it } from "vitest";
import type { InternalEvent } from "../../destinations/src/index.ts";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { LibraryDO, objectLibrary, savepoints } from "../../library/src/index.ts";
import { batchedCalls, type RecordedCall } from "./agentcalls.ts";
import { handleMcp, LEGACY, MODERN } from "./index.ts";

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-10-21T12:00:00Z");
const URL_ = "https://example.com/v0/mcp";
const WINDOW = { from: "2026-10-18", to: "2026-10-20" };
const ROWS = [{ series: 0, kind: 0, bucket: null, idx: null, value: 12 }];

type Json = Record<string, unknown>;

function setup() {
	const sql = nodeSql();
	const object = new LibraryDO(
		{ storage: { sql, transactionSync: savepoints(sql) } } as never,
		{} as never,
	);
	const library = objectLibrary({ getByName: () => object } as never, "test");
	const told: InternalEvent[] = [];
	// REST requests recorded (§5.48): handed to the in-process API too, as a
	// deployment wired wrongly would, so that nothing but `via` keeps them out.
	const rest: RecordedCall[] = [];
	const options: ApiOptions = {
		agentCalls: (project, call) => void rest.push({ project, call }),
		tokens: new MemoryTokenStore(),
		now: () => NOW,
		library,
		engine: { run: async () => ({ rows: ROWS, scanned_bytes: 1234, files_scanned: 3 }) },
		internalEvents: async (_project, event) => {
			told.push(event);
			return [];
		},
	};
	const api = async (request: Request, caller?: Caller, via?: Via) =>
		(await handleApi(
			request,
			{ ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" },
			{ ...options, ...(caller ? { caller } : {}), ...(via ? { via } : {}) },
		)) ?? new Response(null, { status: 404 });
	const recorded: RecordedCall[] = [];
	const mcp = (request: Request) =>
		handleMcp(request, { api, record: (call) => void recorded.push(call) });
	const issue = async (scopes: string[]) => {
		const response = await api(
			new Request("https://example.com/v0/tokens", {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify({ label: "laptop", scopes }),
			}),
		);
		return ((await response.json()) as { token: string }).token;
	};
	return { mcp, api, recorded, rest, told, issue, library };
}

const META = {
	"io.modelcontextprotocol/protocolVersion": MODERN,
	"io.modelcontextprotocol/clientCapabilities": {},
	"io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "2.1.0" },
};

/** A tool call in 2026-07-28's shape, as a client sends it. */
function called(name: string, args: unknown, token = ADMIN, meta: Json = META) {
	return new Request(URL_, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			"user-agent": "claude-cli/2.1.0",
			"mcp-protocol-version": MODERN,
			"mcp-method": "tools/call",
			"mcp-name": name,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { _meta: meta, name, arguments: args },
		}),
	});
}

async function result(response: Response): Promise<{ bytes: number; body: Json }> {
	const bytes = new Uint8Array(await response.arrayBuffer());
	const body = JSON.parse(new TextDecoder().decode(bytes)) as Json;
	return { bytes: bytes.byteLength, body: (body.result ?? body) as Json };
}

describe("each tool call's record", () => {
	it("says what a call that answered was, and how much it answered", async () => {
		const { mcp, recorded } = setup();
		const { bytes, body } = await result(
			await mcp(called("trend", { series: [{ event: "$pageview" }], window: WINDOW })),
		);
		expect(body.isError).toBe(false);
		expect(recorded).toHaveLength(1);
		expect(recorded[0]).toEqual({
			project: "test",
			call: {
				at: expect.any(Number),
				tool: "trend",
				via: "mcp",
				outcome: "ok",
				code: null,
				status: 200,
				ms: expect.any(Number),
				bytes,
				credential: "admin",
				template: "admin",
				auth: "token",
				client: "claude-code",
				client_version: "2.1.0",
				user_agent: "claude-cli/2.1.0",
				protocol: MODERN,
				arg_keys: ["series", "window"],
			},
		});
	});

	it("says why a call failed, in the API's code, and never what it asked or answered", async () => {
		const { mcp, recorded } = setup();
		const { body } = await result(
			await mcp(
				called("trend", {
					series: [{ event: "signed_up", math: "nope" }],
					window: WINDOW,
					"jane@example.com": "x",
				}),
			),
		);
		expect(body.isError).toBe(true);
		expect(recorded[0]?.call).toMatchObject({
			tool: "trend",
			outcome: "error",
			status: 400,
			code: expect.stringMatching(/^[a-z_]+$/),
			arg_keys: ["series", "window", "[redacted]"],
		});
		const text = JSON.stringify(recorded);
		for (const value of ["signed_up", "nope", "2026-10-18", "jane@example.com", "series[0]"])
			expect(text).not.toContain(value);
	});

	it("names a tool there is none of, or one the token is not offered", async () => {
		const { mcp, recorded, issue } = setup();
		await mcp(called("get_more_tools", { want: "stripe" }));
		const narrow = await issue(["query:read"]);
		await mcp(called("agent_calls", {}, narrow));
		expect(recorded.map(({ call }) => [call.tool, call.outcome, call.code, call.status])).toEqual([
			["get_more_tools", "error", "unknown_tool", null],
			["agent_calls", "error", "not_offered", null],
		]);
		expect(recorded[1]?.call).toMatchObject({ template: "custom", credential: /^tok_/ });
	});

	it("keeps a 2025-era call's revision, and no client where the request names none", async () => {
		const { mcp, recorded } = setup();
		const request = called("trend", { series: [{ event: "$pageview" }], window: WINDOW });
		const legacy = new Request(URL_, {
			method: "POST",
			headers: { ...Object.fromEntries(request.headers), "mcp-protocol-version": LEGACY[0] },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "trend", arguments: { series: [], window: WINDOW } },
			}),
		});
		await mcp(legacy);
		expect(recorded[0]?.call).toMatchObject({
			protocol: LEGACY[0],
			client: null,
			client_version: null,
		});
	});

	it("is made of tool calls alone: a list of tools or a skill read leaves none", async () => {
		const { mcp, recorded } = setup();
		const list = new Request(URL_, {
			method: "POST",
			headers: {
				authorization: `Bearer ${ADMIN}`,
				"content-type": "application/json",
				"mcp-protocol-version": MODERN,
				"mcp-method": "tools/list",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/list",
				params: { _meta: META },
			}),
		});
		expect((await mcp(list)).status).toBe(200);
		expect(recorded).toEqual([]);
	});
});

describe("a tool call and the REST requests it makes", () => {
	it("is recorded once, as the tool call: the server's own calls to the API never as REST requests", async () => {
		const { mcp, api, recorded, rest, issue } = setup();
		const agent = await issue(["agent"]);
		rest.length = 0;
		// A tool call, which asks `GET /v0` first and then the tool's route.
		await mcp(called("trend", { series: [{ event: "$pageview" }], window: WINDOW }, agent));
		await mcp(called("event_names", {}, agent));
		// A list of tools, and a skill read: the server's own `GET /v0` and skills' routes.
		const asked = (method: string, params: Json) =>
			new Request(URL_, {
				method: "POST",
				headers: {
					authorization: `Bearer ${agent}`,
					"content-type": "application/json",
					"mcp-protocol-version": MODERN,
					"mcp-method": method,
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { _meta: META, ...params } }),
			});
		expect((await mcp(asked("tools/list", {}))).status).toBe(200);
		expect((await mcp(asked("resources/list", {}))).status).toBe(200);
		expect(recorded.map(({ call }) => [call.tool, call.via])).toEqual([
			["trend", "mcp"],
			["event_names", "mcp"],
		]);
		expect(rest).toEqual([]);
		// The same credential's request from outside is a REST request, recorded as one.
		const outside = await api(
			new Request("https://example.com/v0/events", {
				headers: { authorization: `Bearer ${agent}` },
			}),
		);
		// Recorded once its answer is sent.
		await outside.text();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(rest.map(({ call }) => [call.tool, call.via])).toEqual([["listEvents", "api"]]);
	});
});

describe("report_gap", () => {
	const GAP = {
		kind: "missing_tool",
		goal: "Compare signups by plan",
		tried: "trend broken down by plan",
		problem: "No tool reads Stripe plans",
	};

	it("is offered to any token, keeps the gap with its client, and tells a person", async () => {
		const { mcp, told, issue, recorded } = setup();
		const narrow = await issue(["query:read"]);
		const { body } = await result(await mcp(called("report_gap", GAP, narrow)));
		expect(body.isError).toBe(false);
		expect(body.structuredContent).toMatchObject({
			id: 1,
			detail: expect.stringContaining("carry on"),
		});
		expect(told).toHaveLength(1);
		expect(told[0]?.properties).toMatchObject({
			kind: "missing_tool",
			goal: GAP.goal,
			reported_by: "laptop",
			template: "custom",
			via: "mcp",
			client: "claude-code 2.1.0",
		});
		expect(recorded[0]?.call).toMatchObject({
			tool: "report_gap",
			outcome: "ok",
			status: 201,
			arg_keys: ["kind", "goal", "tried", "problem"],
		});
		// Read back with the activity record's scope, as the agent template holds it.
		const agent = await issue(["agent"]);
		const listed = await result(await mcp(called("agent_gaps", {}, agent)));
		expect(listed.body.structuredContent).toMatchObject({
			gaps: [{ id: 1, ...GAP, via: "mcp", client: "claude-code 2.1.0" }],
		});
		const calls = await result(await mcp(called("agent_calls", { breakdown: "tool" }, agent)));
		expect(calls.body.isError).toBe(false);
	});

	it("is ten an hour a credential, the refusal's code kept where a client reads it", async () => {
		const { mcp, recorded } = setup();
		for (let i = 0; i < 10; i++) await mcp(called("report_gap", GAP));
		const { body } = await result(await mcp(called("report_gap", GAP)));
		expect(body.isError).toBe(true);
		expect(body.structuredContent).toMatchObject({
			refused: { status: 429, code: "rate_limited", retry_after: 3_600 },
		});
		expect(recorded.at(-1)?.call).toMatchObject({ outcome: "error", code: "rate_limited" });
	});
});

describe("the batches calls are written in", () => {
	const call = (tool: string) => ({ project: "p1", call: { tool } }) as unknown as RecordedCall;

	it("writes a project's calls together, within the window, the first request kept alive", async () => {
		const written: Array<[string, string[]]> = [];
		const record = batchedCalls(
			async (project, calls) => void written.push([project, calls.map((one) => one.tool)]),
			{ windowMs: 5 },
		);
		const kept: Promise<unknown>[] = [];
		record(call("trend"), (promise) => kept.push(promise));
		record(call("funnel"), (promise) => kept.push(promise));
		record({ ...call("sql"), project: "p2" }, (promise) => kept.push(promise));
		expect(kept).toHaveLength(2);
		await Promise.all(kept);
		expect(written).toEqual([
			["p1", ["trend", "funnel"]],
			["p2", ["sql"]],
		]);
	});

	it("writes at once when a batch is full, and lets a failed write go", async () => {
		const written: string[][] = [];
		let fail = true;
		const record = batchedCalls(
			async (_project, calls) => {
				if (fail) {
					fail = false;
					throw new Error("object unreachable");
				}
				written.push(calls.map((one) => one.tool));
			},
			{ windowMs: 5, most: 2 },
		);
		const kept: Promise<unknown>[] = [];
		const keep = (promise: Promise<unknown>) => void kept.push(promise);
		record(call("a"), keep);
		record(call("b"), keep);
		record(call("c"), keep);
		await Promise.all(kept);
		// The full batch failed and was let go; the next stands alone.
		expect(written).toEqual([["c"]]);
	});
});
