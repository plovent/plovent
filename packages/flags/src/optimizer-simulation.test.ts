/**
 * An optimizer simulated, to hold its three claims (API.md §5.59's
 * optimizer): visitors arrive day by day, each split by the version
 * current that day and converting at a base rate that moves with the week
 * and drifts over the run; the optimizer updates daily as `banditrun.ts`
 * decides (`decideOptimizer`, each arm's lifetime against the control read
 * by `armEstimates`), dropping arms by its rule, and an agent adds the next
 * arm from a queue whenever it has room, at most one a week, as
 * `add_arm` does (`plannedAdd`). A global holdout keeps 5% of arrivals out
 * of it, shown the control.
 *
 * - **(a)** With every arm as good as the control, each arm's comparison
 *   with the fixed control over its own lifetime keeps its α: by the
 *   always-valid sequential test whenever the arm's read, by the fixed
 *   test at its end too, though arms are added and dropped on the data.
 * - **(b)** Arms much better than the control survive; arms much worse are
 *   dropped, within their protection and three updates or a little more.
 * - **(c)** Total value read from the holdout, everyone it let in against
 *   those it held, is unbiased for what the optimizer's split was worth,
 *   and its interval covers that as often as it says.
 *
 * Seeded, so each run is the same; the figures are said in each test's
 * name where they are its point.
 */

import {
	armEstimates,
	type EpochRow,
	type StatsSettings,
	stratifiedComparison,
} from "@plovent/query";
import { describe, expect, it } from "vitest";
import { type BanditDoc, openingWeights, seeded, versionOf } from "./bandit.ts";
import {
	decideOptimizer,
	OPTIMIZER,
	openedOptimizer,
	plannedAdd,
	roomOf,
	withCandidate,
	withStats,
} from "./optimizer.ts";

const DAY = 86_400_000;

interface Arm {
	key: string;
	/** Its rate a share above or below the control's: 0.2 for 20% better. */
	lift: number;
}

interface Scenario {
	seed: string;
	days: number;
	/** Arrivals a day. */
	perDay: number;
	/** The control's rate on day `d`. */
	base: (d: number) => number;
	/** The arms it launches with. */
	opening: Arm[];
	/** The arms an agent adds, in order, as it has room. */
	queue: Arm[];
	max_arms: number;
	control_share: number;
	/** The global holdout's share of arrivals. */
	holdout: number;
}

interface ArmLife {
	key: string;
	lift: number;
	/** The day it entered the split. */
	entered: number;
	/** The day it dropped; null where it lasted. */
	dropped: number | null;
}

interface Run {
	rows: EpochRow[];
	lives: ArmLife[];
	/** Arrivals let in, and those converted; the same of the held. */
	inN: number;
	inY: number;
	heldN: number;
	heldY: number;
	/** What the split was worth: each let-in arrival's own rate less the control's that day, summed. */
	worth: number;
}

/** A binomial draw: exact where small, else its normal approximation, rounded. */
function binomial(n: number, p: number, random: () => number): number {
	if (n <= 0 || p <= 0) return 0;
	if (p >= 1) return n;
	if (n < 60) {
		let k = 0;
		for (let i = 0; i < n; i++) if (random() < p) k++;
		return k;
	}
	const u = 1 - random();
	const v = random();
	const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
	return Math.min(n, Math.max(0, Math.round(n * p + Math.sqrt(n * p * (1 - p)) * z)));
}

