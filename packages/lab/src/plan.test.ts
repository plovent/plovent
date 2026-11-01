import { describe, expect, it } from "vitest";
import { ALL_ARMS, runConfigOf } from "./config.ts";
import { MAX_HELD_EVENTS } from "./driver.ts";
import { latencyFromSummary, MEASURED_LATENCY_MS, planLoad, shapeOf } from "./plan.ts";
import { SUITE_SCENARIOS } from "./scenarios.ts";

describe("a run's load objects", () => {
	it("follow from its requests, its answer time and the events it holds", () => {
		const stages = [{ name: "peak", eventsPerSecond: 2_000, share: 1 }];
		const plan = planLoad({
			scenarios: ["browser-bounce"],
			stages,
			regions: ["wnam"],
			eventsPerCell: 250_000,
		});
		const latency = MEASURED_LATENCY_MS["browser-bounce"] as number;
		const shape = shapeOf("browser-bounce", latency);
		const peak = plan.needs[0];
		expect(peak?.latencyMs).toBe(latency);
		expect(peak?.objects).toBe(
			Math.ceil((2_000 * shape.requestsPerEvent * (latency / 1000)) / (6 * 0.5)),
		);
		expect(peak?.limitedBy).toBe("connections");
	});

	it("counts every resend a late-retry batch makes, and sizes long visits by what they hold", () => {
		const late = shapeOf("late-retry", 400);
		const bounce = shapeOf("browser-bounce", 400);
		// Each batch four times.
		expect(late.requestsPerEvent / bounce.requestsPerEvent).toBeGreaterThan(3);
		// Held 15 minutes and more.
		expect(late.heldSeconds).toBeGreaterThan(900);
		const spa = planLoad({
			scenarios: ["browser-spa"],
			stages: [{ name: "peak", eventsPerSecond: 2_000, share: 1 }],
			regions: ["wnam"],
			// Long enough that its eight-minute visits pile up.
			arms: 9,
			eventsPerCell: 250_000,
		});
		expect(spa.needs[0]?.limitedBy).toBe("memory");
		expect(spa.needs[0]?.heldEventsPerObject).toBeLessThanOrEqual(MAX_HELD_EVENTS / 2);
	});

	it("sizes a scenario the same alone as in the suite", () => {
		const base = {
			stages: [
				{ name: "peak", eventsPerSecond: 2_000, share: 0.8 },
				{ name: "spike", eventsPerSecond: 20_000, share: 0.2 },
			],
			regions: ["wnam", "enam", "weur", "apac"],
			arms: 9,
			eventsPerCell: 250_000,
		};
		const suite = planLoad({ ...base, scenarios: [...SUITE_SCENARIOS] });
		const rerun = planLoad({ ...base, scenarios: ["browser-errors", "late-retry"] });
		for (const need of rerun.needs) {
			const same = suite.needs.find(
				(one) => one.scenario === need.scenario && one.stage === need.stage,
			);
			expect([need.needs, need.objects, need.durationMs]).toEqual([
				same?.needs,
				same?.objects,
				same?.durationMs,
			]);
		}
	});

	it("sizes by a past run's answer times where given", () => {
		const stages = [{ name: "peak", eventsPerSecond: 2_000, share: 1 }];
		const slow = planLoad({
			scenarios: ["browser-errors"],
			stages,
			regions: ["wnam"],
			latencyByScenario: latencyFromSummary({
				cells: [{ scenario: "browser-errors", latency: { first: { sum: 4_000, n: 1 } } }],
			}),
		});
		const usual = planLoad({ scenarios: ["browser-errors"], stages, regions: ["wnam"] });
		expect(slow.needs[0]?.latencyMs).toBe(4_000);
		expect(slow.needs[0]?.objects).toBeGreaterThan(usual.needs[0]?.objects ?? 0);
	});

	it("needs fewer for a server SDK, whose requests carry 100 events", () => {
		const stages = [{ name: "peak", eventsPerSecond: 2_000, share: 1 }];
		const server = planLoad({ scenarios: ["server-sdk"], stages, regions: ["wnam"] });
		const browser = planLoad({ scenarios: ["browser-bounce"], stages, regions: ["wnam"] });
		expect(server.objects).toBeLessThan(browser.objects / 10);
	});

	it("is held to its most, saying so", () => {
		const plan = planLoad({
			scenarios: ["browser-spike"],
			stages: [{ name: "spike", eventsPerSecond: 20_000, share: 1 }],
			regions: ["wnam"],
			maxObjects: 50,
		});
		expect(plan.objects).toBe(50);
		expect(plan.limitedTo).toBe(50);
	});

	it("fills a run's config from it, connections never past 6", () => {
		const config = runConfigOf({
			target: "https://lab.example.test",
			token: "phc_lab",
			scenarios: ["browser-bounce"],
			concurrency: 64,
		});
		expect(config.concurrency).toBe(6);
		expect(config.workersPerRegion).toBe(config.plan?.perRegion);
		const given = runConfigOf({ target: "t", token: "p", workersPerRegion: 3 });
		expect(given.workersPerRegion).toBe(3);
		expect(given.plan).toBeUndefined();
	});

	it("runs stages one after another, each for as long as its events take at what it reaches", () => {
		const plan = planLoad({
			scenarios: ["browser-bounce", "server-sdk"],
			stages: [
				{ name: "peak", eventsPerSecond: 2_000, share: 0.8 },
				{ name: "spike", eventsPerSecond: 20_000, share: 0.2 },
			],
			regions: ["wnam", "enam", "weur", "apac"],
			arms: 8,
			eventsPerCell: 250_000,
		});
		let at = 0;
		for (const stage of plan.needs) {
			expect(stage.startOffsetMs).toBe(at);
			at += stage.durationMs;
		}
		expect(plan.durationMs).toBe(at);
		// 8 arms x 250,000 x 80% at 2,000 a second: about 800 s.
		expect(plan.needs[0]?.durationMs).toBeGreaterThan(700_000);
		expect(plan.needs[0]?.durationMs).toBeLessThan(900_000);
	});

	it("says what a stage held short of its objects reaches", () => {
		const plan = planLoad({
			scenarios: ["browser-spike"],
			stages: [{ name: "spike", eventsPerSecond: 20_000, share: 1 }],
			regions: ["wnam"],
			maxObjects: 100,
		});
		expect(plan.needs[0]?.reachesPerSecond).toBeLessThan(200_000);
		expect(plan.needs[0]?.reachesPerSecond).toBeGreaterThan(0);
	});

	it("starts each stage's objects where the last stage's ended, round the run's", () => {
		const plan = planLoad({
			scenarios: ["browser-bounce", "browser-errors"],
			stages: [{ name: "peak", eventsPerSecond: 2_000, share: 1 }],
			regions: ["wnam"],
			arms: 9,
			eventsPerCell: 250_000,
		});
		const [first, second] = plan.needs;
		expect(first?.offset).toBe(0);
		expect(second?.offset).toBe((first?.objects ?? 0) % plan.objects);
	});

	it("runs every arm, i among them", () => {
		expect(ALL_ARMS).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
	});
});
