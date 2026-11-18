/**
 * An optimizer's results (API.md §5.59's optimizer; internal-plan E2): an
 * arm added late read against the control over its own lifetime alone,
 * never against arms that are gone nor the versions before it; that read
 * always valid; a graduated arm's confirmatory read over the versions from
 * its graduation alone; and total value, its arms together against the
 * fixed control, or said to be the global holdout's where it runs one.
 */

import { describe, expect, it } from "vitest";
import {
	armEstimates,
	banditAnswer,
	confirmationOf,
	type EpochRow,
	stratifiedComparison,
	totalAgainstControl,
	withoutEpochs,
} from "./experiment-bandit.ts";
import { experimentAnswer, type StatsSettings } from "./experiment-results.ts";
import type { BrokenDownSums, VariantSums } from "./experiments.ts";

const conversions = (key: string, n: number, converted: number): VariantSums => ({
	key,
	number_of_samples: n,
	sum: converted,
	sum_squares: converted,
});

const row = (key: string, epoch: number, n: number, converted: number): EpochRow => ({
	key,
	epoch,
	sums: conversions(key, n, converted),
});

const FUNNEL = { kind: "funnel" as const };
const BAYESIAN: StatsSettings = {
	method: "bayesian",
	ci_level: 0.95,
	alpha: 0.05,
	difference_type: "absolute",
	sequential: false,
	tuning_parameter: 5000,
};

/**
 * The base rate falls from 20% to 5% after version 0. `a` ran from the
 * start, as good as the control; `old` was dropped after version 0, much
 * better then; `late` entered at version 1, 1 point better than the control
 * then, and graduated at version 2, from when it is 2 points better.
 */
const RUN: EpochRow[] = [
	row("control", 0, 1_000, 200),
	row("a", 0, 2_000, 400),
	row("old", 0, 2_000, 600),
	row("control", 1, 1_000, 50),
	row("a", 1, 2_000, 100),
	row("late", 1, 2_000, 120),
	row("control", 2, 2_000, 100),
	row("a", 2, 2_000, 100),
	row("late", 2, 6_000, 420),
];

