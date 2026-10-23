/**
 * PostHog's tests of cadence tiers (`products/data_modeling/backend/test/
 * test_cohort_scheduling.py` at `938cae8f0d`, MIT), case by case, with tier
 * keys that carry no DAG id; and the pure part of its reconcile tests
 * (`test_schedule_reconcile.py`): what a graph's tiers are, what is
 * created, rewritten and swept, creates before deletes, clamping, and a
 * tier that is not a bucket refused before anything is written. What they
 * test of Temporal — schedule payloads, search attributes, jitter, a
 * concurrent create, rollback, the first scheduler's guards — is not here:
 * the warehouse object writes a reconcile's steps in one transaction.
 */

import { describe, expect, it } from "vitest";
import { UnsupportedFrequencyTargetError } from "./freshness.ts";
import { buildFrequencyGraph, type LineageSource, type ViewFrequency } from "./node-frequency.ts";
import { buildScheduleSpec } from "./schedule.ts";
import {
	bucketIntoCadenceTiers,
	compareTiers,
	formatTier,
	intervalSecondsFromTierKey,
	anchorMinutesFromTierKey,
	isTierKey,
	planTierReconciliation,
	reconcileTiers,
	type Tier,
	type TierCohort,
	tier,
	tierKey,
} from "./tiers.ts";

const DAG_ID = "018f2a00-0000-0000-0000-000000000000";
const M15 = 15 * 60;
const H1 = 3600;
const H6 = 6 * H1;
const H24 = 24 * H1;
const D7 = 7 * H24;
const D30 = 30 * H24;

const map = <V>(entries: Record<string, V>): Map<string, V> => new Map(Object.entries(entries));
const key = (t: Tier): string => tierKey(t.intervalSeconds, t.anchorMinutes);

/** Tiers as `bucketIntoCadenceTiers` gives them. */
function tiers(...cohorts: [Tier, string[]][]): Map<string, TierCohort> {
	return new Map(cohorts.map(([t, nodeIds]) => [key(t), { tier: t, nodeIds: new Set(nodeIds) }]));
}

describe("TestBucketIntoCadenceTiers", () => {
	it("test_groups_by_interval_and_drops_unscheduled", () => {
		const effective = map<number | null>({ a: M15, b: M15, c: H1, d: null });
		expect(bucketIntoCadenceTiers(effective)).toEqual(
			tiers([tier(M15), ["a", "b"]], [tier(H1), ["c"]]),
		);
	});

	it("test_empty_graph_has_no_tiers", () => {
		expect(bucketIntoCadenceTiers(new Map())).toEqual(new Map());
	});

	it("test_anchored_nodes_split_from_hash_spread_cohort", () => {
		const effective = map<number | null>({ a: H24, b: H24, c: H24, d: null });
		const anchors = map({ b: 0, c: 0, d: 0 });
		expect(bucketIntoCadenceTiers(effective, anchors)).toEqual(
			tiers([tier(H24), ["a"]], [tier(H24, 0), ["b", "c"]]),
		);
	});

	it("test_different_anchors_are_different_cohorts", () => {
		const effective = map<number | null>({ a: H24, b: H24 });
		expect(bucketIntoCadenceTiers(effective, map({ a: 0, b: 360 }))).toEqual(
			tiers([tier(H24, 0), ["a"]], [tier(H24, 360), ["b"]]),
		);
	});

	it.each<[string, number, Record<string, number>, Tier]>([
		// the spec ignores the day part below weekly, so anchors equal mod the cadence are
		// one cohort — otherwise `--on tuesday` on a mixed daily+weekly selection splits
		// daily nodes into a second schedule that fires identically
		["daily_day_part_inert", H24, { a: 0, b: 1440 }, tier(H24, 0)],
		["sub_daily_phase_mod_interval", H6, { a: 1350, b: 270 }, tier(H6, 270)],
		["weekly_keeps_full_offset", D7, { a: 4380, b: 4380 }, tier(D7, 4380)],
		["monthly_time_of_day_only", D30, { a: 1500, b: 60 }, tier(D30, 60)],
	])(
		"test_equivalent_anchors_collapse_into_one_cohort %s",
		(_name, interval, anchors, expectedTier) => {
			const effective = map<number | null>({ a: interval, b: interval });
			expect(bucketIntoCadenceTiers(effective, map(anchors))).toEqual(
				tiers([expectedTier, ["a", "b"]]),
			);
		},
	);
});

