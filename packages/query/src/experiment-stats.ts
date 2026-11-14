/**
 * Experiments' statistics: PostHog's `products/experiments/stats` at
 * `6e7cc9f`, ported. Every result is a closed form of a variant's sums —
 * its samples, the sum of its values and of their squares, and for a ratio
 * its denominator's — so nothing here is random:
 *
 * - **Bayesian**, PostHog's default: a Gaussian posterior for the lift, from
 *   a flat prior unless one is given; the chance the test variant beats the
 *   baseline, and a credible interval (`bayesian/`).
 * - **Frequentist:** Welch's two-sided t-test, or the always-valid
 *   sequential test of Waudby-Smith et al. (`frequentist/`).
 * - **CUPED:** each variant's mean adjusted by its pre-exposure covariate
 *   (`shared/cuped.py`).
 * - **Sample ratio mismatch:** Pearson's chi-square test of the exposures
 *   against the split (`experiment_exposures_query_runner.py`).
 *
 * A lift is relative, `(μ_T − μ_C) / μ_C`, unless asked absolute. Where
 * PostHog raises a `StatisticError` this throws one, including where Python
 * would raise dividing by zero and JavaScript would not.
 */

import {
	chiSquareSf,
	logGamma,
	normalCdf,
	normalQuantile,
	studentTCdf,
	studentTQuantile,
} from "./distributions.ts";

export class StatisticError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StatisticError";
	}
}

/** Raised for sums no sample could have: PostHog's `InvalidStatisticError`. */
export class InvalidStatisticError extends StatisticError {
	constructor(message: string) {
		super(message);
		this.name = "InvalidStatisticError";
	}
}

/** A continuous metric's sufficient statistics: PostHog's `SampleMeanStatistic`. */
export interface SampleMean {
	kind: "mean";
	n: number;
	sum: number;
	sum_squares: number;
}

/** A conversion's: PostHog's `ProportionStatistic`. */
export interface Proportion {
	kind: "proportion";
	n: number;
	sum: number;
}

/** A ratio's, whose variance is the delta method's: PostHog's `RatioStatistic`. */
export interface Ratio {
	kind: "ratio";
	n: number;
	m: SampleMean | Proportion;
	d: SampleMean | Proportion;
	m_d_sum_of_products: number;
}

export type Statistic = SampleMean | Proportion | Ratio;

export function sampleMean(n: number, sum: number, sumSquares: number): SampleMean {
	if (n <= 0) throw new InvalidStatisticError("Sample size must be positive");
	if (n === 1 && sumSquares < sum * sum) {
		throw new InvalidStatisticError("sum_squares must be >= sum^2 for single observation");
	}
	if (n > 1 && sumSquares < (sum * sum) / n) {
		throw new InvalidStatisticError("sum_squares incompatible with sum and n");
	}
	return { kind: "mean", n, sum, sum_squares: sumSquares };
}

export function proportion(n: number, sum: number): Proportion {
	if (n <= 0) throw new InvalidStatisticError("Sample size must be positive");
	if (sum < 0) throw new InvalidStatisticError("Number of successes cannot be negative");
	if (sum > n) throw new InvalidStatisticError("Number of successes cannot exceed sample size");
	return { kind: "proportion", n, sum };
}

export function ratio(
	n: number,
	m: SampleMean | Proportion,
	d: SampleMean | Proportion,
	sumOfProducts: number,
): Ratio {
	if (n <= 0) throw new InvalidStatisticError("Sample size must be positive");
	if (m.n !== n || d.n !== n) {
		throw new InvalidStatisticError("All statistics must have same sample size");
	}
	if (Math.abs(meanOf(d)) < 1e-10) {
		throw new InvalidStatisticError("Denominator mean cannot be zero for ratio calculation");
	}
	return { kind: "ratio", n, m, d, m_d_sum_of_products: sumOfProducts };
}

/** The ratio's covariance of numerator and denominator. */
function covarianceOf(stat: Ratio): number {
	if (stat.n === 1) return 0;
	return (stat.m_d_sum_of_products - (stat.m.sum * stat.d.sum) / stat.n) / (stat.n - 1);
}

/** A statistic's mean: the sample mean, the proportion, or the ratio Σm / Σd. */
export function meanOf(stat: Statistic): number {
	if (stat.kind === "ratio") return stat.m.sum / stat.d.sum;
	return stat.sum / stat.n;
}

