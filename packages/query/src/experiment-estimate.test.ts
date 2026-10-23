/**
 * The running-time calculator, held to PostHog's own tests (MIT, (c) PostHog
 * Inc.) at 7010e51660030249f57b81af64b48e408be9fff5:
 * `products/experiments/backend/test/test_running_time_calculator.py`, the
 * calculator endpoint's cases (`test_presentation_api.py`'s
 * `TestCalculateRunningTimeEndpoint`), and the frontend's
 * `RunningTimeCalculator/calculations.test.ts` and `runningTimeLogic.test.ts`;
 * then Plovent's sizing to closed-form sample sizes, to SciPy 1.18.1's
 * quantiles, and to the sequential test it sizes for.
 */

import { describe, expect, it } from "vitest";
import {
	type BaselineStats,
	calculateBaselineValue,
	calculateCurrentExposures,
	calculateDaysElapsed,
	calculateExposureRate,
	calculateRunningTimeDays,
	calculateSampleSize,
	calculateVariance,
	calculateVarianceFromStats,
	calculatorMetricType,
	daysToSample,
	detectableShift,
	hasRequiredBaselineStats,
	remainingDays,
	rolloutDays,
	samplePerVariant,
	sequentialBound,
	zFactor,
} from "./experiment-estimate.ts";
import { frequentistTest, proportion, sampleMean } from "./experiment-stats.ts";
import { normalQuantile } from "./distributions.ts";

const stats = (fields: BaselineStats): BaselineStats => fields;

/** Within 1e-12 of SciPy's, relatively. */
function scipy(got: number, want: number): void {
	expect(Math.abs(got - want) / Math.abs(want), `${got} against ${want}`).toBeLessThan(1e-12);
}

