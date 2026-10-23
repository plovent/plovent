/**
 * How long an experiment needs, before it runs and while it does: PostHog's
 * running-time calculator, ported — its backend,
 * `products/experiments/backend/running_time_calculator.py`, and its
 * frontend's helpers, `frontend/src/scenes/experiments/RunningTimeCalculator/`
 * (`calculations.ts`, `runningTimeLogic.ts`'s `remainingDays`), at
 * `7010e51660030249f57b81af64b48e408be9fff5` — and what Plovent sizes with it.
 *
 * - **PostHog's:** a sample of `16σ² / d²` a variant, `d` the minimum
 *   detectable effect times the baseline and 16 its rounding of
 *   2(1.96 + 0.84)², a two-sided test at 95% with 80% power; σ² a
 *   conversion's p(1 − p), a count's twice its mean, a sum's a quarter of its
 *   square, a ratio's or a retention's the delta method's. Days are the total
 *   over exposures a day.
 * - **Plovent's, beside it:** the factor 2(z₁₋α/₂ + z_power)² for the
 *   experiment's own level and power, which is 15.70 at PostHog's; a mean's
 *   variance as measured, where its sums are, rather than guessed from its
 *   mean; a sequential test's sample from its confidence sequence, which
 *   needs more than a fixed-horizon test's; never fewer than its statistics
 *   take (50 exposed a variant, 5 conversions and 5 not); and days at each
 *   variant's own share of the split, the smallest the slowest.
 * - **Guardrails:** the days until each side has `min_exposures`, and what
 *   the sequential test that judges them can see at a given size: the
 *   smallest rise a count, such as exceptions per exposed one, must show to
 *   breach.
 */

import { MINIMUM_CONVERSIONS, MINIMUM_EXPOSURES } from "./experiment-results.ts";
import { DEFAULT_SEQUENTIAL_TUNING_PARAMETER, sequentialHalfwidth } from "./experiment-stats.ts";
import { normalQuantile } from "./distributions.ts";

// ---------------------------------------------------------------------------
// PostHog's calculator, `running_time_calculator.py`.

/** What the calculator sizes: PostHog's `CalculatorMetricType`. */
export type CalculatorMetricType =
	| "funnel"
	| "mean_count"
	| "mean_sum_or_avg"
	| "ratio"
	| "retention";

/** PostHog's `METRIC_TYPE_CHOICES`. */
export const CALCULATOR_METRIC_TYPES: readonly CalculatorMetricType[] = [
	"funnel",
	"mean_count",
	"mean_sum_or_avg",
	"ratio",
	"retention",
];

/** A count's variance, as a multiple of its mean: PostHog's guess, a count more spread than Poisson's. */
export const VARIANCE_SCALING_FACTOR_TOTAL_COUNT = 2;
/** A sum's variance, as a share of its mean squared: PostHog's guess, a spread of half its mean. */
export const VARIANCE_SCALING_FACTOR_SUM = 0.25;
/** PostHog's `SAMPLE_SIZE_Z_FACTOR`: 2(1.96 + 0.84)² ≈ 15.7, rounded up. */
export const SAMPLE_SIZE_Z_FACTOR = 16;

/** PostHog's `DEFAULT_MDE` (`products/experiments/frontend/constants.ts`): a 30% change, unless an experiment says. */
export const DEFAULT_MINIMUM_DETECTABLE_EFFECT = 30;
/** The calculator's power: 80%, PostHog's. */
export const DEFAULT_POWER = 0.8;

/** The control's sufficient statistics: PostHog's `BaselineStats`. */
export interface BaselineStats {
	number_of_samples: number;
	sum: number;
	sum_squares?: number;
	denominator_sum?: number | null;
	denominator_sum_squares?: number | null;
	numerator_denominator_sum_product?: number | null;
	step_counts?: readonly number[];
}

/**
 * A variance from the baseline value alone, PostHog's `calculate_variance`:
 * a count's and a sum's; a conversion's is p(1 − p) in the formula, and a
 * ratio's or a retention's needs the sums.
 */
