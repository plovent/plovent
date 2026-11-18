/**
 * An optimizer's rules (API.md §5.59's optimizer; `optimizer.ts`, E2): its
 * settings, its room and candidates, how an arm enters (its share, the
 * others', its prior), the drop rule and its protection, graduation, and
 * that an arm is read against the control over its own lifetime alone.
 */

import { describe, expect, it } from "vitest";
import { BANDIT, type BanditDoc, chanceOfBest, posteriorOf, seeded } from "./bandit.ts";
import {
	candidateProblem,
	chanceOfBeatingControl,
	decideOptimizer,
	dropCountdown,
	lifetimeReading,
	OPTIMIZER,
	type OptimizerArm,
	type OptimizerDoc,
	type OptimizerInput,
	type OptimizerReading,
	openedOptimizer,
	optimizerOf,
	plannedAdd,
	roomOf,
	withCandidate,
	withStats,
} from "./optimizer.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-11-01T00:00:00Z");

const live = (key: string, over: Partial<OptimizerArm> = {}): OptimizerArm => ({
	key,
	state: "live",
	proposed_at: START,
	entered_at: START,
	entered_version: 1,
	entry_weight: 30,
	strikes: 0,
	p_control: null,
	p_best: null,
	units: 0,
	dropped_at: null,
	reason: null,
	graduated_at: null,
	graduated_version: null,
	...over,
});

const optimizer = (arms: OptimizerArm[], over: Partial<OptimizerDoc> = {}): OptimizerDoc => ({
	max_arms: 6,
	arms,
	last_added_at: null,
	...over,
});

const doc = (opt: OptimizerDoc, weights: number[], over: Partial<BanditDoc> = {}): BanditDoc => ({
	control_share: 10,
	attribution_hours: 1,
	cadence: "daily",
	paused: false,
	priors: [],
	versions: [{ version: 1, from: null, at: START, weights, reason: "opening" }],
	next_at: null,
	last: null,
	optimizer: opt,
	...over,
});

/** An arm read at `mean` over `units`, against a control at `control` over its lifetime. */
const reading = (
	key: string,
	units: number,
	mean: number,
	control = 0.1,
	controlUnits = 4_000,
): OptimizerReading => ({
	key,
	units,
	mean,
	variance: (mean * (1 - mean)) / units,
	vs_control: {
		control,
		arm: mean,
		variance: (mean * (1 - mean)) / units + (control * (1 - control)) / controlUnits,
		strata: 1,
	},
});

const input = (over: Partial<OptimizerInput> & { doc: BanditDoc }): OptimizerInput => ({
	keys: ["control", "a", "b", "c"],
	control: "control",
	retired: [],
	arms: [
		{ key: "control", units: 4_000, mean: 0.1, variance: (0.1 * 0.9) / 4_000 },
		reading("a", 4_000, 0.1),
		reading("b", 4_000, 0.13),
		reading("c", 4_000, 0.07),
	],
	binary: true,
	lower: false,
	launched_at: START,
	now: START + 10 * DAY,
	seed: "opt:1",
	...over,
});

describe("an optimizer's settings", () => {
	it("takes `{}` for 6 arms, the control among them, and refuses what it cannot hold", () => {
		expect(optimizerOf({}, ["control", "a", "b"], "control")).toEqual({
			doc: { max_arms: 6, arms: [], last_added_at: null },
		});
		expect(optimizerOf({ max_arms: 3 }, ["control", "a", "b"], "control")).toMatchObject({
			doc: { max_arms: 3 },
		});
		for (const sent of [{ max_arms: 2 }, { max_arms: 7 }, { max_arms: 4.5 }, { max_arms: "6" }]) {
			expect(optimizerOf(sent, ["control", "a", "b"], "control")).toMatchObject({
				attr: "bandit.optimizer.max_arms",
			});
		}
		expect(optimizerOf({ arms: 4 }, ["control", "a", "b"], "control")).toMatchObject({
			attr: "bandit.optimizer.arms",
		});
		expect(optimizerOf([], ["control", "a", "b"], "control")).toMatchObject({
			attr: "bandit.optimizer",
		});
		// Launching with more arms than it holds.
		expect(optimizerOf({ max_arms: 3 }, ["control", "a", "b", "c"], "control")).toMatchObject({
			attr: "bandit.optimizer.max_arms",
		});
	});

	it("opens each test variant as a live arm of the opening version, its entry share its own", () => {
		const opened = openedOptimizer(
			{ max_arms: 6, arms: [], last_added_at: null },
			["control", "a", "b", "x"],
			"control",
			[10, 45, 45, 0],
			["x"],
			START,
		);
		expect(
			opened.arms.map((arm) => [arm.key, arm.state, arm.entered_version, arm.entry_weight]),
		).toEqual([
			["a", "live", 1, 45],
			["b", "live", 1, 45],
		]);
	});
});

