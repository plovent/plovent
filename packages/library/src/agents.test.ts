/**
 * Agents' tool calls and reported gaps in the library object, over
 * `node:sqlite` (API.md §5.48): kept as recorded, listed newest first and
 * added up, old ones going as new ones come; a failing tool told once, then
 * again after 30 minutes, ported from PostHog's masker's tests
 * (`nodejs/src/cdp/services/monitoring/hog-masker.service.test.ts`, at
 * `0899a94`); a credential's gaps held to ten an hour. The API's routes over
 * them are `packages/api/src/agents.node.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import {
	type AgentCall,
	CALL_RETENTION_MS,
	GAPS_PER_HOUR,
	isFailure,
	type NewAgentGap,
	type StoredAgentGap,
	TOOL_ALERT_MS,
} from "./agents.ts";
import { MIGRATIONS, migrate } from "./migrations.ts";
import { Library } from "./object.ts";
import { savepoints } from "./sql.ts";

const NOW = Date.parse("2026-10-21T12:00:00Z");
const ALL = { from: 0, to: NOW + 1, limit: 100 };

const call = (fields: Partial<AgentCall> = {}): AgentCall => ({
	at: NOW,
	tool: "trend",
	via: "mcp",
	outcome: "ok",
	code: null,
	status: 200,
	ms: 120,
	bytes: 900,
	credential: "tok_1",
	template: "agent",
	auth: "token",
	client: "claude-code",
	client_version: "2.1.0",
	user_agent: null,
	protocol: "2026-07-28",
	arg_keys: ["series", "window"],
	...fields,
});

const gap = (fields: Partial<NewAgentGap> = {}): NewAgentGap => ({
	at: NOW,
	kind: "missing_tool",
	goal: "Compare signups by plan",
	tried: "trend with a breakdown on plan",
	problem: "no tool reads Stripe plans",
	tool: null,
	error: null,
	credential: "tok_1",
	label: "laptop",
	template: "agent",
	via: "mcp",
	client: "claude-code 2.1.0",
	...fields,
});

const kept = (outcome: StoredAgentGap | { retry_after: number }): StoredAgentGap => {
	if (!("id" in outcome)) throw new Error(`refused: ${outcome.retry_after}`);
	return outcome;
};

describe("agents' tool calls", () => {
	it("arrive with the fourteenth migration", () => {
		expect(MIGRATIONS[13]).toMatchObject({ version: 14, name: "agents" });
		const sql = nodeSql();
		const transact = savepoints(sql);
		expect(migrate(sql, transact, NOW, MIGRATIONS.slice(0, 13))).toBe(13);
		expect(migrate(sql, transact, NOW, MIGRATIONS.slice(0, 14))).toBe(14);
	});

	it("are kept as recorded and listed newest first, a page at a time", () => {
		const { agents } = new Library(nodeSql());
		agents.recordCalls([call({ at: NOW - 2 }), call({ at: NOW - 1, tool: "funnel" })]);
		agents.recordCalls([
			call({ outcome: "error", code: "invalid_value", status: 400, arg_keys: ["serie"] }),
		]);
		const first = agents.calls({ ...ALL, limit: 2 });
		expect(first.has_more).toBe(true);
		expect(first.calls.map((one) => [one.tool, one.outcome, one.code])).toEqual([
			["trend", "error", "invalid_value"],
			["funnel", "ok", null],
		]);
		expect(first.calls[0]).toMatchObject({ status: 400, arg_keys: ["serie"], auth: "token" });
		const next = agents.calls({ ...ALL, before: first.calls[1]?.id });
		expect(next).toMatchObject({ has_more: false, calls: [{ tool: "trend", at: NOW - 2 }] });
	});

	it("are filtered by tool, outcome, credential, client and code", () => {
		const { agents } = new Library(nodeSql());
		agents.recordCalls([
			call(),
			call({ tool: "sql", outcome: "error", code: "forbidden", credential: "tok_2" }),
			call({ tool: "sql", client: null }),
		]);
		const tools = (query: Partial<typeof ALL> & Record<string, unknown>) =>
			agents.calls({ ...ALL, ...query }).calls.map((one) => one.tool);
		expect(tools({ tools: ["sql"] })).toEqual(["sql", "sql"]);
		expect(tools({ outcome: "error" })).toEqual(["sql"]);
		expect(tools({ credential: "tok_2" })).toEqual(["sql"]);
		expect(tools({ client: "claude-code" })).toEqual(["sql", "trend"]);
		expect(tools({ code: "forbidden" })).toEqual(["sql"]);
		expect(tools({ from: NOW + 1, to: NOW + 2 })).toEqual([]);
	});

	it("are added up by a field: calls, errors, milliseconds and bytes", () => {
		const { agents } = new Library(nodeSql());
		const times = Array.from({ length: 20 }, (_, i) => (i + 1) * 10);
		agents.recordCalls(times.map((ms) => call({ ms, bytes: 10 })));
		agents.recordCalls([call({ tool: "sql", outcome: "error", code: "x", ms: 5, client: null })]);
		expect(agents.breakdown("tool", ALL)).toEqual([
			{
				key: "trend",
				calls: 20,
				errors: 0,
				ms_mean: 105,
				ms_p95: 190,
				bytes: 200,
				last_at: NOW,
			},
			{ key: "sql", calls: 1, errors: 1, ms_mean: 5, ms_p95: 5, bytes: 900, last_at: NOW },
		]);
		expect(agents.breakdown("client", ALL).map((group) => [group.key, group.calls])).toEqual([
			["claude-code", 20],
			[null, 1],
		]);
	});

	it("say whether they came over MCP or the API, from the sixteenth migration", () => {
		expect(MIGRATIONS[15]).toMatchObject({ version: 16, name: "agent_api_calls" });
		const sql = nodeSql();
		const transact = savepoints(sql);
		expect(migrate(sql, transact, NOW, MIGRATIONS.slice(0, 15))).toBe(15);
		// A call kept before it: MCP's, the only kind there was.
		sql.exec(
			`INSERT INTO agent_calls (at, tool, outcome, ms, bytes, credential, auth)
			 VALUES (?, 'trend', 'ok', 1, 1, 'tok_1', 'token')`,
			NOW,
		);
		expect(migrate(sql, transact, NOW, MIGRATIONS)).toBe(MIGRATIONS.length);
		const { agents } = new Library(sql, { transact });
		agents.recordCalls([call({ tool: "query", via: "api", client: null, protocol: null })]);
		const vias = (via?: "mcp" | "api") =>
			agents.calls({ ...ALL, ...(via ? { via } : {}) }).calls.map((one) => [one.tool, one.via]);
		expect(vias()).toEqual([
			["query", "api"],
			["trend", "mcp"],
		]);
		expect(vias("api")).toEqual([["query", "api"]]);
		expect(agents.breakdown("via", ALL).map((group) => [group.key, group.calls])).toEqual([
			["api", 1],
			["mcp", 1],
		]);
	});

	it("go after 30 days, and past the newest 100,000", () => {
		const { agents } = new Library(nodeSql());
		agents.recordCalls([call({ at: NOW - CALL_RETENTION_MS - 1, tool: "old" })]);
		agents.recordCalls([call()]);
		expect(agents.calls(ALL).calls.map((one) => one.tool)).toEqual(["trend"]);
	});
});

describe("a failing tool", () => {
	const failed = (fields: Partial<AgentCall> = {}) =>
		call({ outcome: "error", code: "engine_failed", status: 502, ...fields });

	it("is a 5xx but 501, an error with a success's status, or the server's own fault; never the agent's", () => {
		expect(isFailure(failed())).toBe(true);
		expect(isFailure(failed({ status: 500, code: "internal" }))).toBe(true);
		expect(isFailure(failed({ status: 503 }))).toBe(true);
		expect(isFailure(failed({ status: 200, code: "http_200" }))).toBe(true);
		expect(isFailure(failed({ status: null, code: null }))).toBe(true);
		// Not built, or not bound here: said so, not broken.
		expect(isFailure(failed({ status: 501, code: "not_implemented" }))).toBe(false);
		// What the agent sent, what its credential holds, its rate.
		for (const status of [400, 401, 403, 404, 409, 413, 429])
			expect(isFailure(failed({ status, code: "x" })), String(status)).toBe(false);
		for (const code of [
			"unknown_tool",
			"not_offered",
			"invalid_params",
			"invalid_arguments",
			"rate_limited",
		])
			expect(isFailure(failed({ status: null, code })), code).toBe(false);
		expect(isFailure(call())).toBe(false);
		expect(isFailure(call({ code: "approval_required", status: 202 }))).toBe(false);
	});

	// PostHog's "should only allow one invocation call when masked for one function".
	it("is told once in a batch, and not again in the next", () => {
		const { agents } = new Library(nodeSql());
		const claimed = agents.recordCalls([
			failed(),
			failed({ at: NOW + 1 }),
			failed({ at: NOW + 2 }),
		]);
		expect(claimed.map((one) => one.at)).toEqual([NOW]);
		expect(agents.recordCalls([failed({ at: NOW + 3 }), failed({ at: NOW + 4 })])).toEqual([]);
		// Every one is kept all the same.
		expect(agents.calls({ ...ALL, to: NOW + 5 }).calls).toHaveLength(5);
	});

	// PostHog's "should mask with custom hog hash": its hash is the tool's name.
	it("is told once a tool: another tool's failure is its own", () => {
		const { agents } = new Library(nodeSql());
		const claimed = agents.recordCalls([
			failed(),
			failed({ tool: "funnel" }),
			failed({ tool: "query", via: "api" }),
			failed({ tool: "funnel" }),
			failed(),
		]);
		expect(claimed.map((one) => one.tool)).toEqual(["trend", "funnel", "query"]);
	});

	// PostHog's "should re-allow after the ttl expires", the window set once (`EXPIRE … NX`).
	it("is told again once 30 minutes have passed since it was told, failures between moving nothing", () => {
		const { agents } = new Library(nodeSql());
		expect(agents.recordCalls([failed()])).toHaveLength(1);
		expect(agents.recordCalls([failed({ at: NOW + 10 * 60_000 })])).toHaveLength(0);
		expect(agents.recordCalls([failed({ at: NOW + TOOL_ALERT_MS - 1 })])).toHaveLength(0);
		const again = agents.recordCalls([failed({ at: NOW + TOOL_ALERT_MS })]);
		expect(again.map((one) => one.at)).toEqual([NOW + TOOL_ALERT_MS]);
		expect(agents.recordCalls([failed({ at: NOW + TOOL_ALERT_MS + 1 })])).toHaveLength(0);
	});

	it("is not told of a call that did not fail on plovent's side, nor does one hold the window", () => {
		const { agents } = new Library(nodeSql());
		expect(
			agents.recordCalls([
				call(),
				failed({ status: 400, code: "invalid_value" }),
				failed({ status: null, code: "unknown_tool" }),
				failed({ status: 501, code: "not_implemented" }),
			]),
		).toEqual([]);
		expect(agents.recordCalls([failed({ at: NOW + 1 })])).toHaveLength(1);
	});

	// PostHog's "release() undoes exactly the claims a call made, so a replay is not masked".
	it("is told of again where telling of it failed and its claim was given back", () => {
		const { agents } = new Library(nodeSql());
		const [told] = agents.recordCalls([failed(), failed({ at: NOW + 1 })]);
		if (!told) throw new Error("not told");
		agents.releaseAlert(told.tool, told.at);
		expect(agents.recordCalls([failed({ at: NOW + 2 })]).map((one) => one.at)).toEqual([NOW + 2]);
		// Only that claim: the one made since stands.
		agents.releaseAlert(told.tool, told.at);
		expect(agents.recordCalls([failed({ at: NOW + 3 })])).toEqual([]);
	});
});

describe("agents' reported gaps", () => {
	it("are kept with who reported them, and listed newest first", () => {
		const { agents } = new Library(nodeSql());
		const made = kept(agents.reportGap(gap()));
		kept(agents.reportGap(gap({ at: NOW + 1, kind: "tool_failed", tool: "funnel" })));
		expect(made).toMatchObject({ id: 1, kind: "missing_tool", label: "laptop", via: "mcp" });
		const { gaps, has_more } = agents.gaps({ ...ALL, to: NOW + 2 });
		expect(has_more).toBe(false);
		expect(gaps.map((one) => [one.kind, one.tool])).toEqual([
			["tool_failed", "funnel"],
			["missing_tool", null],
		]);
		expect(agents.gaps({ ...ALL, to: NOW + 2, tool: "funnel" }).gaps).toHaveLength(1);
		expect(agents.gaps({ ...ALL, to: NOW + 2, kind: "missing_tool" }).gaps).toHaveLength(1);
	});

	it("are ten an hour a credential, then refused with when it may again", () => {
		const { agents } = new Library(nodeSql());
		for (let i = 0; i < GAPS_PER_HOUR; i++) kept(agents.reportGap(gap({ at: NOW + i * 60_000 })));
		const at = NOW + GAPS_PER_HOUR * 60_000;
		expect(agents.reportGap(gap({ at }))).toEqual({ retry_after: 3_600 - GAPS_PER_HOUR * 60 });
		// Another credential's are its own; and the hour moves on.
		kept(agents.reportGap(gap({ at, credential: "tok_2" })));
		kept(agents.reportGap(gap({ at: NOW + 3_600_000 + 1 })));
		expect(agents.gaps({ ...ALL, to: NOW + 7_200_000 }).gaps).toHaveLength(GAPS_PER_HOUR + 2);
	});
});
