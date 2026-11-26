// Change requests (API.md §5.45; research/agent-writes-design-2026-10-08.md
// §8): what the agent policy refuses an agent, asked of a person instead. An
// escalation path, not a gate: a change within an agent's limits never waits,
// and what no person may lift stands.

import { BANDIT_PRINCIPAL, MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import type { Refused } from "./agentpolicy.ts";
import { PolicyRefusal } from "./agentwrites.ts";
import { escalate } from "./approvals.ts";
import { type Json, libraryProject, type ProjectOptions } from "./library.fixture.ts";

const MINUTE = 60_000;

const oneRule = (rollout: number) => ({
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "percentage_rollout",
			targeting: { properties: [] },
			rollout_percentage: rollout,
			on_rollout_miss: "return_default",
			value: true,
		},
	],
});

const rulesOf = (flag: Json) => (flag.filters as { rules: Json[] }).rules;
const PAGE = (id: number, project: string) =>
	`https://auth.example.com/approve?request=${id}&project=${project}`;
const WRITES = ["feature_flag:write", "experiment:write", "activity_log:read"];

function setup(
	options: {
		env?: Record<string, string>;
		flags?: MemoryFlagStore;
		internalEvents?: ProjectOptions["internalEvents"];
	} = {},
) {
	const p = libraryProject(nodeSql(), {
		flags: options.flags ?? new MemoryFlagStore(),
		approvalPage: PAGE,
		...(options.env ? { env: options.env } : {}),
		...(options.internalEvents ? { internalEvents: options.internalEvents } : {}),
	});
	const token = async (scopes: string[], agent = false, label?: string) => {
		const made = await p.call("POST", "/v0/tokens", {
			label: label ?? (agent ? "an agent" : "a person"),
			scopes,
			// A person's token has full access; an agent's is limited, as every token is unless it says.
			...(agent ? {} : { full_access: true }),
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body.token as string;
	};
	/** An agent's flag at the ladder's first rung, which a jump to 25% skips the ladder from. */
	const agentFlag = async (agent: string, key = "beta") => {
		const made = await p.call("POST", "/v0/flags", { key, filters: oneRule(1) }, agent);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body;
	};
	const request = async (id: number) => (await p.call("GET", `/v0/approvals/${id}`)).body;
	return { ...p, token, agentFlag, request };
}

/** A running bandit an agent made and launched, on the flag `key`: its id. */
async function banditOf(p: ReturnType<typeof setup>, agent: string, key: string) {
	const made = await p.call(
		"POST",
		"/v0/experiments",
		{
			name: `Hero ${key}`,
			feature_flag_key: key,
			variants: [
				{ key: "control", rollout_percentage: 20 },
				{ key: "a", rollout_percentage: 40 },
				{ key: "b", rollout_percentage: 40 },
			],
			metrics: [{ type: "funnel", steps: [{ event: "purchase" }], name: "Purchases" }],
			bandit: { control_share: 20 },
		},
		agent,
	);
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	const id = made.body.id as number;
	const launched = await p.call("POST", `/v0/experiments/${id}/launch`, {}, agent);
	expect(launched.status, JSON.stringify(launched.body)).toBe(200);
	return id;
}

/** A version of a bandit's split, as an update writes it (`banditrun.ts`): the experiment's version after. */
async function reweighOf(
	p: ReturnType<typeof setup>,
	flags: MemoryFlagStore,
	id: number,
	weights: number[],
) {
	const written = await flags.experiments({
		op: "lifecycle",
		id,
		change: {
			action: "bandit_version",
			weights,
			reason: "update",
			step: { at: p.now(), outcome: "written", detail: "b ahead." },
			next_at: p.now() + 60 * MINUTE,
		},
		now: p.now(),
		note: {
			principal: { ...BANDIT_PRINCIPAL },
			template: "system",
			limited: false,
			via: "api",
			reason: "bandit: b ahead.",
			links: {},
			experimentId: id,
		},
	});
	if (!written || !("read" in written)) throw new Error(JSON.stringify(written));
	return written.read.experiment.version;
}

describe("a refusal asked of a person", () => {
	it("tells the project's destinations it waits, as $change_request_created", async () => {
		const told: Array<{ project: string; event: Json }> = [];
		const p = setup({
			internalEvents: async (project, event) => {
				told.push({ project, event: event as unknown as Json });
				return [];
			},
		});
		const agent = await p.token(WRITES, true, "deploy-agent");
		await p.agentFlag(agent);
		const asked = await p.call("POST", "/v0/flags/beta/rollout", { rollout_percentage: 25 }, agent);
		expect(asked.status).toBe(202);
		expect(told).toEqual([
			{
				project: "test",
				event: {
					event: "$change_request_created",
					properties: {
						// Its evidence in brief: the policy's holds as checks (the ladder, and the dwell a
						// wait lifts), and no preview link.
						checks: "1 fail, 1 warn",
						preview_url: "",
						request_id: 1,
						operation: "setFlagRollout",
						scope: "FeatureFlag",
						item_id: expect.any(String),
						item_key: "beta",
						refused_code: "agent_ladder",
						refused_detail: expect.any(String),
						requested_by: "deploy-agent",
						via: "api",
						reason: expect.any(String),
						expires_at: (asked.body.request as Json).expires_at,
						approve_url: "https://auth.example.com/approve?request=1&project=test",
					},
				},
			},
		]);
	});

	it("asks a person whether or not the telling fails", async () => {
		const p = setup({
			internalEvents: async () => {
				throw new Error("the queue refused");
			},
		});
		const agent = await p.token(WRITES, true);
		await p.agentFlag(agent);
		const asked = await p.call("POST", "/v0/flags/beta/rollout", { rollout_percentage: 25 }, agent);
		expect(asked.status).toBe(202);
	});

	it("is a request, not a change: 202, and where a person approves it", async () => {
		const p = setup();
		const agent = await p.token(WRITES, true);
		await p.agentFlag(agent);
		const asked = await p.call(
			"POST",
			"/v0/flags/beta/rollout",
			{ rollout_percentage: 25, reason: "the fix held", links: { change: "https://git/pr/7" } },
			agent,
		);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			approval_required: true,
			request: {
				id: 1,
				status: "pending",
				scope: "FeatureFlag",
				item_key: "beta",
				version: 1,
				operation: "setFlagRollout",
				method: "POST",
				path: "/v0/flags/beta/rollout",
				body: {
					rollout_percentage: 25,
					reason: "the fix held",
					links: { change: "https://git/pr/7" },
				},
				refused: { code: "agent_ladder" },
				principal: { label: "an agent" },
				reason: "the fix held",
				links: { change: "https://git/pr/7" },
				decided_by: null,
				approve_url: "https://auth.example.com/approve?request=1&project=test",
			},
		});
		expect(String(asked.body.detail)).toContain("https://auth.example.com/approve?request=1");
		// Nothing changed.
		const flag = (await p.call("GET", "/v0/flags/beta")).body;
		expect(rulesOf(flag)[0]?.rollout_percentage).toBe(1);
		// The request is an entry of the record, which changes nothing.
		const [entry] = (await p.call("GET", "/v0/activity")).body.entries as Json[];
		expect(entry).toMatchObject({
			activity: "requested",
			limited: true,
			principal: { label: "an agent" },
			reason: "the fix held",
			links: { change: "https://git/pr/7", request: "1" },
			exposure: "none",
			reversible: false,
		});
		expect((await p.call("POST", `/v0/activity/${entry?.id}/revert`)).status).toBe(409);
	});

	it("is made by a person's approval, as theirs, linked to the request, and only once", async () => {
		const p = setup();
		const agent = await p.token(WRITES, true);
		const person = await p.token(WRITES, false, "Ada");
		await p.agentFlag(agent);
		await p.call(
			"POST",
			"/v0/flags/beta/rollout",
			{ rollout_percentage: 25, reason: "why" },
			agent,
		);
		p.later(MINUTE);
		const approved = await p.call("POST", "/v0/approvals/1/approve", { note: "ship it" }, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect(approved.body).toMatchObject({
			applied: true,
			request: { status: "applied", decided_by: { label: "Ada" }, note: "ship it" },
			answer: { changed: true, exposure: "increase" },
		});
		expect(rulesOf((await p.call("GET", "/v0/flags/beta")).body)[0]?.rollout_percentage).toBe(25);
		const [made] = (await p.call("GET", "/v0/activity")).body.entries as Json[];
		expect(made).toMatchObject({
			activity: "rolled_out",
			limited: false,
			principal: { label: "Ada" },
			reason: "why",
			links: { request: "1" },
			exposure: "increase",
		});
		expect((await p.request(1)).outcome_entry).toBe(made?.id);
		// Used once.
		const again = await p.call("POST", "/v0/approvals/1/approve", {}, person);
		expect(again.status).toBe(409);
		expect(again.body.code).toBe("request_decided");
		expect((await p.call("POST", "/v0/approvals/1/deny", {}, person)).status).toBe(409);
	});

	it("is turned down by a person's denial: nothing changes, and the denial is recorded", async () => {
		const p = setup();
		const agent = await p.token(WRITES, true);
		const person = await p.token(WRITES, false, "Ada");
		await p.agentFlag(agent);
		await p.call("POST", "/v0/flags/beta/rollout", { rollout_percentage: 25 }, agent);
		const denied = await p.call(
			"POST",
			"/v0/approvals/1/deny",
			{ note: "not on a Friday" },
			person,
		);
		expect(denied.status, JSON.stringify(denied.body)).toBe(200);
		expect(denied.body).toMatchObject({
			applied: false,
			request: { status: "denied", decided_by: { label: "Ada" }, note: "not on a Friday" },
		});
		expect(rulesOf((await p.call("GET", "/v0/flags/beta")).body)[0]?.rollout_percentage).toBe(1);
		const [entry] = (await p.call("GET", "/v0/activity")).body.entries as Json[];
		expect(entry).toMatchObject({
			activity: "denied",
			limited: false,
			principal: { label: "Ada" },
			reason: "not on a Friday",
			links: { request: "1" },
		});
		expect((await p.call("POST", "/v0/approvals/1/approve", {}, person)).status).toBe(409);
	});

	it("expires unanswered, recorded at its expiry, and is then neither approved nor denied", async () => {
		const p = setup();
		const agent = await p.token(WRITES, true);
		const person = await p.token(WRITES);
		await p.agentFlag(agent);
		const asked = await p.call("POST", "/v0/flags/beta/rollout", { rollout_percentage: 25 }, agent);
		const expiresAt = Date.parse(String((asked.body.request as Json).expires_at));
		// A day, unless the project says.
		expect(expiresAt - p.now()).toBe(24 * 60 * MINUTE);
		p.later(24 * 60 * MINUTE);
		expect((await p.request(1)).status).toBe("expired");
		const [entry] = (await p.call("GET", "/v0/activity")).body.entries as Json[];
		expect(entry).toMatchObject({
			activity: "expired",
			principal: { id: "plovent" },
			at: new Date(expiresAt).toISOString(),
		});
		const late = await p.call("POST", "/v0/approvals/1/approve", {}, person);
		expect(late.status).toBe(409);
		expect(late.body.code).toBe("request_expired");
	});

	it("waits as long as the project says", async () => {
		const p = setup();
		const agent = await p.token(WRITES, true);
		await p.call("PATCH", "/v0/project/settings", { agent_writes: { approval_ttl_minutes: 15 } });
		await p.agentFlag(agent);
		const asked = await p.call("POST", "/v0/flags/beta/rollout", { rollout_percentage: 25 }, agent);
		expect(Date.parse(String((asked.body.request as Json).expires_at)) - p.now()).toBe(15 * MINUTE);
	});

	it("fails where its object changed since it was asked, and says so; the agent asks again", async () => {
		const p = setup();
		const agent = await p.token(WRITES, true);
		const person = await p.token(WRITES, false, "Ada");
		await p.agentFlag(agent);
		await p.call("POST", "/v0/flags/beta/rollout", { rollout_percentage: 25 }, agent);
		expect((await p.call("PATCH", "/v0/flags/beta", { name: "Beta" }, person)).status).toBe(200);
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, person);
		expect(approved.status).toBe(409);
		expect(approved.body.code).toBe("request_stale");
		expect(String(approved.body.detail)).toContain("at version 1, and is at 2");
		expect(await p.request(1)).toMatchObject({ status: "failed", decided_by: { label: "Ada" } });
		expect(rulesOf((await p.call("GET", "/v0/flags/beta")).body)[0]?.rollout_percentage).toBe(1);
		const [entry] = (await p.call("GET", "/v0/activity")).body.entries as Json[];
		expect(entry).toMatchObject({
			activity: "failed",
			principal: { label: "Ada" },
			links: { request: "1" },
		});
		expect(String(entry?.reason)).toContain("changed since");
	});

	it("is never decided by an agent, nor by a person without the write scope it needs", async () => {
		const p = setup();
		const agent = await p.token(WRITES, true);
		const other = await p.token(WRITES, true, "another agent");
		const reader = await p.token(["activity_log:read", "feature_flag:read"]);
		await p.agentFlag(agent);
		await p.call("POST", "/v0/flags/beta/rollout", { rollout_percentage: 25 }, agent);
		for (const token of [agent, other]) {
			const tried = await p.call("POST", "/v0/approvals/1/approve", {}, token);
			expect(tried.status).toBe(403);
			expect(tried.body.code).toBe("agent_cannot_approve");
			expect((await p.call("POST", "/v0/approvals/1/deny", {}, token)).body.code).toBe(
				"agent_cannot_approve",
			);
		}
		expect((await p.call("POST", "/v0/approvals/1/approve", {}, reader)).status).toBe(403);
		expect((await p.request(1)).status).toBe("pending");
	});

	it("covers what the policy refuses an agent that a person may lift", async () => {
		const p = setup();
		const agent = await p.token(WRITES, true);
		const person = await p.token(WRITES);
		await p.agentFlag(agent, "own");
		await p.call("POST", "/v0/flags", { key: "theirs", filters: oneRule(5) }, person);
		await p.call("PATCH", "/v0/project/settings", { agent_writes: { ceiling: 1 } });
		const cases: [string, string, unknown, string][] = [
			// Past the ceiling, a rung wide.
			["POST", "/v0/flags/own/rollout", { rollout_percentage: 5 }, "agent_ceiling"],
			// A person's flag, not opened to agents.
			["POST", "/v0/flags/theirs/disable", {}, "agent_not_yours"],
			// A whole config, and a deletion.
			["PATCH", "/v0/flags/own", { name: "Own" }, "agent_narrow_only"],
			["DELETE", "/v0/flags/own", undefined, "agent_no_delete"],
		];
		for (const [method, path, body, code] of cases) {
			const asked = await p.call(method, path, body, agent);
			expect(asked.status, `${method} ${path}: ${JSON.stringify(asked.body)}`).toBe(202);
			expect((asked.body.request as Json).refused).toMatchObject({ code });
		}
		// A person approves the deletion: made as theirs.
		const listed = (await p.call("GET", "/v0/approvals?status=pending")).body.requests as Json[];
		expect(listed.map((one) => one.operation)).toEqual([
			"deleteFlag",
			"updateFlag",
			"disableFlag",
			"setFlagRollout",
		]);
		const deletion = listed[0] as Json;
		const approved = await p.call("POST", `/v0/approvals/${deletion.id}/approve`, {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect((await p.call("GET", "/v0/flags/own")).status).toBe(404);
	});

	it("covers an experiment's ship and reset, which only a person makes", async () => {
		const p = setup();
		const agent = await p.token(WRITES, true);
		const person = await p.token(WRITES);
		const made = await p.call(
			"POST",
			"/v0/experiments",
			{ name: "Checkout copy", feature_flag_key: "checkout-copy" },
			agent,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		await p.call("POST", `/v0/experiments/${made.body.id}/launch`, {}, agent);
		const ship = await p.call(
			"POST",
			`/v0/experiments/${made.body.id}/ship_variant`,
			{ variant_key: "test" },
			agent,
		);
		expect(ship.status, JSON.stringify(ship.body)).toBe(202);
		expect(ship.body.request).toMatchObject({
			scope: "Experiment",
			item_key: "Checkout copy",
			refused: { code: "agent_no_ship" },
		});
		const reset = await p.call("POST", `/v0/experiments/${made.body.id}/reset`, {}, agent);
		expect((reset.body.request as Json).refused).toMatchObject({ code: "agent_no_reset" });
		const shipping = ship.body.request as Json;
		const approved = await p.call("POST", `/v0/approvals/${shipping.id}/approve`, {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect((await p.call("GET", `/v0/experiments/${made.body.id}`)).body.status).toBe("stopped");
		// The reset was asked against the version before the ship: it fails, and says why.
		const resetting = reset.body.request as Json;
		expect(
			(await p.call("POST", `/v0/approvals/${resetting.id}/approve`, {}, person)).body.code,
		).toBe("request_stale");
	});

	it("stands through a bandit's own weights, which move its experiment's version every update, and fails on anyone else's change", async () => {
		const flags = new MemoryFlagStore();
		const p = setup({ flags });
		const agent = await p.token(WRITES, true);
		const person = await p.token(WRITES, false, "Ada");
		const bandit = (key: string) => banditOf(p, agent, key);
		const reweigh = (id: number, weights: number[]) => reweighOf(p, flags, id, weights);
		const ask = async (id: number) => {
			const asked = await p.call(
				"POST",
				`/v0/experiments/${id}/rollout`,
				{ rollout_percentage: 25 },
				agent,
			);
			expect(asked.status, JSON.stringify(asked.body)).toBe(202);
			return asked.body.request as Json;
		};
		const rolloutOf = async (id: number) =>
			(await p.call("GET", `/v0/experiments/${id}`)).body.rollout_percentage;

		// Two updates between the ask and the approval: the request stands, and is made.
		const first = await bandit("hero-a");
		const request = await ask(first);
		p.later(60 * MINUTE);
		await reweigh(first, [20, 30, 50]);
		p.later(60 * MINUTE);
		const at = await reweigh(first, [20, 10, 70]);
		expect(at).toBe((request.version as number) + 2);
		expect((await p.request(request.id as number)).status).toBe("pending");
		const read = await p.call("GET", `/v0/approvals/${request.id}?preview=true`, undefined, person);
		expect(read.body.preview, JSON.stringify(read.body.preview)).toMatchObject({ available: true });
		const approved = await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect(await rolloutOf(first)).toBe(25);
		expect(await p.request(request.id as number)).toMatchObject({ status: "applied" });

		// A person's change among the updates is a change all the same: it fails, as any does.
		const second = await bandit("hero-b");
		const other = await ask(second);
		p.later(60 * MINUTE);
		await reweigh(second, [20, 30, 50]);
		expect(
			(await p.call("PATCH", `/v0/experiments/${second}`, { description: "Mine" }, person)).status,
		).toBe(200);
		p.later(60 * MINUTE);
		await reweigh(second, [20, 10, 70]);
		const stale = await p.call("POST", `/v0/approvals/${other.id}/approve`, {}, person);
		expect([stale.status, stale.body.code]).toEqual([409, "request_stale"]);
		expect(await rolloutOf(second)).toBe(1);
	});

	it("stands through a bandit's own weights where it was asked through the flag's own route, and fails on any other change of the flag", async () => {
		const flags = new MemoryFlagStore();
		const p = setup({ flags });
		const agent = await p.token(WRITES, true);
		const person = await p.token(WRITES, false, "Ada");
		const flagOf = async (key: string) => (await p.call("GET", `/v0/flags/${key}`)).body;
		const ruleOf = async (key: string) => rulesOf(await flagOf(key))[0] as Json;
		/** The bandit's rule asked to 25% by its flag's own route: a request against the flag's version. */
		const ask = async (key: string) => {
			const asked = await p.call(
				"POST",
				`/v0/flags/${key}/rollout`,
				{ rollout_percentage: 25, rule_id: (await ruleOf(key)).id },
				agent,
			);
			expect(asked.status, JSON.stringify(asked.body)).toBe(202);
			const request = asked.body.request as Json;
			expect(request).toMatchObject({
				scope: "FeatureFlag",
				version: (await flagOf(key)).version,
			});
			return request;
		};
		const weightsOf = async (key: string) =>
			((await ruleOf(key)).variants as Json[]).map((variant) => variant.weight);

		// Two updates between the ask and the approval, each moving the flag's version: it stands,
		// and its call is made on the flag as the last of them left it, its weights the bandit's.
		const first = await banditOf(p, agent, "hero-a");
		const request = await ask("hero-a");
		p.later(60 * MINUTE);
		await reweighOf(p, flags, first, [20, 30, 50]);
		p.later(60 * MINUTE);
		await reweighOf(p, flags, first, [20, 10, 70]);
		expect((await flagOf("hero-a")).version).toBe((request.version as number) + 2);
		expect((await p.request(request.id as number)).status).toBe("pending");
		const read = await p.call("GET", `/v0/approvals/${request.id}?preview=true`, undefined, person);
		expect(read.body.preview, JSON.stringify(read.body.preview)).toMatchObject({ available: true });
		const approved = await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect((await ruleOf("hero-a")).rollout_percentage).toBe(25);
		expect(await weightsOf("hero-a")).toEqual([20, 10, 70]);
		expect(await p.request(request.id as number)).toMatchObject({ status: "applied" });

		// A person's change of the flag among the updates is a change all the same: it fails.
		const second = await banditOf(p, agent, "hero-b");
		const other = await ask("hero-b");
		p.later(60 * MINUTE);
		await reweighOf(p, flags, second, [20, 30, 50]);
		expect(
			(await p.call("PATCH", "/v0/flags/hero-b", { name: "The hero's flag" }, person)).status,
		).toBe(200);
		p.later(60 * MINUTE);
		await reweighOf(p, flags, second, [20, 10, 70]);
		const stale = await p.call("POST", `/v0/approvals/${other.id}/approve`, {}, person);
		expect([stale.status, stale.body.code]).toEqual([409, "request_stale"]);
		expect((await ruleOf("hero-b")).rollout_percentage).toBe(1);

		// So is its experiment's own, where it writes the flag: a pause among the updates.
		const third = await banditOf(p, agent, "hero-c");
		const paused = await ask("hero-c");
		p.later(60 * MINUTE);
		await reweighOf(p, flags, third, [20, 30, 50]);
		expect((await p.call("POST", `/v0/experiments/${third}/pause`, {}, person)).status).toBe(200);
		const held = await p.call("POST", `/v0/approvals/${paused.id}/approve`, {}, person);
		expect([held.status, held.body.code]).toEqual([409, "request_stale"]);

		// A request for the flag's whole config holds the split it was asked with: an update since
		// would be written over, so it fails as it did.
		const fourth = await banditOf(p, agent, "hero-d");
		const whole = await p.call(
			"PATCH",
			"/v0/flags/hero-d",
			{ filters: { ...((await flagOf("hero-d")).filters as Json), default_value: "control" } },
			agent,
		);
		expect(whole.status, JSON.stringify(whole.body)).toBe(202);
		p.later(60 * MINUTE);
		await reweighOf(p, flags, fourth, [20, 30, 50]);
		const over = await p.call(
			"POST",
			`/v0/approvals/${(whole.body.request as Json).id}/approve`,
			{},
			person,
		);
		expect([over.status, over.body.code]).toEqual([409, "request_stale"]);
		expect(await weightsOf("hero-d")).toEqual([20, 30, 50]);
	});

	it("leaves standing what no person is asked for", async () => {
		// Timing: waiting is the answer.
		{
			const p = setup();
			const agent = await p.token(WRITES, true);
			await p.agentFlag(agent);
			const early = await p.call(
				"POST",
				"/v0/flags/beta/rollout",
				{ rollout_percentage: 5 },
				agent,
			);
			expect(early.status).toBe(429);
			expect(early.body.code).toBe("agent_dwell");
		}
		// A dry run asks nothing of anyone.
		{
			const p = setup();
			const agent = await p.token(WRITES, true);
			await p.agentFlag(agent);
			const shown = await p.call(
				"POST",
				"/v0/flags/beta/rollout",
				{ rollout_percentage: 25, dry_run: true },
				agent,
			);
			expect(shown.status).toBe(403);
			expect(shown.body.code).toBe("agent_ladder");
			expect(((await p.call("GET", "/v0/approvals")).body.requests as Json[]).length).toBe(0);
		}
		// Approvals off: the refusal stands.
		{
			const p = setup();
			const agent = await p.token(WRITES, true);
			await p.call("PATCH", "/v0/project/settings", { agent_writes: { approvals: false } });
			await p.agentFlag(agent);
			const refused = await p.call(
				"POST",
				"/v0/flags/beta/rollout",
				{ rollout_percentage: 25 },
				agent,
			);
			expect(refused.status).toBe(403);
			expect(refused.body.code).toBe("agent_ladder");
		}
		// The switches: the project's and the deployment's.
		{
			const p = setup({ env: { AGENT_WRITES: "off" } });
			const agent = await p.token(WRITES, true);
			const refused = await p.call("POST", "/v0/flags", { key: "x", filters: oneRule(1) }, agent);
			expect(refused.body.code).toBe("agent_writes_off");
		}
		{
			const p = setup();
			const agent = await p.token(WRITES, true);
			await p.call("PATCH", "/v0/project/settings", { agent_writes: { enabled: false } });
			const refused = await p.call("POST", "/v0/flags", { key: "x", filters: oneRule(1) }, agent);
			expect(refused.status).toBe(403);
			expect(refused.body.code).toBe("agent_writes_off");
		}
		// The policy itself: who may change a flag is a person's to say.
		{
			const p = setup();
			const agent = await p.token(WRITES, true);
			const refused = await p.call(
				"POST",
				"/v0/flags",
				{ key: "x", filters: oneRule(1), agent_access: "rollout" },
				agent,
			);
			expect(refused.status).toBe(403);
			expect(refused.body.code).toBe("agent_no_limits");
		}
		// A person is never refused by the policy: nothing to ask.
		{
			const p = setup();
			const made = await p.call("POST", "/v0/flags", { key: "x", filters: oneRule(100) });
			expect(made.status).toBe(201);
		}
	});

	it("asks a person to lift a guardrail's hold, though it says when to try again; never the dwell", async () => {
		const flags = new MemoryFlagStore();
		const agent = {
			id: "tok_agent",
			label: "an agent",
			scopes: [],
			template: "agent",
			limited: true,
		};
		await flags.create("beta", { filters: oneRule(5) }, agent.id, 1_000, {
			note: {
				principal: { id: agent.id, label: agent.label },
				template: "agent",
				limited: true,
				via: "api",
			},
		});
		const url = new URL("https://example.com/v0/flags/beta/rollout");
		const asked = (code: Refused["code"]) =>
			escalate(
				{
					operation: "setFlagRollout",
					store: flags,
					request: new Request(url, {
						method: "POST",
						body: JSON.stringify({ rollout_percentage: 10 }),
					}),
					url,
					id: "beta",
					caller: agent,
					now: () => 2_000,
					killed: false,
					project: "test",
				},
				new PolicyRefusal({ code, status: 429, detail: "Not yet.", retryAt: 60_000 }, 2_000),
			);
		const held = await asked("agent_guardrail_pending");
		if (!(held instanceof Response)) throw new Error("a guardrail's hold is asked of a person");
		expect(held.status).toBe(202);
		expect(await held.json()).toMatchObject({
			request: { refused: { code: "agent_guardrail_pending" }, item_key: "beta" },
			refused: {
				code: "agent_guardrail_pending",
				blockers: [{ code: "agent_guardrail_pending", approvable: true }],
			},
		});
		for (const code of ["agent_dwell", "agent_rate", "agent_creates"] as const) {
			expect(await asked(code), code).toBeNull();
		}
	});

	it("lists and reads requests; a person's read shows what approving would do now", async () => {
		const p = setup();
		const agent = await p.token(WRITES, true);
		const person = await p.token(WRITES);
		await p.agentFlag(agent);
		await p.call("POST", "/v0/flags/beta/rollout", { rollout_percentage: 25 }, agent);
		const mine = (await p.call("GET", "/v0/approvals?principal=me", undefined, agent)).body;
		expect((mine.requests as Json[]).map((one) => one.id)).toEqual([1]);
		expect(
			((await p.call("GET", "/v0/approvals?status=denied")).body.requests as Json[]).length,
		).toBe(0);
		const previewed = (await p.call("GET", "/v0/approvals/1?preview=true", undefined, person)).body;
		expect(previewed.preview).toMatchObject({
			available: true,
			answer: { dry_run: true, changed: true, exposure: "increase" },
		});
		const agents = (await p.call("GET", "/v0/approvals/1?preview=true", undefined, agent)).body;
		expect(agents.preview).toMatchObject({ available: false });
		// A preview writes nothing.
		expect(rulesOf((await p.call("GET", "/v0/flags/beta")).body)[0]?.rollout_percentage).toBe(1);
		expect((await p.call("GET", "/v0/approvals/9")).status).toBe(404);
		expect((await p.call("GET", "/v0/approvals?status=unknown")).status).toBe(400);
	});

	it("keeps at most 100 waiting: past them, the refusal stands and says so", async () => {
		const p = setup();
		const agent = await p.token(WRITES, true);
		await p.agentFlag(agent);
		for (let i = 0; i < 100; i++) {
			const asked = await p.call(
				"POST",
				"/v0/flags/beta/rollout",
				{ rollout_percentage: 25 },
				agent,
			);
			expect(asked.status).toBe(202);
		}
		const refused = await p.call(
			"POST",
			"/v0/flags/beta/rollout",
			{ rollout_percentage: 25 },
			agent,
		);
		expect(refused.status).toBe(403);
		expect(refused.body.code).toBe("agent_ladder");
		expect(String(refused.body.detail)).toContain("100 requests waiting");
	});
});
