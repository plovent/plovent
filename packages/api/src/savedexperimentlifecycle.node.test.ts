/**
 * Saved experiments (API.md §5.39), held to PostHog's tests of them at
 * `019dfc5109` (`products/experiments/backend/test/test_presentation_api.py`):
 * duplicating one, its metrics' fingerprints, its statuses, each lifecycle
 * endpoint and what it refuses, its exposure cohort, its statistics, its
 * metrics' ordering, its excluded variants, its tags and its `version`. Each
 * goes through `handleApi` over the in-memory flag store, PostHog's requests
 * sent as `/v0` takes them.
 *
 * Left out, as this API has none of them: PostHog's activity log, its
 * `can_freeze_exposure`, `allow_unknown_events`, its legacy `filters` and
 * `parameters` (a flag's config is `variants`), variants' names, a flag's
 * archive and a cohort's compiled bytecode; and the values of PostHog's
 * fingerprints, which hash its own metric JSON. Who is in an exposure cohort
 * needs events, which this harness has none of: the condition that decides
 * it is held instead. Pausing pauses the experiment's rule, its flag left on.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { useParser } from "@plovent/sql";
import { describe, expect, it } from "vitest";
import {
	type Answer,
	type ExperimentJson,
	experimentFilters,
	type Json,
	meanOf,
	project,
} from "./savedexperiments.fixture.ts";

// SQL's parser, as a deployment is given it: an exposure's `sql` filter is read with it.
useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

type Project = ReturnType<typeof project>;

const DAY = 24 * 60 * 60_000;

/** PostHog's `control` and `test`, 50 each; their names left out, as a rule's variants have none. */
const CONTROL_TEST = [
	{ key: "control", rollout_percentage: 50 },
	{ key: "test", rollout_percentage: 50 },
];

/** A refusal's status and detail. */
const said = (answer: Answer) => [answer.status, answer.body.detail];

/** Metrics less what is each one's own: its uuid, and its fingerprint, which is of its experiment's start. */
const stripped = (metrics: readonly Json[]) =>
	metrics.map(({ uuid: _uuid, fingerprint: _fingerprint, ...rest }) => rest);

/** A rule's weights, by variant. */
const weights = (rule: Json) =>
	Object.fromEntries(
		(rule.variants as { key: string; weight: number }[]).map((variant) => [
			variant.key,
			variant.weight,
		]),
	);

/** PostHog's `_create_running_experiment`: one mean metric, launched. */
async function running(p: Project, name: string, key: string): Promise<ExperimentJson> {
	const made = await p.create({ name, feature_flag_key: key, metrics: [meanOf("$pageview")] });
	const launched = await p.action(made.id, "launch");
	expect(launched.status, JSON.stringify(launched.body)).toBe(200);
	return launched.body as ExperimentJson;
}

