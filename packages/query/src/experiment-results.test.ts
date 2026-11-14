/**
 * An experiment's results from its sums, held to PostHog's tests (MIT,
 * (c) PostHog Inc.), commit 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2,
 * `products/experiments/backend/hogql_queries/test/`: `test_stats_config.py`
 * and `test_experiment_utils.py`, `experiment_query_runner/test_add_missing_variants.py`,
 * and to what its code gives on their inputs with SciPy 1.18.1. PostHog falls back to defaults where its stored config
 * is out of range; this API refuses such a question instead
 * (`experiments.node.test.ts`).
 */

import { describe, expect, it } from "vitest";
import {
	addMissingVariants,
	aggregateAcrossBreakdowns,
	baselineOf,
	type BayesianVariant,
	experimentAnswer,
	experimentResults,
	type FrequentistVariant,
	type MaturityReading,
	maturityReadingOf,
	type StatsSettings,
	statisticOf,
	validateVariant,
	type VariantResult,
} from "./experiment-results.ts";
import { DEFAULT_SEQUENTIAL_TUNING_PARAMETER, StatisticError } from "./experiment-stats.ts";
import {
	type BrokenDownSums,
	type ExperimentMetric,
	maturityWindowOf,
	type VariantSums,
	withinVisitDay,
} from "./experiments.ts";

const BAYESIAN: StatsSettings = {
	method: "bayesian",
	ci_level: 0.95,
	alpha: 0.05,
	difference_type: "relative",
	sequential: false,
	tuning_parameter: DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
};
const FREQUENTIST: StatsSettings = { ...BAYESIAN, method: "frequentist" };

const sums = (key: string, n: number, sum: number, sumSquares: number): VariantSums => ({
	key,
	number_of_samples: n,
	sum,
	sum_squares: sumSquares,
});

/** Within 1e-12 of SciPy's, relatively. */
function scipy(got: number | null | undefined, want: number): void {
	expect(Math.abs((got as number) - want) / Math.abs(want), `${got} against ${want}`).toBeLessThan(
		1e-12,
	);
}

const MEAN = { kind: "mean" } as const;
const SET_A = [sums("control", 1000, 100, 10500), sums("test", 1000, 120, 14500)];
const SET_B = [sums("control", 1000, 1000, 105000), sums("test", 1000, 1200, 145000)];

