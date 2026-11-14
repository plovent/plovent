/**
 * The split's check of a run whose guardrails cut a variant and a person
 * restored it (API.md §5.45). A cut variant gains no one while it is cut, so
 * over the whole run it is short of its share by as many as the cut
 * stretch gave the rest; checked against the whole split, a restore soon
 * paused the run for a mismatch that was none. The check now reads the
 * exposures by stretch between cuts and restores, each one counted in the
 * stretch they first came to the flag in, against its live variants' shares,
 * the stretches' Bayes factors multiplied: a martingale under a sound split
 * however the stretches change, so it stays valid at every check.
 *
 * Simulated as `guardrails-simulation.test.ts` is: two weeks of checks every
 * 15 minutes, b cut on day 3 and restored on day 8, seeded.
 */

import { stratifiedSequentialSampleRatioMismatch } from "@plovent/query";
import { describe, expect, it } from "vitest";
import { judgeSplit, SRM_THRESHOLD } from "./guardrails.ts";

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

const SHARES = { control: 34, b: 33, c: 33 };
const KEYS = Object.keys(SHARES) as Array<keyof typeof SHARES>;
const MIN_EXPOSURES = 100;
const CHECKS_PER_DAY = 96;
const CHECKS = 14 * CHECKS_PER_DAY;
/** b cut at the end of day 3, restored at the end of day 8. */
const CUT = 3 * CHECKS_PER_DAY;
const RESTORE = 8 * CHECKS_PER_DAY;

interface Stretch {
	from: string | null;
	to: string | null;
	variants: string[];
	exposures: Record<string, number>;
	draws: Record<string, number>;
	left_out: number;
}

/** The three stretches the cut and restore make, as an `experiment_exposures` answer says them. */
function stretches(): Stretch[] {
	const of = (variants: string[], from: string | null, to: string | null): Stretch => ({
		from,
		to,
		variants,
		exposures: Object.fromEntries(variants.map((key) => [key, 0])),
		draws: Object.fromEntries(variants.map((key) => [key, 0])),
		left_out: 0,
	});
	return [
		of(KEYS, null, "2026-11-04T00:00:00.000Z"),
		of(["control", "c"], "2026-11-04T00:00:00.000Z", "2026-11-09T00:00:00.000Z"),
		of(KEYS, "2026-11-09T00:00:00.000Z", null),
	];
}

const exposuresAnswer = (periods: Stretch[]) => ({
	kind: "experiment_exposures",
	results: { split_periods: periods },
});

/** The exceptions' answer of a whole run's totals: what the split was checked by before. */
const totalsAnswer = (totals: Record<string, number>) => ({
	kind: "experiment",
	results: {
		baseline: { key: "control", number_of_samples: totals.control ?? 0 },
		variant_results: ["b", "c"].map((key) => ({ key, number_of_samples: totals[key] ?? 0 })),
	},
});

interface Simulated {
	/** The check the split's check paused it at, by stretch; null where never. */
	paused: number | null;
	/** The same, as it was checked before: the whole run's totals against the whole split. */
	pausedBefore: number | null;
	/** Whether the stretches' always-valid p-value ever fell under `alpha`. */
	under: boolean;
}

/**
 * A run with no effect on who reaches the flag: 75 come a quarter hour, each
 * given a variant by the split, or by `after` from the restore on. Those b
 * would have had while it is cut are shown the control, uncounted; 30% of
 * them come back within two days of the restore and are exposed to b then,
 * which the totals counted as b's and the stretches leave out, as they
 * first came while b was cut.
 */
function simulate(seed: number, alpha: number, after?: Record<string, number>): Simulated {
	const r = random(seed);
	const periods = stretches();
	const totals: Record<string, number> = { control: 0, b: 0, c: 0 };
	const back = new Map<number, number>();
	const result: Simulated = { paused: null, pausedBefore: null, under: false };
	for (let check = 1; check <= CHECKS; check++) {
		const k = check <= CUT ? 0 : check <= RESTORE ? 1 : 2;
		const period = periods[k] as Stretch;
		const split = k === 2 && after ? after : SHARES;
		const total = KEYS.reduce((sum, key) => sum + split[key as keyof typeof split], 0);
		for (let i = 0; i < 75; i++) {
			let pick = r() * total;
			let key: string = KEYS[KEYS.length - 1] as string;
			for (const one of KEYS) {
				const share = split[one as keyof typeof split];
				if (pick < share) {
					key = one;
					break;
				}
				pick -= share;
			}
			if (!period.variants.includes(key)) {
				// Shown the control in b's place: no one's exposure. Some come back once b is restored.
				if (r() < 0.3) {
					const at = RESTORE + 1 + Math.floor(r() * 2 * CHECKS_PER_DAY);
					back.set(at, (back.get(at) ?? 0) + 1);
				}
				continue;
			}
			period.exposures[key] = (period.exposures[key] ?? 0) + 1;
			period.draws[key] = (period.draws[key] ?? 0) + 1;
			totals[key] = (totals[key] ?? 0) + 1;
		}
		const returned = back.get(check) ?? 0;
		if (returned > 0) {
			// Counted where they first came, while b was cut: none of the check; in the totals, b's.
			(periods[1] as Stretch).left_out += returned;
			totals.b = (totals.b ?? 0) + returned;
		}
		const strata = periods.map((one) => ({
			observed: one.draws,
			percentages: Object.fromEntries(one.variants.map((key) => [key, SHARES[key as "b"]])),
		}));
		const p = stratifiedSequentialSampleRatioMismatch(strata)?.p_value;
		if (p !== undefined && p < alpha) result.under = true;
		if (result.paused === null) {
			const verdict = judgeSplit(exposuresAnswer(periods), SHARES, MIN_EXPOSURES);
			if (verdict.verdict === "breach") result.paused = check;
		}
		if (result.pausedBefore === null) {
			// As ec4d1ea checked it: a cut variant's share none while cut, its whole share once restored.
			const shares = k === 1 ? { control: 34, b: 0, c: 33 } : SHARES;
			const verdict = judgeSplit(totalsAnswer(totals), shares, MIN_EXPOSURES);
			if (verdict.verdict === "breach") result.pausedBefore = check;
		}
	}
	return result;
}

