// Variant triage's rules (API.md §5.57, the internal plan's D2): the
// panel's trials, the votes' aggregation with the position taken out and
// abstention under the margin, the calibration that turns the predictor off,
// the prior a bandit reads, and what an experiment's decision scores.

import { describe, expect, it } from "vitest";
import type { StoredExperiment } from "./experiments.ts";
import { specHash } from "./slots.ts";
import type { Experiment as ExperimentRule } from "./types.ts";
import {
	aggregatePair,
	appliedVotes,
	calibrationOf,
	entryOrder,
	memoryVariantTriage,
	type OrderTally,
	plannedTrials,
	priorFromTriage,
	rankingResults,
	signTest,
	TRIAGE_PREDICTIONS_KEPT_MOST,
	TRIAGE_PRIOR_MOST,
	type TriagePrediction,
	type TriageRanking,
	triagePrior,
	variantOutcome,
	wilson,
} from "./varianttriage.ts";

const t = (variant: number, control: number, cant_tell = 0): OrderTally => ({
	variant,
	control,
	cant_tell,
});

describe("the panel", () => {
	it("plans each pair half in each order, shuffled across pairs, numbered after", () => {
		const trials = plannedTrials(["a", "b"], 8);
		expect(trials).toHaveLength(16);
		expect(trials.map((one) => one.trial)).toEqual(
			Array.from({ length: 16 }, (_, i) => `t${i + 1}`),
		);
		for (const pair of ["a", "b"]) {
			const own = trials.filter((one) => one.pair === pair);
			expect(own.filter((one) => one.order === "variant_first")).toHaveLength(4);
			expect(own.filter((one) => one.order === "control_first")).toHaveLength(4);
		}
		// Unshuffled, pair by pair and order by order; shuffled, another order, renumbered.
		const kept = plannedTrials(["a", "b"], 8, (n) => n - 1);
		expect(kept.map((one) => `${one.pair}:${one.order[0]}`)).toEqual([
			...Array.from({ length: 4 }, () => "a:v"),
			...Array.from({ length: 4 }, () => "a:c"),
			...Array.from({ length: 4 }, () => "b:v"),
			...Array.from({ length: 4 }, () => "b:c"),
		]);
		const moved = plannedTrials(["a", "b"], 8, () => 0);
		expect(moved.map((one) => `${one.pair}:${one.order[0]}`)).not.toEqual(
			kept.map((one) => `${one.pair}:${one.order[0]}`),
		);
		expect(moved[15]).toMatchObject({ trial: "t16", pair: "a", order: "variant_first" });
	});

	it("takes one vote a trial, by its id or by its pair and order, and refuses the rest", () => {
		const ranking: TriageRanking = {
			id: "rk_1",
			slot: "hero",
			experiment_id: 1,
			flag: "f",
			votes_per_pair: 8,
			pairs: [{ variant: "a", spec: "s", checks: null, images: [] }],
			trials: plannedTrials(["a"], 8, (n) => n - 1),
			skipped: [],
			at: 0,
			by: "x",
			completed_at: null,
		};
		const first = ranking.trials[0];
		const { ranking: after, refused } = appliedVotes(
			ranking,
			[
				{ trial: first?.trial, choice: "first" },
				{ trial: first?.trial, choice: "first" },
				{ trial: first?.trial, choice: "second" },
				{ trial: "t99", choice: "first" },
				{ pair: "a", order: "control_first", choice: "cant_tell" },
				{ pair: "zz", order: "control_first", choice: "first" },
				{
					trial: first?.trial,
					pair: "a",
					order: first?.order === "variant_first" ? "control_first" : "variant_first",
					choice: "first",
				},
				{ choice: "first" },
			],
			5,
		);
		expect(refused.map((one) => one.index)).toEqual([2, 3, 5, 6, 7]);
		expect(after.trials.filter((one) => one.choice !== null)).toHaveLength(2);
		expect(after.trials.find((one) => one.trial === first?.trial)).toMatchObject({
			choice: "first",
			at: 5,
		});
		// Every control-first trial voted: the next by pair and order is refused.
		const full = appliedVotes(
			after,
			Array.from({ length: 4 }, () => ({
				pair: "a",
				order: "control_first" as const,
				choice: "first" as const,
			})),
			6,
		);
		expect(full.refused.map((one) => one.index)).toEqual([3]);
		// Complete, it takes nothing more, though the same vote again is no refusal.
		const done = appliedVotes(
			{ ...after, completed_at: 7 },
			[
				{ trial: first?.trial, choice: "first" },
				{ trial: first?.trial, choice: "second" },
			],
			8,
		);
		expect(done.refused.map((one) => one.index)).toEqual([1]);
	});
});