export function calculateVariance(
	metricType: CalculatorMetricType,
	baselineValue: number,
): number | null {
	if (metricType === "mean_count") return VARIANCE_SCALING_FACTOR_TOTAL_COUNT * baselineValue;
	if (metricType === "mean_sum_or_avg") return VARIANCE_SCALING_FACTOR_SUM * baselineValue ** 2;
	return null;
}

/**
 * A variance from the control's sums, PostHog's `calculate_variance_from_stats`:
 * a mean's from its value as above; a ratio's and a retention's by the delta
 * method, Var(M)/D² + M²·Var(D)/D⁴ − 2·M·Cov(M,D)/D³, each moment over n.
 */
export function calculateVarianceFromStats(
	baselineValue: number,
	metricType: CalculatorMetricType,
	baseline?: BaselineStats | null,
): number | null {
	if (metricType === "mean_count" || metricType === "mean_sum_or_avg") {
		return calculateVariance(metricType, baselineValue);
	}
	if (metricType === "funnel") return null;
	if (!baseline?.denominator_sum) return null;
	const n = baseline.number_of_samples;
	if (n === 0) return null;
	const meanM = baseline.sum / n;
	const meanD = baseline.denominator_sum / n;
	const varM = (baseline.sum_squares ?? 0) / n - meanM ** 2;
	const varD = (baseline.denominator_sum_squares ?? 0) / n - meanD ** 2;
	const cov = (baseline.numerator_denominator_sum_product ?? 0) / n - meanM * meanD;
	return varM / meanD ** 2 + (meanM ** 2 * varD) / meanD ** 4 - (2 * meanM * cov) / meanD ** 3;
}

/**
 * The total sample across every variant, PostHog's `calculate_sample_size`:
 * `mde` a percentage of the baseline. None for no effect, a baseline of
 * nothing, a ratio without its variance, or a sample of no size — a
 * conversion past 1, a negative delta-method variance. `zFactor` is
 * Plovent's: PostHog's 16 unless given.
 */
export function calculateSampleSize(
	metricType: CalculatorMetricType,
	baselineValue: number,
	mde: number,
	numberOfVariants: number,
	variance?: number | null,
	zFactor: number = SAMPLE_SIZE_Z_FACTOR,
): number | null {
	if (mde === 0) return null;
	const d = (mde / 100) * baselineValue;
	if (d === 0) return null;
	let formula: number;
	if (metricType === "funnel") {
		formula = (zFactor * baselineValue * (1 - baselineValue)) / d ** 2;
	} else {
		const v = variance ?? calculateVariance(metricType, baselineValue);
		if (v === null || v === undefined) return null;
		formula = (zFactor * v) / d ** 2;
	}
	const size = Math.ceil(formula * numberOfVariants);
	return size <= 0 ? null : size;
}

/**
 * The baseline from the control's sums, PostHog's `calculate_baseline_value`:
 * a mean per exposed one, a conversion rate (its last step over those
 * exposed), or the ratio.
 */
export function calculateBaselineValue(
	baseline: BaselineStats,
	metricType: CalculatorMetricType,
): number | null {
	if (baseline.number_of_samples === 0) return null;
	if (metricType === "mean_count" || metricType === "mean_sum_or_avg") {
		return baseline.sum / baseline.number_of_samples;
	}
	if (metricType === "funnel") {
		const steps = baseline.step_counts ?? [];
		if (steps.length === 0) return baseline.sum / baseline.number_of_samples;
		return (steps.at(-1) as number) / baseline.number_of_samples;
	}
	if (!baseline.denominator_sum) return null;
	return baseline.sum / baseline.denominator_sum;
}

/** Days to `sampleSize` at `exposureRatePerDay`, PostHog's `calculate_running_time_days`. */
export function calculateRunningTimeDays(
	sampleSize: number | null | undefined,
	exposureRatePerDay: number | null | undefined,
): number | null {
	if (!sampleSize || !exposureRatePerDay || exposureRatePerDay <= 0) return null;
	return Math.ceil(sampleSize / exposureRatePerDay);
}

