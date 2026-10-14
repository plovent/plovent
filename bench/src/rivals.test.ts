import { describe, expect, it } from "vitest";
import { POSTHOG_LIST_USD, posthogAnalyticsUsd } from "./cost.ts";
import { AMPLITUDE_PLUS, MIXPANEL_GROWTH, type Plan, planFor } from "./rivals.ts";

describe("posthogAnalyticsUsd", () => {
	it("gives back PostHog's list at each volume it was read at", () => {
		for (const { events, anonymous, identified } of POSTHOG_LIST_USD) {
			expect(Math.round(posthogAnalyticsUsd(events, false))).toBe(anonymous);
			expect(Math.round(posthogAnalyticsUsd(events, true))).toBe(identified);
		}
	});
});

describe("planFor", () => {
	it("takes the smallest plan that covers the month", () => {
		expect(planFor(10e6, AMPLITUDE_PLUS)?.monthly).toBe(720);
		expect(planFor(10.5e6, AMPLITUDE_PLUS)?.events).toBe(12.5e6);
		expect(planFor(1e6, MIXPANEL_GROWTH)?.monthly).toBe(0);
	});

	it("has no list price past the largest self-serve plan", () => {
		expect(planFor(70e6, AMPLITUDE_PLUS)).not.toBeNull();
		expect(planFor(70e6 + 1, AMPLITUDE_PLUS)).toBeNull();
		expect(planFor(20e6 + 1, MIXPANEL_GROWTH)).toBeNull();
	});
});

const ascending = (plans: readonly Plan[]) =>
	plans.every((plan, i) => {
		const before = plans[i - 1];
		return (
			!before ||
			(plan.events > before.events && plan.monthly > before.monthly && plan.annual > before.annual)
		);
	});

describe("the plans as read", () => {
	it("rise with volume, and a year at a time costs less", () => {
		for (const plans of [AMPLITUDE_PLUS, MIXPANEL_GROWTH]) {
			expect(ascending(plans)).toBe(true);
			expect(plans.every((plan) => plan.annual <= plan.monthly)).toBe(true);
		}
	});

	// The chart on Amplitude's pricing page, a year of Plus by volume.
	it("matches Amplitude's own chart of a year's Plus plan", () => {
		const year = (events: number) =>
			Math.round((planFor(events, AMPLITUDE_PLUS)?.annual ?? 0) * 12);
		expect([3e6, 5e6, 10e6, 12.5e6, 15e6, 17.5e6, 20e6].map(year)).toEqual([
			900, 2700, 6912, 9072, 11232, 13392, 15120,
		]);
	});

	// What Mixpanel's calculator says a year at a time saves, at the steps it shows whole.
	it("matches what Mixpanel's calculator says annual billing saves", () => {
		const saves = (events: number) => {
			const plan = planFor(events, MIXPANEL_GROWTH);
			return plan ? Math.round((plan.monthly - plan.annual) * 12) : null;
		};
		expect([3e6, 4e6, 8e6, 10e6, 15e6, 20e6].map(saves)).toEqual([
			1296, 1728, 3264, 4032, 5904, 7848,
		]);
	});
});