describe("TestExperimentCRUD", () => {
	/** PostHog's original: launched at its start, its split and a metric of each kind. */
	const original = (key: string, more: Json = {}): Json => ({
		name: "Original Experiment",
		description: "Original description",
		start_date: "2021-12-01T10:23:00Z",
		end_date: null,
		feature_flag_key: key,
		variants: CONTROL_TEST,
		metrics: [meanOf("$pageview")],
		metrics_secondary: [meanOf("$click")],
		...more,
	});

	it("test_duplicate_experiment: a draft copy, its settings and metrics as they were, new uuids, the same flag", async () => {
		const { create, action } = project();
		const made = await create(
			original("duplicate-test-flag", {
				stats: { method: "bayesian" },
				filter_test_accounts: true,
			}),
		);
		const answer = await action(made.id, "duplicate", {});
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		const copy = answer.body as ExperimentJson;
		expect(copy.name).toBe("Original Experiment (Copy)");
		expect([copy.description, copy.type]).toEqual([made.description, made.type]);
		// PostHog's `parameters`: its flag's split, here the one rule both read.
		expect([copy.variants, copy.rollout_percentage, copy.aggregation_group_type_index]).toEqual([
			made.variants,
			made.rollout_percentage,
			made.aggregation_group_type_index,
		]);
		expect(stripped(copy.metrics)).toEqual(stripped(made.metrics));
		expect(stripped(copy.metrics_secondary)).toEqual(stripped(made.metrics_secondary));
		const uuids = new Set(made.metrics.map((metric) => metric.uuid));
		expect(copy.metrics.filter((metric) => uuids.has(metric.uuid))).toEqual([]);
		expect(copy.stats).toEqual(made.stats);
		// PostHog's `exposure_criteria`.
		expect([
			copy.exposure,
			copy.activation,
			copy.multiple_variants,
			copy.filter_test_accounts,
		]).toEqual([made.exposure, made.activation, made.multiple_variants, made.filter_test_accounts]);
		expect(copy.feature_flag_key).toBe(made.feature_flag_key);
		expect([copy.start_date, copy.end_date, copy.archived, copy.deleted]).toEqual([
			null,
			null,
			false,
			false,
		]);
		expect(copy.id).not.toBe(made.id);
	});

	it("test_duplicate_experiment_name_conflict_resolution: the second copy is `(Copy) 1`", async () => {
		const { create, action } = project();
		const made = await create({
			name: "Conflict Test",
			feature_flag_key: "name-conflict-test-flag",
		});
		const first = await action(made.id, "duplicate", {});
		expect([first.status, first.body.name]).toEqual([201, "Conflict Test (Copy)"]);
		const second = await action(made.id, "duplicate", {});
		expect([second.status, second.body.name]).toEqual([201, "Conflict Test (Copy) 1"]);
	});

	it("test_duplicate_experiment_with_custom_feature_flag: onto a flag already there, its split the flag's, the rest its source's", async () => {
		const { create, action, makeFlag } = project();
		const made = await create(original("original-flag"));
		// PostHog's flag of one release group and a multivariate split: here one experiment rule.
		await makeFlag(
			"duplicate-test-flag",
			experimentFilters([
				{ key: "control", weight: 50 },
				{ key: "test", weight: 50 },
			]),
		);
		const answer = await action(made.id, "duplicate", { feature_flag_key: "duplicate-test-flag" });
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		const copy = answer.body as ExperimentJson;
		expect([copy.feature_flag_key, copy.feature_flag?.key]).toEqual([
			"duplicate-test-flag",
			"duplicate-test-flag",
		]);
		expect(copy.description).toBe(made.description);
		expect(copy.variants).toEqual(CONTROL_TEST);
		// The rest of PostHog's `parameters`: its rollout and group type.
		expect([copy.rollout_percentage, copy.aggregation_group_type_index]).toEqual([
			made.rollout_percentage,
			made.aggregation_group_type_index,
		]);
		expect(stripped(copy.metrics)).toEqual(stripped(made.metrics));
		expect(stripped(copy.metrics_secondary)).toEqual(stripped(made.metrics_secondary));
		const uuids = new Set(made.metrics.map((metric) => metric.uuid));
		expect(copy.metrics.filter((metric) => uuids.has(metric.uuid))).toEqual([]);
		expect([copy.start_date, copy.end_date, copy.archived]).toEqual([null, null, false]);
	});

	it("test_duplicate_experiment_with_existing_flag_uses_new_flag_variants: the flag's variants, not its source's", async () => {
		const { create, action, makeFlag } = project();
		const made = await create({
			name: "Original Experiment",
			feature_flag_key: "original-flag",
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "original-variant", rollout_percentage: 50 },
			],
		});
		await makeFlag(
			"new-flag-with-different-variants",
			experimentFilters([
				{ key: "control", weight: 34 },
				{ key: "new-variant-1", weight: 33 },
				{ key: "new-variant-2", weight: 33 },
			]),
		);
		const answer = await action(made.id, "duplicate", {
			feature_flag_key: "new-flag-with-different-variants",
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		expect(answer.body.feature_flag_key).toBe("new-flag-with-different-variants");
		expect(answer.body.variants).toEqual([
			{ key: "control", rollout_percentage: 34 },
			{ key: "new-variant-1", rollout_percentage: 33 },
			{ key: "new-variant-2", rollout_percentage: 33 },
		]);
	});

	it("test_duplicate_experiment_rejects_blank_feature_flag_key: refused, and no copy made", async () => {
		const { create, action, call } = project();
		const made = await create({ name: "Original Experiment", feature_flag_key: "original-flag" });
		const answer = await action(made.id, "duplicate", { feature_flag_key: "" });
		expect(answer.status).toBe(400);
		const listed = await call("GET", "/v0/experiments");
		const names = (listed.body.experiments as Json[]).map((experiment) => experiment.name);
		expect(names.filter((name) => name === "Original Experiment (Copy)")).toEqual([]);
	});

	it("test_metric_fingerprinting: each metric fingerprinted once launched, on update too", async () => {
		const { create, patch } = project();
		const made = await create({
			name: "Fingerprint Test Experiment",
			description: "",
			start_date: null,
			end_date: null,
			feature_flag_key: "fingerprint-test",
			metrics: [
				{
					uuid: "metric-1",
					name: "Initial Mean Metric",
					type: "mean",
					source: { event: "$session_duration" },
				},
				{
					uuid: "metric-2",
					name: "Initial Funnel Metric",
					type: "funnel",
					steps: [{ event: "$pageview" }, { event: "$autocapture" }],
				},
				{
					uuid: "metric-3",
					name: "Initial Ratio Metric",
					type: "ratio",
					numerator: { event: "$session_duration" },
					denominator: { event: "$autocapture" },
				},
			],
			primary_metrics_ordered_uuids: ["metric-1", "metric-2", "metric-3"],
		});
		// A draft's are none: a fingerprint is of its question, which needs a start. PostHog hashes a draft's too.
		expect(made.metrics.map((metric) => [metric.uuid, metric.fingerprint])).toEqual([
			["metric-1", null],
			["metric-2", null],
			["metric-3", null],
		]);
		// PostHog's sources' `name` is a label, which a source here has none of.
		const updated = await patch(made.id, {
			metrics: [
				{
					goal: "increase",
					uuid: "964398d7-ec8a-424d-890b-4e6bbc9a5c84",
					steps: [{ event: "$pageview" }],
					type: "funnel",
					conversion_window: { value: 14, unit: "day" },
					order: "unordered",
				},
				{
					goal: "increase",
					uuid: "824e38ae-f9d7-41f4-962c-74c9e744529a",
					source: { event: "$pageview" },
					type: "mean",
					conversion_window: { value: 14, unit: "day" },
					lower_bound_percentile: 0.05,
					upper_bound_percentile: 0.95,
				},
				{
					goal: "decrease",
					uuid: "70e0c887-1f32-4c7d-8405-0faded2e9722",
					numerator: { event: "$pageview" },
					denominator: { event: "$pageview", math: "total" },
					type: "ratio",
					conversion_window: { value: 14, unit: "day" },
				},
			],
			primary_metrics_ordered_uuids: [
				"964398d7-ec8a-424d-890b-4e6bbc9a5c84",
				"824e38ae-f9d7-41f4-962c-74c9e744529a",
				"70e0c887-1f32-4c7d-8405-0faded2e9722",
			],
			start_date: "2024-01-01T10:00:00Z",
			stats: { method: "frequentist" },
			exposure: { event: "$feature_flag_called", filters: [] },
		});
		expect(updated.status, JSON.stringify(updated.body)).toBe(200);
		// PostHog's values are SHA-256 of its own metric JSON, plovent's of each metric's question
		// (`fingerprintOf`): so each is held to being one, and its metric's own.
		const fingerprints = (updated.body as ExperimentJson).metrics.map((metric) => [
			metric.type,
			metric.fingerprint,
		]);
		expect(fingerprints.map(([type]) => type)).toEqual(["funnel", "mean", "ratio"]);
		for (const [, fingerprint] of fingerprints) expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(new Set(fingerprints.map(([, fingerprint]) => fingerprint)).size).toBe(3);
	});

	it("test_creating_draft_experiment_sets_status_draft: made without a start, a draft", async () => {
		const { create } = project();
		const made = await create({ name: "Status Draft Test", feature_flag_key: "status-draft-flag" });
		// PostHog's `can_freeze_exposure` is not kept: there is no freezing exposure here.
		expect(made.status).toBe("draft");
	});

	it("test_launching_experiment_sets_status_running: made with a start, running", async () => {
		const { create } = project();
		const made = await create({
			name: "Status Running Test",
			feature_flag_key: "status-running-flag",
			start_date: "2021-12-01T10:23:00Z",
		});
		expect(made.status).toBe("running");
	});

	it("test_ending_experiment_sets_status_stopped: given an end, stopped", async () => {
		const { create, patch } = project();
		const made = await create({
			name: "Status Stopped Test",
			feature_flag_key: "status-stopped-flag",
			start_date: "2021-12-01T10:23:00Z",
		});
		const ended = await patch(made.id, { end_date: "2021-12-10T00:00:00Z" });
		expect([ended.status, ended.body.status]).toEqual([200, "stopped"]);
	});

	it("test_update_draft_to_running_sets_status: a draft given a start, running", async () => {
		const { create, patch } = project();
		const made = await create({
			name: "Draft to Running",
			feature_flag_key: "draft-to-running-flag",
		});
		expect(made.status).toBe("draft");
		const started = await patch(made.id, { start_date: "2021-12-01T10:23:00Z" });
		expect([started.status, started.body.status]).toEqual([200, "running"]);
	});

	it("test_duplicating_running_experiment_sets_status_draft: a running one's copy is a draft", async () => {
		const { create, action } = project();
		const made = await create({
			name: "Running Experiment",
			feature_flag_key: "running-dup-flag",
			start_date: "2021-12-01T10:23:00Z",
		});
		expect(made.status).toBe("running");
		const copy = await action(made.id, "duplicate", { feature_flag_key: "running-dup-flag-copy" });
		expect([copy.status, copy.body.status]).toEqual([201, "draft"]);
	});

	it("test_duplicating_stopped_experiment_sets_status_draft: a stopped one's copy is a draft", async () => {
		const { create, patch, action } = project();
		const made = await create({
			name: "Stopped Experiment",
			feature_flag_key: "stopped-dup-flag",
			start_date: "2021-12-01T10:23:00Z",
		});
		await patch(made.id, { end_date: "2021-12-10T00:00:00Z" });
		const copy = await action(made.id, "duplicate", { feature_flag_key: "stopped-dup-flag-copy" });
		expect([copy.status, copy.body.status]).toEqual([201, "draft"]);
	});

	it("test_launch_experiment_endpoint: running from now, its flag on", async () => {
		const { create, action, flagOf } = project();
		const made = await create({
			name: "Launch Endpoint Test",
			feature_flag_key: "launch-endpoint-flag",
			metrics: [meanOf("$pageview")],
		});
		expect(made.status).toBe("draft");
		expect((await flagOf("launch-endpoint-flag")).active).toBe(false);
		const launched = await action(made.id, "launch");
		expect(launched.status, JSON.stringify(launched.body)).toBe(200);
		expect(launched.body.status).toBe("running");
		expect(launched.body.start_date).not.toBeNull();
		expect((await flagOf("launch-endpoint-flag")).active).toBe(true);
	});

	it("test_launch_experiment_endpoint_already_running: refused", async () => {
		const { create, action } = project();
		const made = await create({
			name: "Already Running Endpoint",
			feature_flag_key: "already-running-endpoint",
			start_date: "2024-01-01T10:00:00Z",
			metrics: [meanOf("$pageview")],
		});
		expect(said(await action(made.id, "launch"))).toEqual([
			400,
			"Experiment has already been launched.",
		]);
	});

	it("test_launch_experiment_endpoint_without_metrics: launched all the same", async () => {
		const { create, action } = project();
		const made = await create({
			name: "No Metrics Endpoint",
			feature_flag_key: "no-metrics-endpoint",
		});
		const launched = await action(made.id, "launch");
		expect([launched.status, launched.body.status]).toEqual([200, "running"]);
	});

	it("test_archive_experiment_endpoint: an ended one archived", async () => {
		const { create, action } = project();
		const made = await create({
			name: "Archive Endpoint Test",
			feature_flag_key: "archive-endpoint-flag",
			start_date: "2024-01-01T10:00:00Z",
			end_date: "2024-01-15T10:00:00Z",
			metrics: [meanOf("$pageview")],
		});
		expect(made.archived).toBe(false);
		const archived = await action(made.id, "archive");
		expect([archived.status, archived.body.archived]).toEqual([200, true]);
	});

	it("test_archive_experiment_endpoint_disables_feature_flag: its flag off, in the answer too", async () => {
		const { create, action, flagOf } = project();
		const made = await create({
			name: "Archive And Disable Flag",
			feature_flag_key: "archive-disable-flag",
			start_date: "2024-01-01T10:00:00Z",
			end_date: "2024-01-15T10:00:00Z",
			metrics: [meanOf("$pageview")],
		});
		const archived = await action(made.id, "archive", { disable_feature_flag: true });
		expect(archived.status, JSON.stringify(archived.body)).toBe(200);
		expect((archived.body.feature_flag as Json).active).toBe(false);
		// Turned off, not archived: there is no flag archive here (§5.39).
		expect((await flagOf("archive-disable-flag")).active).toBe(false);
	});

	it("test_archive_experiment_endpoint_not_ended: a running one is refused", async () => {
		const { create, action } = project();
		const made = await create({
			name: "Archive Running Endpoint",
			feature_flag_key: "archive-running-endpoint",
			start_date: "2024-01-01T10:00:00Z",
			metrics: [meanOf("$pageview")],
		});
		expect(said(await action(made.id, "archive"))).toEqual([
			400,
			"Experiment must be ended before it can be archived.",
		]);
	});

	it("test_unarchive_experiment_endpoint: archived, then not", async () => {
		const { create, action } = project();
		const made = await create({
			name: "Unarchive Endpoint Test",
			feature_flag_key: "unarchive-endpoint-flag",
			start_date: "2024-01-01T10:00:00Z",
			end_date: "2024-01-15T10:00:00Z",
			metrics: [meanOf("$pageview")],
		});
		const archived = await action(made.id, "archive");
		expect([archived.status, archived.body.archived]).toEqual([200, true]);
		const unarchived = await action(made.id, "unarchive");
		expect([unarchived.status, unarchived.body.archived]).toEqual([200, false]);
	});

	it("test_unarchive_experiment_endpoint_not_archived: refused", async () => {
		const { create, action } = project();
		const made = await create({
			name: "Unarchive Not Archived",
			feature_flag_key: "unarchive-not-archived-flag",
			start_date: "2024-01-01T10:00:00Z",
			end_date: "2024-01-15T10:00:00Z",
			metrics: [meanOf("$pageview")],
		});
		expect(said(await action(made.id, "unarchive"))).toEqual([400, "Experiment is not archived."]);
	});

	it("test_pause_experiment_endpoint: paused, its people given no variant", async () => {
		const p = project();
		const data = await running(p, "Pause Endpoint", "pause-endpoint-flag");
		expect((await p.flagOf("pause-endpoint-flag")).active).toBe(true);
		const paused = await p.action(data.id, "pause");
		expect([paused.status, paused.body.status]).toEqual([200, "paused"]);
		// PostHog turns its flag off; here its rule is paused (§5.39), and `/flags` gives the flag's default.
		expect((await p.ruleOf("pause-endpoint-flag", data.flag_rule_id)).paused).toBe(true);
		const outcome = (await p.answer("pause-endpoint-flag")) as Json | undefined;
		expect([outcome?.reason, outcome?.value]).toEqual(["experiment_paused", null]);
	});

	it("test_resume_experiment_endpoint: running again, its people given a variant", async () => {
		const p = project();
		const data = await running(p, "Resume Endpoint", "resume-endpoint-flag");
		const paused = await p.action(data.id, "pause");
		expect([paused.status, paused.body.status]).toEqual([200, "paused"]);
		const resumed = await p.action(data.id, "resume");
		expect([resumed.status, resumed.body.status]).toEqual([200, "running"]);
		expect((resumed.body.feature_flag as Json).active).toBe(true);
		expect((await p.flagOf("resume-endpoint-flag")).active).toBe(true);
		// Its rule's pause, as above.
		expect((await p.ruleOf("resume-endpoint-flag", data.flag_rule_id)).paused).toBe(false);
		const outcome = (await p.answer("resume-endpoint-flag")) as Json | undefined;
		expect(outcome?.reason).toBe("experiment_split");
		expect(["control", "test"]).toContain(outcome?.value);
	});

	it("test_pause_experiment_already_paused_returns_400: a second pause is refused", async () => {
		const p = project();
		const data = await running(p, "Double Pause", "double-pause-flag");
		await p.action(data.id, "pause");
		expect(said(await p.action(data.id, "pause"))).toEqual([400, "Experiment is already paused."]);
	});

	it("test_resume_experiment_not_paused_returns_400: refused", async () => {
		const p = project();
		const data = await running(p, "Resume Not Paused", "resume-not-paused-flag");
		expect(said(await p.action(data.id, "resume"))).toEqual([400, "Experiment is not paused."]);
	});

	it("test_pause_draft_experiment_returns_400: refused", async () => {
		const { create, action } = project();
		const made = await create({ name: "Pause Draft", feature_flag_key: "pause-draft-flag" });
		expect(said(await action(made.id, "pause"))).toEqual([
			400,
			"Experiment has not been launched yet.",
		]);
	});

	it("test_pause_ended_experiment_returns_400: refused", async () => {
		const { create, action } = project();
		const made = await create({
			name: "Pause Ended",
			feature_flag_key: "pause-ended-flag",
			start_date: "2024-01-01T10:00:00Z",
			end_date: "2024-01-15T10:00:00Z",
		});
		expect(said(await action(made.id, "pause"))).toEqual([400, "Experiment has already ended."]);
	});

	it("test_end_experiment_endpoint: stopped with its conclusion, its flag left on", async () => {
		const p = project();
		const data = await running(p, "End Endpoint", "end-endpoint-flag");
		const ended = await p.action(data.id, "end", {
			conclusion: "won",
			conclusion_comment: "Test variant won",
		});
		expect(ended.status, JSON.stringify(ended.body)).toBe(200);
		expect(ended.body.status).toBe("stopped");
		expect(ended.body.end_date).not.toBeNull();
		expect([ended.body.conclusion, ended.body.conclusion_comment]).toEqual([
			"won",
			"Test variant won",
		]);
		expect((ended.body.feature_flag as Json).active).toBe(true);
	});

	it("test_end_experiment_invalid_conclusion_returns_400: a conclusion that is none of PostHog's is refused", async () => {
		const p = project();
		const data = await running(p, "End Invalid Conclusion", "end-invalid-conclusion-flag");
		const ended = await p.action(data.id, "end", { conclusion: "amazing" });
		expect([ended.status, ended.body.attr]).toEqual([400, "conclusion"]);
	});

	it("test_end_experiment_draft_returns_400: refused", async () => {
		const { create, action } = project();
		const made = await create({ name: "End Draft", feature_flag_key: "end-draft-endpoint-flag" });
		expect(said(await action(made.id, "end"))).toEqual([
			400,
			"Experiment has not been launched yet.",
		]);
	});

	it("test_ship_variant_endpoint_default_preserves_groups: its weights 100 and 0, ended, the rest of its flag as it was", async () => {
		const p = project();
		const data = await running(p, "Ship Endpoint", "ship-endpoint-flag");
		const before = await p.flagOf("ship-endpoint-flag");
		const shipped = await p.action(data.id, "ship_variant", {
			variant_key: "test",
			conclusion: "won",
			conclusion_comment: "Test won",
		});
		expect(shipped.status, JSON.stringify(shipped.body)).toBe(200);
		expect(shipped.body.status).toBe("stopped");
		expect(shipped.body.end_date).not.toBeNull();
		expect([shipped.body.conclusion, shipped.body.conclusion_comment]).toEqual(["won", "Test won"]);
		// Rules v2: its rule's weights, where PostHog's are a multivariate's percentages.
		expect(weights(await p.ruleOf("ship-endpoint-flag", data.flag_rule_id))).toEqual({
			control: 0,
			test: 100,
		});
		// PostHog's groups kept and no catch-all: every rule as it was but for those weights.
		const after = await p.flagOf("ship-endpoint-flag");
		expect(after.filters.rules).toEqual(
			before.filters.rules.map((rule) =>
				rule.id === data.flag_rule_id
					? {
							...rule,
							variants: (rule.variants as Json[]).map((variant) => ({
								...variant,
								weight: variant.key === "test" ? 100 : 0,
							})),
						}
					: rule,
			),
		);
		// PostHog's activity log is not kept (§5.39).
	});

	it("test_ship_variant_endpoint_release_to_everyone_prepends_catch_all: its rule first, for everyone", async () => {
		const p = project();
		const data = await running(p, "Ship Everyone", "ship-everyone-flag");
		const shipped = await p.action(data.id, "ship_variant", {
			variant_key: "test",
			release_to_everyone: true,
			conclusion: "won",
		});
		expect(shipped.status, JSON.stringify(shipped.body)).toBe(200);
		expect(weights(await p.ruleOf("ship-everyone-flag", data.flag_rule_id)).test).toBe(100);
		// No catch-all group, nor its description: the rule itself targets everyone, at 100%, first (§5.39).
		const [first] = (await p.flagOf("ship-everyone-flag")).filters.rules;
		expect([first?.id, first?.rollout_percentage, first?.targeting]).toEqual([
			data.flag_rule_id,
			100,
			{ properties: [] },
		]);
	});

	it("test_ship_variant_on_stopped_experiment: an ended one ships, its conclusion changed", async () => {
		const p = project();
		const data = await running(p, "Ship Stopped Endpoint", "ship-stopped-endpoint-flag");
		await p.action(data.id, "end", { conclusion: "inconclusive" });
		const shipped = await p.action(data.id, "ship_variant", {
			variant_key: "test",
			conclusion: "won",
		});
		expect(shipped.status, JSON.stringify(shipped.body)).toBe(200);
		expect(shipped.body.conclusion).toBe("won");
		expect(weights(await p.ruleOf("ship-stopped-endpoint-flag", data.flag_rule_id)).test).toBe(100);
	});

	it("test_ship_variant_invalid_variant_key_returns_400: a variant its flag has not is refused", async () => {
		const p = project();
		const data = await running(p, "Ship Invalid Variant", "ship-invalid-variant-endpoint-flag");
		expect(said(await p.action(data.id, "ship_variant", { variant_key: "nonexistent" }))).toEqual([
			400,
			"Variant 'nonexistent' not found on feature flag.",
		]);
	});

	it("test_ship_variant_missing_variant_key_returns_400: refused", async () => {
		const p = project();
		const data = await running(p, "Ship Missing Key", "ship-missing-key-endpoint-flag");
		const shipped = await p.action(data.id, "ship_variant", {});
		expect([shipped.status, shipped.body.attr]).toEqual([400, "variant_key"]);
	});

	it("test_ship_variant_draft_returns_400: refused", async () => {
		const { create, action } = project();
		const made = await create({ name: "Ship Draft", feature_flag_key: "ship-draft-endpoint-flag" });
		expect(said(await action(made.id, "ship_variant", { variant_key: "test" }))).toEqual([
			400,
			"Experiment has not been launched yet.",
		]);
	});

	it("test_ship_variant_invalid_conclusion_returns_400: refused", async () => {
		const p = project();
		const data = await running(
			p,
			"Ship Invalid Conclusion",
			"ship-invalid-conclusion-endpoint-flag",
		);
		const shipped = await p.action(data.id, "ship_variant", {
			variant_key: "test",
			conclusion: "amazing",
		});
		expect([shipped.status, shipped.body.attr]).toEqual([400, "conclusion"]);
	});

	it("test_create_with_nonexistent_action_returns_400: a metric's action that is none is refused, by its id", async () => {
		const { call } = project();
		const answer = await call("POST", "/v0/experiments", {
			name: "Bad Action Experiment",
			feature_flag_key: "bad-action-api-flag",
			metrics: [{ type: "mean", source: { action: 999999 } }],
		});
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("999999");
	});
});