describe("the aggregation", () => {
	it("maps each vote to the arm shown in that position", () => {
		const ranking: TriageRanking = {
			id: "rk_1",
			slot: "hero",
			experiment_id: 1,
			flag: "f",
			votes_per_pair: 8,
			pairs: [{ variant: "a", spec: "s", checks: null, images: [] }],
			trials: [
				{ trial: "t1", pair: "a", order: "variant_first", choice: "first", at: 1 },
				{ trial: "t2", pair: "a", order: "variant_first", choice: "second", at: 1 },
				{ trial: "t3", pair: "a", order: "control_first", choice: "second", at: 1 },
				{ trial: "t4", pair: "a", order: "control_first", choice: "cant_tell", at: 1 },
				{ trial: "t5", pair: "a", order: "control_first", choice: null, at: null },
			],
			skipped: [],
			at: 0,
			by: "x",
			completed_at: null,
		};
		expect(rankingResults(ranking)[0]?.votes).toEqual({
			variant_first: t(1, 1),
			control_first: t(1, 0, 1),
		});
	});

	it("decides a near-unanimous panel of eight, preferred in each order", () => {
		const better = aggregatePair("a", { variant_first: t(4, 0), control_first: t(3, 1) }, 8);
		expect(better).toMatchObject({ verdict: "likely_better", reason: "decided", p_value: 0.0703 });
		const worse = aggregatePair("a", { variant_first: t(0, 4), control_first: t(0, 4) }, 8);
		expect(worse).toMatchObject({ verdict: "likely_worse", reason: "decided", p_value: 0.0078 });
		expect(worse.preference).toBe(-1);
	});

	it("abstains under the margin", () => {
		const six = aggregatePair("a", { variant_first: t(3, 1), control_first: t(3, 1) }, 8);
		expect(six).toMatchObject({ verdict: "cant_tell", reason: "margin", p_value: 0.2891 });
		// Can't tell votes count toward the panel, not the test: three decisive of eight never decide.
		const few = aggregatePair("a", { variant_first: t(2, 0, 2), control_first: t(1, 0, 3) }, 8);
		expect(few).toMatchObject({ verdict: "cant_tell", reason: "margin" });
		const none = aggregatePair("a", { variant_first: t(0, 0, 4), control_first: t(0, 0, 4) }, 8);
		expect(none).toMatchObject({ verdict: "cant_tell", reason: "no_preference", p_value: null });
	});

	it("cancels a judge that picks a position, not a design", () => {
		// Always the first shown: the variant's four in one order, the control's four in the other.
		const first = aggregatePair("a", { variant_first: t(4, 0), control_first: t(0, 4) }, 8);
		expect(first).toMatchObject({
			verdict: "cant_tell",
			reason: "no_preference",
			preference: 0,
			position_bias: 1,
		});
		// Mostly the first, leaning to the variant: 12 to 4 passes the sign test pooled, but one
		// order alone ties, so the preference is a position's, and it is not decided.
		const leaning = aggregatePair("a", { variant_first: t(8, 0), control_first: t(4, 4) }, 16);
		expect(leaning.p_value).toBeLessThan(0.1);
		expect(leaning).toMatchObject({ verdict: "cant_tell", reason: "order_flip" });
		expect(leaning.position_bias).toBe(0.5);
	});

	it("decides nothing until both orders have their votes", () => {
		const short = aggregatePair("a", { variant_first: t(4, 0), control_first: t(3, 0) }, 8);
		expect(short).toMatchObject({ verdict: "cant_tell", reason: "incomplete" });
	});

	it("is the exact two-sided sign test", () => {
		expect(signTest(7, 8)).toBeCloseTo(18 / 256, 10);
		expect(signTest(1, 8)).toBeCloseTo(18 / 256, 10);
		expect(signTest(4, 8)).toBe(1);
		expect(signTest(30, 32)).toBeCloseTo((2 * (1 + 32 + 496)) / 2 ** 32, 12);
		expect(signTest(0, 0)).toBe(1);
	});

	it("orders arms likely better first where on, as given where off", () => {
		const results = [
			{ variant: "a", verdict: "likely_worse" as const, preference: -0.8 },
			{ variant: "b", verdict: "cant_tell" as const, preference: 0.2 },
			{ variant: "c", verdict: "likely_better" as const, preference: 0.7 },
			{ variant: "d", verdict: "likely_better" as const, preference: 0.9 },
			{ variant: "e", verdict: "cant_tell" as const, preference: 0.2 },
		];
		expect(entryOrder(results, true)).toEqual(["d", "c", "b", "e", "a"]);
		expect(entryOrder(results, false)).toEqual(["a", "b", "c", "d", "e"]);
	});
});

