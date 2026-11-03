/**
 * The exceptions guardrail judged on the statistics it is asked with: an
 * absolute difference per exposed one, by the sequential test (`guardrails.ts`,
 * API.md §5.45). On the numbers the live drill measured on 2026-10-15, a
 * relative lift, divided by a small control mean, read a fivefold rise as
 * clear at p = 0.085, and a control with no errors at all never gave one
 * statistic. Absolute breaches both, and stays quiet without a change, however
 * often it is looked at.
 */

import { DEFAULT_SEQUENTIAL_TUNING_PARAMETER, experimentResults } from "@plovent/query";
import { describe, expect, it } from "vitest";
import { EXCEPTIONS_UNSEEN, type GuardrailAsk, judgeAnswer } from "./guardrails.ts";

interface Side {
	n: number;
	sum: number;
	ss: number;
}

const ask = (
	difference: "absolute" | "relative",
	warning?: string,
): Pick<GuardrailAsk, "name" | "kind" | "id" | "goal" | "difference" | "warning"> => ({
	name: "Exceptions per exposed one",
	kind: "exceptions",
	id: null,
	goal: "decrease",
	difference,
	...(warning ? { warning } : {}),
});

/** A flag's exceptions, served against missed, judged as a check judges them. */
function judged(missed: Side, served: Side, difference: "absolute" | "relative", warning?: string) {
	const results = experimentResults(
		{ kind: "mean" },
		[
			{ key: "not_served", number_of_samples: missed.n, sum: missed.sum, sum_squares: missed.ss },
			{ key: "true", number_of_samples: served.n, sum: served.sum, sum_squares: served.ss },
		],
		"not_served",
		{
			method: "frequentist",
			ci_level: 0.95,
			alpha: 0.05,
			difference_type: difference,
			sequential: true,
			tuning_parameter: DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
		},
	);
	return judgeAnswer(ask(difference, warning), { kind: "experiment", results }, 100);
}

describe("the exceptions guardrail", () => {
	it("breaches where a page without errors gets a variant that throws, which a relative lift cannot judge", () => {
		const clean = { n: 300, sum: 0, ss: 0 };
		const throwing = { n: 300, sum: 45, ss: 45 };
		const absolute = judged(clean, throwing, "absolute");
		expect(absolute).toMatchObject({ verdict: "breach", variant: "true", difference: "absolute" });
		expect(absolute.delta).toBeCloseTo(0.15, 2);
		expect(absolute.detail).toContain("went up by 0.15 per exposed one (0 to 0.15)");
		// Divided by a control mean of nothing: no statistic, so never a rollback.
		expect(judged(clean, throwing, "relative").verdict).toBe("insufficient");
	});

	it("breaches at the drill's first check, which the relative lift read as clear at p = 0.085", () => {
		// 296 missed at 0.09 a person, 303 served at 0.47: the drill's first check, its spread
		// as its own interval gave it (-38% to +865% relative).
		const missed = { n: 296, sum: 27, ss: 37 };
		const served = { n: 303, sum: 142, ss: 246 };
		const relative = judged(missed, served, "relative");
		expect(relative.verdict).toBe("clear");
		const absolute = judged(missed, served, "absolute");
		expect(absolute.verdict).toBe("breach");
		expect(absolute.p_value).toBeLessThan(1e-5);
		expect(absolute.detail).toMatch(
			/^Exceptions per exposed one went up by 0\.38 per exposed one \(0\.091 to 0\.47\) for true against not_served, significantly \(p = /,
		);
	});

	it("breaches at the drill's second check, 605 against 588, a 353% rise", () => {
		const verdict = judged({ n: 605, sum: 60, ss: 70 }, { n: 588, sum: 264, ss: 600 }, "absolute");
		expect(verdict.verdict).toBe("breach");
		expect(verdict.exposures).toEqual({ not_served: 605, true: 588 });
	});

	it("stays clear without a change, and with none on either side", () => {
		expect(
			judged({ n: 400, sum: 40, ss: 44 }, { n: 400, sum: 41, ss: 45 }, "absolute"),
		).toMatchObject({ verdict: "clear" });
		const none = judged({ n: 400, sum: 0, ss: 0 }, { n: 400, sum: 0, ss: 0 }, "absolute");
		expect(none).toMatchObject({
			verdict: "clear",
			detail:
				"Exceptions per exposed one: none on any side. At these exposures, it would breach on a rise of 0.03 or more per exposed one (about 12 of 400 where not_served has none).",
		});
	});

	it("says what it cannot see with every verdict, where the project captures no uncaught errors", () => {
		const blind = judged(
			{ n: 400, sum: 0, ss: 0 },
			{ n: 400, sum: 0, ss: 0 },
			"absolute",
			EXCEPTIONS_UNSEEN,
		);
		expect(blind.verdict).toBe("clear");
		expect(blind.warning).toBe(EXCEPTIONS_UNSEEN);
		expect(blind.detail).toMatch(
			/^Exceptions per exposed one: none on any side\. At these exposures/,
		);
		expect(blind.detail.endsWith(` ${EXCEPTIONS_UNSEEN}`)).toBe(true);
		const few = judged(
			{ n: 40, sum: 0, ss: 0 },
			{ n: 40, sum: 0, ss: 0 },
			"absolute",
			EXCEPTIONS_UNSEEN,
		);
		expect(few.verdict).toBe("insufficient");
		expect(few.detail).toContain(EXCEPTIONS_UNSEEN);
	});

	it("keeps its false alarms under alpha, however often each rollout is checked", () => {
		// Both sides throw for one person in ten: no change. Each of 300 rollouts is checked as
		// it grows, ten times from 100 to 1,000 a side, as a check every 15 minutes would.
		let seed = 20261015;
		const random = () => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return seed / 2147483648;
		};
		let alarmed = 0;
		const rollouts = 300;
		for (let rollout = 0; rollout < rollouts; rollout++) {
			let missed = 0;
			let served = 0;
			let n = 0;
			let alarm = false;
			for (let look = 1; look <= 10; look++) {
				for (; n < look * 100; n++) {
					if (random() < 0.1) missed++;
					if (random() < 0.1) served++;
				}
				const verdict = judged(
					{ n, sum: missed, ss: missed },
					{ n, sum: served, ss: served },
					"absolute",
				);
				if (verdict.verdict === "breach") alarm = true;
			}
			if (alarm) alarmed++;
		}
		// The sequential test's p-values hold at every look: at most alpha's 5% ever alarm.
		expect(alarmed / rollouts).toBeLessThan(0.05);
	});
});

