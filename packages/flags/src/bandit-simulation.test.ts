/**
 * A bandit simulated (API.md §5.59; internal-plan E1's pitfalls): visitors
 * arrive hour by hour, each split by the version current when their id was
 * made, converting at a rate that moves with the week; the bandit updates
 * daily as `banditrun.ts` decides (`decideUpdate`), reading only those
 * whose hour-long attribution window has closed, each arm's mean by version
 * (`armEstimates`); and its results are read as the API reads them
 * (`banditAnswer`), beside the pooled means a fixed split's would be.
 *
 * - With no effect and a base rate that climbs over the run, the interval
 *   by version covers the truth about as often as it says; the pooled
 *   one, read of the same people, under-covers.
 * - A variant starved over a weekend dip reads as a winner pooled, and by
 *   version does not; the verdict names no winner before the week is out.
 * - A variant whose outcomes only come sooner is over-rewarded by the hour
 *   window, as the pitfall says; the verdict on the experiment's own
 *   metric, against the fixed control, does not ship it.
 * - With no effect, the verdict's comparison with the fixed control keeps
 *   its α.
 *
 * Seeded, so each run is the same. Each scenario's figures are said in the
 * test's name where they are its point.
 */

import {
	armEstimates,
	banditAnswer,
	type BrokenDownSums,
	type EpochRow,
	experimentAnswer,
	type StatsSettings,
	verdictOf,
	withoutEpochs,
} from "@plovent/query";
import { describe, expect, it } from "vitest";
import {
	BANDIT,
	type BanditDoc,
	decideUpdate,
	openingWeights,
	seeded,
	versionOf,
} from "./bandit.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

interface Arm {
	key: string;
	/** Its conversion rate at hour `h` of the run. */
	rate: (h: number) => number;
	/** Hours from exposure to conversion, drawn; under an hour unless given. */
	delay?: (random: () => number) => number;
}

interface Scenario {
	arms: Arm[];
	days: number;
	/** Arrivals an hour, at hour `h`. */
	perHour: (h: number) => number;
	control_share: number;
	/** The split's versions forced at each day's start, in place of Thompson's. */
	forced?: (day: number) => number[] | null;
	seed: string;
}

/** Counts of one arm in one version, of those born in one hour. */
interface Cell {
	n: number;
	/** Converted within the hour window. */
	within: number;
	/** Converted at all: the experiment's own metric, whose window is the run's. */
	ever: number;
}

interface Run {
	/** Every one's counts, by arm, version and birth hour. */
	cells: Map<string, Cell>;
	doc: BanditDoc;
	/** Each day's split, the version current at its start. */
	splits: number[][];
}

const KEY = (arm: number, version: number, hour: number) => `${arm}:${version}:${hour}`;

/** A binomial draw, by inversion of each Bernoulli: small counts only. */
function binomial(n: number, p: number, random: () => number): number {
	let k = 0;
	for (let i = 0; i < n; i++) if (random() < p) k++;
	return k;
}

/** A Poisson draw of a mean in the hundreds: its normal approximation, rounded. */
function arrivals(mean: number, random: () => number): number {
	const u = 1 - random();
	const v = random();
	const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
	return Math.max(0, Math.round(mean + Math.sqrt(mean) * z));
}

/** The rows an update or a reading sees at hour `now`: those born an hour before, by version. */
function rowsAt(
	run: Run,
	scenario: Scenario,
	now: number,
	pick: (cell: Cell) => number,
): EpochRow[] {
	const sums = new Map<string, { n: number; y: number }>();
	for (const [id, cell] of run.cells) {
		const [arm, version, hour] = id.split(":").map(Number) as [number, number, number];
		// Only closed windows: born at least an hour before.
		if (hour > now - 1) continue;
		const key = `${arm}:${version}`;
		const sum = sums.get(key) ?? { n: 0, y: 0 };
		sum.n += cell.n;
		sum.y += pick(cell);
		sums.set(key, sum);
	}
	return [...sums].map(([id, sum]) => {
		const [arm, version] = id.split(":").map(Number) as [number, number];
		const key = (scenario.arms[arm] as Arm).key;
		return {
			key,
			epoch: version,
			sums: { key, number_of_samples: sum.n, sum: sum.y, sum_squares: sum.y },
		};
	});
}

