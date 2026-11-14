/**
 * Experiments' statistics, held to PostHog's tests (MIT, (c) PostHog Inc.),
 * commit 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2,
 * `products/experiments/stats/tests/`, at their precision; then to the
 * values PostHog's own code gives on those inputs with SciPy 1.18.1, at 1e-12.
 */

import { describe, expect, it } from "vitest";
import {
	normalCdf,
	normalQuantile,
	studentTCdf,
	studentTQuantile,
	chiSquareSf,
} from "./distributions.ts";
import {
	BAYESIAN_DEFAULTS,
	type BayesianConfig,
	bayesianTest,
	chanceToWin,
	credibleInterval,
	type CupedCovariate,
	cupedAdjust,
	cupedAdjustGroup,
	cupedCovariance,
	cupedTheta,
	effectSizeAndVariance,
	FREQUENTIST_DEFAULTS,
	type FrequentistConfig,
	frequentistTest,
	InvalidStatisticError,
	meanOf,
	pooledVariance,
	posteriorOf,
	proportion,
	ratio,
	sampleMean,
	sampleRatioMismatch,
	sequentialSampleRatioMismatch,
	type SplitStratum,
	sequentialHalfwidth,
	sequentialPValue,
	sequentialRho,
	StatisticError,
	stratifiedSampleRatioMismatch,
	stratifiedSequentialSampleRatioMismatch,
	standardErrorOf,
	varianceOf,
	welchDegreesOfFreedom,
} from "./experiment-stats.ts";

/** Within 1e-12 of SciPy's, relatively. */
function scipy(got: number, want: number): void {
	const scale = Math.max(Math.abs(want), Number.MIN_VALUE);
	expect(Math.abs(got - want) / scale, `${got} against ${want}`).toBeLessThan(1e-12);
}

const frequentist = (fields: Partial<FrequentistConfig> = {}): FrequentistConfig => ({
	...FREQUENTIST_DEFAULTS,
	...fields,
});
const bayesian = (fields: Partial<BayesianConfig> = {}): BayesianConfig => ({
	...BAYESIAN_DEFAULTS,
	...fields,
});

/** PostHog's pair M: two sample means. */
const M = {
	treatment: sampleMean(2461, 1922.7, 94698.29),
	control: sampleMean(2507, 1196.87, 37377.9767),
};

/** PostHog's pair R: two ratios. */
const R = {
	treatment: ratio(
		2034,
		sampleMean(2034, 99673.9364269569, 11298745.182728939),
		sampleMean(2034, 947, 947),
		99673.9364269569,
	),
	control: ratio(
		1966,
		sampleMean(1966, 94605.79858780127, 10463129.505392816),
		sampleMean(1966, 936, 936),
		94605.79858780127,
	),
};

/** PostHog's tests' "stddev": (ci_hi − ci_lo) / (2 × 1.96)². */
const stddevOf = (interval: [number, number]) => (interval[1] - interval[0]) / (2 * 1.96) ** 2;

describe("the statistics, as test_statistics.py has them", () => {
	it("a sample mean: its mean, variance and standard error", () => {
		const stat = sampleMean(5, 15, 55);
		expect(meanOf(stat)).toBe(3);
		expect(varianceOf(stat)).toBeCloseTo(2.5, 10);
		expect(standardErrorOf(stat)).toBeCloseTo(Math.sqrt(2.5 / 5), 10);
		expect([meanOf(sampleMean(1, 10, 100)), varianceOf(sampleMean(1, 10, 100))]).toEqual([10, 0]);
		expect(varianceOf(sampleMean(3, 15, 75))).toBe(0);
		expect(() => sampleMean(-1, 0, 0)).toThrow(InvalidStatisticError);
		expect(() => sampleMean(0, 0, 0)).toThrow(InvalidStatisticError);
		expect(() => sampleMean(5, 15, 40)).toThrow(InvalidStatisticError);
	});

	it("a proportion: p(1 − p), without Bessel's correction", () => {
		const stat = proportion(100, 25);
		expect(meanOf(stat)).toBe(0.25);
		expect(varianceOf(stat)).toBeCloseTo(0.25 * 0.75, 10);
		expect(standardErrorOf(stat)).toBeCloseTo(Math.sqrt(0.1875 / 100), 10);
		expect([meanOf(proportion(10, 10)), varianceOf(proportion(10, 10))]).toEqual([1, 0]);
		expect([meanOf(proportion(10, 0)), varianceOf(proportion(10, 0))]).toEqual([0, 0]);
		expect(() => proportion(-1, 5)).toThrow(InvalidStatisticError);
		expect(() => proportion(10, -1)).toThrow(InvalidStatisticError);
		expect(() => proportion(10, 15)).toThrow(InvalidStatisticError);
	});

	it("a ratio: Σm / Σd, and the delta method's variance", () => {
		const stat = ratio(3, sampleMean(3, 60, 1400), sampleMean(3, 3, 3), 60);
		expect(meanOf(stat)).toBe(20);
		expect(meanOf(ratio(100, sampleMean(100, 500, 5000), proportion(100, 20), 100))).toBe(500 / 20);
		expect(() => ratio(5, sampleMean(5, 10, 30), sampleMean(5, 0, 0), 0)).toThrow(
			InvalidStatisticError,
		);
		expect(() => ratio(5, sampleMean(5, 10, 30), sampleMean(3, 3, 3), 0)).toThrow(
			InvalidStatisticError,
		);
	});

	it("Welch–Satterthwaite's degrees of freedom: test_utils.py", () => {
		expect(welchDegreesOfFreedom(M.treatment, M.control)).toBeCloseTo(4105.07, 3);
	});
});

