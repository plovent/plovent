/**
 * MCP's flag and experiment writes (API.md §9, §5.45), on the wire: each a
 * narrow write held to the project's agent policy, its hints honest, and what
 * it writes recorded with the tool, the client and the writer's own words.
 */

import { type ApiEnv, type ApiOptions, handleApi, MemoryTokenStore } from "@plovent/api";
import { describe, expect, it } from "vitest";
import { MemoryFlagStore } from "../../flags/src/index.ts";
import { handleMcp, MODERN, tools } from "./index.ts";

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

function setup(more: Partial<ApiOptions> = {}) {
	const tokens = new MemoryTokenStore();
	let now = NOW;
	const options: ApiOptions = { tokens, now: () => now, flags: new MemoryFlagStore(), ...more };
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
		const { issue, list, tool } = setup();
		const agent = await issue(AGENT_SCOPES, true);
		const tools = await list(agent);
		const hints = (name: string) => tools.find((tool) => tool.name === name)?.annotations as Json;
		expect(hints("create_flag")).toMatchObject({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
		});
		for (const name of ["update_flag", "update_experiment", "revert_change"]) {
			expect(hints(name), name).toMatchObject({
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: true,
			});
		}
		expect(hints("changes")).toMatchObject({ readOnlyHint: true });
		// A writing tool's answer is what it made, or what refused it, its code kept: said by
		// `tool_schema`, as the list says no answer's schema.
		const answerOf = async (name: string) =>
			((await tool(agent, "tool_schema", { name, answer: true })).structuredContent as Json)
				.schema as Json;
		const output = await answerOf("update_flag");
		expect(output.type).toBe("object");
		const either = output.anyOf as Json[];
		expect(either).toHaveLength(2);
		expect(either[1]).toMatchObject({ required: ["refused"] });
		expect(tools.find((one) => one.name === "guardrails")).toBeDefined();
		expect((await answerOf("guardrails")).anyOf).toBeUndefined();
		// A reader is offered none of them.
		const reader = await list(await issue(["feature_flag:read"], false));
		expect(reader.map((tool) => tool.name)).toEqual(expect.arrayContaining(["flags"]));
		expect(reader.map((tool) => tool.name)).not.toContain("update_flag");
		// Nor by the names they had: a reader's call of one is a tool it does not have, a protocol
		// error with no result.
		const refused = await tool(await issue(["feature_flag:read"], false), "set_flag_rollout", {
			key: "x",
			rollout_percentage: 1,
		});
		expect(refused).toBeUndefined();
		// Arguments of the wrong shape, by an old name, are the model's to fix, as by any name.
		const shapeless = await tool(agent, "disable_flag", "oops" as unknown as Json);
		expect(shapeless).toMatchObject({ isError: true });
		expect(JSON.stringify(shapeless)).toContain("`arguments` is an object");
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
		// What moved, by its path, not the flag's filters before and after beside the flag.
		expect((widened.structuredContent as Json).changes).toEqual([
			{ field: "filters.rules[0].rollout_percentage", before: 0, after: 1 },
		]);
		expect((widened.structuredContent as Json).flag).toMatchObject({ key: "checkout-fix" });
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
		// Its code kept where a client reads it, not only in the words (§5.45): the words
		// are the structure, written out, and say when to try again as it does.
		expect(early.structuredContent).toMatchObject({
			refused: {
				status: 429,
				code: "agent_dwell",
				detail: expect.any(String),
				retry_after: 1800,
				retry_at: expect.any(String),
				blockers: [{ code: "agent_dwell", status: 429, approvable: false, retry_after: 1800 }],
			},
		});
		expect(JSON.parse(text)).toEqual(early.structuredContent);
		later(30 * 60_000);
		expect(
			(await tool(agent, "set_flag_rollout", { key: "slow", rollout_percentage: 5 })).isError,
		).toBe(false);
		const skip = await tool(agent, "set_flag_rollout", { key: "slow", rollout_percentage: 50 });
		expect((skip.content as Array<{ text: string }>)[0]?.text).toContain("the next rung is 10%");
	});

	it("say every blocker on a dry run, in the shape the write's refusal has", async () => {
		const { issue, tool } = setup();
		const agent = await issue(AGENT_SCOPES, true);
		await tool(agent, "create_flag", { key: "far" });
		await tool(agent, "set_flag_rollout", { key: "far", rollout_percentage: 1 });
		// From 1%, just widened: past the ceiling, past the next rung, and within the dwell.
		const dry = await tool(agent, "set_flag_rollout", {
			key: "far",
			rollout_percentage: 100,
			dry_run: true,
		});
		expect(dry.isError).toBe(true);
		const said = (dry.structuredContent as Json).refused as Json;
		const codes = (said.blockers as Json[]).map((one) => one.code);
		// What no wait lifts first, then what time does: the first is what it answers with.
		expect(codes).toEqual(["agent_ceiling", "agent_ladder", "agent_dwell"]);
		expect(said).toMatchObject({ status: 403, code: "agent_ceiling" });
		expect((said.blockers as Json[])[2]).toMatchObject({ approvable: false, retry_after: 1800 });
		expect(typeof said.asks_person).toBe("boolean");
		// The write itself: the same blockers, refused or asked of a person, in the same shape.
		const real = await tool(agent, "set_flag_rollout", { key: "far", rollout_percentage: 100 });
		expect(real.isError).toBe(true);
		const written = (real.structuredContent as Json).refused as Json;
		expect(written.code).toBe("agent_ceiling");
		expect((written.blockers as Json[]).map((one) => one.code)).toEqual(codes);
	});

	it("take an experiment's `experiment_id` as its `id`, and a flag's `flag_key` as its `key`", async () => {
		const { issue, tool } = setup();
		const agent = await issue(AGENT_SCOPES, true);
		await tool(agent, "create_flag", { flag_key: "aliased" });
		const read = await tool(agent, "flag", { flag_key: "aliased" });
		expect(read.isError).toBe(false);
		expect(read.structuredContent).toMatchObject({ key: "aliased" });
		const guarded = await tool(agent, "guardrails", { flag_key: "aliased" });
		expect(guarded.isError).toBe(false);
		// Both, differing: which one is meant is not guessed.
		const both = await tool(agent, "flag", { key: "aliased", flag_key: "other" });
		expect(both.isError).toBe(true);
		expect((both.content as Array<{ text: string }>)[0]?.text).toContain("`flag_key` and `key`");
		// Neither: the tool says which it expects.
		const none = await tool(agent, "saved_experiment", {});
		expect((none.content as Array<{ text: string }>)[0]?.text).toContain(
			"`id` (or `experiment_id`)",
		);
	});

	it("link a commit not pushed yet, and refuse a link that claims a URL and is none", async () => {
		const { issue, tool } = setup();
		const agent = await issue(AGENT_SCOPES, true);
		const made = await tool(agent, "create_flag", {
			key: "local",
			links: { change: { commit: "6a10d41", branch: "plovent-analytics", repo: "stash" } },
		});
		expect(made.isError).toBe(false);
		const changes = (await tool(agent, "changes", { principal: "me" })).structuredContent as Json;
		const entry = (changes.entries as Json[]).find((one) => one.item_key === "local") as Json;
		expect(entry.links).toMatchObject({
			change: "git:6a10d41?branch=plovent-analytics&repo=stash",
		});
		const bad = await tool(agent, "create_flag", {
			key: "local-two",
			links: { change: "https://not a url" },
		});
		expect(bad.isError).toBe(true);
		expect((bad.content as Array<{ text: string }>)[0]?.text).toContain("not a URL");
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

describe("an experiment's estimate, before it is made and as it launches (API.md §5.39)", () => {
	const SCOPES = ["experiment:write", "experiment:read", "query:read", "activity_log:read"];
	/** A deployment that asks questions, of an engine that reads no rows: its traffic is none. */
	const asking: Partial<ApiOptions> = {
		engine: { run: async () => ({ rows: [], scanned_bytes: 0, files_scanned: 0 }) },
	};

	it("sizes one from PostHog's inputs, says when it cannot conclude, and goes to a kept one's route by id", async () => {
		const { issue, tool } = setup(asking);
		const agent = await issue(SCOPES, true);
		const sized = await tool(agent, "estimate_experiment", {
			metric_type: "funnel",
			baseline_value: 0.05,
			exposure_rate_per_day: 10,
		});
		expect(sized.isError, JSON.stringify(sized)).toBe(false);
		// 3,314 a variant at 5 a variant a day: 663 days, past 28. A guarded rollout instead.
		expect(sized.structuredContent).toMatchObject({
			estimate: {
				sample_size_per_variant: 3314,
				days: 663,
				recommendation: "guarded_rollout",
			},
		});
		const missing = await tool(agent, "estimate_experiment", { id: 99 });
		expect(missing.isError).toBe(true);
		expect((missing.content as Array<{ text: string }>)[0]?.text).toContain(
			"no experiment with the id 99",
		);
	});

	it("answers a create with its estimate, and a launch's dry run launches nothing", async () => {
		const { issue, tool } = setup(asking);
		const agent = await issue(SCOPES, true);
		const made = await tool(agent, "create_experiment", {
			name: "Pricing page",
			feature_flag_key: "pricing-test",
			metrics: [{ type: "funnel", steps: [{ event: "signup" }] }],
		});
		expect(made.isError, JSON.stringify(made)).toBe(false);
		const experiment = made.structuredContent as Json & { id: number };
		// Nobody eligible here: it cannot be sized, and says so; the experiment is made all the same.
		expect(experiment.estimate).toMatchObject({
			traffic: { source: "pageviews", units: 0 },
			sample_size_per_variant: null,
			recommendation: null,
		});
		expect((experiment.estimate as Json).warning).toMatch(/^Nobody eligible in the last 14 days/);
		const dry = await tool(agent, "launch_experiment", { id: experiment.id, dry_run: true });
		expect(dry.isError, JSON.stringify(dry)).toBe(false);
		expect(dry.structuredContent).toMatchObject({ dry_run: true, status: "running" });
		const read = await tool(agent, "saved_experiment", { id: experiment.id });
		expect(read.structuredContent).toMatchObject({ status: "draft" });
	});
});

describe("the tools' list", () => {
	it("holds every write the agent policy covers, each needing a write scope", () => {
		// `create_annotation` only adds, and `report_gap` changes nothing of the site; the
		// definition writes change only what lists say, and a limited credential's skill is
		// asked of a person by its route (`mcp.test.ts`).
		const outside = new Set([
			"create_annotation",
			"report_gap",
			"describe_event",
			"describe_property",
			"create_skill",
			"publish_skill",
			// An alert watches the project's own numbers; where it sends waits for a person.
			"create_alert",
			"update_alert",
			"delete_alert",
			// A live alert's too, its own held to `agent_writes.live_alerts` by its route (§5.29).
			"create_live_alert",
			// The budget is told past, never refused at: lowered at once, raised by a person.
			"set_budget",
			// A diagnosis changes nothing of the site, held to the project's day's allowance.
			"diagnose_error_issue",
			// A preview link shows a variant to whoever opens it, and changes nothing (§5.46).
			"preview_url",
			// A comment on a change request decides nothing (§5.45).
			"comment_change_request",
			// An image uploaded shows nowhere until a proposal names it, which the policy holds (§5.52).
			"put_asset",
			// The global holdout is a person's to change, refused a limited credential (§5.55).
			"global_holdout",
			// A ranking changes no flag or experiment and holds no launch: it is advisory (§5.57).
			"rank_variants",
			// A muted finding type is still tested; it changes only what the digest tells (§5.58).
			"mute_finding_type",
			// Ad accounts are a person's, `project:write`, refused the agent template (§5.64).
			"ad_accounts",
			// A form is the site's own; what people write in it is read only by name (§5.65).
			"save_form",
			// A campaign link leads to the project's own hosts or those a person listed, by its route (§5.71).
			"save_link",
			// AI visibility's prompts are asked within the owner's cap of prompts and dollars a day (§5.72).
			"ai_visibility_prompts",
		]);
		for (const tool of tools().filter((one) => one.writes && !outside.has(one.name))) {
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