/** Its variance per unit: s² with Bessel's correction, p(1 − p), or the delta method's. */
export function varianceOf(stat: Statistic): number {
	if (stat.kind === "mean") {
		if (stat.n === 1) return 0;
		return (stat.sum_squares - (stat.sum * stat.sum) / stat.n) / (stat.n - 1);
	}
	if (stat.kind === "proportion") {
		const p = stat.sum / stat.n;
		return p * (1 - p);
	}
	const mMean = meanOf(stat.m);
	const dMean = meanOf(stat.d);
	return (
		varianceOf(stat.m) / dMean ** 2 +
		(mMean ** 2 * varianceOf(stat.d)) / dMean ** 4 -
		(2 * mMean * covarianceOf(stat)) / dMean ** 3
	);
}

/** Its standard error: √(variance / n). */
export function standardErrorOf(stat: Statistic): number {
	return Math.sqrt(varianceOf(stat) / stat.n);
}

/** What `validate_statistic_inputs` finds wrong with a statistic. */
function problemsOf(stat: Statistic): string[] {
	const problems: string[] = [];
	const mean = meanOf(stat);
	const variance = varianceOf(stat);
	if (stat.n <= 0) problems.push("Sample size must be positive");
	if (!Number.isFinite(mean)) problems.push("Mean must be finite");
	if (!Number.isFinite(variance) || variance < 0) {
		problems.push("Variance must be finite and non-negative");
	}
	if (stat.kind === "mean") {
		if (stat.n > 1 && stat.sum_squares < (stat.sum * stat.sum) / stat.n - 1e-10) {
			problems.push("sum_squares violates mathematical constraint");
		}
		if (Math.abs(stat.sum) > 1e15) {
			problems.push("Sum value extremely large - potential overflow risk");
		}
		if (stat.sum_squares > 1e30) {
			problems.push("Sum of squares extremely large - potential overflow risk");
		}
	}
	if (stat.kind === "proportion") {
		if (stat.sum > stat.n) problems.push("Number of successes cannot exceed sample size");
		if (stat.sum < 0) problems.push("Number of successes cannot be negative");
		const p = stat.sum / stat.n;
		if (p < 1e-10 || p > 1 - 1e-10) {
			problems.push("Proportion extremely close to 0 or 1 - statistical tests may be unreliable");
		}
	}
	return problems;
}

/** PostHog's `validate_test_inputs`, which its Bayesian test runs first. */
export function validateTestInputs(treatment: Statistic, control: Statistic): void {
	const treatmentProblems = problemsOf(treatment);
	if (treatmentProblems.length > 0) {
		throw new StatisticError(
			`Treatment statistic validation failed: ${treatmentProblems.join("; ")}`,
		);
	}
	const controlProblems = problemsOf(control);
	if (controlProblems.length > 0) {
		throw new StatisticError(`Control statistic validation failed: ${controlProblems.join("; ")}`);
	}
	if (treatment.kind !== control.kind) {
		throw new StatisticError("Treatment and control statistics must be the same type");
	}
}

export type DifferenceType = "relative" | "absolute";

// ---------------------------------------------------------------------------
// Bayesian

/** A Gaussian prior on the lift; improper, so flat, unless `proper`. */
export interface GaussianPrior {
	mean: number;
	variance: number;
	proper: boolean;
}

export interface BayesianConfig {
	ci_level: number;
	/** Whether lower is better: the chance to win is then P(lift < 0). */
	inverse: boolean;
	difference_type: DifferenceType;
	prior: GaussianPrior;
}

export const BAYESIAN_DEFAULTS: BayesianConfig = {
	ci_level: 0.95,
	inverse: false,
	difference_type: "relative",
	prior: { mean: 0, variance: 1, proper: false },
};

export interface BayesianResult {
	/** The posterior's mean: the lift. */
	effect_size: number;
	credible_interval: [number, number];
	/** P(the test variant beats the baseline | the data). */
	chance_to_win: number;
	posterior_variance: number;
	/** Whether the chance is past the level either way: PostHog's `is_decisive`. */
	is_decisive: boolean;
}