describe("the frequentist test, as test_frequentist.py has it", () => {
	it("test_two_sided_ttest_with_sample_mean", () => {
		const result = frequentistTest(M.treatment, M.control);
		expect(result.point_estimate).toBeCloseTo(0.63646, 4);
		expect(result.p_value).toBeCloseTo(0.08487, 4);
		expect(result.confidence_interval[0]).toBeCloseTo(-0.0875, 4);
		expect(result.confidence_interval[1]).toBeCloseTo(1.36048, 4);
		expect(stddevOf(result.confidence_interval)).toBeCloseTo(0.094233, 4);
	});

	it("test_two_sided_ttest_with_sample_proportion", () => {
		const result = frequentistTest(proportion(1471, 62), proportion(1529, 87));
		expect(result.point_estimate).toBeCloseTo(-0.25925, 4);
		expect(result.p_value).toBeCloseTo(0.03096, 4);
		expect(result.confidence_interval[0]).toBeCloseTo(-0.49475, 4);
		expect(result.confidence_interval[1]).toBeCloseTo(-0.02376, 4);
		expect(stddevOf(result.confidence_interval)).toBeCloseTo(0.03065, 4);
	});

	it("test_two_sided_ttest_with_ratio_statistic", () => {
		const result = frequentistTest(R.treatment, R.control);
		expect(result.point_estimate).toBeCloseTo(0.041333, 4);
		expect(result.p_value).toBeCloseTo(0.0032826, 4);
		expect(result.confidence_interval[0]).toBeCloseTo(0.01378609, 4);
		expect(result.confidence_interval[1]).toBeCloseTo(0.0689, 4);
		expect(stddevOf(result.confidence_interval)).toBeCloseTo(0.00358537, 4);
	});

	it("the sequential test's ρ, half-width and p-value: TestSequentialMath", () => {
		const logAlpha = Math.log(0.05);
		expect(sequentialRho(0.05, 5000)).toBeCloseTo(
			Math.sqrt((-2 * logAlpha + Math.log(-2 * logAlpha + 1)) / 5000),
			10,
		);
		for (const alpha of [0, 1]) expect(() => sequentialRho(alpha, 5000)).toThrow(StatisticError);
		for (const n of [0, -1]) expect(() => sequentialRho(0.05, n)).toThrow(StatisticError);
		expect(sequentialHalfwidth(1, 5000, 5000, 0.05)).toBeGreaterThan(1.96 * Math.sqrt(1 / 5000));
		expect(sequentialPValue(0.01, 1, 10, sequentialRho(0.05, 5000))).toBe(1);
		expect(sequentialPValue(0.5, 0.0001, 10000, sequentialRho(0.05, 5000))).toBeLessThan(0.05);
	});

	it("the sequential interval is wider than the fixed one, around the same estimate", () => {
		const fixed = frequentistTest(M.treatment, M.control);
		const sequential = frequentistTest(M.treatment, M.control, frequentist({ sequential: true }));
		const width = (interval: [number, number]) => interval[1] - interval[0];
		expect(width(sequential.confidence_interval)).toBeGreaterThan(width(fixed.confidence_interval));
		expect(sequential.point_estimate).toBeCloseTo(fixed.point_estimate, 6);
		expect(sequential.test_type).toBe("sequential_two_sided");
		expect(Number.isNaN(sequential.degrees_of_freedom)).toBe(true);
		expect(Number.isNaN(sequential.test_statistic)).toBe(true);
	});

	it("no effect is a sequential p-value of 1", () => {
		const result = frequentistTest(
			proportion(2000, 100),
			proportion(2000, 100),
			frequentist({ difference_type: "absolute", sequential: true }),
		);
		expect([result.p_value, result.is_significant]).toEqual([1, false]);
		expect(() =>
			frequentistTest(
				M.treatment,
				M.control,
				frequentist({ sequential: true, tuning_parameter: 0 }),
			),
		).toThrow(StatisticError);
	});

	it.each([
		[
			"sample_mean_tuning_1000",
			sampleMean(3500, 2500, 135000),
			sampleMean(3000, 1400, 52000),
			1000,
			0.53061,
			[-0.5323, 1.59353],
			0.33368,
			1,
		],
		[
			"proportion_default_tuning",
			proportion(3500, 2600),
			proportion(3050, 1450),
			5000,
			0.56256,
			[0.46064, 0.66448],
			0.03354,
			0,
		],
	] as const)(
		"the golden sequential values: %s",
		(_name, treatment, control, tuning, estimate, interval, stddev, pValue) => {
			const result = frequentistTest(
				treatment,
				control,
				frequentist({ sequential: true, tuning_parameter: tuning }),
			);
			expect(result.point_estimate).toBeCloseTo(estimate, 5);
			expect(result.confidence_interval[0]).toBeCloseTo(interval[0], 5);
			expect(result.confidence_interval[1]).toBeCloseTo(interval[1], 5);
			expect(result.p_value).toBeCloseTo(pValue, 5);
			expect(Math.sqrt(pooledVariance(treatment, control, "relative"))).toBeCloseTo(stddev, 5);
		},
	);

	it("the interval is narrowest where the tuning parameter is near the samples", () => {
		const treatment = sampleMean(3500, 2500, 135000);
		const control = sampleMean(3000, 1400, 52000);
		const interval = (tuning: number) =>
			frequentistTest(
				treatment,
				control,
				frequentist({ sequential: true, tuning_parameter: tuning }),
			).confidence_interval;
		const [below, near, above] = [interval(10), interval(6500), interval(10000)];
		expect(below[0]).toBeLessThan(near[0]);
		expect(below[1]).toBeGreaterThan(near[1]);
		expect(below[0]).toBeLessThan(above[0]);
		expect(below[1]).toBeGreaterThan(above[1]);
		expect(above[0]).toBeLessThan(near[0]);
		expect(above[1]).toBeGreaterThan(near[1]);
	});
});

