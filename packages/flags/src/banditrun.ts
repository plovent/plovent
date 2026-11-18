/**
 * A bandit's update as a step of the `EXPERIMENT_POINTS` Workflow (API.md
 * §5.59; `bandit.ts`): the flags object's alarm starts one for each bandit
 * due, at most one an hour, and each runs:
 * - **plan**: its first primary metric's question, in its attribution
 *   window, the matured alone, by weights version (`bandit_plan`);
 * - **admit** and **ask**: priced and held to the project's
 *   `EXPERIMENT_DAILY_BYTES`, as points are, then asked as `/v0/query`
 *   asks it, as the project, with the points' retries;
 * - **decide**: each arm's stratified estimate read from the answer's
 *   `bandit` block, then burn-in, or Thompson's split floored and capped
 *   (`decideUpdate`);
 * - **record**: a new version written to its rule as the system's change
 *   (`bandit_version`), or, where none moves, what it came to and when the
 *   next is due (`bandit_step`), nothing in the record.
 */

import type { WorkflowStepConfig } from "cloudflare:workers";
import type { ActivityNote } from "./activity.ts";
import { admitPoint, askPoint, pointError, settlePoint } from "./asking.ts";
import {
	type ArmReading,
	type BanditDecision,
	type BanditStep,
	decideUpdate,
	nextUpdateAt,
} from "./bandit.ts";
import type { BanditPlan } from "./experimentdesk.ts";
import type { PointSteps, PointsKit, PointsStore } from "./points.ts";

const QUICK: WorkflowStepConfig = {
	retries: { limit: 2, delay: "1 second", backoff: "exponential" },
	timeout: "30 seconds",
};
const ASK: WorkflowStepConfig = {
	retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
	timeout: "5 minutes",
};

/** Who a bandit's version is recorded as: the system, never the guardrails, whose watches it leaves be. */
export const BANDIT_PRINCIPAL = { id: "system", label: "Plovent bandit" } as const;

/** A version's note in the record. */
export function banditNote(detail: string, experimentId: number): ActivityNote {
	return {
		principal: { ...BANDIT_PRINCIPAL },
		template: "system",
		limited: false,
		via: "api",
		reason: `bandit: ${detail}`.slice(0, 500),
		links: {},
		experimentId,
	};
}

/**
 * Each arm's reading from an `experiment` answer's `bandit` block: its
 * matured exposed as draws, and its mean by version with that mean's
 * variance (`armEstimates`). An arm the answer has none of read as none.
 */
export function readingsOf(answer: unknown, keys: readonly string[]): ArmReading[] {
	const arms = ((answer as { results?: { bandit?: { arms?: unknown } } } | null)?.results?.bandit
		?.arms ?? []) as Array<{
		key?: unknown;
		draws?: unknown;
		stratified?: unknown;
		variance?: unknown;
	}>;
	return keys.map((key) => {
		const arm = Array.isArray(arms) ? arms.find((one) => one.key === key) : undefined;
		const number = (value: unknown) =>
			typeof value === "number" && Number.isFinite(value) ? value : null;
		return {
			key,
			units: number(arm?.draws) ?? 0,
			mean: number(arm?.stratified),
			variance: number(arm?.variance),
		};
	});
}

/** The decision of an update over its plan and its answer. */
export function decideFrom(plan: BanditPlan, answer: unknown, now: number): BanditDecision {
	return decideUpdate({
		keys: plan.keys,
		control: plan.control,
		doc: plan.doc,
		retired: plan.retired,
		arms: readingsOf(answer, plan.keys),
		binary: plan.binary,
		lower: plan.lower,
		launched_at: plan.launched_at,
		now,
		seed: plan.seed,
	});
}

/** One bandit's update, its steps over the flags object and the deployment given. */
export async function runBanditUpdate(
	steps: PointSteps,
	store: PointsStore,
	kit: PointsKit,
	experimentId: number,
	now: () => number = Date.now,
): Promise<void> {
	const at = now();
	const plan = await steps.do("plan", QUICK, () =>
		store.experiments({ op: "bandit_plan", id: experimentId, now: at }),
	);
	// Ended, reset or deleted since it was due: nothing to do.
	if (!plan) return;
	const step = (outcome: BanditStep["outcome"], detail: string): BanditStep => ({
		at,
		outcome,
		detail,
	});
	const recordStep = (said: BanditStep) =>
		steps.do("record", QUICK, () =>
			store.experiments({
				op: "bandit_step",
				id: experimentId,
				step: said,
				next_at: nextUpdateAt(plan.doc, said, plan.launched_at, at),
			}),
		);
	if (plan.paused) {
		await recordStep(
			step("paused", "The experiment is paused: nobody is exposed, the split stays."),
		);
		return;
	}
	const admitted = await steps.do("admit", QUICK, () =>
		admitPoint(store, kit, plan.question, false, now),
	);
	if (!admitted.admitted) {
		await recordStep(step("failed", admitted.detail));
		return;
	}
	let answer: unknown;
	try {
		const outcome = await steps.do("ask", ASK, () => askPoint(kit, plan.question));
		await settlePoint(steps, store, "settle", admitted, outcome.read);
		if ("refused" in outcome) {
			await recordStep(step("failed", outcome.refused.detail));
			return;
		}
		answer = outcome.answer;
	} catch (thrown) {
		await recordStep(step("failed", pointError(thrown).detail));
		return;
	}
	const decision = decideFrom(plan, answer, at);
	const next = nextUpdateAt(plan.doc, decision.step, plan.launched_at, at);
	if (!decision.weights || !decision.reason) {
		await steps.do("record", QUICK, () =>
			store.experiments({
				op: "bandit_step",
				id: experimentId,
				step: decision.step,
				next_at: next,
			}),
		);
		return;
	}
	const weights = decision.weights;
	const reason = decision.reason;
	await steps.do("record", QUICK, () =>
		store.experiments({
			op: "lifecycle",
			id: experimentId,
			change: {
				action: "bandit_version",
				weights,
				reason,
				...(decision.p_best ? { p_best: decision.p_best } : {}),
				step: decision.step,
				next_at: next,
			},
			now: at,
			note: banditNote(decision.step.detail, experimentId),
		}),
	);
}
