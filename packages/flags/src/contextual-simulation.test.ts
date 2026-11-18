/**
 * A contextual policy run on simulated visitors (API.md §5.59's contextual),
 * seeded: daily batches through the plain split, the gate, then the
 * policy's three-way split, each day trained by `decideContextual` on the
 * lookback's cells as its query sums them, the draw sampled at the chances
 * `drawChances` gives (`contextual.test.ts` holds the seeded draw to them).
 *
 * - **Context matters**: each arm best for some visitors; the policy should
 *   beat the best single arm, say so, and read each arm for everyone
 *   without bias.
 * - **Context does not**: one arm best for everyone; the policy should be
 *   about the best arm, and never be said to add anything more often than
 *   its test's level.
 * - **Clipping**: seven arms leave the uniform slice under 2% an arm; the
 *   doubly robust read with clipped propensities against the true ones.
 * - **α**: arms all alike, the policy against its holdout rejects about 5%.
 */

import { describe, expect, it } from "vitest";
import { seeded } from "./bandit.ts";
import {
	type ArmModel,
	CONTEXT_GROUPS,
	clipped,
	type ContextualDoc,
	contextualEstimates,
	decideContextual,
	doublyRobust,
	drawChances,
	featuresOf,
	fitModels,
	type PolicyCell,
	policyVsHoldout,
	scoreOf,
} from "./contextual.ts";

/** Twelve contexts: phone or desktop, paid, search or direct, the US or the EU, equally likely. */
const CONTEXTS = ["1", "3"].flatMap((device) =>
	["1", "2", "6"].flatMap((referrer) =>
		["2", "1"].map((region) => `${device}${referrer}${region}000000`),
	),
);

/** A world: each arm's chance of converting in a context. */
type World = { keys: string[]; p: (context: string, arm: number) => number };

const logistic = (x: number) => 1 / (1 + Math.exp(-x));

/** Each arm best for some: `a` on a phone, `b` from a paid click, the control on a desktop otherwise. */
const CONTEXT_MATTERS: World = {
	keys: ["control", "a", "b"],
	p: (context, arm) => {
		const phone = context[0] === "1";
		const paid = context[1] === "1";
		const lift = arm === 1 ? (phone ? 0.6 : -0.5) : arm === 2 ? (paid ? 0.6 : -0.4) : 0;
		return logistic(-2.4 + (phone ? -0.2 : 0) + lift);
	},
};

/** One arm best for everyone, by as much everywhere. */
const CONTEXT_DOES_NOT: World = {
	keys: ["control", "a", "b"],
	p: (context, arm) =>
		logistic(-2.4 + (context[0] === "1" ? -0.3 : 0) + ([0, 0.15, -0.1][arm] as number)),
};

/** Every arm alike. */
const NULL_WORLD: World = {
	keys: ["control", "a", "b"],
	p: (context) => logistic(-2.4 + (context[0] === "1" ? -0.3 : 0)),
};

/** Each arm for everyone, truly: its chance averaged over the contexts, equally likely. */
const truthOf = (world: World, arm: number) =>
	CONTEXTS.reduce((sum, context) => sum + world.p(context, arm), 0) / CONTEXTS.length;

interface Run {
	cells: PolicyCell[];
	models: ArmModel[] | null;
	opened: number | null;
}

/**
 * One run: `days` of `daily` visitors, each split by the plain bandit
 * (evenly here) until the gate opens, then the policy's; every exposure
 * logged as its query would read it, trained each day on the lookback.
 */
