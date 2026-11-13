// The activity record kept with each write (API.md §5.45), held to one set of
// cases twice: the project's FlagsDO, on Durable Object SQLite in workerd, and
// the in-memory store the API's own tests stand on. A change and its entry are
// kept together or not at all.

import { env } from "cloudflare:workers";
import {
	type ActivityNote,
	type FlagStore,
	MemoryFlagStore,
	objectFlagStore,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `activity${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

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

const PERSON: ActivityNote = {
	principal: { id: "tok_a", label: "a person" },
	template: "editor",
	limited: false,
	via: "api",
};
const AGENT: ActivityNote = {
	principal: { id: "oauth:u1", label: "an assistant" },
	template: "agent",
	limited: true,
	via: "mcp",
	tool: "create_flag",
};

describe.each(stores)("%s", (_name, open) => {
	it("keeps each flag write's entry with it: the flag before and after, who, and how", async () => {
		const store = open();
		const made = await store.create("beta", { filters: oneRule(0) }, "tok_a", 1_000, {
			note: PERSON,
		});
		if (!("flag" in made)) throw new Error(JSON.stringify(made));
		const changed = await store.update("beta", { filters: oneRule(25) }, 2_000, {
			note: { ...PERSON, activity: "rolled_out", reason: "launch day" },
			ifVersion: 1,
		});
		expect(changed && "flag" in changed).toBe(true);
		const { entries } = await store.activity({ op: "list", query: { limit: 10 } });
		expect(entries.map((entry) => [entry.activity, entry.exposure, entry.at])).toEqual([
			["rolled_out", "increase", 2_000],
			["created", "none", 1_000],
		]);
		const whole = await store.activity({ op: "get", id: entries[0]?.id as number });
		expect(whole).toMatchObject({
			item_key: "beta",
			item_id: String(made.flag.id),
			before_version: 1,
			after_version: 2,
			reason: "launch day",
		});
		expect(whole?.before).toMatchObject({ version: 1, agent_access: "none", agent_owned: false });
		expect(whole?.after).toMatchObject({ version: 2 });
	});

	it("records nothing for a write refused: a stale version, or a key taken", async () => {
		const store = open();
		await store.create("beta", { filters: oneRule(0) }, "tok_a", 1_000, { note: PERSON });
		const stale = await store.update("beta", { filters: oneRule(5) }, 2_000, {
			note: PERSON,
			ifVersion: 7,
		});
		expect(stale).toMatchObject({ refused: { status: 409, extra: { current_version: 1 } } });
		const taken = await store.create("beta", { filters: oneRule(0) }, "tok_a", 3_000, {
			note: PERSON,
		});
		expect(taken).toHaveProperty("refused");
		expect((await store.activity({ op: "list", query: { limit: 10 } })).entries).toHaveLength(1);
		expect((await store.get("beta"))?.version).toBe(1);
	});

	it("knows what an agent made, and what a person opened to agents with the flag's write", async () => {
		const store = open();
		const mine = await store.create("mine", { filters: oneRule(0) }, "oauth:u1", 1_000, {
			note: AGENT,
		});
		const theirs = await store.create("theirs", { filters: oneRule(5) }, "tok_a", 1_000, {
			note: PERSON,
		});
		if (!("flag" in mine) || !("flag" in theirs)) throw new Error("not made");
		expect(
			await store.activity({ op: "access", scope: "FeatureFlag", item_id: String(mine.flag.id) }),
		).toEqual({ owner: "limited", access: "none" });
		await store.update("theirs", { agent_access: "rollout" }, 2_000, { note: PERSON });
		expect(
			await store.activity({ op: "access", scope: "FeatureFlag", item_id: String(theirs.flag.id) }),
		).toEqual({ owner: "full", access: "rollout" });
		const opened = (await store.activity({ op: "list", query: { limit: 1 } })).entries[0];
		const whole = await store.activity({ op: "get", id: opened?.id as number });
		expect(whole?.before).toMatchObject({ agent_access: "none" });
		expect(whole?.after).toMatchObject({ agent_access: "rollout" });
	});

	it("keeps a delete's entry, the flag gone but its history kept", async () => {
		const store = open();
		const made = await store.create("gone", { filters: oneRule(10) }, "tok_a", 1_000, {
			note: PERSON,
		});
		if (!("flag" in made)) throw new Error("not made");
		expect(await store.delete("gone", 2_000, { note: PERSON })).toEqual({ deleted: true });
		const { entries } = await store.activity({
			op: "list",
			query: { limit: 10, scope: "FeatureFlag", item_id: String(made.flag.id) },
		});
		expect(entries.map((entry) => [entry.activity, entry.exposure, entry.reversible])).toEqual([
			["deleted", "decrease", false],
			["created", "increase", true],
		]);
	});

	it("keeps an experiment's writes, and its flag before and after where they wrote it", async () => {
		const store = open();
		const made = await store.experiments({
			op: "create",
			fields: { name: "Copy", feature_flag_key: "copy-flag", rollout_percentage: 1 },
			by: "oauth:u1",
			now: 1_000,
			note: { ...AGENT, tool: "create_experiment" },
		});
		if (!("read" in made)) throw new Error(JSON.stringify(made));
		const id = made.read.experiment.id;
		const launched = await store.experiments({
			op: "lifecycle",
			id,
			change: { action: "launch" },
			now: 2_000,
			note: { ...AGENT, tool: "launch_experiment" },
			if_version: made.read.experiment.version,
		});
		expect(launched && "read" in launched).toBe(true);
		const stale = await store.experiments({
			op: "lifecycle",
			id,
			change: { action: "pause" },
			now: 3_000,
			note: AGENT,
			if_version: 99,
		});
		expect(stale).toMatchObject({ refused: { status: 409 } });
		const { entries } = await store.activity({
			op: "list",
			query: { limit: 10, experiment_id: id },
		});
		expect(entries.map((entry) => [entry.scope, entry.activity, entry.at])).toEqual([
			["Experiment", "launched", 2_000],
			["Experiment", "created", 1_000],
		]);
		const launch = await store.activity({ op: "get", id: entries[0]?.id as number });
		expect(launch).toMatchObject({ exposure: "increase", reversible: "partly", limited: true });
		expect(launch?.flag_before).toBeTruthy();
		expect(launch?.flag_after).toBeTruthy();
		// What the agent made with it is its own: the experiment, and its flag.
		const flag = made.read.flag;
		expect(
			await store.activity({ op: "access", scope: "Experiment", item_id: String(id) }),
		).toEqual({
			owner: "limited",
			access: "none",
		});
		expect(
			await store.activity({ op: "access", scope: "FeatureFlag", item_id: String(flag?.id) }),
		).toEqual({ owner: "limited", access: "none" });
	});

	it("leaves a flag an agent's copy shares whose it was: only one made for the copy is the agent's", async () => {
		const store = open();
		const theirs = await store.experiments({
			op: "create",
			fields: { name: "Theirs", feature_flag_key: "their-flag" },
			by: "tok_a",
			now: 1_000,
			note: PERSON,
		});
		if (!("read" in theirs)) throw new Error(JSON.stringify(theirs));
		const accessOf = (scope: "Experiment" | "FeatureFlag", id: unknown) =>
			store.activity({ op: "access", scope, item_id: String(id) });
		// A copy sharing its source's rule: the copy is the agent's, the flag still the person's.
		const shared = await store.experiments({
			op: "duplicate",
			id: theirs.read.experiment.id,
			by: "oauth:u1",
			now: 2_000,
			note: { ...AGENT, tool: "duplicate_experiment" },
		});
		if (!shared || !("read" in shared)) throw new Error(JSON.stringify(shared));
		expect(shared.read.flag?.id).toBe(theirs.read.flag?.id);
		expect(await accessOf("Experiment", shared.read.experiment.id)).toEqual({
			owner: "limited",
			access: "none",
		});
		expect(await accessOf("FeatureFlag", theirs.read.flag?.id)).toEqual({
			owner: "full",
			access: "none",
		});
		// A copy onto a flag made for it: that flag is the agent's, and the person's as it was.
		const fresh = await store.experiments({
			op: "duplicate",
			id: theirs.read.experiment.id,
			feature_flag_key: "fresh-flag",
			by: "oauth:u1",
			now: 3_000,
			note: { ...AGENT, tool: "duplicate_experiment" },
		});
		if (!fresh || !("read" in fresh)) throw new Error(JSON.stringify(fresh));
		expect(await accessOf("FeatureFlag", fresh.read.flag?.id)).toEqual({
			owner: "limited",
			access: "none",
		});
		expect(await accessOf("FeatureFlag", theirs.read.flag?.id)).toEqual({
			owner: "full",
			access: "none",
		});
	});
});

/** Targeting for some people: Rules v2. */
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

const VARIANTS = {
	control: { transforms: [{ html: "", text: "A", selector: "h1" }], rollout_percentage: 50 },
	test: { transforms: [{ html: "", text: "B", selector: "h1" }], rollout_percentage: 50 },
};

const cohortFilters = (email: string) => ({
	properties: {
		type: "AND",
		values: [{ key: "email", value: email, type: "person", operator: "exact" }],
	},
});

// Every flag's owner, recorded as every other write (API.md §5.45).
describe.each(stores)("%s, every flag's owner", (_name, open) => {
	it("keeps a survey's flag writes, each linking the survey, with the survey's", async () => {
		const store = open();
		const made = await store.createSurvey(
			{ name: "Lifecycle", type: "popover", targeting_flag_filters: someone },
			"tok_a",
			1_000,
			{ note: PERSON },
		);
		if (!("survey" in made)) throw new Error(JSON.stringify(made));
		const owner = `survey/${made.survey.id}`;
		await store.surveyLifecycle(made.survey.id, "launch", 2_000, { note: PERSON });
		await store.deleteSurvey(made.survey.id, 3_000, { note: PERSON });
		const { entries } = await store.activity({
			op: "list",
			query: { limit: 20, scope: "FeatureFlag" },
		});
		expect(entries.every((entry) => entry.links.owner === owner)).toBe(true);
		expect(entries.map((entry) => [entry.activity, entry.at, entry.reversible])).toEqual([
			["deleted", 3_000, false],
			["deleted", 3_000, false],
			["enabled", 2_000, false],
			["enabled", 2_000, false],
			["created", 1_000, false],
			["created", 1_000, false],
		]);
		expect(entries.filter((entry) => entry.exposure === "increase")).toHaveLength(2);
	});

	it("keeps an early access feature's flag writes, linking the feature", async () => {
		const store = open();
		const made = await store.createFeature(
			{ name: "Sprocket", description: "d", stage: "alpha" },
			"tok_a",
			1_000,
			{ note: PERSON },
		);
		if (!("feature" in made)) throw new Error(JSON.stringify(made));
		await store.updateFeature(made.feature.id, { stage: "concept" }, "tok_a", 2_000, {
			note: PERSON,
		});
		const { entries } = await store.activity({
			op: "list",
			query: { limit: 20, scope: "FeatureFlag" },
		});
		expect(
			entries.map((entry) => [entry.activity, entry.at, entry.links.owner, entry.reversible]),
		).toEqual([
			["updated", 2_000, `early_access_feature/${made.feature.id}`, false],
			["created", 1_000, `early_access_feature/${made.feature.id}`, false],
		]);
	});

	it("keeps a web experiment's writes as an experiment's, its flag with them", async () => {
		const store = open();
		const made = await store.createWebExperiment(
			{ name: "Web", variants: VARIANTS },
			"tok_a",
			1_000,
			{
				note: PERSON,
			},
		);
		if (!("experiment" in made)) throw new Error(JSON.stringify(made));
		const id = made.experiment.id;
		await store.webExperimentLifecycle(id, "launch", 2_000, { note: PERSON });
		await store.deleteWebExperiment(id, 3_000, { note: PERSON });
		const { entries } = await store.activity({
			op: "list",
			query: { limit: 20, scope: "Experiment", item_id: String(id) },
		});
		expect(entries.map((entry) => [entry.activity, entry.at, entry.exposure])).toEqual([
			["deleted", 3_000, "none"],
			["launched", 2_000, "increase"],
			["created", 1_000, "none"],
		]);
		const created = await store.activity({ op: "get", id: entries[2]?.id as number });
		expect(created?.flag_after).toMatchObject({ active: false });
		expect(entries[0]).toMatchObject({ reversible: false, after_version: null });
	});

	it("keeps a cohort's changes, and none for a write refused as stale", async () => {
		const store = open();
		const made = await store.createCohort(
			{ name: "Ada's", filters: cohortFilters("ada@a.b") },
			"tok_a",
			1_000,
			{ note: PERSON },
		);
		if (!("cohort" in made)) throw new Error(JSON.stringify(made));
		const id = made.cohort.id;
		const changed = await store.updateCohort(id, { filters: cohortFilters("bob@a.b") }, 2_000, {
			note: AGENT,
			ifVersion: 1,
		});
		expect(changed && "cohort" in changed).toBe(true);
		const stale = await store.updateCohort(id, { name: "late" }, 2_500, {
			note: PERSON,
			ifVersion: 1,
		});
		expect(stale).toMatchObject({ refused: { status: 409 } });
		await store.deleteCohort(id, 3_000, { note: PERSON });
		const { entries } = await store.activity({
			op: "list",
			query: { limit: 20, scope: "Cohort" },
		});
		expect(
			entries.map((entry) => [entry.activity, entry.at, entry.limited, entry.reversible]),
		).toEqual([
			["deleted", 3_000, false, false],
			["updated", 2_000, true, true],
			["created", 1_000, false, false],
		]);
		const update = await store.activity({ op: "get", id: entries[1]?.id as number });
		expect(update).toMatchObject({ before_version: 1, after_version: 2, exposure: "none" });
		expect(update?.before).toMatchObject({ filters: cohortFilters("ada@a.b") });
		expect(update?.after).toMatchObject({ filters: cohortFilters("bob@a.b") });
		// A limited credential's cohort is no flag or experiment the agent policy counts.
		const stats = await store.activity({
			op: "stats",
			scope: "Cohort",
			item_id: String(id),
			now: 3_000,
		});
		expect(stats.creates_last_day).toBe(0);
	});
});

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
const readsCohort = (cohort: number, operator: "in" | "not_in") => ({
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

// What a write through an owner would do, planned in the store and not made, and what a
// cohort's change does to whom its readers reach (API.md §5.45; `ownereffect.ts`).
describe.each(stores)("%s, owners' effects", (_name, open) => {
	it("plans a survey's launch, rollout and loss of targeting without making any", async () => {
		const store = open();
		const targeted = await store.createSurvey(
			{ name: "Targeted", type: "popover", targeting_flag_filters: someone },
			"tok_a",
			1_000,
		);
		if (!("survey" in targeted)) throw new Error(JSON.stringify(targeted));
		const launch = await store.ownerEffect?.({
			op: "survey_lifecycle",
			id: targeted.survey.id,
			change: "launch",
			now: 2_000,
		});
		expect(launch).toMatchObject({ exposure: "increase", shares: null });
		expect((await store.getSurvey(targeted.survey.id))?.start_date).toBeNull();
		const shared = await store.createSurvey(
			{ name: "Shared", type: "popover", targeting_flag_filters: someShare(1) },
			"tok_a",
			1_000,
		);
		if (!("survey" in shared)) throw new Error(JSON.stringify(shared));
		const id = shared.survey.id;
		expect(
			await store.ownerEffect?.({ op: "survey_lifecycle", id, change: "launch", now: 2_000 }),
		).toMatchObject({
			exposure: "increase",
			flag: { id: shared.survey.targeting_flag_id },
			shares: [{ rule: 0, from: 0, to: 1 }],
		});
		await store.surveyLifecycle(id, "launch", 2_000);
		const rolled = await store.ownerEffect?.({
			op: "update_survey",
			id,
			fields: { targeting_flag_filters: someShare(5) },
			by: "tok_a",
			now: 3_000,
		});
		expect(rolled).toMatchObject({ exposure: "increase", shares: [{ rule: 0, from: 1, to: 5 }] });
		const lost = await store.ownerEffect?.({
			op: "update_survey",
			id,
			fields: { remove_targeting_flag: true },
			by: "tok_a",
			now: 3_000,
		});
		expect(lost).toMatchObject({ exposure: "increase", shares: null });
		expect(
			await store.ownerEffect?.({ op: "survey_lifecycle", id, change: "stop", now: 3_000 }),
		).toMatchObject({ exposure: "none" });
		expect(
			await store.ownerEffect?.({ op: "survey_lifecycle", id: "nope", change: "stop", now: 3_000 }),
		).toBeNull();
	});

	it("plans an early access feature's stage: enrolling is no rung's, leaving it none", async () => {
		const store = open();
		expect(
			await store.ownerEffect?.({
				op: "create_feature",
				fields: { name: "Turbo", description: "d", stage: "concept" },
				by: "tok_a",
				now: 1_000,
			}),
		).toMatchObject({ exposure: "none" });
		const made = await store.createFeature(
			{ name: "Turbo", description: "d", stage: "concept" },
			"tok_a",
			1_000,
		);
		if (!("feature" in made)) throw new Error(JSON.stringify(made));
		expect(
			await store.ownerEffect?.({
				op: "update_feature",
				id: made.feature.id,
				fields: { stage: "beta" },
				by: "tok_a",
				now: 2_000,
			}),
		).toMatchObject({
			exposure: "increase",
			shares: null,
			flag: { id: made.feature.feature_flag_id },
		});
	});

	it("records a static cohort's people added and taken out, and whom that reaches", async () => {
		const store = open();
		const made = await store.createCohort({ name: "Testers", is_static: true }, "tok_a", 1_000, {
			note: PERSON,
		});
		if (!("cohort" in made)) throw new Error(JSON.stringify(made));
		const id = made.cohort.id;
		// Read to keep them out: adding people narrows the flag, taking them out widens it.
		await store.create("beta", { filters: readsCohort(id, "not_in") as never }, "tok_a", 1_000);
		await store.recordMembers(id, ["p1", "p2"], true, 2_000, { note: AGENT });
		await store.recordMembers(id, ["p1"], false, 3_000, { note: PERSON });
		const { entries } = await store.activity({
			op: "list",
			query: { limit: 10, scope: "Cohort", item_id: String(id) },
		});
		expect(entries.map((entry) => [entry.activity, entry.exposure, entry.reversible])).toEqual([
			["members_removed", "increase", false],
			["members_added", "decrease", false],
			["created", "none", false],
		]);
		const added = await store.activity({ op: "get", id: entries[1]?.id as number });
		expect(added?.after).toMatchObject({ count: 2, persons_added: ["p1", "p2"] });
		expect(added).toMatchObject({ limited: true });
	});

	it("records a definition's change a running flag reads as widening it, and one none reads as nothing", async () => {
		const store = open();
		const made = await store.createCohort(
			{ name: "Ada's", filters: cohortFilters("ada@a.b") },
			"tok_a",
			1_000,
		);
		if (!("cohort" in made)) throw new Error(JSON.stringify(made));
		const id = made.cohort.id;
		await store.updateCohort(id, { filters: cohortFilters("bob@a.b") }, 2_000, { note: PERSON });
		await store.create("beta", { filters: readsCohort(id, "in") as never }, "tok_a", 2_500);
		await store.updateCohort(id, { name: "Bob's" }, 3_000, { note: PERSON });
		await store.updateCohort(id, { filters: cohortFilters("cy@a.b") }, 4_000, { note: PERSON });
		const { entries } = await store.activity({
			op: "list",
			query: { limit: 10, scope: "Cohort", item_id: String(id) },
		});
		expect(entries.map((entry) => [entry.at, entry.exposure])).toEqual([
			[4_000, "increase"],
			[3_000, "none"],
			[2_000, "none"],
		]);
	});

	it("records the exposure cohort an experiment makes", async () => {
		const store = open();
		await store.create(
			"exposed",
			{
				filters: {
					version: 2,
					return_type: "string",
					default_value: null,
					rules: [
						{
							rule_type: "experiment",
							experiment_id: 1,
							paused: false,
							targeting: { properties: [] },
							rollout_percentage: 100,
							on_rollout_miss: "continue",
							variants: [
								{ key: "control", value: "control", weight: 50 },
								{ key: "test", value: "test", weight: 50 },
							],
						},
					],
				} as never,
			},
			"tok_a",
			1_000,
		);
		const experiment = await store.experiments({
			op: "create",
			fields: { name: "Exposed", feature_flag_key: "exposed", start_date: 1_000 },
			by: "tok_a",
			now: 1_000,
		});
		if (!experiment || "refused" in experiment) throw new Error(JSON.stringify(experiment));
		const made = await store.experiments({
			op: "exposure_cohort",
			id: experiment.read.experiment.id,
			by: "tok_a",
			now: 2_000,
			note: PERSON,
		});
		if (!made || "refused" in made) throw new Error(JSON.stringify(made));
		const { entries } = await store.activity({
			op: "list",
			query: { limit: 5, scope: "Cohort", item_id: String(made.cohort.id) },
		});
		expect(entries.map((entry) => [entry.activity, entry.principal.id])).toEqual([
			["created", "tok_a"],
		]);
	});
});