/** The lift and its variance: PostHog's `calculate_effect_size_and_variance`. */
export function effectSizeAndVariance(
	treatment: Statistic,
	control: Statistic,
	differenceType: DifferenceType,
	unadjustedMean?: number,
): [number, number] {
	const treatmentMean = meanOf(treatment);
	const controlMean = meanOf(control);
	const treatmentVariance = varianceOf(treatment);
	const controlVariance = varianceOf(control);
	if (differenceType === "absolute") {
		return [
			treatmentMean - controlMean,
			treatmentVariance / treatment.n + controlVariance / control.n,
		];
	}
	const denominator = unadjustedMean ?? controlMean;
	if (denominator <= 0) {
		throw new StatisticError("Control mean must be positive for relative difference calculation");
	}
	return [
		(treatmentMean - controlMean) / denominator,
		varianceOfRatios(
			treatmentMean,
			treatmentVariance / treatment.n,
			denominator,
			controlVariance / control.n,
			0,
		),
	];
}

/** The delta method's variance of M / D. */
export function varianceOfRatios(
	meanNumerator: number,
	varianceNumerator: number,
	meanDenominator: number,
	varianceDenominator: number,
	covariance: number,
): number {
	if (Math.abs(meanDenominator) < 1e-10) {
		throw new StatisticError("Denominator mean cannot be zero for ratio variance calculation");
	}
	return (
		varianceNumerator / meanDenominator ** 2 +
		(meanNumerator ** 2 * varianceDenominator) / meanDenominator ** 4 -
		(2 * meanNumerator * covariance) / meanDenominator ** 3
	);
}

/** The Gaussian posterior's mean and variance: PostHog's `calculate_posterior`. */
export function posteriorOf(
	effect: number,
	effectVariance: number,
	prior: GaussianPrior,
): [number, number] {
	if (effectVariance <= 0) throw new StatisticError("Effect variance must be positive");
	const dataPrecision = 1 / effectVariance;
	const priorPrecision = prior.proper ? 1 / prior.variance : 0;
	const posteriorPrecision = priorPrecision + dataPrecision;
	if (posteriorPrecision <= 0) throw new StatisticError("Posterior precision must be positive");
	const posteriorMean = prior.proper
		? (priorPrecision * prior.mean + dataPrecision * effect) / posteriorPrecision
		: effect;
	return [posteriorMean, 1 / posteriorPrecision];
}

/** P(lift > 0), or P(lift < 0) inverse: SciPy's `norm.sf(0, mean, std)`, `norm.cdf(0, …)`. */
export function chanceToWin(mean: number, std: number, inverse = false): number {
	if (std <= 0) throw new StatisticError("Posterior standard deviation must be positive");
	return inverse ? normalCdf(-mean / std) : normalCdf(mean / std);
}

/** The central interval holding 1 − alpha of the posterior: SciPy's `norm.ppf`. */
export function credibleInterval(mean: number, std: number, alpha = 0.05): [number, number] {
	if (!(alpha > 0 && alpha < 1)) throw new StatisticError("Alpha must be between 0 and 1");
	if (std <= 0) throw new StatisticError("Posterior standard deviation must be positive");
	return [normalQuantile(alpha / 2) * std + mean, normalQuantile(1 - alpha / 2) * std + mean];
}

/** PostHog's `BayesianMethod.run_test`: the Gaussian test, after the proportion test's checks. */
export function bayesianTest(
	treatment: Statistic,
	control: Statistic,
	config: BayesianConfig = BAYESIAN_DEFAULTS,
	unadjustedMean?: number,
): BayesianResult {
	if (!(config.ci_level > 0 && config.ci_level < 1)) {
		throw new StatisticError("ci_level must be between 0 and 1");
	}
	if (config.prior.variance <= 0) throw new StatisticError("Prior variance must be positive");
	if (treatment.kind !== control.kind) {
		throw new StatisticError("Treatment and control statistics must be the same type");
	}
	if (treatment.kind === "proportion" && control.kind === "proportion") {
		// The normal approximation to the binomial: 5 successes and 5 failures each.
		for (const [name, stat] of [
			["treatment", treatment],
			["control", control],
		] as const) {
			if (stat.sum < 5) {
				throw new StatisticError(
					`Normal approximation invalid: ${name} has only ${stat.sum} successes (need ≥5). Consider using exact binomial methods.`,
				);
			}
			if (stat.n - stat.sum < 5) {
				throw new StatisticError(
					`Normal approximation invalid: ${name} has only ${stat.n - stat.sum} failures (need ≥5). Consider using exact binomial methods.`,
				);
			}
		}
	}
	validateTestInputs(treatment, control);
	const [effect, effectVariance] = effectSizeAndVariance(
		treatment,
		control,
		config.difference_type,
		unadjustedMean,
	);
	const [posteriorMean, posteriorVariance] = posteriorOf(effect, effectVariance, config.prior);
	const posteriorStd = Math.sqrt(posteriorVariance);
	const chance = chanceToWin(posteriorMean, posteriorStd, config.inverse);
	return {
		effect_size: posteriorMean,
		credible_interval: credibleInterval(posteriorMean, posteriorStd, 1 - config.ci_level),
		chance_to_win: chance,
		posterior_variance: posteriorVariance,
		is_decisive: chance > config.ci_level || chance < 1 - config.ci_level,
	};
}