describe("the statistics a metric's sums give: test_stats_config.py", () => {
	it("frequentist, by default: a confidence interval and a p-value", () => {
		const result = experimentResults(MEAN, SET_A, "control", FREQUENTIST);
		expect(result.baseline.key).toBe("control");
		const test = result.variant_results[0] as FrequentistVariant;
		expect(test.method).toBe("frequentist");
		scipy(test.p_value, 0.9075006441725391);
		scipy(test.confidence_interval?.[0], -3.1753323392051653);
		scipy(test.confidence_interval?.[1], 3.575332339205165);
		expect(test.significant).toBe(false);
		scipy(test.delta, (-3.1753323392051653 + 3.575332339205165) / 2);
	});

	it("Bayesian, by default: the chance to win and a credible interval", () => {
		const test = experimentResults(MEAN, SET_A, "control", BAYESIAN)
			.variant_results[0] as BayesianVariant;
		expect(test.method).toBe("bayesian");
		scipy(test.chance_to_win, 0.5462556665278941);
		scipy(test.credible_interval?.[0], -3.173235292984205);
		scipy(test.credible_interval?.[1], 3.5732352929842044);
	});

	it("test_bayesian_custom_ci_level: 0.99 wider than 0.90", () => {
		const at = (ci_level: number) =>
			(
				experimentResults(MEAN, SET_B, "control", { ...BAYESIAN, ci_level })
					.variant_results[0] as BayesianVariant
			).credible_interval as [number, number];
		const [low90, high90] = at(0.9);
		const [low99, high99] = at(0.99);
		scipy(low90, -0.6912824413986919);
		scipy(high90, 1.0912824413986915);
		scipy(low99, -1.1957420846913374);
		scipy(high99, 1.5957420846913373);
		expect(high99 - low99).toBeGreaterThan(high90 - low90);
	});

	it("sequential: a wider interval than the fixed test's, and its own p-value", () => {
		const fixed = experimentResults(MEAN, SET_B, "control", FREQUENTIST)
			.variant_results[0] as FrequentistVariant;
		scipy(fixed.p_value, 0.7120946548202403);
		scipy(fixed.confidence_interval?.[0], -0.8626887297780894);
		scipy(fixed.confidence_interval?.[1], 1.2626887297780893);
		const sequential = experimentResults(MEAN, SET_B, "control", {
			...FREQUENTIST,
			sequential: true,
		}).variant_results[0] as FrequentistVariant;
		expect(sequential.p_value).toBe(1);
		scipy(sequential.confidence_interval?.[0], -1.492654841499876);
		scipy(sequential.confidence_interval?.[1], 1.8926548414998758);
	});

	it.each([
		["very_small_sample", sums("control", 1, 0.5, 0.25), sums("test", 1, 0.3, 0.09)],
		["zero_baseline_sum", sums("control", 100, 0, 0), sums("test", 100, 50, 2600)],
		["zero_variance", sums("control", 100, 100, 100), sums("test", 100, 100, 100)],
	])("%s: the sums, and no statistics", (_name, control, test) => {
		for (const settings of [FREQUENTIST, BAYESIAN]) {
			const result = experimentResults(MEAN, [control, test], "control", settings);
			const variant = result.variant_results[0] as unknown as Record<string, unknown>;
			expect(variant).toMatchObject({ sum: test.sum, number_of_samples: test.number_of_samples });
			expect(variant.significant).toBeNull();
			expect(variant.delta).toBeNull();
			if (settings.method === "frequentist") {
				expect([variant.p_value, variant.confidence_interval]).toEqual([null, null]);
			} else {
				expect([variant.chance_to_win, variant.credible_interval]).toEqual([null, null]);
			}
		}
	});

	it("the baseline: the one asked, else control where there is one, else the first", () => {
		expect(baselineOf(undefined, ["control", "test"])).toBe("control");
		expect(baselineOf("test", ["control", "test"])).toBe("test");
		expect(baselineOf(undefined, ["variant_a", "variant_b"])).toBe("variant_a");
		expect(baselineOf(undefined, ["test", "control"])).toBe("control");
		const result = experimentResults(MEAN, SET_A, "test", FREQUENTIST);
		expect([result.baseline.key, result.variant_results.map((v) => v.key)]).toEqual([
			"test",
			["control"],
		]);
		expect(() => experimentResults(MEAN, SET_A, "nonexistent", FREQUENTIST)).toThrow(
			new StatisticError(
				"No exposures for the 'nonexistent' variant yet. Results can be calculated once it has data.",
			),
		);
	});
});

describe("what a variant needs for statistics: test_experiment_utils.py's TestValidateVariantResult", () => {
	it.each([
		[
			"retention with 4 conversions",
			{ kind: "retention" },
			{ ...sums("t", 100, 4, 4), denominator_sum: 100 },
			["not-enough-metric-data"],
		],
		[
			"retention with 5",
			{ kind: "retention" },
			{ ...sums("t", 100, 5, 5), denominator_sum: 100 },
			[],
		],
		["a funnel with 3", { kind: "funnel" }, sums("t", 100, 3, 3), ["not-enough-metric-data"]],
		[
			"a ratio without a denominator",
			{ kind: "ratio" },
			{ ...sums("t", 100, 50, 75), denominator_sum: 0 },
			["not-enough-metric-data"],
		],
		[
			"a ratio with none at all",
			{ kind: "ratio" },
			sums("t", 100, 50, 75),
			["not-enough-metric-data"],
		],
		[
			"a ratio with one",
			{ kind: "ratio" },
			{ ...sums("t", 100, 50, 75), denominator_sum: 200 },
			[],
		],
		["a mean of 2.5", { kind: "mean" }, sums("t", 100, 2.5, 10), []],
		[
			"retention of 30",
			{ kind: "retention" },
			{ ...sums("t", 30, 10, 10), denominator_sum: 30 },
			["not-enough-exposures"],
		],
	] as const)("%s", (_name, metric, variant, failures) => {
		expect(validateVariant(variant, metric).validation_failures).toEqual(failures);
	});

	it("a baseline whose sum is 0", () => {
		expect(validateVariant(sums("c", 100, 0, 0), MEAN, true).validation_failures).toEqual([
			"baseline-mean-is-zero",
		]);
	});

	it("a baseline whose sum is 0, for an absolute difference, which divides by nothing (Plovent's)", () => {
		expect(
			validateVariant(sums("c", 100, 0, 0), MEAN, true, "absolute").validation_failures,
		).toEqual([]);
		const settings = {
			method: "frequentist" as const,
			ci_level: 0.95,
			alpha: 0.05,
			difference_type: "absolute" as const,
			sequential: true,
			tuning_parameter: 5000,
		};
		const judged = experimentResults(
			MEAN,
			[sums("c", 300, 0, 0), sums("t", 300, 45, 45)],
			"c",
			settings,
		);
		expect(judged.baseline.validation_failures).toEqual([]);
		expect(judged.variant_results[0]).toMatchObject({ significant: true });
		expect(judged.variant_results[0]?.delta).toBeCloseTo(0.15, 6);
	});

	it("TestMetricVariantToStatistic: a threshold is a proportion, its sum whole", () => {
		expect(statisticOf({ kind: "mean", threshold: true }, sums("t", 10, 4, 4))).toEqual({
			kind: "proportion",
			n: 10,
			sum: 4,
		});
		expect(statisticOf(MEAN, sums("t", 10, 4, 4))).toEqual({
			kind: "mean",
			n: 10,
			sum: 4,
			sum_squares: 4,
		});
	});
});