describe("PostHog's test_running_time_calculator.py", () => {
	describe("TestCalculateBaselineValue", () => {
		it.each([
			// mean total count: avg events per user = sum / samples
			["mean_count", stats({ number_of_samples: 14000, sum: 56000, step_counts: [] }), 4],
			// mean sum: avg property value per user
			["mean_sum_or_avg", stats({ number_of_samples: 14000, sum: 700000, step_counts: [] }), 50],
			// funnel: conversion rate = final step / samples
			["funnel", stats({ number_of_samples: 1000, sum: 100, step_counts: [1000, 100] }), 0.1],
		] as const)("test_baseline_value %s", (type, baseline, expected) => {
			expect(calculateBaselineValue(baseline, type)).toBe(expected);
		});

		it("test_funnel_falls_back_to_sum_when_no_step_counts", () => {
			const baseline = stats({ number_of_samples: 1000, sum: 100, step_counts: [] });
			expect(calculateBaselineValue(baseline, "funnel")).toBe(0.1);
		});

		it("test_ratio_uses_denominator_sum", () => {
			const baseline = stats({ number_of_samples: 10000, sum: 500000, denominator_sum: 50000 });
			expect(calculateBaselineValue(baseline, "ratio")).toBe(10);
		});

		it("test_returns_none_when_no_samples", () => {
			expect(calculateBaselineValue(stats({ number_of_samples: 0, sum: 100 }), "mean_count")).toBe(
				null,
			);
		});

		it("test_ratio_returns_none_when_denominator_zero", () => {
			const baseline = stats({ number_of_samples: 1000, sum: 100, denominator_sum: 0 });
			expect(calculateBaselineValue(baseline, "ratio")).toBe(null);
		});
	});

	describe("TestCalculateVariance", () => {
		it.each([
			["mean_count", 4, 8], // 2 * 4
			["mean_sum_or_avg", 50, 625], // 0.25 * 50^2
			["funnel", 0.1, null], // embedded in p(1-p)
		] as const)("test_variance_from_baseline_value %s", (type, value, expected) => {
			expect(calculateVariance(type, value)).toBe(expected);
		});
	});

	describe("TestCalculateVarianceFromStats", () => {
		it("test_ratio_delta_method", () => {
			const baseline = stats({
				number_of_samples: 10000,
				sum: 500000,
				sum_squares: 30000000,
				denominator_sum: 50000,
				denominator_sum_squares: 300000,
				numerator_denominator_sum_product: 2600000,
			});
			const variance = calculateVarianceFromStats(10, "ratio", baseline);
			expect(variance).not.toBeNull();
			expect(variance as number).toBeCloseTo(32, 6);
		});

		it("test_ratio_zero_covariance", () => {
			const baseline = stats({
				number_of_samples: 1000,
				sum: 5000,
				sum_squares: 30000,
				denominator_sum: 10000,
				denominator_sum_squares: 105000,
				numerator_denominator_sum_product: 50000,
			});
			expect(calculateVarianceFromStats(0.5, "ratio", baseline) as number).toBeCloseTo(0.0625, 6);
		});

		it("test_ratio_high_positive_covariance_reduces_variance", () => {
			const baseline = stats({
				number_of_samples: 1000,
				sum: 5000,
				sum_squares: 30000,
				denominator_sum: 10000,
				denominator_sum_squares: 105000,
				numerator_denominator_sum_product: 52000,
			});
			expect(calculateVarianceFromStats(0.5, "ratio", baseline) as number).toBeLessThan(0.0625);
		});

		it("test_retention_delta_method", () => {
			const baseline = stats({
				number_of_samples: 10000,
				sum: 7000,
				sum_squares: 7000,
				denominator_sum: 10000,
				denominator_sum_squares: 10000,
				numerator_denominator_sum_product: 7000,
			});
			expect(calculateVarianceFromStats(0.7, "retention", baseline) as number).toBeCloseTo(0.21, 6);
		});

		it.each([
			["zero_retention", 0, 0, 0],
			["perfect_retention", 1000, 1000, 1000],
		] as const)(
			"test_retention_edge_cases_have_zero_variance %s",
			(_name, sum, squares, product) => {
				const baseline = stats({
					number_of_samples: 1000,
					sum,
					sum_squares: squares,
					denominator_sum: 1000,
					denominator_sum_squares: 1000,
					numerator_denominator_sum_product: product,
				});
				const value = calculateBaselineValue(baseline, "retention");
				expect(value).not.toBeNull();
				const variance = calculateVarianceFromStats(value as number, "retention", baseline);
				expect(Math.abs(variance as number)).toBeLessThan(1e-9);
			},
		);

		it("test_returns_none_without_baseline", () => {
			expect(calculateVarianceFromStats(0.05, "ratio", null)).toBe(null);
		});

		it("test_returns_none_when_samples_zero", () => {
			const baseline = stats({ number_of_samples: 0, sum: 100, denominator_sum: 1000 });
			expect(calculateVarianceFromStats(10, "ratio", baseline)).toBe(null);
		});

		it("test_handles_missing_optional_fields", () => {
			const baseline = stats({
				number_of_samples: 1000,
				sum: 5000,
				sum_squares: 30000,
				denominator_sum: 10000,
			});
			expect(calculateVarianceFromStats(0.5, "ratio", baseline)).not.toBeNull();
		});
	});

	describe("TestCalculateSampleSize", () => {
		it.each([
			// metric_type, baseline_value, mde, variants, expected
			["mean_count", 4, 5, 2, 6400],
			["mean_sum_or_avg", 50, 5, 2, 3200],
			["funnel", 0.1, 50, 2, 1152],
		] as const)("test_sample_size %s", (type, value, mde, variants, expected) => {
			expect(calculateSampleSize(type, value, mde, variants)).toBe(expected);
		});

		it("test_returns_none_for_zero_mde", () => {
			expect(calculateSampleSize("funnel", 0.1, 0, 2)).toBe(null);
		});

		it("test_returns_none_for_zero_baseline", () => {
			expect(calculateSampleSize("mean_count", 0, 5, 2)).toBe(null);
		});

		it("test_ratio_requires_variance", () => {
			expect(calculateSampleSize("ratio", 10, 10, 2)).toBe(null);
			expect(calculateSampleSize("ratio", 10, 10, 2, 32)).toBe(1024);
		});

		it("test_returns_none_for_funnel_baseline_above_one", () => {
			// A conversion rate above 1 flips the (1 - p) term negative, so the sample size is negative.
			expect(calculateSampleSize("funnel", 1.5, 50, 2)).toBe(null);
		});

		it("test_returns_none_for_negative_variance", () => {
			// The delta method can return a negative variance, which yields a negative sample size.
			expect(calculateSampleSize("ratio", 10, 10, 2, -32)).toBe(null);
		});
	});

	describe("TestCalculateRunningTimeDays", () => {
		it.each([
			[6400, 100, 64],
			[1000, 300, 4], // ceil(3.33)
			[null, 100, null],
			[6400, 0, null],
			[6400, null, null],
		] as const)("test_running_time %s at %s", (size, rate, expected) => {
			expect(calculateRunningTimeDays(size, rate)).toBe(expected);
		});
	});
});