function simulate(
	world: World,
	seed: string,
	options: { days: number; daily: number; min_conversions: number; lookback_days?: number },
): Run {
	const random = seeded(seed);
	const k = world.keys.length;
	const doc: ContextualDoc = {
		holdout_share: 5,
		uniform_share: 10,
		lookback_days: options.lookback_days ?? 14,
		min_conversions: options.min_conversions,
		versions: [],
		version_count: 0,
		last: null,
	};
	const byDay: Array<Map<string, PolicyCell>> = [];
	let models: ArmModel[] | null = null;
	let opened: number | null = null;
	const chancesOf = new Map<string, number[]>();
	for (let day = 0; day < options.days; day++) {
		const cells = new Map<string, PolicyCell>();
		for (let i = 0; i < options.daily; i++) {
			const context = CONTEXTS[Math.floor(random() * CONTEXTS.length)] as string;
			const h = random();
			let arm: number;
			let allocation: PolicyCell["allocation"];
			let p: number | null;
			if (!models) {
				arm = Math.min(k - 1, Math.floor(h * k));
				allocation = "plain";
				p = clipped(1 / k);
			} else if (h < 0.05) {
				arm = 0;
				allocation = "holdout";
				p = null;
			} else {
				let chances = chancesOf.get(context);
				if (!chances) {
					const features = featuresOf(context) as number[];
					chances = drawChances(models.map((model) => scoreOf(model, features)));
					chancesOf.set(context, chances);
				}
				const mixed = (a: number) => 0.1 / 0.95 / k + (0.85 / 0.95) * (chances?.[a] as number);
				if (h < 0.15) {
					arm = Math.min(k - 1, Math.floor(((h - 0.05) / 0.1) * k));
					allocation = "uniform";
				} else {
					// The policy's draw, sampled at its chances.
					const u = random();
					let acc = 0;
					arm = k - 1;
					for (let a = 0; a < k; a++) {
						acc += chances[a] as number;
						if (u < acc) {
							arm = a;
							break;
						}
					}
					allocation = "policy";
				}
				p = clipped(mixed(arm));
			}
			const y = random() < world.p(context, arm) ? 1 : 0;
			const fold = random() < 0.5 ? 0 : 1;
			const key = `${allocation}/${context}/${arm}/${fold}`;
			const cell = cells.get(key) ?? {
				allocation,
				context,
				variant: world.keys[arm] as string,
				fold,
				n: 0,
				y: 0,
				sw: 0,
				swy: 0,
				sww: 0,
				swwy: 0,
			};
			const w = p === null ? 0 : 1 / p;
			cell.n += 1;
			cell.y += y;
			cell.sw += w;
			cell.swy += w * y;
			cell.sww += w * w;
			cell.swwy += w * w * y;
			cells.set(key, cell);
		}
		byDay.push(cells);
		const lookback = byDay.slice(-doc.lookback_days).flatMap((one) => [...one.values()]);
		if (models) {
			// Open, each day's version as its update writes it (a day is past the gap): its models alone.
			models = fitModels(lookback, world.keys);
		} else {
			const decided = decideContextual({
				doc,
				live: world.keys,
				cells: lookback,
				paused: false,
				now: day * 86_400_000,
			});
			if (decided.version?.arms) {
				models = decided.version.arms;
				opened = day;
			}
		}
		chancesOf.clear();
	}
	return { cells: byDay.flatMap((one) => [...one.values()]), models, opened };
}

