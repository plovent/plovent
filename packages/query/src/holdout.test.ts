/**
 * The global holdout's report (API.md §5.55): its always-valid interval
 * covering a known cumulative lift at its stated rate however often it is
 * read, the power it states holding when simulated, its "not measurable"
 * state, and a size suggested from traffic.
 */

import { describe, expect, it } from "vitest";
import { frequentistTest, proportion, sampleMean } from "./experiment-stats.ts";
import {
	detectableAt,
	HOLDOUT_MIN_PEOPLE,
	holdoutPower,
	spreadOf,
	suggestHoldoutSize,
} from "./holdout.ts";

const TUNING = 5_000;
const ALPHA = 0.05;

/** A seeded uniform draw: mulberry32. */
function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

/** A binomial draw by normal approximation, rounded and clamped: n is large here. */
function binomial(n: number, p: number, draw: () => number): number {
	const u = Math.max(1e-12, draw());
	const v = draw();
	const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
	return Math.min(n, Math.max(0, Math.round(n * p + z * Math.sqrt(n * p * (1 - p)))));
}

/** The relative lift's sequential interval of measured against held, as the report reads it. */
function interval(held: [number, number], measured: [number, number]) {
	return frequentistTest(proportion(measured[0], measured[1]), proportion(held[0], held[1]), {
		alpha: ALPHA,
		difference_type: "relative",
		sequential: true,
		tuning_parameter: TUNING,
	}).confidence_interval;
}

describe("the holdout's cumulative lift, simulated", () => {
	it("covers a known lift at its stated rate, read every day of a round", () => {
		const draw = rng(20261114);
		const base = 0.08;
		const lift = 0.06;
		const runs = 300;
		let missed = 0;
		for (let run = 0; run < runs; run++) {
			let held: [number, number] = [0, 0];
			let measured: [number, number] = [0, 0];
			let out = false;
			// 90 days, 400 new people a day in each cohort, read at every day's end.
			for (let day = 0; day < 90; day++) {
				held = [held[0] + 400, held[1] + binomial(400, base, draw)];
				measured = [measured[0] + 400, measured[1] + binomial(400, base * (1 + lift), draw)];
				const [lo, hi] = interval(held, measured);
				if (lift < lo || lift > hi) out = true;
			}
			if (out) missed++;
		}
		// Always valid: at most 5% of rounds ever exclude the truth, however often read.
		expect(missed / runs).toBeLessThanOrEqual(0.05 + 2 * Math.sqrt((0.05 * 0.95) / runs));
	});

	it("tells the lift it states it can detect from none four times in five, revenue per person", () => {
		const draw = rng(7);
		const normal = () =>
			Math.sqrt(-2 * Math.log(Math.max(1e-12, draw()))) * Math.cos(2 * Math.PI * draw());
		const n = 4_000;
		// Revenue per person: a mean of 10, a standard deviation of 20.
		const cohort = (mean: number) => {
			let sum = 0;
			let squares = 0;
			for (let i = 0; i < n; i++) {
				const value = mean + 20 * normal();
				sum += value;
				squares += value * value;
			}
			return sampleMean(n, sum, squares);
		};
		const read = (held: ReturnType<typeof cohort>, measured: ReturnType<typeof cohort>) =>
			frequentistTest(measured, held, {
				alpha: ALPHA,
				difference_type: "relative",
				sequential: true,
				tuning_parameter: TUNING,
			}).confidence_interval;
		// The power it states of two cohorts alike, read without noise: a read's own noise moves
		// its statement with it, which is the statement's to say, not the simulation's.
		const exact = sampleMean(n, n * 10, n * (400 + 100));
		const power = holdoutPower({
			interval: read(exact, exact),
			people: { holdout: n, measurement: n },
			holdout_mean: 10,
			alpha: ALPHA,
			tuning: TUNING,
			elapsed_days: 45,
			round_days: 90,
		});
		expect(power.status).toBe("measurable");
		const detectable = power.detectable_now as number;
		expect(detectable).toBeGreaterThan(0.02);
		expect(detectable).toBeLessThan(0.3);
		const runs = 800;
		let told = 0;
		for (let run = 0; run < runs; run++) {
			if (read(cohort(10), cohort(10 * (1 + detectable)))[0] > 0) told++;
		}
		// 80% power, give or take the simulation's spread (about 1.4 points) and one read's noise.
		expect(told / runs).toBeGreaterThan(0.74);
		expect(told / runs).toBeLessThan(0.86);
		// By the round's end, at its pace, it can detect less.
		expect(power.detectable_at_end as number).toBeLessThan(detectable);
		expect(power.statement).toMatch(/^Can detect ±\d+(\.\d)?% at this traffic now/u);
	});

	it("tells a conversion's stated lift from none at least seven times in ten", () => {
		const draw = rng(11);
		const base = 0.1;
		const n = 20_000;
		const held: [number, number] = [n, Math.round(n * base)];
		const detectable = holdoutPower({
			interval: interval(held, held),
			people: { holdout: n, measurement: n },
			holdout_mean: base,
			alpha: ALPHA,
			tuning: TUNING,
			elapsed_days: 45,
			round_days: 90,
		}).detectable_now as number;
		const runs = 1_000;
		let told = 0;
		for (let run = 0; run < runs; run++) {
			const h: [number, number] = [n, binomial(n, base, draw)];
			const m: [number, number] = [n, binomial(n, base * (1 + detectable), draw)];
			if (interval(h, m)[0] > 0) told++;
		}
		// A conversion's spread grows with its rate, a little past what the statement allows.
		expect(told / runs).toBeGreaterThan(0.7);
	});
});