const row = (breakdown: string[] | null, sums: VariantSums): BrokenDownSums => ({
	breakdown,
	sums,
});

describe("the variants no one saw: test_add_missing_variants.py", () => {
	const KEYS = ["control", "test"];

	it("test_no_missing_variants, test_preserves_existing_variants", () => {
		const rows = [
			row(null, sums("control", 100, 250, 750)),
			row(null, sums("test", 150, 400, 1200)),
		];
		expect(addMissingVariants(rows, KEYS)).toEqual(rows);
	});

	it("test_missing_variant_without_breakdown: after the rest, none of anything", () => {
		expect(addMissingVariants([row(null, sums("control", 100, 250, 750))], KEYS)).toEqual([
			row(null, sums("control", 100, 250, 750)),
			row(null, sums("test", 0, 0, 0)),
		]);
	});

	it("test_multiple_missing_variants_without_breakdown", () => {
		const got = addMissingVariants(
			[row(null, sums("control", 100, 250, 750))],
			["control", "test", "test-2"],
		);
		expect(got.map((one) => one.sums.key)).toEqual(["control", "test", "test-2"]);
	});

	it.each([
		["test_missing_variant_with_single_breakdown", [["Chrome"], ["Safari"]]],
		[
			"test_missing_variant_with_multiple_breakdowns",
			[
				["MacOS", "Chrome"],
				["Windows", "Firefox"],
			],
		],
	])("%s: in every combination there is", (_name, combinations) => {
		const rows = combinations.map((tuple) => row(tuple, sums("control", 50, 100, 300)));
		const got = addMissingVariants(rows, KEYS);
		expect(got.slice(2)).toEqual(combinations.map((tuple) => row(tuple, sums("test", 0, 0, 0))));
	});

	it("test_empty_variants_list, with a breakdown or none: alone", () => {
		expect(addMissingVariants([], KEYS)).toEqual([
			row(null, sums("control", 0, 0, 0)),
			row(null, sums("test", 0, 0, 0)),
		]);
	});

	it("test_creates_unique_objects_per_breakdown", () => {
		const rows = ["Chrome", "Safari", "Firefox"].map((browser) =>
			row([browser], sums("control", 50, 100, 300)),
		);
		const added = addMissingVariants(rows, KEYS).slice(3);
		expect(new Set(added.map((one) => one.sums)).size).toBe(3);
	});

	it("test_with_holdout_variant: only the flag's variants, a holdout none", () => {
		const got = addMissingVariants([row(null, sums("control", 100, 250, 750))], KEYS);
		expect(got.map((one) => one.sums.key)).toEqual(["control", "test"]);
	});
});