describe("a contextual policy, simulated", () => {
	it("beats the best single arm where context matters, says so, and reads each arm for everyone without bias", () => {
		const runs = 30;
		let said = 0;
		let beat = 0;
		let covered = 0;
		let intervals = 0;
		const errors: number[] = [];
		let abBetter = 0;
		for (let r = 0; r < runs; r++) {
			const run = simulate(CONTEXT_MATTERS, `matters-${r}`, {
				days: 14,
				daily: 6_000,
				min_conversions: 300,
			});
			expect(run.opened).not.toBeNull();
			const estimates = contextualEstimates(run.cells, CONTEXT_MATTERS.keys);
			if ((estimates.context_value?.interval[0] ?? 0) > 0) said++;
			if ((estimates.policy?.value ?? 0) > (estimates.best_arm?.value ?? 1)) beat++;
			for (const [i, arm] of estimates.arms.entries()) {
				const truth = truthOf(CONTEXT_MATTERS, i);
				const se = (arm.interval[1] - arm.value) / 1.959963984540054;
				errors.push((arm.value - truth) / se);
				if (truth >= arm.interval[0] && truth <= arm.interval[1]) covered++;
				intervals++;
			}
			if (policyVsHoldout(run.cells).status === "better") abBetter++;
		}
		const meanError = errors.reduce((a, b) => a + b, 0) / errors.length;
		// Measured: context's value said in 30 of 30 and the policy over the best arm in 30, each arm's
		// interval covering its truth 85 of 90 times, its mean error −0.13 of a standard error (2/√90
		// is 0.21), and the policy above its holdout in 30.
		expect(said).toBeGreaterThanOrEqual(27);
		expect(beat).toBe(runs);
		expect(covered / intervals).toBeGreaterThan(0.88);
		expect(Math.abs(meanError)).toBeLessThan(2 / Math.sqrt(errors.length));
		expect(abBetter).toBeGreaterThanOrEqual(27);
	});

	it("is about the best arm where context does not matter, and never said to add anything past its level", () => {
		const runs = 40;
		let said = 0;
		let close = 0;
		for (let r = 0; r < runs; r++) {
			const run = simulate(CONTEXT_DOES_NOT, `flat-${r}`, {
				days: 14,
				daily: 6_000,
				min_conversions: 300,
			});
			const estimates = contextualEstimates(run.cells, CONTEXT_DOES_NOT.keys);
			const value = estimates.context_value;
			if (!value) throw new Error("an estimate expected");
			if (value.interval[0] > 0) said++;
			// Within half a point of the best arm.
			if (Math.abs(value.value) < 0.005) close++;
		}
		// Measured: said in 0 of 40; within half a point of the best arm in 40.
		expect(said).toBeLessThanOrEqual(3);
		expect(close).toBeGreaterThanOrEqual(36);
	});

	it("reads the policy against its holdout at about its 5% level where every arm is alike", () => {
		const runs = 200;
		let rejected = 0;
		for (let r = 0; r < runs; r++) {
			const run = simulate(NULL_WORLD, `null-${r}`, {
				days: 7,
				daily: 4_000,
				min_conversions: 100,
				lookback_days: 7,
			});
			const ab = policyVsHoldout(run.cells);
			if (ab.status === "better" || ab.status === "worse") rejected++;
		}
		// Measured: 18 of 200 here, 54 of 1,000 over a longer run (5.4%); a binomial's 99.9% range at
		// 5% of 200 is 2 to 21.
		expect(rejected).toBeGreaterThanOrEqual(2);
		expect(rejected).toBeLessThanOrEqual(21);
	});

	it("claims no value of context it overfits where many contexts have little data and context does not matter", () => {
		// Every context of the 33 features drawn at random, three arms alike, 3,000 visitors on the
		// uniform slice: an in-sample read of the policy against the best arm says context adds
		// conversions in 40 of 40 runs (measured); cross-fitted, in 4 (1 of 40 at 1,500 and 6,000).
		const runs = 40;
		let said = 0;
		for (let r = 0; r < runs; r++) {
			const random = seeded(`ovf-3000-${r}`);
			const cells = new Map<string, PolicyCell>();
			for (let i = 0; i < 3_000; i++) {
				const context = CONTEXT_GROUPS.map((group) =>
					String(Math.floor(random() * (group.levels.length + 1))),
				).join("");
				const arm = Math.floor(random() * 3);
				const y = random() < 0.1 ? 1 : 0;
				const fold = random() < 0.5 ? 0 : 1;
				const key = `${context}/${arm}/${fold}`;
				const cell = cells.get(key) ?? {
					allocation: "uniform",
					context,
					variant: NULL_WORLD.keys[arm] as string,
					fold,
					n: 0,
					y: 0,
					sw: 0,
					swy: 0,
					sww: 0,
					swwy: 0,
				};
				cell.n += 1;
				cell.y += y;
				cell.sw += 3;
				cell.swy += 3 * y;
				cell.sww += 9;
				cell.swwy += 9 * y;
				cells.set(key, cell);
			}
			const estimates = contextualEstimates([...cells.values()], NULL_WORLD.keys);
			if ((estimates.context_value?.interval[0] ?? 0) > 0) said++;
		}
		expect(said).toBeLessThanOrEqual(6);
	});

	it("biases a starved arm's read where clipping binds, toward its outcome model, by the share clipped", () => {
		// Seven arms, the policy all but certain of the control: every other arm is shown only by the
		// uniform slice, (10/95)/7 = 1.5% a visitor, logged at 2%; its outcome model is wrong on purpose.
		const k = 7;
		const keys = Array.from({ length: k }, (_, i) => `v${i}`);
		const p = (context: string, arm: number) =>
			logistic(-2 + (context[0] === "1" ? 0.8 : -0.8) + (arm === 3 ? 0.3 : 0));
		const flat: ArmModel[] = keys.map((key) => ({
			key,
			m: Array.from({ length: 34 }, (_, i) => (i === 0 ? -2 : 0)),
			s: Array.from({ length: 34 }, () => 0.01),
		}));
		const share = 0.1 / 0.95 / k;
		const runs = 60;
		const clippedErrors: number[] = [];
		const trueErrors: number[] = [];
		const ses: number[] = [];
		for (let r = 0; r < runs; r++) {
			const random = seeded(`clip-${r}`);
			const logged = new Map<string, PolicyCell>();
			const exact = new Map<string, PolicyCell>();
			for (let i = 0; i < 60_000; i++) {
				const context = CONTEXTS[Math.floor(random() * CONTEXTS.length)] as string;
				const uniform = random() < 0.1 / 0.95;
				const arm = uniform ? Math.floor(random() * k) : 0;
				const truth = arm === 0 ? share + 0.85 / 0.95 : share;
				const y = random() < p(context, arm) ? 1 : 0;
				for (const [cells, q] of [
					[logged, clipped(truth)],
					[exact, truth],
				] as const) {
					const key = `${context}/${arm}`;
					const cell = cells.get(key) ?? {
						allocation: uniform ? "uniform" : "policy",
						context,
						variant: keys[arm] as string,
						fold: 0,
						n: 0,
						y: 0,
						sw: 0,
						swy: 0,
						sww: 0,
						swwy: 0,
					};
					const w = 1 / q;
					cell.n += 1;
					cell.y += y;
					cell.sw += w;
					cell.swy += w * y;
					cell.sww += w * w;
					cell.swwy += w * w * y;
					cells.set(key, cell);
				}
			}
			const truth = CONTEXTS.reduce((sum, context) => sum + p(context, 3), 0) / CONTEXTS.length;
			const target = () => Array.from({ length: k }, (_, a) => (a === 3 ? 1 : 0));
			const a = doublyRobust([...logged.values()], flat, target);
			const b = doublyRobust([...exact.values()], flat, target);
			clippedErrors.push(a.sum / a.n - truth);
			trueErrors.push(b.sum / b.n - truth);
			ses.push(Math.sqrt(Math.max(0, b.squares / b.n - (b.sum / b.n) ** 2) / b.n));
		}
		const mean = (values: number[]) => values.reduce((x, y) => x + y, 0) / values.length;
		const sd = (values: number[]) => Math.sqrt(mean(values.map((v) => (v - mean(values)) ** 2)));
		const truth = CONTEXTS.reduce((sum, context) => sum + p(context, 3), 0) / CONTEXTS.length;
		// The correction is weighted 1.5/2 of what it should be: a quarter of the model's error stays.
		const expected = (1 - share / 0.02) * (logistic(-2) - truth);
		// Measured: with the true propensities +0.0013 (its noise 0.0017), each run's error 0.013;
		// clipped −0.0147 against the −0.0156 expected, 1.1 runs' errors, its spread 0.0098 for 0.0130.
		expect(Math.abs(mean(trueErrors))).toBeLessThan((3 * sd(trueErrors)) / Math.sqrt(runs));
		expect(Math.abs(mean(clippedErrors) - expected)).toBeLessThan(
			(3 * sd(clippedErrors)) / Math.sqrt(runs),
		);
		expect(sd(clippedErrors)).toBeLessThan(sd(trueErrors));
		expect(Math.abs(mean(clippedErrors))).toBeGreaterThan(mean(ses));
	});
});