// ---------------------------------------------------------------------------
// Frequentist

export interface FrequentistConfig {
	alpha: number;
	difference_type: DifferenceType;
	sequential: boolean;
	/** The sequential test's N: where its interval is narrowest. */
	tuning_parameter: number;
}

export const DEFAULT_SEQUENTIAL_TUNING_PARAMETER = 5000;

export const FREQUENTIST_DEFAULTS: FrequentistConfig = {
	alpha: 0.05,
	difference_type: "relative",
	sequential: false,
	tuning_parameter: DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
};

export interface FrequentistResult {
	point_estimate: number;
	confidence_interval: [number, number];
	p_value: number;
	/** The t statistic; NaN for the sequential test, which has none. */
	test_statistic: number;
	degrees_of_freedom: number;
	is_significant: boolean;
	test_type: "two_sided" | "sequential_two_sided";
}

/** The lift: PostHog's `calculate_point_estimate`. */
export function pointEstimate(
	treatment: Statistic,
	control: Statistic,
	differenceType: DifferenceType,
	unadjustedMean?: number,
): number {
	const treatmentMean = meanOf(treatment);
	const controlMean = meanOf(control);
	if (differenceType === "absolute") return treatmentMean - controlMean;
	const denominator = unadjustedMean ?? controlMean;
	if (Math.abs(denominator) < 1e-10) {
		throw new StatisticError("Control mean cannot be zero for relative difference calculation");
	}
	return (treatmentMean - controlMean) / denominator;
}

/** The lift's variance: PostHog's `calculate_variance_pooled`. */
export function pooledVariance(
	treatment: Statistic,
	control: Statistic,
	differenceType: DifferenceType,
	unadjustedMean?: number,
): number {
	const treatmentVariance = varianceOf(treatment);
	const controlVariance = varianceOf(control);
	if (differenceType === "absolute") {
		return treatmentVariance / treatment.n + controlVariance / control.n;
	}
	const treatmentMean = meanOf(treatment);
	const denominator = unadjustedMean ?? meanOf(control);
	if (Math.abs(denominator) < 1e-10) {
		throw new StatisticError("Control mean cannot be zero for relative variance calculation");
	}
	return (
		treatmentVariance / (treatment.n * denominator ** 2) +
		(treatmentMean ** 2 * controlVariance) / (control.n * denominator ** 4)
	);
}

/** Welch–Satterthwaite's degrees of freedom, from the raw variances. */
export function welchDegreesOfFreedom(treatment: Statistic, control: Statistic): number {
	if (Math.min(treatment.n, control.n) < 2) {
		throw new StatisticError("Welch-Satterthwaite requires n ≥ 2 per group.");
	}
	const v1 = varianceOf(treatment) / treatment.n;
	const v2 = varianceOf(control) / control.n;
	const denominator = v1 ** 2 / (treatment.n - 1) + v2 ** 2 / (control.n - 1);
	// Python raises dividing by zero; so does PostHog's test, through it.
	if (denominator === 0) throw new StatisticError("float division by zero");
	return (v1 + v2) ** 2 / denominator;
}

/** PostHog's `sequential_rho`: the mixing parameter for tuning parameter N (eq. 161). */
export function sequentialRho(alpha: number, tuningParameter: number): number {
	if (!(alpha > 0 && alpha < 1)) throw new StatisticError("Alpha must be between 0 and 1");
	if (tuningParameter <= 0) {
		throw new StatisticError("Sequential tuning parameter must be positive");
	}
	const logAlpha = Math.log(alpha);
	return Math.sqrt((-2 * logAlpha + Math.log(-2 * logAlpha + 1)) / tuningParameter);
}