describe("each variant's sums over every combination: TestAggregateVariantsAcrossBreakdowns", () => {
	it("test_aggregate_mean_metrics_multiple_breakdowns", () => {
		const got = aggregateAcrossBreakdowns([
			row(["Chrome"], sums("control", 100, 250, 750)),
			row(["Chrome"], sums("test", 120, 300, 900)),
			row(["Safari"], sums("control", 80, 200, 600)),
			row(["Safari"], sums("test", 90, 220, 700)),
		]);
		expect(got).toEqual([sums("control", 180, 450, 1350), sums("test", 210, 520, 1600)]);
	});

	it("test_aggregate_funnel_metrics_step_counts: step by step", () => {
		const got = aggregateAcrossBreakdowns([
			row(["Chrome"], { ...sums("control", 100, 80, 80), step_counts: [100, 85, 80] }),
			row(["Safari"], { ...sums("control", 80, 60, 60), step_counts: [80, 70, 60] }),
		]);
		expect(got).toEqual([{ ...sums("control", 180, 140, 140), step_counts: [180, 155, 140] }]);
	});

	it("test_aggregate_ratio_metrics_denominator_fields", () => {
		const ratio = (n: number, s: number, ss: number, ds: number, dss: number, p: number) => ({
			...sums("control", n, s, ss),
			denominator_sum: ds,
			denominator_sum_squares: dss,
			numerator_denominator_sum_product: p,
		});
		expect(
			aggregateAcrossBreakdowns([
				row(["Chrome"], ratio(100, 50, 75, 200, 500, 120)),
				row(["Safari"], ratio(80, 40, 60, 150, 400, 90)),
			]),
		).toEqual([ratio(180, 90, 135, 350, 900, 210)]);
	});

	it("test_aggregate_multiple_variants_multiple_breakdowns", () => {
		const got = aggregateAcrossBreakdowns([
			row(["Chrome"], sums("control", 100, 250, 750)),
			row(["Chrome"], sums("test", 120, 300, 900)),
			row(["Chrome"], sums("test-2", 110, 280, 850)),
			row(["Safari"], sums("control", 80, 200, 600)),
			row(["Safari"], sums("test", 90, 220, 700)),
			row(["Safari"], sums("test-2", 85, 210, 650)),
		]);
		expect(got.map((one) => [one.key, one.number_of_samples, one.sum])).toEqual([
			["control", 180, 450],
			["test", 210, 520],
			["test-2", 195, 490],
		]);
	});

	it("test_single_breakdown_no_aggregation_needed, test_none_breakdown_values_ignored_in_grouping", () => {
		for (const breakdown of [["Chrome"], null]) {
			const got = aggregateAcrossBreakdowns([
				row(breakdown, sums("control", 100, 250, 750)),
				row(breakdown, sums("test", 120, 300, 900)),
			]);
			expect(got).toEqual([sums("control", 100, 250, 750), sums("test", 120, 300, 900)]);
		}
	});

	it("test_empty_variants_list", () => {
		expect(aggregateAcrossBreakdowns([])).toEqual([]);
	});

	it("test_preserves_variant_key_grouping, test_aggregate_multiple_breakdown_dimensions", () => {
		expect(
			aggregateAcrossBreakdowns(
				["Chrome", "Safari", "Firefox"].map((browser) =>
					row([browser], sums("control", 50, 100, 200)),
				),
			),
		).toEqual([sums("control", 150, 300, 600)]);
		expect(
			aggregateAcrossBreakdowns([
				row(["MacOS", "Chrome"], sums("control", 50, 100, 200)),
				row(["MacOS", "Safari"], sums("control", 40, 80, 160)),
				row(["Windows", "Chrome"], sums("control", 60, 120, 240)),
				row(["Windows", "Firefox"], sums("control", 30, 60, 120)),
			]),
		).toEqual([sums("control", 180, 360, 720)]);
	});

	it("a variant's first row without steps, as one added for no one: none of them, PostHog's", () => {
		const got = aggregateAcrossBreakdowns([
			row(["Chrome"], sums("test", 0, 0, 0)),
			row(["Safari"], { ...sums("test", 10, 4, 4), step_counts: [4] }),
		]);
		expect(got).toEqual([sums("test", 10, 4, 4)]);
	});
});

describe("an answer with breakdowns: experiment_query_runner.py's _calculate", () => {
	it("each combination in its values' order, its missing variants after the rest; the overall of all", () => {
		const got = experimentAnswer(
			MEAN,
			[
				row(["Safari"], sums("control", 1, 20, 400)),
				row(["Chrome"], sums("control", 2, 20, 200)),
				row(["Chrome"], sums("test", 2, 30, 450)),
			],
			["control", "test"],
			"control",
			FREQUENTIST,
		);
		expect(got.breakdown_results?.map((one) => one.breakdown_value)).toEqual([
			["Chrome"],
			["Safari"],
		]);
		const safari = got.breakdown_results?.[1];
		expect([
			safari?.baseline.number_of_samples,
			safari?.variants.map((v) => [v.key, v.number_of_samples]),
		]).toEqual([1, [["test", 0]]]);
		expect([got.baseline.number_of_samples, got.baseline.sum, got.variant_results[0]?.sum]).toEqual(
			[3, 40, 30],
		);
	});
});