describe("the Bayesian test, as test_bayesian.py has it", () => {
	it("the effect, absolute and relative", () => {
		const [effect, variance] = effectSizeAndVariance(
			sampleMean(100, 550, 3050),
			sampleMean(100, 500, 2550),
			"absolute",
		);
		expect(Math.abs(effect - 0.5)).toBeLessThan(1e-10);
		const expected = (3050 - 550 ** 2 / 100) / 99 / 100 + (2550 - 500 ** 2 / 100) / 99 / 100;
		expect(Math.abs(variance - expected)).toBeLessThan(1e-6);
		const [relative, relativeVariance] = effectSizeAndVariance(
			proportion(1000, 110),
			proportion(1000, 100),
			"relative",
		);
		expect(Math.abs(relative - (0.11 - 0.1) / 0.1)).toBeLessThan(1e-10);
		expect(relativeVariance).toBeGreaterThan(0);
	});

	it("the posterior: the likelihood under a flat prior, between them under a proper one", () => {
		const [mean, variance] = posteriorOf(0.1, 0.01, { mean: 0, variance: 1, proper: false });
		expect(Math.abs(mean - 0.1)).toBeLessThan(1e-10);
		expect(Math.abs(variance - 0.01)).toBeLessThan(1e-10);
		const [properMean, properVariance] = posteriorOf(0.1, 0.01, {
			mean: 0.05,
			variance: 0.02,
			proper: true,
		});
		expect(properMean).toBeGreaterThan(0.05);
		expect(properMean).toBeLessThan(0.1);
		expect(properVariance).toBeLessThan(0.01);
	});

	it("the chance to win, and the credible interval", () => {
		expect(chanceToWin(0.1, 0.01)).toBeGreaterThan(0.99);
		expect(chanceToWin(-0.1, 0.01)).toBeLessThan(0.01);
		expect(chanceToWin(-0.1, 0.01, true)).toBeGreaterThan(0.99);
		const [lower, upper] = credibleInterval(0.1, 0.05, 0.05);
		expect(lower).toBeLessThan(0.1);
		expect(upper).toBeGreaterThan(0.1);
		expect(upper - lower).toBeGreaterThan(0.15);
		const [lower99, upper99] = credibleInterval(0.1, 0.05, 0.01);
		expect(upper99 - lower99).toBeGreaterThan(upper - lower);
	});

	it("test_realistic_example", () => {
		const result = bayesianTest(M.treatment, M.control);
		expect(result.effect_size).toBeCloseTo(0.63646, 4);
		expect(result.credible_interval[0]).toBeCloseTo(-0.0873, 4);
		expect(result.credible_interval[1]).toBeCloseTo(1.36026, 4);
		expect(result.chance_to_win).toBeCloseTo(0.95759, 4);
	});

	it("test_two_sided_ttest_with_ratio_statistic", () => {
		const result = bayesianTest(R.treatment, R.control);
		expect(result.effect_size).toBeCloseTo(0.041333, 4);
		expect(result.chance_to_win).toBeCloseTo(0.99836, 4);
		expect(result.credible_interval[0]).toBeCloseTo(0.01378609, 4);
		expect(result.credible_interval[1]).toBeCloseTo(0.0689, 4);
	});

	it("favours the better proportion under an informative prior", () => {
		const result = bayesianTest(
			proportion(1000, 110),
			proportion(1000, 100),
			bayesian({ prior: { mean: 0.05, variance: 0.01, proper: true } }),
		);
		expect(result.chance_to_win).toBeGreaterThan(0.5);
	});

	it("refuses what it cannot test: TestEdgeCases", () => {
		expect(() => bayesianTest(sampleMean(100, 100, 100), sampleMean(100, 0, 0))).toThrow(
			StatisticError,
		);
		expect(
			bayesianTest(sampleMean(1000, 10000, 100001), sampleMean(1000, 9999, 99990.001))
				.posterior_variance,
		).toBeGreaterThan(0);
		const small = bayesianTest(sampleMean(2, 3, 5), sampleMean(2, 2, 2));
		expect(small.chance_to_win).toBeGreaterThan(0.1);
		expect(small.chance_to_win).toBeLessThan(0.9);
		expect(() => bayesianTest(sampleMean(100, 550, 3050), proportion(100, 50))).toThrow(
			StatisticError,
		);
		for (const config of [bayesian({ ci_level: 0 }), bayesian({ ci_level: 1 })]) {
			expect(() => bayesianTest(M.treatment, M.control, config)).toThrow(StatisticError);
		}
	});

	it("stays finite on large and close numbers: TestNumericalStability", () => {
		const large = bayesianTest(sampleMean(1e6, 10.5e6, 110250001), sampleMean(1e6, 1e7, 100000001));
		expect(Number.isFinite(large.effect_size)).toBe(true);
		expect(large.chance_to_win).toBeGreaterThanOrEqual(0);
		expect(large.chance_to_win).toBeLessThanOrEqual(1);
		const close = bayesianTest(
			sampleMean(10000, 10001, 10002.0002),
			sampleMean(10000, 10000, 10000.0001),
		);
		expect(close.effect_size).toBeGreaterThan(0);
		const rare = bayesianTest(
			proportion(1000, 10),
			proportion(1000, 5),
			bayesian({ difference_type: "absolute" }),
		);
		expect(rare.posterior_variance).toBeGreaterThan(0);
	});

	it("wants five successes and five failures in each proportion", () => {
		expect(() => bayesianTest(proportion(1000, 4), proportion(1000, 100))).toThrow(
			/only 4 successes/,
		);
		expect(() => bayesianTest(proportion(100, 96), proportion(100, 50))).toThrow(/only 4 failures/);
	});
});

