// The activity record of every flag's owner (API.md §5.45): a web experiment's
// writes are an experiment's, its flag before and after; a survey's and an
// early access feature's writes to the flags they own are flag entries,
// linking their owner, put back by changing the owner back; and a cohort's
// changes are entries of their own, a definition's change put back. Every
// change is recorded, whoever makes it: an agent is just another user. And
// each owner's flag is guarded: a breach pauses a web experiment, stops a
// survey, and turns off an early access feature's flag, its stage kept.

import { type GuardrailRun, type PointSteps, runGuardrailCheck } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";

const MINUTE = 60_000;

const SUPERMAN = {
	control: {
		transforms: [{ html: "", text: "There goes Superman!", selector: "h1" }],
		rollout_percentage: 50,
	},
	test: {
		transforms: [{ html: "", text: "Up, UP and Away!", selector: "h1" }],
		rollout_percentage: 50,
	},
};

/** Targeting for a share of some people, a rung's: Rules v2. */
const someShare = (rollout: number) => ({
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "percentage_rollout",
			value: true,
			rollout_percentage: rollout,
			on_rollout_miss: "return_default",
			targeting: {
				properties: [{ key: "email", type: "person", value: "a@b.com", operator: "exact" }],
			},
		},
	],
});

/** Targeting for some people: Rules v2. */
const someone = (value = "a@b.com") => ({
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "targeted_release",
			value: true,
			targeting: { properties: [{ key: "email", type: "person", value, operator: "exact" }] },
		},
	],
});

const COHORT = (email: string) => ({
	properties: {
		type: "AND",
		values: [{ key: "email", value: email, type: "person", operator: "exact" }],
	},
});

function setup() {
	const p = libraryProject(nodeSql(), {
		// The points' Workflow bound: guardrails are checked.
		experimentPoints: { start: async () => {} },
	});
	/** The record's entries, newest first, of a query's. */
	const entries = async (query: string) => {
		const listed = await p.call("GET", `/v0/activity?${query}&limit=50`);
		expect(listed.status, JSON.stringify(listed.body)).toBe(200);
		return listed.body.entries as Json[];
	};
	return { ...p, entries };
}