describe("PostHog's TestCalculateRunningTimeEndpoint, as its view composes the calculator", () => {
	/** `calculate_running_time`: the baseline and variance from the stats where not given, then the sample and days. */
	function calculated(input: {
		metric_type: Parameters<typeof calculateSampleSize>[0];
		minimum_detectable_effect: number;
		number_of_variants?: number;
		exposure_rate_per_day?: number;
		baseline_value?: number;
		baseline_stats?: BaselineStats;
	}) {
		const baseline = input.baseline_stats ?? null;
		const value =
			input.baseline_value ??
			(baseline ? calculateBaselineValue(baseline, input.metric_type) : null);
		let variance: number | null = null;
		if (value !== null) {
			variance = baseline
				? calculateVarianceFromStats(value, input.metric_type, baseline)
				: calculateVariance(input.metric_type, value);
		}
		const size =
			value === null
				? null
				: calculateSampleSize(
						input.metric_type,
						value,
						input.minimum_detectable_effect,
						input.number_of_variants ?? 2,
						variance,
					);
		return {
			baseline_value: value,
			variance,
			recommended_sample_size: size,
			recommended_running_time_days: calculateRunningTimeDays(size, input.exposure_rate_per_day),
		};
	}

	it.each([
		[
			"mean_count",
			{ metric_type: "mean_count", baseline_value: 4, minimum_detectable_effect: 5 },
			6400,
		],
		[
			"mean_sum_or_avg",
			{ metric_type: "mean_sum_or_avg", baseline_value: 50, minimum_detectable_effect: 5 },
			3200,
		],
		["funnel", { metric_type: "funnel", baseline_value: 0.1, minimum_detectable_effect: 50 }, 1152],
	] as const)("test_sample_size_from_baseline_value %s", (_name, payload, expected) => {
		expect(calculated(payload).recommended_sample_size).toBe(expected);
	});

	it("test_includes_running_time_when_exposure_rate_given", () => {
		expect(
			calculated({
				metric_type: "mean_count",
				baseline_value: 4,
				minimum_detectable_effect: 5,
				exposure_rate_per_day: 100,
			}),
		).toMatchObject({ recommended_sample_size: 6400, recommended_running_time_days: 64 });
	});

	it("test_running_time_is_null_without_exposure_rate", () => {
		expect(
			calculated({ metric_type: "funnel", baseline_value: 0.1, minimum_detectable_effect: 50 })
				.recommended_running_time_days,
		).toBe(null);
	});

	it("test_ratio_from_baseline_stats", () => {
		const body = calculated({
			metric_type: "ratio",
			minimum_detectable_effect: 10,
			baseline_stats: {
				number_of_samples: 10000,
				sum: 500000,
				sum_squares: 30000000,
				denominator_sum: 50000,
				denominator_sum_squares: 300000,
				numerator_denominator_sum_product: 2600000,
			},
		});
		expect(body.baseline_value as number).toBeCloseTo(10, 4);
		expect(body.variance as number).toBeCloseTo(32, 1);
		expect(body.recommended_sample_size).toBe(1024);
	});

	it("test_funnel_from_step_counts", () => {
		const body = calculated({
			metric_type: "funnel",
			minimum_detectable_effect: 50,
			baseline_stats: { number_of_samples: 1000, sum: 100, step_counts: [1000, 100] },
		});
		expect(body.baseline_value as number).toBeCloseTo(0.1, 4);
		expect(body.variance).toBe(null);
		expect(body.recommended_sample_size).toBe(1152);
	});
});