const post = sampleMean(5, 14, 48);
const covariate: CupedCovariate = { pre: sampleMean(5, 28.5, 520.3), sum_of_cross_products: 85.2 };
const CUPED = {
	controlPost: sampleMean(2801, 280, 560),
	treatmentPost: sampleMean(2800, 205, 510),
	control: { pre: sampleMean(2801, 195, 390), sum_of_cross_products: -18 },
	treatment: { pre: sampleMean(2800, 110, 380), sum_of_cross_products: -8 },
};

describe("CUPED, as test_cuped.py's reference data has it", () => {
	it("adjusts a group by θ", () => {
		const [unchanged, none] = cupedAdjustGroup(post, covariate, 0);
		expect(meanOf(unchanged)).toBeCloseTo(2.8, 9);
		expect(varianceOf(unchanged)).toBeCloseTo(2.2, 9);
		expect(none).toBeCloseTo(0, 9);
		const [adjusted] = cupedAdjustGroup(post, covariate, 0.31);
		expect(meanOf(adjusted)).toBeCloseTo(1.033, 5);
		expect(varianceOf(adjusted)).toBeCloseTo(9.960346, 4);
		expect(cupedCovariance(5, 14, 28.5, 85.2)).toBeCloseTo(1.35, 9);
		const [single] = cupedAdjustGroup(
			sampleMean(1, 8, 64),
			{ pre: sampleMean(1, 15.3, 15.3 ** 2), sum_of_cross_products: 50 },
			0.4,
		);
		expect(varianceOf(single)).toBeCloseTo(0, 9);
		expect(cupedTheta(post, post, covariate, covariate)).toBeCloseTo(0.015090122, 7);
	});

	it("a mean metric: θ, the adjusted means and variances", () => {
		const result = cupedAdjust(
			CUPED.treatmentPost,
			CUPED.controlPost,
			CUPED.treatment,
			CUPED.control,
		);
		expect(result.control_unadjusted_mean).toBeCloseTo(0.099964299, 7);
		expect(result.treatment_unadjusted_mean).toBeCloseTo(0.073214286, 7);
		expect(result.theta).toBeCloseTo(-0.069566052, 7);
		expect(meanOf(result.control_adjusted)).toBeCloseTo(0.104807347, 7);
		expect(meanOf(result.treatment_adjusted)).toBeCloseTo(0.075947238, 7);
		expect(varianceOf(result.control_adjusted)).toBeLessThan(varianceOf(CUPED.controlPost));
		expect(varianceOf(result.treatment_adjusted)).toBeLessThan(varianceOf(CUPED.treatmentPost));
	});

	it("its relative effect, against the unadjusted control mean, either method", () => {
		const result = cupedAdjust(
			CUPED.treatmentPost,
			CUPED.controlPost,
			CUPED.treatment,
			CUPED.control,
		);
		const frequentistResult = frequentistTest(
			result.treatment_adjusted,
			result.control_adjusted,
			FREQUENTIST_DEFAULTS,
			result.control_unadjusted_mean,
		);
		expect(frequentistResult.point_estimate).toBeCloseTo(-0.288704169, 5);
		expect(frequentistResult.confidence_interval[0]).toBeCloseTo(-0.486775, 5);
		expect(frequentistResult.confidence_interval[1]).toBeCloseTo(-0.090633, 5);
		expect(frequentistResult.is_significant).toBe(true);
		const bayesianResult = bayesianTest(
			result.treatment_adjusted,
			result.control_adjusted,
			BAYESIAN_DEFAULTS,
			result.control_unadjusted_mean,
		);
		expect(bayesianResult.effect_size).toBeCloseTo(-0.288704169, 4);
		expect(bayesianResult.credible_interval[0]).toBeCloseTo(-0.486732, 5);
		expect(bayesianResult.credible_interval[1]).toBeCloseTo(-0.090676, 5);
	});

	it("a binomial metric: proportions adjusted into sample means", () => {
		const result = cupedAdjust(
			proportion(2800, 205),
			proportion(2801, 280),
			{ pre: sampleMean(2800, 110, 110), sum_of_cross_products: -8 },
			{ pre: sampleMean(2801, 195, 195), sum_of_cross_products: -18 },
		);
		expect([result.treatment_adjusted.kind, result.control_adjusted.kind]).toEqual([
			"mean",
			"mean",
		]);
		expect(result.control_unadjusted_mean).toBeCloseTo(280 / 2801, 9);
		expect(result.treatment_unadjusted_mean).toBeCloseTo(205 / 2800, 9);
		expect(result.variance_reduction_treatment).toBeGreaterThan(0);
		expect(result.variance_reduction_control).toBeGreaterThan(0);
		const test = frequentistTest(
			result.treatment_adjusted,
			result.control_adjusted,
			FREQUENTIST_DEFAULTS,
			result.control_unadjusted_mean,
		);
		expect(test.is_significant).toBe(true);
		expect(test.point_estimate).toBeLessThan(0);
	});

	it.each([
		[
			"control_with_theta_from_treatment2",
			CUPED.controlPost,
			CUPED.control,
			sampleMean(3500, 420, 840),
			{ pre: sampleMean(3500, 280, 560), sum_of_cross_products: -25 },
			0.434365539,
		],
		[
			"treatment1_with_theta_from_treatment1",
			CUPED.treatmentPost,
			CUPED.treatment,
			CUPED.treatmentPost,
			CUPED.treatment,
			0.420353709,
		],
		[
			"treatment2_with_theta_from_treatment2",
			sampleMean(3500, 420, 840),
			{ pre: sampleMean(3500, 280, 560), sum_of_cross_products: -25 },
			sampleMean(3500, 420, 840),
			{ pre: sampleMean(3500, 280, 560), sum_of_cross_products: -25 },
			0.473119119,
		],
	] as const)(
		"a three-armed test's adjusted deviation: %s",
		(_name, targetPost, targetCovariate, partnerPost, partnerCovariate, stddev) => {
			const theta = cupedTheta(partnerPost, CUPED.controlPost, partnerCovariate, CUPED.control);
			const [adjusted] = cupedAdjustGroup(targetPost, targetCovariate, theta);
			expect(Math.sqrt(varianceOf(adjusted))).toBeCloseTo(stddev, 5);
		},
	);

	it("refuses groups of other kinds or sizes", () => {
		expect(() =>
			cupedAdjust(CUPED.treatmentPost, proportion(2801, 280), CUPED.treatment, CUPED.control),
		).toThrow(StatisticError);
		expect(() =>
			cupedAdjust(sampleMean(10, 5, 5), CUPED.controlPost, CUPED.treatment, CUPED.control),
		).toThrow(/does not match pre n/);
	});
});