// ---------------------------------------------------------------------------
// PostHog's frontend: `calculations.ts` and `runningTimeLogic.ts`.

/**
 * What the calculator sizes a metric as, PostHog's `getCalculatorMetricType`:
 * a funnel, a ratio, a retention, a mean summing a property, else a count.
 * Plovent's: a mean with a threshold is 1 or 0 for each exposed one, a
 * conversion, and its statistics read it as one (`experiment-results.ts`).
 */
export function calculatorMetricType(metric: {
	type?: unknown;
	source?: unknown;
	threshold?: unknown;
}): CalculatorMetricType {
	if (metric.type === "funnel") return "funnel";
	if (metric.type === "ratio") return "ratio";
	if (metric.type === "retention") return "retention";
	if (metric.threshold !== undefined && metric.threshold !== null) return "funnel";
	const math = (metric.source as { math?: unknown } | null | undefined)?.math;
	return math === "sum" ? "mean_sum_or_avg" : "mean_count";
}

/**
 * Whether the control's sums can size a ratio or a retention, PostHog's
 * `hasRequiredBaselineStats`: they need a denominator.
 */
export function hasRequiredBaselineStats(
	metricType: CalculatorMetricType,
	baseline: Pick<BaselineStats, "denominator_sum">,
): boolean {
	if (metricType === "ratio" || metricType === "retention") {
		return (baseline.denominator_sum ?? 0) > 0;
	}
	return true;
}

/** Everyone exposed so far, PostHog's `calculateCurrentExposures`. */
export function calculateCurrentExposures(
	results: {
		baseline: { number_of_samples: number };
		variant_results: readonly { number_of_samples: number }[];
	} | null,
): number | null {
	if (!results) return null;
	return (
		results.baseline.number_of_samples +
		results.variant_results.reduce((sum, variant) => sum + variant.number_of_samples, 0)
	);
}

const DAY_MS = 86_400_000;

/** Days since it started, fractional, PostHog's `calculateDaysElapsed`. */
export function calculateDaysElapsed(start: number | null, now: number): number | null {
	if (start === null) return null;
	return (now - start) / DAY_MS;
}

/**
 * Exposures a day so far, PostHog's `calculateExposureRate`: none before a
 * tenth of a day has passed, whose rate would say little.
 */
export function calculateExposureRate(
	currentExposures: number | null,
	daysElapsed: number | null,
): number | null {
	if (!currentExposures || !daysElapsed || daysElapsed < 0.1) return null;
	return currentExposures / daysElapsed;
}

/**
 * Days until the target, PostHog's `remainingDays`: under a day or a hundred
 * exposed, the whole run at the rate so far, as PostHog shows it then; past
 * the target, none.
 */
export function remainingDays(
	target: number | null,
	current: number | null,
	rate: number | null,
	daysElapsed: number | null,
): number | null {
	if (!target || target <= 0 || !rate || rate <= 0) return null;
	if (!daysElapsed || daysElapsed < 1 || !current || current < 100) {
		return Math.ceil(target / rate);
	}
	if (current >= target) return 0;
	return Math.ceil((target - current) / rate);
}

// ---------------------------------------------------------------------------
// Plovent's sizing.

/**
 * The factor a variant's sample is of σ²/d²: 2(z₁₋α/₂ + z_power)², the
 * two-sided fixed-horizon test's. 15.70 at α 0.05 and 80% power, which
 * PostHog rounds to 16.
 */
export function zFactor(alpha: number, power: number): number {
	return 2 * (normalQuantile(1 - alpha / 2) + normalQuantile(power)) ** 2;
}

/**
 * The sequential test's bound at `total` exposed in all: it calls a
 * difference significant once its square passes the bound times the
 * difference's variance — its confidence sequence's half-width squared over
 * that variance (`sequentialHalfwidth`, Waudby-Smith et al.'s eq. 9).
 */
export function sequentialBound(
	total: number,
	alpha: number,
	tuningParameter: number = DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
): number {
	return sequentialHalfwidth(total, total, tuningParameter, alpha) ** 2;
}