describe("what it says it can detect", () => {
	const base = {
		interval: [-0.05, 0.05] as [number, number],
		people: { holdout: 10_000, measurement: 10_000 },
		holdout_mean: 0.1,
		alpha: ALPHA,
		tuning: TUNING,
		elapsed_days: 30,
		round_days: 90,
	};

	it("is not measurable with too few people, no outcome, no interval, or nothing a round could ship", () => {
		expect(
			holdoutPower({ ...base, people: { holdout: HOLDOUT_MIN_PEOPLE - 1, measurement: 5_000 } }),
		).toMatchObject({ status: "not_measurable", detectable_now: null });
		expect(holdoutPower({ ...base, holdout_mean: 0 }).status).toBe("not_measurable");
		expect(holdoutPower({ ...base, interval: null }).status).toBe("not_measurable");
		const wide = holdoutPower({ ...base, interval: [-2, 2] });
		expect(wide.status).toBe("not_measurable");
		expect(wide.statement).toMatch(/^Not measurable: at this traffic it could tell only/u);
	});

	it("detects less as people arrive, and what its interval's spread says", () => {
		const sd = spreadOf(base.interval, 20_000, TUNING, ALPHA);
		expect(detectableAt(sd, 80_000, TUNING, ALPHA)).toBeLessThan(
			detectableAt(sd, 20_000, TUNING, ALPHA),
		);
		expect(holdoutPower(base).detectable_now).toBeCloseTo(detectableAt(sd, 20_000, TUNING, ALPHA));
	});
});

describe("a size suggested from traffic", () => {
	const ask = { days: 28, round_days: 90, alpha: ALPHA, tuning: TUNING, default_size: 5 };

	it("is the least size whose round detects the target, larger for a smaller target or less traffic", () => {
		const busy = suggestHoldoutSize({ ...ask, people: 300_000, cv: 1.5, target: 0.05 });
		const quiet = suggestHoldoutSize({ ...ask, people: 60_000, cv: 1.5, target: 0.05 });
		const fine = suggestHoldoutSize({ ...ask, people: 300_000, cv: 1.5, target: 0.03 });
		expect(busy.size).not.toBeNull();
		expect(quiet.size as number).toBeGreaterThan(busy.size as number);
		expect(fine.size as number).toBeGreaterThan(busy.size as number);
		expect(busy.detectable as number).toBeLessThanOrEqual(0.05);
		// Half a point less would not have.
		const less = (busy.size as number) - 0.5;
		if (less >= 1) {
			const per = (300_000 / 28) * 90;
			expect(detectableAt(3, 2 * (less / 100) * per, TUNING, ALPHA)).toBeGreaterThan(0.05);
		}
	});

	it("says so where no size up to 20% reaches it, or too few arrive for any", () => {
		const far = suggestHoldoutSize({ ...ask, people: 2_000, cv: 3, target: 0.01 });
		expect(far.size).toBeNull();
		expect(far.statement).toMatch(/^No size up to 20% can detect ±1\.0%/u);
		const none = suggestHoldoutSize({ ...ask, people: 10, cv: 3, target: 0.05 });
		expect(none.statement).toMatch(/^Not measurable at this traffic/u);
	});
});
