// Written by bench/src/site-prices.ts (pnpm bench:prices): re-run it rather than editing this file.
// Cloudflare's prices as packages/schema/src/pricing.ts checked them (2026-09-17, 2026-10-03);
// rivals' list prices as read on the dates in READ.

/** A rival's plan: the smallest that covers the month, USD a month billed yearly and monthly. */
export interface Plan {
	events: number;
	annual: number;
	monthly: number;
}

export interface Stop {
	/** Events a month. */
	events: number;
	/**
	 * The deployment's month on Cloudflare at each of RECORDINGS: ingest, storage, questions
	 * over 7-day windows at the low end and 90-day ones at the high, the
	 * recordings, one exception in 1000 events, and ten alerts.
	 */
	plovent: ReadonlyArray<{ low: number; high: number }>;
	/** PostHog's list prices: product analytics, every event anonymous or every one identified, and error tracking. */
	posthog: { anonymous: number; identified: number; errors: number };
	/** Amplitude Plus; null past its largest plan, sold by quote. */
	amplitude: Plan | null;
	/** Mixpanel Growth; null past its largest plan, sold by quote. */
	mixpanel: Plan | null;
}

/** When each rival's list price was read. */
export const READ = {
	posthog: "2026-10-23",
	amplitude: "2026-10-23",
	mixpanel: "2026-10-23",
	heap: "2026-10-23",
} as const;

/** The calculator's stops in session recordings a month. */
export const RECORDINGS = [0, 5000, 10000, 25000, 50000, 100000, 250000, 500000, 1000000] as const;

/** Session replay on Amplitude Plus and Mixpanel Growth: what each includes, and how far Mixpanel's add-on goes, its price unpublished. */
export const REPLAY = {
	amplitude: { included: 10000 },
	mixpanel: { included: 20000, addOnUpTo: 500000 },
} as const;

/** How many more products more.gen.ts lists: said on the button that loads it. */
export const MORE_COUNT = 15;

/** PostHog's session replay list price at each of RECORDINGS. */
export const POSTHOG_REPLAY = [0, 0, 25, 85, 172.5, 272.5, 542.5, 967.5, 1717.5] as const;

/** What the deployment's figure assumes. */
export const MODEL = {
	exceptionsPerEvent: 0.001,
	questions: 22000,
	windows: [7, 90],
	monthsKept: 12,
	plan: 5,
} as const;

/** The largest self-serve plan each sells, in events a month; past it, a quote. */
export const LARGEST = { amplitude: 70000000, mixpanel: 20000000 } as const;

/** What each gives free a month, in events; Heap's in sessions, which it prices by. */
export const FREE = {
	posthog: 1000000,
	amplitude: 2000000,
	mixpanel: 1000000,
	heapSessions: 10000,
} as const;