/** A run of the scenario: arrivals each hour, split by the newest version, updated each day. */
function simulate(scenario: Scenario): Run {
	const random = seeded(scenario.seed);
	const keys = scenario.arms.map((arm) => arm.key);
	const control = keys[0] as string;
	const doc: BanditDoc = {
		control_share: scenario.control_share,
		attribution_hours: 1,
		cadence: "daily",
		paused: false,
		priors: [],
		versions: [
			{
				version: 1,
				from: null,
				at: 0,
				weights: openingWeights(keys, control, scenario.control_share),
				reason: "opening",
			},
		],
		next_at: DAY,
		last: null,
	};
	const cells = new Map<string, Cell>();
	const splits: number[][] = [];
	const hours = scenario.days * 24;
	for (let h = 0; h < hours; h++) {
		if (h % 24 === 0 && h > 0) {
			const forced = scenario.forced?.(h / 24);
			if (forced) {
				doc.versions.push(versionOf(doc, { weights: forced, reason: "update" }, h * HOUR));
			} else {
				const rows = rowsAt({ cells, doc, splits }, scenario, h, (cell) => cell.within);
				const estimates = armEstimates({ kind: "funnel" }, rows, keys);
				const decision = decideUpdate({
					keys,
					control,
					doc,
					retired: [],
					arms: estimates.map((one) => ({
						key: one.key,
						units: one.draws,
						mean: one.stratified,
						variance: one.variance,
					})),
					binary: true,
					lower: false,
					launched_at: 0,
					now: h * HOUR,
					seed: `${scenario.seed}:${h}`,
				});
				if (decision.weights && decision.reason) {
					doc.versions.push(
						versionOf(doc, { weights: decision.weights, reason: decision.reason }, h * HOUR),
					);
				}
			}
		}
		if (h % 24 === 0) splits.push([...(doc.versions.at(-1)?.weights ?? [])]);
		const version = doc.versions.length - 1;
		const weights = doc.versions[version]?.weights ?? [];
		const n = arrivals(scenario.perHour(h), random);
		// Each arrival's arm by the version's weights; then each arm's conversions.
		const counts = scenario.arms.map(() => 0);
		for (let i = 0; i < n; i++) {
			let u = random() * 100;
			let arm = 0;
			for (; arm < weights.length - 1; arm++) {
				u -= weights[arm] as number;
				if (u < 0) break;
			}
			counts[arm] = (counts[arm] as number) + 1;
		}
		for (const [a, arm] of scenario.arms.entries()) {
			const count = counts[a] as number;
			if (count === 0) continue;
			const converted = binomial(count, arm.rate(h), random);
			let within = converted;
			if (arm.delay) {
				within = 0;
				for (let i = 0; i < converted; i++) if ((arm.delay(random) as number) <= 1) within++;
			}
			cells.set(KEY(a, version, h), { n: count, within, ever: converted });
		}
	}
	return { cells, doc, splits };
}

const FREQUENTIST: StatsSettings = {
	method: "frequentist",
	ci_level: 0.95,
	alpha: 0.05,
	difference_type: "absolute",
	sequential: false,
	tuning_parameter: 5000,
};

/** A run's results at its end, everyone's window closed: by version, and pooled. */
function resultsOf(
	run: Run,
	scenario: Scenario,
	pick: (cell: Cell) => number = (cell) => cell.within,
) {
	const keys = scenario.arms.map((arm) => arm.key);
	const rows: BrokenDownSums[] = rowsAt(run, scenario, scenario.days * 24 + 1, pick).map((one) => ({
		breakdown: null,
		sums: one.sums,
		epoch: one.epoch,
	}));
	const pooled = experimentAnswer(
		{ kind: "funnel" },
		withoutEpochs(rows),
		keys,
		keys[0] as string,
		FREQUENTIST,
	);
	const stratified = banditAnswer(pooled, { kind: "funnel" }, rows, keys, FREQUENTIST);
	return { pooled, stratified };
}

/** The truth over the run for an arm against the control: the difference of their rates, everyone weighted alike. */
const covers = (interval: [number, number] | null, truth: number) =>
	interval !== null && interval[0] <= truth && truth <= interval[1];

const flat = (rate: (h: number) => number, keys: string[]): Arm[] =>
	keys.map((key) => ({ key, rate }));