describe("an optimizer's room", () => {
	it("counts the arms live and waiting against its most, its rule's 20 and three candidates", () => {
		const two = optimizer([live("a"), live("b")]);
		expect(roomOf(two, ["control", "a", "b"], [], START)).toEqual({
			arms: 3,
			next_add_at: null,
			full: null,
		});
		// A cut arm frees its place; a waiting candidate takes one.
		const waiting = withCandidate(two, "c", START);
		// 6 less the control, b and c leave 3; two more may wait beside c, three at most.
		expect(roomOf(waiting, ["control", "a", "b", "c"], ["a"], START).arms).toBe(2);
		expect(roomOf(two, ["control", "a", "b"], ["a"], START).arms).toBe(3);
		const full = optimizer([live("a"), live("b"), live("c"), live("d"), live("e")]);
		const room = roomOf(full, ["control", "a", "b", "c", "d", "e"], [], START);
		expect(room.arms).toBe(0);
		expect(room.full).toMatch(/6 of 6 arms live/u);
		// Its rule at 20 variants: no more, whatever drops.
		const keys = ["control", ...Array.from({ length: 19 }, (_, i) => `v${i}`)];
		expect(roomOf(two, keys, [], START).full).toMatch(/20 variants/u);
		// Three candidates wait at most.
		let three = two;
		for (const key of ["c", "d", "e"]) three = withCandidate(three, key, START);
		expect(
			roomOf({ ...three, max_arms: 6 }, ["control", "a", "b", "c", "d", "e"], [], START).arms,
		).toBe(0);
	});

	it("says when the next arm may enter: a week after the last", () => {
		const added = optimizer([live("a"), live("b")], { last_added_at: START });
		expect(roomOf(added, ["control", "a", "b"], [], START + DAY).next_add_at).toBe(START + 7 * DAY);
		expect(roomOf(added, ["control", "a", "b"], [], START + 7 * DAY).next_add_at).toBeNull();
	});

	it("keeps a proposal as a candidate under a new key or its own, never a live or dropped arm's", () => {
		const opt = optimizer([live("a"), live("b"), live("gone", { state: "dropped" })]);
		const keys = ["control", "a", "b", "gone"];
		expect(candidateProblem(opt, keys, "control", "control", [], START)).toMatch(/control/u);
		expect(candidateProblem(opt, keys, "control", "a", [], START)).toMatch(/live/u);
		expect(candidateProblem(opt, keys, "control", "gone", [], START)).toMatch(/dropped/u);
		expect(candidateProblem(opt, keys, "control", "c", [], START)).toBeNull();
		const waiting = withCandidate(opt, "c", START);
		expect(candidateProblem(waiting, [...keys, "c"], "control", "c", [], START + HOUR)).toBeNull();
		expect(withCandidate(waiting, "c", START + HOUR).arms.filter((arm) => arm.key === "c")).toEqual(
			[expect.objectContaining({ state: "candidate", proposed_at: START + HOUR })],
		);
		const full = optimizer([live("a"), live("b"), live("c"), live("d"), live("e")]);
		expect(
			candidateProblem(full, ["control", "a", "b", "c", "d", "e"], "control", "f", [], START),
		).toMatch(/No room/u);
	});
});

