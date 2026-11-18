/**
 * A findings digest's statistics (API.md §5.58): the seasonal tests,
 * Benjamini–Hochberg, the minimum cells and effect, the mix-against-rate
 * split summing exactly, and, simulated, how often a digest of a site where
 * nothing changed finds anything.
 */

import { describe, expect, it } from "vitest";
import {
	baselineWeeks,
	benjaminiHochberg,
	countTest,
	decompose,
	decomposeBy,
	evaluate,
	FINDINGS_DIMENSIONS,
	type FindingsCells,
	type FindingsDimension,
	type PeriodSums,
	rateTest,
	sumTest,
} from "./findings-stats.ts";

/** Mulberry32: a seeded generator, so a run is the same run every time. */
function seeded(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function normal(random: () => number) {
	const u = Math.max(1e-12, random());
	return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
}

function poisson(random: () => number, mean: number) {
	if (mean > 50) return Math.max(0, Math.round(mean + Math.sqrt(mean) * normal(random)));
	const limit = Math.exp(-mean);
	let k = 0;
	let p = 1;
	do {
		k++;
		p *= random();
	} while (p > limit);
	return k - 1;
}

const SEGMENTS: Record<FindingsDimension, Array<[string, number]>> = {
	channel: [
		["Direct", 0.4],
		["Organic Search", 0.3],
		["Paid Search", 0.2],
		["Referral", 0.1],
	],
	page: [
		["/", 0.5],
		["/pricing", 0.3],
		["/blog", 0.2],
	],
	device: [
		["Desktop", 0.6],
		["Mobile", 0.4],
	],
	country: [
		["US", 0.5],
		["GB", 0.3],
		["DE", 0.2],
	],
};

interface World {
	sessions: number;
	/** Week-to-week noise on traffic, relative. */
	traffic_noise: number;
	/** Week-to-week noise on every rate, relative. */
	rate_noise?: number;
	/** Each channel's conversion rate. */
	rates: Record<string, number>;
	/** A change made this week: a channel's rate multiplied. */
	change?: { channel: string; by: number };
}

const pick = (random: () => number, shares: Array<[string, number]>) => {
	let u = random();
	for (const [value, share] of shares) {
		u -= share;
		if (u <= 0) return value;
	}
	return (shares.at(-1) as [string, number])[0];
};

/** A digest's cells, simulated session by session: the window first, then `weeks` weeks of baseline. */
function simulate(random: () => number, world: World, weeks = 6): FindingsCells {
	const periods = weeks + 1;
	const zero = (): PeriodSums => ({ sessions: 0, conversions: 0, revenue: 0 });
	const total = Array.from({ length: periods }, zero);
	const visitors = Array.from({ length: periods }, () => 0);
	const by = Object.fromEntries(
		FINDINGS_DIMENSIONS.map((d) => [
			d,
			new Map(SEGMENTS[d].map(([value]) => [value, Array.from({ length: periods }, zero)])),
		]),
	) as Record<FindingsDimension, Map<string, PeriodSums[]>>;
	for (let week = 0; week < periods; week++) {
		const n = poisson(
			random,
			world.sessions * Math.max(0.1, 1 + world.traffic_noise * normal(random)),
		);
		visitors[week] = Math.round(n * 0.8);
		const moved = Math.max(0.1, 1 + (world.rate_noise ?? 0) * normal(random));
		for (let i = 0; i < n; i++) {
			const values = Object.fromEntries(
				FINDINGS_DIMENSIONS.map((d) => [d, pick(random, SEGMENTS[d])]),
			) as Record<FindingsDimension, string>;
			let rate = (world.rates[values.channel] ?? 0.05) * moved;
			if (week === 0 && world.change?.channel === values.channel) rate *= world.change.by;
			const converted = random() < rate ? 1 : 0;
			const revenue = converted ? 40 + 20 * random() : 0;
			for (const sums of [
				total[week] as PeriodSums,
				...FINDINGS_DIMENSIONS.map(
					(d) => (by[d].get(values[d]) as PeriodSums[])[week] as PeriodSums,
				),
			]) {
				sums.sessions++;
				sums.conversions += converted;
				sums.revenue += revenue;
			}
		}
	}
	return {
		total,
		visitors,
		segments: Object.fromEntries(
			FINDINGS_DIMENSIONS.map((d) => [
				d,
				[...by[d].entries()].map(([value, periodsOf]) => ({ value, periods: periodsOf })),
			]),
		) as FindingsCells["segments"],
	};
}

const RATES = { Direct: 0.05, "Organic Search": 0.04, "Paid Search": 0.08, Referral: 0.03 };

describe("the seasonal tests", () => {
	it("weigh a count against its weeks' mean, Poisson's variance its floor", () => {
		const weeks = [1000, 1000, 1000, 1000, 1000, 1000];
		const test = countTest(1100, weeks) as NonNullable<ReturnType<typeof countTest>>;
		expect(test.baseline).toBe(1000);
		expect(test.relative).toBeCloseTo(0.1);
		// Weeks that never moved: Poisson's variance, 1000 × (1 + 1/6), on the weeks' 5 degrees of freedom.
		expect(test.df).toBe(5);
		expect(test.t).toBeCloseTo(100 / Math.sqrt(1000 * (7 / 6)), 6);
		expect(test.p).toBeCloseTo(0.0327, 3);
	});

	it("read weeks that move more than Poisson's on their own variance", () => {
		const weeks = [800, 1200, 900, 1100, 1000, 1000];
		const test = countTest(1300, weeks) as NonNullable<ReturnType<typeof countTest>>;
		expect(test.df).toBe(5);
		expect(test.t).toBeCloseTo(300 / Math.sqrt(20_000 * (7 / 6)), 6);
		// The same change is far less sure than over steady weeks.
		expect(test.p).toBeGreaterThan(
			(countTest(1300, [1000, 1000, 1000, 1000, 1000, 1000]) as { p: number }).p,
		);
	});

	it("weigh a rate against its pooled baseline, binomial's variance its floor", () => {
		const weeks = Array.from({ length: 6 }, () => ({ sessions: 1000, conversions: 50 }));
		const test = rateTest({ sessions: 1000, conversions: 80 }, weeks) as NonNullable<
			ReturnType<typeof rateTest>
		>;
		expect(test.baseline).toBeCloseTo(0.05);
		expect(test.current).toBeCloseTo(0.08);
		expect(test.df).toBeNull();
		const v = 0.05 * 0.95 * (1 / 1000 + 1 / 6000);
		expect(test.t).toBeCloseTo(0.03 / Math.sqrt(v), 6);
	});

	it("read rates that move more than binomial's on Satterthwaite's degrees of freedom", () => {
		const steady = Array.from({ length: 6 }, () => ({ sessions: 1000, conversions: 50 }));
		const moving = [30, 70, 40, 60, 35, 65].map((conversions) => ({ sessions: 1000, conversions }));
		const a = rateTest({ sessions: 1000, conversions: 80 }, steady) as {
			t: number;
			df: number | null;
		};
		const b = rateTest({ sessions: 1000, conversions: 80 }, moving) as {
			t: number;
			df: number | null;
		};
		expect(b.df).not.toBeNull();
		expect(b.df as number).toBeGreaterThan(5);
		expect(Math.abs(b.t)).toBeLessThan(Math.abs(a.t) / 1.5);
	});

	it("weigh a sum on its weeks' own variance, and test nothing that never moved", () => {
		const test = sumTest(1500, [1000, 1100, 900, 1000]) as NonNullable<ReturnType<typeof sumTest>>;
		expect(test.df).toBeCloseTo(3);
		expect(sumTest(1500, [1000, 1000, 1000, 1000])).toBeNull();
		expect(countTest(10, [0, 0, 0, 0])).toBeNull();
	});
});

describe("Benjamini–Hochberg", () => {
	it("steps up: a larger p under its line takes the smaller with it", () => {
		const p = [0.01, 0.05, 0.055, 0.2, 0.5];
		// m = 5, q = 0.1: lines 0.02, 0.04, 0.06, 0.08, 0.1. 0.05 is over its line, 0.055 under its:
		// the third smallest is the last under, and takes the second with it.
		const { discovered, adjusted } = benjaminiHochberg(p, 0.1);
		expect(discovered).toEqual([true, true, true, false, false]);
		expect(adjusted[0]).toBeCloseTo(0.05);
		expect(adjusted[1]).toBeCloseTo(0.0917, 3);
		expect(adjusted[2]).toBeCloseTo(0.0917, 3);
		expect(adjusted[3]).toBeCloseTo(0.25);
		expect(adjusted[4]).toBeCloseTo(0.5);
	});

	it("finds nothing where nothing is under its line", () => {
		expect(benjaminiHochberg([0.03, 0.5], 0.05).discovered).toEqual([false, false]);
		expect(benjaminiHochberg([], 0.1).discovered).toEqual([]);
	});
});

describe("mix against rate", () => {
	it("sums exactly: the rate's mix and rate, the amount's volume, mix and rate", () => {
		const d = decompose([
			{ value: "a", before: { sessions: 600, amount: 30 }, after: { sessions: 300, amount: 15 } },
			{ value: "b", before: { sessions: 400, amount: 40 }, after: { sessions: 900, amount: 72 } },
			// Gone this week, and new this week.
			{ value: "c", before: { sessions: 50, amount: 5 }, after: { sessions: 0, amount: 0 } },
			{ value: "d", before: { sessions: 0, amount: 0 }, after: { sessions: 20, amount: 4 } },
		]);
		expect(d.rate_change.mix + d.rate_change.rate).toBeCloseTo(d.rate_change.total, 12);
		expect(d.rate_change.total).toBeCloseTo(
			(d.after.rate as number) - (d.before.rate as number),
			12,
		);
		const a = d.amount_change;
		expect(a.volume + a.mix + a.rate).toBeCloseTo(a.total, 9);
		expect(a.total).toBeCloseTo(91 - 75, 9);
		expect(d.segments.reduce((x, s) => x + s.mix + s.rate, 0)).toBeCloseTo(d.rate_change.total, 12);
	});

	it("sums where one side had no sessions at all: none of the change is mix or rate", () => {
		for (const [before, after] of [
			[0, 1],
			[1, 0],
		] as const) {
			const side = (sessions: number, amount: number, on: number) =>
				on === 1 ? { sessions, amount } : { sessions: 0, amount: 0 };
			const d = decompose([
				{ value: "a", before: side(100, 10, before), after: side(100, 10, after) },
				{ value: "b", before: side(300, 6, before), after: side(300, 6, after) },
			]);
			expect(d.rate_change.total).toBe(0);
			expect(d.rate_change.mix + d.rate_change.rate).toBeCloseTo(d.rate_change.total, 12);
			expect(d.segments.reduce((x, s) => x + s.mix + s.rate, 0)).toBeCloseTo(0, 12);
			const a = d.amount_change;
			expect(a.total).toBe(after === 1 ? 16 : -16);
			expect(a.volume + a.mix + a.rate).toBeCloseTo(a.total, 9);
			expect(a.volume).toBeCloseTo(a.total, 9);
		}
	});

	it("says a shift toward a better segment is mix, every rate the same", () => {
		const d = decompose([
			{ value: "low", before: { sessions: 800, amount: 8 }, after: { sessions: 200, amount: 2 } },
			{
				value: "high",
				before: { sessions: 200, amount: 20 },
				after: { sessions: 800, amount: 80 },
			},
		]);
		expect(d.rate_change.rate).toBeCloseTo(0, 12);
		expect(d.rate_change.mix).toBeCloseTo(d.rate_change.total, 12);
		expect(d.amount_change.volume).toBeCloseTo(0, 12);
	});

	it("says a fall within every segment, the mix the same, is rate", () => {
		const d = decompose([
			{ value: "x", before: { sessions: 500, amount: 50 }, after: { sessions: 1000, amount: 50 } },
			{ value: "y", before: { sessions: 500, amount: 25 }, after: { sessions: 1000, amount: 25 } },
		]);
		expect(d.rate_change.mix).toBeCloseTo(0, 12);
		expect(d.rate_change.rate).toBeCloseTo(d.rate_change.total, 12);
		// Twice the sessions at half the rate: volume up, rate down, the same conversions.
		expect(d.amount_change.total).toBeCloseTo(0, 9);
		expect(d.amount_change.volume).toBeGreaterThan(0);
		expect(d.amount_change.rate).toBeLessThan(0);
	});

	it("splits a digest's topline by each dimension, its baseline the mean week", () => {
		const cells = simulate(seeded(7), { sessions: 2000, traffic_noise: 0.05, rates: RATES });
		for (const dimension of FINDINGS_DIMENSIONS) {
			const d = decomposeBy(cells, dimension, "conversions", 6);
			const before = cells.total.slice(1).reduce((x, w) => x + w.conversions, 0) / 6;
			expect(d.before.amount).toBeCloseTo(before, 9);
			expect(d.after.amount).toBe(cells.total[0]?.conversions);
			const a = d.amount_change;
			expect(a.volume + a.mix + a.rate).toBeCloseTo(a.total, 9);
		}
	});
});

describe("a digest's evaluation", () => {
	it("drops the weeks before the project began, and the oldest left begun midway", () => {
		expect(baselineWeeks([100, 100, 100, 100, 100, 100, 100])).toBe(6);
		expect(baselineWeeks([100, 100, 100, 100, 100, 40, 0, 0])).toBe(4);
		expect(baselineWeeks([100, 100, 100, 0, 0, 0, 0])).toBe(2);
	});

	it("tests nothing without four weeks of baseline", () => {
		const cells = simulate(seeded(1), { sessions: 2000, traffic_noise: 0, rates: RATES });
		for (const week of cells.total.slice(3)) week.sessions = 0;
		const evaluation = evaluate(cells, { goal: true, revenue: true });
		expect(evaluation.tested).toEqual([]);
		expect(evaluation.skipped).toEqual([
			{ type: "sessions", dimension: null, value: null, reason: "no_baseline" },
		]);
	});

	it("skips cells under their minimum sessions and conversions, and never tests $other", () => {
		const cells = simulate(seeded(2), { sessions: 400, traffic_noise: 0, rates: RATES });
		cells.segments.page.push({
			value: "$other",
			periods: cells.total.map(() => ({ sessions: 1000, conversions: 100, revenue: 0 })),
		});
		const evaluation = evaluate(cells, { goal: true, revenue: false });
		expect(evaluation.tested.some((one) => one.value === "$other")).toBe(false);
		// Referral, a tenth of 400, is under 100 sessions a week.
		expect(evaluation.skipped).toContainEqual({
			type: "channel_share",
			dimension: "channel",
			value: "Referral",
			reason: "too_few_sessions",
		});
		expect(evaluation.skipped.some((one) => one.reason === "too_few_conversions")).toBe(true);
	});

	it("finds a channel whose conversion rate fell by a third, and its topline", () => {
		const cells = simulate(seeded(3), {
			sessions: 5000,
			traffic_noise: 0.03,
			rates: RATES,
			change: { channel: "Paid Search", by: 0.5 },
		});
		const evaluation = evaluate(cells, { goal: true, revenue: true });
		const found = evaluation.notable.map((one) => `${one.type}:${one.value ?? ""}`);
		expect(found).toContain("channel_conversion_rate:Paid Search");
		const paid = evaluation.notable.find((one) => one.value === "Paid Search") as {
			test: { relative: number };
		};
		expect(paid.test.relative).toBeLessThan(-0.3);
		// Toplines lead.
		expect(evaluation.notable[0]?.dimension).toBeNull();
	});

	it("weighs a segment's share of the sessions, so traffic moving as a whole moves no segment", () => {
		const cells = simulate(seeded(5), { sessions: 20_000, traffic_noise: 0, rates: RATES });
		// A third more of everything this week, every segment alike.
		const scale = (sums: PeriodSums) => {
			sums.sessions = Math.round(sums.sessions * 1.3);
		};
		scale(cells.total[0] as PeriodSums);
		for (const dimension of FINDINGS_DIMENSIONS) {
			for (const segment of cells.segments[dimension]) scale(segment.periods[0] as PeriodSums);
		}
		const whole = evaluate(cells, { goal: false, revenue: false });
		expect(whole.notable.map((one) => one.type)).toContain("sessions");
		expect(whole.notable.some((one) => one.type.endsWith("_share"))).toBe(false);
		// Paid search's sessions doubled, the rest the same: its share is a finding.
		const paid = simulate(seeded(6), { sessions: 20_000, traffic_noise: 0, rates: RATES });
		const segment = paid.segments.channel.find((one) => one.value === "Paid Search") as {
			periods: PeriodSums[];
		};
		const added = (segment.periods[0] as PeriodSums).sessions;
		(segment.periods[0] as PeriodSums).sessions += added;
		(paid.total[0] as PeriodSums).sessions += added;
		const found = evaluate(paid, { goal: false, revenue: false });
		expect(found.notable.map((one) => `${one.type}:${one.value}`)).toContain(
			"channel_share:Paid Search",
		);
	});

	it("keeps a discovery under the least effect out of the findings", () => {
		const cells = simulate(seeded(4), { sessions: 50_000, traffic_noise: 0, rates: RATES });
		// Five percent more sessions this week, every segment alike: sure, and small.
		const scale = (sums: PeriodSums) => {
			sums.sessions = Math.round(sums.sessions * 1.05);
		};
		scale(cells.total[0] as PeriodSums);
		const evaluation = evaluate(cells, { goal: false, revenue: false });
		const sessions = evaluation.tested.find((one) => one.type === "sessions");
		expect(sessions?.discovered).toBe(true);
		expect(sessions?.notable).toBe(false);
		expect(evaluation.notable.some((one) => one.type === "sessions")).toBe(false);
	});

	it("finds nothing in at most a tenth of digests where nothing changed, simulated", () => {
		const random = seeded(20261114);
		const runs = 300;
		let any = 0;
		let anyDiscovery = 0;
		for (let run = 0; run < runs; run++) {
			const cells = simulate(random, {
				sessions: 3000,
				traffic_noise: 0.1,
				rate_noise: 0.05,
				rates: RATES,
			});
			const evaluation = evaluate(cells, { goal: true, revenue: true });
			if (evaluation.notable.length > 0) any++;
			if (evaluation.tested.some((one) => one.discovered)) anyDiscovery++;
		}
		// Under no change, Benjamini–Hochberg at 10% holds the chance of any discovery to 10%;
		// three standard errors of 300 runs above it, 0.052, is the most allowed.
		expect(anyDiscovery / runs).toBeLessThanOrEqual(0.152);
		expect(any / runs).toBeLessThanOrEqual(anyDiscovery / runs);
		expect(any / runs).toBeLessThanOrEqual(0.1);
	});

	it("finds a real change in most digests, simulated", () => {
		const random = seeded(99);
		let found = 0;
		const runs = 40;
		for (let run = 0; run < runs; run++) {
			const cells = simulate(random, {
				sessions: 3000,
				traffic_noise: 0.05,
				rates: RATES,
				change: { channel: "Paid Search", by: 0.4 },
			});
			const evaluation = evaluate(cells, { goal: true, revenue: false });
			if (evaluation.notable.some((one) => one.value === "Paid Search")) found++;
		}
		expect(found / runs).toBeGreaterThan(0.7);
	});
});