describe("an arm read over its own lifetime", () => {
	it("compares a late arm with the control over the versions it ran in alone, never with an arm gone", () => {
		const [control, a, old, late] = armEstimates(
			FUNNEL,
			RUN,
			["control", "a", "old", "late"],
			"control",
		);
		expect(control?.vs_control).toBeNull();
		// `a` over all three versions: as good as the control.
		expect(a?.vs_control?.strata).toBe(3);
		expect((a?.vs_control?.arm as number) - (a?.vs_control?.control as number)).toBeCloseTo(0, 12);
		// `old` over version 0 alone: its own lifetime.
		expect(old?.vs_control?.strata).toBe(1);
		expect(old?.vs_control?.control).toBeCloseTo(0.2, 12);
		// `late` over versions 1 and 2, the control's 5% there; pooled, it reads far under the
		// control's whole-run 11.75%, and over its lifetime it is better.
		expect(late?.vs_control?.strata).toBe(2);
		expect(late?.vs_control?.control).toBeCloseTo(0.05, 12);
		expect(late?.pooled as number).toBeCloseTo(540 / 8_000, 12);
		expect(
			(late?.vs_control?.arm as number) - (late?.vs_control?.control as number),
		).toBeGreaterThan(0.01);
		// Its difference's variance is both sides'.
		const own = armEstimates(
			FUNNEL,
			RUN.filter((one) => one.epoch > 0),
			["late"],
		)[0];
		expect(late?.vs_control?.variance as number).toBeGreaterThan(own?.variance as number);
	});

	it("reads it always-valid in an answer, and a graduated arm's confirmation over its versions from graduation alone", () => {
		const keys = ["control", "a", "old", "late"];
		const rows: BrokenDownSums[] = RUN.map((one) => ({
			breakdown: null,
			sums: one.sums,
			epoch: one.epoch,
		}));
		const pooled = experimentAnswer(FUNNEL, withoutEpochs(rows), keys, "control", BAYESIAN);
		const answer = banditAnswer(pooled, FUNNEL, rows, keys, BAYESIAN, undefined, [], {
			graduated: { late: 2 },
		});
		const late = answer.bandit.arms.find((one) => one.key === "late");
		expect(late?.vs_control).toMatchObject({ strata: 2, status: "above" });
		expect(late?.vs_control?.p_value as number).toBeLessThan(0.05);
		// Its confirmation: version 2's 8,000 alone, 7% against 5%.
		expect(late?.confirmation).toMatchObject({
			from_epoch: 2,
			strata: 1,
			n: 8_000,
			status: "above",
		});
		const confirmation = late?.confirmation;
		expect(
			((confirmation?.interval?.[0] as number) + (confirmation?.interval?.[1] as number)) / 2,
		).toBeCloseTo(0.02, 2);
		// No graduation, no confirmation.
		expect(answer.bandit.arms.find((one) => one.key === "a")?.confirmation).toBeUndefined();
		expect(answer.bandit.arms.find((one) => one.key === "a")?.vs_control?.status).toBe("pending");
	});

	it("reads the lifetime always-valid: an effect the fixed test would call at once waits", () => {
		const rows = [row("control", 0, 2_000, 200), row("x", 0, 2_000, 240)];
		const fixed = stratifiedComparison(
			FUNNEL,
			{ ...BAYESIAN, method: "frequentist", sequential: false },
			rows.filter((one) => one.key === "control"),
			rows.filter((one) => one.key === "x"),
			rows,
		);
		expect(fixed?.significant).toBe(true);
		const keys = ["control", "x"];
		const broken: BrokenDownSums[] = rows.map((one) => ({
			breakdown: null,
			sums: one.sums,
			epoch: 0,
		}));
		const pooled = experimentAnswer(FUNNEL, withoutEpochs(broken), keys, "control", BAYESIAN);
		const x = banditAnswer(pooled, FUNNEL, broken, keys, BAYESIAN).bandit.arms[1];
		expect(x?.vs_control?.status).toBe("pending");
	});

	it("waits where the versions from graduation hold no one yet", () => {
		expect(confirmationOf(FUNNEL, RUN, "control", "late", 3, "absolute")).toBeNull();
		// A few: pending.
		const few = [...RUN, row("control", 3, 40, 2), row("late", 3, 40, 3)];
		expect(confirmationOf(FUNNEL, few, "control", "late", 3, "absolute")).toMatchObject({
			from_epoch: 3,
			n: 80,
			status: "pending",
		});
	});
});

describe("total value", () => {
	it("reads the arms together against the fixed control by version, or names the holdout's lift where one runs", () => {
		const total = totalAgainstControl(FUNNEL, BAYESIAN, RUN, "control");
		if (!total || total.source !== "fixed_control") throw new Error("fixed control expected");
		// By version, each version's arms together against its control, weighted by its share.
		const [one, two, three] = [5_000, 5_000, 10_000].map((n) => n / 20_000) as [
			number,
			number,
			number,
		];
		const control = one * 0.2 + two * 0.05 + three * 0.05;
		const arms = one * (1_000 / 4_000) + two * (220 / 4_000) + three * (520 / 8_000);
		expect(total.control_mean).toBeCloseTo(control, 12);
		expect(total.mean).toBeCloseTo(arms, 12);
		expect(total.value as number).toBeGreaterThan(0.95);
		const keys = ["control", "a", "old", "late"];
		const rows: BrokenDownSums[] = RUN.map((one) => ({
			breakdown: null,
			sums: one.sums,
			epoch: one.epoch,
		}));
		const pooled = experimentAnswer(FUNNEL, withoutEpochs(rows), keys, "control", BAYESIAN);
		expect(banditAnswer(pooled, FUNNEL, rows, keys, BAYESIAN).bandit.total).toMatchObject({
			source: "fixed_control",
		});
		expect(
			banditAnswer(pooled, FUNNEL, rows, keys, BAYESIAN, undefined, [], { holdout: true }).bandit
				.total,
		).toMatchObject({
			source: "global_holdout",
			detail: expect.stringMatching(/global_holdout\/lift/u),
		});
	});
});