describe("a sampled project's sums (Plovent's, API.md §3.10)", () => {
	/** Sums of people each standing for `rate`: their copies', and their weights squared. */
	const sampled = (one: VariantSums, rate: number): VariantSums => ({
		key: one.key,
		number_of_samples: one.number_of_samples * rate,
		sum: one.sum * rate,
		sum_squares: one.sum_squares * rate,
		weight_sum_squares: one.number_of_samples * rate * rate,
	});
	/** What its statistics say, its sums aside. */
	const said = (variant: VariantResult | undefined) =>
		variant && {
			interval:
				variant.method === "bayesian" ? variant.credible_interval : variant.confidence_interval,
			chance: variant.method === "bayesian" ? variant.chance_to_win : variant.p_value,
			significant: variant.significant,
			delta: variant.delta,
			failures: variant.validation_failures,
		};

	it("takes the statistics of the kept, each one draw, and shows the sums of those they stand for", () => {
		for (const settings of [BAYESIAN, FREQUENTIST, { ...FREQUENTIST, sequential: true }]) {
			const kept = experimentResults(MEAN, SET_A, "control", settings);
			const got = experimentResults(
				MEAN,
				SET_A.map((one) => sampled(one, 8)),
				"control",
				settings,
			);
			expect(said(got.variant_results[0])).toEqual(said(kept.variant_results[0]));
			expect(got.variant_results[0]).toMatchObject({
				number_of_samples: 8000,
				sum: 960,
				weight_sum_squares: 64_000,
			});
		}
	});

	it("counts the draws a variant needs: 50 exposed, 5 conversions", () => {
		const funnel = { kind: "funnel" } as const;
		// 49 kept, each standing for 8: 392 exposed, but 49 draws.
		expect(validateVariant(sampled(sums("c", 49, 10, 10), 8), funnel).validation_failures).toEqual([
			"not-enough-exposures",
		]);
		expect(validateVariant(sampled(sums("c", 50, 4, 4), 8), funnel).validation_failures).toEqual([
			"not-enough-metric-data",
		]);
		expect(validateVariant(sampled(sums("c", 50, 5, 5), 8), funnel).validation_failures).toEqual(
			[],
		);
	});

	it("weighs each kept one by Kish's effective sample where their weights differ", () => {
		// 100 kept at 1, 100 at 4: 500 exposed, Σw² 1,700, so (500)² / 1,700 = 147 draws.
		const mixed: VariantSums = { ...sums("c", 500, 100, 300), weight_sum_squares: 1700 };
		const stat = statisticOf(MEAN, mixed);
		expect(stat.n).toBeCloseTo(250_000 / 1700, 12);
		expect(stat.kind === "mean" && stat.sum / stat.n).toBeCloseTo(0.2, 12);
	});

	it("adds a sampled combination's weights squared to an unsampled one's exposed", () => {
		const got = aggregateAcrossBreakdowns([
			row(["Chrome"], sums("test", 10, 1, 1)),
			row(["Safari"], { ...sums("test", 40, 4, 4), weight_sum_squares: 160 }),
		]);
		expect(got).toEqual([{ ...sums("test", 50, 5, 5), weight_sum_squares: 170 }]);
		// None sampled: none.
		expect(
			aggregateAcrossBreakdowns([
				row(["Chrome"], sums("test", 10, 1, 1)),
				row(["Safari"], sums("test", 40, 4, 4)),
			]),
		).toEqual([sums("test", 50, 5, 5)]);
	});
});

