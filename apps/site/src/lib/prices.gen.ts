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
 * Plovent Hosted's beta card: a base a month with events and recordings included, events past them by the
 * million, identified events again by the million, recordings past them by the thousand.
 */
export const HOSTED = {
	base: 79,
	includedEvents: 1000000,
	includedRecordings: 5000,
	eventsPerMillion: 14,
	identifiedPerMillion: 5,
	recordingsPerThousand: 1.75,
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
			{ low: 6.42, high: 6.46 },
			{ low: 6.49, high: 6.53 },
			{ low: 6.75, high: 6.79 },
			{ low: 12.29, high: 12.33 },
			{ low: 18.91, high: 18.95 },
			{ low: 36.82, high: 36.86 },
			{ low: 82.1, high: 82.14 },
			{ low: 166.05, high: 166.09 },
			{ low: 333.25, high: 333.29 },
		],
		identified: [
			{ low: 6.42, high: 6.46 },
			{ low: 6.49, high: 6.53 },
			{ low: 6.75, high: 6.79 },
			{ low: 12.29, high: 12.33 },
			{ low: 18.91, high: 18.95 },
			{ low: 36.82, high: 36.86 },
			{ low: 82.1, high: 82.14 },
			{ low: 166.05, high: 166.09 },
			{ low: 333.26, high: 333.29 },
		],
		posthog: { anonymous: 0, identified: 0, errors: 0 },
		amplitude: { events: 2000000, annual: 0, monthly: 0 },
		mixpanel: { events: 1000000, annual: 0, monthly: 0 },
	},
	{
		events: 1000000,
		plovent: [
			{ low: 6.97, high: 7.2 },
			{ low: 7.06, high: 7.29 },
			{ low: 7.3, high: 7.53 },
			{ low: 12.9, high: 13.13 },
			{ low: 19.52, high: 19.75 },
			{ low: 37.41, high: 37.63 },
			{ low: 83.01, high: 83.24 },
			{ low: 166.64, high: 166.86 },
			{ low: 334.37, high: 334.59 },
		],
		identified: [
			{ low: 6.97, high: 7.2 },
			{ low: 7.06, high: 7.29 },
			{ low: 7.3, high: 7.53 },
			{ low: 12.9, high: 13.13 },
			{ low: 19.67, high: 19.9 },
			{ low: 37.41, high: 37.63 },
			{ low: 83.01, high: 83.24 },
			{ low: 166.79, high: 167.01 },
			{ low: 334.44, high: 334.67 },
		],
		posthog: { anonymous: 0, identified: 0, errors: 0 },
		amplitude: { events: 2000000, annual: 0, monthly: 0 },
		mixpanel: { events: 1000000, annual: 0, monthly: 0 },
	},
	{
		events: 5000000,
		plovent: [
			{ low: 10.52, high: 12.94 },
			{ low: 10.67, high: 13.09 },
			{ low: 10.97, high: 13.39 },
			{ low: 16.88, high: 19.3 },
			{ low: 23.51, high: 25.94 },
			{ low: 41.25, high: 43.68 },
			{ low: 87.6, high: 90.03 },
			{ low: 171.53, high: 173.96 },
			{ low: 341.47, high: 343.89 },
		],
		identified: [
			{ low: 11.02, high: 13.44 },
			{ low: 11.17, high: 13.59 },
			{ low: 11.47, high: 13.89 },
			{ low: 17.23, high: 19.65 },
			{ low: 23.86, high: 26.29 },
			{ low: 41.6, high: 44.03 },
			{ low: 87.95, high: 90.38 },
			{ low: 171.91, high: 174.33 },
			{ low: 342.33, high: 344.75 },
		],
		posthog: { anonymous: 152.9, identified: 560, errors: 0 },
		amplitude: { events: 5000000, annual: 225, monthly: 281 },
		mixpanel: { events: 5000000, annual: 438, monthly: 612.5 },
	},
	{
		events: 10000000,
		plovent: [
			{ low: 15.23, high: 20.38 },
			{ low: 15.57, high: 20.72 },
			{ low: 16.01, high: 21.16 },
			{ low: 21.77, high: 26.92 },
			{ low: 28.55, high: 33.71 },
			{ low: 46.91, high: 52.06 },
			{ low: 93.39, high: 98.55 },
			{ low: 178.59, high: 183.74 },
			{ low: 350.42, high: 355.58 },
		],
		identified: [
			{ low: 17.08, high: 22.23 },
			{ low: 17.42, high: 22.57 },
			{ low: 17.86, high: 23.01 },
			{ low: 23.62, high: 28.77 },
			{ low: 30.25, high: 35.41 },
			{ low: 48.61, high: 53.76 },
			{ low: 95.24, high: 100.4 },
			{ low: 181.02, high: 186.17 },
			{ low: 353, high: 358.15 },
		],
		posthog: { anonymous: 324.4, identified: 1080, errors: 0 },
		amplitude: { events: 10000000, annual: 576, monthly: 720 },
		mixpanel: { events: 10000000, annual: 840, monthly: 1176 },
	},
	{
		events: 25000000,
		plovent: [
			{ low: 46.03, high: 58.8 },
			{ low: 46.83, high: 59.6 },
			{ low: 47.36, high: 60.13 },
			{ low: 53.7, high: 66.47 },
			{ low: 61.1, high: 73.87 },
			{ low: 80.54, high: 93.31 },
			{ low: 130.12, high: 142.89 },
			{ low: 218.43, high: 231.2 },
			{ low: 390.97, high: 403.74 },
		],
		identified: [
			{ low: 53.54, high: 66.31 },
			{ low: 54.33, high: 67.1 },
			{ low: 54.86, high: 67.63 },
			{ low: 61.2, high: 73.97 },
			{ low: 68.61, high: 81.38 },
			{ low: 88.05, high: 100.82 },
			{ low: 137.63, high: 150.4 },
			{ low: 225.93, high: 238.7 },
			{ low: 398.48, high: 411.25 },
		],
		posthog: { anonymous: 790.9, identified: 2255, errors: 0 },
		amplitude: { events: 25000000, annual: 1610, monthly: 2013 },
		mixpanel: null,
	},
	{
		events: 50000000,
		plovent: [
			{ low: 93.2, high: 118.65 },
			{ low: 93.69, high: 119.15 },
			{ low: 94.52, high: 119.98 },
			{ low: 100.56, high: 126.02 },
			{ low: 108.27, high: 133.72 },
			{ low: 127.71, high: 153.16 },
			{ low: 177.29, high: 202.74 },
			{ low: 265.59, high: 291.05 },
			{ low: 438.95, high: 464.4 },
		],
		identified: [
			{ low: 109.01, high: 134.46 },
			{ low: 109.51, high: 134.96 },
			{ low: 110.34, high: 135.79 },
			{ low: 116.38, high: 141.83 },
			{ low: 124.08, high: 149.53 },
			{ low: 143.52, high: 168.97 },
			{ low: 193.1, high: 218.55 },
			{ low: 281.41, high: 306.86 },
			{ low: 454.76, high: 480.21 },
		],
		posthog: { anonymous: 1528.4, identified: 3892.5, errors: 0 },
		amplitude: { events: 50000000, annual: 3312, monthly: 4140 },
		mixpanel: null,
	},
	{
		events: 100000000,
		plovent: [
			{ low: 200.53, high: 251.35 },
			{ low: 205.55, high: 256.38 },
			{ low: 206.07, high: 256.9 },
			{ low: 212.46, high: 263.28 },
			{ low: 219.89, high: 270.71 },
			{ low: 235.22, high: 286.05 },
			{ low: 289.28, high: 340.1 },
			{ low: 373.85, high: 424.68 },
			{ low: 547.33, high: 598.15 },
		],
		identified: [
			{ low: 257.96, high: 308.78 },
			{ low: 263.13, high: 313.95 },
			{ low: 263.65, high: 314.47 },
			{ low: 270.04, high: 320.86 },
			{ low: 277.47, high: 328.29 },
			{ low: 292.65, high: 343.47 },
			{ low: 346.86, high: 397.68 },
			{ low: 431.43, high: 482.25 },
			{ low: 604.76, high: 655.58 },
		],
		posthog: { anonymous: 2618.4, identified: 5712.5, errors: 0 },
		amplitude: null,
		mixpanel: null,
	},
	{
		events: 250000000,
		plovent: [
			{ low: 534.66, high: 661.61 },
			{ low: 535.2, high: 662.15 },
			{ low: 536.02, high: 662.97 },
			{ low: 542.11, high: 669.06 },
			{ low: 549.84, high: 676.79 },
			{ low: 569.35, high: 696.3 },
			{ low: 619.23, high: 746.18 },
			{ low: 707.98, high: 834.93 },
			{ low: 881.45, high: 1008.41 },
		],
		identified: [
			{ low: 753.07, high: 880.02 },
			{ low: 753.61, high: 880.57 },
			{ low: 754.44, high: 881.39 },
			{ low: 760.52, high: 887.47 },
			{ low: 768.26, high: 895.21 },
			{ low: 787.77, high: 914.72 },
			{ low: 837.64, high: 964.6 },
			{ low: 926.4, high: 1053.35 },
			{ low: 1099.87, high: 1226.82 },
		],
		posthog: { anonymous: 4868.4, identified: 8517.5, errors: 55.5 },
		amplitude: null,
		mixpanel: null,
	},
];