describe("an arm entering", () => {
	it("enters at max(2%, 1/K of the test share), the others shrunk alike, and opens a version", () => {
		const opt = withCandidate(optimizer([live("a"), live("b"), live("c")]), "d", START);
		const bandit = doc(opt, [10, 40, 30, 20, 0]);
		const added = plannedAdd(
			bandit,
			["control", "a", "b", "c", "d"],
			"control",
			"d",
			[],
			START + DAY,
		);
		if ("problem" in added) throw new Error(added.problem);
		// 90 / 4 = 22.5 for d; a, b and c 67.5 between them in their proportions.
		expect(added.entry).toBe(22.5);
		expect(added.weights).toEqual([10, 30, 22.5, 15, 22.5]);
		expect(added.weights.reduce((a, b) => a + b, 0)).toBe(100);
		expect(added.optimizer.arms.find((arm) => arm.key === "d")).toMatchObject({
			state: "live",
			entered_at: START + DAY,
			entered_version: 2,
			entry_weight: 22.5,
		});
		expect(added.optimizer.last_added_at).toBe(START + DAY);
	});

	it("floors a squeezed arm at 2%, and refuses a key that is no candidate, a full run, the week and the versions", () => {
		const opt = withCandidate(optimizer([live("a"), live("b")], { max_arms: 4 }), "c", START);
		const bandit = doc(opt, [10, 88.5, 1.5, 0]);
		const added = plannedAdd(bandit, ["control", "a", "b", "c"], "control", "c", [], START + DAY);
		if ("problem" in added) throw new Error(added.problem);
		expect(added.weights[2]).toBeGreaterThanOrEqual(BANDIT.floor);
		expect(added.weights.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 9);
		const keys = ["control", "a", "b", "c"];
		expect(plannedAdd(bandit, keys, "control", "a", [], START)).toMatchObject({
			problem: expect.stringMatching(/live already/u),
		});
		expect(plannedAdd(bandit, keys, "control", "z", [], START)).toMatchObject({
			problem: expect.stringMatching(/no candidate/u),
		});
		const crowded = withCandidate(optimizer([live("a"), live("b")], { max_arms: 3 }), "c", START);
		expect(
			plannedAdd(doc(crowded, [10, 45, 45, 0]), keys, "control", "c", [], START),
		).toMatchObject({
			problem: expect.stringMatching(/3 of 3 arms are live/u),
		});
		// A cut arm frees its place.
		expect(
			"weights" in plannedAdd(doc(crowded, [10, 45, 45, 0]), keys, "control", "c", ["a"], START),
		).toBe(true);
		const week = { ...opt, last_added_at: START };
		expect(
			plannedAdd(doc(week, [10, 45, 45, 0]), keys, "control", "c", [], START + 6 * DAY),
		).toMatchObject({
			problem: expect.stringMatching(/One arm enters a week/u),
		});
		expect(
			"weights" in
				plannedAdd(doc(week, [10, 45, 45, 0]), keys, "control", "c", [], START + 7 * DAY),
		).toBe(true);
		const versions = Array.from({ length: BANDIT.max_versions }, (_, i) => ({
			version: i + 1,
			from: i === 0 ? null : START + i,
			at: START,
			weights: [10, 45, 45, 0],
			reason: "update" as const,
		}));
		expect(
			plannedAdd(doc(opt, [10, 45, 45, 0], { versions }), keys, "control", "c", [], START),
		).toMatchObject({ problem: expect.stringMatching(/versions written/u) });
	});

	it("draws a new arm with 20 neutral observations at the control's rate, triage's summed in", () => {
		const fresh = { key: "d", units: 0, mean: null, variance: null };
		const neutral = posteriorOf(fresh, true, 0.1, undefined, OPTIMIZER.prior_n);
		// Centred on the control's 10% exactly: Beta(1, 1)'s half a success would put it at 13.6%.
		if (neutral.kind !== "beta") throw new Error("beta");
		expect(neutral.a).toBeCloseTo(2, 9);
		expect(neutral.b).toBeCloseTo(18, 9);
		// Triage's at most 10 at its predicted rate: the centre moves a third of its lift.
		const triaged = posteriorOf(
			fresh,
			true,
			0.1,
			{ key: "d", lift: 0.3, n: 10 },
			OPTIMIZER.prior_n,
		);
		if (triaged.kind !== "beta") throw new Error("beta");
		expect(triaged.a).toBeCloseTo(2 + 1.3, 9);
		expect(triaged.b).toBeCloseTo(18 + 8.7, 9);
		expect(triaged.a / (triaged.a + triaged.b)).toBeCloseTo(0.1 * (1 + (0.3 * 10) / 30), 9);
		// A mean's: their means weighted by their counts.
		const mean = posteriorOf(
			{ key: "d", units: 50, mean: 30, variance: 4 },
			false,
			20,
			{ key: "d", lift: 0.5, n: 10 },
			OPTIMIZER.prior_n,
		);
		if (mean.kind !== "normal") throw new Error("normal");
		const prior = (20 * 20 + 10 * 30) / 30;
		expect(mean.mean).toBeCloseTo((50 * 30 + 30 * prior) / 80, 9);
		// A newcomer that read well on a few units is no likely winner for its width alone.
		const lucky = { key: "d", units: 20, mean: 0.12, variance: (0.12 * 0.88) / 20 };
		const leader = posteriorOf(
			{ key: "b", units: 4_000, mean: 0.13, variance: (0.13 * 0.87) / 4_000 },
			true,
			0.1,
		);
		const [, optimistic] = chanceOfBest([leader, posteriorOf(lucky, true, 0.1)], seeded("x"));
		const [, tempered] = chanceOfBest(
			[leader, posteriorOf(lucky, true, 0.1, undefined, OPTIMIZER.prior_n)],
			seeded("x"),
		);
		expect(optimistic).toBeGreaterThan(0.5);
		expect(tempered as number).toBeLessThan((optimistic as number) - 0.15);
	});
});

