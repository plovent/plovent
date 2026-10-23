/**
 * Saved experiments and their flags (API.md §5.39), and who may read them.
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 019dfc51092f0ffbee804bc3f7156de9402ef964:
 * - `products/experiments/backend/test/test_facade.py`'s
 *   `TestCreateExperiment`, 5 of its 6: a create through the API. Not
 *   `test_create_experiment_with_experiment_own_parameters`: there are no
 *   free `parameters` here. Not `TestCountRunningExperimentsOnFeatureFlagCalled`,
 *   a count PostHog's billing reads, across an organization;
 * - `products/experiments/backend/test/test_experiment_psak_auth.py`, 3 of
 *   its 6: a token's scopes. PostHog's project secret keys may only list
 *   and read, whatever their scopes; a token here may do what its scopes
 *   say, so the allowlist's rows and its key creation are not ported;
 * - `products/feature_flags/backend/api/test/test_feature_flag.py`'s seven
 *   tests of a running experiment's flag, 9 with their rows: through the
 *   flags API, its experiment rule in Rules v2;
 * - `products/feature_flags/backend/test/test_facade.py`'s
 *   `TestRollOutVariant`, all 5, and `test_set_holdout`, 2 of its 4 rows:
 *   through `ship_variant` and an experiment's `holdout_id`. A holdout here
 *   always has its share, so the rows clearing one missing half are not.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { useParser } from "@plovent/sql";
import { describe, expect, it } from "vitest";
import { experimentFilters, type Json, meanOf, project } from "./savedexperiments.fixture.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

type Project = ReturnType<typeof project>;

/** A token of these scopes, made by the admin. */
async function tokenOf(p: Project, scopes: string[]): Promise<string> {
	const made = await p.call("POST", "/v0/tokens", { label: scopes.join(" "), scopes });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body.token as string;
}

describe("TestCreateExperiment", () => {
	it("test_create_experiment_minimal_fields: a draft, its flag made, no rule id kept, no snapshot", async () => {
		const p = project();
		const made = await p.create({ name: "Test Experiment", feature_flag_key: "test-flag" });
		expect([made.name, made.feature_flag_key, made.status, made.start_date]).toEqual([
			"Test Experiment",
			"test-flag",
			"draft",
			null,
		]);
		expect(made.description).toBe("");
		expect(made.feature_flag?.key).toBe("test-flag");
		// PostHog's `feature_flag_rule_id` is none on its v1 flag; the flag made here is of one
		// experiment rule, which the experiment names from the first. No snapshot until it launches.
		expect(made.flag_rule_id).toBe((await p.ruleOf("test-flag")).id);
		expect(made.snapshot).toBeNull();
	});

	it("test_create_experiment_with_description: kept", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment",
			feature_flag_key: "test-flag-2",
			description: "Testing the facade layer",
		});
		expect(made.description).toBe("Testing the facade layer");
	});

	it("test_create_experiment_with_start_date: launched with it", async () => {
		const p = project({ now: "2025-01-01T12:00:00Z" });
		const made = await p.create({
			name: "Test Experiment",
			feature_flag_key: "test-flag-6",
			start_date: "2025-01-01T12:00:00Z",
		});
		expect([made.status, made.start_date]).toEqual(["running", "2025-01-01T12:00:00Z"]);
	});

	it("test_create_experiment_with_metrics: kept, one", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment",
			feature_flag_key: "test-flag-7",
			metrics: [meanOf("$pageview")],
		});
		expect((await p.get(made.id)).metrics).toHaveLength(1);
	});

	it("test_create_experiment_with_all_fields: name and description, whatever else is sent", async () => {
		const p = project();
		const made = await p.create({
			name: "Comprehensive Test",
			feature_flag_key: "test-flag-8",
			description: "Full feature test",
			type: "web",
			metrics: [meanOf("$pageview")],
			stats: { method: "bayesian" },
			filter_test_accounts: true,
			archived: false,
			deleted: false,
		});
		expect([made.name, made.description, made.type]).toEqual([
			"Comprehensive Test",
			"Full feature test",
			"web",
		]);
	});
});

