// The agent policy on the routes that change whom flags reach through what
// owns them, or reads them (API.md §5.45; `ownerpolicy.ts`): web experiments,
// surveys, early access features and cohorts. A limited credential is held
// there as on the flags' and experiments' own routes, each refusal naming its
// template, and what is refused is asked of a person where the project has
// approvals on. Narrowing never waits.

import { type GuardrailRun, type PointSteps, runGuardrailCheck } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";
import type { People } from "./people.ts";
import { experimentFilters } from "./savedexperiments.fixture.ts";

const MINUTE = 60_000;

/** The auth Worker's approval page, where a person decides a request (§5.45). */
const PAGE = (id: number, project: string) =>
	`https://auth.example.com/approve?request=${id}&project=${project}`;

function setup(options: Parameters<typeof libraryProject>[1] = {}) {
	const p = libraryProject(nodeSql(), {
		// The points' Workflow bound: guardrails are checked, and hold an agent after a rollback.
		experimentPoints: { start: async () => {} },
		approvalPage: PAGE,
		...options,
	});
	/** A token: a person's has full access; an agent's is limited, as every token is unless it says. */
	const token = async (scopes: string[], agent = true) => {
		const made = await p.call("POST", "/v0/tokens", {
			label: agent ? "an agent" : "a person",
			scopes,
			...(agent ? {} : { full_access: true }),
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body.token as string;
	};
	/** The project's approvals turned off: the policy's refusals stand. */
	const noApprovals = async () => {
		const set = await p.call("PATCH", "/v0/project/settings", {
			agent_writes: { approvals: false },
		});
		expect(set.status, JSON.stringify(set.body)).toBe(200);
	};
	/** No guardrails: a widening waits on the dwell alone, not on a check of the last one. */
	const noGuardrails = async () => {
		const set = await p.call("PATCH", "/v0/project/settings", { guardrails: { enabled: false } });
		expect(set.status, JSON.stringify(set.body)).toBe(200);
	};
	const entries = async (query: string) => {
		const listed = await p.call("GET", `/v0/activity?${query}&limit=50`);
		expect(listed.status, JSON.stringify(listed.body)).toBe(200);
		return listed.body.entries as Json[];
	};
	return { ...p, token, noApprovals, noGuardrails, entries };
}

/** A refusal that stands: its code, and its template named. */
function refused(answer: { status: number; body: Json }, status: number, code: string) {
	expect(answer.status, JSON.stringify(answer.body)).toBe(status);
	expect(answer.body).toMatchObject({ code, extra: { template: "custom", limited: true } });
	expect(String(answer.body.detail)).toContain("template");
}

/** A refusal asked of a person instead: the request, and what it was asked against. */
function asked(answer: { status: number; body: Json }, code: string) {
	expect(answer.status, JSON.stringify(answer.body)).toBe(202);
	expect(answer.body).toMatchObject({ approval_required: true, request: { refused: { code } } });
	return answer.body.request as Json;
}

const VARIANTS = (control: number, test: number) => ({
	control: { rollout_percentage: control, transforms: [] },
	test: {
		rollout_percentage: test,
		transforms: [{ selector: "h1", html: "Hello", text: "Hello" }],
	},
});

/** Targeting for some people: Rules v2, a targeted release. */
const someone = {
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "targeted_release",
			value: true,
			targeting: {
				properties: [{ key: "email", type: "person", value: "a@b.com", operator: "exact" }],
			},
		},
	],
};

/** Targeting for a share of some people. */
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

/** A flag reading a cohort: in it, or out of it. */
const readsCohort = (cohort: number, operator: "in" | "not_in" = "in") => ({
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "targeted_release",
			value: true,
			targeting: { properties: [{ type: "cohort", key: "id", value: cohort, operator }] },
		},
	],
});

const cohortFilters = (email: string) => ({
	properties: {
		type: "AND",
		values: [{ key: "email", value: email, type: "person", operator: "exact" }],
	},
});

const WEB = ["experiment:read", "experiment:write", "activity_log:read", "feature_flag:read"];
const SURVEYS = ["survey:read", "survey:write", "feature_flag:read", "activity_log:read"];
const FEATURES = ["early_access_feature:read", "early_access_feature:write", "activity_log:read"];
const COHORTS = ["cohort:read", "cohort:write", "activity_log:read"];

/** A Workflow's `step.do`, in memory. */
const steps: PointSteps = { do: (_name, _config, run) => run() };

