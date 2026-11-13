/**
 * Where the deployment keeps each tool call's record (API.md §5.48): the
 * project's library object, and nothing else the Worker binds — not the
 * events' streams, nor the usage object that counts a project's day against
 * its quota — one recorder an isolate. A failing tool told once, its claim
 * given back where the telling failed. And which REST requests are
 * recorded: one from the internet, whatever headers it carries, by `/v0`'s
 * paths or PostHog's that the API answers; never one marked as come through
 * an entrypoint, the auth Worker's pages' or a site's, nor ingest's.
 */

import { type AgentCall, handleApi, MemoryTokenStore } from "@plovent/api";
import type { InternalEvent } from "@plovent/destinations";
import { memoryIssueStore } from "@plovent/error-tracking";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../../packages/destinations/src/sql.fixture.ts";
import { LibraryDO, objectLibrary, savepoints } from "../../../packages/library/src/index.ts";
import { agentCallsOf, restCallsOf, throughBinding } from "./agentcalls.ts";

const NOW = Date.parse("2026-10-21T12:00:00Z");

const call = (tool: string): AgentCall => ({
	at: NOW,
	tool,
	via: "mcp",
	outcome: "ok",
	code: null,
	status: 200,
	ms: 10,
	bytes: 100,
	credential: "tok_1",
	template: "agent",
	auth: "token",
	client: null,
	client_version: null,
	user_agent: null,
	protocol: null,
	arg_keys: [],
});

/** A binding a test says must never be reached. */
const untouched = (name: string) =>
	new Proxy(
		{},
		{
			get() {
				throw new Error(`${name} was reached`);
			},
		},
	);