describe("the sample ratio mismatch, as test_experiment_exposures_query_runner.py has it", () => {
	const even = { control: 50, test: 50 };
	it("test_srm_calculation_with_balanced_distribution", () => {
		expect(sampleRatioMismatch({ control: 50, test: 50 }, even)).toEqual({
			expected: { control: 50, test: 50 },
			p_value: 1,
		});
	});
	it("test_srm_calculation_detects_significant_mismatch", () => {
		const srm = sampleRatioMismatch({ control: 90, test: 10 }, even);
		expect(srm?.expected).toEqual({ control: 50, test: 50 });
		expect(srm?.p_value).toBeLessThan(0.001);
		scipy(srm?.p_value as number, 1.2441921148543578e-15);
	});
	it("test_srm_returns_none_when_insufficient_samples", () => {
		expect(sampleRatioMismatch({ control: 40, test: 40 }, even)).toBeNull();
	});
	it("test_srm_calculation_adjusts_for_holdout: a holdout scales every share alike", () => {
		const srm = sampleRatioMismatch({ control: 50, test: 50 }, { control: 40, test: 40 });
		expect(srm?.expected.control).toBeCloseTo(50, 7);
		expect(srm?.expected.test).toBeCloseTo(50, 7);
		expect(srm?.p_value).toBe(1);
	});
	it("leaves out a variant with no share, whatever it was seen", () => {
		const shares = { control: 50, test: 50, disabled: 0 };
		expect(
			Object.keys(sampleRatioMismatch({ control: 50, test: 50 }, shares)?.expected ?? {}),
		).toEqual(["control", "test"]);
		const seen = sampleRatioMismatch({ control: 50, test: 50, disabled: 1 }, shares);
		expect(Object.keys(seen?.expected ?? {})).toEqual(["control", "test"]);
		expect(seen?.p_value).toBeCloseTo(1, 2);
	});
	it("test_srm_with_zero_observed_samples", () => {
		const srm = sampleRatioMismatch({ control: 100, test: 0 }, even);
		scipy(srm?.p_value as number, 1.5239706048320995e-23);
	});
	it("test_srm_handles_variant_with_zero_exposures_missing_from_total", () => {
		const srm = sampleRatioMismatch(
			{ control: 80, test: 70 },
			{ control: 45, test: 45, variant_c: 10 },
		);
		expect(srm?.expected).toEqual({ control: 67.5, test: 67.5, variant_c: 15 });
		scipy(srm?.p_value as number, 0.00016596996765708773);
	});
});