/** A scored prediction. */
const scored = (
	n: number,
	verdict: TriagePrediction["verdict"],
	outcome: TriagePrediction["outcome"],
	at = n,
): TriagePrediction => ({
	ranking: `rk_${String(n).padStart(4, "0")}`,
	slot: "hero",
	experiment_id: n,
	variant: "a",
	spec: "s",
	verdict,
	reason: verdict === "cant_tell" ? "margin" : "decided",
	preference: 0,
	p_value: null,
	enabled: true,
	prior: null,
	at,
	outcome,
	scored_at: outcome === null ? null : at,
});

/** `hits` right and `misses` wrong of decisive predictions on decisive outcomes. */
const record = (hits: number, misses: number): TriagePrediction[] => [
	...Array.from({ length: hits }, (_, i) =>
		scored(i, i % 2 ? "likely_better" : "likely_worse", i % 2 ? "better" : "worse"),
	),
	...Array.from({ length: misses }, (_, i) =>
		scored(1000 + i, i % 2 ? "likely_better" : "likely_worse", i % 2 ? "worse" : "better"),
	),
];

describe("calibration", () => {
	it("is consistent accuracy over decisive predictions on decisive outcomes, the rest said apart", () => {
		const calibration = calibrationOf([
			...record(3, 1),
			scored(50, "likely_better", "flat"),
			scored(51, "cant_tell", "better"),
			scored(52, "likely_worse", null),
			scored(53, "likely_better", "void"),
		]);
		expect(calibration).toMatchObject({
			resolved: 4,
			hits: 3,
			accuracy: 0.75,
			flat: 1,
			abstained: 1,
			pending: 1,
			enabled: true,
		});
		expect(calibration.interval).toEqual(wilson(3, 4));
	});

	it("counts a variant's latest prediction, an earlier ranking's superseded", () => {
		const early = { ...scored(1, "likely_worse", "better", 10), ranking: "rk_a" };
		const late = { ...scored(1, "likely_better", "better", 20), ranking: "rk_b" };
		expect(calibrationOf([early, late])).toMatchObject({ resolved: 1, hits: 1 });
		expect(calibrationOf([late, early])).toMatchObject({ resolved: 1, hits: 1 });
	});

	it("is on by the published figures until 20 are decided, then only while shown above chance", () => {
		// 19 decided, all wrong: not yet the project's own figure.
		expect(calibrationOf(record(0, 19))).toMatchObject({ enabled: true, reliability: 0.14 });
		// 20 at 50%: its lower bound is under chance, so off, and said so.
		const coin = calibrationOf(record(10, 10));
		expect(coin.enabled).toBe(false);
		expect(coin.reason).toMatch(/^Off: 10 of 20/u);
		expect(coin.reason).toMatch(/still taken and scored/u);
		// 14 of 20 (70%): its lower bound, 48%, is under chance still.
		expect(calibrationOf(record(14, 6)).enabled).toBe(false);
		expect(wilson(14, 20)[0]).toBeLessThan(0.5);
		// 15 of 20 (75%): 53%, on, and a prior from its own accuracy.
		const good = calibrationOf(record(15, 5));
		expect(wilson(15, 20)[0]).toBeGreaterThanOrEqual(0.5);
		expect(good).toMatchObject({ enabled: true, reliability: 0.5 });
		expect(good.reason).toMatch(/^On: 15 of 20/u);
		// A coin earns its way back with more data at 65%: 65 of 100.
		expect(calibrationOf(record(65, 35)).enabled).toBe(true);
	});

	it("is the Wilson score interval", () => {
		expect(wilson(15, 20)).toEqual([0.5313, 0.8881]);
		expect(wilson(0, 0)).toEqual([0, 1]);
		expect(wilson(0, 10)[0]).toBe(0);
	});
});

