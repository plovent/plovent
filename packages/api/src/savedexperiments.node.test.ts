/**
 * Saved experiments (API.md §5.39), held to PostHog's tests of them at
 * `019dfc5109`: `products/experiments/backend/test/test_presentation_api.py`,
 * its `TestExperimentCRUD` tests of making, changing and listing one, its
 * flag's config, holdouts, shared metrics, its checks, and deleting and
 * restoring one. Each goes through `handleApi` over the in-memory flag store
 * (`savedexperiments.fixture.ts`).
 *
 * PostHog's flag is v1, `groups` and `multivariate`; here an experiment reads
 * one Rules v2 experiment rule, so each test reads that rule. PostHog's
 * `feature_flag` object is this API's top-level `variants`,
 * `rollout_percentage` and `aggregation_group_type_index`, and a variant has
 * no `name`. Left out: the legacy `filters` and the `parameters` PostHog's
 * requests still carry, which this API does not take; `exposure_frozen`, as
 * nothing freezes here; team defaults; a shared metric link's free metadata;
 * and DRF's own wording of a field of the wrong type. PostHog's naive times
 * are UTC: they are sent here with their offset.
 */

import { describe, expect, it } from "vitest";
import {
	type ExperimentJson,
	experimentFilters,
	type Json,
	meanOf,
	project,
} from "./savedexperiments.fixture.ts";

type Project = ReturnType<typeof project>;

const START = "2021-12-01T10:23:00Z";
const END = "2021-12-10T00:00:00Z";

/** A flag of `control` and `test` at 50% each, as PostHog's tests make one. */
const CONTROL_TEST = experimentFilters([
	{ key: "control", weight: 50 },
	{ key: "test", weight: 50 },
]);

const shares = (...pairs: Array<[string, number]>) =>
	pairs.map(([key, rollout_percentage]) => ({ key, rollout_percentage }));

const keysOf = (rule: Json) => (rule.variants as { key: string }[]).map((variant) => variant.key);
const weightsOf = (rule: Json) =>
	(rule.variants as { weight: number }[]).map((variant) => variant.weight);

/** The experiments the list gives, as asked. */
async function listed(p: Project, query = ""): Promise<ExperimentJson[]> {
	const answer = await p.call("GET", `/v0/experiments${query}`);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return answer.body.experiments as ExperimentJson[];
}

/** A flag changed through the flags API, as PostHog's tests change one directly. */
async function changeFlag(p: Project, key: string, change: (filters: Json) => Json) {
	const flag = await p.flagOf(key);
	const changed = await p.call("PATCH", `/v0/flags/${key}`, { filters: change(flag.filters) });
	expect(changed.status, JSON.stringify(changed.body)).toBe(200);
	return changed;
}

/** PostHog's `_create_experiment_with_metric_event`: a flag of its own, and a mean of the event. */
async function withMetricEvent(p: Project, name: string, flagKey: string, event: string) {
	await p.makeFlag(flagKey, CONTROL_TEST);
	return p.create({ name, feature_flag_key: flagKey, metrics: [meanOf(event)] });
}

/** A mean whose source's filters are a dictionary, as PostHog's tests send `properties`. */
const DICT_FILTERS_METRIC = {
	type: "mean",
	source: {
		event: "$pageview",
		filters: { $current_url: { value: "/start", operator: "icontains" } },
	},
};