describe("TestExperimentPSAKAuth", () => {
	/** PostHog's two experiments on flags of their own, control and test. */
	async function two(p: Project) {
		for (const [_name, key] of [
			["First experiment", "psak-flag-1"],
			["Second experiment", "psak-flag-2"],
		] as const) {
			await p.makeFlag(
				key,
				experimentFilters([
					{ key: "control", weight: 50 },
					{ key: "test", weight: 50 },
				]),
			);
		}
		const first = await p.create({ name: "First experiment", feature_flag_key: "psak-flag-1" });
		await p.create({ name: "Second experiment", feature_flag_key: "psak-flag-2" });
		return first;
	}

	it("test_psak_can_list_experiments: `experiment:read` lists them", async () => {
		const p = project();
		await two(p);
		const token = await tokenOf(p, ["experiment:read"]);
		const listed = await p.call("GET", "/v0/experiments", undefined, token);
		expect(listed.status, JSON.stringify(listed.body)).toBe(200);
		const names = (listed.body.experiments as Json[]).map((one) => one.name);
		expect(new Set(names)).toEqual(new Set(["First experiment", "Second experiment"]));
		// What it may write is its scopes' to say: not a create.
		const made = await p.call(
			"POST",
			"/v0/experiments",
			{ name: "New", feature_flag_key: "psak-new-flag" },
			token,
		);
		expect([made.status, made.body.code]).toEqual([403, "missing_scope"]);
	});

	it("test_psak_can_retrieve_experiment: `experiment:read` reads one", async () => {
		const p = project();
		const first = await two(p);
		const token = await tokenOf(p, ["experiment:read"]);
		const read = await p.call("GET", `/v0/experiments/${first.id}`, undefined, token);
		expect(read.status, JSON.stringify(read.body)).toBe(200);
		expect([read.body.id, read.body.feature_flag_key]).toEqual([first.id, "psak-flag-1"]);
	});

	it("test_psak_without_experiment_scope_forbidden: `feature_flag:read` lists none", async () => {
		const p = project();
		await two(p);
		const token = await tokenOf(p, ["feature_flag:read"]);
		const listed = await p.call("GET", "/v0/experiments", undefined, token);
		expect([listed.status, listed.body.code]).toEqual([403, "missing_scope"]);
	});
});

/** PostHog's `EXPERIMENT_FLAG_FILTERS`: everyone, control and test at 50 each. */
const VARIANTS = [
	{ key: "control", weight: 50 },
	{ key: "test", weight: 50 },
];