describe("the split's check of a run with a variant cut and restored", () => {
	it("finds a split sound by stretch after a restore that followed a long cut, where the whole run's totals found it broken", () => {
		// Ten days of 3,000 a day: two with every variant, a week with b cut, a day after its restore.
		const periods = stretches();
		const fill = (period: Stretch, counts: Record<string, number>) => {
			for (const [key, n] of Object.entries(counts)) {
				period.exposures[key] = n;
				period.draws[key] = n;
			}
		};
		fill(periods[0] as Stretch, { control: 2_040, b: 1_980, c: 1_980 });
		fill(periods[1] as Stretch, { control: 10_657, c: 10_343 });
		fill(periods[2] as Stretch, { control: 1_020, b: 990, c: 990 });
		const verdict = judgeSplit(exposuresAnswer(periods), SHARES, MIN_EXPOSURES);
		expect(verdict).toMatchObject({ verdict: "clear", kind: "srm" });
		expect(verdict.p_value).toBe(1);
		// What each variant counted: the stretches' added up.
		expect(verdict.exposures).toEqual({ control: 13_717, b: 2_970, c: 13_313 });
		// The same people, as their totals were checked before: b short by a week, and paused.
		const before = judgeSplit(
			totalsAnswer({ control: 13_717, b: 2_970, c: 13_313 }),
			SHARES,
			MIN_EXPOSURES,
		);
		expect(before.verdict).toBe("breach");
		expect(before.p_value as number).toBeLessThan(1e-100);
	});

	it("finds a split broken after the restore broken", () => {
		const periods = stretches();
		const set = (period: Stretch, counts: Record<string, number>) => {
			period.draws = counts;
			period.exposures = counts;
		};
		set(periods[0] as Stretch, { control: 2_040, b: 1_980, c: 1_980 });
		set(periods[1] as Stretch, { control: 10_657, c: 10_343 });
		// From the restore, b reaches 30 where it should reach 33.
		set(periods[2] as Stretch, { control: 3_400, b: 2_700, c: 3_300 });
		const verdict = judgeSplit(exposuresAnswer(periods), SHARES, MIN_EXPOSURES);
		expect(verdict).toMatchObject({ verdict: "breach", severity: "pause" });
		expect(verdict.p_value as number).toBeLessThan(SRM_THRESHOLD);
	});

	it("reads a sampled project's draws, and leaves out a variant with no share", () => {
		const periods = stretches();
		(periods[0] as Stretch).exposures = { control: 3_400, b: 3_300, c: 3_300 };
		// Each kept one stands for ten: as draws, a thousand a variant.
		(periods[0] as Stretch).draws = { control: 340, b: 330, c: 330 };
		const verdict = judgeSplit(exposuresAnswer(periods), SHARES, MIN_EXPOSURES);
		expect(verdict.exposures).toEqual({ control: 340, b: 330, c: 330 });
		const without = judgeSplit(exposuresAnswer(periods), { control: 50, b: 0, c: 50 }, 10);
		expect(Object.keys(without.exposures ?? {})).toEqual(["control", "c"]);
	});

	it("trips under alpha over two weeks of checks where the split is sound, a cut and restore in the middle, where the whole run's totals trip nearly always", () => {
		const runs = 200;
		let paused = 0;
		let pausedBefore = 0;
		let under = 0;
		const alpha = 0.05;
		for (let seed = 1; seed <= runs; seed++) {
			const run = simulate(seed, alpha);
			if (run.paused !== null) paused++;
			if (run.pausedBefore !== null) {
				pausedBefore++;
				// Only once b is back: while it is cut its share is none, and the rest hold.
				expect(run.pausedBefore).toBeGreaterThan(RESTORE);
			}
			if (run.under) under++;
		}
		// The always-valid test's promise, at a level it can be seen at: under 5% at every check.
		expect(under / runs).toBeLessThanOrEqual(alpha);
		// At the check's own 0.001: no sound split paused.
		expect(paused).toBe(0);
		expect(pausedBefore / runs).toBeGreaterThan(0.95);
	}, 120_000);

	it("pauses a run whose split breaks after the restore, soon after it", () => {
		for (let seed = 1; seed <= 10; seed++) {
			const run = simulate(900 + seed, SRM_THRESHOLD, { control: 34, b: 28, c: 33 });
			expect(run.paused).not.toBeNull();
			expect(run.paused as number).toBeGreaterThan(RESTORE);
			// Within the six days left.
			expect(run.paused as number).toBeLessThanOrEqual(CHECKS);
		}
	}, 120_000);
});