describe("TestExperimentAuxiliaryEndpoints", () => {
	const START = "2024-01-01T10:23:00Z";

	/** PostHog's `_generate_experiment`, as sent: three variants, from its start. */
	const generated = (start: string | null = START, more: Json = {}): Json => ({
		name: "Test Experiment",
		description: "",
		start_date: start,
		end_date: null,
		feature_flag_key: "a-b-test",
		variants: [
			{ key: "control", rollout_percentage: 33 },
			{ key: "test_1", rollout_percentage: 33 },
			{ key: "test_2", rollout_percentage: 34 },
		],
		...more,
	});

	const generate = async (p: Project, start: string | null = START, more: Json = {}) => {
		const made = await p.create(generated(start, more));
		expect([made.name, made.feature_flag_key]).toEqual(["Test Experiment", "a-b-test"]);
		return made;
	};

	const exposureCohort = (p: Project, id: number) =>
		p.call("POST", `/v0/experiments/${id}/exposure_cohort`, {});

	/** PostHog's `cohort_X`: a person property. */
	const cohortX = async (p: Project) => {
		const made = await p.call("POST", "/v0/cohorts", {
			name: "cohort_X",
			filters: {
				properties: {
					type: "AND",
					values: [
						{ key: "$pageview", value: "http://example.com", type: "person", operator: "exact" },
					],
				},
			},
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body.id as number;
	};

	/**
	 * PostHog's custom exposure filter's properties, in this API's filters:
	 * an event's, a cohort, PostHog's HogQL (here SQL) and a person's.
	 */
	const exposureFilters = (cohort: number): Json[] => [
		{ type: "event", key: "bonk", value: "bonk" },
		{ type: "cohort", key: "id", value: cohort },
		{ type: "sql", key: "properties.$current_url in ('x', 'y')" },
		{ type: "person", key: "bonk-person", value: "bonk" },
	];

	/**
	 * What of them PostHog's cohort keeps: the event's and the HogQL, not the
	 * cohort nor the person's. A cohort here holds event property filters
	 * alone, so an SQL one is refused rather than dropped (a deliberate
	 * difference); without it, the event's is kept.
	 */
	const KEPT = [{ key: "bonk", type: "event", value: "bonk" }];

	/** The SQL filter's refusal, then the exposure without it, as the cohort is made of it. */
	async function withoutSql(p: Project, id: number, exposure: Json) {
		const refused = await exposureCohort(p, id);
		expect(refused.status, JSON.stringify(refused.body)).toBe(400);
		expect(refused.body.detail).toBe(
			"An exposure cohort holds its exposure's event property filters only: its sql filter cannot be one here",
		);
		const filters = (exposure.filters as Json[]).filter((filter) => filter.type !== "sql");
		const changed = await p.patch(id, { exposure: { ...exposure, filters } });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
	}

	/**
	 * The cohort read back, its one condition: PostHog's OR of an OR of it.
	 * Its `explicit_datetime` is held to the instant, which plovent writes in
	 * its own ISO 8601 form.
	 */
	async function conditionOf(p: Project, cohort: Json, start: string) {
		expect(cohort.name).toBe('Users exposed to experiment "Test Experiment"');
		const found = await p.call("GET", `/v0/cohorts/${cohort.id}`);
		expect(found.status, JSON.stringify(found.body)).toBe(200);
		expect([found.body.name, found.body.is_static]).toEqual([cohort.name, false]);
		expect(found.body.filters).toEqual(cohort.filters);
		expect(found.body.filters).toEqual({
			properties: { type: "OR", values: [{ type: "OR", values: [expect.any(Object)] }] },
		});
		const filters = found.body.filters as { properties: { values: [{ values: [Json] }] } };
		const { explicit_datetime, ...condition } = filters.properties.values[0].values[0];
		expect(Date.parse(explicit_datetime as string)).toBe(Date.parse(start));
		return condition;
	}

	it("test_create_exposure_cohort_for_experiment: those who called its flag since its start", async () => {
		const p = project();
		const made = await generate(p);
		const answer = await exposureCohort(p, made.id);
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		const cohort = answer.body.cohort as Json;
		// PostHog's `experiment_set`: the experiment names its cohort.
		expect((await p.get(made.id)).exposure_cohort).toBe(cohort.id);
		// PostHog reads who is in it from events; here the condition that decides it.
		expect(await conditionOf(p, cohort, START)).toEqual({
			type: "behavioral",
			value: "performed_event",
			key: "$feature_flag_called",
			negation: false,
			event_type: "events",
			event_filters: [
				{ key: "$feature_flag", value: ["a-b-test"], operator: "exact", type: "event" },
			],
		});
	});

	it("test_create_exposure_cohort_for_experiment_with_custom_event_exposure: its event, the filters a cohort keeps", async () => {
		const p = project();
		const cohort = await cohortX(p);
		const exposure = { event: "custom_exposure_event", filters: exposureFilters(cohort) };
		const made = await generate(p, START, { exposure, filter_test_accounts: false });
		await withoutSql(p, made.id, exposure);
		const answer = await exposureCohort(p, made.id);
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		const exposed = answer.body.cohort as Json;
		expect((await p.get(made.id)).exposure_cohort).toBe(exposed.id);
		// PostHog's `bytecode` and `conditionHash` are its compiled cohort, which is not kept here.
		expect(await conditionOf(p, exposed, START)).toEqual({
			event_filters: KEPT,
			event_type: "events",
			key: "custom_exposure_event",
			negation: false,
			type: "behavioral",
			value: "performed_event",
		});
	});

	it("test_create_exposure_cohort_for_experiment_with_custom_action_filters_exposure: its action, the filters a cohort keeps", async () => {
		const p = project();
		const cohort = await cohortX(p);
		const action1 = await p.call("POST", "/v0/actions", {
			name: "action1",
			steps: [
				{
					event: "insight viewed",
					properties: [
						{ key: "insight", type: "event", value: ["RETENTION"], operator: "exact" },
						{ key: "id", value: cohort, type: "cohort" },
					],
				},
				{
					event: "insight viewed",
					properties: [{ key: "filters_count", type: "event", value: "1", operator: "gt" }],
				},
				{ event: "$autocapture", url: "/123", url_matching: "regex" },
			],
		});
		expect(action1.status, JSON.stringify(action1.body)).toBe(201);
		const start = new Date(p.clock.now - 5 * DAY).toISOString();
		// PostHog takes the action's id as a string too; here it is the id itself.
		const exposure = { action: action1.body.id, filters: exposureFilters(cohort) };
		const made = await generate(p, start, { exposure, filter_test_accounts: false });
		await withoutSql(p, made.id, exposure);
		const answer = await exposureCohort(p, made.id);
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		const exposed = answer.body.cohort as Json;
		expect((await p.get(made.id)).exposure_cohort).toBe(exposed.id);
		// The test's clock is fixed: its start exactly, where PostHog allows an hour.
		expect(await conditionOf(p, exposed, start)).toEqual({
			event_filters: KEPT,
			event_type: "actions",
			key: action1.body.id,
			negation: false,
			type: "behavioral",
			value: "performed_event",
		});
	});

	it("test_create_exposure_cohort_for_experiment_with_invalid_action_filters_exposure: an action id that is none is refused", async () => {
		const p = project();
		// PostHog makes the experiment and refuses its cohort ("Invalid action ID"); here its exposure is
		// checked on every write, so the experiment is refused, and there is none to make a cohort of.
		const made = await p.call(
			"POST",
			"/v0/experiments",
			generated(START, {
				exposure: {
					action: "oogabooga",
					filters: [
						{ type: "event", key: "bonk", value: "bonk" },
						{ type: "sql", key: "properties.$current_url in ('x', 'y')" },
						{ type: "person", key: "bonk-person", value: "bonk" },
					],
				},
				filter_test_accounts: false,
			}),
		);
		expect([made.status, made.body.attr]).toEqual([400, "exposure.action"]);
		expect((await p.call("GET", "/v0/experiments")).body.experiments).toEqual([]);
	});

	it("test_create_exposure_cohort_for_experiment_with_draft_experiment: a draft's is refused", async () => {
		const p = project();
		const made = await generate(p, null);
		expect(said(await exposureCohort(p, made.id))).toEqual([
			400,
			"Experiment does not have a start date",
		]);
	});

	it("test_create_exposure_cohort_for_experiment_with_existing_cohort: a second is refused", async () => {
		const p = project();
		const made = await generate(p);
		const first = await exposureCohort(p, made.id);
		expect(first.status, JSON.stringify(first.body)).toBe(201);
		expect(said(await exposureCohort(p, made.id))).toEqual([
			400,
			"Experiment already has an exposure cohort",
		]);
	});

	it("test_create_experiment_with_stats_config: its statistics kept as sent", async () => {
		const { create } = project();
		const made = await create({
			name: "Stats Config Test Experiment",
			description: "",
			start_date: null,
			end_date: null,
			feature_flag_key: "stats-config-test",
			stats: { method: "bayesian" },
		});
		expect([made.name, made.feature_flag_key]).toEqual([
			"Stats Config Test Experiment",
			"stats-config-test",
		]);
		expect((made.stats as Json).method).toBe("bayesian");
	});

	it("test_saved_metric_add_remove_does_not_log_ordering_changes: linking and unlinking a shared metric leaves its ordering alone", async () => {
		const p = project();
		const saved = await p.call("POST", "/v0/experiment_saved_metrics", {
			name: "Ordering Test Metric",
			metric: meanOf("$pageview"),
		});
		expect(saved.status, JSON.stringify(saved.body)).toBe(201);
		const made = await p.create({
			name: "Ordering Activity Test",
			feature_flag_key: "ordering-activity-test",
		});
		// PostHog's activity log is not kept (§5.39): its counts of entries are left out.
		const added = await p.patch(made.id, {
			saved_metrics: [{ id: saved.body.id, type: "secondary" }],
		});
		expect(added.status, JSON.stringify(added.body)).toBe(200);
		expect((await p.get(made.id)).secondary_metrics_ordered_uuids).toBeNull();
		const removed = await p.patch(made.id, { saved_metrics: [] });
		expect(removed.status, JSON.stringify(removed.body)).toBe(200);
		expect((await p.get(made.id)).secondary_metrics_ordered_uuids).toBeNull();
	});

	const ORDERINGS: Array<[string, unknown, number, string[] | null]> = [
		["duplicates_deduped", ["uuid-a", "uuid-a", "uuid-b"], 200, ["uuid-a", "uuid-b"]],
		["missing_metric_uuid_accepted", ["not-a-metric"], 200, ["not-a-metric"]],
		["null_stored", null, 200, null],
		["blank_entry_rejected", ["uuid-a", ""], 400, ["uuid-a"]],
		["non_list_rejected", "uuid-a", 400, ["uuid-a"]],
	];
	for (const [name, payload, status, stored] of ORDERINGS) {
		it(`test_ordering_field_is_normalized_not_checked_against_metrics: ${name}`, async () => {
			const { create, patch, get } = project();
			const made = await create({
				name: "Ordering Normalization",
				feature_flag_key: "ordering-normalization",
				metrics: [{ type: "mean", uuid: "uuid-a", source: { event: "$pageview" } }],
				primary_metrics_ordered_uuids: ["uuid-a"],
			});
			const changed = await patch(made.id, { primary_metrics_ordered_uuids: payload });
			expect(changed.status, JSON.stringify(changed.body)).toBe(status);
			expect((await get(made.id)).primary_metrics_ordered_uuids).toEqual(stored);
		});
	}

	for (const [type, ordering, inline] of [
		["primary", "primary_metrics_ordered_uuids", "metrics"],
		["secondary", "secondary_metrics_ordered_uuids", "metrics_secondary"],
	] as const) {
		it(`test_bulk_remove_shared_metrics_does_not_touch_ordering: ${type}`, async () => {
			const p = project();
			const ids: number[] = [];
			const uuids: string[] = [];
			for (const index of [1, 2]) {
				const saved = await p.call("POST", "/v0/experiment_saved_metrics", {
					name: `Bulk Remove Metric ${index}`,
					metric: meanOf("$pageview"),
				});
				expect(saved.status, JSON.stringify(saved.body)).toBe(201);
				ids.push(saved.body.id as number);
				uuids.push((saved.body.metric as Json).uuid as string);
			}
			const made = await p.create({
				name: `Bulk Remove Activity Test (${type})`,
				feature_flag_key: `bulk-remove-activity-${type}`,
				saved_metrics: ids.map((id) => ({ id, type })),
				[ordering]: uuids,
			});
			// A removal sends no ordering: what it names that is gone is left, matching nothing.
			const removed = await p.patch(made.id, { [inline]: [], saved_metrics: [] });
			expect(removed.status, JSON.stringify(removed.body)).toBe(200);
			expect((await p.get(made.id))[ordering]).toEqual(uuids);
			// PostHog's activity log is not kept (§5.39).
		});
	}

	it("test_cannot_add_saved_metric_from_different_team: another project's shared metric is none of this one's", async () => {
		const a = project();
		const b = project();
		const saved = await a.call("POST", "/v0/experiment_saved_metrics", {
			name: "Team A Metric",
			description: "This metric belongs to Team A",
			metric: { type: "funnel", steps: [{ event: "$pageview" }] },
		});
		expect(saved.status, JSON.stringify(saved.body)).toBe(201);
		const made = await b.create({ name: "Team B Experiment", feature_flag_key: "team-b-flag" });
		const linked = await b.patch(made.id, {
			saved_metrics: [{ id: saved.body.id, type: "primary" }],
		});
		expect(linked.status).toBe(400);
		expect(JSON.stringify(linked.body)).toContain(
			"does not exist or does not belong to this project",
		);
	});
});

describe("TestExperimentExcludedVariants", () => {
	const THREE_VARIANTS = [
		{ key: "control", rollout_percentage: 34 },
		{ key: "test-1", rollout_percentage: 33 },
		{ key: "test-2", rollout_percentage: 33 },
	];

	const make = (p: Project, more: Json = {}) =>
		p.create({
			name: "Excluded variants experiment",
			feature_flag_key: "excluded-variants-flag",
			...more,
		});

	it("test_create_with_excluded_variants_writes_only_column: kept as sent", async () => {
		const p = project();
		const made = await make(p, { variants: THREE_VARIANTS, excluded_variants: ["test-2"] });
		expect(made.excluded_variants).toEqual(["test-2"]);
		// PostHog's legacy `parameters`, which no longer mirrors them, is not kept here.
		expect((await p.get(made.id)).excluded_variants).toEqual(["test-2"]);
	});

	it("test_update_excluded_variants_does_not_require_feature_flag_variants: checked against its flag's variants", async () => {
		const p = project();
		const made = await make(p, { variants: THREE_VARIANTS });
		const changed = await p.patch(made.id, { excluded_variants: ["test-2"] });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect((await p.get(made.id)).excluded_variants).toEqual(["test-2"]);
		expect((await p.ruleOf("excluded-variants-flag", made.flag_rule_id)).variants).toHaveLength(3);
	});

	it("test_update_excluded_variants_does_not_touch_feature_flag: its flag as it was", async () => {
		const p = project();
		const made = await make(p, { variants: THREE_VARIANTS });
		const before = await p.flagOf("excluded-variants-flag");
		expect((await p.ruleOf("excluded-variants-flag", made.flag_rule_id)).variants).toHaveLength(3);
		const changed = await p.patch(made.id, { excluded_variants: ["test-2"] });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect((await p.ruleOf("excluded-variants-flag", made.flag_rule_id)).variants).toHaveLength(3);
		expect(await p.flagOf("excluded-variants-flag")).toEqual(before);
	});

	const REFUSED: Array<[string, string[], string]> = [
		[
			"unknown_variant",
			["does-not-exist"],
			"unknown variants for this experiment: ['does-not-exist']",
		],
		["baseline_excluded", ["control"], "baseline variant cannot be excluded ('control')"],
		[
			"all_test_variants_excluded",
			["test-1", "test-2"],
			"at least one test variant must remain in analysis",
		],
	];
	for (const [name, excluded, detail] of REFUSED) {
		it(`test_update_excluded_variants_validates_against_flag_variants: ${name}`, async () => {
			const p = project();
			const made = await make(p, { variants: THREE_VARIANTS });
			const changed = await p.patch(made.id, { excluded_variants: excluded });
			expect([changed.status, changed.body.detail, changed.body.attr]).toEqual([
				400,
				detail,
				"excluded_variants",
			]);
		});
	}

	for (const [name, value] of [
		["non_list", "test-2"],
		["non_string_element", [123]],
	] as const) {
		it(`test_invalid_excluded_variants_rejected: ${name}`, async () => {
			const { call } = project();
			const made = await call("POST", "/v0/experiments", {
				name: "Invalid excluded variants",
				feature_flag_key: "invalid-excluded-variants-flag",
				excluded_variants: value,
			});
			expect(made.status).toBe(400);
			expect(made.body.attr).toMatch(/^excluded_variants/);
		});
	}
});

describe("TestExperimentTags", () => {
	const make = (p: Project, name: string, key: string, tags?: string[]) =>
		p.create({ name, feature_flag_key: key, ...(tags === undefined ? {} : { tags }) });

	it("test_create_with_tags_persists_and_normalizes_them: lower case, kept", async () => {
		const p = project();
		const made = await make(p, "Tagged", "tags-create-flag", ["Growth", "checkout"]);
		expect([...(made.tags as string[])].sort()).toEqual(["checkout", "growth"]);
		expect([...((await p.get(made.id)).tags as string[])].sort()).toEqual(["checkout", "growth"]);
	});

	it("test_update_replaces_tags_and_untagged_update_preserves_them: replaced when sent, kept when not, `[]` none", async () => {
		const p = project();
		const made = await make(p, "Tagged", "tags-update-flag", ["one"]);
		const described = await p.patch(made.id, { description: "still tagged" });
		expect([described.status, described.body.tags]).toEqual([200, ["one"]]);
		const replaced = await p.patch(made.id, { tags: ["two", "three"] });
		expect(replaced.status, JSON.stringify(replaced.body)).toBe(200);
		expect([...(replaced.body.tags as string[])].sort()).toEqual(["three", "two"]);
		const cleared = await p.patch(made.id, { tags: [] });
		expect([cleared.status, cleared.body.tags]).toEqual([200, []]);
		expect((await p.get(made.id)).tags).toEqual([]);
	});

	const LISTS: Array<[string, string, string[]]> = [
		["tags_match", 'tags=["growth"]', ["A"]],
		["tags_no_match", 'tags=["nonexistent"]', []],
		["excluded_tags", 'excluded_tags=["growth"]', ["B", "C"]],
		["tags_and_excluded", 'tags=["shared"]&excluded_tags=["growth"]', ["B"]],
	];
	for (const [name, query, expected] of LISTS) {
		it(`test_list_filters_by_tags: ${name}`, async () => {
			const p = project();
			await make(p, "A", "tags-list-flag-a", ["growth", "shared"]);
			await make(p, "B", "tags-list-flag-b", ["shared"]);
			await make(p, "C", "tags-list-flag-c");
			const listed = await p.call("GET", `/v0/experiments?${query}`);
			expect(listed.status, JSON.stringify(listed.body)).toBe(200);
			const names = (listed.body.experiments as Json[]).map(
				(experiment) => experiment.name as string,
			);
			expect(names.sort()).toEqual(expected);
		});
	}

	it("test_list_includes_tags: a listed experiment has its tags", async () => {
		const p = project();
		const made = await make(p, "Tagged", "tags-list-flag", ["growth"]);
		const listed = await p.call("GET", "/v0/experiments");
		const row = (listed.body.experiments as Json[]).find((experiment) => experiment.id === made.id);
		expect(row?.tags).toEqual(["growth"]);
	});
});

describe("TestExperimentConcurrency", () => {
	const metric = (event: string) => meanOf(event);

	const make = (p: Project, key: string, metrics: Json[] = [], secondary: Json[] = []) =>
		p.create({
			name: `Concurrency ${key}`,
			feature_flag_key: key,
			variants: CONTROL_TEST,
			metrics,
			metrics_secondary: secondary,
		});

	const events = (metrics: readonly Json[]) =>
		new Set(metrics.map((one) => (one.source as Json).event));

	it("test_update_without_version_keeps_last_write_wins_behavior: without a version, the last write wins", async () => {
		const p = project();
		const snapshot = await make(p, "no-version", [metric("base")]);
		const theirs = await p.patch(snapshot.id, { metrics: [...snapshot.metrics, metric("theirs")] });
		expect(theirs.status, JSON.stringify(theirs.body)).toBe(200);
		const unversioned = await p.patch(snapshot.id, { metrics: snapshot.metrics });
		expect(unversioned.status, JSON.stringify(unversioned.body)).toBe(200);
		expect(events((unversioned.body as ExperimentJson).metrics)).toEqual(new Set(["base"]));
	});

	it("test_null_stored_version_is_treated_as_zero: a first write at 0 is taken, and makes it 1", async () => {
		const p = project();
		const snapshot = await make(p, "null-version", [metric("base")]);
		// A version is never null here: every experiment is made at 0, which PostHog reads a null as.
		expect(snapshot.version).toBe(0);
		const versioned = await p.patch(snapshot.id, { description: "updated", version: 0 });
		expect([versioned.status, versioned.body.version]).toEqual([200, 1]);
	});

	it("test_sequential_writes_with_refreshed_version_increment_monotonically: each write at the version read is one more", async () => {
		const p = project();
		const snapshot = await make(p, "sequential", [metric("base")]);
		const first = await p.patch(snapshot.id, { description: "first", version: snapshot.version });
		expect([first.status, first.body.version]).toEqual([200, snapshot.version + 1]);
		const second = await p.patch(snapshot.id, {
			description: "second",
			version: first.body.version,
		});
		expect([second.status, second.body.version]).toEqual([200, snapshot.version + 2]);
	});

	it("test_version_without_original_is_plain_compare_and_swap: a stale version is a conflict, the current one said", async () => {
		const p = project();
		const snapshot = await make(p, "plain-cas", [metric("base")]);
		const theirs = await p.patch(snapshot.id, { metrics: [...snapshot.metrics, metric("theirs")] });
		expect(theirs.status, JSON.stringify(theirs.body)).toBe(200);
		const stale = await p.patch(snapshot.id, {
			metrics: snapshot.metrics,
			version: snapshot.version,
		});
		expect(stale.status, JSON.stringify(stale.body)).toBe(409);
		// PostHog's `current_version` is the conflict's `extra` here.
		expect(stale.body.extra?.current_version).toBe(snapshot.version + 1);
		expect(stale.body).not.toHaveProperty("conflicting_fields");
		expect(stale.body.extra).not.toHaveProperty("conflicting_fields");
	});
});