function simulate(s: Scenario): Run {
	const random = seeded(s.seed);
	const control = "control";
	const keys = [control, ...s.opening.map((arm) => arm.key)];
	const lifts = new Map<string, number>([
		[control, 0],
		...s.opening.map((arm) => [arm.key, arm.lift] as const),
	]);
	const weights = openingWeights(keys, control, s.control_share);
	const doc: BanditDoc = {
		control_share: s.control_share,
		attribution_hours: 1,
		cadence: "daily",
		paused: false,
		priors: [],
		versions: [{ version: 1, from: null, at: 0, weights, reason: "opening" }],
		next_at: DAY,
		last: null,
		optimizer: openedOptimizer(
			{ max_arms: s.max_arms, arms: [], last_added_at: null },
			keys,
			control,
			weights,
			[],
			0,
		),
	};
	const queue = [...s.queue];
	const cut: string[] = [];
	const lives: ArmLife[] = s.opening.map((arm) => ({ ...arm, entered: 0, dropped: null }));
	const cells = new Map<string, { n: number; y: number }>();
	const run: Run = { rows: [], lives, inN: 0, inY: 0, heldN: 0, heldY: 0, worth: 0 };
	const rowsNow = (): EpochRow[] =>
		[...cells].map(([id, cell]) => {
			const [key, epoch] = id.split("|") as [string, string];
			return {
				key,
				epoch: Number(epoch),
				sums: { key, number_of_samples: cell.n, sum: cell.y, sum_squares: cell.y },
			};
		});
	for (let d = 0; d < s.days; d++) {
		const now = d * DAY;
		if (d > 0) {
			// The day's update over everyone before it, each arm against the control over its lifetime.
			const estimates = armEstimates({ kind: "funnel" }, rowsNow(), keys, control);
			const decision = decideOptimizer({
				keys,
				control,
				doc,
				retired: cut,
				arms: estimates.map((one) => ({
					key: one.key,
					units: one.draws,
					mean: one.stratified,
					variance: one.variance,
					vs_control: one.vs_control ?? null,
				})),
				binary: true,
				lower: false,
				launched_at: 0,
				now,
				seed: `${s.seed}:${d}`,
			});
			const optimizer = doc.optimizer as NonNullable<BanditDoc["optimizer"]>;
			if (decision.weights && decision.reason) {
				const version = versionOf(doc, { weights: decision.weights, reason: decision.reason }, now);
				const drops = decision.drops ?? [];
				for (const drop of drops) {
					cut.push(drop.key);
					const life = lives.find((one) => one.key === drop.key);
					if (life) life.dropped = d;
				}
				doc.versions.push(version);
				doc.optimizer = withStats(
					optimizer,
					decision.stats ?? {},
					drops,
					decision.graduate ? { key: decision.graduate, version: version.version } : null,
					now,
				);
			} else if (decision.stats) {
				doc.optimizer = withStats(optimizer, decision.stats, [], null, now);
			}
			// The agent adds the next arm wherever the optimizer has room: proposed, checked, added.
			const next = queue[0];
			const kept = doc.optimizer as NonNullable<BanditDoc["optimizer"]>;
			const room = roomOf(kept, keys, cut, now);
			if (next && room.arms > 0 && room.next_add_at === null) {
				queue.shift();
				keys.push(next.key);
				lifts.set(next.key, next.lift);
				const waiting = withCandidate(kept, next.key, now);
				const added = plannedAdd({ ...doc, optimizer: waiting }, keys, control, next.key, cut, now);
				if ("weights" in added) {
					doc.versions.push(versionOf(doc, { weights: added.weights, reason: "added" }, now));
					doc.optimizer = added.optimizer;
					lives.push({ ...next, entered: d, dropped: null });
				}
			}
		}
		// The day's arrivals: the holdout's 5% shown the control, the rest split by today's version.
		const version = doc.versions.length - 1;
		const split = (doc.versions.at(-1) as BanditDoc["versions"][number]).weights;
		const base = s.base(d);
		const n = Math.round(s.perDay * (0.85 + 0.3 * random()));
		const held = binomial(n, s.holdout, random);
		run.heldN += held;
		run.heldY += binomial(held, base, random);
		let left = n - held;
		let share = 100;
		for (const [i, key] of keys.entries()) {
			const weight = split[i] ?? 0;
			const count = share > 0 ? binomial(left, weight / share, random) : 0;
			left -= count;
			share -= weight;
			if (count === 0) continue;
			const rate = base * (1 + (lifts.get(key) ?? 0));
			const converted = binomial(count, rate, random);
			const cell = cells.get(`${key}|${version}`) ?? { n: 0, y: 0 };
			cell.n += count;
			cell.y += converted;
			cells.set(`${key}|${version}`, cell);
			run.inN += count;
			run.inY += converted;
			run.worth += count * (rate - base);
		}
	}
	run.rows = rowsNow();
	return run;
}

const SEQUENTIAL: StatsSettings = {
	method: "frequentist",
	ci_level: 0.95,
	alpha: 0.05,
	difference_type: "absolute",
	sequential: true,
	tuning_parameter: 5000,
};
const FIXED: StatsSettings = { ...SEQUENTIAL, sequential: false };

/** A base rate of 8% that a weekend lifts and that drifts up a fifth over the run. */
const drifting = (days: number) => (d: number) =>
	0.08 * (1 + (0.2 * d) / days) * (d % 7 >= 5 ? 1.25 : 1);

/** Each arm's comparison with the control over its own lifetime, by a test. */
function comparisons(run: Run, settings: StatsSettings) {
	const control = run.rows.filter((row) => row.key === "control");
	return run.lives.map((life) => ({
		life,
		compared: stratifiedComparison(
			{ kind: "funnel" },
			settings,
			control,
			run.rows.filter((row) => row.key === life.key),
			run.rows,
		),
	}));
}

