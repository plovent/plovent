/**
 * Saved experiments' metrics and the settings checked against their
 * variants (API.md §5.39), held to PostHog's tests of its service,
 * `products/experiments/backend/test/test_experiment_service.py` at
 * `019dfc5109`: metric uuids and their dedup, the list's orders, stats
 * config and baselines, actions in metrics, funnel rules and excluded
 * variants. PostHog calls its `ExperimentService` directly; here each call
 * is the API's, through `handleApi` over the in-memory flag store
 * (`savedexperiments.fixture.ts`), and the static validators PostHog calls
 * alone are held through the creates and changes that run them.
 *
 * PostHog's test flags are Rules v1, a multivariate split with names; here a
 * flag is one Rules v2 experiment rule, its variants a key and a weight. A shared
 * metric's uuid is the server's, as PostHog's service gives one; where
 * PostHog writes a shared metric with a uuid of its choosing past the
 * service, the test here makes one through the API and reads its uuid back.
 *
 * Left out: PostHog's unknown-event check and `allow_unknown_events`
 * (unknown events are taken here); and the states PostHog writes past its
 * service that no write here can make, each metric being given a uuid of its
 * own and none a linked shared metric's: two stored metrics sharing a uuid
 * (`test_soft_delete_succeeds_when_stored_metrics_had_duplicate_uuids`), and
 * a stored inline metric holding a linked shared metric's uuid
 * (`test_update_regenerates_stored_inline_copy_that_collides_with_saved_metric_uuid`'s
 * `attach_another_primary`, both rows of
 * `test_detaching_saved_metric_keeps_uuid_its_stored_inline_copy_uses`).
 */

import { describe, expect, it } from "vitest";
import {
	type Answer,
	type ExperimentJson,
	experimentFilters,
	funnelOf,
	type Json,
	meanOf,
	project,
} from "./savedexperiments.fixture.ts";

type Project = ReturnType<typeof project>;

/** A uuid as Python's `UUID()` reads one, as the server gives them. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** PostHog's `_create_flag` variants: `control` and `test`, 50 each. */
const CONTROL_TEST = [
	{ key: "control", weight: 50 },
	{ key: "test", weight: 50 },
];

/** PostHog's `_create_flag`: a flag already there, adopted as it is. */
const flagFor = (p: Project, key: string, variants = CONTROL_TEST) =>
	p.makeFlag(key, experimentFilters(variants));

/** A mean metric of an action's events: PostHog's `ActionsNode` source. */
const actionMean = (action: number): Json => ({ type: "mean", source: { action } });

/** PostHog's `_DEFAULT_METRIC`: a mean of `$pageview`, its uuid `m1`. */
const DEFAULT_METRIC = meanOf("$pageview", { uuid: "m1" });

/** PostHog's `_create_launchable_experiment`: a draft of one metric, ordered, on a new flag. */
const launchable = (p: Project, name: string, key: string) =>
	p.create({
		name,
		feature_flag_key: key,
		metrics: [DEFAULT_METRIC],
		primary_metrics_ordered_uuids: ["m1"],
	});

/** PostHog's `_create_draft_experiment`: the same, on a flag already there. */
async function draftExperiment(p: Project, name = "Draft Experiment", key = "draft-flag") {
	await flagFor(p, key);
	return launchable(p, name, key);
}

/** An action made through the API, as PostHog's `Action.objects.create(team, name)`: no steps. */
async function makeAction(p: Project, name: string): Promise<number> {
	const made = await p.call("POST", "/v0/actions", { name });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body.id as number;
}

interface SavedMetric extends Json {
	id: number;
	metric: Json & { uuid: string };
}

/** A shared metric made through the API: its uuid the server's, read back. */
async function savedMetric(p: Project, name: string, metric: Json = meanOf("$pageview")) {
	const made = await p.call("POST", "/v0/experiment_saved_metrics", { name, metric });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body as SavedMetric;
}

/** A change answered 200: the experiment as changed. */
async function changed(p: Project, id: number, body: Json): Promise<ExperimentJson> {
	const answer = await p.patch(id, body);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return answer.body as ExperimentJson;
}

/** A copy answered 201. */
async function duplicated(p: Project, id: number): Promise<ExperimentJson> {
	const answer = await p.action(id, "duplicate");
	expect(answer.status, JSON.stringify(answer.body)).toBe(201);
	return answer.body as ExperimentJson;
}

/** A create, as sent: its answer, whatever it is. */
const createAnswer = (p: Project, body: Json): Promise<Answer> =>
	p.call("POST", "/v0/experiments", body);