/** The always-valid confidence sequence's half-width (eq. 9), `s2` per observation. */
export function sequentialHalfwidth(
	s2: number,
	n: number,
	tuningParameter: number,
	alpha: number,
	rho = sequentialRho(alpha, tuningParameter),
): number {
	if (s2 <= 0) throw new StatisticError("s2 must be positive");
	if (n < 1) throw new StatisticError("Sample size must be at least 1");
	const nRhoSqP1 = n * rho ** 2 + 1;
	return (
		Math.sqrt(s2) *
		Math.sqrt((2 * nRhoSqP1 * Math.log(Math.sqrt(nRhoSqP1) / alpha)) / (n * rho) ** 2)
	);
}

/** The always-valid two-sided p-value (eq. 155): 1 until the evidence builds. */
export function sequentialPValue(
	estimate: number,
	variance: number,
	n: number,
	rho: number,
): number {
	if (variance <= 0) throw new StatisticError("Pooled variance must be positive");
	if (n < 1) throw new StatisticError("Sample size must be at least 1");
	const tSquared = (estimate ** 2 * n) / variance;
	const nRhoSqP1 = n * rho ** 2 + 1;
	const logEvalue = (rho ** 2 * tSquared) / (2 * nRhoSqP1) - 0.5 * Math.log(nRhoSqP1);
	if (logEvalue <= 0) return 1;
	return Math.min(Math.exp(-logEvalue), 1);
}

/** PostHog's `FrequentistMethod.run_test`: Welch's t-test, or the sequential test. */
export function frequentistTest(
	treatment: Statistic,
	control: Statistic,
	config: FrequentistConfig = FREQUENTIST_DEFAULTS,
	unadjustedMean?: number,
): FrequentistResult {
	const { alpha } = config;
	if (!(alpha > 0 && alpha < 1)) throw new StatisticError("Alpha must be between 0 and 1");
	if (config.sequential && config.tuning_parameter <= 0) {
		throw new StatisticError("Sequential tuning parameter must be positive");
	}
	const rho = config.sequential ? sequentialRho(alpha, config.tuning_parameter) : 0;
	for (const [name, stat] of [
		["Treatment", treatment],
		["Control", control],
	] as const) {
		if (stat.n < 5) {
			throw new StatisticError(`${name} sample size (${stat.n}) below minimum (5)`);
		}
	}
	const estimate = pointEstimate(treatment, control, config.difference_type, unadjustedMean);
	const variance = pooledVariance(treatment, control, config.difference_type, unadjustedMean);
	if (config.sequential) {
		const n = treatment.n + control.n;
		const pValue = sequentialPValue(estimate, variance, n, rho);
		const halfwidth = sequentialHalfwidth(variance * n, n, config.tuning_parameter, alpha, rho);
		return {
			point_estimate: estimate,
			confidence_interval: [estimate - halfwidth, estimate + halfwidth],
			p_value: pValue,
			test_statistic: Number.NaN,
			degrees_of_freedom: Number.NaN,
			is_significant: pValue < alpha,
			test_type: "sequential_two_sided",
		};
	}
	const df = welchDegreesOfFreedom(treatment, control);
	if (variance <= 0) throw new StatisticError("Pooled variance must be positive");
	const standardError = Math.sqrt(variance);
	const t = estimate / standardError;
	const pValue = 2 * (1 - studentTCdf(Math.abs(t), df));
	const margin = studentTQuantile(1 - alpha / 2, df) * standardError;
	return {
		point_estimate: estimate,
		confidence_interval: [estimate - margin, estimate + margin],
		p_value: pValue,
		test_statistic: t,
		degrees_of_freedom: df,
		is_significant: pValue < alpha,
		test_type: "two_sided",
	};
}

// ---------------------------------------------------------------------------
// CUPED

/** Below this a variance is none: PostHog's `VARIANCE_FLOOR`. */
export const VARIANCE_FLOOR = 1e-10;

/** A group's pre-exposure covariate: its sums, and Σ(post × pre). */
export interface CupedCovariate {
	pre: SampleMean;
	sum_of_cross_products: number;
}

export interface CupedResult {
	treatment_adjusted: SampleMean;
	control_adjusted: SampleMean;
	theta: number;
	treatment_unadjusted_mean: number;
	control_unadjusted_mean: number;
	variance_reduction_treatment: number;
	variance_reduction_control: number;
}