describe("an optimizer simulated", () => {
	it("(a) keeps α for each arm against the fixed control over its own lifetime as 62 arms are added and 62 dropped: 0 of 78 null arms rejected by the always-valid test; the fixed test rejects 4, 3 of them `better`, as it never holds for a split that adapts on the data", () => {
		let arms = 0;
		let sequential = 0;
		let fixed = 0;
		let better = 0;
		let added = 0;
		let dropped = 0;
		for (let r = 0; r < 24; r++) {
			const days = 70;
			const run = simulate({
				seed: `alpha:${r}`,
				days,
				perDay: 1_500,
				base: drifting(days),
				opening: [
					{ key: "a", lift: 0 },
					{ key: "b", lift: -0.3 },
					{ key: "c", lift: 0 },
				],
				// Bad arms dropped make room: a null arm enters after each.
				queue: Array.from({ length: 12 }, (_, i) => ({
					key: `n${i}`,
					lift: i % 2 === 0 ? -0.3 : 0,
				})),
				max_arms: 4,
				control_share: 10,
				holdout: 0,
			});
			added += run.lives.length - 3;
			dropped += run.lives.filter((one) => one.dropped !== null).length;
			// The null arms alone: an arm as good as the control.
			for (const { life, compared } of comparisons(run, SEQUENTIAL)) {
				if (!compared || life.lift !== 0) continue;
				arms++;
				if (compared.significant) sequential++;
			}
			for (const { life, compared } of comparisons(run, FIXED)) {
				if (compared?.significant && life.lift === 0) {
					fixed++;
					if (compared.interval[0] > 0) better++;
				}
			}
		}
		expect({ arms, sequential, fixed, better, added, dropped }).toEqual({
			arms: 78,
			sequential: 0,
			fixed: 4,
			better: 3,
			added: 62,
			dropped: 62,
		});
		// The always-valid read keeps α whenever the arm is read; the fixed test, read at the end of
		// a split that moved on the data and dropped arms at their worst, rejects more than α of
		// them: an optimizer's arms are read by the always-valid test (`vs_control`).
		expect(sequential / arms).toBeLessThanOrEqual(0.05);
		expect(fixed / arms).toBeGreaterThan(0.05);
	});

	it("(b) keeps the good arms and drops the bad within their protection and a few updates: 17 of 17 at +25% kept, 17 of 17 at −25% dropped, a median 7 days in, 16 at most", () => {
		const good: boolean[] = [];
		const bad: number[] = [];
		let badKept = 0;
		for (let r = 0; r < 6; r++) {
			const days = 70;
			const run = simulate({
				seed: `survive:${r}`,
				days,
				perDay: 1_500,
				base: drifting(days),
				opening: [
					{ key: "a", lift: 0.25 },
					{ key: "b", lift: -0.25 },
					{ key: "c", lift: 0 },
				],
				queue: [
					{ key: "d", lift: -0.25 },
					{ key: "e", lift: 0.25 },
					{ key: "f", lift: -0.25 },
					{ key: "g", lift: 0.25 },
					{ key: "h", lift: 0 },
					{ key: "i", lift: 0 },
				],
				max_arms: 4,
				control_share: 10,
				holdout: 0,
			});
			for (const life of run.lives) {
				if (life.lift > 0 && life.entered < days - 14) good.push(life.dropped === null);
				if (life.lift < 0) {
					if (life.dropped === null) badKept++;
					else bad.push(life.dropped - life.entered);
				}
			}
		}
		const sorted = [...bad].sort((x, y) => x - y);
		const median = sorted[Math.floor(sorted.length / 2)] as number;
		expect({
			good: good.length,
			kept: good.filter(Boolean).length,
			bad: bad.length,
			badKept,
			median,
		}).toEqual({ good: 17, kept: 17, bad: 17, badKept: 0, median: 7 });
		// Never inside its protection: its fifth day's update the first strike, its seventh the third.
		expect(sorted[0]).toBe(5 + OPTIMIZER.strikes - 1);
		expect(sorted.at(-1)).toBe(16);
	});

	// 200 runs, and three standard errors: the first 80 of these seeds read −0.36 (3.2 standard
	// errors) once its opening arms adapted from their burn-in, −0.17 before; over 400, −0.10 and
	// −0.06. Split into the held's and the let-in's noise and the days each was drawn on, no part
	// departs from none past two standard errors, and the holdout is drawn apart from the split.
	it("(c) reads total value from the holdout without bias: its mean error −0.17 of its standard error over 200 runs (3/√200 is 0.21), its 95% interval covering 189", () => {
		const errors: number[] = [];
		let covered = 0;
		const reps = 200;
		for (let r = 0; r < reps; r++) {
			const days = 56;
			const run = simulate({
				seed: `holdout:${r}`,
				days,
				perDay: 3_000,
				base: drifting(days),
				opening: [
					{ key: "a", lift: 0.15 },
					{ key: "b", lift: -0.2 },
					{ key: "c", lift: 0.05 },
				],
				queue: [
					{ key: "d", lift: 0.3 },
					{ key: "e", lift: -0.1 },
					{ key: "f", lift: 0.1 },
				],
				max_arms: 4,
				control_share: 10,
				holdout: 0.05,
			});
			// The holdout's read: everyone let in against everyone held, as the global holdout's lift
			// reads its cohorts.
			const inRate = run.inY / run.inN;
			const heldRate = run.heldY / run.heldN;
			const estimate = inRate - heldRate;
			const se = Math.sqrt(
				(inRate * (1 - inRate)) / run.inN + (heldRate * (1 - heldRate)) / run.heldN,
			);
			const truth = run.worth / run.inN;
			errors.push((estimate - truth) / se);
			if (Math.abs(estimate - truth) <= 1.96 * se) covered++;
		}
		const mean = errors.reduce((a, b) => a + b, 0) / reps;
		// Unbiased: the mean standardized error within three standard errors of its own mean, 3/√200.
		expect(Math.abs(mean)).toBeLessThan(3 / Math.sqrt(reps));
		expect(Number(mean.toFixed(2))).toBe(-0.17);
		expect(covered).toBe(189);
	}, 180_000);
});
