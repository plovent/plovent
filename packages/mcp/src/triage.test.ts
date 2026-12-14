/**
 * Variant triage at the MCP endpoint (API.md §5.57, §9): `rank_variants`
 * plans a panel and takes its votes, a write of `experiment:write` that
 * changes no flag; `slots` reads a ranking by its `id` and the project's
 * predictor with `view: "calibration"`, read-only as it was.
 */

import { type ApiEnv, type ApiOptions, handleApi, MemoryTokenStore } from "@plovent/api";
import { describe, expect, it } from "vitest";
import { checksHashOf } from "../../api/src/slotlaunch.ts";
import { MemoryFlagStore, schemaHash } from "../../flags/src/index.ts";
import { handleMcp, MODERN } from "./index.ts";
import { tools } from "./tools.ts";

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };

type Json = Record<string, unknown>;

const tool = (name: string) => {
	const found = tools().find((one) => one.name === name);
	if (!found) throw new Error(`no tool ${name}`);
	return found;
};

const SCHEMA = { type: "object", properties: { headline: { type: "string" } } };

function setup() {
	const flags = new MemoryFlagStore();
	const options: ApiOptions = { tokens: new MemoryTokenStore(), flags, now: () => Date.now() };
	const api: Parameters<typeof handleMcp>[1]["api"] = async (request, caller, via) =>
		(await handleApi(request, ENV, {
			...options,
			...(caller ? { caller } : {}),
			...(via ? { via } : {}),
		})) ?? new Response(null, { status: 404 });
	const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
		const response = (await api(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
		)) as Response;
		return { status: response.status, body: (await response.json()) as Json };
	};
	const tools = async (token: string, name: string, args: Json) => {
		const response = await handleMcp(
			new Request("https://example.com/v0/mcp", {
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
					params: {
						_meta: {
							"io.modelcontextprotocol/protocolVersion": MODERN,
							"io.modelcontextprotocol/clientCapabilities": {},
						},
						name,
						arguments: args,
					},
				}),
			}),
			{ api },
		);
		return ((await response.json()) as { result: Json }).result;
	};
	return { flags, call, tools };
}

describe("rank_variants and slots", () => {
	it("are an experiment write that changes no flag, and a read, folded by action and view", () => {
		const rank = tool("rank_variants");
		expect(rank).toMatchObject({
			scopes: ["experiment:write"],
			feature: "flags",
			writes: true,
			destructive: false,
			idempotent: false,
		});
		expect((rank.inputSchema.properties as Json).action).toMatchObject({ enum: ["plan", "vote"] });
		expect(rank.request({ key: "hero", votes_per_pair: 12 })).toEqual({
			method: "POST",
			path: "/v0/slots/hero/rankings",
			body: { votes_per_pair: 12 },
		});
		expect(rank.request({ id: "rk_1", votes: [{ trial: "t1", choice: "first" }] })).toEqual({
			method: "POST",
			path: "/v0/slots/rankings/rk_1/votes",
			body: { votes: [{ trial: "t1", choice: "first" }] },
		});
		expect(rank.request({ action: "vote", key: "hero", id: "rk_1", votes: [] })).toEqual({
			refused: expect.stringMatching(/takes no `key`/u),
		});
		expect(rank.request({ action: "plan" })).toEqual({
			refused: expect.stringMatching(/needs `key`/u),
		});
		const slots = tool("slots");
		expect(slots).toMatchObject({ scopes: ["experiment:read"], feature: "flags" });
		expect(slots.writes).toBeUndefined();
		expect(slots.request({})).toEqual({ method: "GET", path: "/v0/slots", query: [] });
		expect(slots.request({ key: "hero" })).toEqual({
			method: "GET",
			path: "/v0/slots/hero",
			query: [],
		});
		expect(slots.request({ id: "rk_1" })).toEqual({
			method: "GET",
			path: "/v0/slots/rankings/rk_1",
			query: [],
		});
		expect(slots.request({ view: "calibration" })).toEqual({
			method: "GET",
			path: "/v0/slots/rankings",
			query: [],
		});
	});

	it("plans, takes votes and reads a ranking and the predictor, end to end", async () => {
		const p = setup();
		const schema_hash = schemaHash(SCHEMA);
		const uploaded = await p.call("POST", "/v0/slots/catalogue", {
			format: 1,
			build_id: "b",
			release: { name: "site", version: "1" },
			slots: [
				{
					key: "hero",
					version: 1,
					schema: SCHEMA,
					schema_hash,
					locked: [],
					migrate: false,
					file: null,
					line: null,
					routes: ["/"],
				},
			],
			routes: { "/": ["hero"] },
		});
		expect(uploaded.status, JSON.stringify(uploaded.body)).toBe(200);
		const made = await p.call("POST", "/v0/experiments", {
			name: "Hero",
			type: "slot",
			slot: "hero",
			feature_flag_key: "hero",
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "bold", rollout_percentage: 50, props: { headline: "Bold" }, checks: "chk_1" },
			],
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const value = ((await p.call("GET", "/v0/slots/hero")).body.variants as Json[])[0]
			?.value as Json;
		await p.flags.slotChecks({
			op: "put",
			record: {
				id: "chk_1",
				slot: "hero",
				v: 1,
				schema: value.schema as string,
				props_hash: checksHashOf(value),
				flag: "hero",
				experiment_id: made.body.id as number,
				variant: "bold",
				page: null,
				status: "pass",
				checks: [],
				screenshots: (["control", "variant"] as const).map((arm, i) => ({
					viewport: "desktop" as const,
					arm,
					variant: arm === "variant" ? "bold" : null,
					key: null,
					url: `/v0/slots/screenshots/${String(i).repeat(64)}.png`,
					alt: null,
					source: "plovent" as const,
				})),
				rationale: null,
				evidence_ids: [],
				rendered: true,
				at: 0,
				by: "x",
			},
		});
		const agent = (
			await p.call("POST", "/v0/tokens", {
				label: "agent",
				scopes: ["experiment:read", "experiment:write"],
			})
		).body.token as string;
		const planned = await p.tools(agent, "rank_variants", { key: "hero" });
		expect(planned.isError, JSON.stringify(planned)).toBe(false);
		const plan = planned.structuredContent as Json;
		expect(plan).toMatchObject({ status: "collecting", needed: 8 });
		const trials = plan.trials as { trial: string; order: string }[];
		const voted = await p.tools(agent, "rank_variants", {
			id: plan.id,
			votes: trials.map((one) => ({
				trial: one.trial,
				choice: one.order === "variant_first" ? "first" : "second",
			})),
		});
		expect(voted.isError, JSON.stringify(voted)).toBe(false);
		expect(voted.structuredContent).toMatchObject({
			status: "complete",
			entry_order: ["bold"],
			results: [{ variant: "bold", verdict: "likely_better", prior: { lift: 0.05, n: 1.4 } }],
		});
		const read = await p.tools(agent, "slots", { id: plan.id });
		expect(read.structuredContent).toMatchObject({ id: plan.id, status: "complete" });
		const calibration = await p.tools(agent, "slots", { view: "calibration" });
		expect(calibration.structuredContent).toMatchObject({
			predictor: { enabled: true, pending: 1 },
			predictions: [{ variant: "bold", verdict: "likely_better", outcome: null }],
		});
		// A vote refused whole is said with its code, as a write's refusal is.
		const again = await p.tools(agent, "rank_variants", {
			id: plan.id,
			votes: [{ trial: trials[0]?.trial, choice: "cant_tell" }],
		});
		expect(again.isError).toBe(true);
		expect(again.structuredContent).toMatchObject({ refused: { code: "conflict" } });
	});
});