describe("a bandit simulated", () => {
	it("covers no effect by version about as often as its interval says, where pooled under-covers (no effect, a rising base rate)", () => {
		const reps = 120;
		let byVersion = 0;
		let pooled = 0;
		let read = 0;
		for (let r = 0; r < reps; r++) {
			// The rate climbs from 4% to 16% over two weeks: every arm alike.
			const scenario: Scenario = {
				arms: flat((h) => 0.04 + (0.12 * h) / (14 * 24), ["control", "a", "b", "c"]),
				days: 14,
				perHour: () => 120,
				control_share: 25,
				seed: `coverage-${r}`,
			};
			const run = simulate(scenario);
			const { pooled: naive, stratified } = resultsOf(run, scenario);
			for (const [i, result] of stratified.variant_results.entries()) {
				const plain = naive.variant_results[i];
				if (result.method !== "frequentist" || plain?.method !== "frequentist") continue;
				read++;
				if (covers(result.confidence_interval, 0)) byVersion++;
				if (covers(plain.confidence_interval, 0)) pooled++;
			}
		}
		const coverage = { byVersion: byVersion / read, pooled: pooled / read };
		// 95% intervals: by version within the simulation's own noise of 95%; pooled well under.
		expect(coverage.byVersion).toBeGreaterThan(0.91);
		expect(coverage.pooled).toBeLessThan(coverage.byVersion - 0.1);
		expect(read).toBe(reps * 3);
	});

	it("reads a variant starved over a weekend dip as no winner by version, where pooled calls it one", () => {
		// Monday start; Saturday and Sunday (days 5 and 6) every arm converts at a third of the week's rate.
		const weekend = (h: number) => {
			const day = Math.floor(h / 24) % 7;
			return day === 5 || day === 6;
		};
		const reps = 60;
		let pooledWins = 0;
		let versionWins = 0;
		let shipped = 0;
		for (let r = 0; r < reps; r++) {
			const scenario: Scenario = {
				arms: flat((h) => (weekend(h) ? 0.04 : 0.12), ["control", "a", "b"]),
				days: 8,
				perHour: () => 150,
				control_share: 20,
				// The bandit starved b for the weekend, by chance; then gave it most again.
				forced: (day) => (day === 5 ? [20, 78, 2] : day === 7 ? [20, 40, 40] : null),
				seed: `weekend-${r}`,
			};
			const run = simulate(scenario);
			const { pooled, stratified } = resultsOf(run, scenario);
			const b = (answer: typeof pooled) => answer.variant_results.find((one) => one.key === "b");
			const won = (one: ReturnType<typeof b>) => one?.significant === true && (one.delta ?? 0) > 0;
			if (won(b(pooled))) pooledWins++;
			if (won(b(stratified))) versionWins++;
			const verdict = verdictOf({
				metrics: [
					{
						uuid: "m",
						name: "Purchases",
						role: "primary",
						goal: "increase",
						metric_type: "funnel",
						results: stratified,
					},
				],
				settings: { ...FREQUENTIST, sequential: true },
				minimum_detectable_effect: 5,
				start: 0,
				// Read on day 6, inside the week.
				now: 6 * DAY,
				end: null,
				max_duration_days: null,
				recommended_sample_size: 100,
				bandit: true,
			});
			if (verdict?.decision === "ship") shipped++;
		}
		expect(pooledWins / reps).toBeGreaterThan(0.5);
		expect(versionWins / reps).toBeLessThan(0.1);
		expect(shipped).toBe(0);
	});

	it("over-rewards a variant whose outcomes only come sooner, and the fixed control's verdict on the whole outcome ships none", () => {
		// Every arm converts at 10% in the end; f's within the hour, the rest's half within it.
		const late = (random: () => number) => (random() < 0.5 ? 0.5 : 3);
		const reps = 30;
		let leaned = 0;
		let shippedFast = 0;
		for (let r = 0; r < reps; r++) {
			const scenario: Scenario = {
				arms: [
					{ key: "control", rate: () => 0.1, delay: late },
					{ key: "f", rate: () => 0.1 },
					{ key: "s", rate: () => 0.1, delay: late },
				],
				days: 10,
				perHour: () => 120,
				control_share: 20,
				seed: `faster-${r}`,
			};
			const run = simulate(scenario);
			const last = run.doc.versions.at(-1)?.weights ?? [];
			if ((last[1] ?? 0) > (last[2] ?? 0) * 3) leaned++;
			// The experiment's own metric reads every conversion, its window the run's.
			const { stratified } = resultsOf(run, scenario, (cell) => cell.ever);
			const verdict = verdictOf({
				metrics: [
					{
						uuid: "m",
						name: "Purchases",
						role: "primary",
						goal: "increase",
						metric_type: "funnel",
						results: stratified,
					},
				],
				settings: FREQUENTIST,
				minimum_detectable_effect: 5,
				start: 0,
				now: 10 * DAY,
				end: 10 * DAY,
				max_duration_days: null,
				recommended_sample_size: 100,
				bandit: true,
			});
			if (verdict?.decision === "ship" && verdict.variant === "f") shippedFast++;
		}
		// The pitfall, as it is: the hour window takes sooner for better.
		expect(leaned / reps).toBeGreaterThan(0.8);
		// The verdict, by version against the fixed control, on the whole outcome: f no winner.
		expect(shippedFast / reps).toBeLessThan(0.1);
	});

	it("keeps the fixed control comparison's α with no effect, each variant at its level", () => {
		const reps = 120;
		let rejected = 0;
		let compared = 0;
		for (let r = 0; r < reps; r++) {
			// A weekly cycle in the base rate, every arm alike.
			const scenario: Scenario = {
				arms: flat(
					(h) => 0.1 * (1 + 0.5 * Math.sin((2 * Math.PI * h) / (7 * 24))),
					["control", "a", "b", "c"],
				),
				days: 14,
				perHour: () => 100,
				control_share: 25,
				seed: `alpha-${r}`,
			};
			const { stratified } = resultsOf(simulate(scenario), scenario);
			for (const result of stratified.variant_results) {
				compared++;
				if (result.significant) rejected++;
			}
		}
		// α = 5% each comparison: within the simulation's noise (360 comparisons, sd about 1.1%).
		expect(rejected / compared).toBeLessThan(0.08);
		expect(BANDIT.floor).toBe(2);
	});
});
