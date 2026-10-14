/**
 * Saved experiments (API.md §5.39), held to PostHog's tests of its
 * experiment service at `019dfc5109`
 * (`products/experiments/backend/test/test_experiment_service.py`): create
 * and its defaults, the flag made or adopted, web experiments, baselines,
 * saved metrics, metric checks, updates and the flag sync, duplication.
 * PostHog calls `ExperimentService` directly; here each call is the API's,
 * through `handleApi` over the in-memory flag store, and PostHog's direct
 * writes to its tables are the API's writes. Its flags are Rules v1, a
 * multivariate split over groups; here a flag's split is one Rules v2
 * experiment rule, and a group beside it another rule. A shared metric's
 * uuid is the server's, and a metric's fingerprint is of its question,
 * which starts at the launch: a draft's metrics have none.
 *
 * Left out, each said where its test sends it: PostHog's legacy
 * `parameters`, `secondary_metrics` and `filters`, its `scheduling_config`
 * and folders, its team defaults, and a variant's `name`, none of which this
 * API takes; and a flag of one variant, which Rules v2 cannot make.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { useParser } from "@plovent/sql";
import { describe, expect, it } from "vitest";
import {
	experimentFilters,
	type ExperimentJson,
	type Json,
	meanOf,
	project,
} from "./savedexperiments.fixture.ts";

// SQL's parser, as a deployment has it: a `sql` math's aggregate is read with it.
useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

type Project = ReturnType<typeof project>;

/** The fixture's clock: PostHog's `timezone.now()`. */
const NOW = "2026-01-01T00:00:00Z";

/** PostHog's `_create_flag` unless told: `control` and `test`, 50 each, for everyone. */
const CONTROL_TEST = [
	{ key: "control", weight: 50 },
	{ key: "test", weight: 50 },
];

/** A flag without `control`: `baseline` and `test`. */
const BASELINE_TEST = [
	{ key: "baseline", weight: 50 },
	{ key: "test", weight: 50 },
];

/** PostHog's `_DEFAULT_METRIC`, the one `_create_draft_experiment` sends: `m1`, a mean of `$pageview`. */
const M1 = meanOf("$pageview", { uuid: "m1" });

const WEB_CONTROL = "Web experiments require a variant with key 'control'";
const RUNNING_VARIANTS = "Can't update feature_flag_variants on Experiment";
/** PostHog's serializer's refusal of a running experiment's flag config sent without the opt-in. */
const RUNNING_FLAG_CONFIG =
	"This experiment is running. To change its flag config, send update_feature_flag_params=true (or edit the feature flag directly).";

const SHA256 = /^[0-9a-f]{64}$/;

/** Variants as this API takes them, from `[key, share]` pairs. */
const shares = (...pairs: [string, number][]) =>
	pairs.map(([key, rollout_percentage]) => ({ key, rollout_percentage }));

/** A rule's variants as `[key, weight]` pairs. */
const splitOf = (rule: Json) =>
	(rule.variants as { key: string; weight: number }[]).map((variant) => [
		variant.key,
		variant.weight,
	]);

/** The shared metrics an experiment links, by id: PostHog's `experimenttosavedmetric_set`. */
const linkedIds = (experiment: ExperimentJson) => experiment.saved_metrics.map((link) => link.id);

/** PostHog's `_create_flag`: a flag of one experiment rule for everyone. */
const makeFlag = (p: Project, key: string, variants = CONTROL_TEST) =>
	p.makeFlag(key, experimentFilters(variants));

/** PostHog's `_create_draft_experiment`: its flag made first; `m1`, and its ordering. */
async function draftExperiment(p: Project, flagKey = "draft-flag") {
	await makeFlag(p, flagKey);
	return p.create({
		name: "Draft Experiment",
		feature_flag_key: flagKey,
		metrics: [M1],
		primary_metrics_ordered_uuids: ["m1"],
	});
}

/** PostHog's `_create_running_experiment`: its flag made with it, `m1`, launched. */
async function runningExperiment(p: Project) {
	const made = await p.create({
		name: "Running",
		feature_flag_key: "running-flag",
		metrics: [M1],
		primary_metrics_ordered_uuids: ["m1"],
	});
	const launched = await p.action(made.id, "launch");
	expect(launched.status, JSON.stringify(launched.body)).toBe(200);
	return launched.body as ExperimentJson;
}

