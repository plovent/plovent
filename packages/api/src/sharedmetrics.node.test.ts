/**
 * Shared metrics (API.md §5.39), held to PostHog's tests of them at
 * `019dfc5109`, in `products/experiments/backend/test/`:
 *
 * - `test_experiment_saved_metric_service.py`: the service's calls are
 *   `/v0/experiment_saved_metrics`'s.
 * - `test_metric_resolution.py`: `resolve_experiment_metrics` and
 *   `resolve_saved_metric_definition` are `resolvedMetrics`, given kept
 *   values; and, where a test is about what an experiment reads, the API's
 *   experiment and its results.
 * - `test_metric_utils.py`, its event filters: `collect_metric_events_and_action_ids`
 *   and `resolve_action_events` are the `event` filter of the experiments'
 *   and the shared metrics' lists, actions made and deleted through
 *   `/v0/actions`.
 *
 * Left out: the legacy-query tests (no legacy kinds here) and the warehouse
 * rows (no warehouse metrics); Django's query counting
 * (`test_prefetched_links_resolve_without_queries`,
 * `test_collect_does_not_touch_the_db`, `test_batches_into_single_query`,
 * `test_empty_makes_no_query`); `test_unschedulable_metrics_are_excluded`,
 * as no metric is kept here without a uuid or a type; and `metric_utils`'
 * action name refresh and warehouse tables. A link's attribution overrides are not built: the rows about them are the API's 501.
 */