describe("an arm read over its own lifetime", () => {
	it("is drawn at the control's whole-run mean plus its lifetime difference from the control", () => {
		// d entered when the base rate had fallen to 5%: it reads 6% against the control's 5% then.
		const d = reading("d", 2_000, 0.06, 0.05, 1_000);
		const drawn = lifetimeReading(d, 0.1);
		expect(drawn.mean).toBeCloseTo(0.11, 12);
		expect(drawn.variance).toBeCloseTo(d.vs_control?.variance as number, 12);
		// With nothing against the control, its own reading.
		const own = { key: "e", units: 10, mean: 0.2, variance: 0.016 };
		expect(lifetimeReading(own, 0.1)).toBe(own);
	});

	it("beats the control by its difference read as Normal, less better where its goal is lower", () => {
		const vs = { control: 0.1, arm: 0.11, variance: 0.0001, strata: 2 };
		expect(chanceOfBeatingControl(vs, false)).toBeCloseTo(0.8413, 3);
		expect(chanceOfBeatingControl(vs, true)).toBeCloseTo(0.1587, 3);
		expect(chanceOfBeatingControl({ ...vs, variance: 0 }, false)).toBeNull();
		expect(chanceOfBeatingControl(null, false)).toBeNull();
	});
});

describe("the drop rule", () => {
	const opening = (over: Partial<OptimizerArm> = {}) =>
		optimizer([live("a", over), live("b", over), live("c", over)]);

	it("protects an arm for five days and 200 units, both", () => {
		const loser = [
			{ key: "control", units: 4_000, mean: 0.1, variance: (0.1 * 0.9) / 4_000 },
			reading("a", 4_000, 0.1),
			reading("b", 4_000, 0.13),
			reading("c", 150, 0.02),
		];
		// Ten days in, but 150 units: protected.
		const few = decideOptimizer(input({ doc: doc(opening(), [10, 30, 30, 30]), arms: loser }));
		expect(few.stats?.c?.strikes).toBe(0);
		// Four days in with plenty: protected.
		const young = decideOptimizer(
			input({ doc: doc(opening(), [10, 30, 30, 30]), now: START + 4 * DAY }),
		);
		expect(young.stats?.c?.strikes).toBe(0);
		// Five days and 4,000: a strike.
		const ripe = decideOptimizer(
			input({ doc: doc(opening(), [10, 30, 30, 30]), now: START + 5 * DAY }),
		);
		expect(ripe.stats?.c?.strikes).toBe(1);
		expect(ripe.stats?.c?.p_control as number).toBeLessThan(OPTIMIZER.drop_vs_control);
	});

	it("drops an arm three updates in a row a loser, cut, its share to the rest; a strike lifted by an update it is not", () => {
		const two = decideOptimizer(
			input({
				doc: doc(optimizer([live("a"), live("b"), live("c", { strikes: 1 })]), [10, 30, 30, 30]),
			}),
		);
		expect(two.stats?.c?.strikes).toBe(2);
		expect(two.drops).toBeUndefined();
		const three = decideOptimizer(
			input({
				doc: doc(optimizer([live("a"), live("b"), live("c", { strikes: 2 })]), [10, 30, 30, 30]),
			}),
		);
		expect(three.drops?.map((one) => one.key)).toEqual(["c"]);
		expect(three.drops?.[0]?.reason).toMatch(/3 updates in a row/u);
		expect(three.reason).toBe("dropped");
		expect(three.weights?.[3]).toBe(0);
		expect(three.weights?.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 9);
		// An update that reads it no loser lifts its strikes.
		const recovered = decideOptimizer(
			input({
				doc: doc(optimizer([live("a"), live("b"), live("c", { strikes: 2 })]), [10, 30, 30, 30]),
				arms: [
					{ key: "control", units: 4_000, mean: 0.1, variance: (0.1 * 0.9) / 4_000 },
					reading("a", 4_000, 0.1),
					reading("b", 4_000, 0.1),
					reading("c", 4_000, 0.1),
				],
			}),
		);
		expect(recovered.stats?.c?.strikes).toBe(0);
		expect(recovered.drops).toBeUndefined();
	});

	it("strikes an arm whose chance of being the best is under 1%, though it beats the control", () => {
		const decided = decideOptimizer(
			input({
				arms: [
					{ key: "control", units: 4_000, mean: 0.1, variance: (0.1 * 0.9) / 4_000 },
					reading("a", 4_000, 0.115),
					reading("b", 4_000, 0.15),
					reading("c", 4_000, 0.12),
				],
				doc: doc(opening(), [10, 30, 30, 30]),
			}),
		);
		expect(decided.stats?.a?.p_control as number).toBeGreaterThan(0.95);
		expect(decided.stats?.a?.p_best as number).toBeLessThan(OPTIMIZER.drop_best);
		expect(decided.stats?.a?.strikes).toBe(1);
		expect(decided.stats?.b?.strikes).toBe(0);
	});

	it("never drops the last arm standing, nor counts while paused", () => {
		const all = decideOptimizer(
			input({
				keys: ["control", "a", "c"],
				arms: [
					{ key: "control", units: 4_000, mean: 0.1, variance: (0.1 * 0.9) / 4_000 },
					reading("a", 4_000, 0.06),
					reading("c", 4_000, 0.05),
				],
				doc: doc(optimizer([live("a", { strikes: 2 }), live("c", { strikes: 2 })]), [10, 45, 45]),
			}),
		);
		expect(all.drops?.map((one) => one.key)).toEqual(["c"]);
		expect(all.weights).toEqual([10, 90, 0]);
		const paused = decideOptimizer(
			input({ doc: doc(opening({ strikes: 2 }), [10, 30, 30, 30], { paused: true }) }),
		);
		expect(paused.step.outcome).toBe("paused");
		expect(paused.drops).toBeUndefined();
		expect(paused.stats?.c?.strikes).toBe(2);
	});

	it("keeps a protected arm at its entry share at least, and counts down its last strikes", () => {
		const opt = optimizer([
			live("a"),
			live("b"),
			live("d", { entered_at: START + 8 * DAY, entered_version: 2, entry_weight: 22.5 }),
		]);
		const decided = decideOptimizer(
			input({
				keys: ["control", "a", "b", "d"],
				arms: [
					{ key: "control", units: 4_000, mean: 0.1, variance: (0.1 * 0.9) / 4_000 },
					reading("a", 4_000, 0.1),
					reading("b", 4_000, 0.13),
					reading("d", 300, 0.09),
				],
				doc: doc(opt, [10, 22.5, 45, 22.5]),
			}),
		);
		expect(decided.weights?.[3]).toBeGreaterThanOrEqual(22.5);
		expect(dropCountdown(live("c", { strikes: 2, units: 500 }), START + 10 * DAY)).toBe(1);
		expect(dropCountdown(live("c", { strikes: 0, units: 500 }), START + 10 * DAY)).toBeNull();
		expect(dropCountdown(live("c", { strikes: 2, units: 100 }), START + 10 * DAY)).toBeNull();
	});

	it("adapts its opening arms once burned in, their entry shares no floor while they are protected", () => {
		// Each opening arm entered at a third of the test share: as floors, the whole of it.
		const keys = ["control", "a", "b", "c"];
		const opening = [25, 25, 25, 25];
		const opt = optimizer(keys.slice(1).map((key) => live(key, { entry_weight: 25 })));
		for (const day of [2, 3, 4]) {
			const n = 3_000 * day;
			const decided = decideOptimizer(
				input({
					keys,
					arms: [
						{ key: "control", units: n, mean: 0.05, variance: (0.05 * 0.95) / n },
						reading("a", n, 0.08, 0.05, n),
						reading("b", n, 0.05, 0.05, n),
						reading("c", n, 0.04, 0.05, n),
					],
					doc: doc(opt, opening, { control_share: 25 }),
					now: START + day * DAY,
				}),
			);
			// Still protected (under five days): none dropped, but the split follows the leader.
			expect(decided.drops).toBeUndefined();
			expect(decided.step.outcome, `day ${day}`).toBe("written");
			expect(decided.weights?.[1]).toBeGreaterThan(25);
			for (const i of [2, 3]) expect(decided.weights?.[i]).toBeGreaterThanOrEqual(BANDIT.floor);
		}
	});

	it("burns in on its opening arms alone: an arm added since never holds the run back", () => {
		const opt = optimizer([
			live("a"),
			live("b"),
			live("d", { entered_at: START + 9 * DAY, entered_version: 2, entry_weight: 30 }),
		]);
		const decided = decideOptimizer(
			input({
				keys: ["control", "a", "b", "d"],
				arms: [
					{ key: "control", units: 4_000, mean: 0.1, variance: (0.1 * 0.9) / 4_000 },
					reading("a", 4_000, 0.1),
					reading("b", 4_000, 0.13),
					reading("d", 20, 0.1),
				],
				doc: doc(opt, [10, 30, 30, 30]),
			}),
		);
		expect(decided.step.outcome).not.toBe("burn_in");
		// Its opening arms short, it burns in.
		const short = decideOptimizer(
			input({
				keys: ["control", "a", "b", "d"],
				arms: [
					{ key: "control", units: 4_000, mean: 0.1, variance: (0.1 * 0.9) / 4_000 },
					reading("a", 50, 0.1),
					reading("b", 4_000, 0.13),
					reading("d", 4_000, 0.1),
				],
				doc: doc(opt, [10, 30, 30, 30]),
			}),
		);
		expect(short.step.outcome).toBe("burn_in");
	});

	it("draws a late arm by its lifetime against the control, not its own mean of a lower base rate", () => {
		// `d` came when the base rate had halved: 6% against the control's 5% then, 1 point better;
		// `a` ran from the start at the control's whole-run 10%.
		const opt = optimizer([
			live("a"),
			live("d", { entered_at: START, entered_version: 2, entry_weight: 45 }),
		]);
		const decided = decideOptimizer(
			input({
				keys: ["control", "a", "d"],
				arms: [
					{ key: "control", units: 8_000, mean: 0.1, variance: (0.1 * 0.9) / 8_000 },
					reading("a", 8_000, 0.1, 0.1, 8_000),
					reading("d", 8_000, 0.06, 0.05, 4_000),
				],
				doc: doc(opt, [10, 45, 45]),
			}),
		);
		expect(decided.stats?.d?.p_best as number).toBeGreaterThan(0.9);
		expect(decided.stats?.a?.p_best as number).toBeLessThan(0.1);
	});

	it("draws an added arm with its neutral prior, one it launched with with none", () => {
		const arms = [
			{ key: "control", units: 4_000, mean: 0.1, variance: (0.1 * 0.9) / 4_000 },
			reading("a", 4_000, 0.13),
			reading("d", 150, 0.14),
		];
		const of = (version: number) =>
			decideOptimizer(
				input({
					keys: ["control", "a", "d"],
					arms,
					doc: doc(
						optimizer([live("a"), live("d", { entered_version: version, entry_weight: 45 })]),
						[10, 45, 45],
					),
				}),
			).stats?.d?.p_best as number;
		expect(of(2)).toBeLessThan(of(1) - 0.1);
	});
});

