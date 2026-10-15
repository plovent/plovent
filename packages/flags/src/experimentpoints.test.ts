/**
 * An experiment's questions and points with cookieless visitors (API.md
 * §5.46): the treatment asked, and a point keeping what its answer said of
 * them, each segment's statistics worked out again when read.
 */

import { type BrokenDownSums, experimentAnswer, type StatsSettings } from "@plovent/query";
import { describe, expect, it } from "vitest";
import { experimentQuestion, pointAnswer, pointSumsOf } from "./experimentquestions.ts";
import type { StoredExperiment } from "./experiments.ts";

const experiment = (fields: Partial<StoredExperiment> = {}) =>
	({
		id: 3,
		feature_flag_key: "checkout",
		external: false,
		multiple_variants: "exclude",
		filter_test_accounts: false,
		stats: {},
		baseline: null,
		exposure: null,
		activation: null,
		excluded_variants: null,
		only_matured: false,
		...fields,
	}) as unknown as StoredExperiment;
const metric = {
	uuid: "m1",
	role: "primary" as const,
	saved_metric: null,
	name: null,
	goal: "increase" as const,
	metric: { type: "funnel", steps: [{ event: "purchase" }] },
	breakdowns: null,
};
const arms = (group: number | null) => ({
	experiment_id: 3,
	keys: ["control", "test"],
	weights: [50, 50],
	group,
});

describe("an experiment's question", () => {
	it("asks its treatment of cookieless visitors, `control` where it says none", () => {
		const window = { from: 0 };
		expect(experimentQuestion(experiment(), metric, arms(null), window, "UTC").cookieless).toBe(
			"control",
		);
		expect(
			experimentQuestion(
				experiment({ cookieless: "visit_days" }),
				metric,
				arms(null),
				window,
				"UTC",
			).cookieless,
		).toBe("visit_days");
	});

	it("asks none of a group experiment, whose groups are split whatever their visitors said", () => {
		const question = experimentQuestion(experiment(), metric, arms(0), { from: 0 }, "UTC");
		expect("cookieless" in question).toBe(false);
	});
});

describe("a point's cookieless visitors", () => {
	const settings: StatsSettings = {
		method: "bayesian",
		ci_level: 0.95,
		alpha: 0.05,
		difference_type: "relative",
		sequential: false,
		tuning_parameter: 1,
	};
	const row = (key: string, n: number, sum: number, segment: "stable" | "cookieless") =>
		({
			breakdown: null,
			segment,
			sums: { key, number_of_samples: n, sum, sum_squares: sum, step_counts: [sum] },
		}) as BrokenDownSums;
	const rows = [
		row("control", 100, 10, "stable"),
		row("test", 100, 20, "stable"),
		row("control", 60, 6, "cookieless"),
		row("test", 40, 8, "cookieless"),
	];

	for (const reading of [
		{ mode: "control", counted: false },
		{ mode: "visit_days", counted: true },
		{ mode: "visit_days", counted: false },
	] as const) {
		it(`keeps what a ${reading.mode} answer${reading.counted ? " counting visit days" : ""} said, its statistics again when read`, () => {
			const answer = experimentAnswer(
				{ kind: "funnel" },
				rows,
				["control", "test"],
				"control",
				settings,
				reading,
			);
			const point = pointSumsOf({ results: answer }, metric.metric, ["control", "test"]);
			expect(point?.cookieless?.mode).toBe(reading.mode);
			const again = pointAnswer(point as NonNullable<typeof point>, experiment());
			expect(again).toEqual(answer);
		});
	}
});