/** A shared metric made: PostHog's `ExperimentSavedMetric.objects.create`, a mean of `event`. */
async function savedMetric(p: Project, name: string, event = "$pageview") {
	const made = await p.call("POST", "/v0/experiment_saved_metrics", {
		name,
		metric: meanOf(event),
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body as Json & { id: number; metric: Json & { uuid: string } };
}

/** A holdout made: PostHog's `ExperimentHoldout`, its `filters[0].rollout_percentage` the share held out. */
async function holdout(p: Project, name: string, exclusion_percentage: number) {
	const made = await p.call("POST", "/v0/experiment_holdouts", { name, exclusion_percentage });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body as Json & { id: number };
}

/** A flag's rules changed through the flags API: PostHog's `flag.filters = …; flag.save()`. */
async function changeRules(p: Project, key: string, change: (rules: Json[]) => Json[]) {
	const flag = await p.flagOf(key);
	const changed = await p.call("PATCH", `/v0/flags/${key}`, {
		filters: { ...flag.filters, rules: change(flag.filters.rules) },
	});
	expect(changed.status, JSON.stringify(changed.body)).toBe(200);
}

/** A cohort made: PostHog's `Cohort.objects.create`, and the condition that targets it. */
async function cohortCondition(p: Project, name: string) {
	// A dynamic cohort here is made with who is in it.
	const made = await p.call("POST", "/v0/cohorts", {
		name,
		filters: {
			properties: {
				type: "OR",
				values: [{ type: "person", key: "email", operator: "icontains", value: "@posthog.com" }],
			},
		},
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return { key: "id", value: made.body.id, type: "cohort" };
}

/** PostHog's `validate_experiment_metrics`, which here every write runs: an experiment made with these. */
const withMetrics = (metrics: unknown) =>
	project().call("POST", "/v0/experiments", {
		name: "Metrics",
		feature_flag_key: "metrics-flag",
		metrics,
	});

/** A mean of `$pageview`, its source's math as given, with a threshold of 100. */
const thresholded = (source: Json, extra: Json = {}): Json => ({
	type: "mean",
	source: { event: "$pageview", ...source },
	threshold: 100,
	...extra,
});

/** PostHog's `_retention_metric`: started by the exposure, `purchase` within the week. */
const retention = (extra: Json = {}): Json => ({
	type: "retention",
	start: "exposure",
	completion: { event: "purchase" },
	retention_window: { start: 0, end: 7, unit: "day" },
	start_handling: "first_seen",
	...extra,
});

describe("TestExperimentService", () => {
	// Basic creation.

	it("test_create_experiment_with_minimum_fields_uses_defaults: a draft on the flag, each setting its default", async () => {
		const p = project();
		await makeFlag(p, "minimum-flag");
		const made = await p.create({ name: "Minimum Experiment", feature_flag_key: "minimum-flag" });
		expect(made.name).toBe("Minimum Experiment");
		expect(made.feature_flag?.key).toBe("minimum-flag");
		expect([made.status, made.start_date]).toEqual(["draft", null]);
		expect(made.type).toBe("product");
		// PostHog's legacy `parameters`, `secondary_metrics` and `filters`, and its `scheduling_config`, are not kept here.
		expect([made.metrics, made.metrics_secondary]).toEqual([[], []]);
		expect([made.archived, made.deleted, made.conclusion, made.conclusion_comment]).toEqual([
			false,
			false,
			null,
			null,
		]);
		expect([made.primary_metrics_ordered_uuids, made.secondary_metrics_ordered_uuids]).toEqual([
			null,
			null,
		]);
		// No team defaults: its statistics are the question's own, Bayesian (§5.18).
		expect(made.stats).toEqual({});
		// PostHog's `exposure_criteria`, `{"filterTestAccounts": true}`.
		expect([made.filter_test_accounts, made.exposure, made.activation]).toEqual([true, null, null]);
		expect(made.description).toBe("");
	});

	it("test_create_experiment_creates_new_flag: made with it, off, named for it, control then test", async () => {
		const p = project();
		await p.create({ name: "New Flag Experiment", feature_flag_key: "brand-new-flag" });
		const flag = await p.flagOf("brand-new-flag");
		expect([flag.key, flag.name]).toEqual([
			"brand-new-flag",
			"Feature Flag for Experiment New Flag Experiment",
		]);
		expect(splitOf(await p.ruleOf("brand-new-flag")).map(([key]) => key)).toEqual([
			"control",
			"test",
		]);
		expect(flag.active).toBe(false);
	});

	it("test_create_launched_experiment_activates_flag: made with a start date, it runs, its flag on", async () => {
		const p = project();
		const made = await p.create({
			name: "Launched Experiment",
			feature_flag_key: "launched-flag",
			start_date: NOW,
		});
		expect(made.start_date).toBe(NOW);
		expect(made.status).not.toBe("draft");
		expect(made.feature_flag?.active).toBe(true);
		expect((await p.flagOf("launched-flag")).active).toBe(true);
	});

	// Metric fingerprints.

	it("test_metric_fingerprints_computed: each metric's fingerprint is SHA-256 hex", async () => {
		const p = project();
		await makeFlag(p, "fingerprint-test");
		const made = await p.create({
			name: "Fingerprint Test",
			feature_flag_key: "fingerprint-test",
			metrics: [meanOf("$pageview", { uuid: "uuid-1" })],
		});
		expect(made.metrics).toHaveLength(1);
		expect(made.metrics[0]).toHaveProperty("fingerprint");
		// A fingerprint is of the metric's question, which starts at the launch: a draft's metric has none yet.
		expect(made.metrics[0]?.fingerprint).toBeNull();
		const launched = await p.action(made.id, "launch");
		expect((launched.body as ExperimentJson).metrics[0]?.fingerprint).toMatch(SHA256);
	});

	// Web experiment variants.

	it("test_web_experiment_gets_variants: its flag's variants and shares, as the web experiments API gives them", async () => {
		const p = project();
		await makeFlag(p, "web-flag");
		const made = await p.create({
			name: "Web Experiment",
			feature_flag_key: "web-flag",
			type: "web",
		});
		const web = await p.call("GET", `/v0/web_experiments/${made.id}`);
		expect(web.body.variants).toEqual({
			control: { rollout_percentage: 50 },
			test: { rollout_percentage: 50 },
		});
		expect(made.variants).toEqual(shares(["control", 50], ["test", 50]));
	});

	// Flag validation errors.

	it("test_existing_flag_without_control_pins_baseline_to_first_variant: the first variant, kept as its baseline", async () => {
		const p = project();
		await makeFlag(p, "no-control", BASELINE_TEST);
		const made = await p.create({ name: "No Control", feature_flag_key: "no-control" });
		expect(made.baseline).toBe("baseline");
	});

	it("test_existing_flag_with_control_leaves_baseline_unset: control is the baseline without one kept", async () => {
		const p = project();
		await makeFlag(p, "with-control");
		const made = await p.create({ name: "With Control", feature_flag_key: "with-control" });
		expect(made.baseline).toBeNull();
	});

	it("test_create_web_experiment_without_control_raises: a web experiment's flag has a control", async () => {
		const p = project();
		await makeFlag(p, "no-control-web", BASELINE_TEST);
		const answer = await p.call("POST", "/v0/experiments", {
			name: "Bad Web",
			feature_flag_key: "no-control-web",
			type: "web",
		});
		expect([answer.status, answer.body.attr, answer.body.detail]).toEqual([
			400,
			"variants",
			WEB_CONTROL,
		]);
	});

	it("test_update_web_experiment_variants_dropping_control_raises: nor can a change take it away", async () => {
		const p = project();
		await makeFlag(p, "web-update-flag");
		const made = await p.create({
			name: "Web Update",
			feature_flag_key: "web-update-flag",
			type: "web",
		});
		const answer = await p.patch(made.id, {
			variants: shares(["variant-a", 50], ["variant-b", 50]),
		});
		expect([answer.status, answer.body.attr, answer.body.detail]).toEqual([
			400,
			"variants",
			WEB_CONTROL,
		]);
	});

	it("test_update_variants_reorder_pins_currently_effective_baseline: the first variant before the reorder", async () => {
		const p = project();
		const made = await draftExperiment(p, "reorder-flag");
		await changeRules(p, "reorder-flag", (rules) =>
			rules.map((rule) => ({
				...rule,
				variants: [
					{ key: "variant-a", weight: 50, value: "variant-a" },
					{ key: "variant-b", weight: 50, value: "variant-b" },
				],
			})),
		);
		const updated = await p.patch(made.id, {
			variants: shares(["variant-b", 50], ["variant-a", 50]),
		});
		expect(updated.status, JSON.stringify(updated.body)).toBe(200);
		expect(updated.body.baseline).toBe("variant-a");
	});

	const MOVES: [string, Json][] = [
		[
			"variants_update",
			{ variants: shares(["variant-a", 34], ["variant-b", 33], ["variant-c", 33]) },
		],
		["baseline_update", { baseline: "variant-a" }],
	];
	for (const [row, change] of MOVES) {
		it(`test_update_moving_baseline_onto_excluded_variant_raises: ${row}`, async () => {
			const p = project();
			await makeFlag(p, "excluded-baseline-flag", [
				{ key: "control", weight: 34 },
				{ key: "variant-a", weight: 33 },
				{ key: "variant-b", weight: 33 },
			]);
			const made = await p.create({
				name: "Excluded Baseline",
				feature_flag_key: "excluded-baseline-flag",
				excluded_variants: ["variant-a"],
			});
			const answer = await p.patch(made.id, change);
			expect([answer.status, answer.body.attr, answer.body.detail]).toEqual([
				400,
				"excluded_variants",
				"baseline variant cannot be excluded ('variant-a')",
			]);
		});
	}

	it("test_existing_flag_with_one_variant_raises: an experiment splits between two variants at least", async () => {
		const p = project();
		// A Rules v2 experiment rule has 2 to 20 variants: a flag of one variant is one value for everyone.
		await p.makeFlag("one-variant", {
			version: 2,
			return_type: "string",
			default_value: null,
			rules: [{ rule_type: "targeted_release", targeting: { properties: [] }, value: "control" }],
		});
		const answer = await p.call("POST", "/v0/experiments", {
			name: "One Variant",
			feature_flag_key: "one-variant",
		});
		expect([answer.status, answer.body.attr]).toEqual([400, "feature_flag_key"]);
		expect(answer.body.detail).toContain("at least 2 variants");
	});

	// Saved metrics.

	it("test_saved_metrics_linked: linked as sent, the ordering left alone", async () => {
		const p = project();
		await makeFlag(p, "saved-metrics-test");
		const shared = await savedMetric(p, "My Saved Metric");
		const made = await p.create({
			name: "Saved Metrics Test",
			feature_flag_key: "saved-metrics-test",
			saved_metrics: [{ id: shared.id, type: "primary" }],
		});
		expect(linkedIds(made)).toEqual([shared.id]);
		expect(made.primary_metrics_ordered_uuids).toBeNull();
	});

	it("test_create_experiment_rejects_saved_metrics_from_another_team: another project's is not found", async () => {
		const p = project();
		await makeFlag(p, "saved-metrics-team-check");
		const theirs = await savedMetric(project(), "Other Team Metric");
		const answer = await p.call("POST", "/v0/experiments", {
			name: "Wrong Team Metric",
			feature_flag_key: "saved-metrics-team-check",
			saved_metrics: [{ id: theirs.id, type: "primary" }],
		});
		expect([answer.status, answer.body.attr, answer.body.detail]).toEqual([
			400,
			"saved_metrics",
			"Saved metric does not exist or does not belong to this project",
		]);
	});

	// Metric checks: every write's, by the `experiment` question's own reader.

	it("test_validate_experiment_metrics_accepts_none", async () => {
		const answer = await withMetrics(null);
		expect([answer.status, answer.body.metrics]).toEqual([201, []]);
	});

	it("test_validate_experiment_metrics_accepts_empty_list", async () => {
		const answer = await withMetrics([]);
		expect([answer.status, answer.body.metrics]).toEqual([201, []]);
	});

	const SUMMED: [string, Json][] = [
		["threshold_on_sum", { math: "sum", math_property: "amount" }],
		// `total` counts events and reads no property: the question refuses one sent with it.
		["threshold_on_total_count", { math: "total" }],
	];
	for (const [row, source] of SUMMED) {
		it(`test_validate_experiment_metrics_accepts_threshold_on_summed_math: ${row}`, async () => {
			const answer = await withMetrics([thresholded(source)]);
			expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		});
	}

	// The question's words, not PostHog's: each says it is the threshold.
	const UNSUPPORTED: [string, Json][] = [
		["threshold_on_unique_session", { math: "unique_session" }],
		["threshold_on_dau", { math: "dau" }],
		// PostHog's `hogql` math is `sql` here, its aggregate `math_sql`.
		["threshold_on_hogql", { math: "sql", math_sql: "count()" }],
	];
	for (const [row, source] of UNSUPPORTED) {
		it(`test_validate_experiment_metrics_rejects_threshold_on_unsupported_math: ${row}`, async () => {
			const answer = await withMetrics([thresholded(source)]);
			expect([answer.status, answer.body.attr]).toEqual([400, "metrics[0].threshold"]);
			expect(answer.body.detail).toContain("threshold");
		});
	}

	const NON_POSITIVE: [string, number][] = [
		["zero", 0],
		["negative", -5],
	];
	for (const [row, threshold] of NON_POSITIVE) {
		it(`test_validate_experiment_metrics_rejects_non_positive_threshold: ${row}`, async () => {
			const answer = await withMetrics([
				thresholded({ math: "sum", math_property: "amount" }, { threshold }),
			]);
			expect([answer.status, answer.body.attr]).toEqual([400, "metrics[0].threshold"]);
			expect(answer.body.detail).toContain("threshold");
		});
	}

	const BOUNDS: [string, Json][] = [
		["lower_bound", { lower_bound_percentile: 0.01 }],
		["upper_bound", { upper_bound_percentile: 0.99 }],
	];
	for (const [row, bounds] of BOUNDS) {
		it(`test_validate_experiment_metrics_rejects_threshold_with_winsorization: ${row}`, async () => {
			const answer = await withMetrics([
				thresholded({ math: "sum", math_property: "amount" }, bounds),
			]);
			expect([answer.status, answer.body.attr]).toEqual([400, "metrics[0].threshold"]);
			expect(answer.body.detail).toContain("threshold");
		});
	}

	it("test_validate_experiment_metrics_accepts_conversion_window_on_custom_start_retention", async () => {
		const answer = await withMetrics([
			retention({
				start: { event: "$pageview" },
				start_handling: "last_seen",
				conversion_window: { value: 14, unit: "day" },
			}),
		]);
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
	});

	const IGNORED: [string, Json, string, string | null][] = [
		[
			"conversion_window",
			{ conversion_window: { value: 14, unit: "day" } },
			"metrics[0].start",
			"conversion window",
		],
		// A conversion window is one `{value, unit}` here: a unit alone is refused as a window without its value.
		[
			"conversion_window_unit_only",
			{ conversion_window: { unit: "day" } },
			"metrics[0].conversion_window.value",
			null,
		],
		// The question's words, which do not name `last_seen` as PostHog's do.
		["last_seen_start_handling", { start_handling: "last_seen" }, "metrics[0].start", null],
	];
	for (const [row, overrides, attr, fragment] of IGNORED) {
		it(`test_validate_experiment_metrics_rejects_ignored_settings_on_exposure_start: ${row}`, async () => {
			const answer = await withMetrics([retention(overrides)]);
			expect([answer.status, answer.body.attr]).toEqual([400, attr]);
			if (fragment) expect(answer.body.detail).toContain(fragment);
		});
	}

	// Service contract fields.

	it("test_create_experiment_with_all_fields: each field kept as sent", async () => {
		const p = project();
		const held = await holdout(p, "All Fields Holdout", 10);
		const primary = await savedMetric(p, "Primary Saved Metric");
		const secondary = await savedMetric(p, "Secondary Saved Metric");
		// PostHog's `parameters`, `secondary_metrics`, `create_in_folder`, `filters` and `scheduling_config` are not taken here.
		const made = await p.create({
			name: "All Fields Experiment",
			feature_flag_key: "all-fields-flag",
			description: "All optional fields set",
			type: "web",
			variants: shares(["control", 34], ["variant-a", 33], ["variant-b", 33]),
			rollout_percentage: 80,
			metrics: [meanOf("$pageview", { uuid: "inline-primary" })],
			metrics_secondary: [meanOf("$pageleave", { uuid: "inline-secondary" })],
			stats: { method: "frequentist", alpha: 0.08 },
			filter_test_accounts: true,
			holdout_id: held.id,
			saved_metrics: [
				{ id: primary.id, type: "primary" },
				{ id: secondary.id, type: "secondary" },
			],
			start_date: NOW,
			end_date: "2026-01-15T00:00:00Z",
			primary_metrics_ordered_uuids: ["manual-primary"],
			secondary_metrics_ordered_uuids: ["manual-secondary"],
			archived: true,
			deleted: true,
			conclusion: "won",
			conclusion_comment: "Shipped to 100%",
		});
		expect([made.name, made.description, made.type]).toEqual([
			"All Fields Experiment",
			"All optional fields set",
			"web",
		]);
		expect([made.feature_flag?.key, made.feature_flag?.active]).toEqual(["all-fields-flag", true]);
		expect(made.holdout_id).toBe(held.id);
		expect([made.archived, made.deleted]).toEqual([true, true]);
		expect([made.conclusion, made.conclusion_comment]).toEqual(["won", "Shipped to 100%"]);
		expect(made.metrics.map((metric) => metric.uuid)).toEqual(["inline-primary"]);
		expect(made.metrics[0]?.fingerprint).toMatch(SHA256);
		expect(made.metrics_secondary.map((metric) => metric.uuid)).toEqual(["inline-secondary"]);
		expect(made.metrics_secondary[0]?.fingerprint).toMatch(SHA256);
		const web = await p.call("GET", `/v0/web_experiments/${made.id}`);
		expect(web.body.variants).toEqual({
			control: { rollout_percentage: 34 },
			"variant-a": { rollout_percentage: 33 },
			"variant-b": { rollout_percentage: 33 },
		});
		// Stored as sent: the ordering is a display hint, so create does not fill in the other uuids.
		expect([made.primary_metrics_ordered_uuids, made.secondary_metrics_ordered_uuids]).toEqual([
			["manual-primary"],
			["manual-secondary"],
		]);
	});

	// Status field.

	const STATUSES: [string, string | null, string | null][] = [
		["draft", null, null],
		["running", NOW, null],
		["stopped", NOW, "2026-01-08T00:00:00Z"],
	];
	for (const [expected, start_date, end_date] of STATUSES) {
		it(`test_create_experiment_sets_correct_status: ${expected}`, async () => {
			const made = await project().create({
				name: `Status ${expected}`,
				feature_flag_key: `status-${expected}`,
				start_date,
				end_date,
			});
			expect(made.status).toBe(expected);
		});
	}

	// Update experiment.

	it("test_update_experiment_basic_fields: its name and description changed", async () => {
		const p = project();
		const made = await draftExperiment(p);
		const updated = await p.patch(made.id, {
			name: "Updated Name",
			description: "Updated description",
		});
		expect([updated.status, updated.body.name, updated.body.description]).toEqual([
			200,
			"Updated Name",
			"Updated description",
		]);
	});

	it("test_update_experiment_rejects_extra_keys: a key it does not take is refused", async () => {
		const p = project();
		const made = await draftExperiment(p);
		const answer = await p.patch(made.id, { unknown_key: "value" });
		expect([answer.status, answer.body.attr, answer.body.detail]).toEqual([
			400,
			"unknown_key",
			"Can't update keys: unknown_key on Experiment",
		]);
	});

	it("test_update_experiment_allows_matching_feature_flag_key: its own flag key sent again is no change", async () => {
		const p = project();
		const made = await draftExperiment(p);
		const updated = await p.patch(made.id, { name: "Same Key OK", feature_flag_key: "draft-flag" });
		expect([updated.status, updated.body.name, updated.body.feature_flag_key]).toEqual([
			200,
			"Same Key OK",
			"draft-flag",
		]);
	});

	it("test_get_feature_flag_key_strips_tombstone_for_deleted_flag: its flag deleted, its key as made", async () => {
		const p = project();
		const made = await draftExperiment(p, "tombstone-key-flag");
		expect((await p.call("DELETE", "/v0/flags/tombstone-key-flag")).status).toBe(204);
		expect((await p.get(made.id)).feature_flag_key).toBe("tombstone-key-flag");
	});

	it("test_update_experiment_rejects_different_feature_flag_key: its flag key cannot change", async () => {
		const p = project();
		const made = await draftExperiment(p);
		const answer = await p.patch(made.id, { feature_flag_key: "different-key" });
		expect([answer.status, answer.body.attr, answer.body.detail]).toEqual([
			400,
			"feature_flag_key",
			"Can't update keys: feature_flag_key on Experiment",
		]);
	});

	it("test_update_experiment_launches_by_setting_start_date: a start date launches it, its flag on", async () => {
		const p = project();
		// Its flag made with it, off while it is a draft.
		const made = await p.create({
			name: "Launch Test",
			feature_flag_key: "launch-test-flag",
			metrics: [M1],
			primary_metrics_ordered_uuids: ["m1"],
		});
		expect([made.status, made.feature_flag?.active]).toEqual(["draft", false]);
		const updated = await p.patch(made.id, { start_date: NOW });
		expect([updated.status, updated.body.start_date]).toEqual([200, NOW]);
		expect((await p.flagOf("launch-test-flag")).active).toBe(true);
	});

	it("test_update_experiment_rejects_variants_change_after_launch: launched, its variants are fixed", async () => {
		const p = project();
		const made = await draftExperiment(p);
		expect((await p.patch(made.id, { start_date: NOW })).status).toBe(200);
		const variants = shares(["control", 34], ["test", 33], ["new_variant", 33]);
		// Through the API, PostHog's serializer refuses a running experiment's flag config sent without the opt-in, first.
		const answer = await p.patch(made.id, { variants });
		expect([answer.status, answer.body.attr, answer.body.detail]).toEqual([
			400,
			"variants",
			RUNNING_FLAG_CONFIG,
		]);
		// With it, the service's refusal, which this test holds.
		const opted = await p.patch(made.id, { update_feature_flag_params: true, variants });
		expect([opted.status, opted.body.attr, opted.body.detail]).toEqual([
			400,
			"variants",
			RUNNING_VARIANTS,
		]);
	});

	it("test_update_experiment_rejects_holdout_change_after_launch: launched, its holdout is fixed", async () => {
		const p = project();
		const held = await holdout(p, "Holdout", 10);
		const made = await draftExperiment(p);
		expect((await p.patch(made.id, { start_date: NOW })).status).toBe(200);
		const answer = await p.patch(made.id, { holdout_id: held.id });
		expect([answer.status, answer.body.attr, answer.body.detail]).toEqual([
			400,
			"holdout_id",
			"Can't update holdout on running Experiment",
		]);
	});

	it("test_update_experiment_syncs_feature_flag_variants_for_draft: a draft's variants written to its rule", async () => {
		const p = project();
		const made = await draftExperiment(p);
		const updated = await p.patch(made.id, {
			variants: shares(["control", 34], ["test", 33], ["variant-b", 33]),
		});
		expect(updated.status, JSON.stringify(updated.body)).toBe(200);
		const split = splitOf(await p.ruleOf("draft-flag"));
		expect(split).toHaveLength(3);
		expect(split[2]?.[0]).toBe("variant-b");
	});

	it("test_update_running_experiment_syncs_flag_when_update_feature_flag_params_true: its split and rollout written", async () => {
		const p = project();
		const running = await runningExperiment(p);
		const before = await p.ruleOf("running-flag");
		expect([splitOf(before)[0], before.rollout_percentage]).toEqual([["control", 50], 100]);
		const updated = await p.patch(running.id, {
			update_feature_flag_params: true,
			variants: shares(["control", 75], ["test", 25]),
			rollout_percentage: 50,
		});
		expect(updated.status, JSON.stringify(updated.body)).toBe(200);
		const after = await p.ruleOf("running-flag");
		expect([splitOf(after), after.rollout_percentage]).toEqual([
			[
				["control", 75],
				["test", 25],
			],
			50,
		]);
	});

	const NO_OPT_IN: [string, Json][] = [
		["absent", {}],
		["false", { update_feature_flag_params: false }],
	];
	for (const [row, extra] of NO_OPT_IN) {
		it(`test_update_running_experiment_does_not_sync_flag: ${row}`, async () => {
			const p = project();
			const running = await runningExperiment(p);
			expect(splitOf(await p.ruleOf("running-flag"))[0]).toEqual(["control", 50]);
			const answer = await p.patch(running.id, {
				...extra,
				variants: shares(["control", 75], ["test", 25]),
			});
			// Through the API, PostHog's serializer refuses the config, rather than the service dropping it.
			expect([answer.status, answer.body.attr, answer.body.detail]).toEqual([
				400,
				"variants",
				RUNNING_FLAG_CONFIG,
			]);
			expect(splitOf(await p.ruleOf("running-flag"))[0]).toEqual(["control", 50]);
		});
	}

	it("test_update_running_experiment_with_flag_preserves_single_group_with_custom_conditions: its targeting and rollout kept", async () => {
		const p = project();
		const running = await runningExperiment(p);
		const inCohort = await cohortCondition(p, "Internal / Test users");
		await changeRules(p, "running-flag", (rules) =>
			rules.map((rule) => ({
				...rule,
				targeting: { properties: [inCohort] },
				rollout_percentage: 57,
			})),
		);
		const updated = await p.patch(running.id, {
			update_feature_flag_params: true,
			variants: shares(["control", 70], ["test", 30]),
		});
		expect(updated.status, JSON.stringify(updated.body)).toBe(200);
		const rules = (await p.flagOf("running-flag")).filters.rules;
		expect(rules).toHaveLength(1);
		const rule = rules[0] as Json;
		expect(rule.targeting).toEqual({ properties: [inCohort] });
		expect(rule.rollout_percentage).toBe(57);
		expect(splitOf(rule)).toEqual([
			["control", 70],
			["test", 30],
		]);
	});

	it("test_update_running_experiment_with_flag_preserves_multiple_groups: its flag's other rule kept too", async () => {
		const p = project();
		const running = await runningExperiment(p);
		const inCohort = await cohortCondition(p, "Internal / Test users");
		const inUs = { key: "country", value: "US", type: "person" };
		// PostHog's second group is a second rule here: Rules v2 splits only in an experiment rule.
		await changeRules(p, "running-flag", (rules) => [
			...rules.map((rule) => ({
				...rule,
				targeting: { properties: [inCohort] },
				rollout_percentage: 57,
			})),
			{
				rule_type: "percentage_rollout",
				targeting: { properties: [inUs] },
				rollout_percentage: 100,
				on_rollout_miss: "continue",
				value: "control",
			},
		]);
		const updated = await p.patch(running.id, {
			update_feature_flag_params: true,
			variants: shares(["control", 70], ["test", 30]),
		});
		expect(updated.status, JSON.stringify(updated.body)).toBe(200);
		const rules = (await p.flagOf("running-flag")).filters.rules;
		expect(rules).toHaveLength(2);
		expect([rules[0]?.targeting, rules[0]?.rollout_percentage]).toEqual([
			{ properties: [inCohort] },
			57,
		]);
		expect([rules[1]?.targeting, rules[1]?.rollout_percentage]).toEqual([
			{ properties: [inUs] },
			100,
		]);
		expect(splitOf(rules[0] as Json)).toEqual([
			["control", 70],
			["test", 30],
		]);
	});

	it("test_update_running_experiment_with_flag_still_rejects_adding_variants: with the opt-in, its variants still fixed", async () => {
		const p = project();
		const running = await runningExperiment(p);
		const answer = await p.patch(running.id, {
			update_feature_flag_params: true,
			variants: shares(["control", 34], ["test", 33], ["new_variant", 33]),
		});
		expect([answer.status, answer.body.attr, answer.body.detail]).toEqual([
			400,
			"variants",
			RUNNING_VARIANTS,
		]);
	});

	it("test_update_experiment_recalculates_fingerprints: launched, its metric's fingerprint changes", async () => {
		const p = project();
		const made = await draftExperiment(p);
		const original = made.metrics[0]?.fingerprint;
		const updated = await p.patch(made.id, { start_date: NOW });
		expect(updated.status, JSON.stringify(updated.body)).toBe(200);
		const fingerprint = (updated.body as ExperimentJson).metrics[0]?.fingerprint;
		expect(fingerprint).not.toBe(original);
		expect(fingerprint).toMatch(SHA256);
	});

	const LISTS: [string, "metrics" | "metrics_secondary"][] = [
		["primary", "metrics"],
		["secondary", "metrics_secondary"],
	];
	for (const [row, field] of LISTS) {
		it(`test_update_experiment_auto_generates_uuids: ${row}`, async () => {
			const p = project();
			const made = await draftExperiment(p);
			const updated = await p.patch(made.id, { [field]: [meanOf("$pageview")] });
			expect(updated.status, JSON.stringify(updated.body)).toBe(200);
			const metrics = (updated.body as ExperimentJson)[field];
			expect(metrics).toHaveLength(1);
			expect(metrics[0]?.uuid).toBeTruthy();
		});
	}
	for (const [row, field] of LISTS) {
		it(`test_update_experiment_preserves_provided_metric_uuids: ${row}`, async () => {
			const p = project();
			const made = await draftExperiment(p);
			const updated = await p.patch(made.id, {
				[field]: [meanOf("$pageview", { uuid: "explicit-uuid" })],
			});
			expect(updated.status, JSON.stringify(updated.body)).toBe(200);
			expect((updated.body as ExperimentJson)[field][0]?.uuid).toBe("explicit-uuid");
		});
	}

	const ORDERINGS: [string, Record<string, string[]>][] = [
		["inline_add", { metrics: ["p1", "p2", "p3"] }],
		["inline_remove", { metrics_secondary: [] }],
		["shared_attach", { saved_metrics: ["sm-1:primary", "sm-2:secondary"] }],
		["shared_detach", { saved_metrics: [] }],
		["move_between_sections", { metrics: ["p1"], metrics_secondary: ["s1", "p2"] }],
	];
	for (const [row, spec] of ORDERINGS) {
		it(`test_metric_changes_leave_ordering_untouched: ${row}`, async () => {
			const p = project();
			await makeFlag(p, "ordering-untouched");
			const saved = new Map([
				["sm-1", await savedMetric(p, "sm-1")],
				["sm-2", await savedMetric(p, "sm-2")],
			]);
			const inline = (uuid: string) => meanOf("$pageview", { uuid });
			// A shared metric's uuid is the server's: the ordering names it as given.
			const sm1 = saved.get("sm-1")?.metric.uuid;
			const made = await p.create({
				name: "Ordering untouched",
				feature_flag_key: "ordering-untouched",
				metrics: [inline("p1"), inline("p2")],
				metrics_secondary: [inline("s1")],
				saved_metrics: [{ id: saved.get("sm-1")?.id, type: "primary" }],
				primary_metrics_ordered_uuids: [sm1, "p2", "p1"],
				secondary_metrics_ordered_uuids: ["s1"],
			});
			const update: Json = {};
			for (const [field, value] of Object.entries(spec)) {
				update[field] =
					field === "saved_metrics"
						? value.map((ref) => {
								const [name, type] = ref.split(":") as [string, string];
								return { id: saved.get(name)?.id, type };
							})
						: value.map(inline);
			}
			const updated = await p.patch(made.id, update);
			expect(updated.status, JSON.stringify(updated.body)).toBe(200);
			expect([
				updated.body.primary_metrics_ordered_uuids,
				updated.body.secondary_metrics_ordered_uuids,
			]).toEqual([[sm1, "p2", "p1"], ["s1"]]);
		});
	}

	it("test_update_experiment_replaces_saved_metrics: the links sent, and only they", async () => {
		const p = project();
		const made = await draftExperiment(p);
		const sm1 = await savedMetric(p, "SM1");
		const sm2 = await savedMetric(p, "SM2", "$pageleave");
		expect(
			(await p.patch(made.id, { saved_metrics: [{ id: sm1.id, type: "primary" }] })).status,
		).toBe(200);
		expect(linkedIds(await p.get(made.id))).toEqual([sm1.id]);
		expect(
			(await p.patch(made.id, { saved_metrics: [{ id: sm2.id, type: "secondary" }] })).status,
		).toBe(200);
		expect(linkedIds(await p.get(made.id))).toEqual([sm2.id]);
	});

	it("test_update_experiment_rolls_back_saved_metric_changes_on_validation_error: refused, its links as they were", async () => {
		const p = project();
		await makeFlag(p, "rollback-update");
		const sm1 = await savedMetric(p, "SM1");
		const sm2 = await savedMetric(p, "SM2", "$pageleave");
		const made = await p.create({
			name: "Rollback Update",
			feature_flag_key: "rollback-update",
			saved_metrics: [{ id: sm1.id, type: "primary" }],
		});
		const answer = await p.patch(made.id, {
			saved_metrics: [{ id: sm2.id, type: "secondary" }],
			unknown_key: "value",
		});
		expect([answer.status, answer.body.detail]).toEqual([
			400,
			"Can't update keys: unknown_key on Experiment",
		]);
		const found = await p.get(made.id);
		expect(linkedIds(found)).toEqual([sm1.id]);
		expect(found.primary_metrics_ordered_uuids).toBeNull();
	});

	it("test_update_experiment_validates_saved_metrics_before_mutation: a link that is not an object, refused first", async () => {
		const p = project();
		await makeFlag(p, "saved-metrics-update-validate");
		const sm1 = await savedMetric(p, "SM1");
		const made = await p.create({
			name: "Update Validation",
			feature_flag_key: "saved-metrics-update-validate",
			saved_metrics: [{ id: sm1.id, type: "primary" }],
		});
		const answer = await p.patch(made.id, { saved_metrics: [[sm1.id]] });
		expect(answer.status).toBe(400);
		expect(linkedIds(await p.get(made.id))).toEqual([sm1.id]);
		// Said of the link: PostHog's "Saved metric must be an object", in the schema's words.
		expect([answer.body.attr, answer.body.detail]).toEqual([
			"saved_metrics[0]",
			"`saved_metrics[0]` must be an object",
		]);
	});

	it("test_update_experiment_validates_unknown_keys_before_saved_metric_mutation: an unknown key, refused first", async () => {
		const p = project();
		await makeFlag(p, "validate-before-mutate");
		const sm1 = await savedMetric(p, "SM1");
		const sm2 = await savedMetric(p, "SM2", "$pageleave");
		const made = await p.create({
			name: "Validate Before Mutate",
			feature_flag_key: "validate-before-mutate",
			saved_metrics: [{ id: sm1.id, type: "primary" }],
		});
		const answer = await p.patch(made.id, {
			saved_metrics: [{ id: sm2.id, type: "secondary" }],
			unknown_key: "value",
		});
		expect([answer.status, answer.body.attr, answer.body.detail]).toEqual([
			400,
			"unknown_key",
			"Can't update keys: unknown_key on Experiment",
		]);
		expect(linkedIds(await p.get(made.id))).toEqual([sm1.id]);
	});

	it("test_update_experiment_restore_with_deleted_flag_raises: not restored without its flag", async () => {
		const p = project();
		const made = await draftExperiment(p);
		expect((await p.patch(made.id, { deleted: true })).status).toBe(200);
		expect((await p.call("DELETE", "/v0/flags/draft-flag")).status).toBe(204);
		const answer = await p.patch(made.id, { deleted: false });
		expect([answer.status, answer.body.attr, answer.body.detail]).toEqual([
			400,
			"deleted",
			"Cannot restore experiment: the linked feature flag has been deleted. Restore the feature flag first, then restore the experiment.",
		]);
	});

	it("test_update_experiment_updates_holdout_on_draft: a draft's holdout written to its rule", async () => {
		const p = project();
		const held = await holdout(p, "H", 10);
		const made = await draftExperiment(p);
		const updated = await p.patch(made.id, { holdout_id: held.id });
		expect(updated.status, JSON.stringify(updated.body)).toBe(200);
		// Its seed the server's, shared by every rule that names the holdout.
		expect((await p.ruleOf("draft-flag")).holdout).toEqual({
			id: held.id,
			exclusion_percentage: 10,
			seed: expect.any(String),
		});
		expect((await p.flagOf("draft-flag")).filters).not.toHaveProperty("holdout_groups");
	});

	// Duplicate experiment.

	it("test_duplicate_experiment_creates_draft_copy: a draft, on the same flag", async () => {
		const p = project();
		await makeFlag(p, "dup-source");
		const source = await p.create({
			name: "Original",
			feature_flag_key: "dup-source",
			description: "Original desc",
			start_date: NOW,
		});
		const duplicated = await p.action(source.id, "duplicate");
		expect(duplicated.status, JSON.stringify(duplicated.body)).toBe(201);
		const copy = duplicated.body as ExperimentJson;
		expect([copy.name, copy.description, copy.status]).toEqual([
			"Original (Copy)",
			"Original desc",
			"draft",
		]);
		expect([copy.start_date, copy.end_date, copy.archived, copy.deleted]).toEqual([
			null,
			null,
			false,
			false,
		]);
		expect(copy.id).not.toBe(source.id);
		// The same flag key: the flag reused.
		expect(copy.feature_flag?.id).toBe(source.feature_flag?.id);
	});

	it("test_duplicate_experiment_generates_unique_name: `(Copy)`, then `(Copy) 1`", async () => {
		const p = project();
		await makeFlag(p, "dup-unique-1");
		const source = await p.create({ name: "Test", feature_flag_key: "dup-unique-1" });
		const first = await p.action(source.id, "duplicate");
		expect([first.status, first.body.name]).toEqual([201, "Test (Copy)"]);
		const second = await p.action(source.id, "duplicate");
		expect([second.status, second.body.name]).toEqual([201, "Test (Copy) 1"]);
	});

	it("test_duplicate_experiment_with_custom_flag_key: an existing flag adopted, its variants its own", async () => {
		const p = project();
		await makeFlag(p, "dup-custom-source");
		await makeFlag(p, "dup-custom-target", [
			{ key: "control", weight: 34 },
			{ key: "test", weight: 33 },
			{ key: "extra", weight: 33 },
		]);
		const source = await p.create({ name: "Custom Key", feature_flag_key: "dup-custom-source" });
		const duplicated = await p.action(source.id, "duplicate", {
			feature_flag_key: "dup-custom-target",
		});
		expect(duplicated.status, JSON.stringify(duplicated.body)).toBe(201);
		const copy = duplicated.body as ExperimentJson;
		expect(copy.feature_flag?.key).toBe("dup-custom-target");
		expect(splitOf(await p.ruleOf("dup-custom-target", copy.flag_rule_id))).toHaveLength(3);
	});

	it("test_duplicate_experiment_copies_saved_metrics: its links copied", async () => {
		const p = project();
		await makeFlag(p, "dup-saved");
		const shared = await savedMetric(p, "SM");
		const source = await p.create({
			name: "With Saved",
			feature_flag_key: "dup-saved",
			saved_metrics: [{ id: shared.id, type: "primary" }],
		});
		const duplicated = await p.action(source.id, "duplicate");
		expect(duplicated.status, JSON.stringify(duplicated.body)).toBe(201);
		expect(linkedIds(duplicated.body as ExperimentJson)).toEqual([shared.id]);
	});

	// Index 0 is the truthiness edge case: a guard of `if index` would drop it.
	const GROUPS: [string, number][] = [
		["index_zero", 0],
		["index_one", 1],
	];
	for (const [row, index] of GROUPS) {
		it(`test_duplicate_experiment_preserves_group_aggregation: ${row}`, async () => {
			const p = project();
			await p.makeFlag("dup-group-source", {
				...experimentFilters(CONTROL_TEST),
				aggregation_group_type_index: index,
			});
			const source = await p.create({ name: "Group Source", feature_flag_key: "dup-group-source" });
			// A new key: a new flag, made from the source's.
			const duplicated = await p.action(source.id, "duplicate", {
				feature_flag_key: "dup-group-target",
			});
			expect(duplicated.status, JSON.stringify(duplicated.body)).toBe(201);
			const copy = duplicated.body as ExperimentJson;
			expect(copy.feature_flag?.id).not.toBe(source.feature_flag?.id);
			expect((await p.flagOf("dup-group-target")).filters.aggregation_group_type_index).toBe(index);
		});
	}

	// Only the rule's rollout percentage is copied; its targeting and the flag's other rules are not.
	const SOURCE_RULES: [string, (rule: Json) => Json[]][] = [
		["single_group", (rule) => [{ ...rule, rollout_percentage: 20 }]],
		[
			"targeting_and_extra_groups_dropped",
			(rule) => [
				{
					...rule,
					targeting: {
						properties: [{ key: "email", type: "person", value: "a@b.com", operator: "exact" }],
					},
					rollout_percentage: 20,
				},
				// PostHog's extra group is another rule here.
				{
					rule_type: "percentage_rollout",
					targeting: { properties: [] },
					rollout_percentage: 55,
					on_rollout_miss: "continue",
					value: "control",
				},
			],
		],
	];
	for (const [row, rulesOf] of SOURCE_RULES) {
		it(`test_duplicate_experiment_inherits_rollout_percentage: ${row}`, async () => {
			const p = project();
			const filters = experimentFilters(CONTROL_TEST);
			await p.makeFlag("dup-rollout-source", {
				...filters,
				rules: rulesOf((filters.rules as Json[])[0] as Json),
			});
			const source = await p.create({
				name: "Rollout Source",
				feature_flag_key: "dup-rollout-source",
			});
			// A new key: a new flag, made from the source's.
			const duplicated = await p.action(source.id, "duplicate", {
				feature_flag_key: "dup-rollout-target",
			});
			expect(duplicated.status, JSON.stringify(duplicated.body)).toBe(201);
			const copy = duplicated.body as ExperimentJson;
			expect(copy.feature_flag?.id).not.toBe(source.feature_flag?.id);
			const rules = (await p.flagOf("dup-rollout-target")).filters.rules;
			// Its rule's percentage, but nothing else: one rule, for everyone.
			expect(rules).toHaveLength(1);
			expect(rules[0]?.rollout_percentage).toBe(20);
			expect(rules[0]?.targeting).toEqual({ properties: [] });
		});
	}
});
