/**
 * An experiment's questions and points with cookieless visitors (API.md
 * §5.46): the treatment asked, and a point keeping what its answer said of
 * them, each segment's statistics worked out again when read.
 */

import {
	type BrokenDownSums,
	experimentAnswer,
	matchedKey,
	type StatsSettings,
} from "@plovent/query";
import { describe, expect, it } from "vitest";
import { cutChanges } from "./experimentdesk.ts";
import {
	experimentQuestion,
	fingerprintOf,
	pointAnswer,
	pointSumsOf,
} from "./experimentquestions.ts";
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
	split: [50, 50],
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
	it("asks each span its guardrails had a variant cut, which its fingerprint leaves out (§5.45)", () => {
		const cut = experiment({
			cut_variants: [
				{
					key: "test",
					at: Date.UTC(2020, 0, 12),
					reason: "r",
					restored_at: Date.UTC(2020, 0, 13),
					restored_by: "admin",
				},
				{
					key: "test",
					at: Date.UTC(2020, 0, 14),
					reason: "r",
					restored_at: null,
					restored_by: null,
				},
			],
		});
		const question = experimentQuestion(cut, metric, arms(null), { from: 0 }, "UTC");
		expect(question.cut_variants).toEqual([
			{ key: "test", at: "2020-01-12T00:00:00.000Z", restored_at: "2020-01-13T00:00:00.000Z" },
			{ key: "test", at: "2020-01-14T00:00:00.000Z", restored_at: null },
		]);
		// Said even where none, so the API reads no saved experiment's for it.
		const uncut = experimentQuestion(experiment(), metric, arms(null), { from: 0 }, "UTC");
		expect(uncut.cut_variants).toEqual([]);
		// A cut changes the days from it on alone, which are dropped as it is kept: not the whole history.
		expect(fingerprintOf(question)).toBe(fingerprintOf(uncut));
	});
});

describe("the instants a variant's cuts changed at", () => {
	const cut = { key: "b", at: 100, reason: "r", restored_at: null, restored_by: null };
	it("are each cut or restore one list has and the other has not", () => {
		expect(cutChanges([], [])).toEqual([]);
		expect(cutChanges([], [cut])).toEqual([100]);
		expect(cutChanges([cut], [cut])).toEqual([]);
		// A restore: its instant alone, the cut kept.
		expect(cutChanges([cut], [{ ...cut, restored_at: 250, restored_by: "admin" }])).toEqual([250]);
		// Cut again after: the new cut's.
		const restored = { ...cut, restored_at: 250, restored_by: "admin" };
		expect(cutChanges([restored], [restored, { ...cut, at: 400 }])).toEqual([400]);
		// A reset clears them: from the first.
		expect(Math.min(...cutChanges([restored], []))).toBe(100);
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

		it(`keeps a cut variant's comparison over matched windows in a ${reading.mode} answer${reading.counted ? " counting visit days" : ""}`, () => {
			// The control over test's windows (§5.45): fewer than in all, as test's are.
			const matched = [
				row(matchedKey("test", "baseline"), 70, 4, "stable"),
				row(matchedKey("test", "variant"), 100, 20, "stable"),
				row(matchedKey("test", "baseline"), 50, 3, "cookieless"),
				row(matchedKey("test", "variant"), 40, 8, "cookieless"),
			];
			const answer = experimentAnswer(
				{ kind: "funnel" },
				[...rows, ...matched],
				["control", "test"],
				"control",
				settings,
				reading,
				["test"],
			);
			expect(answer.variant_results[0]?.matched_baseline?.number_of_samples).toBe(
				reading.mode === "visit_days" && reading.counted ? 120 : 70,
			);
			const point = pointSumsOf({ results: answer }, metric.metric, ["control", "test"]);
			expect(point?.matched).toEqual(["test"]);
			const again = pointAnswer(point as NonNullable<typeof point>, experiment());
			expect(again).toEqual(answer);
		});
	}
});

describe("a point of a windowed metric (API.md §5.18)", () => {
	const settings: StatsSettings = {
		method: "bayesian",
		ci_level: 0.95,
		alpha: 0.05,
		difference_type: "relative",
		sequential: false,
		tuning_parameter: 1,
	};
	const row = (key: string, n: number, sum: number, pending: number, breakdown: string[] | null) =>
		({
			breakdown,
			sums: {
				key,
				number_of_samples: n,
				sum,
				sum_squares: sum,
				step_counts: [sum],
				pending_samples: pending,
			},
		}) as BrokenDownSums;

	for (const only_matured of [false, true]) {
		it(`keeps how much of it had matured when asked${only_matured ? ", of the matured alone" : ""}`, () => {
			const answer = experimentAnswer(
				{ kind: "funnel" },
				[
					row("control", 60, 6, 40, ["Chrome"]),
					row("control", 40, 4, 0, ["Safari"]),
					row("test", 100, 20, 30, ["Chrome"]),
				],
				["control", "test"],
				"control",
				settings,
				undefined,
				[],
				{
					window: { anchor: "exposure", amount: 7, unit: "day" },
					only_matured,
					as_of: "2026-11-14T12:00:00.000Z",
				},
			);
			expect(answer.maturity?.arms[0]).toMatchObject({
				key: "control",
				exposed: only_matured ? 140 : 100,
			});
			const point = pointSumsOf({ results: answer }, metric.metric, ["control", "test"]);
			expect(point?.maturity).toEqual({
				window: { anchor: "exposure", amount: 7, unit: "day" },
				only_matured,
				as_of: "2026-11-14T12:00:00.000Z",
			});
			// Read again as kept: the same answer, its maturity too.
			const again = pointAnswer(point as NonNullable<typeof point>, experiment());
			expect(again).toEqual(answer);
		});
	}
});