export const STOPS: readonly Stop[] = [
	{
		events: 100000,
		plovent: [
			{ low: 6.42, high: 6.42 },
			{ low: 10.92, high: 10.92 },
			{ low: 10.93, high: 10.93 },
			{ low: 15.66, high: 15.66 },
			{ low: 20.53, high: 20.53 },
			{ low: 30.28, high: 30.28 },
			{ low: 69.3, high: 69.3 },
			{ low: 130.8, high: 130.8 },
			{ low: 258.3, high: 258.3 },
		],
		posthog: { anonymous: 0, identified: 0, errors: 0 },
		amplitude: { events: 2000000, annual: 0, monthly: 0 },
		mixpanel: { events: 1000000, annual: 0, monthly: 0 },
	},
	{
		events: 1000000,
		plovent: [
			{ low: 6.42, high: 6.55 },
			{ low: 10.92, high: 11.05 },
			{ low: 10.93, high: 11.06 },
			{ low: 15.66, high: 15.79 },
			{ low: 20.53, high: 20.66 },
			{ low: 30.28, high: 30.41 },
			{ low: 69.33, high: 69.45 },
			{ low: 130.83, high: 130.95 },
			{ low: 258.33, high: 258.45 },
		],
		posthog: { anonymous: 0, identified: 0, errors: 0 },
		amplitude: { events: 2000000, annual: 0, monthly: 0 },
		mixpanel: { events: 1000000, annual: 0, monthly: 0 },
	},
	{
		events: 5000000,
		plovent: [
			{ low: 6.42, high: 8.44 },
			{ low: 10.92, high: 12.94 },
			{ low: 10.99, high: 13.01 },
			{ low: 15.72, high: 17.74 },
			{ low: 20.59, high: 22.61 },
			{ low: 30.34, high: 32.36 },
			{ low: 69.51, high: 71.52 },
			{ low: 131.01, high: 133.02 },
			{ low: 258.51, high: 260.52 },
		],
		posthog: { anonymous: 152.9, identified: 560, errors: 0 },
		amplitude: { events: 5000000, annual: 225, monthly: 281 },
		mixpanel: { events: 5000000, annual: 438, monthly: 612.5 },
	},
	{
		events: 10000000,
		plovent: [
			{ low: 6.57, high: 10.96 },
			{ low: 11.13, high: 15.52 },
			{ low: 11.21, high: 15.6 },
			{ low: 15.93, high: 20.32 },
			{ low: 20.81, high: 25.2 },
			{ low: 30.56, high: 34.95 },
			{ low: 69.87, high: 74.26 },
			{ low: 131.37, high: 135.76 },
			{ low: 258.87, high: 263.26 },
		],
		posthog: { anonymous: 324.4, identified: 1080, errors: 0 },
		amplitude: { events: 10000000, annual: 576, monthly: 720 },
		mixpanel: { events: 10000000, annual: 840, monthly: 1176 },
	},
	{
		events: 25000000,
		plovent: [
			{ low: 7.78, high: 18.68 },
			{ low: 12.35, high: 23.25 },
			{ low: 12.43, high: 23.33 },
			{ low: 17.15, high: 28.05 },
			{ low: 22.03, high: 32.93 },
			{ low: 31.78, high: 42.68 },
			{ low: 71.54, high: 82.44 },
			{ low: 133.16, high: 144.06 },
			{ low: 261.66, high: 272.56 },
		],
		posthog: { anonymous: 790.9, identified: 2255, errors: 0 },
		amplitude: { events: 25000000, annual: 1610, monthly: 2013 },
		mixpanel: null,
	},
	{
		events: 50000000,
		plovent: [
			{ low: 12.92, high: 34.64 },
			{ low: 17.51, high: 39.22 },
			{ low: 17.59, high: 39.31 },
			{ low: 22.35, high: 44.06 },
			{ low: 27.27, high: 48.99 },
			{ low: 37.13, high: 58.85 },
			{ low: 77.93, high: 99.65 },
			{ low: 139.93, high: 161.65 },
			{ low: 268.43, high: 290.15 },
		],
		posthog: { anonymous: 1528.4, identified: 3892.5, errors: 0 },
		amplitude: { events: 50000000, annual: 3312, monthly: 4140 },
		mixpanel: null,
	},
	{
		events: 100000000,
		plovent: [
			{ low: 24.99, high: 68.34 },
			{ low: 29.65, high: 73 },
			{ low: 29.81, high: 73.16 },
			{ low: 34.79, high: 78.14 },
			{ low: 40.09, high: 83.44 },
			{ low: 50.69, high: 94.04 },
			{ low: 91.49, high: 134.84 },
			{ low: 153.49, high: 196.84 },
			{ low: 281.99, high: 325.34 },
		],
		posthog: { anonymous: 2618.4, identified: 5712.5, errors: 0 },
		amplitude: null,
		mixpanel: null,
	},
	{
		events: 250000000,
		plovent: [
			{ low: 65.99, high: 174.26 },
			{ low: 70.65, high: 178.92 },
			{ low: 70.81, high: 179.08 },
			{ low: 75.79, high: 184.06 },
			{ low: 81.09, high: 189.36 },
			{ low: 91.69, high: 199.96 },
			{ low: 132.49, high: 240.76 },
			{ low: 194.49, high: 302.76 },
			{ low: 322.99, high: 431.26 },
		],
		posthog: { anonymous: 4868.4, identified: 8517.5, errors: 55.5 },
		amplitude: null,
		mixpanel: null,
	},
];
