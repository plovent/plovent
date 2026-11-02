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
	 * Anonymous visitors, plovent-browser's default, which make no person.
	 */
	plovent: ReadonlyArray<{ low: number; high: number }>;
	/** The same with every visitor identified, each a person kept 12 months. */
	identified: ReadonlyArray<{ low: number; high: number }>;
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

/**
 * Plovent Hosted's beta card, set at
 * every stop: a base a month with events and recordings included, events past them by the
 * million, identified events again by the million, recordings past them by the thousand.
 */
export const HOSTED = {
	base: 49,
	includedEvents: 1000000,
	includedRecordings: 5000,
	eventsPerMillion: 17,
	identifiedPerMillion: 5,
	recordingsPerThousand: 1.5,
} as const;

/** What the deployment's figure assumes. */
export const MODEL = {
	eventsPerNewVisitor: 10,
	eventsPerRequest: 1.72,
	personBytes: 974,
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
			{ low: 6.42, high: 6.42 },
			{ low: 6.43, high: 6.43 },
			{ low: 11.16, high: 11.16 },
			{ low: 16.03, high: 16.03 },
			{ low: 30.28, high: 30.28 },
			{ low: 64.93, high: 64.93 },
			{ low: 131.08, high: 131.08 },
			{ low: 259.91, high: 259.91 },
		],
		identified: [
			{ low: 6.42, high: 6.42 },
			{ low: 6.42, high: 6.42 },
			{ low: 6.43, high: 6.43 },
			{ low: 11.16, high: 11.16 },
			{ low: 16.03, high: 16.03 },
			{ low: 30.28, high: 30.28 },
			{ low: 64.93, high: 64.93 },
			{ low: 131.08, high: 131.08 },
			{ low: 259.91, high: 259.91 },
		],
		posthog: { anonymous: 0, identified: 0, errors: 0 },
		amplitude: { events: 2000000, annual: 0, monthly: 0 },
		mixpanel: { events: 1000000, annual: 0, monthly: 0 },
	},
	{
		events: 1000000,
		plovent: [
			{ low: 6.97, high: 7.1 },
			{ low: 6.97, high: 7.1 },
			{ low: 6.98, high: 7.11 },
			{ low: 11.71, high: 11.84 },
			{ low: 16.58, high: 16.71 },
			{ low: 30.83, high: 30.96 },
			{ low: 65.78, high: 65.91 },
			{ low: 131.63, high: 131.76 },
			{ low: 260.99, high: 261.11 },
		],
		identified: [
			{ low: 6.97, high: 7.1 },
			{ low: 6.97, high: 7.1 },
			{ low: 6.98, high: 7.11 },
			{ low: 11.71, high: 11.84 },
			{ low: 16.58, high: 16.71 },
			{ low: 30.83, high: 30.96 },
			{ low: 65.78, high: 65.91 },
			{ low: 131.63, high: 131.76 },
			{ low: 261.06, high: 261.18 },
		],
		posthog: { anonymous: 0, identified: 0, errors: 0 },
		amplitude: { events: 2000000, annual: 0, monthly: 0 },
		mixpanel: { events: 1000000, annual: 0, monthly: 0 },
	},
	{
		events: 5000000,
		plovent: [
			{ low: 10.52, high: 12.54 },
			{ low: 10.52, high: 12.54 },
			{ low: 10.59, high: 12.61 },
			{ low: 15.32, high: 17.34 },
			{ low: 20.19, high: 22.21 },
			{ low: 34.44, high: 36.46 },
			{ low: 69.99, high: 72.01 },
			{ low: 136.14, high: 138.16 },
			{ low: 267.85, high: 269.87 },
		],
		identified: [
			{ low: 11.02, high: 13.04 },
			{ low: 11.02, high: 13.04 },
			{ low: 11.09, high: 13.11 },
			{ low: 15.82, high: 17.84 },
			{ low: 20.69, high: 22.71 },
			{ low: 34.94, high: 36.96 },
			{ low: 70.49, high: 72.51 },
			{ low: 136.64, high: 138.66 },
			{ low: 268.71, high: 270.73 },
		],
		posthog: { anonymous: 152.9, identified: 560, errors: 0 },
		amplitude: { events: 5000000, annual: 225, monthly: 281 },
		mixpanel: { events: 5000000, annual: 438, monthly: 612.5 },
	},
	{
		events: 10000000,
		plovent: [
			{ low: 15.17, high: 19.56 },
			{ low: 15.23, high: 19.62 },
			{ low: 15.31, high: 19.7 },
			{ low: 20.03, high: 24.42 },
			{ low: 24.91, high: 29.3 },
			{ low: 39.76, high: 44.15 },
			{ low: 75.61, high: 80 },
			{ low: 141.89, high: 146.28 },
			{ low: 276.41, high: 280.8 },
		],
		identified: [
			{ low: 17.02, high: 21.41 },
			{ low: 17.08, high: 21.47 },
			{ low: 17.16, high: 21.55 },
			{ low: 21.88, high: 26.27 },
			{ low: 26.76, high: 31.15 },
			{ low: 41.61, high: 46 },
			{ low: 77.46, high: 81.85 },
			{ low: 144.1, high: 148.5 },
			{ low: 278.98, high: 283.37 },
		],
		posthog: { anonymous: 324.4, identified: 1080, errors: 0 },
		amplitude: { events: 10000000, annual: 576, monthly: 720 },
		mixpanel: { events: 10000000, annual: 840, monthly: 1176 },
	},
	{
		events: 25000000,
		plovent: [
			{ low: 45.83, high: 56.73 },
			{ low: 46.28, high: 57.18 },
			{ low: 46.43, high: 57.34 },
			{ low: 51.69, high: 62.59 },
			{ low: 57.25, high: 68.16 },
			{ low: 72.88, high: 83.79 },
			{ low: 111.36, high: 122.27 },
			{ low: 181.1, high: 192.01 },
			{ low: 316.37, high: 327.28 },
		],
		identified: [
			{ low: 53.33, high: 64.24 },
			{ low: 53.78, high: 64.69 },
			{ low: 53.94, high: 64.84 },
			{ low: 59.2, high: 70.1 },
			{ low: 64.76, high: 75.67 },
			{ low: 80.39, high: 91.29 },
			{ low: 118.87, high: 129.77 },
			{ low: 188.61, high: 199.51 },
			{ low: 323.88, high: 334.79 },
		],
		posthog: { anonymous: 790.9, identified: 2255, errors: 0 },
		amplitude: { events: 25000000, annual: 1610, monthly: 2013 },
		mixpanel: null,
	},
	{
		events: 50000000,
		plovent: [
			{ low: 92.75, high: 114.48 },
			{ low: 92.91, high: 114.63 },
			{ low: 93.36, high: 115.08 },
			{ low: 98.32, high: 120.04 },
			{ low: 104.18, high: 125.91 },
			{ low: 119.81, high: 141.53 },
			{ low: 158.29, high: 180.02 },
			{ low: 228.03, high: 249.75 },
			{ low: 363.45, high: 385.18 },
		],
		identified: [
			{ low: 108.57, high: 130.29 },
			{ low: 108.72, high: 130.44 },
			{ low: 109.17, high: 130.9 },
			{ low: 114.13, high: 135.86 },
			{ low: 119.99, high: 141.72 },
			{ low: 135.62, high: 157.35 },
			{ low: 174.1, high: 195.83 },
			{ low: 243.84, high: 265.57 },
			{ low: 379.27, high: 400.99 },
		],
		posthog: { anonymous: 1528.4, identified: 3892.5, errors: 0 },
		amplitude: { events: 50000000, annual: 3312, monthly: 4140 },
		mixpanel: null,
	},
	{
		events: 100000000,
		plovent: [
			{ low: 199.61, high: 242.97 },
			{ low: 204.27, high: 247.63 },
			{ low: 204.43, high: 247.79 },
			{ low: 209.7, high: 253.07 },
			{ low: 215.3, high: 258.66 },
			{ low: 226.78, high: 270.15 },
			{ low: 269.64, high: 313.01 },
			{ low: 335.48, high: 378.85 },
			{ low: 471.36, high: 514.72 },
		],
		identified: [
			{ low: 257.03, high: 300.4 },
			{ low: 261.69, high: 305.06 },
			{ low: 261.85, high: 305.22 },
			{ low: 267.13, high: 310.49 },
			{ low: 272.72, high: 316.09 },
			{ low: 284.21, high: 327.58 },
			{ low: 327.07, high: 370.44 },
			{ low: 392.91, high: 436.27 },
			{ low: 528.78, high: 572.15 },
		],
		posthog: { anonymous: 2618.4, identified: 5712.5, errors: 0 },
		amplitude: null,
		mixpanel: null,
	},
	{
		events: 250000000,
		plovent: [
			{ low: 532.3, high: 640.61 },
			{ low: 532.46, high: 640.77 },
			{ low: 532.92, high: 641.23 },
			{ low: 537.9, high: 646.21 },
			{ low: 543.79, high: 652.1 },
			{ low: 559.48, high: 667.79 },
			{ low: 598.14, high: 706.45 },
			{ low: 668.18, high: 776.49 },
			{ low: 804.05, high: 912.36 },
		],
		identified: [
			{ low: 750.72, high: 859.03 },
			{ low: 750.88, high: 859.19 },
			{ low: 751.34, high: 859.65 },
			{ low: 756.31, high: 864.62 },
			{ low: 762.21, high: 870.52 },
			{ low: 777.89, high: 886.21 },
			{ low: 816.56, high: 924.87 },
			{ low: 886.59, high: 994.91 },
			{ low: 1022.47, high: 1130.78 },
		],
		posthog: { anonymous: 4868.4, identified: 8517.5, errors: 55.5 },
		amplitude: null,
		mixpanel: null,
	},
];
