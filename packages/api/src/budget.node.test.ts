// The project's monthly budget (API.md §3.10): set by `PATCH /v0/project/budget`
// over what the deployment configures. A limited credential lowers it at once
// and asks a person to raise it (§5.45); every change is recorded.

import { MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";

const PAGE = (id: number, project: string) =>
	`https://auth.example.com/approve?request=${id}&project=${project}`;
const SCOPES = ["budget:write", "project:read", "activity_log:read"];

function setup(options: { monthlyBudget?: number | null } = { monthlyBudget: 100 }) {
	const p = libraryProject(nodeSql(), {
		flags: new MemoryFlagStore(),
		approvalPage: PAGE,
		...options,
	});
	const token = async (agent: boolean, label = agent ? "an agent" : "Ada") => {
		const made = await p.call("POST", "/v0/tokens", {
			label,
			scopes: SCOPES,
			...(agent ? {} : { full_access: true }),
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body.token as string;
	};
	const set = (monthly_budget: number | null, token?: string, more: Json = {}) =>
		p.call("PATCH", "/v0/project/budget", { monthly_budget, ...more }, token);
	return { ...p, token, set };
}

describe("the monthly budget", () => {
	it("is the deployment's until set, the project's after, and the deployment's again set null", async () => {
		const p = setup();
		expect((await p.call("GET", "/v0/project/settings")).body.monthly_budget).toBeNull();
		const set = await p.set(250);
		expect(set.status, JSON.stringify(set.body)).toBe(200);
		expect(set.body).toEqual({ monthly_budget: 250, set: 250, deployment: 100 });
		expect((await p.call("GET", "/v0/project/settings")).body.monthly_budget).toBe(250);
		// A change to another setting keeps it.
		await p.call("PATCH", "/v0/project/settings", { surveys_opt_in: true });
		expect((await p.call("GET", "/v0/project/settings")).body.monthly_budget).toBe(250);
		expect((await p.set(null)).body).toEqual({ monthly_budget: 100, set: null, deployment: 100 });
	});

	it("is recorded, each change with who made it and why", async () => {
		const p = setup();
		const person = await p.token(false);
		await p.set(40, person, { reason: "a quiet site" });
		const [entry] = (await p.call("GET", "/v0/activity")).body.entries as Json[];
		expect(entry).toMatchObject({
			scope: "Project",
			item_key: "monthly_budget",
			activity: "updated",
			principal: { label: "Ada" },
			limited: false,
			reason: "a quiet site",
		});
	});

	it("is lowered by a limited credential at once, and a dry run changes nothing", async () => {
		const p = setup();
		const agent = await p.token(true);
		const dry = await p.set(60, agent, { dry_run: true });
		expect(dry.status, JSON.stringify(dry.body)).toBe(200);
		expect(dry.body).toEqual({ monthly_budget: 60, set: 60, deployment: 100, dry_run: true });
		expect((await p.call("GET", "/v0/project/settings")).body.monthly_budget).toBeNull();
		const lowered = await p.set(60, agent);
		expect(lowered.body).toMatchObject({ monthly_budget: 60 });
		const [entry] = (await p.call("GET", "/v0/activity")).body.entries as Json[];
		expect(entry).toMatchObject({ scope: "Project", limited: true });
	});

	it("is raised by a limited credential only once a person approves, as a change request", async () => {
		const p = setup();
		const agent = await p.token(true);
		const person = await p.token(false);
		await p.set(60, agent);
		// Back to the deployment's $100 is a raise too.
		for (const asked of [null, 80]) {
			const dry = await p.set(asked, agent, { dry_run: true });
			expect(dry.status).toBe(403);
			expect(dry.body).toMatchObject({ code: "agent_budget_raise", asks_person: true });
		}
		const raised = await p.set(150, agent, { reason: "the user asked for $150" });
		expect(raised.status, JSON.stringify(raised.body)).toBe(202);
		expect(raised.body).toMatchObject({
			request: { operation: "updateBudget", scope: "Project", item_key: "monthly budget" },
		});
		expect((await p.call("GET", "/v0/project/settings")).body.monthly_budget).toBe(60);
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect(approved.body).toMatchObject({ applied: true, answer: { monthly_budget: 150 } });
		expect((await p.call("GET", "/v0/project/settings")).body.monthly_budget).toBe(150);
	});

	it("is set by a limited credential where the deployment configures none: any is lower", async () => {
		const p = setup({ monthlyBudget: null });
		const agent = await p.token(true);
		expect((await p.set(30, agent)).body).toEqual({
			monthly_budget: 30,
			set: 30,
			deployment: null,
		});
		// None again is past any: a person's.
		expect((await p.set(null, agent)).status).toBe(202);
	});

	it("is refused without budgets, and refuses what is not whole dollars", async () => {
		expect((await setup({}).set(50)).body).toMatchObject({ code: "not_configured" });
		const p = setup();
		for (const bad of [0, 2.5, -1, "50"]) {
			expect((await p.call("PATCH", "/v0/project/budget", { monthly_budget: bad })).status).toBe(
				400,
			);
		}
		expect((await p.call("PATCH", "/v0/project/budget", { budget: 50 })).status).toBe(400);
	});

	it("is put back by setting it again: its entry asks budget:write to try, and says so", async () => {
		const p = setup();
		const person = await p.token(false);
		await p.set(40, person);
		const [entry] = (await p.call("GET", "/v0/activity")).body.entries as Json[];
		expect(entry).toMatchObject({ reversible: false });
		// The budget's own scope, not an experiment's, reaches the refusal.
		const back = await p.call("POST", `/v0/activity/${entry?.id}/revert`, {}, person);
		expect(back.status, JSON.stringify(back.body)).toBe(409);
		expect(String(back.body.detail)).toContain("PATCH /v0/project/budget");
		const reader = await p.call("POST", "/v0/tokens", {
			label: "r",
			scopes: ["activity_log:read"],
		});
		const without = await p.call(
			"POST",
			`/v0/activity/${entry?.id}/revert`,
			{},
			reader.body.token as string,
		);
		expect(without.status).toBe(403);
		expect(String(without.body.detail)).toContain("budget:write");
	});

	it("is not a token's without the scope", async () => {
		const p = setup();
		const reader = await p.call("POST", "/v0/tokens", { label: "r", scopes: ["project:read"] });
		expect((await p.set(50, reader.body.token as string)).status).toBe(403);
	});

	it("is set under the floor's budget by a limited credential only once a person approves", async () => {
		const p = setup();
		const agent = await p.token(true);
		const person = await p.token(false);
		// $25 is over it: lowered at once.
		expect((await p.set(25, agent)).body).toMatchObject({ monthly_budget: 25 });
		const dry = await p.set(10, agent, { dry_run: true });
		expect(dry.status).toBe(403);
		expect(dry.body).toMatchObject({
			code: "agent_budget_floor",
			asks_person: true,
			extra: { asked: 10, floor: 22 },
		});
		const asked = await p.set(10, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect((await p.call("GET", "/v0/project/settings")).body.monthly_budget).toBe(25);
		expect((await p.call("POST", "/v0/approvals/1/approve", {}, person)).body).toMatchObject({
			applied: true,
			answer: { monthly_budget: 10 },
		});
		// A person sets one under it at once.
		expect((await p.set(5, person)).body).toMatchObject({ monthly_budget: 5 });
	});
});