describe("a web experiment, by a limited credential", () => {
	it("is made within the makes a day, its flag enrolling the ladder's first rung", async () => {
		const p = setup();
		const agent = await p.token(WEB);
		const made = await p.call(
			"POST",
			"/v0/web_experiments",
			{ name: "Hero", variants: VARIANTS(50, 50) },
			agent,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const flag = await p.call("GET", `/v0/flags/${made.body.feature_flag_key}`);
		expect((flag.body.filters as { rules: Json[] }).rules[0]).toMatchObject({
			rule_type: "experiment",
			rollout_percentage: 1,
		});
		// A person's enrolls everyone, as PostHog's.
		const person = await p.call("POST", "/v0/web_experiments", {
			name: "Banner",
			variants: VARIANTS(50, 50),
		});
		const theirs = await p.call("GET", `/v0/flags/${person.body.feature_flag_key}`);
		expect((theirs.body.filters as { rules: Json[] }).rules[0]).toMatchObject({
			rollout_percentage: 100,
		});
		await p.call("PATCH", "/v0/project/settings", { agent_writes: { creates_per_day: 1 } });
		const more = await p.call(
			"POST",
			"/v0/web_experiments",
			{ name: "Footer", variants: VARIANTS(50, 50) },
			agent,
		);
		// A wait is never asked of a person: the makes a day stand.
		refused(more, 429, "agent_creates");
	});

	it("launches its own at its rung; another's, made with full access, is a person's to launch", async () => {
		const p = setup();
		const agent = await p.token(WEB);
		const own = await p.call(
			"POST",
			"/v0/web_experiments",
			{ name: "Hero", variants: VARIANTS(50, 50) },
			agent,
		);
		const launched = await p.call("POST", `/v0/web_experiments/${own.body.id}/launch`, {}, agent);
		expect(launched.status, JSON.stringify(launched.body)).toBe(200);
		const theirs = await p.call("POST", "/v0/web_experiments", {
			name: "Banner",
			variants: VARIANTS(50, 50),
		});
		const request = asked(
			await p.call("POST", `/v0/web_experiments/${theirs.body.id}/launch`, {}, agent),
			"agent_not_yours",
		);
		expect(request).toMatchObject({
			scope: "Experiment",
			item_id: String(theirs.body.id),
			operation: "launchWebExperiment",
		});
		await p.noApprovals();
		refused(
			await p.call("POST", `/v0/web_experiments/${theirs.body.id}/launch`, {}, agent),
			403,
			"agent_not_yours",
		);
		// Its end narrows nothing, and is its own to make.
		expect((await p.call("POST", `/v0/web_experiments/${own.body.id}/end`, {}, agent)).status).toBe(
			200,
		);
	});

	it("widens a running split a rung at a time, after the dwell, under the ceiling; narrowing never waits", async () => {
		const p = setup();
		await p.noApprovals();
		await p.noGuardrails();
		const agent = await p.token(WEB);
		const made = await p.call(
			"POST",
			"/v0/web_experiments",
			{ name: "Hero", variants: VARIANTS(90, 10) },
			agent,
		);
		const id = String(made.body.id);
		expect((await p.call("POST", `/v0/web_experiments/${id}/launch`, {}, agent)).status).toBe(200);
		const split = (control: number, test: number) =>
			p.call("PATCH", `/v0/web_experiments/${id}`, { variants: VARIANTS(control, test) }, agent);
		// The launch was a widening: the next waits the dwell.
		refused(await split(75, 25), 429, "agent_dwell");
		p.later(31 * MINUTE);
		expect((await split(75, 25)).status).toBe(200);
		const [widened] = await p.entries(`scope=Experiment&item_id=${id}`);
		expect(widened).toMatchObject({ activity: "updated", exposure: "increase", limited: true });
		// A widening of its split waits the dwell too.
		refused(await split(50, 50), 429, "agent_dwell");
		p.later(31 * MINUTE);
		refused(await split(0, 100), 403, "agent_ceiling");
		expect((await split(50, 50)).status).toBe(200);
		p.later(31 * MINUTE);
		refused(await split(40, 60), 403, "agent_ceiling");
		// Back toward the control: never held, and no wait.
		const narrowed = await split(80, 20);
		expect(narrowed.status, JSON.stringify(narrowed.body)).toBe(200);
		const [back] = await p.entries(`scope=Experiment&item_id=${id}`);
		expect(back).toMatchObject({ exposure: "decrease" });
	});

	it("is judged, its flag turned back on, by a split moved while the flag was off", async () => {
		const p = setup();
		await p.noApprovals();
		await p.noGuardrails();
		const agent = await p.token([...WEB, "feature_flag:write"]);
		const made = await p.call(
			"POST",
			"/v0/web_experiments",
			{ name: "Hero", variants: VARIANTS(90, 10) },
			agent,
		);
		const id = String(made.body.id);
		const key = made.body.feature_flag_key as string;
		expect((await p.call("POST", `/v0/web_experiments/${id}/launch`, {}, agent)).status).toBe(200);
		const split = (control: number, test: number) =>
			p.call("PATCH", `/v0/web_experiments/${id}`, { variants: VARIANTS(control, test) }, agent);
		const turn = (to: "enable" | "disable") => p.call("POST", `/v0/flags/${key}/${to}`, {}, agent);
		// Off, its split moves no one, so its own route holds none of it.
		expect((await turn("disable")).status).toBe(200);
		expect((await split(0, 100)).status).toBe(200);
		p.later(31 * MINUTE);
		// Back on, the test variant would have ten times what it had when the flag last served.
		refused(await turn("enable"), 403, "agent_ceiling");
		// With the split it served with, it is turned back on as before.
		expect((await split(90, 10)).status).toBe(200);
		expect((await turn("enable")).status).toBe(200);
	});

	it("is held after its guardrails roll it back, until a person changes it", async () => {
		const p = setup();
		await p.noApprovals();
		const agent = await p.token(WEB);
		const made = await p.call(
			"POST",
			"/v0/web_experiments",
			{ name: "Hero", variants: VARIANTS(90, 10) },
			agent,
		);
		const id = String(made.body.id);
		expect((await p.call("POST", `/v0/web_experiments/${id}/launch`, {}, agent)).status).toBe(200);
		// Its next widening waits for its guardrails' first check.
		refused(
			await p.call("PATCH", `/v0/web_experiments/${id}`, { variants: VARIANTS(75, 25) }, agent),
			429,
			"agent_guardrail_pending",
		);
		p.later(15 * MINUTE);
		for (const run of await p.flags.guardrails({ op: "due", now: p.now() })) {
			await runGuardrailCheck(
				steps,
				p.flags as never,
				{
					ask: async () => ({
						kind: "experiment",
						results: {
							baseline: { key: "control", number_of_samples: 800, validation_failures: [] },
							variant_results: [
								{
									key: "test",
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
					}),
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
		p.later(31 * MINUTE);
		refused(
			await p.call("PATCH", `/v0/web_experiments/${id}`, { variants: VARIANTS(75, 25) }, agent),
			403,
			"agent_guardrail_breached",
		);
	});

	it("is held to the project's increases an hour, and shipped only where the ceiling is everyone", async () => {
		const p = setup();
		await p.noApprovals();
		await p.noGuardrails();
		const set = await p.call("PATCH", "/v0/project/settings", {
			agent_writes: { increases_per_hour: 1 },
		});
		expect(set.status, JSON.stringify(set.body)).toBe(200);
		const agent = await p.token(WEB);
		const make = async (name: string) =>
			(await p.call("POST", "/v0/web_experiments", { name, variants: VARIANTS(50, 50) }, agent))
				.body.id;
		const one = await make("One");
		const two = await make("Two");
		expect((await p.call("POST", `/v0/web_experiments/${one}/launch`, {}, agent)).status).toBe(200);
		refused(
			await p.call("POST", `/v0/web_experiments/${two}/launch`, {}, agent),
			429,
			"agent_rate",
		);
		// Shipping serves a variant to everyone, through the experiments it is one of.
		refused(
			await p.call("POST", `/v0/experiments/${one}/ship_variant`, { variant_key: "test" }, agent),
			403,
			"agent_no_ship",
		);
	});

	it("is never deleted by one: a person's to delete", async () => {
		const p = setup();
		const agent = await p.token(WEB);
		const made = await p.call(
			"POST",
			"/v0/web_experiments",
			{ name: "Hero", variants: VARIANTS(50, 50) },
			agent,
		);
		const request = asked(
			await p.call("DELETE", `/v0/web_experiments/${made.body.id}`, undefined, agent),
			"agent_no_delete",
		);
		expect(request).toMatchObject({ operation: "deleteWebExperiment", scope: "Experiment" });
		await p.noApprovals();
		refused(
			await p.call("DELETE", `/v0/web_experiments/${made.body.id}`, undefined, agent),
			403,
			"agent_no_delete",
		);
	});
});

describe("a survey, by a limited credential", () => {
	it("is made, changed and stopped freely while it reaches no one more", async () => {
		const p = setup();
		const agent = await p.token(SURVEYS);
		const made = await p.call(
			"POST",
			"/v0/surveys",
			{ name: "Pulse", type: "popover", targeting_flag_filters: someone },
			agent,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const changed = await p.call(
			"PATCH",
			`/v0/surveys/${made.body.id}`,
			{ description: "How are we doing?" },
			agent,
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect((await p.call("POST", `/v0/surveys/${made.body.id}/stop`, {}, agent)).status).toBe(200);
		expect((await p.call("DELETE", `/v0/surveys/${made.body.id}`, undefined, agent)).status).toBe(
			204,
		);
	});

	it("launched to everyone its targeting reaches is a person's: a request, or refused without approvals", async () => {
		const p = setup();
		const agent = await p.token(SURVEYS);
		const made = await p.call(
			"POST",
			"/v0/surveys",
			{ name: "Pulse", type: "popover", targeting_flag_filters: someone },
			agent,
		);
		const survey = String(made.body.id);
		const targeting = made.body.targeting_flag as Json;
		const request = asked(
			await p.call("POST", `/v0/surveys/${survey}/launch`, {}, agent),
			"agent_unmeasured",
		);
		// Asked against the flag it widens, linking the survey; decided on the approval page, by a
		// person whose cap holds `survey:write`, or with their own token.
		expect(request).toMatchObject({
			scope: "FeatureFlag",
			item_id: String(targeting.id),
			operation: "launchSurvey",
			links: { owner: `survey/${survey}` },
			approve_url: PAGE(request.id as number, "test"),
		});
		expect(String((request.refused as Json).detail)).toContain("launches the survey Pulse");
		const [requested] = await p.entries(`scope=FeatureFlag&item_id=${targeting.id}`);
		expect(requested).toMatchObject({
			activity: "requested",
			links: { owner: `survey/${survey}` },
		});
		// Not changed: the survey waits for a person.
		expect((await p.call("GET", `/v0/surveys/${survey}`)).body.start_date).toBeNull();
		await p.noApprovals();
		refused(
			await p.call("POST", `/v0/surveys/${survey}/launch`, {}, agent),
			403,
			"agent_unmeasured",
		);
		// Made running is a launch too.
		refused(
			await p.call(
				"POST",
				"/v0/surveys",
				{
					name: "Running",
					type: "popover",
					targeting_flag_filters: someone,
					start_date: new Date(p.now()).toISOString(),
				},
				agent,
			),
			403,
			"agent_unmeasured",
		);
	});

	it("is launched at its targeting's rung, and rolled out rung by rung after the dwell", async () => {
		const p = setup();
		await p.noApprovals();
		await p.noGuardrails();
		const agent = await p.token(SURVEYS);
		const made = await p.call(
			"POST",
			"/v0/surveys",
			{ name: "Pulse", type: "popover", targeting_flag_filters: someShare(1) },
			agent,
		);
		const survey = String(made.body.id);
		const launched = await p.call("POST", `/v0/surveys/${survey}/launch`, {}, agent);
		expect(launched.status, JSON.stringify(launched.body)).toBe(200);
		const targeting = (to: number) =>
			p.call("PATCH", `/v0/surveys/${survey}`, { targeting_flag_filters: someShare(to) }, agent);
		refused(await targeting(5), 429, "agent_dwell");
		p.later(31 * MINUTE);
		refused(await targeting(25), 403, "agent_ladder");
		expect((await targeting(5)).status).toBe(200);
		p.later(31 * MINUTE);
		// Taking its targeting away shows it to everyone: no rung measures that.
		refused(
			await p.call("PATCH", `/v0/surveys/${survey}`, { remove_targeting_flag: true }, agent),
			403,
			"agent_unmeasured",
		);
		// Narrowing never waits.
		expect((await targeting(1)).status).toBe(200);
	});

	it("is launched by a person approving the request, as theirs, with the survey's write scope", async () => {
		const p = setup();
		const agent = await p.token(SURVEYS);
		const made = await p.call(
			"POST",
			"/v0/surveys",
			{ name: "Pulse", type: "popover", targeting_flag_filters: someone },
			agent,
		);
		const request = asked(
			await p.call("POST", `/v0/surveys/${made.body.id}/launch`, {}, agent),
			"agent_unmeasured",
		);
		const flagsOnly = await p.token(["feature_flag:write", "activity_log:read"], false);
		const denied = await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, flagsOnly);
		expect(denied.status, JSON.stringify(denied.body)).toBe(403);
		const person = await p.token(["survey:write", "activity_log:read"], false);
		const approved = await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect(approved.body).toMatchObject({ applied: true, request: { status: "applied" } });
		expect((await p.call("GET", `/v0/surveys/${made.body.id}`)).body.start_date).not.toBeNull();
		const targeting = made.body.targeting_flag as Json;
		const [enabled] = await p.entries(`scope=FeatureFlag&item_id=${targeting.id}`);
		expect(enabled).toMatchObject({
			activity: "enabled",
			limited: false,
			links: { owner: `survey/${made.body.id}`, request: String(request.id) },
		});
	});
});

describe("an early access feature, by a limited credential", () => {
	it("is made at a stage no one opts into; made where they do, or moved there, a person's", async () => {
		const p = setup();
		const agent = await p.token(FEATURES);
		const concept = await p.call(
			"POST",
			"/v0/early_access_features",
			{ name: "Turbo", description: "Faster.", stage: "concept" },
			agent,
		);
		expect(concept.status, JSON.stringify(concept.body)).toBe(201);
		const request = asked(
			await p.call(
				"PATCH",
				`/v0/early_access_features/${concept.body.id}`,
				{ stage: "beta" },
				agent,
			),
			"agent_unmeasured",
		);
		const flag = concept.body.feature_flag as Json;
		expect(request).toMatchObject({
			scope: "FeatureFlag",
			item_id: String(flag.id),
			operation: "updateFeature",
			links: { owner: `early_access_feature/${concept.body.id}` },
			approve_url: PAGE(request.id as number, "test"),
		});
		expect(String((request.refused as Json).detail)).toContain("whoever opted in");
		await p.noApprovals();
		refused(
			await p.call(
				"POST",
				"/v0/early_access_features",
				{ name: "Nitro", description: "Fastest.", stage: "beta" },
				agent,
			),
			403,
			"agent_unmeasured",
		);
	});

	it("is narrowed freely, and released to everyone only by a person", async () => {
		const p = setup();
		await p.noApprovals();
		const agent = await p.token(FEATURES);
		const beta = await p.call("POST", "/v0/early_access_features", {
			name: "Turbo",
			description: "Faster.",
			stage: "beta",
		});
		refused(
			await p.call(
				"PATCH",
				`/v0/early_access_features/${beta.body.id}`,
				{ stage: "general-availability", rollout_to_all: true },
				agent,
			),
			403,
			"agent_unmeasured",
		);
		const back = await p.call(
			"PATCH",
			`/v0/early_access_features/${beta.body.id}`,
			{ stage: "concept" },
			agent,
		);
		expect(back.status, JSON.stringify(back.body)).toBe(200);
	});
});

describe("a cohort, by a limited credential", () => {
	it("no running flag reads is anyone's to change", async () => {
		const p = setup();
		const agent = await p.token(COHORTS);
		const made = await p.call(
			"POST",
			"/v0/cohorts",
			{ name: "Ada's", filters: cohortFilters("ada@a.b") },
			agent,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const changed = await p.call(
			"PATCH",
			`/v0/cohorts/${made.body.id}`,
			{ filters: cohortFilters("bob@a.b") },
			agent,
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		// An inactive flag reaches no one: its cohort is still anyone's.
		const off = await p.call("POST", "/v0/flags", {
			key: "off",
			filters: readsCohort(made.body.id as number),
			active: false,
		});
		expect(off.status, JSON.stringify(off.body)).toBe(201);
		expect(
			(
				await p.call(
					"PATCH",
					`/v0/cohorts/${made.body.id}`,
					{ filters: cohortFilters("cy@a.b") },
					agent,
				)
			).status,
		).toBe(200);
	});

	it("a running flag reads is a person's to redefine, the request saying whom it reaches; its name is anyone's", async () => {
		const p = setup();
		const agent = await p.token(COHORTS);
		const cohort = await p.call("POST", "/v0/cohorts", {
			name: "Ada's",
			filters: cohortFilters("ada@a.b"),
		});
		const id = cohort.body.id as number;
		// Read through another cohort, too.
		const outer = await p.call("POST", "/v0/cohorts", {
			name: "Outer",
			filters: {
				properties: { type: "AND", values: [{ key: "id", value: id, type: "cohort" }] },
			},
		});
		expect(outer.status, JSON.stringify(outer.body)).toBe(201);
		await p.call("POST", "/v0/flags", {
			key: "beta",
			filters: readsCohort(outer.body.id as number),
		});
		const request = asked(
			await p.call("PATCH", `/v0/cohorts/${id}`, { filters: cohortFilters("bob@a.b") }, agent),
			"agent_cohort_read",
		);
		expect(request).toMatchObject({
			scope: "Cohort",
			item_id: String(id),
			version: 1,
			operation: "updateCohort",
			approve_url: PAGE(request.id as number, "test"),
		});
		expect(String((request.refused as Json).detail)).toContain("running flag beta");
		const renamed = await p.call("PATCH", `/v0/cohorts/${id}`, { name: "Ada's people" }, agent);
		expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
		await p.noApprovals();
		const standing = await p.call(
			"PATCH",
			`/v0/cohorts/${id}`,
			{ filters: cohortFilters("bob@a.b") },
			agent,
		);
		refused(standing, 403, "agent_cohort_read");
		expect(standing.body.extra).toMatchObject({ cohort: id, flags: [{ key: "beta" }] });
	});

	it("a running flag reads is a person's to add people to, or take them out of", async () => {
		const p = setup();
		await p.noApprovals();
		const agent = await p.token(COHORTS);
		const cohort = await p.call("POST", "/v0/cohorts", { name: "Testers", is_static: true });
		const id = cohort.body.id as number;
		await p.call("POST", "/v0/flags", { key: "beta", filters: readsCohort(id, "not_in") });
		const added = await p.call(
			"POST",
			`/v0/cohorts/${id}/persons`,
			{ person_ids: ["p1", "p2"] },
			agent,
		);
		refused(added, 403, "agent_cohort_read");
		expect(String(added.body.detail)).toContain('Adding 2 people to the static cohort "Testers"');
		expect(added.body.extra).toMatchObject({ people: 2 });
		refused(
			await p.call("POST", `/v0/cohorts/${id}/persons/remove`, { person_ids: ["p1"] }, agent),
			403,
			"agent_cohort_read",
		);
	});

	it("is changed by a person approving the request, with the cohort's write scope; the record says it widened", async () => {
		const p = setup();
		const agent = await p.token(COHORTS);
		const cohort = await p.call("POST", "/v0/cohorts", {
			name: "Ada's",
			filters: cohortFilters("ada@a.b"),
		});
		const id = cohort.body.id as number;
		await p.call("POST", "/v0/flags", { key: "beta", filters: readsCohort(id) });
		const request = asked(
			await p.call("PATCH", `/v0/cohorts/${id}`, { filters: cohortFilters("bob@a.b") }, agent),
			"agent_cohort_read",
		);
		const flagsOnly = await p.token(["feature_flag:write", "activity_log:read"], false);
		expect(
			(await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, flagsOnly)).status,
		).toBe(403);
		const person = await p.token(["cohort:write", "activity_log:read"], false);
		const approved = await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		const [changed] = await p.entries(`scope=Cohort&item_id=${id}`);
		expect(changed).toMatchObject({
			activity: "updated",
			limited: false,
			exposure: "increase",
			links: { request: String(request.id) },
			reversible: true,
		});
		// A change no running flag reads reaches no one.
		const lone = await p.call("POST", "/v0/cohorts", {
			name: "Lone",
			filters: cohortFilters("cy@a.b"),
		});
		await p.call("PATCH", `/v0/cohorts/${lone.body.id}`, { filters: cohortFilters("di@a.b") });
		const [quiet] = await p.entries(`scope=Cohort&item_id=${lone.body.id}`);
		expect(quiet).toMatchObject({ activity: "updated", exposure: "none" });
	});

	it("shows whom a request would add only to whoever could decide it, while it waits: anyone else reads how many", async () => {
		// People who answer to an address each, and to their ids; one address and one id are no one's.
		const byAddress: Record<string, string> = {
			"ada@example.com": "person-ada",
			"grace@example.com": "person-grace",
		};
		const alive = new Set(["person-ada", "person-grace", "person-linus"]);
		const people: People = {
			byDistinctId: async (distinctId) => {
				const id = byAddress[distinctId];
				return id
					? {
							id,
							distinct_ids: [distinctId],
							properties: {},
							created_at: 0,
							is_identified: true,
							last_seen_at: null,
						}
					: null;
			},
			byId: async () => null,
			erase: async () => ({}),
			erasures: async () => null,
			cohortMembership: async (personId) => (alive.has(personId) ? personId : null),
		};
		const p = setup({ people });
		const agent = await p.token(COHORTS);
		const reader = await p.token(["activity_log:read"]);
		// Full access, and not what the call needs: no decider of it.
		const flagsOnly = await p.token(["feature_flag:write", "activity_log:read"], false);
		const person = await p.token(["cohort:write", "activity_log:read"], false);
		const cohort = await p.call("POST", "/v0/cohorts", { name: "Testers", is_static: true });
		const id = cohort.body.id as number;
		await p.call("POST", "/v0/flags", { key: "beta", filters: readsCohort(id) });
		const sent = {
			person_ids: ["person-linus", "person-nobody"],
			distinct_ids: ["ada@example.com", "grace@example.com", "stranger@example.com"],
		};
		const counted = { person_ids: { count: 2 }, distinct_ids: { count: 3 } };
		// What the agent is answered: what it asked, by how many, never by whom.
		const answered = await p.call("POST", `/v0/cohorts/${id}/persons`, sent, agent);
		const request = asked(answered, "agent_cohort_read");
		expect(request.body).toEqual(counted);
		/** Every read of the request by this token, as text. */
		const read = async (token: string) => {
			const answers = [];
			for (const path of ["/v0/approvals", `/v0/approvals/${request.id}`]) {
				const got = await p.call("GET", path, undefined, token);
				expect(got.status, JSON.stringify(got.body)).toBe(200);
				answers.push(JSON.stringify(got.body));
			}
			return answers.join("\n");
		};
		const names = (text: string) => /person-|@example\.com/.test(text);
		/** A request as the store keeps it, read from the store. */
		const kept = async (requested: unknown) =>
			JSON.stringify(await p.flags.requests({ op: "get", id: Number(requested), now: p.now() }));
		expect(names(JSON.stringify(answered.body))).toBe(false);
		for (const token of [agent, reader, flagsOnly]) expect(names(await read(token))).toBe(false);
		expect(await read(reader)).toContain('"distinct_ids":{"count":3}');
		// What is shown is no call: sent as one, it is refused, and changes nothing.
		const echoed = await p.call("POST", `/v0/cohorts/${id}/persons`, counted, agent);
		expect(echoed.status, JSON.stringify(echoed.body)).toBe(400);
		// Whoever could decide it is shown whom it would add, to see what they would approve.
		const waiting = await p.call("GET", `/v0/approvals/${request.id}`, undefined, person);
		expect(waiting.body.body).toEqual(sent);
		const listed = await p.call("GET", "/v0/approvals", undefined, person);
		expect((listed.body.requests as Json[])[0]?.body).toEqual(sent);
		// Waiting, the store keeps the call whole: it is what approving makes.
		expect(names(await kept(request.id))).toBe(true);
		// Approved, it is made as it was asked; its own answer is the approver's, whole, as the call's is.
		const approved = await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect(approved.body.answer).toEqual({
			count: 3,
			persons: ["person-linus", "person-ada", "person-grace"],
			not_found: ["person-nobody", "stranger@example.com"],
		});
		// Decided, the request names no one to anyone, in its call or in what making it answered.
		const result = {
			status: 200,
			body: { count: 3, persons: { count: 3 }, not_found: { count: 2 } },
		};
		expect(approved.body.request).toMatchObject({ status: "applied", body: counted, result });
		expect(names(JSON.stringify(approved.body.request))).toBe(false);
		for (const token of [agent, reader, flagsOnly, person]) {
			expect(names(await read(token))).toBe(false);
		}
		const applied = await p.call("GET", `/v0/approvals/${request.id}`, undefined, agent);
		expect(applied.body).toMatchObject({ status: "applied", body: counted, result });
		// Nor does the store, from the write that decided it: an erasure has no one to reach in it.
		expect(names(await kept(request.id))).toBe(false);
		// The record of the change names who was added by person id, as any such change's does: never an address.
		const entries = await p.entries(`scope=Cohort&item_id=${id}`);
		expect(entries[0]).toMatchObject({
			activity: "members_added",
			links: { request: String(request.id) },
		});
		const added = await p.call("GET", `/v0/activity/${entries[0]?.id}`, undefined, reader);
		expect(added.body.after).toMatchObject({
			persons_added: ["person-linus", "person-ada", "person-grace"],
		});
		expect(JSON.stringify([entries, added.body])).not.toContain("@example.com");
		// And the request's own entries, kept beside it, hold nothing of its call.
		for (const entry of entries.slice(1)) {
			const one = await p.call("GET", `/v0/activity/${entry.id}`, undefined, reader);
			expect(names(JSON.stringify(one.body)), String(entry.activity)).toBe(false);
		}
		// Taking people out is shown the same, and denied, the same again.
		const out = asked(
			await p.call(
				"POST",
				`/v0/cohorts/${id}/persons/remove`,
				{ distinct_ids: ["ada@example.com"] },
				agent,
			),
			"agent_cohort_read",
		);
		expect(out.body).toEqual({ distinct_ids: { count: 1 } });
		expect((await p.call("GET", `/v0/approvals/${out.id}`, undefined, person)).body.body).toEqual({
			distinct_ids: ["ada@example.com"],
		});
		const denied = await p.call("POST", `/v0/approvals/${out.id}/deny`, {}, person);
		expect(denied.status, JSON.stringify(denied.body)).toBe(200);
		expect(denied.body.request).toMatchObject({
			status: "denied",
			body: { distinct_ids: { count: 1 } },
			result: null,
		});
		for (const token of [agent, reader, person]) expect(names(await read(token))).toBe(false);
		expect(names(await kept(out.id))).toBe(false);
		// One no person decides in its time is kept so too, from when it expires.
		const late = asked(
			await p.call(
				"POST",
				`/v0/cohorts/${id}/persons`,
				{ distinct_ids: ["grace@example.com"] },
				agent,
			),
			"agent_cohort_read",
		);
		expect(names(await kept(late.id))).toBe(true);
		p.later(25 * 60 * MINUTE);
		const expired = await p.call("GET", `/v0/approvals/${late.id}`, undefined, person);
		expect(expired.body).toMatchObject({ status: "expired", body: { distinct_ids: { count: 1 } } });
		expect(names(await kept(late.id))).toBe(false);
	});

	it("keeps a long answer as it is shown, how many, where one kept whole was cut as text and is not shown", async () => {
		const people: People = {
			byDistinctId: async () => null,
			byId: async () => null,
			erase: async () => ({}),
			erasures: async () => null,
			cohortMembership: async () => null,
		};
		const p = setup({ people });
		const agent = await p.token(COHORTS);
		const person = await p.token(["cohort:write", "activity_log:read"], false);
		const cohort = await p.call("POST", "/v0/cohorts", { name: "Testers", is_static: true });
		const id = cohort.body.id as number;
		await p.call("POST", "/v0/flags", { key: "beta", filters: readsCohort(id) });
		// A hundred addresses no one answers to, each long: the answer naming them is past what a request keeps.
		const strangers = Array.from({ length: 100 }, (_, i) => `${"x".repeat(170)}${i}@example.com`);
		const request = asked(
			await p.call("POST", `/v0/cohorts/${id}/persons`, { distinct_ids: strangers }, agent),
			"agent_cohort_read",
		);
		const approved = await p.call("POST", `/v0/approvals/${request.id}/approve`, {}, person);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect((approved.body.answer as Json).not_found).toHaveLength(100);
		for (const token of [agent, person]) {
			const read = await p.call("GET", `/v0/approvals/${request.id}`, undefined, token);
			expect(read.body).toMatchObject({
				status: "applied",
				body: { distinct_ids: { count: 100 } },
				result: {
					status: 200,
					body: { count: 0, persons: { count: 0 }, not_found: { count: 100 } },
				},
			});
			expect(JSON.stringify(read.body)).not.toContain("@example.com");
		}
		// A request decided before answers were kept as shown: its answer whole, cut as text.
		const before = asked(
			await p.call("POST", `/v0/cohorts/${id}/persons`, { distinct_ids: strangers }, agent),
			"agent_cohort_read",
		);
		const by = { id: "tok_ada", label: "Ada" };
		await p.flags.requests({ op: "claim", id: Number(before.id), by, note: null, now: p.now() });
		await p.flags.requests({
			op: "settle",
			id: Number(before.id),
			outcome: {
				status: "applied",
				entry: null,
				result: { status: 200, body: { count: 0, persons: [], not_found: strangers } },
			},
			now: p.now(),
		});
		for (const token of [agent, person]) {
			const read = await p.call("GET", `/v0/approvals/${before.id}`, undefined, token);
			expect(read.body).toMatchObject({ status: "applied", result: { status: 200, body: null } });
			expect(JSON.stringify(read.body)).not.toContain("@example.com");
		}
	});
});

describe("the experiments desk's exposure cohort", () => {
	it("is recorded as every cohort made is", async () => {
		const p = setup();
		const flag = await p.call("POST", "/v0/flags", {
			key: "exposed",
			filters: experimentFilters([
				{ key: "control", weight: 50 },
				{ key: "test", weight: 50 },
			]),
		});
		expect(flag.status, JSON.stringify(flag.body)).toBe(201);
		const experiment = await p.call("POST", "/v0/experiments", {
			name: "Exposed",
			feature_flag_key: "exposed",
			start_date: new Date(p.now()).toISOString(),
		});
		expect(experiment.status, JSON.stringify(experiment.body)).toBe(201);
		const made = await p.call("POST", `/v0/experiments/${experiment.body.id}/exposure_cohort`, {});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const cohort = made.body.cohort as Json;
		const [entry] = await p.entries(`scope=Cohort&item_id=${cohort.id}`);
		expect(entry).toMatchObject({
			activity: "created",
			item_key: 'Users exposed to experiment "Exposed"',
			reversible: false,
		});
	});
});