/** Cov(post, pre), with Bessel's correction. */
export function cupedCovariance(
	n: number,
	postSum: number,
	preSum: number,
	sumOfCrossProducts: number,
): number {
	if (n <= 1) return 0;
	return (sumOfCrossProducts - (postSum * preSum) / n) / (n - 1);
}

/** θ = Cov(post, pre) / Var(pre), both groups pooled; 0 without pre-exposure variance. */
export function cupedTheta(
	treatmentPost: SampleMean | Proportion,
	controlPost: SampleMean | Proportion,
	treatmentCovariate: CupedCovariate,
	controlCovariate: CupedCovariate,
): number {
	const n = treatmentPost.n + controlPost.n;
	if (n <= 1) return 0;
	const crossSum =
		treatmentCovariate.sum_of_cross_products + controlCovariate.sum_of_cross_products;
	const postSum = treatmentPost.sum + controlPost.sum;
	const preSum = treatmentCovariate.pre.sum + controlCovariate.pre.sum;
	const preSquares = treatmentCovariate.pre.sum_squares + controlCovariate.pre.sum_squares;
	const preVariance = (preSquares - preSum ** 2 / n) / (n - 1);
	if (preVariance < VARIANCE_FLOOR) return 0;
	return (crossSum - (postSum * preSum) / n) / (n - 1) / preVariance;
}

/** One group, adjusted by θ: its mean less θ × its pre-exposure mean, its variance reduced. */
export function cupedAdjustGroup(
	post: SampleMean | Proportion,
	covariate: CupedCovariate,
	theta: number,
): [SampleMean, number] {
	const { n } = post;
	const postMean = meanOf(post);
	const postVariance = varianceOf(post);
	const covariance = cupedCovariance(
		n,
		post.sum,
		covariate.pre.sum,
		covariate.sum_of_cross_products,
	);
	const adjustedMean = postMean - theta * meanOf(covariate.pre);
	const adjustedVariance = Math.max(
		postVariance + theta ** 2 * varianceOf(covariate.pre) - 2 * theta * covariance,
		VARIANCE_FLOOR,
	);
	const reduction = postVariance > VARIANCE_FLOOR ? 1 - adjustedVariance / postVariance : 0;
	const sum = adjustedMean * n;
	const sumSquares = n > 1 ? adjustedVariance * (n - 1) + sum ** 2 / n : sum ** 2;
	return [sampleMean(n, sum, sumSquares), reduction];
}

/** PostHog's `cuped_adjust`: both groups adjusted by the pooled θ. */
export function cupedAdjust(
	treatmentPost: SampleMean | Proportion,
	controlPost: SampleMean | Proportion,
	treatmentCovariate: CupedCovariate,
	controlCovariate: CupedCovariate,
): CupedResult {
	if (treatmentPost.kind !== controlPost.kind) {
		throw new StatisticError("Treatment and control post-statistics must be the same type");
	}
	if (treatmentPost.n !== treatmentCovariate.pre.n) {
		throw new StatisticError(
			`Treatment post n (${treatmentPost.n}) does not match pre n (${treatmentCovariate.pre.n})`,
		);
	}
	if (controlPost.n !== controlCovariate.pre.n) {
		throw new StatisticError(
			`Control post n (${controlPost.n}) does not match pre n (${controlCovariate.pre.n})`,
		);
	}
	const theta = cupedTheta(treatmentPost, controlPost, treatmentCovariate, controlCovariate);
	const [treatmentAdjusted, treatmentReduction] = cupedAdjustGroup(
		treatmentPost,
		treatmentCovariate,
		theta,
	);
	const [controlAdjusted, controlReduction] = cupedAdjustGroup(
		controlPost,
		controlCovariate,
		theta,
	);
	return {
		treatment_adjusted: treatmentAdjusted,
		control_adjusted: controlAdjusted,
		theta,
		treatment_unadjusted_mean: meanOf(treatmentPost),
		control_unadjusted_mean: meanOf(controlPost),
		variance_reduction_treatment: theta === 0 ? 0 : treatmentReduction,
		variance_reduction_control: theta === 0 ? 0 : controlReduction,
	};
}

// ---------------------------------------------------------------------------
// Sample ratio mismatch

/** Fewer exposures than this, and no mismatch is tested: PostHog's `SRM_MINIMUM_SAMPLE_SIZE`. */
export const SRM_MINIMUM_SAMPLE_SIZE = 100;

export interface SampleRatioMismatch {
	/** The exposures each variant should have had, by its share of the split. */
	expected: Record<string, number>;
	p_value: number;
}