describe("a sampled project's sample ratio mismatch (Plovent's)", () => {
	const even = { control: 50, test: 50 };

	it("tests the draws, and expects the people they stand for", () => {
		// 70 and 55 kept, each standing for 8.
		const srm = sampleRatioMismatch({ control: 560, test: 440 }, even, { control: 70, test: 55 });
		expect(srm?.expected).toEqual({ control: 500, test: 500 });
		expect(srm?.p_value).toBe(sampleRatioMismatch({ control: 70, test: 55 }, even)?.p_value);
		// As copies, the same split would be a mismatch.
		expect(sampleRatioMismatch({ control: 560, test: 440 }, even)?.p_value).toBeLessThan(0.001);
		expect(srm?.p_value).toBeGreaterThan(0.1);
	});

	it("tests nothing under 100 draws, however many they stand for", () => {
		expect(sampleRatioMismatch({ control: 400, test: 400 }, even, { control: 40, test: 40 })).toBe(
			null,
		);
	});
});

describe("PostHog's code's own values, SciPy 1.18.1, to 1e-12", () => {
	it("Welch's t-test, mean, proportion and ratio", () => {
		const mean = frequentistTest(M.treatment, M.control);
		scipy(mean.point_estimate, 0.6364670496854374);
		scipy(mean.confidence_interval[0], -0.08754744791751556);
		scipy(mean.confidence_interval[1], 1.3604815472883904);
		scipy(mean.p_value, 0.08487808030253907);
		scipy(mean.test_statistic, 1.7234743395307741);
		scipy(mean.degrees_of_freedom, 4105.070480863958);
		scipy(pooledVariance(M.treatment, M.control, "relative"), 0.13637733716953906);
		const share = frequentistTest(proportion(1471, 62), proportion(1529, 87));
		scipy(share.point_estimate, -0.2592575228361347);
		scipy(share.confidence_interval[0], -0.49475342160153);
		scipy(share.confidence_interval[1], -0.023761624070739368);
		scipy(share.p_value, 0.030960728938889792);
		scipy(share.degrees_of_freedom, 2966.5207225002227);
		expect(share.is_significant).toBe(true);
		const ratioResult = frequentistTest(R.treatment, R.control);
		scipy(ratioResult.point_estimate, 0.04133322165029552);
		scipy(ratioResult.confidence_interval[0], 0.013786092524817883);
		scipy(ratioResult.confidence_interval[1], 0.06888035077577316);
		scipy(ratioResult.p_value, 0.0032826732160771144);
		scipy(ratioResult.degrees_of_freedom, 3970.5615240253373);
	});

	it("the Bayesian test", () => {
		const mean = bayesianTest(M.treatment, M.control);
		scipy(mean.credible_interval[0], -0.08733397602031745);
		scipy(mean.credible_interval[1], 1.3602680753911924);
		scipy(mean.chance_to_win, 0.9575986091709435);
		scipy(mean.posterior_variance, 0.1363773371695391);
		expect(mean.is_decisive).toBe(true);
		const ratioResult = bayesianTest(R.treatment, R.control);
		scipy(ratioResult.credible_interval[0], 0.013794489800395299);
		scipy(ratioResult.credible_interval[1], 0.06887195350019575);
		scipy(ratioResult.chance_to_win, 0.998368099634437);
		const share = bayesianTest(proportion(1000, 110), proportion(1000, 100));
		scipy(share.effect_size, 0.09999999999999995);
		scipy(share.credible_interval[0], -0.18185345201355);
		scipy(share.credible_interval[1], 0.3818534520135499);
		scipy(share.chance_to_win, 0.7565926771113489);
		const loser = bayesianTest(proportion(1471, 62), proportion(1529, 87));
		scipy(loser.credible_interval[0], -0.49465733801990297);
		scipy(loser.credible_interval[1], -0.02385770765236639);
		scipy(loser.chance_to_win, 0.015440381021775135);
		expect(loser.is_decisive).toBe(true);
		const informed = bayesianTest(
			proportion(1000, 110),
			proportion(1000, 100),
			bayesian({ prior: { mean: 0.05, variance: 0.01, proper: true } }),
		);
		scipy(informed.effect_size, 0.06629726205997391);
		scipy(informed.chance_to_win, 0.790313692834437);
		scipy(informed.credible_interval[0], -0.09461742337380227);
		scipy(informed.credible_interval[1], 0.2272119474937501);
		const small = bayesianTest(sampleMean(2, 3, 5), sampleMean(2, 2, 2));
		scipy(small.chance_to_win, 0.8413447460685429);
		scipy(small.credible_interval[0], -0.479981992270027);
		scipy(small.credible_interval[1], 1.479981992270027);
		const rare = bayesianTest(
			proportion(1000, 10),
			proportion(1000, 5),
			bayesian({ difference_type: "absolute" }),
		);
		scipy(rare.chance_to_win, 0.902582426128475);
		scipy(rare.credible_interval[0], -0.0025592129192016488);
		scipy(rare.credible_interval[1], 0.012559212919201649);
		const credible = credibleInterval(0.1, 0.05, 0.05);
		scipy(credible[0], 0.0020018007729972753);
		scipy(credible[1], 0.1979981992270027);
		scipy(chanceToWin(-0.1, 0.01), 7.619853024160474e-24);
	});

	it("the sequential test", () => {
		const mean = frequentistTest(
			sampleMean(3500, 2500, 135000),
			sampleMean(3000, 1400, 52000),
			frequentist({ sequential: true, tuning_parameter: 1000 }),
		);
		scipy(mean.point_estimate, 0.5306122448979592);
		scipy(mean.confidence_interval[0], -0.5323023363839089);
		scipy(mean.confidence_interval[1], 1.5935268261798274);
		expect(mean.p_value).toBe(1);
		const share = frequentistTest(
			proportion(3500, 2600),
			proportion(3050, 1450),
			frequentist({ sequential: true }),
		);
		scipy(share.confidence_interval[0], 0.46064109303132994);
		scipy(share.confidence_interval[1], 0.66448205967803);
		scipy(share.p_value, 6.212393028144179e-56);
		scipy(sequentialRho(0.05, 5000), 0.03984006677137368);
		scipy(sequentialHalfwidth(1, 5000, 5000, 0.05), 0.042924337188268456);
		const m = frequentistTest(M.treatment, M.control, frequentist({ sequential: true }));
		scipy(m.confidence_interval[0], -0.4844276882998977);
		scipy(m.confidence_interval[1], 1.7573617876707726);
		scipy(m.p_value, 0.797853750846213);
	});

	it("CUPED", () => {
		const result = cupedAdjust(
			CUPED.treatmentPost,
			CUPED.controlPost,
			CUPED.treatment,
			CUPED.control,
		);
		scipy(result.theta, -0.06956605197707445);
		scipy(meanOf(result.control_adjusted), 0.10480734742432328);
		scipy(meanOf(result.treatment_adjusted), 0.07594723775624221);
		scipy(varianceOf(result.control_adjusted), 0.18879114043585768);
		scipy(varianceOf(result.treatment_adjusted), 0.17669724062444989);
		const test = frequentistTest(
			result.treatment_adjusted,
			result.control_adjusted,
			FREQUENTIST_DEFAULTS,
			result.control_unadjusted_mean,
		);
		scipy(test.point_estimate, -0.28870416850105385);
		scipy(test.confidence_interval[0], -0.486774973454129);
		scipy(test.confidence_interval[1], -0.09063336354797871);
		scipy(test.p_value, 0.004286717442667509);
		const bayes = bayesianTest(
			result.treatment_adjusted,
			result.control_adjusted,
			BAYESIAN_DEFAULTS,
			result.control_unadjusted_mean,
		);
		scipy(bayes.credible_interval[0], -0.4867321097482954);
		scipy(bayes.credible_interval[1], -0.09067622725381227);
		scipy(bayes.chance_to_win, 0.0021354751603309277);
		const [adjusted] = cupedAdjustGroup(post, covariate, 0.31);
		scipy(meanOf(adjusted), 1.0329999999999997);
		scipy(varianceOf(adjusted), 9.960346249999997);
		scipy(cupedTheta(post, post, covariate, covariate), 0.015090121559312579);
	});
});

