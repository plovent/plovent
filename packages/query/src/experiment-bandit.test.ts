/**
 * A bandit's results read by version (API.md §5.59; `experiment-bandit.ts`):
 * each arm's mean by version, weighted by each version's share of everyone
 * exposed, against the control's, and its variance pooled within versions;
 * the answer's statistics made again of them, its sums left pooled; and the
 * verdict naming no bandit's winner before a week, saying it is approximate.
 */

import { describe, expect, it } from "vitest";
import {
	armEstimates,
	BANDIT_NOTE,
	banditAnswer,
	type EpochRow,
	stratifiedComparison,
	stratifiedPair,
	withoutEpochs,
} from "./experiment-bandit.ts";
import { experimentAnswer, type StatsSettings } from "./experiment-results.ts";
import { BANDIT_VERDICT_NOTE, BANDIT_WINNER_DAYS, verdictOf } from "./experiment-verdict.ts";
import type { BrokenDownSums, VariantSums } from "./experiments.ts";

const conversions = (key: string, n: number, converted: number): VariantSums => ({
	key,
	number_of_samples: n,
	sum: converted,
	sum_squares: converted,
});

const FUNNEL = { kind: "funnel" as const };
const FREQUENTIST: StatsSettings = {
	method: "frequentist",
	ci_level: 0.95,
	alpha: 0.05,
	difference_type: "absolute",
	sequential: false,
	tuning_parameter: 5000,
};

/**
 * Simpson's trap: the base rate falls from 20% to 5% between two versions,
 * and the bandit gives `b` most of the second. Both arms convert as the
 * control does in each version: no effect at all.
 */
const TRAP: EpochRow[] = [
	{ key: "control", epoch: 0, sums: conversions("control", 1_000, 200) },
	{ key: "b", epoch: 0, sums: conversions("b", 1_000, 200) },
	{ key: "control", epoch: 1, sums: conversions("control", 1_000, 50) },
	{ key: "b", epoch: 1, sums: conversions("b", 9_000, 450) },
];

describe("a bandit's estimate by version", () => {
	it("weighs each version by its share of everyone exposed, so a moving split leaves no effect where there is none", () => {
		const pair = stratifiedPair(
			FUNNEL,
			TRAP.slice(0, 1).concat(TRAP[2] as EpochRow),
			[TRAP[1], TRAP[3]] as EpochRow[],
			TRAP,
		);
		if (!pair) throw new Error("a pair expected");
		// Version 0 is 2,000 of 12,000; version 1 10,000.
		const expected = (2 / 12) * 0.2 + (10 / 12) * 0.05;
		expect(pair.control.mean).toBeCloseTo(expected, 12);
		expect(pair.treatment.mean).toBeCloseTo(expected, 12);
		expect(pair.strata).toBe(2);
		// Pooled, b reads 650 / 10,000 = 6.5% against the control's 12.5%: a loser that is none.
		const estimates = armEstimates(FUNNEL, TRAP, ["control", "b"]);
		expect(estimates.map((one) => one.pooled)).toEqual([0.125, 0.065]);
		expect(estimates.map((one) => one.stratified)).toEqual([
			expect.closeTo(expected, 12),
			expect.closeTo(expected, 12),
		]);
		const compared = stratifiedComparison(
			FUNNEL,
			FREQUENTIST,
			[TRAP[0], TRAP[2]] as EpochRow[],
			[TRAP[1], TRAP[3]] as EpochRow[],
			TRAP,
		);
		expect(compared?.significant).toBe(false);
		expect(compared?.interval[0]).toBeLessThan(0);
		expect(compared?.interval[1]).toBeGreaterThan(0);
	});

	it("pools the within-version variance, times the sum of each version's weight squared over its count", () => {
		const pair = stratifiedPair(
			FUNNEL,
			[TRAP[0], TRAP[2]] as EpochRow[],
			[TRAP[1], TRAP[3]] as EpochRow[],
			TRAP,
		);
		if (!pair) throw new Error("a pair expected");
		const w = [2 / 12, 10 / 12];
		const within = 1_000 * 0.2 * 0.8 + 1_000 * 0.05 * 0.95;
		const s2 = within / (2_000 - 2);
		expect(pair.control.variance).toBeCloseTo(
			s2 * ((w[0] ?? 0) ** 2 / 1_000 + (w[1] ?? 0) ** 2 / 1_000),
			15,
		);
	});

	it("compares a variant over the versions both had someone in: one it was retired from is left out", () => {
		const rows: EpochRow[] = [
			...TRAP,
			{ key: "control", epoch: 2, sums: conversions("control", 500, 25) },
		];
		const pair = stratifiedPair(
			FUNNEL,
			rows.filter((one) => one.key === "control"),
			rows.filter((one) => one.key === "b"),
			rows,
		);
		expect(pair?.strata).toBe(2);
		expect(stratifiedPair(FUNNEL, [rows[4] as EpochRow], [TRAP[1] as EpochRow], rows)).toBeNull();
	});

	it("reads a ratio as its two sides' means by version, and adjusts by CUPED's covariate within versions", () => {
		const ratio = (key: string, n: number, y: number, z: number): VariantSums => ({
			key,
			number_of_samples: n,
			sum: y,
			sum_squares: y * 2,
			denominator_sum: z,
			denominator_sum_squares: z * 2,
			numerator_denominator_sum_product: y * 1.5,
		});
		const rows: EpochRow[] = [
			{ key: "control", epoch: 0, sums: ratio("control", 100, 50, 100) },
			{ key: "b", epoch: 0, sums: ratio("b", 100, 60, 100) },
		];
		const pair = stratifiedPair(
			{ kind: "ratio" },
			[rows[0] as EpochRow],
			[rows[1] as EpochRow],
			rows,
		);
		expect(pair?.control.mean).toBeCloseTo(0.5, 12);
		expect(pair?.treatment.mean).toBeCloseTo(0.6, 12);
		const cuped = (key: string, n: number, y: number, x: number): VariantSums => ({
			key,
			number_of_samples: n,
			sum: y,
			sum_squares: y * y,
			covariate_sum: x,
			covariate_sum_squares: x * x,
			covariate_sum_product: y * x,
		});
		// b's people bought more before too: CUPED takes that off its mean.
		const control: EpochRow = { key: "control", epoch: 0, sums: cuped("control", 100, 1_000, 500) };
		const b: EpochRow = { key: "b", epoch: 0, sums: cuped("b", 100, 1_200, 700) };
		const adjusted = stratifiedPair({ kind: "mean", cuped: true }, [control], [b], [control, b]);
		expect(adjusted?.treatment.mean).toBeLessThan(12);
		expect(adjusted?.control.mean).toBeGreaterThan(10);
	});
});