/** What a metric's control gives to size it by. */
export interface Baseline {
	metric_type: CalculatorMetricType;
	/** A conversion rate, a mean per exposed one, or a ratio. */
	value: number;
	/** Per exposed one; a conversion's is p(1 − p) whatever is given. */
	variance: number | null;
}

/** How an experiment is sized: the effect it should see, at what level and power, by which test. */
export interface Sizing {
	/** A percentage of the baseline, as PostHog's. */
	minimum_detectable_effect: number;
	alpha: number;
	power: number;
	/** The sequential test's tuning parameter, where the experiment's statistics are sequential. */
	sequential?: { tuning_parameter: number } | null;
}

/** A baseline's variance per exposed one: a conversion's p(1 − p), else as given or measured. */
function varianceOf(baseline: Baseline): number | null {
	if (baseline.metric_type === "funnel") {
		const p = baseline.value;
		return p > 0 && p < 1 ? p * (1 - p) : null;
	}
	return baseline.variance;
}

/**
 * The sequential test's sample a variant: the least n at which a true
 * difference `d` passes the bound with the power asked, √(2σ²/n)·(√bound(2n)
 * + z_power) ≤ d, found by bisection; the bound grows only as log n, so the
 * left side falls as n grows.
 */
function sequentialSample(
	variance: number,
	d: number,
	sizing: Sizing,
	tuningParameter: number,
): number {
	const zPower = normalQuantile(sizing.power);
	const enough = (n: number) =>
		Math.sqrt((2 * variance) / n) *
			(Math.sqrt(sequentialBound(2 * n, sizing.alpha, tuningParameter)) + zPower) <=
		d;
	let high = 2;
	while (!enough(high)) {
		if (high > 1e12) return Number.POSITIVE_INFINITY;
		high *= 2;
	}
	let low = high / 2;
	while (high - low > 1) {
		const middle = Math.floor((low + high) / 2);
		if (enough(middle)) high = middle;
		else low = middle;
	}
	return high;
}

/**
 * The sample each variant needs to see the effect it is sized for, or null
 * where the baseline gives nothing to size by: a conversion of none or all,
 * a mean of nothing, no variance. Never under what the statistics take: 50
 * exposed (`MINIMUM_EXPOSURES`), and a conversion's 5 that convert and 5
 * that do not, the normal approximation's.
 */
export function samplePerVariant(baseline: Baseline, sizing: Sizing): number | null {
	const d = (sizing.minimum_detectable_effect / 100) * baseline.value;
	const variance = varianceOf(baseline);
	if (!(Math.abs(d) > 0) || variance === null || !(variance > 0)) return null;
	const n = sizing.sequential
		? sequentialSample(variance, Math.abs(d), sizing, sizing.sequential.tuning_parameter)
		: Math.ceil((zFactor(sizing.alpha, sizing.power) * variance) / d ** 2);
	if (!Number.isFinite(n)) return null;
	let least = MINIMUM_EXPOSURES;
	if (baseline.metric_type === "funnel") {
		const p = baseline.value;
		least = Math.max(
			least,
			Math.ceil(MINIMUM_CONVERSIONS / p),
			Math.ceil(MINIMUM_CONVERSIONS / (1 - p)),
		);
	}
	return Math.max(n, least);
}

/** The split: the share of eligible people it enrolls, and each variant's share of them. */
export interface Allocation {
	/** 0 to 100. */
	rollout_percentage: number;
	/** In any units: `[50, 50]`, `[34, 33, 33]`. */
	weights: readonly number[];
}

/** Exposures a day of the variant with the smallest share, at `perDay` eligible a day: null without any. */
export function slowestArmPerDay(perDay: number | null, allocation: Allocation): number | null {
	const total = allocation.weights.reduce((sum, weight) => sum + weight, 0);
	if (perDay === null || !(total > 0) || allocation.weights.length === 0) return null;
	const smallest = Math.min(...allocation.weights) / total;
	const rate = perDay * (allocation.rollout_percentage / 100) * smallest;
	return rate > 0 ? rate : null;
}

/**
 * Whole days until every variant has `perVariant` exposed, at `perDay`
 * eligible a day, the slowest variant at its share; null without traffic.
 */
