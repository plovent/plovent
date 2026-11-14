/**
 * The verdict on an experiment's results (`experiment-verdict.ts`), each case
 * made by the statistics themselves (`experimentResults`): winning, early and
 * late; losing; flat with enough data; a trade-off; a guardrail harmed,
 * early by the guardrails' sequential test, and a peek's noise not; open
 * with time left; tiny traffic, the live principlestash experiment's
 * numbers; and past its limit or its end.
 */

import { describe, expect, it } from "vitest";
import {
	type MaturityReading,
	maturitySummary,
	type StatsSettings,
	experimentResults,
} from "./experiment-results.ts";
import {
	DEFAULT_MAX_DURATION_DAYS,
	MATURED_SHARE_TO_DECIDE,
	type VerdictMetric,
	verdictOf,
} from "./experiment-verdict.ts";
import { matchedKey, type VariantSums } from "./experiments.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-10-16T12:00:00Z");

const BAYESIAN: StatsSettings = {
	method: "bayesian",
	ci_level: 0.95,
	alpha: 0.05,
	difference_type: "relative",
	sequential: false,
	tuning_parameter: 5000,
};
const SEQUENTIAL: StatsSettings = { ...BAYESIAN, method: "frequentist", sequential: true };

/** A conversion's sums: `n` exposed, `k` converted. */
const converted = (key: string, n: number, k: number): VariantSums => ({
	key,
	number_of_samples: n,
	sum: k,
	sum_squares: k,
});

/** A metric whose answer the statistics make from these sums. */
function metric(
	sums: VariantSums[],
	fields: Partial<VerdictMetric> = {},
	settings: StatsSettings = BAYESIAN,
): VerdictMetric {
	const type = fields.metric_type ?? "funnel";
	return {
		uuid: fields.uuid ?? "signups",
		name: fields.name ?? "Signups",
		role: fields.role ?? "primary",
		goal: fields.goal ?? "increase",
		metric_type: type,
		results: experimentResults(
			{ kind: type === "funnel" ? "funnel" : "mean" },
			sums,
			"control",
			settings,
		),
	};
}

/** A verdict `days` in, its other settings as given. */
function judged(
	metrics: VerdictMetric[],
	days: number,
	fields: Partial<Parameters<typeof verdictOf>[0]> = {},
) {
	return verdictOf({
		metrics,
		settings: BAYESIAN,
		minimum_detectable_effect: 30,
		start: NOW - days * DAY,
		now: NOW,
		end: null,
		max_duration_days: null,
		recommended_sample_size: null,
		...fields,
	});
}