const uuidsOf = (metrics: readonly Json[]) => metrics.map((metric) => metric.uuid);
const linkIds = (experiment: ExperimentJson) => experiment.saved_metrics.map((link) => link.id);

describe("TestExperimentService", () => {
	// ---------------------------------------------------------------------------
	// Validation hardening

	it("test_create_with_rollout_only_variants_succeeds: variants with only their shares make the flag as sent", async () => {
		const p = project();
		const made = await p.create({
			name: "Rollout only",
			feature_flag_key: "rollout-only-flag",
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "test", rollout_percentage: 50 },
			],
		});
		expect(made.variants.map((variant) => variant.key)).toEqual(["control", "test"]);
		const rule = await p.ruleOf("rollout-only-flag", made.flag_rule_id);
		expect((rule.variants as Json[]).map((variant) => variant.key)).toEqual(["control", "test"]);
	});

	const SHARED = "11bfb66a-51f5-48d0-a87e-bde2b4c958a6";

	it("test_duplicate_metric_uuids_within_list_are_regenerated: the first keeps a uuid sent twice, the second gets a new one", async () => {
		const p = project();
		const made = await p.create({
			name: "Dup UUIDs",
			feature_flag_key: "dup-uuid-flag",
			metrics: [meanOf("$pageview", { uuid: SHARED }), meanOf("other_event", { uuid: SHARED })],
		});
		const [first, second] = uuidsOf(made.metrics);
		expect(first).toBe(SHARED);
		expect(second).not.toBe(SHARED);
		expect(second).toMatch(UUID);
	});

	it("test_duplicate_metric_uuids_across_primary_and_secondary_are_regenerated: a secondary metric with a primary's uuid gets a new one", async () => {
		const p = project();
		const made = await p.create({
			name: "Dup UUIDs Cross",
			feature_flag_key: "dup-uuid-cross-flag",
			metrics: [meanOf("$pageview", { uuid: SHARED })],
			metrics_secondary: [meanOf("other_event", { uuid: SHARED })],
		});
		expect(made.metrics[0]?.uuid).toBe(SHARED);
		expect(made.metrics_secondary[0]?.uuid).not.toBe(SHARED);
		expect(made.metrics_secondary[0]?.uuid).toMatch(UUID);
	});

	it("test_metrics_without_uuids_get_auto_assigned: each metric sent without a uuid gets one of its own", async () => {
		const p = project();
		const made = await p.create({
			name: "Auto UUID",
			feature_flag_key: "auto-uuid-flag",
			metrics: [meanOf("$pageview"), meanOf("other_event")],
		});
		expect(made.metrics).toHaveLength(2);
		const [first, second] = uuidsOf(made.metrics);
		expect(first).toMatch(UUID);
		expect(second).toMatch(UUID);
		expect(first).not.toBe(second);
	});

	it("test_metrics_with_empty_string_uuid_get_auto_assigned: an empty uuid is given one", async () => {
		const p = project();
		const made = await p.create({
			name: "Empty UUID",
			feature_flag_key: "empty-uuid-flag",
			metrics: [meanOf("$pageview", { uuid: "" })],
		});
		expect(made.metrics).toHaveLength(1);
		expect(made.metrics[0]?.uuid).not.toBe("");
		expect(made.metrics[0]?.uuid).toMatch(UUID);
	});

	it("test_duplicate_empty_string_uuids_do_not_clash: two empty uuids are given two", async () => {
		const p = project();
		const made = await p.create({
			name: "Empty UUID Dup",
			feature_flag_key: "empty-uuid-dup-flag",
			metrics: [meanOf("$pageview", { uuid: "" }), meanOf("other_event", { uuid: "" })],
		});
		expect(made.metrics).toHaveLength(2);
		const [first, second] = uuidsOf(made.metrics);
		expect(first).toMatch(UUID);
		expect(second).toMatch(UUID);
		expect(first).not.toBe(second);
	});

	it("test_update_dedupes_metric_uuids_on_input: a change's uuid sent twice is kept once", async () => {
		const p = project();
		await flagFor(p, "dup-update-flag");
		const experiment = await p.create({ name: "To dedupe", feature_flag_key: "dup-update-flag" });
		const updated = await changed(p, experiment.id, {
			metrics: [meanOf("$pageview", { uuid: SHARED }), meanOf("other_event", { uuid: SHARED })],
		});
		const [first, second] = uuidsOf(updated.metrics);
		expect(first).toBe(SHARED);
		expect(second).not.toBe(SHARED);
		expect(second).toMatch(UUID);
	});

	it("test_clone_regenerates_metric_uuids: a copy's metrics get new uuids, its orderings with them", async () => {
		const p = project();
		await flagFor(p, "clone-fresh-uuids");
		const source = await p.create({
			name: "Source",
			feature_flag_key: "clone-fresh-uuids",
			metrics: [meanOf("$pageview")],
			metrics_secondary: [meanOf("other_event")],
		});
		const primary = source.metrics[0]?.uuid as string;
		const secondary = source.metrics_secondary[0]?.uuid as string;
		// PostHog writes the orderings past its service; this API takes them.
		await changed(p, source.id, {
			primary_metrics_ordered_uuids: [primary],
			secondary_metrics_ordered_uuids: [secondary],
		});

		const copy = await duplicated(p, source.id);
		const copyPrimary = copy.metrics[0]?.uuid;
		const copySecondary = copy.metrics_secondary[0]?.uuid;
		expect(copyPrimary).not.toBe(primary);
		expect(copySecondary).not.toBe(secondary);
		expect(copyPrimary).toMatch(UUID);
		expect(copySecondary).toMatch(UUID);
		// The orderings name the new uuids, not the source's.
		expect(copy.primary_metrics_ordered_uuids).toEqual([copyPrimary]);
		expect(copy.secondary_metrics_ordered_uuids).toEqual([copySecondary]);
	});

	it("test_dedup_regenerates_inline_uuids_that_collide_with_saved_metric_uuid: inline metrics with a linked shared metric's uuid get new ones", async () => {
		const p = project();
		await flagFor(p, "dedup-with-saved");
		const sm = await savedMetric(p, "SM with dup uuid");
		const savedUuid = sm.metric.uuid;
		const experiment = await p.create({
			name: "With Saved + Dup",
			feature_flag_key: "dedup-with-saved",
			saved_metrics: [{ id: sm.id, type: "primary" }],
		});
		// The shared metric inlined twice, as an LLM or a frontend might.
		const updated = await changed(p, experiment.id, {
			metrics: [
				meanOf("$pageview", { uuid: savedUuid }),
				meanOf("other_event", { uuid: savedUuid }),
			],
		});
		const [first, second] = uuidsOf(updated.metrics);
		expect(first).not.toBe(savedUuid);
		expect(second).not.toBe(savedUuid);
		expect(first).not.toBe(second);
		expect(first).toMatch(UUID);
		expect(second).toMatch(UUID);
		// The link itself is untouched.
		expect(linkIds(updated)).toEqual([sm.id]);
	});

	describe("test_attaching_saved_metric_regenerates_stored_inline_uuid_that_collides", () => {
		const rows = [
			["primary", "metrics", "metrics_secondary", "primary", true],
			["secondary", "metrics_secondary", "metrics", "secondary", true],
			["no_collision", "metrics", "metrics_secondary", "primary", false],
		] as const;
		for (const [name, field, otherField, type, collides] of rows) {
			it(name, async () => {
				const p = project();
				await flagFor(p, "attach-dedup-with-saved");
				// PostHog writes the shared metric with the inline metric's uuid after the experiment;
				// here its uuid is the server's, so it is made first, unlinked, and the inline metric
				// made with its uuid. Neither is linked until the change, as in PostHog's.
				const sm = await savedMetric(p, "Promoted");
				const inlineUuid = collides ? sm.metric.uuid : "66bfb66a-51f5-48d0-a87e-bde2b4c958a6";
				const experiment = await p.create({
					name: "Promoted inline metric",
					feature_flag_key: "attach-dedup-with-saved",
					[field]: [meanOf("stale_event_nobody_sends", { uuid: inlineUuid })],
					[otherField]: [meanOf("$pageview")],
				});
				expect(experiment[field][0]?.uuid).toBe(inlineUuid);
				const storedBefore = structuredClone({
					metrics: experiment.metrics,
					metrics_secondary: experiment.metrics_secondary,
				});

				const updated = await changed(p, experiment.id, { saved_metrics: [{ id: sm.id, type }] });

				const found = await p.call("GET", `/v0/experiment_saved_metrics/${sm.id}`);
				expect((found.body.metric as Json).uuid).toBe(sm.metric.uuid);
				expect(linkIds(updated)).toEqual([sm.id]);
				expect(updated[otherField]).toEqual(storedBefore[otherField]);
				const newInlineUuid = updated[field][0]?.uuid;
				if (collides) {
					expect(newInlineUuid).not.toBe(inlineUuid);
					expect(newInlineUuid).toMatch(UUID);
				} else {
					expect(updated[field]).toEqual(storedBefore[field]);
				}
			});
		}
	});

	it("test_update_regenerates_stored_inline_copy_that_collides_with_saved_metric_uuid: resend_inline_secondary", async () => {
		const p = project();
		await flagFor(p, "stored-collision");
		const sm = await savedMetric(p, "Linked");
		const shared = sm.metric.uuid;
		// PostHog plants the inline copy and its ordering past its service. No write here keeps
		// such a copy, so the experiment starts without it, its ordering as planted; the change
		// resends the copy as PostHog's does.
		const experiment = await p.create({
			name: "Stored collision",
			feature_flag_key: "stored-collision",
			saved_metrics: [{ id: sm.id, type: "secondary" }],
			secondary_metrics_ordered_uuids: [shared],
		});
		const updated = await changed(p, experiment.id, {
			metrics_secondary: [meanOf("$pageview", { uuid: shared })],
		});
		expect(updated.metrics_secondary[0]?.uuid).not.toBe(shared);
		// The ordering is a display hint and is not rewritten: the shared uuid stays.
		expect(updated.secondary_metrics_ordered_uuids).toEqual([shared]);
	});

	it("test_create_regenerates_inline_uuid_that_collides_with_saved_metric_uuid: a create's inline metric with a linked shared metric's uuid gets a new one", async () => {
		const p = project();
		await flagFor(p, "create-dedup-with-saved");
		const sm = await savedMetric(p, "SM");
		const made = await p.create({
			name: "Create Dedup with Saved",
			feature_flag_key: "create-dedup-with-saved",
			saved_metrics: [{ id: sm.id, type: "primary" }],
			metrics: [meanOf("$pageview", { uuid: sm.metric.uuid })],
		});
		const inline = made.metrics[0]?.uuid;
		expect(inline).not.toBe(sm.metric.uuid);
		expect(inline).toMatch(UUID);
	});

	it("test_clone_regenerates_uuids_even_when_source_uuid_matches_saved_metric: a copy's inline metric gets a new uuid, its link kept", async () => {
		const p = project();
		await flagFor(p, "clone-saved-collision");
		const sm = await savedMetric(p, "SM");
		const source = await p.create({
			name: "With Saved + Inline Same UUID",
			feature_flag_key: "clone-saved-collision",
			saved_metrics: [{ id: sm.id, type: "primary" }],
			metrics: [meanOf("other_event")],
		});
		const sourceInline = source.metrics[0]?.uuid;

		const copy = await duplicated(p, source.id);
		expect(copy.metrics[0]?.uuid).not.toBe(sourceInline);
		expect(copy.metrics[0]?.uuid).toMatch(UUID);
		// The copy's link names the same shared metric.
		expect(linkIds(copy)).toEqual([sm.id]);
	});

	// ---------------------------------------------------------------------------
	// The list's orders: PostHog's `filter_experiments_queryset`, here `GET /v0/experiments`.

	it("test_order_by_invalid_field_raises_validation_error: an order not allowed is refused", async () => {
		const p = project();
		const listed = await p.call("GET", "/v0/experiments?order=feature_flag__key");
		expect([listed.status, listed.body.detail, listed.body.attr]).toEqual([
			400,
			"Invalid order field: 'feature_flag__key'",
			"order",
		]);
	});

	describe("test_order_by_valid_fields_works", () => {
		const orders = [
			"created_at",
			"-created_at",
			"created_by",
			"-created_by",
			"name",
			"-name",
			"start_date",
			"-start_date",
			"end_date",
			"-end_date",
			"updated_at",
			"-updated_at",
			"duration",
			"-duration",
			"status",
			"-status",
		];
		for (const order of orders) {
			it(order, async () => {
				const p = project();
				const listed = await p.call("GET", `/v0/experiments?order=${encodeURIComponent(order)}`);
				expect(listed.status, JSON.stringify(listed.body)).toBe(200);
				expect(listed.body.experiments).toEqual([]);
			});
		}
	});

	// ---------------------------------------------------------------------------
	// A deleted flag

	/** PostHog's `_assert_flag_not_deleted_for_launch`, on either way to launch. */
	const FLAG_DELETED = "Experiment cannot be launched because its feature flag has been deleted.";

	it("test_launch_with_deleted_flag_raises: a draft whose flag is deleted cannot launch", async () => {
		const p = project();
		const experiment = await launchable(p, "Deleted Flag Launch", "deleted-flag-launch");
		expect((await p.call("DELETE", "/v0/flags/deleted-flag-launch")).status).toBe(204);
		const launched = await p.action(experiment.id, "launch");
		expect(launched.status).toBe(400);
		expect(launched.body.detail?.toLowerCase()).toContain("deleted");
		expect(launched.body.detail).toBe(FLAG_DELETED);
	});

	it("test_update_experiment_launch_via_start_date_with_deleted_flag_raises: a start date does not launch it either; it stays a draft", async () => {
		const p = project();
		const experiment = await launchable(
			p,
			"PATCH Launch Deleted Flag",
			"patch-launch-deleted-flag",
		);
		expect((await p.call("DELETE", "/v0/flags/patch-launch-deleted-flag")).status).toBe(204);
		const patched = await p.patch(experiment.id, {
			start_date: new Date(p.clock.now).toISOString(),
		});
		expect(patched.status).toBe(400);
		expect(patched.body.detail?.toLowerCase()).toContain("deleted");
		expect(patched.body.detail).toBe(FLAG_DELETED);

		const after = await p.get(experiment.id);
		expect([after.start_date, after.status]).toEqual([null, "draft"]);
		// A deleted flag is not read here, its `active` with it: it is still deleted, nothing on.
		expect(after.feature_flag).toBeNull();
		expect((await p.call("GET", "/v0/flags/patch-launch-deleted-flag")).status).toBe(404);
	});

	// ---------------------------------------------------------------------------
	// Stats config

	describe("test_invalid_stats_config_method_raises", () => {
		const rows: Array<[string, Json]> = [
			["empty_string", { method: "" }],
			["garbage", { method: "garbage" }],
			["numeric", { method: 42 }],
		];
		for (const [name, stats] of rows) {
			it(name, async () => {
				const p = project();
				const made = await createAnswer(p, {
					name: "Bad Stats",
					feature_flag_key: `bad-stats-flag-${name}`,
					stats,
				});
				// PostHog's `Invalid stats method` is the schema's here, said at the field.
				expect([made.status, made.body.code, made.body.attr]).toEqual([
					400,
					"invalid_value",
					"stats.method",
				]);
			});
		}
	});

	describe("test_valid_stats_config_methods_work", () => {
		for (const method of ["bayesian", "frequentist"]) {
			it(method, async () => {
				const p = project();
				const made = await p.create({
					name: `Stats ${method}`,
					feature_flag_key: `stats-${method}-flag`,
					stats: { method },
				});
				expect((made.stats as Json).method).toBe(method);
			});
		}
	});

	// ---------------------------------------------------------------------------
	// Action ids in metrics: a hard error

	it("test_metric_with_nonexistent_action_id_raises: an action that is not there is refused, by its id", async () => {
		const p = project();
		const made = await createAnswer(p, {
			name: "Bad Action",
			feature_flag_key: "bad-action-flag",
			metrics: [actionMean(999999)],
		});
		expect([made.status, made.body.attr]).toEqual([400, "metrics"]);
		expect(made.body.detail).toContain("999999");
	});

	it("test_metric_with_action_belonging_to_other_team_raises: another project's action is not found here", async () => {
		const other = project();
		const action = await makeAction(other, "other team action");
		const p = project();
		const made = await createAnswer(p, {
			name: "Wrong Team Action",
			feature_flag_key: "wrong-team-action-flag",
			metrics: [actionMean(action)],
		});
		expect(made.status).toBe(400);
		expect(made.body.detail).toContain(`Action(s) with ID ${action} not found or deleted`);
	});

	it("test_metric_with_deleted_action_raises: a deleted action is refused", async () => {
		const p = project();
		const action = await makeAction(p, "deleted action");
		expect((await p.call("DELETE", `/v0/actions/${action}`)).status).toBe(204);
		const made = await createAnswer(p, {
			name: "Deleted Action",
			feature_flag_key: "deleted-action-flag",
			metrics: [actionMean(action)],
		});
		expect(made.status).toBe(400);
		expect(made.body.detail).toContain(`Action(s) with ID ${action} not found or deleted`);
	});

	it("test_metric_with_valid_action_id_passes: an action of the project's is taken", async () => {
		const p = project();
		const action = await makeAction(p, "valid action");
		const made = await p.create({
			name: "Valid Action",
			feature_flag_key: "valid-action-flag",
			metrics: [actionMean(action)],
		});
		expect(made.metrics).toHaveLength(1);
	});

	it("test_update_with_deleted_action_still_referenced_succeeds: a metric resent with its action since deleted is kept", async () => {
		const p = project();
		const action = await makeAction(p, "soon deleted action");
		const stale = actionMean(action);
		const experiment = await p.create({
			name: "Stale Action Resend",
			feature_flag_key: "stale-action-resend-flag",
			metrics: [stale],
		});
		expect((await p.call("DELETE", `/v0/actions/${action}`)).status).toBe(204);

		const updated = await changed(p, experiment.id, { metrics: [stale], metrics_secondary: [] });
		expect(updated.metrics).toHaveLength(1);
	});

	// ---------------------------------------------------------------------------
	// Funnels

	it("test_funnel_metric_with_empty_series_raises: a funnel of no steps is refused", async () => {
		const p = project();
		const made = await createAnswer(p, {
			name: "Empty Funnel",
			feature_flag_key: "empty-funnel-flag",
			metrics: [{ type: "funnel", steps: [] }],
		});
		// PostHog's "funnel metrics require at least one step" is the schema's here: 1 to 20 steps.
		expect([made.status, made.body.code, made.body.attr]).toEqual([
			400,
			"invalid_value",
			"metrics[0].steps",
		]);
	});

	describe("test_update_experiment_rejects_empty_funnel_series", () => {
		for (const [name, field] of [
			["primary", "metrics"],
			["secondary", "metrics_secondary"],
		] as const) {
			it(name, async () => {
				const p = project();
				const experiment = await draftExperiment(p);
				const updated = await p.patch(experiment.id, { [field]: [{ type: "funnel", steps: [] }] });
				expect([updated.status, updated.body.attr]).toEqual([400, `${field}[0].steps`]);
			});
		}
	});

	describe("test_funnel_metric_with_valid_series_succeeds", () => {
		// A single step is a funnel: the exposure is its first step.
		const rows: Array<[string, Json]> = [
			["single_step", funnelOf("$pageview")],
			["two_steps", funnelOf("$pageview", "$pageleave")],
		];
		for (const [name, metric] of rows) {
			it(name, async () => {
				const p = project();
				const key = `valid-funnel-flag-${name.replace("_", "-")}`;
				await flagFor(p, key);
				const made = await p.create({
					name: `Valid Funnel ${name}`,
					feature_flag_key: key,
					metrics: [metric],
				});
				expect(made.metrics).toHaveLength(1);
				expect(made.metrics[0]?.type).toBe("funnel");
			});
		}
	});

	it("test_funnel_metric_with_nonexistent_action_in_series_raises: a funnel step's missing action is refused", async () => {
		const p = project();
		const action = await makeAction(p, "real action");
		const made = await createAnswer(p, {
			name: "Bad Funnel Action",
			feature_flag_key: "bad-funnel-action-flag",
			metrics: [{ type: "funnel", steps: [{ action }, { action: 999999 }] }],
		});
		expect(made.status).toBe(400);
		expect(made.body.detail).toContain("999999");
	});

	it("test_ratio_metric_with_nonexistent_action_raises: a ratio's missing action is refused", async () => {
		const p = project();
		const made = await createAnswer(p, {
			name: "Bad Ratio Action",
			feature_flag_key: "bad-ratio-action-flag",
			metrics: [
				{ type: "ratio", numerator: { event: "$pageview" }, denominator: { action: 999999 } },
			],
		});
		expect(made.status).toBe(400);
		expect(made.body.detail).toContain("999999");
	});

	it("test_retention_metric_with_nonexistent_action_raises: a retention's missing action is refused", async () => {
		const p = project();
		const made = await createAnswer(p, {
			name: "Bad Retention Action",
			feature_flag_key: "bad-retention-action-flag",
			metrics: [
				{
					type: "retention",
					start: { event: "$pageview" },
					completion: { action: 999999 },
					retention_window: { start: 0, end: 7, unit: "day" },
					// PostHog's test sends `strict`, which its own schema refuses (`first_seen` or
					// `last_seen`); `first_seen` here, so what is refused is the action.
					start_handling: "first_seen",
				},
			],
		});
		expect(made.status).toBe(400);
		expect(made.body.detail).toContain("999999");
	});

	it("test_action_validation_in_secondary_metrics: a secondary metric's missing action is refused", async () => {
		const p = project();
		const made = await createAnswer(p, {
			name: "Bad Secondary Action",
			feature_flag_key: "bad-secondary-action-flag",
			metrics_secondary: [actionMean(999999)],
		});
		expect(made.status).toBe(400);
		expect(made.body.detail).toContain("999999");
	});

	it("test_no_metrics_passes_validation: none sent, none kept", async () => {
		const p = project();
		const made = await p.create({ name: "No Metrics", feature_flag_key: "no-metrics-flag" });
		expect(made.metrics).toEqual([]);
	});

	it("test_action_nodes_not_checked_for_event_existence: an action's metric is taken as it is", async () => {
		const p = project();
		const action = await makeAction(p, "valid action for event test");
		const made = await p.create({
			name: "Action No Event Check",
			feature_flag_key: "action-no-event-check-flag",
			metrics: [actionMean(action)],
		});
		expect(made.metrics).toHaveLength(1);
	});

	it("test_update_experiment_with_nonexistent_action_raises: a change's missing action is refused", async () => {
		const p = project();
		const experiment = await p.create({
			name: "Update Action Error",
			feature_flag_key: "update-action-error-flag",
		});
		const updated = await p.patch(experiment.id, { metrics: [actionMean(999999)] });
		expect(updated.status).toBe(400);
		expect(updated.body.detail).toContain("999999");
	});

	// ---------------------------------------------------------------------------
	// The baseline: PostHog's `stats_config.baseline_variant_key`, here `baseline`

	describe("test_validate_stats_config_baseline_variant_key", () => {
		// PostHog's `validate_stats_config` alone, here each row's create on a new flag of
		// `control` and `test`, PostHog's default variants.
		const rows: Array<[string, Json, boolean]> = [
			["valid_baseline_control", { baseline: "control" }, false],
			["valid_baseline_test", { baseline: "test" }, false],
			["unknown_baseline", { baseline: "nonexistent" }, true],
			["baseline_absent", { stats: { method: "bayesian" } }, false],
			["none_stats_config", { stats: null }, false],
			["empty_stats_config", { stats: {} }, false],
		];
		for (const [name, sent, refused] of rows) {
			it(name, async () => {
				const p = project();
				const made = await createAnswer(p, {
					name: "Baseline",
					feature_flag_key: "baseline-flag",
					...sent,
				});
				if (refused) {
					// PostHog's words, its field named as here.
					expect([made.status, made.body.attr, made.body.detail]).toEqual([
						400,
						"baseline",
						"Invalid baseline: 'nonexistent'. Must be one of: control, test",
					]);
				} else {
					expect(made.status, JSON.stringify(made.body)).toBe(201);
					expect(made.body.baseline).toBe(sent.baseline ?? null);
				}
			});
		}

		// Without variants to check it against, a baseline is not checked: here an experiment
		// whose flag is gone, or whose flag no longer has its rule.
		it("unknown_baseline_no_variant_keys", async () => {
			const p = project();
			const experiment = await p.create({ name: "Baseline", feature_flag_key: "baseline-flag" });
			expect((await p.call("DELETE", "/v0/flags/baseline-flag")).status).toBe(204);
			const updated = await changed(p, experiment.id, { baseline: "nonexistent" });
			expect(updated.baseline).toBe("nonexistent");
		});

		it("unknown_baseline_empty_variant_keys", async () => {
			const p = project();
			const experiment = await p.create({ name: "Baseline", feature_flag_key: "baseline-flag" });
			const flag = await p.flagOf("baseline-flag");
			const ruleless = await p.call("PATCH", "/v0/flags/baseline-flag", {
				filters: { ...flag.filters, rules: [] },
			});
			expect(ruleless.status, JSON.stringify(ruleless.body)).toBe(200);
			const updated = await changed(p, experiment.id, { baseline: "nonexistent" });
			expect(updated.baseline).toBe("nonexistent");
		});
	});

	it("test_create_experiment_validates_baseline_against_resolved_default_variants: a baseline none of the default variants is refused, no flag made", async () => {
		const p = project();
		// No variants sent: the new flag's would be PostHog's default, `control` and `test`.
		const made = await createAnswer(p, {
			name: "Bad baseline new flag",
			feature_flag_key: "baseline-default-variants",
			baseline: "nonexistent",
		});
		expect([made.status, made.body.attr, made.body.detail]).toEqual([
			400,
			"baseline",
			"Invalid baseline: 'nonexistent'. Must be one of: control, test",
		]);
		expect((await p.call("GET", "/v0/flags/baseline-default-variants")).status).toBe(404);
	});

	it("test_create_experiment_validates_baseline_against_existing_flag_variants: an adopted flag's variants are the baseline's choices", async () => {
		const p = project();
		await flagFor(p, "baseline-existing-flag", [
			{ key: "control", weight: 50 },
			{ key: "variant-a", weight: 50 },
		]);
		const made = await p.create({
			name: "Existing flag baseline",
			feature_flag_key: "baseline-existing-flag",
			baseline: "variant-a",
		});
		expect(made.baseline).toBe("variant-a");

		const bad = await createAnswer(p, {
			name: "Existing flag bad baseline",
			feature_flag_key: "baseline-existing-flag",
			baseline: "test",
		});
		expect([bad.status, bad.body.attr, bad.body.detail]).toEqual([
			400,
			"baseline",
			"Invalid baseline: 'test'. Must be one of: control, variant-a",
		]);
	});

	it("test_update_experiment_revalidates_baseline_when_variants_change: variants without the baseline are refused", async () => {
		const p = project();
		await flagFor(p, "baseline-update-flag");
		const experiment = await p.create({
			name: "Update baseline experiment",
			feature_flag_key: "baseline-update-flag",
			baseline: "test",
		});
		// A change of the variants alone, which takes away the baseline `test`.
		const updated = await p.patch(experiment.id, {
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "variant-b", rollout_percentage: 50 },
			],
		});
		expect([updated.status, updated.body.attr, updated.body.detail]).toEqual([
			400,
			"baseline",
			"Invalid baseline: 'test'. Must be one of: control, variant-b",
		]);
	});
});