describe("a running experiment's flag, through the flags API", () => {
	/** A flag of the experiment rule, and an experiment on it: launched, ended, or neither. */
	async function experimentOn(
		p: Project,
		key: string,
		state: "draft" | "running" | "stopped",
		name = "My experiment",
	) {
		await p.makeFlag(key, experimentFilters(VARIANTS));
		const made = await p.create({ name, feature_flag_key: key });
		if (state !== "draft") expect((await p.action(made.id, "launch")).status).toBe(200);
		if (state === "stopped") {
			p.clock.now += 60_000;
			expect((await p.action(made.id, "end")).status).toBe(200);
		}
		return made;
	}

	/**
	 * PostHog's boolean flag, `"multivariate": null`: here, where a flag's return type is fixed, its
	 * experiment rule replaced by a release of one value to everyone.
	 */
	const booleanOf = (filters: Json): Json => ({
		...filters,
		rules: [{ rule_type: "targeted_release", targeting: { properties: [] }, value: "control" }],
	});

	/** The flag's filters with its experiment rule changed. */
	async function withRule(p: Project, key: string, change: (rule: Json) => Json | null) {
		const flag = await p.flagOf(key);
		const rules = flag.filters.rules.flatMap((rule) => {
			if (rule.rule_type !== "experiment") return [rule];
			const changed = change(rule);
			return changed ? [changed] : [];
		});
		return { ...flag.filters, rules };
	}

	it("test_soft_delete_flag_blocked_with_running_experiment: in PostHog's words", async () => {
		const p = project();
		const made = await experimentOn(p, "flag2", "running");
		const deleted = await p.call("DELETE", "/v0/flags/flag2");
		expect([deleted.status, deleted.body.detail]).toEqual([
			400,
			`Cannot delete a feature flag that is linked to running experiment(s): "My experiment" (ID: ${made.id}). Please stop the experiment(s) before deleting the flag.`,
		]);
		expect((await p.flagOf("flag2")).key).toBe("flag2");
	});

	for (const state of ["draft", "stopped"] as const) {
		it(`test_soft_delete_flag_allowed_with_non_running_experiment: ${state}: deleted, its key free again`, async () => {
			const p = project();
			const made = await experimentOn(p, `${state}-exp-flag`, state);
			expect((await p.call("DELETE", `/v0/flags/${state}-exp-flag`)).status).toBe(204);
			expect((await p.call("GET", `/v0/flags/${state}-exp-flag`)).status).toBe(404);
			// The experiment keeps its history; its flag is gone.
			expect((await p.get(made.id)).feature_flag).toBeNull();
			// PostHog's tombstone suffix frees the key.
			await p.makeFlag(`${state}-exp-flag`, experimentFilters(VARIANTS));
		});
	}

	it("test_remove_variants_blocked_with_running_experiment: a flag of no variants is refused, unchanged", async () => {
		const p = project();
		const made = await experimentOn(p, "exp-variants-flag", "running");
		const filters = booleanOf(await withRule(p, "exp-variants-flag", () => null));
		const changed = await p.call("PATCH", "/v0/flags/exp-variants-flag", { filters });
		expect([changed.status, changed.body.detail]).toEqual([
			400,
			`Cannot remove variant(s) 'control', 'test' from a feature flag that is linked to running experiment(s): "My experiment" (ID: ${made.id}). Please stop the experiment(s) before removing variants.`,
		]);
		const rule = await p.ruleOf("exp-variants-flag");
		expect((rule.variants as Json[]).map((variant) => [variant.key, variant.weight])).toEqual([
			["control", 50],
			["test", 50],
		]);
	});

	it("test_rename_variant_blocked_with_running_experiment: a rename drops one", async () => {
		const p = project();
		await experimentOn(p, "exp-rename-flag", "running");
		const filters = await withRule(p, "exp-rename-flag", (rule) => ({
			...rule,
			variants: [
				{ key: "control", weight: 50, value: "control" },
				{ key: "treatment", weight: 50, value: "treatment" },
			],
		}));
		const changed = await p.call("PATCH", "/v0/flags/exp-rename-flag", { filters });
		expect(changed.status).toBe(400);
		expect(changed.body.detail).toContain("Cannot remove variant(s) 'test'");
	});

	it("test_add_variant_and_change_rollout_allowed_with_running_experiment: shares move, variants come", async () => {
		const p = project();
		await experimentOn(p, "exp-rollout-flag", "running");
		const filters = await withRule(p, "exp-rollout-flag", (rule) => ({
			...rule,
			variants: [
				{ key: "control", weight: 0, value: "control" },
				{ key: "test", weight: 100, value: "test" },
				{ key: "extra", weight: 0, value: "extra" },
			],
		}));
		const changed = await p.call("PATCH", "/v0/flags/exp-rollout-flag", { filters });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
	});

	for (const state of ["draft", "stopped"] as const) {
		it(`test_remove_variants_allowed_with_non_running_experiment: ${state}`, async () => {
			const p = project();
			await experimentOn(p, `${state}-variants-flag`, state);
			const filters = booleanOf(await withRule(p, `${state}-variants-flag`, () => null));
			const changed = await p.call("PATCH", `/v0/flags/${state}-variants-flag`, { filters });
			expect(changed.status, JSON.stringify(changed.body)).toBe(200);
			const flag = await p.flagOf(`${state}-variants-flag`);
			expect(flag.filters.rules.some((rule) => rule.rule_type === "experiment")).toBe(false);
		});
	}

	it("test_partial_update_keeps_variants_with_running_experiment: a change that keeps them passes", async () => {
		const p = project();
		await experimentOn(p, "exp-partial-flag", "running");
		// PostHog merges the stored variants into a partial `filters`; here the rule is sent with its
		// rollout changed, and the flag turned on.
		const filters = await withRule(p, "exp-partial-flag", (rule) => ({
			...rule,
			rollout_percentage: 50,
		}));
		const changed = await p.call("PATCH", "/v0/flags/exp-partial-flag", { filters, active: true });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		const rule = await p.ruleOf("exp-partial-flag");
		expect([
			rule.rollout_percentage,
			(rule.variants as Json[]).map((variant) => variant.key),
		]).toEqual([50, ["control", "test"]]);
	});
});