describe("what a check can see, said with its verdict", () => {
	it("says the rise a guardrail over a clean control would breach on, at the exposures so far", () => {
		const clear = judged({ n: 400, sum: 0, ss: 0 }, { n: 400, sum: 0, ss: 0 }, "absolute");
		expect(clear.detectable).toMatchObject({
			difference: "absolute",
			way: "up",
			at: "now",
			exposures: { not_served: 400, true: 400 },
		});
		// The sequential test's bound at 800 is 12.2: 12.2 of 412 throwing.
		expect(clear.detectable?.value as number).toBeCloseTo(0.0295, 3);
	});

	it("short of min_exposures, says what it would see once the smaller side has them, the split as it is", () => {
		// A flag at 5%: 20 served against 380 missed; once 100 are served, 1,900 missed.
		const few = judged({ n: 380, sum: 0, ss: 0 }, { n: 20, sum: 0, ss: 0 }, "absolute");
		expect(few.verdict).toBe("insufficient");
		expect(few.detectable).toMatchObject({
			at: "min_exposures",
			exposures: { not_served: 1900, true: 100 },
		});
		expect(few.detectable?.value as number).toBeCloseTo(0.0889, 3);
		expect(few.detail).toBe(
			"true against not_served: 20 exposed on the smaller side, of the 100 needed before it is judged. Once each side has 100 exposed, it would breach on a rise of 0.089 or more per exposed one (about 9 of 100 where not_served has none).",
		);
		// An even split, a hundred a side: a fifth of those served throwing.
		const even = judged({ n: 40, sum: 0, ss: 0 }, { n: 40, sum: 0, ss: 0 }, "absolute");
		expect(even.detectable?.value as number).toBeCloseTo(0.2064, 3);
	});

	it("sizes a metric's move against its goal, relative, at its control's spread", () => {
		// Signups, one in ten of 500 a side: clear, and a fall of over a third would breach.
		const results = experimentResults(
			{ kind: "funnel" },
			[
				{ key: "control", number_of_samples: 500, sum: 50, sum_squares: 50 },
				{ key: "test", number_of_samples: 500, sum: 48, sum_squares: 48 },
			],
			"control",
			{
				method: "frequentist",
				ci_level: 0.95,
				alpha: 0.05,
				difference_type: "relative",
				sequential: true,
				tuning_parameter: DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
			},
		);
		const verdict = judgeAnswer(
			{ name: "Signups", kind: "metric", id: "m", goal: "increase", shape: "proportion" },
			{ kind: "experiment", results },
			100,
		);
		expect(verdict.verdict).toBe("clear");
		expect(verdict.detectable).toMatchObject({ difference: "relative", way: "down", at: "now" });
		expect(verdict.detectable?.value as number).toBeGreaterThan(0.35);
		expect(verdict.detectable?.value as number).toBeLessThan(0.5);
		expect(verdict.detail).toMatch(
			/^Signups: no variant significantly below control\. At these exposures, it would breach on a fall of 4\d% or more\.$/,
		);
	});
});

describe("a sampled project's guardrail", () => {
	/** Exceptions of `n` kept a side, each standing for `rate`, `served` of those served throwing once. */
	function sampled(n: number, served: number, rate: number) {
		const side = (key: string, sum: number) => ({
			key,
			number_of_samples: n * rate,
			sum: sum * rate,
			sum_squares: sum * rate,
			...(rate === 1 ? {} : { weight_sum_squares: n * rate * rate }),
		});
		const results = experimentResults(
			{ kind: "mean" },
			[side("not_served", 0), side("true", served)],
			"not_served",
			{
				method: "frequentist",
				ci_level: 0.95,
				alpha: 0.05,
				difference_type: "absolute",
				sequential: true,
				tuning_parameter: DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
			},
		);
		return judgeAnswer(ask("absolute"), { kind: "experiment", results }, 100);
	}

	it("judges the kept, not their copies: what only the copies would breach on is clear", () => {
		// 150 kept a side, 6 of those served throwing: as 1,200 copies a side, a breach.
		expect(sampled(150 * 8, 6 * 8, 1).verdict).toBe("breach");
		const kept = sampled(150, 6, 8);
		expect(kept.verdict).toBe("clear");
		expect(kept.exposures).toEqual({ not_served: 1200, true: 1200 });
		expect(kept.detectable).toMatchObject({
			at: "now",
			exposures: { not_served: 150, true: 150 },
		});
	});

	it("counts min_exposures in draws: 50 kept a side are not 100, however many they stand for", () => {
		const few = sampled(50, 4, 8);
		expect(few.verdict).toBe("insufficient");
		expect(few.detail).toMatch(
			/^true against not_served: 50 exposed on the smaller side, of the 100 needed/,
		);
	});
});