describe("TestTierScheduleId", () => {
	it.each<[string, number | null, string, number]>([
		["unanchored", null, "900", 900],
		["anchored", 120, "900:120", 900],
	])("test_round_trip %s", (_name, anchor, expectedKey, expectedSeconds) => {
		const scheduleKey = tierKey(M15, anchor);
		expect(scheduleKey).toEqual(expectedKey);
		expect(anchorMinutesFromTierKey(scheduleKey)).toEqual(anchor);
		expect(intervalSecondsFromTierKey(scheduleKey)).toEqual(expectedSeconds);
	});

	it("test_pre_tier_schedule_id_parses_to_itself", () => {
		// PostHog's first scheduler keyed a DAG's one schedule by its bare id; Plovent never
		// had it, but a key that is not a tier's must still read as no tier, not as a cadence
		expect(isTierKey(DAG_ID)).toBe(false);
		expect(intervalSecondsFromTierKey(DAG_ID)).toBeNull();
	});
});

describe("TestTierDisplay", () => {
	it("test_sort_key_orders_hash_spread_before_anchored_within_a_cadence", () => {
		const unsorted = [tier(H24, 0), tier(H24), tier(M15)];
		expect(unsorted.toSorted(compareTiers)).toEqual([tier(M15), tier(H24), tier(H24, 0)]);
	});

	it.each<[string, Tier, string]>([
		// only weekly gets a weekday: sub-weekly specs ignore the day part, and monthly's
		// day of month is hash-picked — naming a day there tells the operator a fire
		// calendar the schedule does not have
		["unanchored", tier(H24), "1day"],
		["midnight", tier(H24, 0), "1day@00:00"],
		["daily_time_only", tier(H24, 1350), "1day@22:30"],
		["sub_daily_phase", tier(H6, 1350), "6hour@04:30"],
		["weekly_tuesday", tier(D7, 1560), "7day@tue 02:00"],
		["monthly_time_only", tier(D30, 1560), "30day@02:00"],
	])("test_format_tier %s", (_name, t, expected) => {
		expect(formatTier(t)).toEqual(expected);
	});
});

describe("TestPlanScheduleReconciliation", () => {
	it("test_splits_into_create_update_and_delete", () => {
		const desired = tiers([tier(M15), ["a"]], [tier(H1), ["b", "c"]]);
		const existing = [tierKey(H1), tierKey(H6)];
		const plan = planTierReconciliation(desired, existing);
		expect(plan.toCreate).toEqual(tiers([tier(M15), ["a"]]));
		expect(plan.toUpdate).toEqual(tiers([tier(H1), ["b", "c"]]));
		expect(plan.toDelete).toEqual(new Set([tierKey(H6)]));
	});

	it("test_migration_era_single_schedule_is_swept_into_delete", () => {
		// any stored key backing no wanted tier goes, a key that is not a tier's too
		const plan = planTierReconciliation(tiers([tier(M15), ["a"]]), [DAG_ID]);
		expect(plan.toCreate).toEqual(tiers([tier(M15), ["a"]]));
		expect(plan.toUpdate).toEqual(new Map());
		expect(plan.toDelete).toEqual(new Set([DAG_ID]));
	});

	it("test_removing_last_target_deletes_all_schedules", () => {
		const existing = new Set([tierKey(M15), tierKey(H1)]);
		const plan = planTierReconciliation(new Map(), existing);
		expect(plan.toCreate).toEqual(new Map());
		expect(plan.toUpdate).toEqual(new Map());
		expect(plan.toDelete).toEqual(existing);
	});

	it("test_anchored_and_unanchored_same_cadence_are_distinct_schedules", () => {
		// keying schedules by interval alone would collide these two cohorts,
		// silently merging a pinned phase with the hash-spread one
		const desired = tiers([tier(H24), ["a"]], [tier(H24, 0), ["b"]]);
		const plan = planTierReconciliation(desired, []);
		expect(new Set(plan.toCreate.keys())).toEqual(new Set([tierKey(H24), tierKey(H24, 0)]));
	});

	it("test_clearing_an_anchor_sweeps_the_anchored_schedule", () => {
		const existing = new Set([tierKey(H24, 0)]);
		const plan = planTierReconciliation(tiers([tier(H24), ["a"]]), existing);
		expect(new Set(plan.toCreate.keys())).toEqual(new Set([tierKey(H24)]));
		expect(plan.toDelete).toEqual(existing);
	});
});