describe("TestRollOutVariant", () => {
	/** An experiment on a flag of these filters, launched; then a variant shipped. */
	async function shipped(p: Project, filters: Json, ship: Json) {
		await p.makeFlag("ship-flag", filters);
		const made = await p.create({ name: "Ship", feature_flag_key: "ship-flag" });
		expect((await p.action(made.id, "launch")).status).toBe(200);
		const before = await p.flagOf("ship-flag");
		const answer = await p.action(made.id, "ship_variant", ship);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return { made, before, after: await p.flagOf("ship-flag") };
	}

	/** PostHog's flag: its experiment rule, everyone at 100%, and a rule after it. */
	const twoRules = (variants: Json[], extra: Json = {}): Json => {
		const filters = experimentFilters(
			variants as { key: string; weight: number; value?: unknown }[],
		) as Json & { rules: Json[] };
		return {
			...filters,
			...extra,
			rules: [
				...filters.rules,
				{
					rule_type: "percentage_rollout",
					targeting: { properties: [] },
					rollout_percentage: 100,
					on_rollout_miss: "continue",
					value: "control",
				},
			],
		};
	};

	const weights = (rules: Json[]) =>
		((rules.find((rule) => rule.rule_type === "experiment") as Json).variants as Json[]).map(
			(variant) => [variant.key, variant.weight],
		);

	it("test_transform_filters_default_preserves_groups: its split turned, the rest as it was", async () => {
		const p = project();
		const { before, after } = await shipped(
			p,
			twoRules([
				{ key: "control", weight: 50 },
				{ key: "test", weight: 50 },
			]),
			{ variant_key: "test" },
		);
		expect(weights(after.filters.rules)).toEqual([
			["control", 0],
			["test", 100],
		]);
		// Its rules where they were, no rule for everyone put first.
		const shape = (rules: Json[]) => rules.map(({ variants: _variants, ...rest }) => rest);
		expect(shape(after.filters.rules)).toEqual(shape(before.filters.rules));
		expect(after.filters.aggregation_group_type_index ?? null).toBeNull();
	});

	it("test_transform_filters_release_to_everyone_prepends_catch_all: its rule first, everyone at 100%", async () => {
		const p = project();
		const { before, after } = await shipped(
			p,
			twoRules([
				{ key: "control", weight: 50 },
				{ key: "test", weight: 50 },
			]),
			{ variant_key: "test", release_to_everyone: true },
		);
		expect(weights(after.filters.rules)).toEqual([
			["control", 0],
			["test", 100],
		]);
		const [first, ...rest] = after.filters.rules;
		// PostHog prepends a catch-all, described as its caller says; here the experiment rule
		// itself is the catch-all, and a rule here has no description to give it.
		expect(first).toMatchObject({
			rule_type: "experiment",
			targeting: { properties: [] },
			rollout_percentage: 100,
		});
		expect(rest).toEqual(before.filters.rules.filter((rule) => rule.rule_type !== "experiment"));
		expect(after.filters.aggregation_group_type_index ?? null).toBeNull();
	});

	it("test_transform_filters_preserves_holdout: kept either way; none where there was none", async () => {
		for (const release of [false, true]) {
			const p = project();
			const holdout = await p.call("POST", "/v0/experiment_holdouts", {
				name: "Holdout",
				exclusion_percentage: 5,
			});
			expect(holdout.status, JSON.stringify(holdout.body)).toBe(201);
			const made = await p.create({
				name: "Held",
				feature_flag_key: "held-flag",
				holdout_id: holdout.body.id,
			});
			expect((await p.action(made.id, "launch")).status).toBe(200);
			const ruleBefore = await p.ruleOf("held-flag");
			expect(ruleBefore.holdout).toMatchObject({ id: holdout.body.id, exclusion_percentage: 5 });
			const answer = await p.action(made.id, "ship_variant", {
				variant_key: "test",
				release_to_everyone: release,
			});
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			expect((await p.ruleOf("held-flag")).holdout).toEqual(ruleBefore.holdout);
		}
		const p = project();
		const { after } = await shipped(
			p,
			experimentFilters([
				{ key: "control", weight: 50 },
				{ key: "test", weight: 50 },
			]),
			{ variant_key: "test" },
		);
		expect(after.filters.rules[0]).not.toHaveProperty("holdout");
	});

	it("test_transform_filters_default_does_not_mutate_input: the split it launched with is its own copy", async () => {
		// PostHog's is of a Python list's identity; here, the experiment's snapshot of the split it
		// launched with stands after its flag's rule is changed by the ship.
		const p = project();
		const { made, after } = await shipped(
			p,
			experimentFilters(
				[
					{ key: "control", weight: 50 },
					{ key: "test", weight: 50 },
				],
				{ rollout_percentage: 50 },
			),
			{ variant_key: "test" },
		);
		expect(weights(after.filters.rules)).toEqual([
			["control", 0],
			["test", 100],
		]);
		const snapshot = (await p.get(made.id)).snapshot as Json;
		expect([
			(snapshot.variants as Json[]).map((variant) => [variant.key, variant.weight]),
			snapshot.rollout_percentage,
		]).toEqual([
			[
				["control", 50],
				["test", 50],
			],
			50,
		]);
	});

	it("test_transform_filters_multiple_variants_with_payloads: values kept, its group type kept", async () => {
		const p = project();
		await p.call("POST", "/v0/groups/types", { group_type: "company", group_type_index: 1 });
		// PostHog's payloads are each variant's own; a variant's value is what an SDK reports
		// here, so an experiment's are strings, each its own.
		const variants = ["control", "test_1", "test_2", "test_3"].map((key) => ({
			key,
			weight: 25,
			value: `This is ${key}`,
		}));
		const filters = { ...experimentFilters(variants), aggregation_group_type_index: 1 };
		const { after } = await shipped(p, filters, {
			variant_key: "control",
			release_to_everyone: true,
		});
		const rule = after.filters.rules[0] as Json;
		expect(
			(rule.variants as Json[]).map((variant) => [variant.key, variant.weight, variant.value]),
		).toEqual([
			["control", 100, "This is control"],
			["test_1", 0, "This is test_1"],
			["test_2", 0, "This is test_2"],
			["test_3", 0, "This is test_3"],
		]);
		expect(rule).toMatchObject({ targeting: { properties: [] }, rollout_percentage: 100 });
		expect(after.filters.aggregation_group_type_index).toBe(1);
	});
});

