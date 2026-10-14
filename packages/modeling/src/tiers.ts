/**
 * Cadence tiers, as PostHog's data modeling schedules them
 * (`products/data_modeling/backend/logic/cohort_scheduling.py` and the
 * pure part of `schedule_reconcile.py`, at `938cae8f0d`, MIT): views of one
 * effective cadence and one anchor form a tier, and a tier is one
 * schedule, which runs its views together.
 *
 * PostHog keys a tier's Temporal schedule `{dag}:{seconds}[:{anchor}]`. A
 * plovent project has one graph, and its tiers are rows of its own object,
 * so a tier's key is `{seconds}[:{anchor}]`. Reconciling makes the rows
 * match the graph after any change to a view, a target or a source: every
 * tier the graph wants is written before any it no longer wants is
 * removed, so no view is ever left without one. PostHog's guards for the
 * schedules of its first scheduler have nothing to guard here.
 */

import {
	type ClampedCadence,
	clampToSourceFloor,
	computeEffectiveCadences,
	type Edge,
	findInvalidTargets,
	formatCadence,
	type InvalidTarget,
	SCHEDULABLE_BUCKETS,
	UnsupportedFrequencyTargetError,
} from "./freshness.ts";
import { pythonMod } from "./python.ts";

const DAY = 24 * 60 * 60;

/**
 * An anchor is minutes past Monday 00:00 UTC. Every bucket finer than a
 * week divides the day, so for those only its time of day matters; a weekly
 * tier reads all of it, which pins its weekday.
 */
export const MINUTES_PER_DAY = 24 * 60;
export const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;

/**
 * One tier: a cadence and, when pinned, its phase. An unpinned tier's fire
 * times are spread by a hash of its project; a pinned one fires at times
 * `t ≡ anchor (mod interval)`, counted from the start of the UTC week.
 */
export interface Tier {
	readonly intervalSeconds: number;
	readonly anchorMinutes: number | null;
}

export function tier(intervalSeconds: number, anchorMinutes: number | null = null): Tier {
	return { intervalSeconds, anchorMinutes };
}

/** A tier and the views it runs. */
export interface TierCohort {
	readonly tier: Tier;
	readonly nodeIds: Set<string>;
}

/** Display order: by cadence, the spread tier before the pinned ones (`tier_sort_key`). */
export function compareTiers(a: Tier, b: Tier): number {
	if (a.intervalSeconds !== b.intervalSeconds) return a.intervalSeconds - b.intervalSeconds;
	return (a.anchorMinutes ?? -1) - (b.anchorMinutes ?? -1);
}

/**
 * An anchor reduced to the phase the schedule actually uses at this
 * cadence: below a week its remainder by the interval, weekly the week
 * offset, monthly the time of day only, the day of the month staying the
 * hash's. Anchors equal once reduced fire alike, so they share a tier.
 */
export function canonicalAnchor(intervalSeconds: number, anchorMinutes: number): number {
	if (intervalSeconds <= DAY) {
		return pythonMod(anchorMinutes, Math.max(1, Math.floor(intervalSeconds / 60)));
	}
	if (intervalSeconds <= 7 * DAY) return pythonMod(anchorMinutes, MINUTES_PER_WEEK);
	return pythonMod(anchorMinutes, MINUTES_PER_DAY);
}

const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

/**
 * A tier's label: its cadence and, when pinned, its phase. Only a weekly
 * tier names a weekday: finer ones ignore the day, and a monthly one's day
 * is the hash's, not the anchor's.
 */
export function formatTier(t: Tier): string {
	if (t.anchorMinutes === null) return formatCadence(t.intervalSeconds);
	const anchor = canonicalAnchor(t.intervalSeconds, t.anchorMinutes);
	const day = Math.floor(anchor / MINUTES_PER_DAY);
	const timeOfDay = anchor % MINUTES_PER_DAY;
	const clock = `${String(Math.floor(timeOfDay / 60)).padStart(2, "0")}:${String(timeOfDay % 60).padStart(2, "0")}`;
	if (DAY < t.intervalSeconds && t.intervalSeconds <= 7 * DAY) {
		return `${formatCadence(t.intervalSeconds)}@${WEEKDAYS[day] ?? ""} ${clock}`;
	}
	return `${formatCadence(t.intervalSeconds)}@${clock}`;
}

/**
 * Scheduled views grouped by effective cadence and reduced anchor, keyed by
 * tier key. A view with no cadence rides with what reads it and gets no
 * tier; an anchor on it is kept but does nothing. Views of one cadence and
 * different anchors are different tiers, since a tier fires at one phase.
 */
export function bucketIntoCadenceTiers(
	effective: ReadonlyMap<string, number | null>,
	anchors?: ReadonlyMap<string, number>,
): Map<string, TierCohort> {
	const tiers = new Map<string, TierCohort>();
	for (const [nodeId, interval] of effective) {
		if (interval === null) continue;
		const anchor = anchors?.get(nodeId);
		const t = tier(interval, anchor === undefined ? null : canonicalAnchor(interval, anchor));
		const key = tierKey(t.intervalSeconds, t.anchorMinutes);
		const cohort = tiers.get(key);
		if (cohort) cohort.nodeIds.add(nodeId);
		else tiers.set(key, { tier: t, nodeIds: new Set([nodeId]) });
	}
	return tiers;
}