const EVENTS: LineageSource = { id: "posthog:events", name: "events", kind: "stream" };

/** A project's graph: `events` read by the views given, as their edges say. */
function graph(views: ViewFrequency[], edges: [string, string][], sources = [EVENTS]) {
	return buildFrequencyGraph({ views, sources, edges });
}

const view = (id: string, targetSeconds?: number, anchorMinutes?: number): ViewFrequency => ({
	id,
	name: id,
	targetSeconds,
	anchorMinutes,
});

describe("TestReconcileDagSchedules", () => {
	it("test_creates_tier_scoped_schedule_and_deletes_stale_one", () => {
		const project = graph(
			[view("mv"), view("ep", M15)],
			[
				["posthog:events", "mv"],
				["mv", "ep"],
			],
		);
		const stale = tierKey(H1);

		const { plan, steps } = reconcileTiers(project, [stale]);

		// one 15min tier created, scoped to exactly the two schedulable nodes
		expect(plan.toCreate).toEqual(tiers([tier(M15), ["mv", "ep"]]));
		// the stale H1 tier is removed; nothing to update
		expect(plan.toUpdate).toEqual(new Map());
		expect(plan.toDelete).toEqual(new Set([stale]));
		expect(steps).toEqual([
			{ op: "create", key: tierKey(M15), tier: tier(M15), nodeIds: ["ep", "mv"] },
			{ op: "delete", key: stale },
		]);
	});

	it("test_rewrites_persisting_tier_without_create_or_delete", () => {
		const project = graph(
			[view("mv"), view("ep", M15)],
			[
				["posthog:events", "mv"],
				["mv", "ep"],
			],
		);

		const { plan, steps } = reconcileTiers(project, [tierKey(M15)]);

		// the 15min tier already exists, so it is rewritten in place — no create, no delete
		expect([...plan.toUpdate.keys()]).toEqual([tierKey(M15)]);
		expect(plan.toCreate).toEqual(new Map());
		expect(plan.toDelete).toEqual(new Set());
		expect(steps.map((step) => step.op)).toEqual(["update"]);
	});

	it("test_anchored_node_gets_its_own_pinned_schedule", () => {
		// an anchor that never reaches the schedule is a silent no-op: the node keeps
		// firing on its hash slot while the operator believes it is pinned
		const project = graph(
			[view("spread", M15), view("pinned", M15, 120)],
			[
				["posthog:events", "spread"],
				["posthog:events", "pinned"],
			],
		);

		const { plan } = reconcileTiers(project, []);

		// the raw anchor (02:00) reduces to phase 0 within a 15min cadence, and the tier key
		// carries the canonical phase so equivalent anchors share one tier
		expect(new Set(plan.toCreate.keys())).toEqual(new Set([tierKey(M15), tierKey(M15, 0)]));

		const anchored = plan.toCreate.get(tierKey(M15, 0)) as TierCohort;
		expect([...anchored.nodeIds]).toEqual(["pinned"]);
		const spec = buildScheduleSpec(
			"project",
			anchored.tier.intervalSeconds,
			"UTC",
			anchored.tier.anchorMinutes,
		);
		expect(spec.timeZoneName).toEqual("UTC");
		const minutes = new Set(spec.calendars[0]?.minute.map((range) => range.start));
		expect(minutes).toEqual(new Set([0, 15, 30, 45]));
	});

	it("test_rolls_back_created_tiers_and_keeps_legacy_schedule_on_failure", () => {
		// every tier is written before the one it replaces is removed, so a write failing
		// partway leaves the project covered at its current cadence rather than opening a gap
		const project = graph(
			[view("fast", M15), view("slow", H6)],
			[
				["posthog:events", "fast"],
				["posthog:events", "slow"],
			],
		);
		const old = tierKey(H24);

		const { steps } = reconcileTiers(project, [old]);

		const written: string[] = [];
		const deleted: string[] = [];
		expect(() => {
			for (const step of steps) {
				if (step.op === "delete") deleted.push(step.key);
				// the second tier's creation fails
				else if (written.length === 1) throw new Error("storage unavailable");
				else written.push(step.key);
			}
		}).toThrow("storage unavailable");
		expect(written).toEqual([tierKey(M15)]);
		expect(deleted).toEqual([]);
		expect(steps.map((step) => step.op)).toEqual(["create", "create", "delete"]);
	});

	it("test_sweeps_legacy_schedule_when_dag_has_no_schedulable_nodes", () => {
		// a project holding only sources has nothing to schedule, so whatever tier it still
		// holds goes rather than fire runs of nothing
		const stray = tierKey(H24);

		const { plan } = reconcileTiers(graph([], []), [stray]);

		expect(plan.toCreate).toEqual(new Map());
		expect(plan.toDelete).toEqual(new Set([stray]));
	});

	it("test_winds_down_tier_schedules_when_all_targets_cleared", () => {
		// reverting/clearing the last target leaves empty desired tiers; that is a deliberate
		// wind-down, so the stale tier must be torn down rather than left firing on node_ids
		// that no longer materialize
		const project = graph([view("ep")], [["posthog:events", "ep"]]);
		const staleTier = tierKey(M15);

		const { plan } = reconcileTiers(project, [staleTier]);

		expect(plan.toCreate).toEqual(new Map());
		expect(plan.toDelete).toEqual(new Set([staleTier]));
	});

	it("test_refuses_non_bucket_tier_before_touching_temporal", () => {
		// the guard must fire before any write — a non-bucket tier would leave the project's
		// tiers half reconciled when its fire times cannot be built
		const project = graph([view("ep", 45 * 60)], [["posthog:events", "ep"]]);

		expect(() => reconcileTiers(project, [])).toThrow(UnsupportedFrequencyTargetError);
		expect(() => reconcileTiers(project, [])).toThrow(
			"refusing to reconcile: tiers (45min) are not schedulable cadence buckets",
		);
	});

	it("test_clamps_a_target_finer_than_its_source_can_deliver", () => {
		// a matview target drifted below its source floor (e.g. the import later slowed to 6h):
		// reconcile must schedule it at the source floor, not the wasteful finer cadence
		const project = graph(
			[view("mv", M15)],
			[["table:stripe_charges", "mv"]],
			[
				{
					id: "table:stripe_charges",
					name: "stripe_charges",
					kind: "synced",
					syncFrequencySeconds: H6,
					shouldSync: true,
				},
			],
		);

		const { plan, clamped } = reconcileTiers(project, []);

		// clamped to the 6h source floor, not the declared 15min
		expect([...plan.toCreate.keys()]).toEqual([tierKey(H6)]);
		expect(clamped).toEqual([{ nodeId: "mv", demanded: M15, sourceFloor: H6, clampedTo: H6 }]);
	});
});