export function daysToSample(
	perVariant: number | null,
	perDay: number | null,
	allocation: Allocation,
): number | null {
	const rate = slowestArmPerDay(perDay, allocation);
	if (perVariant === null || rate === null) return null;
	return Math.ceil(perVariant / rate);
}

/**
 * Whole days until a flag's rollout at `percentage` has `minExposures` on
 * each side, those it serves and those it misses, its guardrails' bar; null
 * at 0% or 100%, where one side is empty, or without traffic.
 */
export function rolloutDays(
	minExposures: number,
	perDay: number | null,
	percentage: number,
): number | null {
	const share = Math.min(percentage, 100 - percentage) / 100;
	if (perDay === null || !(perDay > 0) || !(share > 0)) return null;
	return Math.ceil(minExposures / (perDay * share));
}

/** A guardrail's metric, as `detectableShift` sizes what its test can see. */
export interface Shift {
	/** The control's mean and variance per exposed one. */
	mean: number;
	variance: number;
	/** Exposed on each side. */
	treated: number;
	control: number;
	alpha: number;
	tuning_parameter?: number;
	/** The way it must move to breach: against its goal. */
	way: "up" | "down";
	/** How its lift is taken: a share of the control's mean, or an amount per exposed one. */
	difference: "relative" | "absolute";
	/**
	 * What each exposed one's value is: 1 or 0, its spread p(1 − p) wherever it
	 * moves; a count, each person a rise makes count once more adding d(1 − d)
	 * of spread, as a change that makes some people throw does; or any other
	 * mean, its spread the control's.
	 */
	shape: "proportion" | "count" | "mean";
}

/**
 * The smallest move the sequential test calls significant at these sizes —
 * how far a guardrail can see: the least shift whose square passes the
 * test's bound times the lift's variance (PostHog's `calculate_variance_pooled`)
 * with the treated side moved by it, found by bisection. Over a clean control
 * a count's rise is bound / (treated + bound): that share of those treated
 * throwing, where none of the control does. Null where no shift would do, or
 * the control gives nothing to size a relative one by.
 */
export function detectableShift(shift: Shift): number | null {
	const { mean, treated, control, way, difference, shape } = shift;
	const variance = Math.max(shift.variance, 0);
	if (!(treated > 0) || !(control > 0)) return null;
	if (difference === "relative" && !(mean > 0)) return null;
	const bound = sequentialBound(
		treated + control,
		shift.alpha,
		shift.tuning_parameter ?? DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
	);
	const sign = way === "up" ? 1 : -1;
	/** The treated side's mean, moved by `size`, a share of the mean or an amount. */
	const moved = (size: number) => mean + sign * (difference === "relative" ? size * mean : size);
	const spreadOf = (at: number) => {
		if (shape === "proportion") return Math.max(at * (1 - at), 0);
		if (shape === "count" && at > mean) {
			const rise = Math.min(at - mean, 1);
			return variance + rise * (1 - rise);
		}
		return variance;
	};
	const breaches = (size: number) => {
		const at = moved(size);
		const spread = spreadOf(at);
		const lift =
			difference === "relative"
				? spread / (treated * mean ** 2) + (at ** 2 * variance) / (control * mean ** 4)
				: spread / treated + variance / control;
		return size ** 2 > bound * lift;
	};
	// As far as the value can move: a share falls to nothing, rises to 1; anything else rises freely.
	let top: number;
	if (way === "down") top = difference === "relative" ? 1 : Math.max(mean, 0);
	else if (shape === "proportion") top = difference === "relative" ? 1 / mean - 1 : 1 - mean;
	else
		top =
			difference === "relative" ? 1000 : Math.max(1, 100 * (Math.abs(mean) + Math.sqrt(variance)));
	if (!(top > 0) || !breaches(top)) return null;
	let low = 0;
	let high = top;
	for (let i = 0; i < 80; i++) {
		const middle = (low + high) / 2;
		if (breaches(middle)) high = middle;
		else low = middle;
	}
	return high;
}