/** A tier's key: `{seconds}`, and `:{anchor}` when pinned (`tier_schedule_id` without the DAG). */
export function tierKey(intervalSeconds: number, anchorMinutes: number | null = null): string {
	const key = String(Math.trunc(intervalSeconds));
	return anchorMinutes === null ? key : `${key}:${anchorMinutes}`;
}

const TIER_KEY = /^(\d+)(?::(\d+))?$/;

/** Whether a key is a tier's. */
export function isTierKey(key: string): boolean {
	return TIER_KEY.test(key);
}

/** A tier's cadence from its key, null for a key that is not a tier's. */
export function intervalSecondsFromTierKey(key: string): number | null {
	const match = TIER_KEY.exec(key);
	return match ? Number(match[1]) : null;
}

/** A pinned tier's phase from its key, null when spread or not a tier's. */
export function anchorMinutesFromTierKey(key: string): number | null {
	const match = TIER_KEY.exec(key);
	return match?.[2] === undefined ? null : Number(match[2]);
}

/**
 * What to do to the stored tiers to match the wanted ones, by key. A tier
 * that stays is rewritten whatever changed, so drift heals; every stored
 * key backing no wanted tier is removed.
 */
export interface TierReconcilePlan {
	toCreate: Map<string, TierCohort>;
	toUpdate: Map<string, TierCohort>;
	toDelete: Set<string>;
}

/** The wanted tiers against the stored keys (`plan_schedule_reconciliation`). */
export function planTierReconciliation(
	desiredTiers: ReadonlyMap<string, TierCohort>,
	existingKeys: Iterable<string>,
): TierReconcilePlan {
	const existing = new Set(existingKeys);
	const toCreate = new Map<string, TierCohort>();
	const toUpdate = new Map<string, TierCohort>();
	for (const [key, cohort] of desiredTiers) {
		(existing.has(key) ? toUpdate : toCreate).set(key, cohort);
	}
	const toDelete = new Set([...existing].filter((key) => !desiredTiers.has(key)));
	return { toCreate, toUpdate, toDelete };
}

/** One write to the stored tiers. `nodeIds` sorted. */
export type TierStep =
	| { op: "create"; key: string; tier: Tier; nodeIds: string[] }
	| { op: "update"; key: string; tier: Tier; nodeIds: string[] }
	| { op: "delete"; key: string };

/** What reconciling a project's tiers does. */
export interface TierReconcile {
	/** Each view's cadence after clamping to its sources, null when unscheduled. */
	effective: Map<string, number | null>;
	/** The views coarsened to what their sources deliver. */
	clamped: ClampedCadence[];
	/** Declared targets that drifted outside their bounds, to be logged. */
	invalidTargets: InvalidTarget[];
	desiredTiers: Map<string, TierCohort>;
	plan: TierReconcilePlan;
	/** The plan in order: every create and update, by cadence, then every delete. */
	steps: TierStep[];
}

/** The graph as reconciling reads it. */
export interface TierGraph {
	/** The schedulable views. */
	nodes: ReadonlySet<string>;
	edges: readonly Edge[];
	declaredTargets: ReadonlyMap<string, number>;
	declaredAnchors: ReadonlyMap<string, number>;
	sourceIntervals: ReadonlyMap<string, number>;
}

/**
 * The tiers a project's graph wants and the steps that make the stored
 * ones match (`reconcile_dag_schedules`): effective cadences, clamped to
 * what sources deliver, bucketed with their anchors, planned against the
 * stored keys. A tier that is not a bucket is refused before any step, as
 * its fire times could not be built.
 */
export function reconcileTiers(graph: TierGraph, existingKeys: Iterable<string>): TierReconcile {
	const invalidTargets = findInvalidTargets(graph);
	const { clamped: effective, changes: clamped } = clampToSourceFloor(
		computeEffectiveCadences({
			nodes: graph.nodes,
			edges: graph.edges,
			declaredTargets: graph.declaredTargets,
		}),
		graph,
	);
	const desiredTiers = bucketIntoCadenceTiers(effective, graph.declaredAnchors);
	const unsupported = [
		...new Set(
			[...desiredTiers.values()]
				.map((cohort) => cohort.tier.intervalSeconds)
				.filter((interval) => !SCHEDULABLE_BUCKETS.includes(interval)),
		),
	].sort((a, b) => a - b);
	if (unsupported.length) {
		throw new UnsupportedFrequencyTargetError(
			`refusing to reconcile: tiers (${unsupported.map(formatCadence).join(", ")}) are not schedulable cadence buckets`,
		);
	}
	const plan = planTierReconciliation(desiredTiers, existingKeys);
	const writes = (op: "create" | "update", cohorts: Map<string, TierCohort>): TierStep[] =>
		[...cohorts]
			.sort(([, a], [, b]) => compareTiers(a.tier, b.tier))
			.map(([key, cohort]) => ({
				op,
				key,
				tier: cohort.tier,
				nodeIds: [...cohort.nodeIds].sort(),
			}));
	const steps: TierStep[] = [
		...writes("create", plan.toCreate),
		...writes("update", plan.toUpdate),
		...[...plan.toDelete].sort().map((key): TierStep => ({ op: "delete", key })),
	];
	return { effective, clamped, invalidTargets, desiredTiers, plan, steps };
}