describe("graduation", () => {
	const strong = [
		{ key: "control", units: 8_000, mean: 0.1, variance: (0.1 * 0.9) / 8_000 },
		reading("a", 8_000, 0.1, 0.1, 8_000),
		reading("b", 8_000, 0.14, 0.1, 8_000),
		reading("c", 8_000, 0.1, 0.1, 8_000),
	];
	const opt = () => optimizer([live("a"), live("b"), live("c")]);

	it("graduates the leader once it is sure of it past its protection and the week, opening a version", () => {
		const decided = decideOptimizer(input({ arms: strong, doc: doc(opt(), [10, 30, 30, 30]) }));
		expect(decided.graduate).toBe("b");
		expect(decided.reason).toBe("graduated");
		expect(decided.weights).toBeDefined();
		// Not inside the run's first week.
		const early = decideOptimizer(
			input({ arms: strong, doc: doc(opt(), [10, 30, 30, 30]), now: START + 6 * DAY }),
		);
		expect(early.graduate).toBeUndefined();
		// Once: a graduated arm still live, no other.
		const after = withStats(opt(), {}, [], { key: "b", version: 2 }, START + 10 * DAY);
		const again = decideOptimizer(input({ arms: strong, doc: doc(after, [10, 30, 30, 30]) }));
		expect(again.graduate).toBeUndefined();
	});

	it("waits while it is not sure of both: the best of two as good, or ahead of the rest but not of the control", () => {
		// Two as good: each beats the control, neither is surely the best.
		const twins = decideOptimizer(
			input({
				arms: [
					{ key: "control", units: 8_000, mean: 0.1, variance: (0.1 * 0.9) / 8_000 },
					reading("a", 8_000, 0.14, 0.1, 8_000),
					reading("b", 8_000, 0.141, 0.1, 8_000),
					reading("c", 8_000, 0.1, 0.1, 8_000),
				],
				doc: doc(opt(), [10, 30, 30, 30]),
			}),
		);
		expect(twins.stats?.b?.p_control as number).toBeGreaterThan(0.95);
		expect(twins.stats?.b?.p_best as number).toBeLessThan(0.95);
		expect(twins.graduate).toBeUndefined();
		// Surely the best of arms all worse than the control, and no better than it.
		const ahead = decideOptimizer(
			input({
				arms: [
					{ key: "control", units: 8_000, mean: 0.1, variance: (0.1 * 0.9) / 8_000 },
					reading("a", 8_000, 0.06, 0.1, 8_000),
					reading("b", 8_000, 0.102, 0.1, 8_000),
					reading("c", 8_000, 0.06, 0.1, 8_000),
				],
				doc: doc(opt(), [10, 30, 30, 30]),
			}),
		);
		expect(ahead.stats?.b?.p_best as number).toBeGreaterThan(0.95);
		expect(ahead.stats?.b?.p_control as number).toBeLessThan(0.95);
		expect(ahead.graduate).toBeUndefined();
	});
});