import {
	type MetricDoc,
	type MetricLink,
	resolvedMetrics,
	type StoredSavedMetric,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { type ExperimentJson, type Json, project } from "./savedexperiments.fixture.ts";

type Project = ReturnType<typeof project>;

const SAVED = "/v0/experiment_saved_metrics";

/** A shared metric as answered. */
interface SharedJson extends Json {
	id: number;
	name: string;
	description: string | null;
	metric: Json & { uuid: string };
	tags: string[];
	linked_experiments: Json[];
	created_at: string;
	created_by: string;
	updated_at: string;
}

/** PostHog's `_valid_experiment_metric`: a mean of `$pageview`'s count. */
const PAGEVIEW: Json = { type: "mean", source: { event: "$pageview" } };

/** PostHog's `_THRESHOLD_MEAN`: a sum of `amount` on `$pageview`. */
const THRESHOLD_MEAN: Json = {
	type: "mean",
	source: { event: "$pageview", math: "sum", math_property: "amount" },
};

/** PostHog's `_STORED_ACTION_SOURCE`, but its name: a source here keeps none. */
const STORED_ACTION_SOURCE: Json = { action: 999999, math: "sum", math_property: "amount" };

const BROWSER = [{ property: "$browser", type: "event" }];
const OS = [{ property: "$os", type: "event" }];

/** A shared metric made, 201 asserted. */
async function makeShared(p: Project, body: Json): Promise<SharedJson> {
	const made = await p.call("POST", SAVED, body);
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body as SharedJson;
}

async function sharedAt(p: Project, id: number): Promise<SharedJson> {
	const found = await p.call("GET", `${SAVED}/${id}`);
	expect(found.status, JSON.stringify(found.body)).toBe(200);
	return found.body as SharedJson;
}

const changeShared = (p: Project, id: number, body: Json) =>
	p.call("PATCH", `${SAVED}/${id}`, body);

/**
 * A shared metric kept as the store keeps it, none of the API's checks made:
 * PostHog's `ExperimentSavedMetric.objects.create`, for a state the API
 * cannot reach.
 */
async function keptShared(p: Project, fields: Json): Promise<StoredSavedMetric> {
	const made = await p.flags.experiments({
		op: "saved_metric_create",
		fields,
		by: "admin",
		now: p.clock.now,
	});
	if ("refused" in made) throw new Error(JSON.stringify(made.refused));
	return made.metric;
}

/** An action made through `/v0/actions`, 201 asserted: its id. */
async function makeAction(p: Project, name: string, events: string[]): Promise<number> {
	const made = await p.call("POST", "/v0/actions", {
		name,
		steps: events.map((event) => ({ event })),
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body.id as number;
}

describe("TestExperimentSavedMetricService", () => {
	for (const [row, client] of [
		["without_uuid", {}],
		["with_client_uuid", { uuid: "inline-metric-uuid" }],
	] as const) {
		it(`test_create_saved_metric_with_minimum_fields: ${row}: kept as sent, its uuid the server's`, async () => {
			const p = project();
			const made = await makeShared(p, {
				name: "Service saved metric",
				description: "Created through the service",
				metric: { ...PAGEVIEW, ...client },
			});
			// The project's: found here (one project a store).
			expect((await sharedAt(p, made.id)).id).toBe(made.id);
			expect(made.created_by).toBe("admin");
			expect(made.name).toBe("Service saved metric");
			expect(made.description).toBe("Created through the service");
			const { uuid, ...rest } = made.metric;
			expect(typeof uuid).toBe("string");
			expect(["", "inline-metric-uuid"]).not.toContain(uuid);
			expect(rest).toEqual(PAGEVIEW);
		});
	}

	// PostHog's `kind` and `metric_type` are one `type` here; each row is said of it.
	const INVALID: Array<[string, Json | undefined, string, string]> = [
		["missing_query: no metric", undefined, "missing_field", "metric"],
		[
			"invalid_kind: not a metric this API takes",
			{ kind: "not-ExperimentMetric" },
			"missing_field",
			"metric.type",
		],
		[
			"unhashable_kind: a list for its type",
			{ type: ["mean"], source: { event: "$pageview" } },
			"invalid_value",
			"metric.type",
		],
		[
			"missing_metric_type: no type",
			{ source: { event: "$pageview" } },
			"missing_field",
			"metric.type",
		],
		[
			"invalid_metric_type: none of the four",
			{ type: "invalid", source: { event: "$pageview" } },
			"invalid_value",
			"metric.type",
		],
		[
			"conversion_window_on_exposure_start_retention: refused, as the question refuses it",
			{
				type: "retention",
				start: "exposure",
				completion: { event: "purchase" },
				retention_window: { start: 0, end: 7, unit: "day" },
				start_handling: "first_seen",
				conversion_window: { value: 14, unit: "day" },
			},
			"invalid_value",
			"metric.start",
		],
	];
	for (const [row, metric, code, attr] of INVALID) {
		it(`test_create_saved_metric_validates_query: ${row}`, async () => {
			const p = project();
			const answer = await p.call("POST", SAVED, {
				name: "Invalid saved metric",
				...(metric === undefined ? {} : { metric }),
			});
			expect(
				[answer.status, answer.body.code, answer.body.attr],
				JSON.stringify(answer.body),
			).toEqual([400, code, attr]);
			expect((await p.call("GET", SAVED)).body.experiment_saved_metrics).toEqual([]);
		});
	}

	// The warehouse row is not ported: no warehouse metrics here. PostHog's messages are the
	// question's here, but for the action's; each is said of the field at fault, in `metric`.
	const SHARED_RULE_CASES: Array<[string, Json, RegExp, string | null]> = [
		["funnel_without_steps", { type: "funnel", steps: [] }, /^metric\.steps$/, null],
		["zero_threshold", { ...THRESHOLD_MEAN, threshold: 0 }, /^metric\.threshold$/, null],
		[
			"threshold_with_winsorization",
			{ ...THRESHOLD_MEAN, threshold: 10, upper_bound_percentile: 0.99 },
			/^metric\.threshold$/,
			null,
		],
		[
			"action_that_does_not_exist",
			{ type: "mean", source: { action: 999999 } },
			/^metric($|\.)/,
			"Action(s) with ID 999999 not found or deleted",
		],
	];
	for (const [name, metric, attr, fragment] of SHARED_RULE_CASES) {
		for (const path of ["create", "update"] as const) {
			it(`test_saved_write_paths_apply_the_inline_metric_rules: ${name}_${path}`, async () => {
				const p = project();
				let answer;
				if (path === "create") {
					answer = await p.call("POST", SAVED, { name: "Saved metric", metric });
				} else {
					const made = await makeShared(p, { name: "Saved metric", metric: PAGEVIEW });
					answer = await changeShared(p, made.id, { metric });
				}
				expect(answer.status, JSON.stringify(answer.body)).toBe(400);
				if (fragment) expect(answer.body.detail).toContain(fragment);
				expect(answer.body.attr).toMatch(attr);
			});
		}
	}

	for (const row of [
		"resent_as_stored",
		"resent_with_the_action_name_refreshed_on_read",
	] as const) {
		it(`test_update_saved_metric_accepts_unchanged_query_that_predates_a_rule: ${row}: a rename takes it back as it is`, async () => {
			const p = project();
			// A metric kept before today's rules: a threshold of 0, of an action that is gone.
			const stored = await keptShared(p, {
				name: "Original name",
				metric: { type: "mean", source: STORED_ACTION_SOURCE, threshold: 0 },
			});
			// A source keeps no action name here, so a read gives back what was kept: resent as read.
			const resent =
				row === "resent_as_stored" ? stored.metric : (await sharedAt(p, stored.id)).metric;
			const updated = await changeShared(p, stored.id, { name: "Renamed", metric: resent });
			expect(updated.status, JSON.stringify(updated.body)).toBe(200);
			expect(updated.body.name).toBe("Renamed");
			expect(updated.body.metric).toEqual(resent);
		});
	}

	it("test_update_saved_metric_accepts_a_stored_action_that_was_deleted: a change resending it is taken", async () => {
		const p = project();
		// PostHog's names an action that is not there; here one is made, kept in it, then deleted.
		const action = await makeAction(p, "Purchased", ["purchase"]);
		const made = await makeShared(p, {
			name: "Saved metric",
			metric: { type: "mean", source: { ...STORED_ACTION_SOURCE, action } },
		});
		expect((await p.call("DELETE", `/v0/actions/${action}`)).status).toBe(204);
		const updated = await changeShared(p, made.id, {
			metric: { ...made.metric, goal: "decrease" },
		});
		expect(updated.status, JSON.stringify(updated.body)).toBe(200);
		expect((updated.body.metric as Json).goal).toBe("decrease");
	});

	it("test_update_saved_metric_updates_fields: its name and description", async () => {
		const p = project();
		const made = await makeShared(p, {
			name: "Original saved metric",
			description: "Original description",
			metric: PAGEVIEW,
		});
		const updated = await changeShared(p, made.id, {
			name: "Updated saved metric",
			description: "Updated description",
		});
		expect(updated.status, JSON.stringify(updated.body)).toBe(200);
		expect([updated.body.name, updated.body.description]).toEqual([
			"Updated saved metric",
			"Updated description",
		]);
	});

	it("test_update_saved_metric_skips_save_for_empty_update: nothing sent, nothing written", async () => {
		const p = project();
		const made = await makeShared(p, {
			name: "Original saved metric",
			description: "Original description",
			metric: PAGEVIEW,
		});
		const before = await sharedAt(p, made.id);
		p.clock.now += 60_000;
		const updated = await changeShared(p, made.id, {});
		expect(updated.status, JSON.stringify(updated.body)).toBe(200);
		// Not saved: as it was, its `updated_at` too.
		expect(updated.body).toEqual(before);
		expect(await sharedAt(p, made.id)).toEqual(before);
	});

	for (const row of ["stored_query_is_valid", "stored_query_is_empty_too"] as const) {
		it(`test_update_saved_metric_validates_query_before_mutation: ${row}: an empty metric refused, nothing changed`, async () => {
			const p = project();
			const fields = { name: "Original name", description: "Original description" };
			// An empty metric the API cannot keep: the store's, as PostHog's ORM.
			const id =
				row === "stored_query_is_valid"
					? (await makeShared(p, { ...fields, metric: PAGEVIEW })).id
					: (await keptShared(p, { ...fields, metric: {} })).id;
			const before = await sharedAt(p, id);
			const answer = await changeShared(p, id, { name: "Updated name", metric: {} });
			expect([answer.status, answer.body.attr], JSON.stringify(answer.body)).toEqual([
				400,
				"metric.type",
			]);
			const after = await sharedAt(p, id);
			expect(after.name).toBe("Original name");
			expect(after.metric).toEqual(before.metric);
		});
	}

	it("test_update_saved_metric_query_preserves_existing_uuid: a metric sent without one keeps it", async () => {
		const p = project();
		const made = await makeShared(p, {
			name: "Saved metric with generated UUID",
			metric: PAGEVIEW,
		});
		const updated = await changeShared(p, made.id, {
			metric: { type: "mean", source: { event: "$pageleave" } },
		});
		expect(updated.status, JSON.stringify(updated.body)).toBe(200);
		const metric = updated.body.metric as SharedJson["metric"];
		expect(metric.uuid).toBe(made.metric.uuid);
		expect((metric.source as Json).event).toBe("$pageleave");
	});

	it("test_update_saved_metric_rejects_uuid_changes: in PostHog's words", async () => {
		const p = project();
		const made = await makeShared(p, { name: "Saved metric with stable UUID", metric: PAGEVIEW });
		const answer = await changeShared(p, made.id, {
			metric: { ...made.metric, uuid: "different-uuid" },
		});
		expect([answer.status, answer.body.attr, answer.body.detail]).toEqual([
			400,
			"metric.uuid",
			"Saved metric UUID cannot be changed",
		]);
		expect((await sharedAt(p, made.id)).metric.uuid).toBe(made.metric.uuid);
	});

	it("test_update_saved_metric_rejects_unknown_keys: in PostHog's words", async () => {
		const p = project();
		const made = await makeShared(p, { name: "Original saved metric", metric: PAGEVIEW });
		const answer = await changeShared(p, made.id, { metadata: { type: "primary" } });
		expect([answer.status, answer.body.code, answer.body.attr, answer.body.detail]).toEqual([
			400,
			"unknown_field",
			"metadata",
			"Can't update keys: metadata on ExperimentSavedMetric",
		]);
	});

	it("test_update_saved_metric_rejects_metric_from_another_team: another project's is not found here", async () => {
		const other = project();
		const theirs = await makeShared(other, { name: "Other team saved metric", metric: PAGEVIEW });
		const p = project();
		// Another project's id is simply none of this one's: not found, rather than PostHog's 400.
		const answer = await changeShared(p, theirs.id, { name: "Updated name" });
		expect([answer.status, answer.body.code]).toEqual([404, "not_found"]);
		expect((await sharedAt(other, theirs.id)).name).toBe("Other team saved metric");
	});

	it("test_delete_saved_metric_removes_experiment_links: gone, and every link with it", async () => {
		const p = project();
		const saved = await makeShared(p, { name: "Linked saved metric", metric: PAGEVIEW });
		const experiment = await p.create({
			name: "Experiment with saved metric",
			feature_flag_key: "saved-metric-service-delete",
			saved_metrics: [{ id: saved.id, type: "primary" }],
		});
		expect(experiment.saved_metrics).toHaveLength(1);
		const deleted = await p.call("DELETE", `${SAVED}/${saved.id}`);
		expect(deleted.status).toBe(204);
		expect((await p.call("GET", `${SAVED}/${saved.id}`)).status).toBe(404);
		expect((await p.get(experiment.id)).saved_metrics).toEqual([]);
	});

	it("test_update_saved_metric_does_not_delete_links_on_validation_error: a refused change writes nothing", async () => {
		const p = project();
		const made = await makeShared(p, { name: "Protected saved metric", metric: PAGEVIEW });
		const before = await sharedAt(p, made.id);
		p.clock.now += 60_000;
		const answer = await changeShared(p, made.id, { metric: {} });
		expect(answer.status).toBe(400);
		// Not saved: as it was, its `updated_at` too.
		expect(await sharedAt(p, made.id)).toEqual(before);
	});

	// The legacy-query tests (`test_update_saved_metric_with_legacy_query_is_blocked`) are not
	// ported: no legacy kinds are taken here.

	const ALLOWED: Array<[string, Json, (shared: SharedJson) => unknown, unknown]> = [
		["name", { name: "Updated Modern Metric" }, (shared) => shared.name, "Updated Modern Metric"],
		[
			"description",
			{ description: "Updated description" },
			(shared) => shared.description,
			"Updated description",
		],
		[
			"query",
			{ metric: { type: "mean", source: { event: "$pageleave" } } },
			(shared) => (shared.metric.source as Json).event,
			"$pageleave",
		],
	];
	for (const [row, change, read, expected] of ALLOWED) {
		it(`test_update_saved_metric_with_experiment_metric_is_allowed: ${row}`, async () => {
			const p = project();
			const made = await makeShared(p, {
				name: "Modern Metric",
				description: "Original description",
				metric: PAGEVIEW,
			});
			const updated = await changeShared(p, made.id, change);
			expect(updated.status, JSON.stringify(updated.body)).toBe(200);
			expect(read(updated.body as SharedJson)).toBe(expected);
		});
	}
});

// ---------------------------------------------------------------------------
// test_metric_resolution.py

/** A shared metric as kept, for `resolvedMetrics`. */
const storedShared = (id: number, metric: MetricDoc, name = "saved"): StoredSavedMetric => ({
	id,
	name,
	description: null,
	metric,
	tags: [],
	created_at: 0,
	created_by: "admin",
	updated_at: 0,
});

/** An experiment's metrics as kept, for `resolvedMetrics`. */
const keptExperiment = (
	metrics: MetricDoc[] = [],
	secondary: MetricDoc[] = [],
	links: MetricLink[] = [],
) => ({ metrics, metrics_secondary: secondary, saved_metrics: links });

const meanDoc = (uuid: string): MetricDoc => ({
	uuid,
	type: "mean",
	source: { event: "$pageview" },
});

describe("TestMetricResolution", () => {
	it("test_inline_metric_takes_precedence_over_saved_with_same_uuid: the inline one is read", () => {
		const shared = crypto.randomUUID();
		const inline: MetricDoc = { uuid: shared, type: "funnel", steps: [{ event: "inline" }] };
		const saved = storedShared(1, { uuid: shared, type: "funnel", steps: [{ event: "saved" }] });
		// Through the API the two never share one: an inline metric sent with a linked one's is given a new one.
		const resolved = resolvedMetrics(keptExperiment([inline], [], [{ id: 1, type: "primary" }]), [
			saved,
		]);
		const found = resolved.find((metric) => metric.uuid === shared);
		expect(found?.saved_metric).toBeNull();
		expect(found?.metric).toEqual({ type: "funnel", steps: [{ event: "inline" }] });
	});

	it("test_resolution_order_and_roles: inline primary, inline secondary, then each link's in order", async () => {
		const primary = meanDoc(crypto.randomUUID());
		const secondary = meanDoc(crypto.randomUUID());
		const savedSecondary = storedShared(1, meanDoc(crypto.randomUUID()));
		const savedUntyped = storedShared(2, meanDoc(crypto.randomUUID()));
		// A link is kept with its type: one sent without is kept `primary`, as below.
		const resolved = resolvedMetrics(
			keptExperiment(
				[primary],
				[secondary],
				[
					{ id: 1, type: "secondary" },
					{ id: 2, type: "primary" },
				],
			),
			[savedSecondary, savedUntyped],
		);
		expect(resolved.map((metric) => [metric.uuid, metric.role])).toEqual([
			[primary.uuid, "primary"],
			[secondary.uuid, "secondary"],
			[savedSecondary.metric.uuid, "secondary"],
			[savedUntyped.metric.uuid, "primary"],
		]);

		// What a launched experiment asks, through the API: its results, each in its place.
		const p = project();
		const one = await makeShared(p, { name: "Saved secondary", metric: PAGEVIEW });
		const two = await makeShared(p, { name: "Saved untyped", metric: PAGEVIEW });
		const made = await p.create({
			name: "exp",
			feature_flag_key: "resolution-order",
			metrics: [PAGEVIEW],
			metrics_secondary: [PAGEVIEW],
			saved_metrics: [{ id: one.id, type: "secondary" }, { id: two.id }],
		});
		expect((await p.action(made.id, "launch")).status).toBe(200);
		const results = await p.call("GET", `/v0/experiments/${made.id}/results`);
		expect(results.status, JSON.stringify(results.body)).toBe(200);
		expect(
			(results.body.results as Json[]).map((result) => [
				result.uuid,
				result.role,
				result.saved_metric,
			]),
		).toEqual([
			[made.metrics[0]?.uuid, "primary", null],
			[made.metrics_secondary[0]?.uuid, "secondary", null],
			[one.metric.uuid, "secondary", one.id],
			[two.metric.uuid, "primary", two.id],
		]);
	});

	// `test_prefetched_links_resolve_without_queries` is not ported: it counts Django's queries.

	it("test_saved_metric_breakdowns_merged_from_link_metadata: the link's breakdowns are asked", async () => {
		const uuid = crypto.randomUUID();

		const saved = storedShared(1, { uuid, type: "funnel", steps: [{ event: "$pageview" }] });
		const [resolved] = resolvedMetrics(
			keptExperiment([], [], [{ id: 1, type: "primary", breakdowns: BROWSER, breakdown_limit: 3 }]),
			[saved],
		);
		expect(resolved?.uuid).toBe(uuid);
		expect(resolved?.breakdowns).toEqual(BROWSER);
		expect(resolved?.breakdown_limit).toBe(3);

		// What the experiment reads, through the API: the link's breakdowns.
		const p = project();
		const shared = await makeShared(p, {
			name: "saved",
			metric: { type: "funnel", steps: [{ event: "$pageview" }] },
		});
		const made = await p.create({
			name: "exp",
			feature_flag_key: "link-breakdowns",
			saved_metrics: [{ id: shared.id, breakdowns: BROWSER, breakdown_limit: 3 }],
		});
		expect((await p.get(made.id)).saved_metrics[0]).toMatchObject({
			breakdowns: BROWSER,
			breakdown_limit: 3,
		});
		expect((await p.action(made.id, "launch")).status).toBe(200);
		const before = (await p.get(made.id)).saved_metrics[0]?.fingerprint;
		expect(before).toBeTruthy();
		const change = (limit: number | null) =>
			p.patch(made.id, {
				saved_metrics: [{ id: shared.id, breakdowns: BROWSER, breakdown_limit: limit }],
			});
		expect((await change(0)).status).toBe(400);
		expect((await change(1001)).status).toBe(400);
		expect((await p.get(made.id)).saved_metrics[0]?.fingerprint).toBe(before);
		expect((await change(2)).status).toBe(200);
		expect((await p.get(made.id)).saved_metrics[0]?.fingerprint).not.toBe(before);
		expect((await change(null)).status).toBe(200);
		expect((await p.get(made.id)).saved_metrics[0]).not.toHaveProperty("breakdown_limit");
	});

	it("test_saved_metric_without_metadata_gets_empty_breakdowns: none", async () => {
		const uuid = crypto.randomUUID();
		const saved = storedShared(1, { uuid, type: "funnel", steps: [{ event: "$pageview" }] });
		const [resolved] = resolvedMetrics(keptExperiment([], [], [{ id: 1, type: "primary" }]), [
			saved,
		]);
		// None is null here, where PostHog's `breakdownFilter` says `{"breakdowns": []}`.
		expect(resolved?.breakdowns).toBeNull();

		const p = project();
		const shared = await makeShared(p, {
			name: "saved",
			metric: { type: "funnel", steps: [{ event: "$pageview" }] },
		});
		const made = await p.create({
			name: "exp",
			feature_flag_key: "no-link-breakdowns",
			saved_metrics: [{ id: shared.id }],
		});
		expect((await p.get(made.id)).saved_metrics.map((link) => link.breakdowns)).toEqual([[]]);
	});

	// `test_unschedulable_metrics_are_excluded` is not ported: no metric is kept here without
	// a uuid or a type, so there is none to leave out.
});

/**
 * PostHog's `_FUNNEL_WITH_SAVED_OVERRIDES`, but its attribution and limit,
 * which are not built: a funnel with breakdowns of its own, which no link
 * reads. Only a kept value holds them: the API takes none on a shared metric.
 */
const FUNNEL_WITH_SAVED_BREAKDOWNS: MetricDoc = {
	uuid: "saved-funnel",
	type: "funnel",
	steps: [{ event: "$pageview" }],
	breakdowns: OS,
};

/** What a link resolves a kept shared metric to: its breakdowns, and its uuid. */
function resolvedThrough(saved: MetricDoc, link: Omit<MetricLink, "id">) {
	const [resolved] = resolvedMetrics(keptExperiment([], [], [{ id: 1, ...link }]), [
		storedShared(1, saved),
	]);
	return { uuid: resolved?.uuid, breakdowns: resolved?.breakdowns };
}

/**
 * A link's override this API does not build, refused (501) on a create and
 * on a change, as `saved_metrics[0].<field>`: nothing written either way.
 */
async function refusesOverride(metric: Json, override: Json, field: string) {
	const p = project();
	const shared = await makeShared(p, { name: "saved", metric });
	const link = { id: shared.id, ...override };
	const made = await p.call("POST", "/v0/experiments", {
		name: "exp",
		feature_flag_key: "overrides",
		saved_metrics: [link],
	});
	expect([made.status, made.body.code, made.body.attr], JSON.stringify(made.body)).toEqual([
		501,
		"not_implemented",
		`saved_metrics[0].${field}`,
	]);
	expect((await p.call("GET", "/v0/experiments")).body.experiments).toEqual([]);
	const experiment = await p.create({ name: "exp", feature_flag_key: "overrides" });
	const changed = await p.patch(experiment.id, { saved_metrics: [link] });
	expect(
		[changed.status, changed.body.code, changed.body.attr],
		JSON.stringify(changed.body),
	).toEqual([501, "not_implemented", `saved_metrics[0].${field}`]);
	expect((await p.get(experiment.id)).saved_metrics).toEqual([]);
}

/** What an experiment linking a shared metric reads of the link, through the API: its breakdowns. */
async function linkedBreakdowns(metric: Json, link: Json): Promise<unknown[]> {
	const p = project();
	const shared = await makeShared(p, { name: "saved", metric });
	const made = await p.call("POST", "/v0/experiments", {
		name: "exp",
		feature_flag_key: "linked",
		saved_metrics: [{ id: shared.id, ...link }],
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return (await p.get(made.body.id as number)).saved_metrics.map((one) => one.breakdowns);
}

const SAVED_FUNNEL: Json = { type: "funnel", steps: [{ event: "$pageview" }] };
const SAVED_MEAN: Json = { type: "mean", source: { event: "$pageview" } };

// Each row: its breakdowns, as `resolvedMetrics` reads a kept link and as the API keeps one;
// and a link's attribution overrides, which are not built here, refused (501).
describe("test_saved_metric_override_precedence", () => {
	it("omitted_overrides_keep_saved_values_but_not_saved_breakdowns: the shared metric's own breakdowns are not asked", async () => {
		expect(resolvedThrough(FUNNEL_WITH_SAVED_BREAKDOWNS, { type: "primary" })).toEqual({
			uuid: "saved-funnel",
			breakdowns: null,
		});
		expect(await linkedBreakdowns(SAVED_FUNNEL, { type: "primary" })).toEqual([[]]);
		// Through the API a shared metric has none of its own to keep.
		const p = project();
		const answer = await p.call("POST", SAVED, {
			name: "saved",
			metric: { ...SAVED_FUNNEL, breakdowns: OS },
		});
		expect([answer.status, answer.body.code, answer.body.attr]).toEqual([
			400,
			"unknown_field",
			"metric.breakdowns",
		]);
	});

	it("null_overrides_count_as_omitted: taken, and no breakdowns", async () => {
		expect(resolvedThrough(FUNNEL_WITH_SAVED_BREAKDOWNS, { type: "primary" })).toEqual({
			uuid: "saved-funnel",
			breakdowns: null,
		});
		expect(
			await linkedBreakdowns(SAVED_FUNNEL, {
				breakdown_attribution: null,
				breakdown_attribution_step: null,
				breakdown_limit: null,
			}),
		).toEqual([[]]);
	});

	it("link_values_replace_saved_values: the link's breakdowns asked; its attribution 501", async () => {
		expect(
			resolvedThrough(FUNNEL_WITH_SAVED_BREAKDOWNS, { type: "primary", breakdowns: BROWSER }),
		).toEqual({ uuid: "saved-funnel", breakdowns: BROWSER });
		expect(await linkedBreakdowns(SAVED_FUNNEL, { breakdowns: BROWSER })).toEqual([BROWSER]);
		// The link's attribution overrides are not built: refused, not dropped.
		await refusesOverride(
			SAVED_FUNNEL,
			{ breakdown_attribution: "last_touch", breakdown_limit: 20, breakdowns: BROWSER },
			"breakdown_attribution",
		);
	});

	it("attribution_step_zero_is_explicit: the link's breakdowns asked; step 0 a value, refused as one (501)", async () => {
		expect(
			resolvedThrough(FUNNEL_WITH_SAVED_BREAKDOWNS, { type: "primary", breakdowns: BROWSER }),
		).toEqual({ uuid: "saved-funnel", breakdowns: BROWSER });
		expect(await linkedBreakdowns(SAVED_FUNNEL, { breakdowns: BROWSER })).toEqual([BROWSER]);
		// The attribution is not built: refused, its step 0 too, which is a value, not an omission.
		await refusesOverride(
			SAVED_FUNNEL,
			{ breakdown_attribution: "step", breakdown_attribution_step: 0, breakdowns: BROWSER },
			"breakdown_attribution",
		);
		await refusesOverride(
			SAVED_FUNNEL,
			{ breakdown_attribution_step: 0 },
			"breakdown_attribution_step",
		);
	});

	it("attribution_on_a_mean_metric_is_ignored: the link's breakdowns asked; an attribution refused (501), not ignored", async () => {
		expect(
			resolvedThrough(
				{ uuid: "saved-mean", type: "mean", source: { event: "$pageview" } },
				{
					type: "primary",
					breakdowns: BROWSER,
				},
			),
		).toEqual({ uuid: "saved-mean", breakdowns: BROWSER });
		expect(await linkedBreakdowns(SAVED_MEAN, { breakdowns: BROWSER })).toEqual([BROWSER]);
		// Not built, so refused whatever the metric, where PostHog ignores it on a mean.
		await refusesOverride(
			SAVED_MEAN,
			{ breakdown_attribution: "last_touch", breakdown_attribution_step: 1, breakdowns: BROWSER },
			"breakdown_attribution",
		);
	});

	it("limit_and_attribution_without_link_breakdowns_are_ignored: no breakdowns; an attribution refused (501), not ignored", async () => {
		expect(
			resolvedThrough(FUNNEL_WITH_SAVED_BREAKDOWNS, { type: "primary", breakdowns: [] }),
		).toEqual({ uuid: "saved-funnel", breakdowns: null });
		// The link's empty breakdowns are none, as PostHog's.
		expect(await linkedBreakdowns(SAVED_FUNNEL, { breakdowns: [] })).toEqual([[]]);
		// Not built, so refused, where PostHog ignores them without the link's breakdowns.
		await refusesOverride(
			SAVED_FUNNEL,
			{ breakdown_attribution: "last_touch", breakdown_limit: 20, breakdowns: [] },
			"breakdown_attribution",
		);
	});
});

// ---------------------------------------------------------------------------
// test_metric_utils.py: its event filters.

/** The experiments and the shared metrics whose metrics name `event`: the lists' `event` filter. */
async function naming(p: Project, event: string) {
	const experiments = await p.call("GET", `/v0/experiments?event=${encodeURIComponent(event)}`);
	const shared = await p.call("GET", `${SAVED}?event=${encodeURIComponent(event)}`);
	expect(experiments.status, JSON.stringify(experiments.body)).toBe(200);
	expect(shared.status, JSON.stringify(shared.body)).toBe(200);
	return {
		experiments: (experiments.body.experiments as ExperimentJson[]).map((one) => one.id),
		shared: (shared.body.experiment_saved_metrics as SharedJson[]).map((one) => one.id),
	};
}

/** A metric kept twice: as a shared metric, and as an experiment's own. */
async function keptBoth(p: Project, metric: Json, key: string) {
	const shared = await makeShared(p, { name: `Shared ${key}`, metric });
	const experiment = await p.create({
		name: `Experiment ${key}`,
		feature_flag_key: key,
		metrics: [metric],
	});
	return { shared: [shared.id], experiments: [experiment.id] };
}

const NONE = { experiments: [], shared: [] };

describe("TestCollectMetricEventsAndActionIds", () => {
	const BY_TYPE: Array<[string, Json, string[]]> = [
		["mean", { type: "mean", source: { event: "purchase" } }, ["purchase"]],
		[
			"funnel",
			{ type: "funnel", steps: [{ event: "signup" }, { event: "activated" }] },
			["signup", "activated"],
		],
		[
			"ratio",
			{ type: "ratio", numerator: { event: "revenue" }, denominator: { event: "$pageview" } },
			["revenue", "$pageview"],
		],
		[
			"retention",
			// A retention's window is required here.
			{
				type: "retention",
				start: { event: "first_open" },
				completion: { event: "returned" },
				retention_window: { start: 0, end: 7, unit: "day" },
			},
			["first_open", "returned"],
		],
	];
	for (const [row, metric, events] of BY_TYPE) {
		it(`test_extracts_events_from_metric_type: ${row}: found by each of its events, and no other`, async () => {
			const p = project();
			const kept = await keptBoth(p, metric, `by-${row}`);
			for (const event of events) expect(await naming(p, event)).toEqual(kept);
			// No action is named, so there is none to resolve: no other event finds it.
			expect(await naming(p, "other")).toEqual(NONE);
		});
	}

	it("test_ignores_null_event_meaning_all_events: any event names none", async () => {
		const p = project();
		await keptBoth(p, { type: "mean", source: { event: null } }, "any-event");
		expect(await naming(p, "$pageview")).toEqual(NONE);
		expect(await naming(p, "null")).toEqual(NONE);
	});

	it("test_collects_action_ids_without_resolving: an action is named as an action, not by its name", async () => {
		const p = project();
		const action = await makeAction(p, "Purchased", ["purchase"]);
		const kept = await keptBoth(p, { type: "mean", source: { action } }, "by-action");
		// Its id and its name are no events of the metric's.
		expect(await naming(p, "Purchased")).toEqual(NONE);
		expect(await naming(p, String(action))).toEqual(NONE);
		expect(await naming(p, "purchase")).toEqual(kept);
	});

	it("test_combines_events_across_multiple_metrics: each metric's event finds the experiment", async () => {
		const p = project();
		const made = await p.create({
			name: "exp",
			feature_flag_key: "combined",
			metrics: [
				{ type: "mean", source: { event: "a" } },
				{ type: "mean", source: { event: "b" } },
			],
		});
		for (const event of ["a", "b"]) {
			expect(await naming(p, event)).toEqual({ experiments: [made.id], shared: [] });
		}
	});

	it("test_empty_metrics_returns_empty_sets: no metrics, no events", async () => {
		const p = project();
		await p.create({ name: "exp", feature_flag_key: "empty", metrics: [] });
		expect(await naming(p, "$pageview")).toEqual(NONE);
	});

	// `test_collect_does_not_touch_the_db` is not ported: it counts Django's queries.
});

describe("TestResolveActionEvents", () => {
	it("test_resolves_actions_to_their_step_events: found by each step's event", async () => {
		const p = project();
		const action = await makeAction(p, "Signed up", ["signup", "$autocapture"]);
		const kept = await keptBoth(p, { type: "mean", source: { action } }, "signed-up");
		expect(await naming(p, "signup")).toEqual(kept);
		expect(await naming(p, "$autocapture")).toEqual(kept);
		expect(await naming(p, "other")).toEqual(NONE);
	});

	it("test_ignores_deleted_actions: a deleted action's steps name nothing", async () => {
		const p = project();
		const action = await makeAction(p, "Gone", ["ghost"]);
		const kept = await keptBoth(p, { type: "mean", source: { action } }, "gone");
		expect(await naming(p, "ghost")).toEqual(kept);
		expect((await p.call("DELETE", `/v0/actions/${action}`)).status).toBe(204);
		expect(await naming(p, "ghost")).toEqual(NONE);
	});

	// `test_batches_into_single_query` and `test_empty_makes_no_query` are not ported: they
	// count Django's queries.
});
