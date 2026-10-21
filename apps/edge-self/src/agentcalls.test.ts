/**
 * Where the deployment keeps each tool call's record (API.md §5.48): the
 * project's library object, and nothing else the Worker binds — not the
 * events' streams, nor the usage object that counts a project's day against
 * its quota — one recorder an isolate.
 */

import type { AgentCall } from "@plovent/api";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../../packages/destinations/src/sql.fixture.ts";
import { LibraryDO, objectLibrary, savepoints } from "../../../packages/library/src/index.ts";
import { agentCallsOf } from "./agentcalls.ts";

const NOW = Date.parse("2026-10-21T12:00:00Z");

const call = (tool: string): AgentCall => ({
	at: NOW,
	tool,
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
});
