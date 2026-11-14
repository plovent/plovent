/**
 * Whole-run guardrails simulated (API.md §5.45; the owner's decision of
 * 2026-11-14): an experiment checked every 15 minutes for two weeks, its
 * exceptions at every check and its primary metric hourly, each judged as a
 * check judges it — `experimentResults` over the arms' sums, as the query
 * answers, at the share of `alpha` the planner asks — and its split by the
 * always-valid multinomial test.
 *
 * - With no effect, the chance anything trips over the whole run stays
 *   under `alpha`, however many looks: the sequential test's promise, which
 *   the fixed-horizon test, looked at as often, breaks many times over.
 * - A clear loser, −15% on the primary metric, is cut; its sibling without
 *   an effect is not.
 * - A broken split pauses; a sound one, looked at 1,344 times, does not.
 *
 * Seeded, so each run is the same.
 */

import { DEFAULT_SEQUENTIAL_TUNING_PARAMETER, experimentResults } from "@plovent/query";
import { describe, expect, it } from "vitest";
import {
	GUARDRAIL_DEFAULTS,
	type GuardrailAsk,
	type GuardrailVerdict,
	judgeAnswer,
	judgeSplit,
} from "./guardrails.ts";

/** Mulberry32: a small seeded generator, so the simulation is the same every run. */
function random(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

/** A Poisson draw by inversion: small rates only, as exceptions per person are. */
function poisson(rate: number, r: () => number): number {
	const limit = Math.exp(-rate);
	let k = 0;
	let product = r();
	while (product > limit) {
		k++;
		product *= r();
	}
	return k;
}

interface Sums {
	key: string;
	number_of_samples: number;
	sum: number;
	sum_squares: number;
}

interface Arm {
	key: string;
	/** Its share of the split, as a percentage. */
	weight: number;
	conversion: number;
	exceptions: number;
}

const CHECKS_PER_HOUR = 4;
/** Two weeks of checks, every 15 minutes: 1,344 looks at the exceptions, 336 at the metric. */
const CHECKS = 14 * 24 * CHECKS_PER_HOUR;
const MIN_EXPOSURES = GUARDRAIL_DEFAULTS.min_exposures;

/** The asks a check makes of a whole run, as `planGuardrails` makes them: each at its share of `alpha`. */
function asksOf(
	guardrails: number,
	tests: number,
): { primary: GuardrailAsk; exceptions: GuardrailAsk } {
	const each = GUARDRAIL_DEFAULTS.alpha / (guardrails * tests);
	return {
		primary: {
			name: "Purchases",
			kind: "primary",
			id: "m1",
			goal: "increase",
			question: {},
			shape: "proportion",
			severity: "rollback",
			margin: GUARDRAIL_DEFAULTS.primary_margin,
			alpha: each,
		},
		exceptions: {
			name: "Exceptions per exposed one",
			kind: "exceptions",
			id: null,
			goal: "decrease",
			question: {},
			difference: "absolute",
			shape: "count",
			severity: "rollback",
			alpha: each,
		},
	};
}

/** An `experiment` question's answer from the arms' sums, as the query works it out. */
function answered(
	sums: readonly Sums[],
	difference: "absolute" | "relative",
	alpha: number,
	sequential = true,
) {
	return {
		kind: "experiment",
		results: experimentResults({ kind: "mean" }, sums, "control", {
			method: "frequentist",
			ci_level: 0.95,
			alpha,
			difference_type: difference,
			sequential,
			tuning_parameter: DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
		}),
	};
}

interface Run {
	/** The variants cut, and the check each was cut at. */
	cut: Map<string, number>;
	/** The check a mismatch of the split paused it at, if one did. */
	paused: number | null;
}

/**
 * One run, checked as a whole run's watch checks it: arrivals each quarter
 * hour, every exposed one converting and throwing as their arm says, its
 * exceptions judged every check, its primary metric hourly, its split at
 * each. A variant breaching is cut, judged no more; a mismatch pauses.
 */
function simulate(
	arms: readonly Arm[],
	perQuarterHour: number,
	seed: number,
	options: { sequential?: boolean; split?: Readonly<Record<string, number>> } = {},
): Run {
	const r = random(seed);
	const tests = arms.length - 1;
	const { primary, exceptions } = asksOf(2, tests);
	const asked = 2 * (primary.alpha as number);
	const conversions = arms.map((arm) => ({
		key: arm.key,
		number_of_samples: 0,
		sum: 0,
		sum_squares: 0,
	}));
	const errors = arms.map((arm) => ({
		key: arm.key,
		number_of_samples: 0,
		sum: 0,
		sum_squares: 0,
	}));
	// Where the units really land: the split as given, or a broken one.
	const shares = arms.map((arm) => options.split?.[arm.key] ?? arm.weight);
	const total = shares.reduce((sum, share) => sum + share, 0);
	const run: Run = { cut: new Map(), paused: null };
	const breached = (verdict: GuardrailVerdict, check: number) => {
		if (verdict.verdict !== "breach") return;
		for (const arm of verdict.arms ?? []) if (!run.cut.has(arm)) run.cut.set(arm, check);
	};
	for (let check = 1; check <= CHECKS; check++) {
		for (let i = 0; i < perQuarterHour * arms.length; i++) {
			let pick = r() * total;
			let index = 0;
			while (pick >= (shares[index] as number) && index < arms.length - 1) {
				pick -= shares[index] as number;
				index++;
			}
			const arm = arms[index] as Arm;
			const converted = r() < arm.conversion ? 1 : 0;
			const thrown = poisson(arm.exceptions, r);
			const c = conversions[index] as Sums;
			c.number_of_samples++;
			c.sum += converted;
			c.sum_squares += converted;
			const e = errors[index] as Sums;
			e.number_of_samples++;
			e.sum += thrown;
			e.sum_squares += thrown * thrown;
		}
		const skip = [...run.cut.keys()];
		const thrown = answered(errors, "absolute", asked, options.sequential);
		breached(judgeAnswer(exceptions, thrown, MIN_EXPOSURES, { alpha: asked }, skip), check);
		if (check % CHECKS_PER_HOUR === 0) {
			breached(
				judgeAnswer(
					options.sequential === false ? { ...primary, margin: undefined } : primary,
					answered(conversions, "relative", asked, options.sequential),
					MIN_EXPOSURES,
					{ alpha: asked },
					skip,
				),
				check,
			);
		}
		const split = judgeSplit(
			thrown,
			Object.fromEntries(arms.map((arm) => [arm.key, run.cut.has(arm.key) ? 0 : arm.weight])),
			MIN_EXPOSURES,
		);
		if (split.verdict === "breach") {
			run.paused = check;
			return run;
		}
		// Every test variant cut: nothing is left to judge.
		if (run.cut.size === tests) return run;
	}
	return run;
}

const AB: Arm[] = [
	{ key: "control", weight: 50, conversion: 0.05, exceptions: 0.02 },
	{ key: "test", weight: 50, conversion: 0.05, exceptions: 0.02 },
];

describe("a whole run's guardrails, simulated", () => {
	it("trip under alpha over two weeks of checks where nothing differs, where fixed-horizon looks trip many times over", () => {
		const runs = 200;
		let tripped = 0;
		let naive = 0;
		for (let seed = 1; seed <= runs; seed++) {
			// 25 exposed an arm a quarter hour: 2,400 a day, about 34,000 an arm by the end.
			const run = simulate(AB, 25, seed);
			if (run.cut.size > 0 || run.paused !== null) tripped++;
			if (seed <= 60) {
				const fixed = simulate(AB, 25, 10_000 + seed, { sequential: false });
				if (fixed.cut.size > 0) naive++;
			}
		}
		const rate = tripped / runs;
		expect(rate).toBeLessThanOrEqual(GUARDRAIL_DEFAULTS.alpha);
		// The same looks with a fixed-horizon test: the peeking the sequential test is there for.
		expect(naive / 60).toBeGreaterThan(3 * GUARDRAIL_DEFAULTS.alpha);
	}, 120_000);

	it("cut a clear loser, 15% down on the primary metric, and leave its sibling without an effect", () => {
		const arms: Arm[] = [
			{ key: "control", weight: 34, conversion: 0.2, exceptions: 0.02 },
			{ key: "loser", weight: 33, conversion: 0.17, exceptions: 0.02 },
			{ key: "same", weight: 33, conversion: 0.2, exceptions: 0.02 },
		];
		let cut = 0;
		let wrong = 0;
		const days: number[] = [];
		for (let seed = 1; seed <= 10; seed++) {
			// 300 exposed an arm an hour.
			const run = simulate(arms, 75, seed);
			if (run.cut.has("loser")) {
				cut++;
				days.push((run.cut.get("loser") as number) / (24 * CHECKS_PER_HOUR));
			}
			if (run.cut.has("same")) wrong++;
			expect(run.paused).toBeNull();
		}
		expect(cut).toBe(10);
		expect(wrong).toBe(0);
		// Within the two weeks, at about 7,200 exposed an arm a day.
		expect(Math.max(...days)).toBeLessThan(14);
	}, 120_000);

	it("pause a run whose split is broken, and never one whose split holds", () => {
		let held = 0;
		for (let seed = 1; seed <= 40; seed++) {
			if (simulate(AB, 25, 500 + seed).paused !== null) held++;
		}
		// The split's test is always valid at 0.001: no sound split paused in 40 two-week runs.
		expect(held).toBe(0);
		// 52 to 48 where 50 to 50 was asked: caught well within the run.
		const broken = simulate(AB, 25, 7, { split: { control: 52, test: 48 } });
		expect(broken.paused).not.toBeNull();
		expect(broken.cut.size).toBe(0);
	}, 120_000);
});