describe("cookieless visitors' rows (API.md §5.46)", () => {
	const row = (
		key: string,
		samples: number,
		sum: number,
		segment: "stable" | "cookieless",
	): BrokenDownSums => ({
		breakdown: null,
		segment,
		sums: { key, number_of_samples: samples, sum, sum_squares: sum },
	});
	const rows = [
		row("control", 100, 10, "stable"),
		row("test", 100, 20, "stable"),
		row("control", 60, 6, "cookieless"),
		row("test", 40, 8, "cookieless"),
	];
	const funnel = { kind: "funnel" } as const;

	it("held in the control: the verdict is the stable visitors', the visit days counted as held out", () => {
		const answer = experimentAnswer(funnel, rows, ["control", "test"], "control", BAYESIAN, {
			mode: "control",
			counted: false,
		});
		expect(answer.baseline).toMatchObject({ number_of_samples: 100, sum: 10 });
		expect(answer.variant_results[0]).toMatchObject({ number_of_samples: 100, sum: 20 });
		expect(answer.cookieless).toEqual({ mode: "control", units: "stable", held_out: 100 });
	});

	it("visit days counted: the verdict is both segments', each segment's own beside it", () => {
		const answer = experimentAnswer(funnel, rows, ["control", "test"], "control", BAYESIAN, {
			mode: "visit_days",
			counted: true,
		});
		expect(answer.baseline).toMatchObject({ number_of_samples: 160, sum: 16 });
		expect(answer.variant_results[0]).toMatchObject({ number_of_samples: 140, sum: 28 });
		expect(answer.cookieless).toMatchObject({
			mode: "visit_days",
			units: "stable_and_visit_days",
			exposed: { stable: 200, cookieless: 100 },
		});
		expect(answer.cookieless?.segments?.stable.baseline).toMatchObject({ number_of_samples: 100 });
		expect(answer.cookieless?.segments?.cookieless.variant_results[0]).toMatchObject({
			number_of_samples: 40,
			sum: 8,
		});
	});

	it("visit days, a metric spanning days: the verdict is the stable visitors', the visit days left out", () => {
		const answer = experimentAnswer(funnel, rows, ["control", "test"], "control", BAYESIAN, {
			mode: "visit_days",
			counted: false,
		});
		expect(answer.baseline).toMatchObject({ number_of_samples: 100 });
		expect(answer.cookieless).toEqual({
			mode: "visit_days",
			units: "stable",
			exposed: { stable: 200, cookieless: 100 },
			left_out: 100,
		});
	});

	it("adds a combination's segments within its breakdown, and gives a segment no one saw nothing", () => {
		const broken = rows.map((one) => ({ ...one, breakdown: ["US"] }));
		const answer = experimentAnswer(
			funnel,
			[...broken, row("control", 5, 1, "stable"), row("test", 5, 1, "stable")].map((one, i) =>
				i >= 4 ? { ...one, breakdown: ["UK"] } : one,
			),
			["control", "test"],
			"control",
			BAYESIAN,
			{ mode: "visit_days", counted: true },
		);
		const us = answer.breakdown_results?.find((one) => one.breakdown_value[0] === "US");
		expect(us?.baseline).toMatchObject({ number_of_samples: 160 });
		expect(answer.baseline).toMatchObject({ number_of_samples: 165 });
	});
});

describe("a metric within a visit's day", () => {
	const source = { event: "purchase", math: "sum" as const, property: "amount" };
	it("is one with a conversion window of a day or less", () => {
		expect(withinVisitDay({ kind: "mean", source, window_s: 3_600 })).toBe(true);
		expect(withinVisitDay({ kind: "mean", source, window_s: 86_400 })).toBe(true);
		expect(withinVisitDay({ kind: "mean", source, window_s: 86_401 })).toBe(false);
		// No window reads to the experiment's end: no daily id lasts so long.
		expect(withinVisitDay({ kind: "mean", source, window_s: 0 })).toBe(false);
		expect(
			withinVisitDay({ kind: "funnel", steps: [{ event: "a" }], order: "ordered", window_s: 0 }),
		).toBe(false);
	});

	it("is a retention counted in hours or less, ending within a day of its start", () => {
		const retention = (unit: "hour" | "day", end: number) =>
			({
				kind: "retention",
				start: "exposure",
				completion: { event: "purchase" },
				retention: { start: 0, end, unit },
				start_handling: "first_seen",
				window_s: 0,
				zone: "UTC",
			}) as const;
		expect(withinVisitDay(retention("hour", 12))).toBe(true);
		expect(withinVisitDay(retention("hour", 25))).toBe(false);
		expect(withinVisitDay(retention("day", 1))).toBe(false);
	});
});