describe("agentCallsOf", () => {
	it("keeps calls in the project's library object, reaching neither events nor usage", async () => {
		const sql = nodeSql();
		const object = new LibraryDO(
			{ storage: { sql, transactionSync: savepoints(sql) } } as never,
			{} as never,
		);
		const named: string[] = [];
		const LIBRARY = {
			getByName: (name: string) => {
				named.push(name);
				return object;
			},
		} as never;
		const env = { LIBRARY, USAGE: untouched("USAGE"), EVENTS: untouched("EVENTS") };
		const record = agentCallsOf(env);
		if (!record) throw new Error("no recorder");
		expect(agentCallsOf(env)).toBe(record);
		const kept: Promise<unknown>[] = [];
		record({ project: "shop", call: call("trend") }, (promise) => kept.push(promise));
		record({ project: "shop", call: call("funnel") }, (promise) => kept.push(promise));
		await Promise.all(kept);
		expect(named).toEqual(["library:shop"]);
		const { calls } = await objectLibrary(LIBRARY, "shop").agentCalls({
			from: 0,
			to: NOW + 1,
			limit: 10,
		});
		expect(calls.map((one) => one.tool)).toEqual(["funnel", "trend"]);
	});

	it("keeps none without the library object", () => {
		expect(agentCallsOf({})).toBeUndefined();
	});

	it("tells a failing tool once, and again where telling failed and gave its claim back", async () => {
		const { LIBRARY } = library();
		const told: InternalEvent[] = [];
		let down = true;
		const record = agentCallsOf({ LIBRARY }, async (_project, event) => {
			if (down) {
				down = false;
				throw new Error("queue down");
			}
			told.push(event);
			return [];
		});
		if (!record) throw new Error("no recorder");
		const failed = (at: number): AgentCall => ({
			...call("trend"),
			at,
			outcome: "error",
			code: "engine_failed",
			status: 502,
		});
		const write = async (calls: AgentCall[]) => {
			const kept: Promise<unknown>[] = [];
			for (const one of calls) record({ project: "shop", call: one }, (p) => kept.push(p));
			await Promise.all(kept);
		};
		// Not told: the queue was down, and the claim given back.
		await write([failed(NOW), failed(NOW + 1)]);
		expect(told).toEqual([]);
		// Told, once, of the first failure after.
		await write([failed(NOW + 2), failed(NOW + 3)]);
		expect(told).toEqual([
			{
				event: "$agent_tool_failed",
				properties: {
					tool: "trend",
					via: "mcp",
					code: "engine_failed",
					status: 502,
					credential: "tok_1",
					template: "agent",
					client: "",
					ms: 10,
					failed_at: new Date(NOW + 2).toISOString(),
				},
				timestamp: new Date(NOW + 2).toISOString(),
			},
		]);
	});

	it("tells a tool told failing that answers again, once, and again where telling failed", async () => {
		const { LIBRARY } = library();
		const told: InternalEvent[] = [];
		let refusing = 0;
		const record = agentCallsOf({ LIBRARY }, async (_project, event) => {
			if (event.event === "$agent_tool_recovered" && refusing > 0) {
				refusing -= 1;
				throw new Error("queue down");
			}
			told.push(event);
			return [];
		});
		if (!record) throw new Error("no recorder");
		const write = async (calls: AgentCall[]) => {
			const kept: Promise<unknown>[] = [];
			for (const one of calls) record({ project: "shop", call: one }, (p) => kept.push(p));
			await Promise.all(kept);
		};
		const failed = {
			...call("trend"),
			outcome: "error",
			code: "engine_failed",
			status: 502,
		} as const;
		await write([failed]);
		refusing = 1;
		// Not told: the queue was down, and the claim given back.
		await write([{ ...call("trend"), at: NOW + 1 }]);
		await write([
			{ ...call("trend"), at: NOW + 2 },
			{ ...call("trend"), at: NOW + 3 },
		]);
		expect(told.map((event) => event.event)).toEqual([
			"$agent_tool_failed",
			"$agent_tool_recovered",
		]);
		expect(told[1]).toEqual({
			event: "$agent_tool_recovered",
			properties: {
				tool: "trend",
				via: "mcp",
				status: 200,
				credential: "tok_1",
				template: "agent",
				client: "",
				ms: 10,
				failing_since: new Date(NOW).toISOString(),
				recovered_at: new Date(NOW + 2).toISOString(),
			},
			timestamp: new Date(NOW + 2).toISOString(),
		});
	});

	it("asks the project's threshold only of a batch holding a failure, and tells none under it", async () => {
		const { LIBRARY } = library();
		const told: InternalEvent[] = [];
		const asked: string[] = [];
		const record = agentCallsOf(
			{ LIBRARY },
			async (_project, event) => void told.push(event),
			async (project) => {
				asked.push(project);
				return 2;
			},
		);
		if (!record) throw new Error("no recorder");
		const write = async (calls: AgentCall[]) => {
			const kept: Promise<unknown>[] = [];
			for (const one of calls) record({ project: "shop", call: one }, (p) => kept.push(p));
			await Promise.all(kept);
		};
		const failed = (at: number): AgentCall => ({
			...call("trend"),
			at,
			outcome: "error",
			code: "engine_failed",
			status: 502,
		});
		await write([call("trend")]);
		expect(asked).toEqual([]);
		await write([failed(NOW + 1)]);
		expect([asked, told]).toEqual([["shop"], []]);
		await write([failed(NOW + 2)]);
		expect(told.map((event) => event.properties.failed_at)).toEqual([
			new Date(NOW + 2).toISOString(),
		]);
	});
});

/** A library object over `node:sqlite`, its namespace, and the project's calls read back. */
function library() {
	const sql = nodeSql();
	const object = new LibraryDO(
		{ storage: { sql, transactionSync: savepoints(sql) } } as never,
		{} as never,
	);
	const LIBRARY = { getByName: () => object } as never;
	const calls = async () =>
		(await objectLibrary(LIBRARY, "test").agentCalls({ from: 0, to: Date.now() + 1, limit: 10 }))
			.calls;
	return { LIBRARY, calls };
}