describe("a web experiment's writes", () => {
	it("are an experiment's entries, its flag before and after, from its making to its deletion", async () => {
		const p = setup();
		const made = await p.call("POST", "/v0/web_experiments", {
			name: "Superman",
			variants: SUPERMAN,
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = String(made.body.id);
		p.later();
		const changed = await p.call("PATCH", `/v0/web_experiments/${id}`, {
			variants: {
				control: { ...SUPERMAN.control, rollout_percentage: 70 },
				test: { ...SUPERMAN.test, rollout_percentage: 30 },
			},
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		p.later();
		expect((await p.call("POST", `/v0/web_experiments/${id}/launch`)).status).toBe(200);
		p.later();
		expect((await p.call("POST", `/v0/web_experiments/${id}/end`)).status).toBe(200);

		const record = await p.entries(`scope=Experiment&item_id=${id}`);
		expect(record.map((entry) => [entry.activity, entry.exposure, entry.reversible])).toEqual([
			["ended", "none", false],
			["launched", "increase", "partly"],
			["updated", "none", false],
			["created", "none", true],
		]);
		expect(record.every((entry) => (entry.principal as Json).id === "admin")).toBe(true);
		const created = await p.call("GET", `/v0/activity/${record[3]?.id}`);
		expect(created.body).toMatchObject({ item_key: "Superman", experiment_id: Number(id) });
		expect(created.body.flag_before).toBeNull();
		expect(created.body.flag_after).toMatchObject({ active: false });
		const launched = await p.call("GET", `/v0/activity/${record[1]?.id}`);
		expect(launched.body.flag_after).toMatchObject({ active: true });

		p.later();
		expect((await p.call("DELETE", `/v0/web_experiments/${id}`)).status).toBe(204);
		const [gone] = await p.entries(`scope=Experiment&item_id=${id}`);
		expect(gone).toMatchObject({
			activity: "deleted",
			reversible: false,
			before_version: expect.any(Number),
			after_version: null,
		});
		expect(gone?.irreversible).toContain("A deleted web experiment is gone");
	});

	it("puts a launch back, as any experiment's: it pauses", async () => {
		const p = setup();
		const made = await p.call("POST", "/v0/web_experiments", { name: "Lois", variants: SUPERMAN });
		const id = String(made.body.id);
		await p.call("POST", `/v0/web_experiments/${id}/launch`);
		const [launch] = await p.entries(`scope=Experiment&item_id=${id}`);
		const back = await p.call("POST", `/v0/activity/${launch?.id}/revert`, {});
		expect(back.status, JSON.stringify(back.body)).toBe(200);
		expect(back.body).toMatchObject({ changed: true, exposure: "decrease" });
		const [paused] = await p.entries(`scope=Experiment&item_id=${id}`);
		expect(paused).toMatchObject({ activity: "reverted", reverts: launch?.id });
		const rule = await p.call("GET", `/v0/flags/${made.body.feature_flag_key}`);
		expect(
			((rule.body.filters as Json).rules as Json[]).find((one) => one.rule_type === "experiment")
				?.paused,
		).toBe(true);
	});
});

describe("a survey's flags", () => {
	it("are entries of their own, linking the survey, as it makes, launches, stops and deletes them", async () => {
		const p = setup();
		const made = await p.call("POST", "/v0/surveys", {
			name: "Lifecycle",
			type: "popover",
			targeting_flag_filters: someone(),
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const survey = String(made.body.id);
		const owned = [made.body.targeting_flag, made.body.internal_targeting_flag].map((flag) =>
			String((flag as Json).id),
		);
		const ofSurvey = async () =>
			(await p.entries("scope=FeatureFlag")).filter(
				(entry) => (entry.links as Json).owner === `survey/${survey}`,
			);
		expect((await ofSurvey()).map((entry) => [entry.activity, entry.item_id]).sort()).toEqual(
			owned.map((id) => ["created", id]).sort(),
		);

		p.later(MINUTE);
		expect((await p.call("POST", `/v0/surveys/${survey}/launch`)).status).toBe(200);
		const launched = (await ofSurvey()).filter((entry) => entry.activity === "enabled");
		expect(launched.map((entry) => [entry.item_id, entry.exposure]).sort()).toEqual(
			owned.map((id) => [id, "increase"]).sort(),
		);
		// Its flags follow the survey: put back by changing the survey back.
		expect(launched[0]).toMatchObject({ reversible: false });
		const refused = await p.call("POST", `/v0/activity/${launched[0]?.id}/revert`, {});
		expect(refused.status).toBe(409);
		expect(String(refused.body.detail)).toContain("A survey's flags follow the survey");

		p.later(MINUTE);
		expect((await p.call("POST", `/v0/surveys/${survey}/stop`)).status).toBe(200);
		const stopped = (await ofSurvey()).filter((entry) => entry.activity === "disabled");
		expect(stopped.map((entry) => entry.item_id)).toContain(owned[1]);

		p.later(MINUTE);
		expect((await p.call("DELETE", `/v0/surveys/${survey}`)).status).toBe(204);
		const deleted = (await ofSurvey()).filter((entry) => entry.activity === "deleted");
		expect(deleted.map((entry) => entry.item_id).sort()).toEqual([...owned].sort());
	});
});

describe("an early access feature's flag", () => {
	it("is recorded as the feature makes it, moves its stage, and lets it go", async () => {
		const p = setup();
		const made = await p.call("POST", "/v0/early_access_features", {
			name: "Hick bondoogling",
			description: "One click.",
			stage: "alpha",
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const feature = String(made.body.id);
		const flag = String((made.body.feature_flag as Json).id);
		const ofFeature = async () =>
			(await p.entries(`scope=FeatureFlag&item_id=${flag}`)).filter(
				(entry) => (entry.links as Json).owner === `early_access_feature/${feature}`,
			);
		expect((await ofFeature()).map((entry) => entry.activity)).toEqual(["created"]);

		// Back to a concept, its flag no longer enrolling; then to beta, enrolling again.
		p.later(MINUTE);
		const demoted = await p.call("PATCH", `/v0/early_access_features/${feature}`, {
			stage: "concept",
		});
		expect(demoted.status, JSON.stringify(demoted.body)).toBe(200);
		const [stage] = await ofFeature();
		expect(stage).toMatchObject({ activity: "updated", reversible: false });
		expect(stage?.irreversible).toContain("An early access feature's flag follows its stage");
		p.later(MINUTE);
		await p.call("PATCH", `/v0/early_access_features/${feature}`, { stage: "beta" });

		// Deleted, its flag kept, no longer answering opt-ins.
		p.later(MINUTE);
		expect((await p.call("DELETE", `/v0/early_access_features/${feature}`)).status).toBe(204);
		expect((await ofFeature()).map((entry) => entry.activity)).toEqual([
			"updated",
			"updated",
			"updated",
			"created",
		]);
	});
});

describe("a cohort's changes", () => {
	it("are entries of their own; a definition's change is put back, unless it changed since", async () => {
		const p = setup();
		const made = await p.call("POST", "/v0/cohorts", { name: "Ada's", filters: COHORT("ada@a.b") });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = String(made.body.id);
		p.later(MINUTE);
		const changed = await p.call("PATCH", `/v0/cohorts/${id}`, { filters: COHORT("bob@a.b") });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);

		const record = await p.entries(`scope=Cohort&item_id=${id}`);
		expect(record.map((entry) => [entry.activity, entry.exposure, entry.reversible])).toEqual([
			["updated", "none", true],
			["created", "none", false],
		]);
		const whole = await p.call("GET", `/v0/activity/${record[0]?.id}`);
		expect(whole.body).toMatchObject({ scope: "Cohort", item_key: "Ada's" });
		expect(whole.body.changes).toEqual([
			{
				field: "filters",
				before: COHORT("ada@a.b"),
				after: COHORT("bob@a.b"),
			},
		]);

		p.later(MINUTE);
		const back = await p.call("POST", `/v0/activity/${record[0]?.id}/revert`, {});
		expect(back.status, JSON.stringify(back.body)).toBe(200);
		expect(back.body).toMatchObject({ changed: true, scope: "Cohort", exposure: "none" });
		const restored = await p.call("GET", `/v0/cohorts/${id}`);
		expect(restored.body.filters).toEqual(COHORT("ada@a.b"));
		const [revert] = await p.entries(`scope=Cohort&item_id=${id}`);
		expect(revert).toMatchObject({ activity: "reverted", reverts: record[0]?.id });

		// Changed since: the older entry is not put back over it.
		p.later(MINUTE);
		await p.call("PATCH", `/v0/cohorts/${id}`, { name: "Ada's, renamed" });
		const stale = await p.call("POST", `/v0/activity/${revert?.id}/revert`, {});
		expect([stale.status, stale.body.code]).toEqual([409, "changed_since"]);

		p.later(MINUTE);
		expect((await p.call("DELETE", `/v0/cohorts/${id}`)).status).toBe(204);
		const [gone] = await p.entries(`scope=Cohort&item_id=${id}`);
		expect(gone).toMatchObject({ activity: "deleted", reversible: false });
	});

	it("needs `cohort:write` to put one back, and the record reads them by scope", async () => {
		const p = setup();
		const made = await p.call("POST", "/v0/cohorts", { name: "C", filters: COHORT("c@a.b") });
		await p.call("PATCH", `/v0/cohorts/${made.body.id}`, { filters: COHORT("d@a.b") });
		const [entry] = await p.entries(`scope=Cohort&item_id=${made.body.id}`);
		const flagsOnly = await p.call("POST", "/v0/tokens", {
			label: "flags only",
			scopes: ["feature_flag:write", "experiment:write", "activity_log:read"],
			full_access: true,
		});
		const refused = await p.call(
			"POST",
			`/v0/activity/${entry?.id}/revert`,
			{},
			flagsOnly.body.token as string,
		);
		expect(refused.status).toBe(403);
		const wrong = await p.call("GET", "/v0/activity?scope=Survey");
		expect([wrong.status, wrong.body.detail]).toEqual([
			400,
			"`scope` is FeatureFlag, Experiment, Cohort, Insight, Dashboard, Skill, Destination, Alert, EventDefinition, PropertyDefinition, Project, ProjectSecretAPIKey or Link",
		]);
	});
});

/**
 * Each guardrail check due, run with every question answered as a breach:
 * `variant`'s people fail half again as often as `baseline`'s, significantly.
 * The questions asked, in order.
 */
async function breachEverything(p: ReturnType<typeof setup>, baseline: string, variant: string) {
	const asked: Json[] = [];
	const due = await p.flags.guardrails({ op: "due", now: p.now() });
	for (const run of due) {
		await runGuardrailCheck(
			stepsOf(),
			p.flags as never,
			{
				ask: async (question) => {
					asked.push(question);
					return {
						kind: "experiment",
						results: {
							baseline: { key: baseline, number_of_samples: 800, validation_failures: [] },
							variant_results: [
								{
									key: variant,
									number_of_samples: 800,
									significant: true,
									delta: 0.5,
									p_value: 0.001,
									confidence_interval: [0.45, 0.55],
									validation_failures: [],
								},
							],
						},
						meta: {},
					};
				},
				price: async () => 1_000_000,
				emit: async () => {},
				dailyBytes: 100_000_000_000,
				zone: "UTC",
				annotate: async () => null,
				alerts: async () => ({}),
			},
			run as GuardrailRun,
			run.instance,
			p.now,
		);
	}
	return { due, asked };
}

/** A limited credential of these scopes: the `agent` template's way of holding them. */
async function limited(p: ReturnType<typeof setup>, scopes: string[]) {
	const made = await p.call("POST", "/v0/tokens", { label: "an agent", scopes });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body.token as string;
}

/** A Workflow's `step.do`, in memory: each step tried as its config says. */
function stepsOf(): PointSteps {
	return {
		async do<T>(_name: string, config: { retries?: { limit: number } }, run: () => Promise<T>) {
			const tries = (config.retries?.limit ?? 0) + 1;
			let last: unknown;
			for (let i = 0; i < tries; i++) {
				try {
					return await run();
				} catch (error) {
					last = error;
				}
			}
			throw last;
		},
	};
}

describe("a web experiment's guardrails", () => {
	it("watch a limited credential's launch, and pause the experiment when its exceptions breach", async () => {
		const p = setup();
		const token = await limited(p, ["experiment:read", "experiment:write", "activity_log:read"]);
		const made = await p.call(
			"POST",
			"/v0/web_experiments",
			{ name: "Krypton", variants: SUPERMAN },
			token,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = String(made.body.id);
		expect(
			(await p.call("POST", `/v0/web_experiments/${id}/launch`, undefined, token)).status,
		).toBe(200);

		const watching = await p.call("GET", `/v0/experiments/${id}/guardrails`, undefined, token);
		expect(watching.status, JSON.stringify(watching.body)).toBe(200);
		expect(watching.body).toMatchObject({
			scope: "Experiment",
			watch: { status: "watching", limited: true },
		});

		p.later(15 * MINUTE);
		const { due, asked } = await breachEverything(p, "control", "test");
		expect(due).toHaveLength(1);
		// Its exceptions per exposed one, its variants against control.
		expect(asked[0]).toMatchObject({
			kind: "experiment",
			variants: ["control", "test"],
			metric: {
				type: "mean",
				// The client's exceptions and the server's: its Workers' errors Cloudflare's Issues read.
				source: {
					event: null,
					filters: [
						{
							type: "event_metadata",
							key: "event",
							operator: "exact",
							value: ["$exception", "$cloudflare_issue_occurrence"],
						},
					],
				},
			},
		});
		const [paused] = await p.entries(`scope=Experiment&item_id=${id}`);
		expect(paused).toMatchObject({
			activity: "paused",
			principal: { id: "system" },
			exposure: "decrease",
		});
		const flag = await p.call("GET", `/v0/flags/${made.body.feature_flag_key}`);
		const rule = ((flag.body.filters as Json).rules as Json[]).find(
			(one) => one.rule_type === "experiment",
		);
		expect(rule?.paused).toBe(true);
	});
});

describe("a survey's guardrails", () => {
	it("watch a limited credential's launch, and stop the survey when its flag's exceptions breach: its flags follow it", async () => {
		const p = setup();
		const token = await limited(p, [
			"survey:read",
			"survey:write",
			"feature_flag:read",
			"activity_log:read",
		]);
		// Its targeting a rung's share: a launch the agent policy lets a limited credential make.
		const made = await p.call(
			"POST",
			"/v0/surveys",
			{ name: "Pulse", type: "popover", targeting_flag_filters: someShare(1) },
			token,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const survey = String(made.body.id);
		const targeting = made.body.targeting_flag as Json;
		p.later(MINUTE);
		expect((await p.call("POST", `/v0/surveys/${survey}/launch`, undefined, token)).status).toBe(
			200,
		);
		const watching = await p.call("GET", `/v0/flags/${targeting.key}/guardrails`, undefined, token);
		expect(watching.status, JSON.stringify(watching.body)).toBe(200);
		expect(watching.body).toMatchObject({ watch: { status: "watching", limited: true } });

		p.later(15 * MINUTE);
		// Its targeting flag and its own, each served against those it missed.
		const { due, asked } = await breachEverything(p, "not_served", "true");
		expect(due).toHaveLength(2);
		expect(asked[0]).toMatchObject({ variants: ["not_served", "true"], baseline: "not_served" });

		const stopped = await p.call("GET", `/v0/surveys/${survey}`);
		expect(Date.parse(String(stopped.body.end_date))).toBe(p.now());
		for (const flag of [targeting, made.body.internal_targeting_flag as Json]) {
			expect((await p.call("GET", `/v0/flags/${flag.key}`)).body.active).toBe(false);
		}
		const [rolledBack] = await p.entries(`scope=FeatureFlag&item_id=${targeting.id}`);
		expect(rolledBack).toMatchObject({
			activity: "disabled",
			principal: { id: "system", label: "Plovent guardrails" },
			exposure: "decrease",
			links: { owner: `survey/${survey}` },
			reversible: false,
		});
		const after = await p.call("GET", `/v0/flags/${targeting.key}/guardrails`);
		expect(after.body.watch).toMatchObject({
			status: "rolled_back",
			rollback: { action: "turned_off", entry: rolledBack?.id },
		});
	});
});

describe("an early access feature's guardrails", () => {
	it("watch a move to beta, and turn its flag off when it breaches, its stage kept", async () => {
		const p = setup();
		// A limited credential's move to beta is a person's to make (`ownerpolicy.node.test.ts`):
		// watched here where the project watches full access's widenings too.
		const watched = await p.call("PATCH", "/v0/project/settings", {
			guardrails: { full_access: true },
		});
		expect(watched.status, JSON.stringify(watched.body)).toBe(200);
		const made = await p.call("POST", "/v0/early_access_features", {
			name: "Turbo",
			description: "Faster.",
			stage: "concept",
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const feature = String(made.body.id);
		const flag = made.body.feature_flag as Json;
		p.later(MINUTE);
		const beta = await p.call("PATCH", `/v0/early_access_features/${feature}`, { stage: "beta" });
		expect(beta.status, JSON.stringify(beta.body)).toBe(200);
		const [opened] = await p.entries(`scope=FeatureFlag&item_id=${flag.id}`);
		expect(opened).toMatchObject({ activity: "updated", exposure: "increase", limited: false });

		p.later(15 * MINUTE);
		const { due } = await breachEverything(p, "not_served", "true");
		expect(due).toHaveLength(1);
		// Its opt-ins' rules were not there before: the flag goes off, not back to its rules.
		const read = await p.call("GET", `/v0/flags/${flag.key}`);
		expect(read.body.active).toBe(false);
		expect(((read.body.filters as Json).rules as Json[]).length).toBe(3);
		const [rolledBack] = await p.entries(`scope=FeatureFlag&item_id=${flag.id}`);
		expect(rolledBack).toMatchObject({
			activity: "disabled",
			principal: { id: "system", label: "Plovent guardrails" },
			exposure: "decrease",
			reversible: true,
		});
		expect(rolledBack?.links).not.toHaveProperty("owner");
		const kept = await p.call("GET", `/v0/early_access_features/${feature}`);
		expect(kept.body.stage).toBe("beta");
	});
});