describe("PostHog's calculations.test.ts", () => {
	it("classifies mean count, mean sum, funnel, ratio and retention", () => {
		expect(calculatorMetricType({ type: "mean", source: { event: "evt", math: "total" } })).toBe(
			"mean_count",
		);
		expect(calculatorMetricType({ type: "mean", source: { event: "evt", math: "sum" } })).toBe(
			"mean_sum_or_avg",
		);
		expect(calculatorMetricType({ type: "funnel" })).toBe("funnel");
		expect(calculatorMetricType({ type: "ratio" })).toBe("ratio");
		expect(calculatorMetricType({ type: "retention" })).toBe("retention");
		// Plovent's: a mean with a threshold is a conversion, as its statistics read it.
		expect(
			calculatorMetricType({ type: "mean", source: { event: "evt", math: "sum" }, threshold: 3 }),
		).toBe("funnel");
	});

	it("requires a positive denominator_sum for ratio and retention, never blocks the rest", () => {
		for (const type of ["ratio", "retention"] as const) {
			expect(hasRequiredBaselineStats(type, { denominator_sum: 50000 })).toBe(true);
			expect(hasRequiredBaselineStats(type, { denominator_sum: 0 })).toBe(false);
			expect(hasRequiredBaselineStats(type, {})).toBe(false);
		}
		for (const type of ["funnel", "mean_count", "mean_sum_or_avg"] as const) {
			expect(hasRequiredBaselineStats(type, {})).toBe(true);
		}
	});

	it("sums baseline and variant sample counts, and none without results", () => {
		expect(
			calculateCurrentExposures({
				baseline: { number_of_samples: 1000 },
				variant_results: [{ number_of_samples: 900 }, { number_of_samples: 1100 }],
			}),
		).toBe(3000);
		expect(calculateCurrentExposures(null)).toBe(null);
	});

	it("returns exposures per day, none below the minimum elapsed window or without exposures", () => {
		expect(calculateExposureRate(1000, 10)).toBe(100);
		expect(calculateExposureRate(1000, 0.05)).toBe(null);
		expect(calculateExposureRate(null, 10)).toBe(null);
	});

	it("counts days elapsed, none without a start", () => {
		expect(calculateDaysElapsed(null, Date.now())).toBe(null);
		expect(calculateDaysElapsed(Date.parse("2020-01-01"), Date.now()) as number).toBeGreaterThan(0);
	});
});

describe("PostHog's runningTimeLogic's remainingDays", () => {
	it("is what is left at the rate so far: ten days in, 1,200 of 2,000 at 120 a day, 7", () => {
		// runningTimeLogic.test.ts's experiment: ten days in, 600 a variant, its estimate 2,000.
		expect(remainingDays(2000, 1200, 120, 10)).toBe(7);
		expect(remainingDays(2000, 2400, 120, 10)).toBe(0);
	});

	it("is the whole run under a day or a hundred exposed, and none for a target of nothing", () => {
		expect(remainingDays(2000, 50, 100, 0.5)).toBe(20);
		expect(remainingDays(2000, 90, 100, 5)).toBe(20);
		// "never persists a non-positive estimate": a negative sample has no days.
		expect(remainingDays(-2000, 1200, 120, 10)).toBe(null);
		expect(remainingDays(2000, 1200, null, 10)).toBe(null);
	});
});