describe("TestExperimentCRUD", () => {
	it("test_can_list_experiments: the list answers", async () => {
		const p = project();
		expect((await p.call("GET", "/v0/experiments")).status).toBe(200);
	});

	describe("test_can_list_experiments_with_null_metrics", () => {
		const rows: Array<[string, unknown[] | null, unknown[] | null]> = [
			["metrics null, secondary null", null, null],
			["metrics null, secondary []", null, []],
			["metrics [], secondary null", [], null],
		];
		for (const [name, metrics, secondary] of rows) {
			it(`${name}: listed, and found by its id`, async () => {
				const p = project();
				await p.makeFlag("null-metrics-flag", CONTROL_TEST);
				const made = await p.create({
					name: "Null metrics experiment",
					feature_flag_key: "null-metrics-flag",
					metrics,
					metrics_secondary: secondary,
				});
				expect(await listed(p)).toHaveLength(1);
				expect((await p.call("GET", `/v0/experiments/${made.id}`)).status).toBe(200);
			});
		}
	});

	describe("test_can_filter_experiments_by_status", () => {
		const rows: Array<[string, string | null]> = [
			["draft", "draft"],
			["running", "running"],
			// Nothing freezes its exposure here: the filter is taken, and finds none.
			["exposure_frozen", null],
			["paused", "paused"],
			["stopped", "stopped"],
			["complete", "stopped"],
		];
		for (const [filter, expected] of rows) {
			it(`${filter}: ${expected === null ? "none" : `the one ${expected}`}`, async () => {
				const p = project();
				await p.create({ name: "Draft experiment", feature_flag_key: "draft-filter-flag" });
				await p.create({
					name: "Running experiment",
					feature_flag_key: "running-filter-flag",
					start_date: START,
				});
				await p.create({
					name: "Stopped experiment",
					feature_flag_key: "stopped-filter-flag",
					start_date: START,
					end_date: END,
				});
				// PostHog's frozen experiment is not made: nothing freezes here. Its paused one is
				// frozen and its flag turned off; a pause here is its rule's.
				const paused = await p.create({
					name: "Paused frozen experiment",
					feature_flag_key: "paused-frozen-filter-flag",
					start_date: START,
				});
				expect((await p.action(paused.id, "pause")).status).toBe(200);
				const found = await listed(p, `?status=${filter}`);
				expect(found.map((experiment) => experiment.status)).toEqual(
					expected === null ? [] : [expected],
				);
			});
		}
	});

	it("test_can_filter_experiments_by_event: those whose metric counts it", async () => {
		const p = project();
		const purchase = await withMetricEvent(p, "Purchase", "purchase-flag", "purchase");
		await withMetricEvent(p, "Signup", "signup-flag", "signup");
		const found = await listed(p, "?event=purchase");
		expect(found.map((experiment) => experiment.id)).toEqual([purchase.id]);
	});

	it("test_filter_by_event_resolves_actions: an action's step counts", async () => {
		const p = project();
		const action = await p.call("POST", "/v0/actions", {
			name: "Checked out",
			steps: [{ event: "checkout" }],
		});
		expect(action.status, JSON.stringify(action.body)).toBe(201);
		await p.makeFlag("action-flag", CONTROL_TEST);
		const made = await p.create({
			name: "Action experiment",
			feature_flag_key: "action-flag",
			metrics: [{ type: "mean", source: { action: action.body.id } }],
		});
		const found = await listed(p, "?event=checkout");
		expect(found.map((experiment) => experiment.id)).toEqual([made.id]);
	});

	it("test_filter_by_event_matches_saved_metric: a linked shared metric counts", async () => {
		const p = project();
		const made = await withMetricEvent(p, "Saved metric", "saved-metric-flag", "primary_event");
		const saved = await p.call("POST", "/v0/experiment_saved_metrics", {
			name: "Conversion",
			metric: meanOf("saved_event"),
		});
		expect(saved.status, JSON.stringify(saved.body)).toBe(201);
		const linked = await p.patch(made.id, { saved_metrics: [{ id: saved.body.id }] });
		expect(linked.status, JSON.stringify(linked.body)).toBe(200);
		const found = await listed(p, "?event=saved_event");
		expect(found.map((experiment) => experiment.id)).toEqual([made.id]);
	});

	it("test_creating_updating_basic_experiment: made launched on a new flag of control and test, then changed", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment",
			description: "",
			start_date: START,
			end_date: null,
			feature_flag_key: "a-b-tests",
		});
		expect([made.name, made.feature_flag_key]).toEqual(["Test Experiment", "a-b-tests"]);
		// No team default is stamped on it: none is the question's own, Bayesian.
		expect(made.stats).toEqual({});
		const rule = await p.ruleOf("a-b-tests");
		expect(keysOf(rule)).toEqual(["control", "test"]);
		expect(rule.targeting).toEqual({ properties: [] });
		const changed = await p.patch(made.id, { description: "Bazinga", end_date: END });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		const found = await p.get(made.id);
		expect([found.description, found.end_date]).toEqual(["Bazinga", END]);
	});

	it("test_creating_experiment_with_rollout_percentage: its rule's rollout", async () => {
		const p = project();
		await p.create({
			name: "Test Experiment with Rollout",
			description: "",
			start_date: null,
			end_date: null,
			feature_flag_key: "test-rollout-flag",
			rollout_percentage: 50,
		});
		expect((await p.ruleOf("test-rollout-flag")).rollout_percentage).toBe(50);
	});

	it("test_creating_experiment_without_rollout_percentage_defaults_to_100: everyone it targets", async () => {
		const p = project();
		await p.create({
			name: "Test Experiment Default Rollout",
			description: "",
			start_date: null,
			end_date: null,
			feature_flag_key: "test-default-rollout-flag",
		});
		expect((await p.ruleOf("test-default-rollout-flag")).rollout_percentage).toBe(100);
	});

	it("test_updating_experiment_preserves_release_conditions: new variants keep the rollout", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment Update Rollout",
			description: "",
			start_date: null,
			end_date: null,
			feature_flag_key: "test-update-rollout-flag",
			rollout_percentage: 80,
		});
		expect((await p.ruleOf("test-update-rollout-flag")).rollout_percentage).toBe(80);
		const changed = await p.patch(made.id, { variants: shares(["control", 50], ["test", 50]) });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect((await p.ruleOf("test-update-rollout-flag")).rollout_percentage).toBe(80);
	});

	it("test_updating_experiment_applies_rollout_percentage_to_feature_flag: a draft's rollout written to its rule", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment Rollout",
			description: "",
			start_date: null,
			end_date: null,
			feature_flag_key: "test-rollout-flag",
			rollout_percentage: 80,
		});
		const changed = await p.patch(made.id, {
			variants: shares(["control", 50], ["test", 50]),
			rollout_percentage: 30,
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect((await p.ruleOf("test-rollout-flag")).rollout_percentage).toBe(30);
	});

	it("test_creating_updating_web_experiment: a web one, its variants its split, then changed", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment",
			type: "web",
			description: "",
			start_date: START,
			end_date: null,
			feature_flag_key: "a-b-tests",
		});
		expect([made.name, made.feature_flag_key]).toEqual(["Test Experiment", "a-b-tests"]);
		// PostHog's `WebExperiment` row: the web experiments API's view of it.
		const web = await p.call("GET", `/v0/web_experiments/${made.id}`);
		expect(web.status, JSON.stringify(web.body)).toBe(200);
		expect(web.body.variants).toEqual({
			test: { rollout_percentage: 50 },
			control: { rollout_percentage: 50 },
		});
		const rule = await p.ruleOf("a-b-tests");
		expect(keysOf(rule)).toEqual(["control", "test"]);
		expect(rule.targeting).toEqual({ properties: [] });
		const changed = await p.patch(made.id, { description: "Bazinga", end_date: END });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		const found = await p.get(made.id);
		expect([found.description, found.end_date]).toEqual(["Bazinga", END]);
	});

	it("test_cannot_assign_holdout_from_another_team: another project's holdout is not found", async () => {
		const other = project();
		const holdout = await other.call("POST", "/v0/experiment_holdouts", {
			name: "Other Team Holdout",
			exclusion_percentage: 20,
		});
		expect(holdout.status, JSON.stringify(holdout.body)).toBe(201);
		const p = project();
		const answer = await p.call("POST", "/v0/experiments", {
			name: "Test Experiment",
			feature_flag_key: "holdout-idor-test",
			holdout_id: holdout.body.id,
		});
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("does not exist");
	});

	it("test_transferring_holdout_to_another_group: a draft's holdout moves, goes and comes back; a running one's is fixed", async () => {
		const p = project();
		const first = await p.call("POST", "/v0/experiment_holdouts", {
			name: "Test Experiment holdout",
			exclusion_percentage: 20,
		});
		expect(first.status, JSON.stringify(first.body)).toBe(201);
		const holdoutId = first.body.id as number;
		// A holdout is its share here, PostHog's `filters[0].rollout_percentage`: no pseudo-variant.
		expect([first.body.name, first.body.exclusion_percentage]).toEqual([
			"Test Experiment holdout",
			20,
		]);

		const made = await p.create({
			name: "Test Experiment",
			description: "",
			start_date: null,
			end_date: null,
			feature_flag_key: "a-b-tests",
			holdout_id: holdoutId,
		});
		expect([made.name, made.feature_flag_key]).toEqual(["Test Experiment", "a-b-tests"]);
		expect((await p.ruleOf("a-b-tests")).holdout).toEqual({
			id: holdoutId,
			exclusion_percentage: 20,
			seed: expect.any(String),
		});

		const second = await p.call("POST", "/v0/experiment_holdouts", {
			name: "Test Experiment holdout 2",
			exclusion_percentage: 5,
		});
		const secondId = second.body.id as number;
		const moved = await p.patch(made.id, { holdout_id: secondId });
		expect(moved.status, JSON.stringify(moved.body)).toBe(200);
		expect((await p.get(made.id)).holdout_id).toBe(secondId);
		const heldBySecond = { id: secondId, exclusion_percentage: 5, seed: expect.any(String) };
		expect((await p.ruleOf("a-b-tests")).holdout).toEqual(heldBySecond);

		await p.patch(made.id, {
			variants: shares(["control", 33], ["test_1", 33], ["test_2", 34]),
		});
		expect((await p.get(made.id)).holdout_id).toBe(secondId);
		const rule = await p.ruleOf("a-b-tests");
		expect(rule.holdout).toEqual(heldBySecond);
		expect(rule.variants).toEqual([
			{ key: "control", weight: 33, value: "control" },
			{ key: "test_1", weight: 33, value: "test_1" },
			{ key: "test_2", weight: 34, value: "test_2" },
		]);

		const removed = await p.patch(made.id, { holdout_id: null });
		expect(removed.status, JSON.stringify(removed.body)).toBe(200);
		expect((await p.get(made.id)).holdout_id).toBeNull();
		expect(await p.ruleOf("a-b-tests")).not.toHaveProperty("holdout");

		const invalid = await p.patch(made.id, { holdout_id: 123456 });
		expect([invalid.status, invalid.body.detail]).toEqual([
			400,
			'Invalid pk "123456" - object does not exist.',
		]);

		await p.patch(made.id, { holdout_id: secondId });
		const launched = await p.patch(made.id, { start_date: START });
		expect(launched.status, JSON.stringify(launched.body)).toBe(200);
		const fixed = await p.patch(made.id, { holdout_id: holdoutId });
		expect([fixed.status, fixed.body.detail]).toEqual([
			400,
			"Can't update holdout on running Experiment",
		]);
		expect((await p.ruleOf("a-b-tests")).holdout).toEqual(heldBySecond);
	});

	it("test_saved_metrics: made, linked when made, relinked, unlinked, and gone with the shared metric", async () => {
		const p = project();
		const first = await p.call("POST", "/v0/experiment_saved_metrics", {
			name: "Test Experiment saved metric",
			description: "Test description",
			metric: meanOf("$pageview"),
		});
		expect(first.status, JSON.stringify(first.body)).toBe(201);
		const savedId = first.body.id as number;
		expect([first.body.name, first.body.description]).toEqual([
			"Test Experiment saved metric",
			"Test description",
		]);
		const metric = first.body.metric as Json;
		expect(metric.uuid).toBeTruthy();
		expect(metric).toEqual({ type: "mean", source: { event: "$pageview" }, uuid: metric.uuid });
		expect(first.body.created_by).toBe("admin");

		const made = await p.create({
			name: "Test Experiment",
			description: "",
			start_date: START,
			end_date: null,
			feature_flag_key: "a-b-tests",
			saved_metrics: [{ id: savedId, type: "secondary" }],
		});
		expect([made.name, made.feature_flag_key]).toEqual(["Test Experiment", "a-b-tests"]);
		const links = async () =>
			(await p.get(made.id)).saved_metrics.map((link) => ({ id: link.id, type: link.type }));
		expect(await links()).toEqual([{ id: savedId, type: "secondary" }]);
		expect((await p.get(made.id)).saved_metrics[0]?.metric).toEqual(metric);

		const second = await p.call("POST", "/v0/experiment_saved_metrics", {
			name: "Test Experiment saved metric 2",
			description: "Test description 2",
			metric: meanOf("$pageleave"),
		});
		expect([second.status, second.body.name]).toEqual([201, "Test Experiment saved metric 2"]);
		const secondId = second.body.id as number;

		// A link's `type` is `primary` or `secondary` here: PostHog's `tertiary` is its free metadata.
		const both = await p.patch(made.id, {
			saved_metrics: [
				{ id: savedId, type: "secondary" },
				{ id: secondId, type: "primary" },
			],
		});
		expect(both.status, JSON.stringify(both.body)).toBe(200);
		expect(await links()).toEqual([
			{ id: savedId, type: "secondary" },
			{ id: secondId, type: "primary" },
		]);

		const none = await p.patch(made.id, { saved_metrics: [] });
		expect(none.status).toBe(200);
		expect(await links()).toEqual([]);

		await p.patch(made.id, { saved_metrics: [{ id: savedId, type: "secondary" }] });
		const nulled = await p.patch(made.id, { saved_metrics: null });
		expect(nulled.status).toBe(200);
		expect(await links()).toEqual([]);

		const again = await p.patch(made.id, { saved_metrics: [{ id: savedId, type: "secondary" }] });
		expect(again.status).toBe(200);
		expect(await links()).toHaveLength(1);

		// Not sending them changes none.
		const renamed = await p.patch(made.id, { name: "Test Experiment 2" });
		expect(renamed.status).toBe(200);
		expect(await links()).toHaveLength(1);

		const deleted = await p.call("DELETE", `/v0/experiment_saved_metrics/${savedId}`);
		expect(deleted.status).toBe(204);
		expect(await links()).toEqual([]);
	});

	it("test_invalid_create: a null name is refused", async () => {
		const p = project();
		const answer = await p.call("POST", "/v0/experiments", {
			name: null,
			description: "",
			start_date: null,
			end_date: null,
			feature_flag_key: "a-b-tests",
		});
		// Said in this API's words, of `name`: DRF's are "This field may not be null."
		expect([answer.status, answer.body.code, answer.body.attr]).toEqual([
			400,
			"invalid_value",
			"name",
		]);
	});

	it("test_rejects_metrics_with_dict_properties_on_create: a source's filters are a list", async () => {
		const p = project();
		const answer = await p.call("POST", "/v0/experiments", {
			name: "Bad metrics experiment",
			feature_flag_key: "bad-metrics-flag",
			metrics: [DICT_FILTERS_METRIC],
		});
		expect([answer.status, answer.body.attr]).toEqual([400, "metrics[0].source.filters"]);
	});

	it("test_rejects_metrics_with_dict_properties_on_update: and so on a change", async () => {
		const p = project();
		const made = await p.create({
			name: "Good experiment",
			feature_flag_key: "update-metrics-flag",
		});
		const answer = await p.patch(made.id, { metrics: [DICT_FILTERS_METRIC] });
		expect([answer.status, answer.body.attr]).toEqual([400, "metrics[0].source.filters"]);
	});

	it("test_rejects_metrics_with_invalid_kind: a metric of no known type is refused, not skipped", async () => {
		const p = project();
		const answer = await p.call("POST", "/v0/experiments", {
			name: "Invalid kind experiment",
			feature_flag_key: "invalid-kind-flag",
			metrics: [{ kind: "ExperimentEventMetric", event: "test" }],
		});
		expect([answer.status, answer.body.attr]).toEqual([400, "metrics[0].type"]);
	});

	it("test_accepts_metrics_with_array_properties: a list of filters is taken", async () => {
		const p = project();
		// No `allow_unknown_events`: an event never seen is taken anyway.
		await p.create({
			name: "Good metrics experiment",
			feature_flag_key: "good-metrics-flag",
			metrics: [
				{
					type: "mean",
					source: {
						event: "$pageview",
						filters: [
							{ key: "$current_url", value: "/start", operator: "icontains", type: "event" },
						],
					},
				},
			],
		});
	});

	it("test_experiment_date_validation: an end after its start, or either alone", async () => {
		const p = project();
		const dated = (start: string | null, end: string | null, key = "a-b-tests") =>
			p.call("POST", "/v0/experiments", {
				name: "Test Experiment",
				description: "",
				start_date: start,
				end_date: end,
				feature_flag_key: key,
			});
		const same = await dated("2024-02-10T00:00:00Z", "2024-02-10T00:00:00Z");
		expect([same.status, same.body.detail]).toEqual([400, "End date must be after start date"]);
		const before = await dated("2024-02-10T00:00:00Z", "2024-02-09T00:00:00Z");
		expect([before.status, before.body.detail]).toEqual([400, "End date must be after start date"]);
		const valid = await dated("2024-02-10T00:00:00Z", "2024-02-11T00:00:00Z");
		expect([valid.status, valid.body.start_date, valid.body.end_date]).toEqual([
			201,
			"2024-02-10T00:00:00Z",
			"2024-02-11T00:00:00Z",
		]);
		const changed = await p.patch(valid.body.id as number, {
			start_date: "2024-02-15T00:00:00Z",
			end_date: "2024-02-14T00:00:00Z",
		});
		expect([changed.status, changed.body.detail]).toEqual([
			400,
			"End date must be after start date",
		]);
		const started = await dated("2024-02-10T00:00:00Z", null, "a-b-tests_2");
		expect([started.status, started.body.start_date, started.body.end_date]).toEqual([
			201,
			"2024-02-10T00:00:00Z",
			null,
		]);
		const ended = await dated(null, "2024-02-11T00:00:00Z", "a-b-tests_3");
		expect([ended.status, ended.body.start_date, ended.body.end_date]).toEqual([
			201,
			null,
			"2024-02-11T00:00:00Z",
		]);
	});

	it("test_invalid_update: its flag's key is fixed once made", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment",
			description: "",
			start_date: null,
			end_date: null,
			feature_flag_key: "a-b-tests",
		});
		const answer = await p.patch(made.id, { description: "Bazinga", feature_flag_key: "new_key" });
		// PostHog names the serializer's method, `get_feature_flag_key`; this API, its field.
		expect([answer.status, answer.body.detail]).toEqual([
			400,
			"Can't update keys: feature_flag_key on Experiment",
		]);
	});

	it("test_draft_experiment_doesnt_have_FF_active: a draft's new flag is off", async () => {
		const p = project();
		await p.create({
			name: "Test Experiment",
			description: "",
			start_date: null,
			end_date: null,
			feature_flag_key: "a-b-tests",
		});
		const flag = await p.flagOf("a-b-tests");
		expect([flag.key, flag.active]).toEqual(["a-b-tests", false]);
	});

	it("test_draft_experiment_doesnt_have_FF_active_even_after_updates: off until a start date launches it", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment",
			description: "",
			start_date: null,
			end_date: null,
			feature_flag_key: "a-b-tests",
		});
		expect((await p.flagOf("a-b-tests")).active).toBe(false);
		const changed = await p.patch(made.id, { description: "Bazinga" });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect((await p.flagOf("a-b-tests")).active).toBe(false);
		const launched = await p.patch(made.id, { start_date: START });
		expect(launched.status, JSON.stringify(launched.body)).toBe(200);
		expect((await p.flagOf("a-b-tests")).active).toBe(true);
	});

	it("test_launching_draft_experiment_activates_FF: a start date sent with a change turns its flag on", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment",
			description: "",
			start_date: null,
			end_date: null,
			feature_flag_key: "a-b-tests",
		});
		expect((await p.flagOf("a-b-tests")).active).toBe(false);
		const changed = await p.patch(made.id, { description: "Bazinga", start_date: START });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect((await p.flagOf("a-b-tests")).active).toBe(true);
	});

	it("test_create_multivariate_experiment_can_update_variants_in_draft: a draft's variants rewritten, its flag still off", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment",
			description: "",
			end_date: null,
			feature_flag_key: "a-b-test",
			variants: shares(["control", 33], ["test_1", 33], ["test_2", 34]),
		});
		expect([made.name, made.feature_flag_key, made.status]).toEqual([
			"Test Experiment",
			"a-b-test",
			"draft",
		]);
		const flag = await p.flagOf("a-b-test");
		const rule = await p.ruleOf("a-b-test");
		expect([flag.key, flag.active]).toEqual(["a-b-test", false]);
		expect(keysOf(rule)).toEqual(["control", "test_1", "test_2"]);
		expect(rule.targeting).toEqual({ properties: [] });
		const changed = await p.patch(made.id, {
			description: "Bazinga",
			variants: shares(["control", 33], ["test_1", 33], ["test_2", 24], ["test_3", 10]),
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect((await p.flagOf("a-b-test")).active).toBe(false);
		expect(keysOf(await p.ruleOf("a-b-test"))).toEqual(["control", "test_1", "test_2", "test_3"]);
	});

	it("test_create_multivariate_experiment: running, its shares move with the opt-in, its keys never", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment",
			description: "",
			start_date: START,
			end_date: null,
			feature_flag_key: "a-b-test",
			variants: shares(["control", 33], ["test_1", 33], ["test_2", 34]),
		});
		expect([made.name, made.feature_flag_key, made.status]).toEqual([
			"Test Experiment",
			"a-b-test",
			"running",
		]);
		const rule = await p.ruleOf("a-b-test");
		expect((await p.flagOf("a-b-test")).active).toBe(true);
		expect(keysOf(rule)).toEqual(["control", "test_1", "test_2"]);
		expect(rule.targeting).toEqual({ properties: [] });
		const flagVariants = (variants: Json[], extra: Json = {}) =>
			p.patch(made.id, {
				description: "Bazinga",
				update_feature_flag_params: true,
				variants,
				...extra,
			});

		const fewer = await flagVariants(shares(["control", 50], ["test", 50]));
		expect([fewer.status, fewer.body.detail]).toEqual([
			400,
			"Can't update feature_flag_variants on Experiment",
		]);

		const reshared = await flagVariants(shares(["control", 35], ["test_1", 33], ["test_2", 32]), {
			description: "Bazinga 222",
		});
		expect(reshared.status, JSON.stringify(reshared.body)).toBe(200);
		expect(reshared.body.description).toBe("Bazinga 222");
		expect((await p.flagOf("a-b-test")).active).toBe(true);
		expect(weightsOf(await p.ruleOf("a-b-test"))).toEqual([35, 33, 32]);

		const renamed = await flagVariants(shares(["control", 33], ["test", 33], ["test2", 34]));
		expect([renamed.status, renamed.body.detail]).toEqual([
			400,
			"Can't update feature_flag_variants on Experiment",
		]);
		// PostHog's last step changes `parameters.recommended_sample_size`, which this API does not keep.
	});

	it("test_create_experiment_with_feature_flag_config_object: its variants and rollout make its flag", async () => {
		const p = project();
		const made = await p.create({
			name: "FF object create",
			feature_flag_key: "ff-object-create",
			variants: shares(["control", 50], ["test", 50]),
			rollout_percentage: 80,
		});
		const rule = await p.ruleOf("ff-object-create");
		expect(keysOf(rule)).toEqual(["control", "test"]);
		expect(rule.rollout_percentage).toBe(80);
		// Its variants are read from its rule: no `parameters` copy is kept to leave out.
		expect(made.variants.map((variant) => variant.key)).toEqual(["control", "test"]);
	});

	it("test_update_draft_experiment_with_feature_flag_config_object: a draft's new variants reach its flag", async () => {
		const p = project();
		const made = await p.create({
			name: "FF object update",
			feature_flag_key: "ff-object-update",
			variants: shares(["control", 50], ["test", 50]),
		});
		const changed = await p.patch(made.id, {
			variants: shares(["control", 34], ["test", 33], ["test_2", 33]),
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(keysOf(await p.ruleOf("ff-object-update"))).toEqual(["control", "test", "test_2"]);
		// PostHog's `parameters.minimum_detectable_effect` is not kept here, so there is none to clobber.
	});

	it("test_partial_feature_flag_object_preserves_omitted_flag_config: a rollout alone keeps the variants and group type", async () => {
		const p = project();
		const made = await p.create({
			name: "FF partial",
			feature_flag_key: "ff-partial",
			variants: shares(["control", 34], ["red", 33], ["blue", 33]),
			aggregation_group_type_index: 1,
		});
		expect((await p.flagOf("ff-partial")).filters.aggregation_group_type_index).toBe(1);
		const changed = await p.patch(made.id, { rollout_percentage: 30 });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		const flag = await p.flagOf("ff-partial");
		const rule = await p.ruleOf("ff-partial");
		expect(keysOf(rule)).toEqual(["control", "red", "blue"]);
		expect(flag.filters.aggregation_group_type_index).toBe(1);
		expect(rule.rollout_percentage).toBe(30);
	});

	describe("test_invalid_feature_flag_object_returns_400", () => {
		// PostHog's `feature_flag` object is this API's top-level config: each row's mistake, made there.
		const rows: Array<[string, Json]> = [
			["filters_not_object", { variants: "oops" }],
			["multivariate_not_object", { variants: [1] }],
			["group_not_object", { rollout_percentage: "x" }],
			[
				"group_properties_unsupported",
				{ properties: [{ key: "email", value: "a" }], rollout_percentage: 50 },
			],
			["multiple_groups_unsupported", { rollout_percentage: [50, 100] }],
			["unknown_group_key", { rollout_percentage: 50, variant: "test" }],
			["unknown_top_level_key", { active: false, rollout_percentage: 50 }],
			["unknown_filters_key", { super_groups: [] }],
		];
		for (const [name, config] of rows) {
			it(`${name}: refused, and no flag made`, async () => {
				const p = project();
				const answer = await p.call("POST", "/v0/experiments", {
					name: "FF invalid",
					feature_flag_key: "ff-invalid",
					...config,
				});
				expect(answer.status, JSON.stringify(answer.body)).toBe(400);
				expect((await p.call("GET", "/v0/flags/ff-invalid")).status).toBe(404);
			});
		}
	});

	it("test_feature_flag_object_normalizes_control_variant_key: `Control` is `control`", async () => {
		const p = project();
		await p.create({
			name: "FF control case",
			feature_flag_key: "ff-control-case",
			variants: shares(["Control", 50], ["test", 50]),
		});
		expect(keysOf(await p.ruleOf("ff-control-case"))).toEqual(["control", "test"]);
	});

	it("test_feature_flag_object_on_running_experiment_requires_opt_in: refused without it, written with it", async () => {
		const p = project();
		const made = await p.create({
			name: "FF running",
			feature_flag_key: "ff-running",
			start_date: START,
			variants: shares(["control", 50], ["test", 50]),
		});
		const variants = shares(["control", 60], ["test", 40]);
		const refused = await p.patch(made.id, { variants });
		expect(refused.status).toBe(400);
		expect(JSON.stringify(refused.body)).toContain("update_feature_flag_params");
		expect(weightsOf(await p.ruleOf("ff-running"))).toEqual([50, 50]);
		const written = await p.patch(made.id, { variants, update_feature_flag_params: true });
		expect(written.status, JSON.stringify(written.body)).toBe(200);
		expect(weightsOf(await p.ruleOf("ff-running"))).toEqual([60, 40]);
	});

	it("test_create_with_existing_flag_and_feature_flag_config_returns_400: a flag there already is linked as it is", async () => {
		const p = project();
		await p.makeFlag("ff-preexisting", CONTROL_TEST);
		const answer = await p.call("POST", "/v0/experiments", {
			name: "FF preexisting",
			feature_flag_key: "ff-preexisting",
			variants: shares(["control", 60], ["test", 40]),
		});
		expect(answer.status).toBe(400);
		expect(JSON.stringify(answer.body)).toContain("already exists");
	});

	it("test_experiment_response_includes_feature_flag: made and found, with its flag", async () => {
		const p = project();
		const made = await p.create({
			name: "Feature Flag Test",
			feature_flag_key: "test-flag-serialization",
			variants: shares(["control", 50], ["test", 50]),
		});
		expect(made.feature_flag).not.toBeNull();
		expect(made.feature_flag?.key).toBe("test-flag-serialization");
		expect(made.feature_flag).toHaveProperty("id");
		expect(made.feature_flag).toHaveProperty("active");
		const found = await p.get(made.id);
		expect(found.feature_flag).not.toBeNull();
		expect(found.feature_flag?.key).toBe("test-flag-serialization");
	});

	it("test_creating_multivariate_experiment_without_control_variant: the first variant is its baseline, pinned", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment",
			description: "",
			feature_flag_key: "a-b-test",
			variants: shares(["test_0", 34], ["test_1", 33], ["test_2", 33]),
		});
		expect(keysOf(await p.ruleOf("a-b-test"))).toEqual(["test_0", "test_1", "test_2"]);
		expect(made.baseline).toBe("test_0");
	});

	describe("test_creating_experiment_normalizes_capitalized_control_key", () => {
		for (const controlKey of ["Control", "CONTROL", "cOnTrOl"]) {
			it(`${controlKey}: made \`control\`, on the experiment and its flag`, async () => {
				const p = project();
				const key = `case-insensitive-${controlKey.toLowerCase()}-${controlKey}`;
				const made = await p.create({
					name: `Capitalized control ${controlKey}`,
					description: "",
					feature_flag_key: key,
					variants: [
						{ key: controlKey, split_percent: 50 },
						{ key: "test", split_percent: 50 },
					],
				});
				expect(made.variants.map((variant) => variant.key)).toEqual(["control", "test"]);
				expect(keysOf(await p.ruleOf(key))).toEqual(["control", "test"]);
			});
		}
	});

	it("test_creating_experiment_does_not_collapse_when_control_already_present: `Control` beside `control` is left as sent", async () => {
		const p = project();
		const answer = await p.call("POST", "/v0/experiments", {
			name: "Both controls",
			description: "",
			feature_flag_key: "control-and-capital-control",
			variants: [
				{ key: "control", split_percent: 50 },
				{ key: "Control", split_percent: 50 },
			],
		});
		expect([201, 400]).toContain(answer.status);
		if (answer.status === 201) {
			const made = answer.body as ExperimentJson;
			expect(made.variants.map((variant) => variant.key)).toEqual(["control", "Control"]);
		}
	});

	it("test_creating_updating_experiment_with_group_aggregation: no group type unless its flag's config sends one", async () => {
		const p = project();
		// PostHog's requests send a group type in its legacy `filters`, which no flag reads;
		// this API takes no `filters`, so they send none.
		const made = await p.create({
			name: "Test Experiment",
			description: "",
			start_date: null,
			end_date: null,
			feature_flag_key: "a-b-tests",
		});
		expect([made.name, made.feature_flag_key]).toEqual(["Test Experiment", "a-b-tests"]);
		const flagAsMade = async () => {
			const flag = await p.flagOf("a-b-tests");
			const rule = await p.ruleOf("a-b-tests");
			expect(keysOf(rule)).toEqual(["control", "test"]);
			expect(rule.targeting).toEqual({ properties: [] });
			expect(flag.filters.aggregation_group_type_index).toBeUndefined();
			return flag;
		};
		await flagAsMade();
		const describedOnly = async () => {
			const changed = await p.patch(made.id, { description: "Bazinga" });
			expect(changed.status, JSON.stringify(changed.body)).toBe(200);
			expect((await p.get(made.id)).description).toBe("Bazinga");
			expect((await flagAsMade()).active).toBe(false);
		};
		// PostHog changes it twice, its legacy `filters` with group type 0 and then with none.
		await describedOnly();
		await describedOnly();
	});

	it("test_creating_experiment_with_group_aggregation_parameter: its flag's group type, kept through a change", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment",
			description: "",
			start_date: null,
			end_date: null,
			feature_flag_key: "a-b-tests",
			aggregation_group_type_index: 0,
		});
		expect([made.name, made.feature_flag_key]).toEqual(["Test Experiment", "a-b-tests"]);
		const flagAsMade = async () => {
			const flag = await p.flagOf("a-b-tests");
			const rule = await p.ruleOf("a-b-tests");
			expect(keysOf(rule)).toEqual(["control", "test"]);
			expect(rule.targeting).toEqual({ properties: [] });
			expect(flag.filters.aggregation_group_type_index).toBe(0);
			return flag;
		};
		await flagAsMade();
		// PostHog's change also sends group type 1 in its legacy `filters`, which no flag reads.
		const changed = await p.patch(made.id, { description: "Bazinga" });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect((await p.get(made.id)).description).toBe("Bazinga");
		expect((await flagAsMade()).active).toBe(false);
	});

	it("test_create_experiment_with_feature_flag_without_control: a flag without `control` is adopted", async () => {
		const p = project();
		const flag = await p.makeFlag(
			"beta-feature",
			experimentFilters([
				{ key: "test-1", weight: 50 },
				{ key: "test-2", weight: 50 },
			]),
		);
		const made = await p.create({ name: "Beta experiment", feature_flag_key: "beta-feature" });
		expect(made.feature_flag?.id).toBe(flag.id);
	});

	it("test_create_experiment_with_feature_flag_insufficient_variants: a flag of one value is refused", async () => {
		const p = project();
		// A flag of one variant cannot be made here (an experiment rule has 2 to 20): one of one
		// value, a release, is the nearest.
		await p.makeFlag("single-variant-flag", {
			version: 2,
			return_type: "string",
			default_value: null,
			rules: [{ rule_type: "targeted_release", targeting: { properties: [] }, value: "control" }],
		});
		const answer = await p.call("POST", "/v0/experiments", {
			name: "Single variant experiment",
			feature_flag_key: "single-variant-flag",
		});
		expect([answer.status, answer.body.detail]).toEqual([
			400,
			"Feature flag must have at least 2 variants (a baseline and at least one test variant)",
		]);
	});

	it("test_create_experiment_with_valid_existing_feature_flag: adopted, by its id", async () => {
		const p = project();
		const flag = await p.makeFlag("beta-feature", CONTROL_TEST);
		const made = await p.create({ name: "Beta experiment", feature_flag_key: "beta-feature" });
		expect(made.feature_flag?.id).toBe(flag.id);
	});

	it("test_create_multiple_experiments_with_same_feature_flag: two experiments on one flag", async () => {
		const p = project();
		const flag = await p.makeFlag("shared-feature-flag", CONTROL_TEST);
		const first = await p.create({
			name: "First experiment",
			feature_flag_key: "shared-feature-flag",
		});
		expect(first.feature_flag?.id).toBe(flag.id);
		const second = await p.create({
			name: "Second experiment",
			feature_flag_key: "shared-feature-flag",
		});
		expect(second.feature_flag?.id).toBe(flag.id);
		expect((await p.get(first.id)).feature_flag?.id).toBe(flag.id);
		expect((await p.get(second.id)).feature_flag?.id).toBe(flag.id);
	});

	it("test_feature_flag_and_experiment_sync: its split and group type are read from its flag, which its own changes leave alone", async () => {
		const p = project();
		const key = "experiment-test-flag";
		const made = await p.create({
			name: "Test Experiment",
			description: "My test experiment",
			feature_flag_key: key,
			variants: shares(["control", 50], ["test", 50]),
		});
		expect((await p.ruleOf(key)).variants).toEqual([
			{ key: "control", weight: 50, value: "control" },
			{ key: "test", weight: 50, value: "test" },
		]);
		// PostHog's flag change: its split, its release groups and a group type. Here one rule has one rollout.
		await changeFlag(p, key, (filters) => ({
			...filters,
			rules: (filters.rules as Json[]).map((rule) =>
				rule.rule_type === "experiment"
					? {
							...rule,
							rollout_percentage: 99,
							variants: [
								{ key: "control", weight: 10, value: "control" },
								{ key: "test", weight: 90, value: "test" },
							],
						}
					: rule,
			),
			aggregation_group_type_index: 1,
		}));
		const found = await p.get(made.id);
		expect(found.variants).toEqual(shares(["control", 10], ["test", 90]));
		expect(found.aggregation_group_type_index).toBe(1);

		const before = (await p.flagOf(key)).filters;
		await p.patch(made.id, { name: "Updated Test Experiment" });
		expect((await p.flagOf(key)).filters).toEqual(before);

		await changeFlag(p, key, ({ aggregation_group_type_index: _index, ...filters }) => filters);
		// Always said here: null where its flag has none, PostHog's key left out.
		expect((await p.get(made.id)).aggregation_group_type_index).toBeNull();
	});

	it("test_update_experiment_exposure_config_valid: an event and its filters, kept", async () => {
		const p = project();
		// PostHog's flag has no variants, which no experiment here can adopt: its own is made with it.
		const made = await p.create({
			name: "Test Experiment",
			description: "My test experiment",
			feature_flag_key: "test-feature-flag",
		});
		const filters = [{ key: "plan", operator: "is_not", value: "free", type: "event" }];
		const changed = await p.patch(made.id, {
			filter_test_accounts: true,
			exposure: { event: "$pageview", filters },
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		const found = await p.get(made.id);
		expect(found.filter_test_accounts).toBe(true);
		expect(found.exposure).toEqual({ event: "$pageview", filters });
	});

	it("test_update_experiment_exposure_config_invalid: an empty event and a filter that is not one are refused", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment",
			description: "My test experiment",
			feature_flag_key: "test-feature-flag",
		});
		const answer = await p.patch(made.id, {
			filter_test_accounts: true,
			exposure: { event: "", filters: [1] },
		});
		expect(answer.status).toBe(400);
	});

	it("test_update_experiment_exposure_config_with_action: an action, kept", async () => {
		const p = project();
		const action = await p.call("POST", "/v0/actions", {
			name: "Test Action",
			steps: [
				{ event: "purchase", properties: [{ key: "plan", value: "premium", type: "event" }] },
			],
		});
		expect(action.status, JSON.stringify(action.body)).toBe(201);
		const made = await p.create({
			name: "Test Experiment",
			description: "My test experiment",
			feature_flag_key: "test-feature-flag",
		});
		const changed = await p.patch(made.id, {
			filter_test_accounts: false,
			exposure: { action: action.body.id },
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		const found = await p.get(made.id);
		expect(found.filter_test_accounts).toBe(false);
		expect(found.exposure).toEqual({ action: action.body.id });
	});

	it("test_list_endpoint_excludes_deleted_experiments: a deleted one is not listed", async () => {
		const p = project();
		const deleted = await p.create({
			name: "Test Experiment",
			feature_flag_key: "test-flag",
			start_date: START,
		});
		const active = await p.create({
			name: "Active Experiment",
			feature_flag_key: "active-flag",
			start_date: START,
		});
		await p.patch(deleted.id, { deleted: true });
		const ids = (await listed(p)).map((experiment) => experiment.id);
		expect(ids).toContain(active.id);
		expect(ids).not.toContain(deleted.id);
	});

	it("test_detail_endpoint_returns_404_for_deleted_experiment: a deleted one is not found", async () => {
		const p = project();
		const made = await p.create({
			name: "Test Experiment",
			feature_flag_key: "test-flag",
			start_date: START,
		});
		await p.patch(made.id, { deleted: true });
		expect((await p.call("GET", `/v0/experiments/${made.id}`)).status).toBe(404);
	});

	describe("test_restore_with_flag_state", () => {
		for (const [name, deleteFlag, expected] of [
			["flag_deleted", true, 400],
			["flag_alive", false, 200],
		] as const) {
			it(`${name}: ${expected === 400 ? "not restored without its flag" : "restored"}`, async () => {
				const p = project();
				const made = await p.create({
					name: "Restore Flag State Test",
					feature_flag_key: `restore-flag-state-${name}`,
					start_date: START,
				});
				await p.patch(made.id, { deleted: true });
				if (deleteFlag) {
					const gone = await p.call("DELETE", `/v0/flags/${made.feature_flag_key}`);
					expect(gone.status, JSON.stringify(gone.body)).toBe(204);
				}
				const restored = await p.patch(made.id, { deleted: false, name: made.name });
				expect(restored.status, JSON.stringify(restored.body)).toBe(expected);
				if (expected === 400) {
					expect(restored.body.detail).toContain("linked feature flag has been deleted");
				} else expect(restored.body.deleted).toBe(false);
			});
		}
	});
});