// PostHog's `_validate_excluded_variant_keys` alone, against the variants `control`, `test-1` and
// `test-2` and a baseline; here a create on a new flag of those variants, its baseline set.
describe("TestValidateExcludedVariantKeys", () => {
	const THREE = [
		{ key: "control", rollout_percentage: 34 },
		{ key: "test-1", rollout_percentage: 33 },
		{ key: "test-2", rollout_percentage: 33 },
	];
	const made = (excluded: string[], baseline: string) =>
		createAnswer(project(), {
			name: "Excluded",
			feature_flag_key: "excluded-flag",
			variants: THREE,
			baseline,
			excluded_variants: excluded,
		});

	const valid: Array<[string[], string]> = [
		[[], "control"],
		[["test-2"], "control"],
		[["test-2", "test-2"], "control"],
	];
	for (const [excluded, baseline] of valid) {
		it(`test_valid_excluded_variants: ${JSON.stringify(excluded)}, baseline ${baseline}`, async () => {
			const answer = await made(excluded, baseline);
			expect(answer.status, JSON.stringify(answer.body)).toBe(201);
			expect(answer.body.excluded_variants).toEqual(excluded);
		});
	}

	const invalid: Array<[string[], string, string, string]> = [
		[
			["does-not-exist"],
			"control",
			"unknown variants",
			"unknown variants for this experiment: ['does-not-exist']",
		],
		[
			["control"],
			"control",
			"baseline variant cannot be excluded",
			"baseline variant cannot be excluded ('control')",
		],
		[
			["holdout-42"],
			"control",
			"cannot exclude holdout",
			"cannot exclude holdout pseudo-variants: ['holdout-42']",
		],
		[
			["test-1", "test-2"],
			"control",
			"at least one test variant",
			"at least one test variant must remain in analysis",
		],
		[
			["test-1"],
			"test-1",
			"baseline variant cannot be excluded",
			"baseline variant cannot be excluded ('test-1')",
		],
	];
	for (const [excluded, baseline, match, detail] of invalid) {
		it(`test_invalid_excluded_variants_raises: ${JSON.stringify(excluded)}, baseline ${baseline}`, async () => {
			const answer = await made(excluded, baseline);
			expect([answer.status, answer.body.attr]).toEqual([400, "excluded_variants"]);
			expect(answer.body.detail).toContain(match);
			expect(answer.body.detail).toBe(detail);
		});
	}
});