describe("a bandit's answer", () => {
	const rows: BrokenDownSums[] = TRAP.map((one) => ({
		breakdown: null,
		sums: one.sums,
		epoch: one.epoch,
	}));

	it("adds its versions for the fixed split's answer, then makes its statistics again by version", () => {
		const pooled = withoutEpochs(rows);
		expect(pooled.map((one) => [one.sums.key, one.sums.number_of_samples, one.sums.sum])).toEqual([
			["control", 2_000, 250],
			["b", 10_000, 650],
		]);
		const answer = experimentAnswer(FUNNEL, pooled, ["control", "b"], "control", FREQUENTIST);
		const naive = answer.variant_results[0];
		// Pooled, b loses significantly; by version, nothing.
		expect(naive?.significant).toBe(true);
		const bandit = banditAnswer(answer, FUNNEL, rows, ["control", "b"], FREQUENTIST);
		const read = bandit.variant_results[0];
		expect(read?.significant).toBe(false);
		expect(read?.number_of_samples).toBe(10_000);
		expect(read?.delta).toBeCloseTo(0, 12);
		expect(bandit.bandit.estimate).toBe("epoch_stratified");
		expect(bandit.bandit.note).toBe(BANDIT_NOTE);
		expect(bandit.bandit.epochs).toBe(2);
		expect(bandit.bandit.arms.map((one) => one.units)).toEqual([2_000, 10_000]);
	});

	it("reads the Bayesian method's chance to win the same way", () => {
		const bayes: StatsSettings = { ...FREQUENTIST, method: "bayesian" };
		const answer = experimentAnswer(
			FUNNEL,
			withoutEpochs(rows),
			["control", "b"],
			"control",
			bayes,
		);
		const read = banditAnswer(answer, FUNNEL, rows, ["control", "b"], bayes).variant_results[0];
		if (read?.method !== "bayesian") throw new Error("bayesian expected");
		expect(read.chance_to_win).toBeCloseTo(0.5, 6);
	});
});

describe("a bandit's verdict", () => {
	const DAY = 86_400_000;
	// Sequential, so a significance may be acted on whenever it is read: only the week holds it.
	const SEQUENTIAL: StatsSettings = { ...FREQUENTIST, sequential: true };
	const winning = () => {
		const rows: BrokenDownSums[] = [
			{ breakdown: null, sums: conversions("control", 5_000, 500), epoch: 0 },
			{ breakdown: null, sums: conversions("b", 5_000, 700), epoch: 0 },
		];
		const answer = banditAnswer(
			experimentAnswer(FUNNEL, withoutEpochs(rows), ["control", "b"], "control", SEQUENTIAL),
			FUNNEL,
			rows,
			["control", "b"],
			SEQUENTIAL,
		);
		return (days: number) =>
			verdictOf({
				metrics: [
					{
						uuid: "m",
						name: "Purchases",
						role: "primary",
						goal: "increase",
						metric_type: "funnel",
						results: answer,
					},
				],
				settings: SEQUENTIAL,
				minimum_detectable_effect: 5,
				start: 0,
				now: days * DAY,
				end: null,
				max_duration_days: null,
				recommended_sample_size: 100,
				bandit: true,
			});
	};

	it("names no winner before a week, however clear, and says it is approximate", () => {
		const at = winning();
		const early = at(3);
		expect(early?.decision).toBe("keep_running");
		expect(early?.reason).toBe("bandit_early");
		expect(early?.projected_days).toBe(BANDIT_WINNER_DAYS - 3);
		expect(early?.bandit).toBe(BANDIT_VERDICT_NOTE);
		expect(early?.recommendation).toContain("bandit: effect sizes approximate");
		const late = at(BANDIT_WINNER_DAYS);
		expect(late?.decision).toBe("ship");
		expect(late?.variant).toBe("b");
		expect(late?.recommendation).toContain("ship or keep rests on its fixed control");
	});
});