describe("TestMaybeReconcileDag", () => {
	it("test_dag_with_no_schedule_regains_a_tier", () => {
		const project = graph([view("ep", M15)], [["posthog:events", "ep"]]);

		const { plan } = reconcileTiers(project, []);

		expect([...plan.toCreate.keys()]).toEqual([tierKey(M15)]);
		expect(plan.toDelete).toEqual(new Set());
	});
});

describe("Plovent: what a reconcile reports", () => {
	it("orders writes by cadence and reports drifted targets", () => {
		// ep's 15min target leaves mv's own 6h above its new ceiling: mv runs at 15min anyway
		const project = graph(
			[view("daily", H24), view("mv", H6), view("ep", M15)],
			[
				["posthog:events", "daily"],
				["posthog:events", "mv"],
				["mv", "ep"],
			],
		);

		const { steps, invalidTargets, effective } = reconcileTiers(project, ["86400", "zzz"]);

		expect(steps).toEqual([
			{ op: "create", key: "900", tier: tier(M15), nodeIds: ["ep", "mv"] },
			{ op: "update", key: "86400", tier: tier(H24), nodeIds: ["daily"] },
			{ op: "delete", key: "zzz" },
		]);
		expect(invalidTargets).toEqual([
			{ nodeId: "mv", declared: H6, sourceFloor: 0, consumerCeiling: M15 },
		]);
		expect(effective.get("mv")).toEqual(M15);
	});
});
