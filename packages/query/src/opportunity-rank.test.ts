/**
 * An opportunity's rank (API.md §5.56): its score from factors each shown,
 * the win rate and lift shrunk by the project's own history, and its days
 * to detect from the estimate's own sizing.
 */

import { describe, expect, it } from "vitest";
import { daysToSample, samplePerVariant } from "./experiment-estimate.ts";
import {
	assumedLift,
	factorsOf,
	POWERED_WITHIN_DAYS,
	PRIOR_LIFT,
	rank,
	winProbability,
} from "./opportunity-rank.ts";

const NONE = { won: 0, not_won: 0, lifts: [] };

describe("P(win)", () => {
	it("is the prior's one in five for a project that never concluded a test", () => {
		expect(winProbability(NONE)).toBe(0.2);
	});
	it("moves toward the project's own rate as it concludes tests", () => {
		expect(winProbability({ won: 3, not_won: 2, lifts: [] })).toBe(0.4);
		expect(winProbability({ won: 0, not_won: 15, lifts: [] })).toBe(0.05);
		expect(winProbability({ won: 95, not_won: 0, lifts: [] })).toBe(0.96);
	});
});

describe("the assumed lift", () => {
	it("is the prior's 5% without the project's own lifts", () => {
		expect(assumedLift(NONE)).toBe(PRIOR_LIFT);
	});
	it("is shrunk toward the lifts its winners measured, the prior worth five", () => {
		// (5 × 0.05 + 0.2 + 0.1 + 0.15) / 8
		expect(assumedLift({ won: 3, not_won: 0, lifts: [0.2, 0.1, 0.15] })).toBe(0.0875);
	});
	it("ignores a lift that is no gain or no number", () => {
		expect(assumedLift({ won: 1, not_won: 0, lifts: [-0.1, 0, Number.NaN] })).toBe(PRIOR_LIFT);
	});
});

describe("an area's rank", () => {
	const page = {
		eligible_per_day: 400,
		page_per_day: 400,
		baseline_rate: 0.05,
		value_per_conversion: 1,
		assumed_lift: 0.05,
		p_win: 0.2,
	};

	it("is eligible × rate × value × lift × P(win) ÷ effort, each factor shown", () => {
		const props = factorsOf({ ...page, effort_class: "props" });
		const code = factorsOf({ ...page, effort_class: "code" });
		expect(props.effort).toBe(1);
		expect(code.effort).toBe(3);
		expect(rank(props).score).toBe(0.2);
		expect(rank(code).score).toBe(0.0667);
		expect(
			rank(factorsOf({ ...page, value_per_conversion: 80, effort_class: "layout" })).score,
		).toBe(8);
	});

	it("sizes a test of the page as the estimate does, its lift diluted by the share reached", () => {
		const whole = rank(factorsOf({ ...page, effort_class: "props" }));
		const baseline = { metric_type: "funnel" as const, value: 0.05, variance: null };
		const sample = samplePerVariant(baseline, {
			minimum_detectable_effect: 5,
			alpha: 0.05,
			power: 0.8,
			sequential: null,
		});
		expect(whole.minimum_detectable_effect).toBe(5);
		expect(whole.sample_per_variant).toBe(sample);
		expect(whole.days_to_detect).toBe(
			daysToSample(sample, 400, { rollout_percentage: 100, weights: [50, 50] }),
		);
		// A quarter of the page's sessions reached: a quarter of the lift on the page.
		const part = rank(factorsOf({ ...page, eligible_per_day: 100, effort_class: "props" }));
		expect(part.minimum_detectable_effect).toBe(1.25);
		expect(part.days_to_detect ?? 0).toBeGreaterThan(whole.days_to_detect ?? 0);
	});

	it("offers a guarded rollout where a test cannot be powered in six weeks", () => {
		const busy = rank(
			factorsOf({
				...page,
				page_per_day: 200_000,
				eligible_per_day: 200_000,
				effort_class: "props",
			}),
		);
		expect(busy.days_to_detect ?? Infinity).toBeLessThanOrEqual(POWERED_WITHIN_DAYS);
		expect(busy.recommendation).toBe("experiment");
		const quiet = rank(factorsOf({ ...page, effort_class: "props" }));
		expect(quiet.days_to_detect ?? 0).toBeGreaterThan(POWERED_WITHIN_DAYS);
		expect(quiet.recommendation).toBe("guarded_rollout");
	});

	it("scores nothing and sizes nothing without a goal's baseline", () => {
		const ranked = rank(factorsOf({ ...page, baseline_rate: null, effort_class: "props" }));
		expect(ranked).toEqual({
			score: null,
			minimum_detectable_effect: 5,
			sample_per_variant: null,
			days_to_detect: null,
			recommendation: null,
		});
	});

	it("sizes nothing for a page no one reaches or everyone converts on", () => {
		expect(
			rank(factorsOf({ ...page, eligible_per_day: 0, effort_class: "props" })).days_to_detect,
		).toBeNull();
		expect(
			rank(factorsOf({ ...page, baseline_rate: 1, effort_class: "props" })).recommendation,
		).toBeNull();
	});
});
