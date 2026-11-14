/**
 * An opportunity's rank, computed (API.md §5.56, the internal plan's
 * D1): what an idea in an area of a page (the page, a step, an element) is
 * worth a day if it is tried, from factors each answer shows.
 *
 *     score = eligible a day × baseline rate × value per conversion
 *             × assumed lift × P(win) ÷ effort
 *
 * - **Eligible a day**: the sessions the area's change reaches, a day:
 *   the page's for an idea about the page, those that met the element or
 *   fell short of the place for one about them.
 * - **Baseline rate**: the page's sessions' conversion rate to the goal.
 * - **Value per conversion**: as the caller says; 1 unless said, the score
 *   then in conversions a day.
 * - **Assumed lift**: a relative lift if it wins, a prior of 5%
 *   (`PRIOR_LIFT`) worth 5 experiments (`PRIOR_LIFT_WEIGHT`), shrunk toward
 *   the lifts the project's own winners measured, where they were read.
 * - **P(win)**: the project's own win rate, Beta(1, 4) a prior (one in five,
 *   `PRIOR_WINS`), updated by its experiments' conclusions: `won` a win,
 *   `lost` and `inconclusive` not, those stopped early or invalid not
 *   counted. A project that never concluded one is at the prior.
 * - **Effort**: 1 for copy or props a slot already takes, 2 for layout, 3
 *   for code.
 *
 * Days to detect are the estimate's (`experiment-estimate.ts`): the sample a
 * variant needs to see the lift, diluted to the page (an idea reaching a
 * share of its sessions moves the page's rate by that share of its lift),
 * at the page's sessions a day split in two. One that cannot be powered in
 * six weeks (`POWERED_WITHIN_DAYS`) is offered as a guarded rollout instead,
 * as the estimate offers one.
 */

import {
	type Baseline,
	DEFAULT_POWER,
	daysToSample,
	samplePerVariant,
	type Sizing,
} from "./experiment-estimate.ts";

/** An idea's effort, by what it changes: a slot's props or copy, a layout, or code. */
export const EFFORT = { props: 1, layout: 2, code: 3 } as const;
export type EffortClass = keyof typeof EFFORT;

/** The win rate's prior: one win in five, as a Beta(1, 4). */
export const PRIOR_WINS = { won: 1, not: 4 } as const;
/** The lift a winner is assumed to make, relative, before the project's own. */
export const PRIOR_LIFT = 0.05;
/** How many of the project's own measured lifts the prior lift is worth. */
export const PRIOR_LIFT_WEIGHT = 5;
/** Six weeks: past it an idea is offered as a guarded rollout. */
export const POWERED_WITHIN_DAYS = 42;
/** The significance level a page's test is sized at, unless the project says. */
export const DEFAULT_ALPHA = 0.05;

/** The project's own record of tests: its conclusions, and the lifts its winners measured where read. */
export interface WinHistory {
	won: number;
	/** `lost` and `inconclusive`: concluded, not won. */
	not_won: number;
	/** Relative lifts its winners measured (0.08 for +8%), where their results were read. */
	lifts: readonly number[];
}

/** P(win): the prior's wins and the project's over the prior's tests and the project's. */
export function winProbability(history: WinHistory): number {
	const won = PRIOR_WINS.won + Math.max(0, history.won);
	const all =
		PRIOR_WINS.won + PRIOR_WINS.not + Math.max(0, history.won) + Math.max(0, history.not_won);
	return round(won / all, 4);
}

/** The assumed lift of a winner: the prior shrunk toward the project's own winners' lifts. */
export function assumedLift(history: WinHistory): number {
	const lifts = history.lifts.filter((lift) => Number.isFinite(lift) && lift > 0);
	const sum = lifts.reduce((total, lift) => total + lift, 0);
	return round((PRIOR_LIFT_WEIGHT * PRIOR_LIFT + sum) / (PRIOR_LIFT_WEIGHT + lifts.length), 4);
}

/** What an area's score is made of: each shown beside it. */
export interface RankFactors {
	/** Sessions a day the area's change reaches. */
	eligible_per_day: number;
	/** Sessions a day of the page: what a test of it enrolls. */
	page_per_day: number;
	/** The page's sessions' conversion rate to the goal; null without a goal. */
	baseline_rate: number | null;
	value_per_conversion: number;
	assumed_lift: number;
	p_win: number;
	effort_class: EffortClass;
	effort: number;
}

/** A score, its days to detect, and which to run. */
export interface Ranked {
	/** Value a day expected from trying it; null without a baseline. */
	score: number | null;
	/** The relative change on the page a test must see, as a percentage: the lift diluted by the share reached. */
	minimum_detectable_effect: number | null;
	sample_per_variant: number | null;
	days_to_detect: number | null;
	/** `experiment` where it is powered within six weeks, else `guarded_rollout`; null where nothing sizes it. */
	recommendation: "experiment" | "guarded_rollout" | null;
}

const round = (value: number, places: number) => {
	const scale = 10 ** places;
	return Math.round(value * scale) / scale;
};

/** An area's factors, with the effort its class has. */
export function factorsOf(input: Omit<RankFactors, "effort">): RankFactors {
	return { ...input, effort: EFFORT[input.effort_class] };
}

/** The score and the days to detect of an area, from its factors. */
export function rank(
	f: RankFactors,
	sizing: Pick<Sizing, "alpha" | "power"> = { alpha: DEFAULT_ALPHA, power: DEFAULT_POWER },
): Ranked {
	const p = f.baseline_rate;
	const score =
		p === null
			? null
			: round(
					(f.eligible_per_day * p * f.value_per_conversion * f.assumed_lift * f.p_win) / f.effort,
					4,
				);
	const share = f.page_per_day > 0 ? Math.min(1, f.eligible_per_day / f.page_per_day) : 0;
	const effect = f.assumed_lift * share * 100;
	if (p === null || !(p > 0 && p < 1) || !(effect > 0)) {
		return {
			score,
			minimum_detectable_effect: effect > 0 ? round(effect, 3) : null,
			sample_per_variant: null,
			days_to_detect: null,
			recommendation: null,
		};
	}
	const baseline: Baseline = { metric_type: "funnel", value: p, variance: null };
	const sample = samplePerVariant(baseline, {
		minimum_detectable_effect: effect,
		alpha: sizing.alpha,
		power: sizing.power,
		sequential: null,
	});
	const days = daysToSample(sample, f.page_per_day, { rollout_percentage: 100, weights: [50, 50] });
	return {
		score,
		minimum_detectable_effect: round(effect, 3),
		sample_per_variant: sample,
		days_to_detect: days,
		recommendation:
			days === null ? null : days <= POWERED_WITHIN_DAYS ? "experiment" : "guarded_rollout",
	};
}
