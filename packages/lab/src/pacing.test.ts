import { describe, expect, it } from "vitest";
import { DEFAULT_STAGES, Pacer, slotsOf, stageEnds, workerRate } from "./pacing.ts";

describe("pacing", () => {
	it("gives each load object every Nth visit, arms interleaved, every visit once", () => {
		const scenarios = [{ id: "s", visitors: 10 }];
		const arms = ["a", "b", "c"];
		const all = [0, 1, 2, 3].flatMap((worker) => [
			...slotsOf(scenarios, arms, DEFAULT_STAGES, worker, 4),
		]);
		expect(all).toHaveLength(30);
		expect(new Set(all.map((slot) => `${slot.arm}${slot.n}`)).size).toBe(30);
		const first = [...slotsOf(scenarios, arms, DEFAULT_STAGES, 0, 1)].slice(0, 6);
		expect(first.map((slot) => slot.arm)).toEqual(["a", "b", "c", "a", "b", "c"]);
	});

	it("splits a scenario's visits between its stages by their shares", () => {
		expect(stageEnds(DEFAULT_STAGES, 100)).toEqual([80, 100]);
		const slots = [...slotsOf([{ id: "s", visitors: 50 }], ["a", "b"], DEFAULT_STAGES, 0, 1)];
		expect(slots.filter((slot) => slot.stage === 1)).toHaveLength(20);
	});

	it("shares a stage's rate between load objects, times a scenario's multiplier", () => {
		expect(workerRate({ name: "peak", eventsPerSecond: 2_000, share: 1 }, 10, 32)).toBe(625);
	});

	it("lets events go at its rate, holding at most a second's worth", () => {
		const pacer = new Pacer(100, 0);
		expect(pacer.take(100, 0)).toBe(true);
		expect(pacer.take(10, 0)).toBe(false);
		expect(pacer.waitFor(10)).toBeCloseTo(100);
		expect(pacer.take(10, 100)).toBe(true);
		// Ten seconds idle builds a second's worth, no more.
		expect(pacer.take(100, 10_100)).toBe(true);
		expect(pacer.take(1, 10_100)).toBe(false);
	});

	it("gives every load object every arm, a visitor's arms together", () => {
		const arms = ["a", "b", "c", "d", "e", "f", "g", "h"];
		for (let worker = 0; worker < 8; worker++) {
			const slots = [...slotsOf([{ id: "s", visitors: 80 }], arms, DEFAULT_STAGES, worker, 8)];
			expect(new Set(slots.map((slot) => slot.arm)).size).toBe(8);
			for (const slot of slots) expect(slot.n % 8).toBe(worker);
		}
	});

	it("runs a stage over the objects it needs, from its start, leaving the rest out", () => {
		const schedule = (_s: number, t: number) =>
			t === 0 ? { startsAt: 1_000, objects: 2 } : { startsAt: 5_000, objects: 4 };
		const of = (worker: number) => [
			...slotsOf([{ id: "s", visitors: 100 }], ["a"], DEFAULT_STAGES, worker, 4, schedule),
		];
		expect(of(3).every((slot) => slot.stage === 1 && slot.notBefore === 5_000)).toBe(true);
		expect(
			of(0)
				.filter((slot) => slot.stage === 0)
				.every((slot) => slot.notBefore === 1_000),
		).toBe(true);
		const all = [0, 1, 2, 3].flatMap(of);
		expect(all).toHaveLength(100);
		expect(new Set(all.map((slot) => slot.k)).size).toBe(100);
	});

	it("paces a planned stage at what it can reach, over its objects, from its offset round the run's", () => {
		const schedule = () => ({ startsAt: 0, objects: 2, offset: 3, eventsPerSecond: 1_000 });
		const on = (worker: number) => [
			...slotsOf(
				[{ id: "s", visitors: 20 }],
				["a"],
				[{ name: "peak", eventsPerSecond: 99_999, share: 1 }],
				worker,
				4,
				schedule,
			),
		];
		// Objects 3 and 0, wrapping round four.
		expect(on(1)).toHaveLength(0);
		expect(on(2)).toHaveLength(0);
		expect(on(3).length + on(0).length).toBe(20);
		expect(on(3)[0]?.rate).toBe(500);
	});
});