describe("Plovent's sizing", () => {
	it("factors the experiment's own level and power, SciPy 1.18.1's", () => {
		scipy(normalQuantile(0.975), 1.959963984540054);
		scipy(normalQuantile(0.8), 0.8416212335729143);
		scipy(zFactor(0.05, 0.8), 15.697759468698177);
		scipy(zFactor(0.1, 0.9), 17.127694701335948);
		scipy(zFactor(0.01, 0.8), 23.35793634734836);
		scipy(zFactor(0.05, 0.9), 21.014846122881238);
		scipy(zFactor(0.1, 0.8), 12.365114464039532);
	});

	it("gives the textbook sample: a difference of half a standard deviation, 63 a group", () => {
		// n = 2(z₀.₉₇₅ + z₀.₈)²σ²/d² = 62.79 for σ = 1, d = 0.5.
		const n = samplePerVariant(
			{ metric_type: "mean_count", value: 1, variance: 1 },
			{ minimum_detectable_effect: 50, alpha: 0.05, power: 0.8 },
		);
		expect(n).toBe(63);
	});

	it("sizes a conversion by p(1 − p), as SciPy's quantiles give it", () => {
		const sized = (p: number, mde: number) =>
			samplePerVariant(
				{ metric_type: "funnel", value: p, variance: null },
				{ minimum_detectable_effect: mde, alpha: 0.05, power: 0.8 },
			);
		// SciPy: 3531.9958804570883, 5452.017535902701 and 34709.49038078819.
		expect(sized(0.1, 20)).toBe(3532);
		expect(sized(0.031, 30)).toBe(5453);
		expect(sized(0.005, 30)).toBe(34710);
		// PostHog's 16 for the same: 1152 in all, 576 a variant, where Plovent's 15.70 needs 566.
		expect(calculateSampleSize("funnel", 0.1, 50, 2)).toBe(1152);
		expect(sized(0.1, 50)).toBe(566);
	});

	it("sizes a mean by its variance as given, not PostHog's guess from its mean", () => {
		// PostHog's count of mean 4: variance 8, 3,200 a variant at 16; 3,140 at 15.70 (SciPy 3139.55).
		expect(
			samplePerVariant(
				{ metric_type: "mean_count", value: 4, variance: 8 },
				{ minimum_detectable_effect: 5, alpha: 0.05, power: 0.8 },
			),
		).toBe(3140);
		// Measured at 40, five times the guess: five times the sample.
		expect(
			samplePerVariant(
				{ metric_type: "mean_count", value: 4, variance: 40 },
				{ minimum_detectable_effect: 5, alpha: 0.05, power: 0.8 },
			),
		).toBe(15698);
	});

	it("never sizes under what the statistics take: 50 exposed, 5 conversions and 5 not", () => {
		const big = { minimum_detectable_effect: 500, alpha: 0.05, power: 0.8 };
		expect(samplePerVariant({ metric_type: "mean_count", value: 4, variance: 1 }, big)).toBe(50);
		// At 1% converting, 5 conversions a variant need 500.
		expect(samplePerVariant({ metric_type: "funnel", value: 0.01, variance: null }, big)).toBe(500);
	});

	it("sizes nothing from a baseline of nothing, all, or no spread", () => {
		const sizing = { minimum_detectable_effect: 30, alpha: 0.05, power: 0.8 };
		expect(samplePerVariant({ metric_type: "funnel", value: 0, variance: null }, sizing)).toBe(
			null,
		);
		expect(samplePerVariant({ metric_type: "funnel", value: 1, variance: null }, sizing)).toBe(
			null,
		);
		expect(samplePerVariant({ metric_type: "mean_count", value: 0, variance: 3 }, sizing)).toBe(
			null,
		);
		expect(samplePerVariant({ metric_type: "mean_count", value: 4, variance: 0 }, sizing)).toBe(
			null,
		);
	});

	it("sizes a sequential test by its confidence sequence: the least sample whose bound the effect passes with its power", () => {
		const sizing = {
			minimum_detectable_effect: 20,
			alpha: 0.05,
			power: 0.8,
			sequential: { tuning_parameter: 5000 },
		};
		const baseline = { metric_type: "funnel" as const, value: 0.1, variance: null };
		const n = samplePerVariant(baseline, sizing) as number;
		const d = 0.02;
		const v = 0.1 * 0.9;
		const zPower = normalQuantile(0.8);
		const passes = (k: number) =>
			Math.sqrt((2 * v) / k) * (Math.sqrt(sequentialBound(2 * k, 0.05)) + zPower) <= d;
		expect(passes(n)).toBe(true);
		expect(passes(n - 1)).toBe(false);
		// More than the fixed-horizon test's 3,532: the price of reading it at any time.
		expect(n).toBeGreaterThan(3532 * 1.5);
	});

	it("takes the slowest variant's days, at its share of the rollout", () => {
		// 22 eligible a day, all enrolled, an even split: 11 a variant.
		expect(daysToSample(110, 22, { rollout_percentage: 100, weights: [50, 50] })).toBe(10);
		// At 1%, a hundred times as long.
		expect(daysToSample(110, 22, { rollout_percentage: 1, weights: [50, 50] })).toBe(1000);
		// A 20/80 split: the 20% variant takes 2.5 times the even split's.
		expect(daysToSample(110, 22, { rollout_percentage: 100, weights: [20, 80] })).toBe(25);
		expect(daysToSample(110, null, { rollout_percentage: 100, weights: [50, 50] })).toBe(null);
		expect(daysToSample(null, 22, { rollout_percentage: 100, weights: [50, 50] })).toBe(null);
	});

	it("takes a flag rollout's smaller side to its guardrails' bar", () => {
		// 20 a day: at 5% served, 1 a day served; 100 days to 100 of them.
		expect(rolloutDays(100, 20, 5)).toBe(100);
		// At 50% both sides fill alike; past it the missed side is the smaller.
		expect(rolloutDays(100, 20, 50)).toBe(10);
		expect(rolloutDays(100, 20, 80)).toBe(25);
		// At 100% none are missed: nothing to compare with.
		expect(rolloutDays(100, 20, 100)).toBe(null);
		expect(rolloutDays(100, 20, 0)).toBe(null);
	});
});