describe("test_set_holdout", () => {
	it("write: the rule holds out its share, by the holdout's id", async () => {
		const p = project();
		const holdout = await p.call("POST", "/v0/experiment_holdouts", {
			name: "Seven",
			exclusion_percentage: 10,
		});
		const made = await p.create({
			name: "Held",
			feature_flag_key: "set-holdout",
			holdout_id: holdout.body.id,
		});
		expect((await p.ruleOf("set-holdout")).holdout).toMatchObject({
			id: holdout.body.id,
			exclusion_percentage: 10,
		});
		const read = await p.get(made.id);
		expect([read.holdout_id, (read.holdout as Json).exclusion_percentage]).toEqual([
			holdout.body.id,
			10,
		]);
	});

	it("clear_both_missing: none, the rule holds no one out", async () => {
		const p = project();
		const holdout = await p.call("POST", "/v0/experiment_holdouts", {
			name: "Seven",
			exclusion_percentage: 10,
		});
		const made = await p.create({
			name: "Held",
			feature_flag_key: "clear-holdout",
			holdout_id: holdout.body.id,
		});
		const cleared = await p.patch(made.id, { holdout_id: null });
		expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
		expect(await p.ruleOf("clear-holdout")).not.toHaveProperty("holdout");
	});
});

describe("a holdout's rules (Plovent's own)", () => {
	it("a new share rewrites every rule naming it, in one write; deleted, they hold no one out", async () => {
		const p = project();
		const holdout = await p.call("POST", "/v0/experiment_holdouts", {
			name: "Five",
			exclusion_percentage: 5,
		});
		const id = holdout.body.id as number;
		await p.create({ name: "One", feature_flag_key: "held-one", holdout_id: id });
		await p.create({ name: "Two", feature_flag_key: "held-two", holdout_id: id });
		const seed = ((await p.ruleOf("held-one")).holdout as Json).seed;
		// Every rule naming it shares its seed, so each holds out the same people (FLAGS.md §5).
		expect(((await p.ruleOf("held-two")).holdout as Json).seed).toBe(seed);
		const changed = await p.call("PATCH", `/v0/experiment_holdouts/${id}`, {
			exclusion_percentage: 20,
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		for (const key of ["held-one", "held-two"]) {
			expect((await p.ruleOf(key)).holdout).toEqual({ id, seed, exclusion_percentage: 20 });
		}
		expect((await p.call("DELETE", `/v0/experiment_holdouts/${id}`)).status).toBe(204);
		for (const key of ["held-one", "held-two"])
			expect(await p.ruleOf(key)).not.toHaveProperty("holdout");
	});
});