describe("an experiment's verdict", () => {
	it("ships a variant that wins once each has the sample it was sized for", () => {
		// 10% converting, sized for a 30% change: 1,570 a variant (15.70 × 0.09 / 0.03²).
		const verdict = judged(
			[metric([converted("control", 2000, 200), converted("test", 2000, 280)])],
			14,
		);
		expect(verdict).toMatchObject({
			decision: "ship",
			final: true,
			variant: "test",
			sized_for: { sample_per_variant: 1570, source: "results", minimum_detectable_effect: 30 },
		});
		expect(verdict?.variants[0]).toMatchObject({ key: "test", outcome: "wins" });
		expect(verdict?.recommendation).toMatch(/^Ship test: test moved "Signups" \+40% \(/);
		expect(verdict?.recommendation).toContain('`action: "ship"`');
	});

	it("ships a decrease's winner the other way", () => {
		const verdict = judged(
			[
				metric([converted("control", 2000, 400), converted("test", 2000, 300)], {
					name: "Bounces",
					goal: "decrease",
				}),
			],
			14,
		);
		expect(verdict).toMatchObject({ decision: "ship", variant: "test" });
	});

	it("keeps running a significance reached early, before the sample it was sized for", () => {
		// +60% at 500 a variant, chance to win 98.7%: significant, but 1,570 a variant were planned.
		const verdict = judged(
			[metric([converted("control", 500, 50), converted("test", 500, 80)])],
			3,
		);
		expect(verdict).toMatchObject({
			decision: "keep_running",
			final: false,
			reason: "early_significance",
			// 1,000 in 3 days: 167 a variant a day, 1,070 more each: 6.4 days.
			projected_days: 7,
		});
		expect(verdict?.recommendation).toContain("don't ship on it now");
	});

	it("ships on a sequential test's significance at any time, its sample sized larger", () => {
		const metrics = [
			metric([converted("control", 1000, 100), converted("test", 1000, 200)], {}, SEQUENTIAL),
		];
		const verdict = judged(metrics, 3, { settings: SEQUENTIAL });
		expect(verdict).toMatchObject({ decision: "ship", variant: "test" });
		// Sized for its confidence sequence: more than the fixed-horizon test's 1,570.
		expect(verdict?.sized_for.sample_per_variant as number).toBeGreaterThan(1570 * 1.5);
	});

	it("keeps the control where the variant loses", () => {
		const verdict = judged(
			[metric([converted("control", 2000, 200), converted("test", 2000, 130)])],
			14,
		);
		expect(verdict).toMatchObject({ decision: "keep_control", final: true, reason: null });
		expect(verdict?.variants[0]?.outcome).toBe("loses");
		expect(verdict?.recommendation).toContain("conclusion `lost`");
	});

	it("keeps the control where the data rule out the effect it was sized for: flat with enough data", () => {
		// +1.7%, its interval well short of +30%.
		const verdict = judged(
			[metric([converted("control", 3000, 300), converted("test", 3000, 305)])],
			21,
		);
		expect(verdict).toMatchObject({ decision: "keep_control", final: true });
		expect(verdict?.variants[0]?.outcome).toBe("flat");
		const interval = verdict?.variants[0]?.interval as [number, number];
		expect(interval[1]).toBeLessThan(0.3);
		expect(verdict?.recommendation).toContain("conclusion `inconclusive`");
		expect(verdict?.recommendation).toContain(
			'short of the 30% change in "Signups" it was sized for',
		);
	});

	it("keeps the control, for a person to decide, where the winner harmed a secondary metric", () => {
		const errors: VariantSums[] = [
			{ key: "control", number_of_samples: 2000, sum: 20, sum_squares: 20 },
			{ key: "test", number_of_samples: 2000, sum: 80, sum_squares: 80 },
		];
		const verdict = judged(
			[
				metric([converted("control", 2000, 200), converted("test", 2000, 280)]),
				metric(errors, {
					uuid: "errors",
					name: "Errors",
					role: "secondary",
					goal: "decrease",
					metric_type: "mean_count",
				}),
			],
			14,
		);
		expect(verdict).toMatchObject({
			decision: "keep_control",
			reason: "trade_off",
			harmed: [{ uuid: "errors", name: "Errors" }],
		});
		expect(verdict?.recommendation).toContain("a person's to decide");
	});

	describe("a guardrail harmed, early or late", () => {
		// The dogfood world's Search v2, a week in at 210 a variant: clicks 63 to 98, purchases 42 to 14.
		const clicks = metric([converted("control", 210, 63), converted("test", 210, 98)], {
			uuid: "clicks",
			name: "Search result clicked",
		});
		const purchases = (control: number, test: number, n = 210) =>
			metric([converted("control", n, control), converted("test", n, test)], {
				uuid: "purchases",
				name: "Purchase",
				role: "secondary",
			});

		it("pauses it where the harm holds by the guardrails' sequential test, though the goal won early", () => {
			const verdict = judged([clicks, purchases(42, 14)], 7);
			expect(verdict?.variants[0]?.outcome).toBe("wins");
			expect(verdict).toMatchObject({
				decision: "keep_control",
				final: true,
				reason: "harmed",
				harmed: [{ uuid: "purchases", name: "Purchase", variant: "test" }],
			});
			expect(verdict?.harmed[0]?.delta).toBeCloseTo(-2 / 3, 6);
			expect(verdict?.recommendation).toMatch(
				/^Pause it now with `update_experiment`, `action: "pause"`, as a guardrail's breach would, and tell the person you did and why: test moved "Purchase" -67% against control, significantly the wrong way, by a sequential test/,
			);
			expect(verdict?.recommendation).toContain("a person's to decide");
		});

		it("asks a person to pause it instead, where its reader may not stop it", () => {
			const verdict = judged([clicks, purchases(42, 14)], 7, { may_stop: false });
			expect(verdict).toMatchObject({
				decision: "keep_control",
				reason: "harmed",
				harmed: [{ uuid: "purchases", variant: "test" }],
			});
			expect(verdict?.recommendation).toMatch(
				/^Tell a person now, and ask them to pause it, as this project leaves pausing an experiment to a person \(`stop_experiments`\): test moved "Purchase" -67%/,
			);
			expect(verdict?.recommendation).not.toContain('`action: "pause"`');
		});

		it("pauses it on a harm alone, its goal still open", () => {
			const open = metric([converted("control", 210, 63), converted("test", 210, 66)], {
				uuid: "clicks",
				name: "Search result clicked",
			});
			expect(judged([open, purchases(42, 14)], 7)).toMatchObject({
				decision: "keep_control",
				reason: "harmed",
				harmed: [{ uuid: "purchases", variant: "test" }],
			});
		});

		it("reads a peek's noise as no harm: significant at a fixed horizon, not by the sequential test", () => {
			// 20% to 15% at 500 a variant: the Bayesian test calls it, a peek; the sequential one does not.
			const noisy = purchases(100, 75, 500);
			expect(noisy.results?.variant_results[0]?.significant).toBe(true);
			const verdict = judged(
				[metric([converted("control", 500, 50), converted("test", 500, 80)]), noisy],
				3,
			);
			expect(verdict).toMatchObject({
				decision: "keep_running",
				reason: "early_significance",
				harmed: [],
			});
		});

		it("judges a cut variant's harm against the control over the same windows", () => {
			// test bought 14 where the control bought 42 in all, but the control bought 14 over test's
			// windows, the days test was cut left out of both (§5.45): no harm.
			const sums = [
				converted("control", 210, 42),
				converted("test", 210, 14),
				{ ...converted("control", 210, 14), key: matchedKey("test", "baseline") },
				{ ...converted("test", 210, 14), key: matchedKey("test", "variant") },
			];
			const cut: VerdictMetric = {
				...purchases(42, 14),
				results: experimentResults({ kind: "funnel" }, sums, "control", BAYESIAN, ["test"]),
			};
			expect(cut.results?.variant_results[0]?.matched_baseline).toMatchObject({
				key: "control",
				sum: 14,
			});
			expect(judged([clicks, cut], 7)).toMatchObject({ harmed: [] });
		});

		it("judges none short of the guardrails' exposures, and judges at their level", () => {
			const guardrails = (alpha: number, min_exposures: number) => ({
				guardrails: { alpha, min_exposures, metrics: null },
			});
			expect(judged([clicks, purchases(42, 14)], 7, guardrails(0.05, 300))).toMatchObject({
				decision: "keep_running",
				harmed: [],
			});
			// 20% to 9.5%: the sequential test's p is 0.03 at 0.05, 0.004 at 0.0001.
			expect(judged([clicks, purchases(42, 20)], 7, guardrails(0.05, 100))).toMatchObject({
				reason: "harmed",
			});
			expect(judged([clicks, purchases(42, 20)], 7, guardrails(0.0001, 100))).toMatchObject({
				decision: "keep_running",
				harmed: [],
			});
		});

		it("once it can be acted on, judges a harm by its own statistics", () => {
			// Past the sample it was sized for, its goal no different: the Bayesian test's harm stands.
			const verdict = judged(
				[
					metric([converted("control", 3000, 300), converted("test", 3000, 305)]),
					purchases(600, 520, 3000),
				],
				21,
			);
			expect(verdict).toMatchObject({
				decision: "keep_control",
				reason: "harmed",
				harmed: [{ uuid: "purchases", variant: "test" }],
			});
			expect(verdict?.recommendation).not.toContain("sequential");
		});

		it("judges a metric its guardrails name, beside its secondary ones", () => {
			const second = { ...purchases(42, 14), role: "primary" as const };
			expect(judged([clicks, second], 7)).toMatchObject({ harmed: [] });
			expect(
				judged([clicks, second], 7, {
					guardrails: { alpha: 0.05, min_exposures: 100, metrics: ["purchases"] },
				}),
			).toMatchObject({ reason: "harmed", harmed: [{ uuid: "purchases" }] });
		});
	});

	it("keeps running, with the days left, while it has time to reach its sample", () => {
		// 1,200 in 2 days, 300 a variant a day: 970 more each, 3.2 days.
		const verdict = judged(
			[metric([converted("control", 600, 60), converted("test", 600, 66)])],
			2,
		);
		expect(verdict).toMatchObject({
			decision: "keep_running",
			final: false,
			reason: null,
			projected_days: 4,
		});
		expect(verdict?.variants[0]?.outcome).toBe("open");
	});

	it("is inconclusive where the traffic cannot reach its sample within its limit, with what the data allow", () => {
		// 20 a day for 10 days: 1,470 more a variant at 10 a day, 147 days, past 28.
		const verdict = judged(
			[metric([converted("control", 100, 10), converted("test", 100, 12)])],
			10,
		);
		expect(verdict).toMatchObject({
			decision: "inconclusive",
			final: false,
			reason: "not_enough_traffic",
			projected_days: 147,
			sized_for: { max_duration_days: DEFAULT_MAX_DURATION_DAYS },
		});
		const interval = verdict?.variants[0]?.interval as [number, number];
		expect(interval[0]).toBeLessThan(0);
		expect(interval[1]).toBeGreaterThan(0.3);
		expect(verdict?.recommendation).toMatch(
			/^Inconclusive: not enough traffic for the 30% change in "Signups" it was sized for\./,
		);
		expect(verdict?.recommendation).toContain("The data still allow test from");
		expect(verdict?.recommendation).toContain("guarded rollout");
	});

	it("past the sample it was sized for but still between no change and that effect, projects until its interval would decide", () => {
		// +15% at 2,000 a variant: its interval spans 0 and +30%, its half-width 0.21 against 0.15 either way.
		const open = [metric([converted("control", 2000, 200), converted("test", 2000, 230)])];
		// 5 days in, 400 a variant a day: about 1,800 more each, 5 days, within 28.
		expect(judged(open, 5)).toMatchObject({
			decision: "keep_running",
			reason: null,
			projected_days: 5,
			sized_for: { sample_per_variant: 1570 },
		});
		// 20 days in, 100 a variant a day: 18 more, past 28.
		const late = judged(open, 20);
		expect(late).toMatchObject({ decision: "inconclusive", reason: "not_enough_traffic" });
		expect(late?.recommendation).toContain(
			"It has the 1,570 exposed a variant it was sized for (2,000 and 2,000), but its estimate sits between no change and that effect",
		);
	});

	describe("on tiny traffic: principlestash's experiment, 4 exposed in 6.5 hours", () => {
		const tiny = [
			metric([converted("control", 3, 0), converted("test", 1, 0)], {
				name: "Subscribes",
				metric_type: "mean_count",
			}),
		];

		it("is inconclusive from the sample it was sized for at launch: thousands of days", () => {
			// Sized at launch for 0.5% subscribing, a 30% change: 34,710 a variant (SciPy).
			const verdict = judged(tiny, 6.5 / 24, { recommended_sample_size: 69420 });
			expect(verdict).toMatchObject({
				decision: "inconclusive",
				final: false,
				reason: "not_enough_traffic",
				sized_for: { sample_per_variant: 34710, source: "launch" },
			});
			expect(verdict?.projected_days as number).toBeGreaterThan(4000);
			expect(verdict?.variants[0]).toMatchObject({ outcome: "insufficient", interval: null });
			expect(verdict?.recommendation).toContain("The data still allow test anything yet");
		});

		it("keeps running, unsized, where nothing sized it: and says how to size it", () => {
			const verdict = judged(tiny, 6.5 / 24);
			expect(verdict).toMatchObject({
				decision: "keep_running",
				reason: "unsized",
				projected_days: null,
				sized_for: { sample_per_variant: null, source: null },
			});
			expect(verdict?.recommendation).toContain("`estimate_experiment`");
			// 4 in 0.27 days, 7.4 a variant a day: the 50 any statistic needs in about 7 days.
			expect(verdict?.recommendation).toContain("in about 7 days");
		});
	});

	it("is a final inconclusive past the limit it set, undecided", () => {
		const open = [metric([converted("control", 400, 40), converted("test", 400, 48)])];
		const verdict = judged(open, 15, { max_duration_days: 14 });
		expect(verdict).toMatchObject({
			decision: "inconclusive",
			final: true,
			reason: "past_max_duration",
			sized_for: { max_duration_days: 14 },
		});
		expect(verdict?.recommendation).toMatch(
			/^Inconclusive: its 14 days passed without a conclusion/,
		);
		// The same data two days in keep running: 200 a variant a day, its sample in 6 more, within 14.
		expect(judged(open, 2, { max_duration_days: 14 })).toMatchObject({
			decision: "keep_running",
			projected_days: 6,
		});
		// Seven and a half days in, 53 a variant a day: 22 more, past 14, so not final yet.
		expect(judged(open, 7.5, { max_duration_days: 14 })).toMatchObject({
			decision: "inconclusive",
			final: false,
			reason: "not_enough_traffic",
		});
	});

	it("is a final inconclusive once ended undecided, and still ships a winner it ended with", () => {
		const open = [metric([converted("control", 400, 40), converted("test", 400, 48)])];
		expect(judged(open, 10, { end: NOW - DAY })).toMatchObject({
			decision: "inconclusive",
			final: true,
			reason: "ended",
		});
		// Ended at 500 a variant with +60%: its one look is its last, so it is acted on.
		const won = [metric([converted("control", 500, 50), converted("test", 500, 80)])];
		expect(judged(won, 10, { end: NOW - DAY })).toMatchObject({
			decision: "ship",
			variant: "test",
		});
	});

	it("does not ship what only a sampled project's copies made significant: it is sized in the people its kept stand for", () => {
		// The first case's 2,000 a variant, each 1 of 8 kept: 250 kept a variant, 25 and 35 converting.
		const sampled = (key: string, k: number): VariantSums => ({
			...converted(key, 2000, k),
			weight_sum_squares: 2000 * 8,
		});
		const verdict = judged([metric([sampled("control", 200), sampled("test", 280)])], 14);
		expect(verdict).toMatchObject({
			decision: "inconclusive",
			reason: "not_enough_traffic",
			// 1,570 kept a variant, each standing for 8.
			sized_for: { sample_per_variant: 12_560, source: "results" },
		});
		expect(verdict?.variants[0]).toMatchObject({ key: "test", outcome: "open", exposures: 2000 });
		expect(verdict?.recommendation).toContain("It needs about 12,560 exposed a variant");
	});

	it("reads a sampled project's launch sample as it was kept: in people already, not counted again", () => {
		// 24 and 8 exposed, 3 and 1 kept, each standing for 8: no statistic, so the launch's 12,560 a variant.
		const sampled = (key: string, n: number): VariantSums => ({
			...converted(key, n, 0),
			weight_sum_squares: n * 8,
		});
		const verdict = judged([metric([sampled("control", 24), sampled("test", 8)])], 1, {
			recommended_sample_size: 25_120,
		});
		expect(verdict).toMatchObject({
			decision: "inconclusive",
			sized_for: { sample_per_variant: 12_560, source: "launch" },
		});
	});

	it("gives none without a primary metric's answer", () => {
		expect(judged([{ ...metric([converted("control", 10, 1)]), results: null }], 3)).toBe(null);
		expect(judged([metric([converted("control", 10, 1)], { role: "secondary" })], 3)).toBe(null);
	});
});

describe("a verdict with a variant its guardrails cut (API.md §5.45)", () => {
	const cut = { at: "2026-10-14T09:00:00.000Z", reason: "Exceptions went up for b." };

	it("reports it cut, with when and why, and never ships it, however it reads", () => {
		const metrics = [
			metric(
				[converted("control", 2000, 200), converted("b", 2000, 300), converted("c", 2000, 205)],
				{},
				SEQUENTIAL,
			),
		];
		const uncut = judged(metrics, 14, { settings: SEQUENTIAL });
		expect(uncut).toMatchObject({ decision: "ship", variant: "b" });
		const verdict = judged(metrics, 14, { settings: SEQUENTIAL, cut: { b: cut } });
		expect(verdict?.decision).not.toBe("ship");
		expect(verdict?.variants.find((one) => one.key === "b")).toMatchObject({
			outcome: "wins",
			cut,
		});
		expect(verdict?.recommendation).toContain(
			"b was cut by its guardrails at 2026-10-14T09:00:00.000Z",
		);
		expect(verdict?.recommendation).toContain("never shipped");
		expect(verdict?.recommendation).toContain("their outcomes counted up to the cut");
	});

	it("keeps the control, final, once every test variant is cut", () => {
		const verdict = judged(
			[metric([converted("control", 2000, 200), converted("b", 2000, 150)], {}, SEQUENTIAL)],
			5,
			{ settings: SEQUENTIAL, cut: { b: cut } },
		);
		expect(verdict).toMatchObject({ decision: "keep_control", final: true });
		expect(verdict?.recommendation).toContain("cut every test variant");
	});

	it("waits on no cut variant for the days it would take: it gains no one", () => {
		const metrics = [
			metric(
				[converted("control", 300, 30), converted("b", 20, 2), converted("c", 300, 31)],
				{},
				SEQUENTIAL,
			),
		];
		const waiting = judged(metrics, 3, {
			settings: SEQUENTIAL,
			weights: { control: 34, b: 33, c: 33 },
		});
		const cutOut = judged(metrics, 3, {
			settings: SEQUENTIAL,
			weights: { control: 50, b: 0, c: 50 },
			cut: { b: cut },
		});
		expect(cutOut?.projected_days).not.toBeNull();
		expect(cutOut?.projected_days ?? 0).toBeLessThanOrEqual(waiting?.projected_days ?? Infinity);
	});
});

describe("a windowed metric's verdict (API.md §5.18)", () => {
	/** Seven days from the first exposure, read now. */
	const WEEK: MaturityReading = {
		window: { anchor: "exposure", amount: 7, unit: "day" },
		only_matured: false,
		as_of: new Date(NOW).toISOString(),
	};

	/** A conversion's sums, `pending` of its `n` still within their window. */
	const aging = (key: string, n: number, k: number, pending: number): VariantSums => ({
		...converted(key, n, k),
		pending_samples: pending,
	});

	/** A metric's answer with how much of it has matured. */
	function windowed(
		sums: VariantSums[],
		reading: MaturityReading = WEEK,
		fields: Partial<VerdictMetric> = {},
		settings: StatsSettings = BAYESIAN,
	): VerdictMetric {
		const one = metric(sums, fields, settings);
		const results = one.results as NonNullable<VerdictMetric["results"]>;
		return { ...one, results: { ...results, maturity: maturitySummary(results, reading) } };
	}

	it("ships no winner while under half of an arm has had its window, and says when to read it again", () => {
		// The winner of the first case, 1,200 of each arm's 2,000 still within their seven days.
		const verdict = judged(
			[windowed([aging("control", 2000, 200, 1200), aging("test", 2000, 280, 1200)])],
			10,
		);
		expect(verdict).toMatchObject({
			decision: "keep_running",
			final: false,
			reason: "maturing",
			variant: null,
			// Half have had theirs at twice the window from the start, arrivals even: 14 days in.
			projected_days: 4,
			maturity: { least_share: 0.4, needed: MATURED_SHARE_TO_DECIDE, only_matured: false },
		});
		expect(verdict?.recommendation).toContain(
			"only 40% of control's 2,000 exposed have had their 7-day window from their first exposure, under the 50% it needs to decide",
		);
		expect(verdict?.recommendation).toContain("`only_matured`");
		expect(verdict?.recommendation).not.toContain("Ship");
	});

	it("waits on the least matured arm it rests on", () => {
		const verdict = judged(
			[windowed([aging("control", 2000, 200, 800), aging("test", 2000, 280, 1100)])],
			14,
		);
		expect(verdict).toMatchObject({ reason: "maturing", maturity: { least_share: 0.45 } });
		expect(verdict?.recommendation).toContain("only 45% of test's 2,000 exposed");
	});

	it("decides once half of every arm has, and says how much has", () => {
		const verdict = judged(
			[windowed([aging("control", 2000, 200, 1000), aging("test", 2000, 280, 900)])],
			14,
		);
		expect(verdict).toMatchObject({
			decision: "ship",
			variant: "test",
			maturity: { least_share: 0.5, complete_at: null },
		});
		expect(verdict?.recommendation).toContain(
			"52% of its 4,000 exposed have had their 7-day window from their first exposure; the rest count what they did so far.",
		);
	});

	it("decides on the matured alone where its results count only them, and says so", () => {
		// `only_matured`: 2,000 a variant counted, 2,500 more still within their window.
		const verdict = judged(
			[
				windowed([aging("control", 2000, 200, 2500), aging("test", 2000, 280, 2500)], {
					...WEEK,
					only_matured: true,
				}),
			],
			10,
		);
		expect(verdict).toMatchObject({ decision: "ship", variant: "test" });
		expect(verdict?.maturity).toMatchObject({ least_share: 2000 / 4500, only_matured: true });
		expect(verdict?.recommendation).toContain(
			"It counts only the 4,000 of 9,000 exposed who have had their 7-day window from their first exposure (`only_matured`)",
		);
	});

	it("keeps maturing after the end, and says when every window has passed", () => {
		const end = NOW - 2 * DAY;
		const verdict = judged(
			[windowed([aging("control", 2000, 200, 1200), aging("test", 2000, 280, 1200)])],
			8,
			{ end },
		);
		expect(verdict).toMatchObject({
			decision: "keep_running",
			final: false,
			reason: "maturing",
			// The run's middle, five days ago, plus seven: two days from now.
			projected_days: 2,
			maturity: { complete_at: new Date(end + 7 * DAY).toISOString() },
		});
		expect(verdict?.recommendation).toMatch(/^Wait to decide on "Signups": it has ended/);
		expect(verdict?.recommendation).toContain(
			`every window has passed by ${new Date(end + 7 * DAY).toISOString()}`,
		);
	});

	it("calls no loser, nor no effect, while immature", () => {
		const losing = [aging("control", 2000, 280, 1500), aging("test", 2000, 200, 1500)];
		expect(judged([windowed(losing)], 14)).toMatchObject({
			decision: "keep_running",
			reason: "maturing",
		});
		expect(judged([windowed(losing, { ...WEEK, only_matured: true })], 14)).toMatchObject({
			decision: "keep_control",
			final: true,
		});
	});

	it("reads no harm from a guardrail's metric too immature to read, as its guardrails read only the matured", () => {
		const decides = windowed([aging("control", 2000, 200, 0), aging("test", 2000, 210, 0)]);
		const harm = (pending: number, only = false) =>
			windowed(
				[aging("control", 2000, 400, pending), aging("test", 2000, 250, pending)],
				{ ...WEEK, only_matured: only },
				{ uuid: "returns", name: "Returns", role: "secondary" },
			);
		expect(judged([decides, harm(1500)], 14)?.harmed).toEqual([]);
		expect(judged([decides, harm(1500, true)], 14)?.harmed).toMatchObject([
			{ uuid: "returns", variant: "test" },
		]);
		expect(judged([decides, harm(500)], 14)?.harmed).toMatchObject([
			{ uuid: "returns", variant: "test" },
		]);
	});

	it("keeps the control where every test variant was cut, matured or not", () => {
		const verdict = judged(
			[
				windowed(
					[aging("control", 2000, 200, 1500), aging("b", 2000, 150, 1500)],
					WEEK,
					{},
					SEQUENTIAL,
				),
			],
			5,
			{
				settings: SEQUENTIAL,
				cut: { b: { at: new Date(NOW - DAY).toISOString(), reason: "Signups fell." } },
			},
		);
		expect(verdict).toMatchObject({ decision: "keep_control", final: true });
	});

	it("says nothing of maturity for a metric without a window", () => {
		const verdict = judged(
			[metric([converted("control", 2000, 200), converted("test", 2000, 280)])],
			14,
		);
		expect(verdict?.maturity).toBeNull();
		expect(verdict?.recommendation).not.toContain("window");
	});

	it("words a retention's window from its start event", () => {
		const verdict = judged(
			[
				windowed([aging("control", 2000, 200, 1500), aging("test", 2000, 280, 1500)], {
					...WEEK,
					window: { anchor: "start", amount: 2, unit: "week" },
				}),
			],
			14,
			{ end: NOW - DAY },
		);
		expect(verdict?.recommendation).toContain(
			"have had their 2-week retention window from their start event",
		);
		// Ended, but no exposure anchors it, a start can come after the end: when it completes is not told.
		expect(verdict?.maturity?.complete_at).toBeNull();
	});
});