// PostHog's `validate_excluded_variants` alone, the list's shape; here a create, on four
// variants so that each valid list also leaves a test variant in.
describe("TestValidateExcludedVariants", () => {
	const FOUR = ["control", "test-1", "test-2", "test-3"].map((key) => ({
		key,
		rollout_percentage: 25,
	}));
	const made = (excluded: unknown) =>
		createAnswer(project(), {
			name: "Excluded",
			feature_flag_key: "excluded-flag",
			variants: FOUR,
			excluded_variants: excluded,
		});

	for (const value of [null, [], ["test-2"], ["test-1", "test-2"]]) {
		it(`test_valid: ${JSON.stringify(value)}`, async () => {
			const answer = await made(value);
			expect(answer.status, JSON.stringify(answer.body)).toBe(201);
			expect(answer.body.excluded_variants).toEqual(value);
		});
	}

	// PostHog's "excluded_variants must be a list of strings" is the schema's here, at the field.
	const invalid: Array<[unknown, string]> = [
		["test-2", "excluded_variants"],
		[[123], "excluded_variants[0]"],
	];
	for (const [value, attr] of invalid) {
		it(`test_invalid_raises: ${JSON.stringify(value)}`, async () => {
			const answer = await made(value);
			expect([answer.status, answer.body.code, answer.body.attr]).toEqual([
				400,
				"invalid_value",
				attr,
			]);
		});
	}
});
