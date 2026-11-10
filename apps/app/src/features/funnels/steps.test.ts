import { describe, expect, it } from "vitest";
import * as v from "valibot";

import { figuresOf, funnelQuestion, FunnelSearch, funnelSearchOf, withStep } from "./steps.ts";

const step = (n: number, persons: number, median: number | null = null) => ({
	step: n,
	label: `e${n}`,
	persons,
	conversion_rate: 0,
	step_conversion_rate: 0,
	median_seconds: median,
});

describe("a funnel's figures", () => {
	it("says each step of the first and of the one before, and who dropped before it", () => {
		const [first, second, third] = figuresOf([step(1, 200), step(2, 50, 30), step(3, 40, 90)]);
		expect(first).toMatchObject({
			ofFirst: 100,
			ofPrevious: 100,
			dropped: 0,
			previousOfFirst: 100,
			medianSeconds: null,
		});
		expect(second).toMatchObject({
			ofFirst: 25,
			ofPrevious: 25,
			dropped: 150,
			droppedOfPrevious: 75,
			previousOfFirst: 100,
			medianSeconds: 30,
		});
		expect(third).toMatchObject({
			ofFirst: 20,
			ofPrevious: 80,
			dropped: 10,
			droppedOfPrevious: 20,
			previousOfFirst: 25,
		});
	});

	it("says nothing is a share of no one", () => {
		const [, second] = figuresOf([step(1, 0), step(2, 0)]);
		expect(second).toMatchObject({ ofFirst: 0, ofPrevious: 0, dropped: 0, droppedOfPrevious: 0 });
	});
});

describe("a funnel in the URL", () => {
	it("keeps its steps and window, and drops what doesn't parse", () => {
		expect(v.parse(FunnelSearch, { steps: ["$pageview", "signed_up"], within: "7d" })).toEqual({
			steps: ["$pageview", "signed_up"],
			within: "7d",
		});
		expect(v.parse(FunnelSearch, { steps: "nope", within: "3w" })).toEqual({
			steps: undefined,
			within: undefined,
		});
		expect(v.parse(FunnelSearch, { steps: [""] }).steps).toBeUndefined();
	});

	it("changes, adds and takes out a step", () => {
		expect(withStep(["a", "b"], 2, "c")).toEqual(["a", "b", "c"]);
		expect(withStep(["a", "b"], 0, "z")).toEqual(["z", "b"]);
		expect(withStep(["a", "b"], 0, null)).toEqual(["b"]);
		expect(withStep(["a"], 0, null)).toBeUndefined();
	});
});

describe("a funnel saved as an insight", () => {
	it("asks its steps over the range, within its window", () => {
		expect(funnelQuestion(["$pageview", "signed up"], "7d", "-30d")).toEqual({
			kind: "funnel",
			window: { from: "-30d" },
			steps: [{ event: "$pageview" }, { event: "signed up" }],
			conversion_window: { value: 7, unit: "day" },
		});
	});

	it("opens back into the screen, its range and window kept", () => {
		const saved = { v: 1, ...funnelQuestion(["$pageview", "signed up"], "7d", "-30d") };
		expect(funnelSearchOf(saved)).toEqual({
			steps: ["$pageview", "signed up"],
			within: "7d",
			range: "30d",
		});
		// The default window and range are left out of the URL.
		expect(funnelSearchOf(funnelQuestion(["a", "b"], "14d", "-7d"))).toEqual({
			steps: ["a", "b"],
			range: undefined,
		});
		expect(funnelSearchOf({ kind: "funnel", steps: [{ event: "a" }, { event: "b" }] })).toEqual({
			steps: ["a", "b"],
			range: undefined,
		});
	});

	it("is shown as saved where the screen can't say all of it", () => {
		const saved = funnelQuestion(["a", "b"], "14d", "-7d");
		for (const other of [
			{ ...saved, steps: [{ event: "a" }] },
			{ ...saved, steps: [{ event: "a" }, { action: 3 }] },
			{ ...saved, steps: [{ event: "a", properties: [] }, { event: "b" }] },
			{ ...saved, filters: [{ type: "event", key: "x", operator: "exact", value: "y" }] },
			{ ...saved, breakdowns: [{ type: "event", property: "$browser" }] },
			{ ...saved, conversion_window: { value: 3, unit: "day" } },
			{ ...saved, window: { from: "2026-10-01", to: "2026-10-08" } },
		]) {
			expect(funnelSearchOf(other), JSON.stringify(other)).toBeNull();
		}
	});
});