describe("how much of a windowed metric's sample has matured (API.md §5.18)", () => {
	const READING: MaturityReading = {
		window: { anchor: "exposure", amount: 7, unit: "day" },
		only_matured: false,
		as_of: "2020-01-16T12:00:00.000Z",
	};
	const aging = (key: string, n: number, pending: number): VariantSums => ({
		...sums(key, n, n / 10, n / 10),
		pending_samples: pending,
	});

	it("reads each arm's matured from its exposed and those still within their window", () => {
		const answer = experimentAnswer(
			MEAN,
			[row(null, aging("control", 100, 40)), row(null, aging("test", 300, 60))],
			["control", "test"],
			"control",
			BAYESIAN,
			undefined,
			[],
			READING,
		);
		expect(answer.maturity).toEqual({
			...READING,
			exposed: 400,
			matured: 300,
			share: 0.75,
			arms: [
				{ key: "control", exposed: 100, matured: 60, share: 0.6 },
				{ key: "test", exposed: 300, matured: 240, share: 0.8 },
			],
		});
		// Its sums keep them, as the answer shows its variants.
		expect(answer.baseline.pending_samples).toBe(40);
	});

	it("reads the matured alone as its samples, and the maturing beside them, with `only_matured`", () => {
		const answer = experimentAnswer(
			MEAN,
			[row(null, aging("control", 60, 40))],
			["control", "test"],
			"control",
			BAYESIAN,
			undefined,
			[],
			{ ...READING, only_matured: true },
		);
		expect(answer.maturity?.arms).toEqual([
			{ key: "control", exposed: 100, matured: 60, share: 0.6 },
			// A variant no one saw: none exposed, no share.
			{ key: "test", exposed: 0, matured: 0, share: null },
		]);
	});

	it("adds every combination's maturing, and each segment's", () => {
		const answer = experimentAnswer(
			MEAN,
			[
				row(["Chrome"], aging("control", 50, 10)),
				row(["Safari"], aging("control", 50, 30)),
				row(["Chrome"], aging("test", 60, 0)),
			],
			["control", "test"],
			"control",
			BAYESIAN,
			undefined,
			[],
			READING,
		);
		expect(answer.maturity?.arms[0]).toEqual({
			key: "control",
			exposed: 100,
			matured: 60,
			share: 0.6,
		});
		expect(answer.breakdown_results?.[1]?.baseline.pending_samples).toBe(30);
	});

	it("says nothing where no reading is given: a metric without a window", () => {
		const answer = experimentAnswer(
			MEAN,
			[row(null, sums("control", 100, 10, 10))],
			["control"],
			"control",
			BAYESIAN,
		);
		expect(answer.maturity).toBeUndefined();
	});

	it("takes each kind's window: a conversion window from the exposure, a retention's from its start", () => {
		const source = { event: "purchase", math: "total" } as const;
		const retention = (start: "exposure" | { event: string }, end: number): ExperimentMetric => ({
			kind: "retention",
			start,
			completion: { event: "purchase" },
			retention: { start: 0, end, unit: "week" },
			start_handling: "first_seen",
			window_s: 0,
			zone: "UTC",
		});
		expect(maturityWindowOf({ kind: "mean", source, window_s: 7 * 86_400 })).toEqual({
			anchor: "exposure",
			amount: 7,
			unit: "day",
		});
		expect(
			maturityWindowOf({
				kind: "ratio",
				numerator: source,
				denominator: source,
				window_s: 5400,
			}),
		).toEqual({ anchor: "exposure", amount: 90, unit: "minute" });
		expect(
			maturityWindowOf({ kind: "funnel", steps: [source], order: "ordered", window_s: 61 }),
		).toEqual({ anchor: "exposure", amount: 61, unit: "second" });
		// No window: read to the end, which every one of them has reached.
		expect(maturityWindowOf({ kind: "mean", source, window_s: 0 })).toBeNull();
		expect(
			maturityWindowOf({ kind: "funnel", steps: [source], order: "ordered", window_s: 0 }),
		).toBeNull();
		expect(maturityWindowOf(retention("exposure", 2))).toEqual({
			anchor: "exposure",
			amount: 2,
			unit: "week",
		});
		expect(maturityWindowOf(retention({ event: "signup" }, 2))).toEqual({
			anchor: "start",
			amount: 2,
			unit: "week",
		});
		expect(maturityWindowOf(retention({ event: "signup" }, 0))).toBeNull();
		const now = new Date("2020-01-16T12:00:00Z");
		expect(maturityReadingOf(retention("exposure", 2), { matured: true, now })).toEqual({
			window: { anchor: "exposure", amount: 2, unit: "week" },
			only_matured: true,
			as_of: "2020-01-16T12:00:00.000Z",
		});
		expect(maturityReadingOf({ kind: "mean", source, window_s: 0 }, { now })).toBeUndefined();
	});
});
