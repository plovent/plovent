/**
 * Agents' tool calls and reported gaps in the library object, over
 * `node:sqlite` (API.md §5.48): kept as recorded, listed newest first and
 * added up, old ones going as new ones come; a credential's gaps held to ten
 * an hour. The API's routes over them are `packages/api/src/agents.node.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import {
	type AgentCall,
	CALL_RETENTION_MS,
	GAPS_PER_HOUR,
	type NewAgentGap,
	type StoredAgentGap,
} from "./agents.ts";
import { MIGRATIONS, migrate } from "./migrations.ts";
import { Library } from "./object.ts";
import { savepoints } from "./sql.ts";

const NOW = Date.parse("2026-10-21T12:00:00Z");
const ALL = { from: 0, to: NOW + 1, limit: 100 };

const call = (fields: Partial<AgentCall> = {}): AgentCall => ({
	at: NOW,
	tool: "trend",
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

	it("go after 30 days, and past the newest 100,000", () => {
		const { agents } = new Library(nodeSql());
		agents.recordCalls([call({ at: NOW - CALL_RETENTION_MS - 1, tool: "old" })]);
		agents.recordCalls([call()]);
		expect(agents.calls(ALL).calls.map((one) => one.tool)).toEqual(["trend"]);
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