/**
 * Pearson's chi-square test of the exposures against the split: each
 * variant's share is its percentage of those above 0, and a variant with none
 * is left out. Null below 100 exposures, or with fewer than two variants.
 *
 * Plovent's: `drawn`, where a sampled project's exposures stand for more
 * than were kept, is each variant's exposures as draws (`effectiveSamples`,
 * `experiment-results.ts`), which the test is of, and its 100; `expected`
 * is still of `observed`, the people they stand for.
 */
export function sampleRatioMismatch(
	observed: Readonly<Record<string, number>>,
	percentages: Readonly<Record<string, number>>,
	drawn: Readonly<Record<string, number>> = observed,
): SampleRatioMismatch | null {
	return stratifiedSampleRatioMismatch([{ observed, percentages, drawn }]);
}

/**
 * Plovent's: a stretch of a run in which the same variants were live, and
 * what it counted (API.md §5.45). Whoever first came to the flag in it is
 * its, and is split by its live variants' shares, `percentages`, a variant
 * with none not live; one whose variant was not live then is none of it.
 */
export interface SplitStratum {
	/** Each live variant's exposed, of those who first came in the stretch. */
	observed: Readonly<Record<string, number>>;
	/** Its live variants' shares; a variant with none was not live. */
	percentages: Readonly<Record<string, number>>;
	/** Of a sampled project, `observed` as draws (`sampleRatioMismatch`'s). */
	drawn?: Readonly<Record<string, number>>;
}

/** A stretch's live variants, in its shares' order, and each one's share of them, to 1. */
function sharesOf(percentages: Readonly<Record<string, number>>) {
	const keys = Object.keys(percentages).filter((key) => (percentages[key] ?? 0) > 0);
	const total = keys.reduce((sum, key) => sum + (percentages[key] ?? 0), 0);
	return { keys, share: (key: string) => (percentages[key] ?? 0) / total };
}

/**
 * Pearson's test of the split, `sampleRatioMismatch`'s, of a run whose live
 * variants changed (a variant cut, then restored): each variant's expected
 * is its share of each stretch's counted, summed over the stretches, and its
 * observed theirs summed, so a variant cut for a while is expected to be
 * short by as many as its stretch gave the rest. One stretch is
 * `sampleRatioMismatch` itself, to the bit.
 *
 * Under a sound split each stretch's counts are a multinomial of its own
 * shares, and the sum's covariance is the pooled multinomial's less
 * Σ nₖ (pₖ − p̄)(pₖ − p̄)ᵀ, which is positive semi-definite: the statistic,
 * the pooled multinomial's quadratic form, is then at most the chi-square
 * it is read against, so the test keeps its level, conservative by as much
 * as the stretches' splits differ. Null below 100 counted, or with fewer
 * than two variants expected any.
 */
export function stratifiedSampleRatioMismatch(
	strata: readonly SplitStratum[],
): SampleRatioMismatch | null {
	const keys: string[] = [];
	const expected = new Map<string, number>();
	const shown = new Map<string, number>();
	const counted = new Map<string, number>();
	let total = 0;
	for (const stratum of strata) {
		const { keys: live, share } = sharesOf(stratum.percentages);
		const drawn = stratum.drawn ?? stratum.observed;
		const of = (counts: Readonly<Record<string, number>>) =>
			live.reduce((sum, key) => sum + (counts[key] ?? 0), 0);
		const drawnTotal = of(drawn);
		const observedTotal = drawn === stratum.observed ? drawnTotal : of(stratum.observed);
		total += drawnTotal;
		for (const key of live) {
			if (!expected.has(key)) {
				keys.push(key);
				expected.set(key, 0);
				shown.set(key, 0);
				counted.set(key, 0);
			}
			expected.set(key, (expected.get(key) as number) + share(key) * drawnTotal);
			shown.set(key, (shown.get(key) as number) + share(key) * observedTotal);
			counted.set(key, (counted.get(key) as number) + (drawn[key] ?? 0));
		}
	}
	// A variant live only in stretches no one came in is expected none: none of the test.
	const tested = keys.filter((key) => (expected.get(key) as number) > 0);
	if (tested.length < 2 || total < SRM_MINIMUM_SAMPLE_SIZE) return null;
	let chiSquare = 0;
	for (const key of tested) {
		const e = expected.get(key) as number;
		chiSquare += ((counted.get(key) as number) - e) ** 2 / e;
	}
	return {
		expected: Object.fromEntries(tested.map((key) => [key, shown.get(key) as number])),
		p_value: chiSquareSf(chiSquare, tested.length - 1),
	};
}

