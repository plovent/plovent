/**
 * Amplitude's and Mixpanel's list prices for product analytics, beside
 * PostHog's (`cost.ts`), as each pricing page sells it: a plan a month for a
 * volume of events, the smallest that covers the month, billed monthly or,
 * for less, a year at a time. Past the largest self-serve plan there is no
 * list price, only a quote, so a month past it has none.
 *
 * Both read on 2026-10-04 from the data each page's calculator draws on:
 *
 * - Amplitude: amplitude.com/pricing's "Plus Plan Pricing Calculator", whose
 *   plans the page embeds (`plus_v4`, by event volume, in cents). Free covers
 *   2M events; Plus goes to 70M; Growth and Enterprise are by quote.
 * - Mixpanel: mixpanel.com/pricing's calculator, whose steps are its Growth
 *   plan's: 1M events free, to 20M a month self-serve; Enterprise is by quote.
 *   Its docs give the rate past a 1M plan, $0.00028 an event, and say larger
 *   plans bring it down (docs.mixpanel.com/docs/pricing).
 *
 * Both price every event alike, identified or not, where PostHog charges more
 * for identified ones (`posthogAnalyticsUsd`).
 */

export interface Plan {
	/** Events a month the plan covers. */
	events: number;
	/** USD a month, billed monthly. */
	monthly: number;
	/** USD a month, billed a year at a time. */
	annual: number;
}

export const AMPLITUDE_PLUS: readonly Plan[] = [
	{ events: 2e6, monthly: 0, annual: 0 },
	{ events: 3e6, monthly: 94, annual: 75 },
	{ events: 5e6, monthly: 281, annual: 225 },
	{ events: 7.5e6, monthly: 495, annual: 396 },
	{ events: 10e6, monthly: 720, annual: 576 },
	{ events: 12.5e6, monthly: 945, annual: 756 },
	{ events: 15e6, monthly: 1170, annual: 936 },
	{ events: 17.5e6, monthly: 1395, annual: 1116 },
	{ events: 20e6, monthly: 1575, annual: 1260 },
	{ events: 25e6, monthly: 2013, annual: 1610 },
	{ events: 30e6, monthly: 2450, annual: 1960 },
	{ events: 35e6, monthly: 2888, annual: 2310 },
	{ events: 40e6, monthly: 3325, annual: 2660 },
	{ events: 45e6, monthly: 3763, annual: 3010 },
	{ events: 50e6, monthly: 4140, annual: 3312 },
	{ events: 60e6, monthly: 5003, annual: 4002 },
	{ events: 70e6, monthly: 5865, annual: 4692 },
];

/** The calculator's counters show the annual plan to the cent where it is not whole. */
export const MIXPANEL_GROWTH: readonly Plan[] = [
	{ events: 1e6, monthly: 0, annual: 0 },
	{ events: 1.5e6, monthly: 140, annual: 100 },
	{ events: 2e6, monthly: 258.72, annual: 185 },
	{ events: 3e6, monthly: 378, annual: 270 },
	{ events: 4e6, monthly: 504, annual: 360 },
	{ events: 5e6, monthly: 612.5, annual: 438 },
	{ events: 6.5e6, monthly: 784.88, annual: 561 },
	{ events: 8e6, monthly: 952, annual: 680 },
	{ events: 10e6, monthly: 1176, annual: 840 },
	{ events: 12.5e6, monthly: 1465.63, annual: 1047 },
	{ events: 15e6, monthly: 1722, annual: 1230 },
	{ events: 17.5e6, monthly: 2002.88, annual: 1431 },
	{ events: 20e6, monthly: 2289, annual: 1635 },
];

/** The smallest plan that covers `events` a month, or null past the largest: by quote. */
export function planFor(events: number, plans: readonly Plan[]): Plan | null {
	return plans.find((plan) => plan.events >= events) ?? null;
}

/**
 * Session replay on each plan, as their pricing pages and docs said on
 * 2026-10-23. Amplitude Plus includes 10,000 sessions a month and sells no
 * more: past them, capture stops until the month resets, and the replay add-on
 * is Growth's and Enterprise's, by quote (amplitude.com/pricing,
 * amplitude.com/docs/session-replay). Mixpanel Growth includes 20,000 and sells
 * up to 500,000 through its "Session Replay Add-On", whose price only its
 * signed-in plan builder shows; past that, Enterprise by quote
 * (mixpanel.com/pricing/, docs.mixpanel.com/docs/session-replay). Neither prices
 * error tracking apart: errors show inside replay.
 */
export const REPLAY = {
	amplitude: { included: 10_000 },
	mixpanel: { included: 20_000, addOnUpTo: 500_000 },
} as const;