describe("the distributions, where SciPy computes them", () => {
	it.each([
		[1.959963984540054, 0.975],
		[-1, 0.15865525393145707],
		[-5, 2.8665157187919344e-7],
		[-10, 7.619853024160474e-24],
		[3, 0.9986501019683699],
	])("Φ(%s) = %s", (x, p) => {
		scipy(normalCdf(x), p);
	});

	it.each([
		[0.025, -1.959963984540054],
		[1e-10, -6.361340902404056],
		[0.999, 3.090232306167813],
	])("Φ⁻¹(%s) = %s", (p, x) => {
		scipy(normalQuantile(p), x);
	});

	it("Student's t, at fractional degrees of freedom", () => {
		scipy(studentTQuantile(0.975, 4105.070480863958), 1.9605420401317992);
		scipy(studentTCdf(-3, 2.5), 0.03628804777451592);
		scipy(chiSquareSf(64, 1), 1.2441921148543578e-15);
	});

	it.each([
		[-40, 118, 8.993030321733593e-71],
		[-200, 118, 1.6169596643253194e-151],
		[-30, 20, 2.0976126619998276e-18],
		[-1e6, 4, 2.99999999998e-24],
	])("Student's t's far tail: F(%s; %s) = %s", (t, df, p) => {
		scipy(studentTCdf(t, df), p);
	});

	it("beyond the least double: 0, and 1", () => {
		expect(studentTCdf(-1e4, 118)).toBe(0);
		expect(studentTCdf(774180.7511292532, 117.99999999999858)).toBe(1);
	});
});