describe("what a guardrail's sequential test can see", () => {
	const test = (difference: "absolute" | "relative") => ({
		alpha: 0.05,
		difference_type: difference,
		sequential: true,
		tuning_parameter: 5000,
	});
	/** Whether the exceptions guardrail's test breaches, a clean control against `k` of `treated` throwing once. */
	const breaches = (k: number, treated: number, control: number) =>
		frequentistTest(sampleMean(treated, k, k), sampleMean(control, 0, 0), test("absolute"))
			.is_significant;
	const rise = (variance: number, treated: number, control: number, mean = 0) =>
		detectableShift({
			mean,
			variance,
			treated,
			control,
			alpha: 0.05,
			way: "up",
			difference: "absolute",
			shape: "count",
		}) as number;

	it("over a clean control, the share of those treated throwing that breaches", () => {
		for (const [treated, control] of [
			[100, 100],
			[300, 300],
			[50, 950],
			[1000, 1000],
		] as const) {
			const k = rise(0, treated, control) * treated;
			// The test itself agrees within one person either side: its own variance takes n − 1.
			expect(breaches(Math.ceil(k) + 1, treated, control), `${treated}/${control}`).toBe(true);
			expect(breaches(Math.floor(k) - 1, treated, control), `${treated}/${control}`).toBe(false);
		}
		// At the guardrails' bar, a hundred a side, a fifth of those served throwing.
		expect(rise(0, 100, 100)).toBeCloseTo(0.2064, 3);
	});

	it("over a control that throws too, a rise the test sees at the control's spread", () => {
		// One in ten throws in each side's control: 0.1 a person, variance 0.09.
		const k = rise(0.09, 400, 400, 0.1) * 400;
		const control = sampleMean(400, 40, 40);
		const significant = (more: number) =>
			frequentistTest(sampleMean(400, 40 + more, 40 + more), control, test("absolute"))
				.is_significant;
		expect(significant(Math.ceil(k) + 2)).toBe(true);
		expect(significant(Math.floor(k) - 2)).toBe(false);
	});

	it("sizes a relative move either way as the test reads it, and none over a control of nothing", () => {
		const control = proportion(500, 50);
		const significant = (converted: number) =>
			frequentistTest(proportion(500, converted), control, test("relative")).is_significant;
		const shift = (way: "up" | "down") =>
			detectableShift({
				mean: 0.1,
				variance: 0.09,
				treated: 500,
				control: 500,
				alpha: 0.05,
				way,
				difference: "relative",
				shape: "proportion",
			}) as number;
		// A fall: fewer converting, its own spread narrower.
		const down = 50 * (1 - shift("down"));
		expect(significant(Math.floor(down) - 1)).toBe(true);
		expect(significant(Math.ceil(down) + 1)).toBe(false);
		// A rise must be larger: the treated mean's square weighs the control's spread.
		const up = 50 * (1 + shift("up"));
		expect(significant(Math.ceil(up) + 1)).toBe(true);
		expect(significant(Math.floor(up) - 1)).toBe(false);
		expect(shift("up")).toBeGreaterThan(shift("down"));
		expect(
			detectableShift({
				mean: 0,
				variance: 0,
				treated: 500,
				control: 500,
				alpha: 0.05,
				way: "down",
				difference: "relative",
				shape: "mean",
			}),
		).toBe(null);
	});
});