describe("the prior", () => {
	it("is worth at most 10 pseudo-observations, scaled by how far above chance, none for can't tell or off", () => {
		expect(triagePrior("likely_better", { enabled: true, reliability: 0.14 })).toEqual({
			lift: 0.05,
			n: 1.4,
		});
		expect(triagePrior("likely_worse", { enabled: true, reliability: 1 })).toEqual({
			lift: -0.05,
			n: TRIAGE_PRIOR_MOST,
		});
		expect(triagePrior("likely_better", { enabled: true, reliability: 3 })?.n).toBe(10);
		expect(triagePrior("cant_tell", { enabled: true, reliability: 1 })).toBeNull();
		expect(triagePrior("likely_better", { enabled: false, reliability: 1 })).toBeNull();
		expect(triagePrior("likely_better", { enabled: true, reliability: 0 })).toBeNull();
	});

	it("is a Beta's pseudo-counts at the control's rate, or a mean and weight, capped", () => {
		const beta = priorFromTriage({ lift: 0.05, n: 10 }, { rate: 0.1 });
		expect(beta?.alpha).toBeCloseTo(1.05, 10);
		expect(beta?.beta).toBeCloseTo(8.95, 10);
		expect((beta?.alpha ?? 0) + (beta?.beta ?? 0)).toBeCloseTo(10, 10);
		// Whatever it was given, never more than 10.
		const capped = priorFromTriage({ prior: { lift: -0.05, n: 50 } }, { rate: 0.2 });
		expect((capped?.alpha ?? 0) + (capped?.beta ?? 0)).toBeCloseTo(10, 10);
		expect(capped?.alpha).toBeCloseTo(1.9, 10);
		expect(priorFromTriage({ lift: 0.05, n: 4 }, { mean: 20 })).toEqual({ mean: 21, n: 4 });
		expect(priorFromTriage({ prior: null }, { rate: 0.1 })).toBeNull();
		expect(priorFromTriage(null, { mean: 3 })).toBeNull();
	});
});

/** An experiment as kept, in what scoring reads. */
const experiment = (over: Partial<StoredExperiment> = {}): StoredExperiment =>
	({
		id: 1,
		deleted: false,
		baseline: null,
		start_date: 1,
		end_date: null,
		conclusion: null,
		cut_variants: [],
		...over,
	}) as StoredExperiment;

const A = { slot: "hero", props: { headline: "A" } };
const B = { slot: "hero", props: { headline: "B" } };
const rule = (variants: { key: string; value?: unknown }[]) =>
	({ variants: variants.map((one) => ({ ...one, weight: 50 })) }) as unknown as ExperimentRule;
const one = rule([{ key: "control" }, { key: "a", value: A }]);
const two = rule([{ key: "control" }, { key: "a", value: A }, { key: "b", value: B }]);