describe("the sequential sample ratio mismatch (Plovent's, Lindon and Malek 2022)", () => {
	const even = { control: 50, test: 50 };

	it("is the multinomial's Bayes factor against the split, worked out apart", () => {
		// A Dirichlet of 100 a variant, centred on the even split: 1 / BF, BF from Python's
		// math.lgamma: lgamma(200) − lgamma(200 + n) + Σ lgamma(100 + nᵢ) − lgamma(100) − nᵢ ln ½.
		expect(sequentialSampleRatioMismatch({ control: 60, test: 40 }, even)).toEqual({
			expected: { control: 50, test: 50 },
			p_value: expect.closeTo(0.627354007616292, 10),
		});
		expect(sequentialSampleRatioMismatch({ control: 600, test: 400 }, even)?.p_value).toBeCloseTo(
			1.2920449424898257e-7,
			13,
		);
		expect(
			sequentialSampleRatioMismatch({ control: 5_200, test: 4_800 }, even)?.p_value,
		).toBeCloseTo(0.0027981968369094074, 10);
	});

	it("is 1 at the split, and far under 0.001 for a gross mismatch", () => {
		expect(sequentialSampleRatioMismatch({ control: 5_000, test: 5_000 }, even)?.p_value).toBe(1);
		expect(
			sequentialSampleRatioMismatch({ control: 5_600, test: 4_400 }, even)?.p_value,
		).toBeLessThan(1e-10);
		expect(sequentialSampleRatioMismatch({ control: 40, test: 40 }, even)).toBeNull();
	});

	it("is more cautious than Pearson's test at one look: the price of looking at every check", () => {
		const counts = { control: 5_200, test: 4_800 };
		const pearson = sampleRatioMismatch(counts, even)?.p_value as number;
		const sequential = sequentialSampleRatioMismatch(counts, even)?.p_value as number;
		expect(pearson).toBeLessThan(0.001);
		expect(sequential).toBeGreaterThan(pearson);
	});

	it("leaves out a variant with no share, as a cut one is", () => {
		const srm = sequentialSampleRatioMismatch(
			{ control: 5_000, test: 5_010, cut: 37 },
			{ control: 50, test: 50, cut: 0 },
		);
		expect(Object.keys(srm?.expected ?? {})).toEqual(["control", "test"]);
		expect(srm?.p_value).toBe(1);
	});
});

describe("the split's checks of a run whose variants were cut and restored (Plovent's, API.md §5.45)", () => {
	const thirds = { a: 1, b: 1, c: 1 };
	const halves = { a: 1, c: 1 };
	// Two days of all three, five with b cut, two after its restore: each stretch as its split gives.
	const sound: SplitStratum[] = [
		{ observed: { a: 100, b: 100, c: 100 }, percentages: thirds },
		{ observed: { a: 250, c: 250 }, percentages: halves },
		{ observed: { a: 100, b: 100, c: 100 }, percentages: thirds },
	];
	const totals = { a: 450, b: 200, c: 450 };

	it("finds a variant restored after a long cut as expected, where its share of the whole run finds it short", () => {
		expect(stratifiedSampleRatioMismatch(sound)).toEqual({
			expected: { a: 450, b: 200, c: 450 },
			p_value: 1,
		});
		expect(stratifiedSequentialSampleRatioMismatch(sound)?.p_value).toBe(1);
		// The whole run against the whole split: b gained no one for five days, and looks broken.
		expect(sampleRatioMismatch(totals, thirds)?.p_value).toBeLessThan(1e-10);
		expect(sequentialSampleRatioMismatch(totals, thirds)?.p_value).toBeLessThan(1e-10);
	});

	it("still finds a split broken after the restore", () => {
		const short = [
			...sound.slice(0, 2),
			{ observed: { a: 300, b: 150, c: 300 }, percentages: thirds },
		];
		expect(stratifiedSampleRatioMismatch(short)?.p_value).toBeLessThan(1e-6);
		expect(stratifiedSequentialSampleRatioMismatch(short)?.p_value).toBeLessThan(0.001);
	});

	it("multiplies each stretch's Bayes factor: its p-value is theirs multiplied", () => {
		const even = { control: 50, test: 50 };
		const one = { observed: { control: 60, test: 40 }, percentages: even };
		const two = { observed: { control: 600, test: 400 }, percentages: even };
		expect(stratifiedSequentialSampleRatioMismatch([one, two])?.p_value).toBeCloseTo(
			0.627354007616292 * 1.2920449424898257e-7,
			17,
		);
		// A stretch with one variant live draws nothing uncertain, and changes nothing.
		const alone = { observed: { control: 900 }, percentages: { control: 50 } };
		expect(stratifiedSequentialSampleRatioMismatch([one, alone])).toEqual({
			expected: { control: 950, test: 50 },
			p_value: expect.closeTo(0.627354007616292, 10),
		});
	});

	it("is the unstratified check itself, to the bit, of one stretch", () => {
		const observed = { control: 5_230, test: 4_790, other: 5_011 };
		const percentages = { control: 34, test: 33, other: 33 };
		const drawn = { control: 1_046, test: 958, other: 1_002 };
		expect(stratifiedSampleRatioMismatch([{ observed, percentages, drawn }])).toEqual(
			sampleRatioMismatch(observed, percentages, drawn),
		);
		expect(stratifiedSequentialSampleRatioMismatch([{ observed, percentages }])).toEqual(
			sequentialSampleRatioMismatch(observed, percentages),
		);
		expect(
			stratifiedSampleRatioMismatch([{ observed: { a: 40, c: 40 }, percentages: halves }]),
		).toBeNull();
	});
});