describe("an experiment's treatment of cookieless visitors (§5.46)", () => {
	it("keeps visits unless set, changed at any time, and what `/flags` reads while it runs", async () => {
		const p = project();
		const made = await p.create({
			name: "Cookieless",
			start_date: START,
			end_date: null,
			feature_flag_key: "cookieless-checkout",
		});
		expect(made.cookieless).toBe("visits");
		const listed = await p.flags.list();
		const rule = await p.ruleOf("cookieless-checkout");
		expect(listed.cookielessExperiments).toEqual({
			[String(rule.experiment_id)]: { mode: "visits", control: "control" },
		});
		const changed = await p.patch(made.id, { cookieless: "control" });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect((await p.get(made.id)).cookieless).toBe("control");
		expect((await p.flags.list()).cookielessExperiments).toEqual({
			[String(rule.experiment_id)]: { mode: "control", control: "control" },
		});
		// The retired `visit_days` is refused, saying why; so is anything else.
		const retired = await p.patch(made.id, { cookieless: "visit_days" });
		expect(retired.status).toBe(400);
		expect(JSON.stringify(retired.body)).toContain("retired");
		const refused = await p.patch(made.id, { cookieless: "sometimes" });
		expect(refused.status).toBe(400);
	});

	it("is made with one, and asked with it", async () => {
		const p = project();
		const made = await p.create({
			name: "Held",
			feature_flag_key: "held",
			cookieless: "control",
		});
		expect(made.cookieless).toBe("control");
		// A draft splits everyone: only a running experiment holds anyone out.
		expect((await p.flags.list()).cookielessExperiments).toEqual({});
		const retired = await p.call("POST", "/v0/experiments", {
			name: "Visit days",
			feature_flag_key: "visit-days",
			cookieless: "visit_days",
		});
		expect(retired.status).toBe(400);
	});
});