describe("what an experiment's decision scores", () => {
	it("scores shipped better, cut or lost worse, inconclusive flat", () => {
		const spec = specHash(A);
		const soak = { variant: "a", started_at: 2, ends_at: 3 };
		expect(variantOutcome(experiment({ soak }), one, "a", spec)).toBe("better");
		const cut = { key: "a", at: 2, reason: "harm", restored_at: null, restored_by: null };
		expect(variantOutcome(experiment({ cut_variants: [cut] }), one, "a", spec)).toBe("worse");
		// Restored, the cut scores nothing; still running, it waits.
		expect(
			variantOutcome(
				experiment({ cut_variants: [{ ...cut, restored_at: 3, restored_by: "p" }] }),
				one,
				"a",
				spec,
			),
		).toBeNull();
		expect(variantOutcome(experiment({ end_date: 5, conclusion: "lost" }), one, "a", spec)).toBe(
			"worse",
		);
		expect(
			variantOutcome(experiment({ end_date: 5, conclusion: "inconclusive" }), one, "a", spec),
		).toBe("flat");
		expect(variantOutcome(experiment({ end_date: 5, conclusion: "won" }), one, "a", spec)).toBe(
			"better",
		);
	});

	it("scores an optimizer's drop worse only where it read the arm below the control", () => {
		const spec = specHash(A);
		const dropped = (p_control: number | null) =>
			experiment({
				cut_variants: [
					{
						key: "a",
						at: 2,
						reason: "Dropped by its optimizer",
						restored_at: null,
						restored_by: null,
					},
				],
				bandit: {
					optimizer: {
						max_arms: 6,
						last_added_at: null,
						arms: [{ key: "a", state: "dropped", p_control, p_best: 0.004, dropped_at: 2 }],
					},
				} as never,
			});
		// Its chance of beating the control under 5%: shown worse than it.
		expect(variantOutcome(dropped(0.01), one, "a", spec)).toBe("worse");
		// Dropped for its chance of being the best alone, still above the control, or unread: not shown worse.
		expect(variantOutcome(dropped(0.62), one, "a", spec)).toBe("void");
		expect(variantOutcome(dropped(0.2), one, "a", spec)).toBe("void");
		expect(variantOutcome(dropped(null), one, "a", spec)).toBe("void");
		// A guardrail's cut of an optimizer's live arm stays worse.
		const guarded = experiment({
			cut_variants: [{ key: "a", at: 2, reason: "harm", restored_at: null, restored_by: null }],
			bandit: {
				optimizer: {
					max_arms: 6,
					last_added_at: null,
					arms: [{ key: "a", state: "live", p_control: 0.7, p_best: 0.5, dropped_at: null }],
				},
			} as never,
		});
		expect(variantOutcome(guarded, one, "a", spec)).toBe("worse");
	});

	it("scores nothing it cannot tell: undecided, stopped, invalid, another's win, changed or gone", () => {
		const spec = specHash(A);
		expect(variantOutcome(experiment({ end_date: 5 }), one, "a", spec)).toBeNull();
		expect(
			variantOutcome(experiment({ end_date: 5, conclusion: "stopped_early" }), one, "a", spec),
		).toBe("void");
		expect(variantOutcome(experiment({ end_date: 5, conclusion: "invalid" }), one, "a", spec)).toBe(
			"void",
		);
		// Of two test variants, a win shipped as the other's says nothing of this one.
		const soak = { variant: "b", started_at: 2, ends_at: 3 };
		expect(
			variantOutcome(experiment({ end_date: 5, conclusion: "won", soak }), two, "a", spec),
		).toBe("void");
		expect(variantOutcome(experiment({ end_date: 5, conclusion: "won" }), two, "a", spec)).toBe(
			"void",
		);
		// Its props changed since it was ranked: another variant.
		expect(variantOutcome(experiment({ soak: { ...soak, variant: "a" } }), one, "a", "other")).toBe(
			"void",
		);
		expect(variantOutcome(undefined, undefined, "a", spec)).toBe("void");
		expect(variantOutcome(experiment({ deleted: true }), one, "a", spec)).toBe("void");
		// The control shipped, a loss said: worse.
		expect(
			variantOutcome(
				experiment({
					end_date: 5,
					conclusion: "lost",
					soak: { variant: "control", started_at: 2, ends_at: 3 },
				}),
				one,
				"a",
				spec,
			),
		).toBe("worse");
	});
});

describe("the memory store", () => {
	it("keeps the newest predictions, scores each once", () => {
		const store = memoryVariantTriage();
		const ranking = (id: string): TriageRanking => ({
			id,
			slot: "hero",
			experiment_id: 1,
			flag: "f",
			votes_per_pair: 8,
			pairs: [],
			trials: [],
			skipped: [],
			at: 1,
			by: "x",
			completed_at: null,
		});
		store({ op: "put", ranking: ranking("rk_1") });
		store({
			op: "complete",
			id: "rk_1",
			at: 2,
			predictions: [{ ...scored(1, "likely_better", null), ranking: "rk_1" }],
		});
		store({
			op: "score",
			scores: [{ ranking: "rk_1", variant: "a", outcome: "better", scored_at: 3 }],
		});
		store({
			op: "score",
			scores: [{ ranking: "rk_1", variant: "a", outcome: "worse", scored_at: 4 }],
		});
		expect(store({ op: "predictions" })).toMatchObject([{ outcome: "better", scored_at: 3 }]);
		expect(store({ op: "predictions", unscored: true })).toEqual([]);
		expect(TRIAGE_PREDICTIONS_KEPT_MOST).toBe(5000);
	});
});