/**
 * The prior's weight, in units, of the sequential mismatch test's
 * alternative, per variant: a Dirichlet centred on the split, as Lindon and
 * Malek's (2022) is. Smaller sees a gross mismatch sooner; larger, a slight one.
 */
export const SEQUENTIAL_SRM_CONCENTRATION = 100;

/**
 * Plovent's: an always-valid test of the exposures against the split, read
 * as often as one likes without the false alarms Pearson's test gives when
 * read again and again (Lindon and Malek, "Anytime-valid inference for
 * multinomial count data", NeurIPS 2022, the test Optimizely's sequential
 * SRM is). Its p-value is one over the Bayes factor of a Dirichlet-
 * multinomial, centred on the split, against the split itself: a
 * nonnegative martingale under the split, so by Ville's inequality the
 * chance it ever falls under α, at any count, is at most α. Shares and
 * leaving out are as `sampleRatioMismatch`'s: a variant with no share is
 * none of it; null below 100 counted, or with fewer than two variants.
 */
export function sequentialSampleRatioMismatch(
	counts: Readonly<Record<string, number>>,
	percentages: Readonly<Record<string, number>>,
	concentration = SEQUENTIAL_SRM_CONCENTRATION,
): { expected: Record<string, number>; p_value: number } | null {
	return stratifiedSequentialSampleRatioMismatch(
		[{ observed: counts, percentages }],
		concentration,
	);
}

/**
 * Plovent's: `sequentialSampleRatioMismatch` of a run whose live variants
 * changed, each stretch (`SplitStratum`, its `drawn` or else `observed`, in
 * whole units) its own Dirichlet-multinomial against its own shares, the
 * Bayes factors multiplied. Each one counted is a draw whose shares under a
 * sound split are fixed before it is drawn, by the stretch they first came
 * in, which their variant does not decide; a draw multiplies the product by
 * its stretch's mixture's chance of it over its shares' chance, whose
 * expectation under the split is 1, however the stretches' draws
 * interleave, a stretch's late ones included. So the product is a
 * nonnegative martingale under the split, and Ville's inequality holds of
 * it as of one stretch's: p = 1/BF falls under α at some check with chance
 * at most α. A stretch with one live variant draws nothing uncertain and
 * leaves the product as it was. One stretch is
 * `sequentialSampleRatioMismatch` itself, to the bit; null below 100
 * counted, or with fewer than two variants live in any stretch.
 */
export function stratifiedSequentialSampleRatioMismatch(
	strata: readonly SplitStratum[],
	concentration = SEQUENTIAL_SRM_CONCENTRATION,
): { expected: Record<string, number>; p_value: number } | null {
	const expected = new Map<string, number>();
	let total = 0;
	let logFactor = 0;
	let tested = false;
	for (const stratum of strata) {
		const { keys, share } = sharesOf(stratum.percentages);
		const shares = keys.map(share);
		const counts = stratum.drawn ?? stratum.observed;
		// Counts are whole units; a sampled project's draws, rounded.
		const n = keys.map((key) => Math.max(0, Math.round(counts[key] ?? 0)));
		const counted = n.reduce((sum, count) => sum + count, 0);
		total += counted;
		for (const [i, key] of keys.entries()) {
			expected.set(key, (expected.get(key) ?? 0) + (shares[i] as number) * counted);
		}
		if (keys.length < 2) continue;
		tested = true;
		const prior = shares.map((one) => one * concentration * keys.length);
		const priorTotal = prior.reduce((sum, one) => sum + one, 0);
		// ln BF = ln B(prior + n) − ln B(prior) − Σ nᵢ ln pᵢ, B the multivariate beta.
		let own = logGamma(priorTotal) - logGamma(priorTotal + counted);
		for (const [i, count] of n.entries()) {
			const a = prior[i] as number;
			own += logGamma(a + count) - logGamma(a) - count * Math.log(shares[i] as number);
		}
		logFactor += own;
	}
	if (!tested || total < SRM_MINIMUM_SAMPLE_SIZE) return null;
	return {
		expected: Object.fromEntries(expected),
		p_value: logFactor <= 0 ? 1 : Math.min(1, Math.exp(-logFactor)),
	};
}