describe("which REST requests are recorded", () => {
	const ADMIN = "admin-secret-for-tests";

	/** A deployment's API, as the edge asks it for a request from outside. */
	async function deployment() {
		const { LIBRARY, calls } = library();
		const env = { LIBRARY };
		const tokens = new MemoryTokenStore();
		const apiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
		const options = {
			tokens,
			library: objectLibrary(LIBRARY, "test"),
			issues: memoryIssueStore(),
		};
		const made = await handleApi(
			new Request("https://example.com/v0/tokens", {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify({ label: "agent", scopes: ["agent"] }),
			}),
			apiEnv,
			options,
		);
		if (!made) throw new Error("no token");
		const agent = ((await made.json()) as { token: string }).token;
		const ask = async (request: Request) => {
			const kept: Promise<unknown>[] = [];
			const waitUntil = (promise: Promise<unknown>) => void kept.push(promise);
			const response = await handleApi(request, apiEnv, {
				...options,
				waitUntil,
				...restCallsOf(env, request, waitUntil),
			});
			await response?.text();
			// The record, once the answer is sent; then the batch it started.
			await Promise.all(kept);
			await Promise.all(kept);
			return response?.status;
		};
		return { env, agent, ask, calls };
	}

	/** What an outside caller might send to pass as an internal one. */
	const FORGED = {
		"x-plovent-via": "mcp",
		"x-plovent-internal": "1",
		"x-plovent-binding": "AuthPages",
		"cf-worker": "plovent-test-auth.example.workers.dev",
		"cf-connecting-ip": "127.0.0.1",
		"user-agent": "plovent-auth",
	};

	it("records one from the internet, whatever it says of itself", async () => {
		const d = await deployment();
		const request = new Request("https://example.com/v0/agent_gaps?project=test", {
			headers: { authorization: `Bearer ${d.agent}`, ...FORGED },
		});
		expect(await d.ask(request)).toBe(200);
		expect(await d.calls()).toMatchObject([
			{ tool: "listAgentGaps", via: "api", outcome: "ok", user_agent: "plovent-auth" },
		]);
	});

	it("never one come through an entrypoint: the auth Worker's pages', a person's, or a site's", async () => {
		const d = await deployment();
		const request = throughBinding(
			new Request("https://api.internal/v0", { headers: { authorization: `Bearer ${d.agent}` } }),
		);
		expect(restCallsOf(d.env, request, () => {})).toEqual({});
		expect(await d.ask(request)).toBe(200);
		// Nothing sent carries the mark: a copy of the request, headers and all, has none.
		const copy = new Request(request);
		expect(Object.keys(restCallsOf(d.env, copy, () => {}))).toEqual(["agentCalls"]);
		expect(await d.calls()).toEqual([]);
	});

	it("records one by PostHog's paths as by `/v0`'s: posthog-cli's call, as its operation", async () => {
		const d = await deployment();
		// As posthog-cli asks: PostHog's path, its key behind `phx_`.
		const request = new Request(
			"https://example.com/api/projects/7/error_tracking/releases?limit=5",
			{ headers: { authorization: `Bearer phx_${d.agent}`, "user-agent": "posthog-cli/0.5.0" } },
		);
		expect(Object.keys(restCallsOf(d.env, request, () => {}))).toEqual(["agentCalls"]);
		expect(await d.ask(request)).toBe(200);
		expect(await d.calls()).toMatchObject([
			{
				tool: "listReleases",
				via: "api",
				outcome: "ok",
				status: 200,
				template: "agent",
				user_agent: "posthog-cli/0.5.0",
				arg_keys: ["limit"],
			},
		]);
	});

	it("is handed a recorder for the API's paths alone, PostHog's among them: none for ingest's", async () => {
		const d = await deployment();
		const handed = (path: string) =>
			Object.keys(restCallsOf(d.env, new Request(`https://example.com${path}`), () => {}));
		for (const path of [
			"/v0",
			"/v0/agent_gaps?project=test",
			"/api/projects/7/error_tracking/symbol_sets/bulk_start_upload",
			"/api/environments/7/error_tracking/releases/hash/cli-hash/",
			"/posthog/api/projects/7/error_tracking/stack_frames/batch_get",
			"/posthog/flags/definitions?token=phc_test",
			"/posthog/api/environments/@current/llm_prompts/name/welcome/",
		]) {
			expect([path, handed(path)]).toEqual([path, ["agentCalls"]]);
		}
		for (const path of [
			"/",
			"/i/v0/e/",
			"/posthog/i/v0/e/",
			"/flags?v=2",
			"/posthog/flags",
			"/posthog/batch",
			"/mcp",
			"/api/projects/7/feature_flags",
			"/api/projects/7/error_tracking/issues",
		]) {
			expect([path, handed(path)]).toEqual([path, []]);
		}
	});

	it("none without the library object", () => {
		expect(restCallsOf({}, new Request("https://example.com/v0"), () => {})).toEqual({});
	});
});
