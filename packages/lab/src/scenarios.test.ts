import { describe, expect, it } from "vitest";
import {
	BROWSER_MIX,
	type Plan,
	rowsOf,
	SCENARIOS,
	SUITE_SCENARIOS,
	scenarioOf,
	visitorOf,
} from "./scenarios.ts";
import { shapeOf } from "./plan.ts";

const START = Date.parse("2026-10-29T12:00:00Z");
const plan = (scenario: string, n: number): Plan =>
	scenarioOf(scenario).plan(visitorOf("run", 7, "a", scenario, n), START);

/** Every distinct event of a plan, by uuid, as first sent. */
function distinct(one: Plan) {
	const seen = new Map<string, Record<string, unknown>>();
	for (const send of one.sends) {
		for (const event of send.events) {
			if (!seen.has(event.uuid as string)) seen.set(event.uuid as string, event.properties ?? {});
		}
	}
	return seen;
}

describe("the scenarios", () => {
	for (const scenario of SCENARIOS) {
		describe(scenario.id, () => {
			const plans = Array.from({ length: 200 }, (_, n) => plan(scenario.id, n));

			it("makes each event once, numbered in order, every event sent", () => {
				for (const one of plans) {
					const events = distinct(one);
					expect(events.size).toBe(one.made);
					expect(
						[...events.values()].map((p) => p.lab_seq).sort((a, b) => Number(a) - Number(b)),
					).toEqual(Array.from({ length: one.made }, (_, i) => i));
					expect(one.sends.reduce((n, send) => n + send.newEvents, 0)).toBe(one.made);
				}
			});

			it("labels every event with the run, arm, scenario and visitor", () => {
				const [properties] = distinct(plans[0] as Plan).values();
				expect(properties).toMatchObject({
					lab_run: "run",
					lab_arm: "a",
					lab_scenario: scenario.id,
					lab_visitor: `run-a-${scenario.id}-0`,
				});
				expect(typeof properties?.lab_sent_at).toBe("string");
			});

			it("averages about the events it is sized by", () => {
				const mean = plans.reduce((n, one) => n + one.made, 0) / plans.length;
				expect(mean / scenario.meanEvents).toBeGreaterThan(0.7);
				expect(mean / scenario.meanEvents).toBeLessThan(1.3);
			});

			it("plans the same visit every time from its seed", () => {
				const again = plan(scenario.id, 3);
				expect(again.sends.map((send) => send.events.map((event) => event.uuid))).toEqual(
					(plans[3] as Plan).sends.map((send) => send.events.map((event) => event.uuid)),
				);
			});
		});
	}

	it("closes a bounce page saying which batch to send again if it is still in flight", () => {
		const closing = Array.from({ length: 50 }, (_, n) => plan("browser-bounce", n)).flatMap((one) =>
			one.sends.filter((send) => send.resendIfInFlight !== undefined),
		);
		expect(closing.length).toBeGreaterThan(10);
		for (const send of closing) expect(send.events.at(-1)?.event).toBe("$pageleave");
	});

	it("batches a browser at 20 events, over Capture V1", () => {
		for (const send of plan("browser-spa", 1).sends) {
			expect(send.transport).toBe("v1");
			expect(send.events.length).toBeLessThanOrEqual(21);
		}
	});

	it("sends an app's saved queue again after a restart, minutes later", () => {
		const one = plan("app-restart", 2);
		const resend = one.sends.find((send) => send.kind === "resend");
		const lost = one.sends.at(-2);
		expect(resend?.events.slice(0, -1).map((event) => event.uuid)).toEqual(
			lost?.events.map((event) => event.uuid),
		);
		expect((resend?.at ?? 0) - (lost?.at ?? 0)).toBeGreaterThanOrEqual(60_000);
	});

	it("sends an offline app's queue in batches of at most 50 once it is back", () => {
		const sends = plan("app-offline", 4).sends;
		for (const send of sends) expect(send.events.length).toBeLessThanOrEqual(50);
		expect(sends.every((send) => send.transport === "v0")).toBe(true);
	});

	it("dates a skewed app's events by its wrong clock", () => {
		const [event] = plan("app-skew", 5).sends[0]?.events ?? [];
		const skew =
			Date.parse(event?.timestamp as string) - Date.parse(event?.properties?.lab_sent_at as string);
		expect(Math.abs(skew)).toBeGreaterThanOrEqual(120_000);
	});

	it("sends cookieless visits under the sentinel, and those who consent under their own id after", () => {
		const plans = Array.from({ length: 30 }, (_, n) => plan("browser-cookieless", n));
		const first = plans[0]?.sends[0]?.events[0];
		expect(first?.distinct_id).toBe("$posthog_cookieless");
		expect(first?.properties?.$cookieless_mode).toBe(true);
		const consented = plans.find((one) =>
			one.sends.some((send) => send.events.some((e) => e.event === "$opt_in")),
		);
		const after = consented?.sends.at(-1)?.events[0];
		expect(after?.distinct_id).toMatch(/^run-a-browser-cookieless-/);
		expect(after?.properties?.$cookieless_mode).toBeUndefined();
	});

	it("sends a server SDK's 100 events under the service's one distinct id", () => {
		const a = plan("server-sdk", 0);
		const b = plan("server-sdk", 1);
		expect(a.sends[0]?.events).toHaveLength(100);
		expect(a.sends[0]?.events[0]?.distinct_id).toBe(b.sends[0]?.events[0]?.distinct_id);
	});

	it("carries stack frames on an error storm's exceptions", () => {
		const exceptions = plan("browser-errors", 0).sends.flatMap((send) =>
			send.events.filter((event) => event.event === "$exception"),
		);
		expect(exceptions.length).toBeGreaterThan(0);
		expect(exceptions[0]?.properties?.$exception_list).toEqual([
			expect.objectContaining({
				stacktrace: expect.objectContaining({ frames: expect.any(Array) }),
			}),
		]);
	});

	it("sends each of a late-retry visit's batches again unchanged, 1, 5 and 15 minutes after its first answer", () => {
		const one = plan("late-retry", 3);
		const firsts = one.sends.filter((send) => send.kind === "first");
		expect(firsts.length).toBeGreaterThan(0);
		for (const [index, first] of firsts.entries()) {
			const again = one.sends.filter((send) => send.afterAnswer === index);
			expect(again.map((send) => [send.kind, send.at])).toEqual([
				["resend-1m", 60_000],
				["resend-5m", 300_000],
				["resend-15m", 900_000],
			]);
			for (const send of again) {
				expect(send.events.map((event) => event.uuid)).toEqual(
					first.events.map((event) => event.uuid),
				);
				expect(send.newEvents).toBe(0);
				expect(send.retries).toBe(false);
			}
		}
		// Closed as the new SDK closes a page: no teardown resend.
		expect(one.sends.some((send) => send.resendIfInFlight !== undefined)).toBe(false);
	});

	it("mixes every browser scenario but the spike in a soak, each event saying which", () => {
		const plans = Array.from({ length: 400 }, (_, n) => plan("browser-mix", n));
		const kinds = new Map<string, number>();
		for (const one of plans) {
			const [first] = one.sends[0]?.events ?? [];
			expect(first?.properties?.lab_scenario).toBe("browser-mix");
			const mix = first?.properties?.lab_mix as string;
			kinds.set(mix, (kinds.get(mix) ?? 0) + 1);
		}
		expect([...kinds.keys()].sort()).toEqual(BROWSER_MIX.map((one) => one.id).sort());
		expect(kinds.has("browser-spike")).toBe(false);
		// About its share: bounce a third.
		expect((kinds.get("browser-bounce") ?? 0) / 400).toBeGreaterThan(0.25);
	});

	it("counts the rows a visit should make: not its $$heatmap points, and its cookieless events apart", () => {
		const spa = plan("browser-spa", 0);
		const heatmaps = new Set(
			spa.sends.flatMap((send) =>
				send.events.filter((e) => e.event === "$$heatmap").map((e) => e.uuid),
			),
		);
		expect(heatmaps.size).toBeGreaterThan(0);
		expect(rowsOf(spa)).toEqual({ expected: spa.made - heatmaps.size, cookieless: 0 });
		const cookieless = plan("browser-cookieless", 1);
		expect(rowsOf(cookieless).cookieless).toBeGreaterThan(0);
		expect(rowsOf(cookieless).expected).toBe(cookieless.made);
	});

	it("leaves the soak's mix out of the suite", () => {
		expect(SUITE_SCENARIOS).toHaveLength(12);
		expect(SUITE_SCENARIOS).not.toContain("browser-mix");
		expect(SUITE_SCENARIOS).toContain("late-retry");
		expect(SUITE_SCENARIOS).not.toContain("browser-arrivals");
	});

	it("sends a launch's arrivals an event a request, all within seconds", () => {
		const shape = shapeOf("browser-arrivals", 100);
		expect(shape.eventsPerRequest).toBe(1);
		expect(shape.requestsPerEvent).toBe(1);
		expect(shape.heldSeconds).toBeLessThan(10);
		expect(scenarioOf("browser-arrivals").meanEvents).toBeCloseTo(
			Array.from({ length: 300 }, (_, n) => plan("browser-arrivals", n).made).reduce(
				(sum, made) => sum + made,
				0,
			) / 300,
			0,
		);
	});
});
