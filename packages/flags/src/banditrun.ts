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
 * - **contextual**: a contextual policy's training (`contextual.ts`, E3),
 *   from the cells the same answer carries: the gate, its fit and its
 *   estimates kept, and a version where one is due (`contextual_step`).
 */

import type { WorkflowStepConfig } from "cloudflare:workers";
import type { ActivityNote } from "./activity.ts";
import { admitPoint, askPoint, pointError, settlePoint } from "./asking.ts";
import { type BanditDecision, type BanditStep, decideUpdate, nextUpdateAt } from "./bandit.ts";
import {
	ALLOCATIONS,
	type Allocation,
	type ContextualDecision,
	decideContextual,
	type PolicyCell,
} from "./contextual.ts";
import type { BanditPlan } from "./experimentdesk.ts";
import { decideOptimizer, type OptimizerDecision, type OptimizerReading } from "./optimizer.ts";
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
export function readingsOf(answer: unknown, keys: readonly string[]): OptimizerReading[] {
	const arms = ((answer as { results?: { bandit?: { arms?: unknown } } } | null)?.results?.bandit
		?.arms ?? []) as Array<{
		key?: unknown;
		draws?: unknown;
		stratified?: unknown;
		variance?: unknown;
		vs_control?: unknown;
	}>;
	return keys.map((key) => {
		const arm = Array.isArray(arms) ? arms.find((one) => one.key === key) : undefined;
		const number = (value: unknown) =>
			typeof value === "number" && Number.isFinite(value) ? value : null;
		// Its lifetime against the control, an optimizer's (E2): over the versions both had someone in.
		const vs = arm?.vs_control as Record<string, unknown> | null | undefined;
		const control = number(vs?.control);
		const own = number(vs?.arm);
		const variance = number(vs?.variance);
		return {
			key,
			units: number(arm?.draws) ?? 0,
			mean: number(arm?.stratified),
			variance: number(arm?.variance),
			...(control !== null && own !== null && variance !== null
				? {
						vs_control: {
							control,
							arm: own,
							variance,
							strata: number(vs?.strata) ?? 0,
						},
					}
				: {}),
		};
	});
}

/** A contextual policy's cells from an `experiment` answer's `contextual` block: none where it has none. */
export function cellsOf(answer: unknown): PolicyCell[] {
	const cells = (answer as { results?: { contextual?: { cells?: unknown } } } | null)?.results
		?.contextual?.cells;
	if (!Array.isArray(cells)) return [];
	const number = (value: unknown) =>
		typeof value === "number" && Number.isFinite(value) ? value : 0;
	return cells.flatMap((cell: Record<string, unknown>) =>
		ALLOCATIONS.includes(cell.allocation as Allocation) &&
		typeof cell.context === "string" &&
		typeof cell.variant === "string"
			? [
					{
						allocation: cell.allocation as Allocation,
						context: cell.context,
						variant: cell.variant,
						fold: cell.fold === 1 ? 1 : 0,
						n: number(cell.n),
						y: number(cell.y),
						sw: number(cell.sw),
						swy: number(cell.swy),
						sww: number(cell.sww),
						swwy: number(cell.swwy),
					} satisfies PolicyCell,
				]
			: [],
	);
}

/** A contextual policy's training over its plan and its answer (E3): none for a plain bandit. */
export function trainFrom(
	plan: BanditPlan,
	answer: unknown,
	now: number,
): ContextualDecision | null {
	const doc = plan.doc.contextual;
	if (!doc) return null;
	return decideContextual({
		doc,
		live: plan.keys.filter((key) => !plan.retired.includes(key)),
		cells: cellsOf(answer),
		paused: plan.doc.paused,
		now,
	});
}

/** The decision of an update over its plan and its answer: an optimizer's its own (E2). */
export function decideFrom(
	plan: BanditPlan,
	answer: unknown,
	now: number,
): BanditDecision & OptimizerDecision {
	return (plan.doc.optimizer ? decideOptimizer : decideUpdate)({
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
				revision: plan.revision,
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
	// A contextual policy trained on the same answer, kept after the plain bandit's own record.
	const trained = trainFrom(plan, answer, at);
	const train = async () => {
		if (!trained) return;
		await steps.do("contextual", QUICK, () =>
			store.experiments({
				op: "contextual_step",
				id: experimentId,
				step: trained.step,
				...(trained.version ? { version: trained.version } : {}),
			}),
		);
	};
	// Each write is refused where the experiment changed since its plan was read (`revision`): an
	// arm added, a pause, a cut, or a reset and launch while its question ran. Nothing is written
	// then, nor trained, and the update, still due, reads it afresh within the hour.
	if (!decision.weights || !decision.reason) {
		const kept = await steps.do("record", QUICK, () =>
			store.experiments({
				op: "bandit_step",
				id: experimentId,
				step: decision.step,
				next_at: next,
				...(decision.stats ? { stats: decision.stats } : {}),
				revision: plan.revision,
			}),
		);
		if (kept) await train();
		return;
	}
	const weights = decision.weights;
	const reason = decision.reason;
	const written = await steps.do("record", QUICK, () =>
		store.experiments({
			op: "lifecycle",
			id: experimentId,
			if_version: plan.revision,
			change: {
				action: "bandit_version",
				weights,
				reason,
				...(decision.p_best ? { p_best: decision.p_best } : {}),
				step: decision.step,
				next_at: next,
				...(decision.drops ? { drops: decision.drops } : {}),
				...(decision.graduate ? { graduate: decision.graduate } : {}),
				...(decision.stats ? { stats: decision.stats } : {}),
			},
			now: at,
			note: banditNote(decision.step.detail, experimentId),
		}),
	);
	if (written && "read" in written) await train();
}
