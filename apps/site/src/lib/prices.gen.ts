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
	base: 59,
	includedEvents: 1000000,
	includedRecordings: 5000,
	eventsPerMillion: 19,
	identifiedPerMillion: 6,
	recordingsPerThousand: 2.25,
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
			{ low: 6.48, high: 6.52 },
			{ low: 6.69, high: 6.73 },
			{ low: 12.09, high: 12.13 },
			{ low: 18.47, high: 18.51 },
			{ low: 35.9, high: 35.94 },
			{ low: 79.77, high: 79.81 },
			{ low: 161.35, high: 161.39 },
			{ low: 323.83, high: 323.87 },
		],
		identified: [
			{ low: 6.42, high: 6.46 },
			{ low: 6.48, high: 6.52 },
			{ low: 6.69, high: 6.73 },
			{ low: 12.09, high: 12.13 },
			{ low: 18.47, high: 18.51 },
			{ low: 35.9, high: 35.94 },
			{ low: 79.77, high: 79.81 },
			{ low: 161.35, high: 161.39 },
			{ low: 323.84, high: 323.88 },
		],
		posthog: { anonymous: 0, identified: 0, errors: 0 },
		amplitude: { events: 2000000, annual: 0, monthly: 0 },
		mixpanel: { events: 1000000, annual: 0, monthly: 0 },
	},
	{
		events: 1000000,
		plovent: [
			{ low: 6.97, high: 7.2 },
			{ low: 7.04, high: 7.27 },
			{ low: 7.24, high: 7.47 },
			{ low: 12.69, high: 12.92 },
			{ low: 19.08, high: 19.31 },
			{ low: 36.49, high: 36.72 },
			{ low: 80.68, high: 80.91 },
			{ low: 161.94, high: 162.17 },
			{ low: 324.95, high: 325.18 },
		],
		identified: [
			{ low: 6.97, high: 7.2 },
			{ low: 7.04, high: 7.27 },
			{ low: 7.24, high: 7.47 },
			{ low: 12.69, high: 12.92 },
			{ low: 19.23, high: 19.46 },
			{ low: 36.49, high: 36.72 },
			{ low: 80.68, high: 80.91 },
			{ low: 162.09, high: 162.32 },
			{ low: 325.02, high: 325.25 },
		],
		posthog: { anonymous: 0, identified: 0, errors: 0 },
		amplitude: { events: 2000000, annual: 0, monthly: 0 },
		mixpanel: { events: 1000000, annual: 0, monthly: 0 },
	},
	{
		events: 5000000,
		plovent: [
			{ low: 10.52, high: 12.94 },
			{ low: 10.64, high: 13.06 },
			{ low: 10.89, high: 13.31 },
			{ low: 16.66, high: 19.08 },
			{ low: 23.06, high: 25.48 },
			{ low: 40.32, high: 42.75 },
			{ low: 85.26, high: 87.68 },
			{ low: 166.82, high: 169.25 },
			{ low: 332.03, high: 334.46 },
		],
		identified: [
			{ low: 11.02, high: 13.44 },
			{ low: 11.14, high: 13.56 },
			{ low: 11.39, high: 13.81 },
			{ low: 17.01, high: 19.43 },
			{ low: 23.41, high: 25.83 },
			{ low: 40.67, high: 43.1 },
			{ low: 85.61, high: 88.03 },
			{ low: 167.2, high: 169.62 },
			{ low: 332.9, high: 335.32 },
		],
		posthog: { anonymous: 152.9, identified: 560, errors: 0 },
		amplitude: { events: 5000000, annual: 225, monthly: 281 },
		mixpanel: { events: 5000000, annual: 438, monthly: 612.5 },
	},
	{
		events: 10000000,
		plovent: [
			{ low: 15.23, high: 20.38 },
			{ low: 15.53, high: 20.68 },
			{ low: 15.92, high: 21.07 },
			{ low: 21.54, high: 26.69 },
			{ low: 28.09, high: 33.24 },
			{ low: 45.97, high: 51.12 },
			{ low: 91.04, high: 96.19 },
			{ low: 173.87, high: 179.02 },
			{ low: 340.98, high: 346.13 },
		],
		identified: [
			{ low: 17.08, high: 22.23 },
			{ low: 17.38, high: 22.53 },
			{ low: 17.77, high: 22.92 },
			{ low: 23.39, high: 28.54 },
			{ low: 29.79, high: 34.94 },
			{ low: 47.67, high: 52.82 },
			{ low: 92.89, high: 98.04 },
			{ low: 176.29, high: 181.45 },
			{ low: 343.55, high: 348.7 },
		],
		posthog: { anonymous: 324.4, identified: 1080, errors: 0 },
		amplitude: { events: 10000000, annual: 576, monthly: 720 },
		mixpanel: { events: 10000000, annual: 840, monthly: 1176 },
	},
	{
		events: 25000000,
		plovent: [
			{ low: 45.99, high: 58.76 },
			{ low: 46.74, high: 59.51 },
			{ low: 47.23, high: 60 },
			{ low: 53.42, high: 66.19 },
			{ low: 60.59, high: 73.36 },
			{ low: 79.56, high: 92.33 },
			{ low: 127.72, high: 140.49 },
			{ low: 213.66, high: 226.43 },
			{ low: 381.49, high: 394.25 },
		],
		identified: [
			{ low: 53.5, high: 66.27 },
			{ low: 54.25, high: 67.02 },
			{ low: 54.73, high: 67.5 },
			{ low: 60.93, high: 73.7 },
			{ low: 68.1, high: 80.87 },
			{ low: 87.06, high: 99.83 },
			{ low: 135.23, high: 148 },
			{ low: 221.17, high: 233.94 },
			{ low: 388.99, high: 401.76 },
		],
		posthog: { anonymous: 790.9, identified: 2255, errors: 0 },
		amplitude: { events: 25000000, annual: 1610, monthly: 2013 },
		mixpanel: null,
	},
	{
		events: 50000000,
		plovent: [
			{ low: 93.09, high: 118.54 },
			{ low: 93.54, high: 118.99 },
			{ low: 94.32, high: 119.77 },
			{ low: 100.22, high: 125.67 },
			{ low: 107.69, high: 133.14 },
			{ low: 126.65, high: 152.11 },
			{ low: 174.82, high: 200.27 },
			{ low: 260.76, high: 286.21 },
			{ low: 429.39, high: 454.84 },
		],
		identified: [
			{ low: 108.9, high: 134.36 },
			{ low: 109.35, high: 134.8 },
			{ low: 110.13, high: 135.59 },
			{ low: 116.03, high: 141.49 },
			{ low: 123.5, high: 148.95 },
			{ low: 142.47, high: 167.92 },
			{ low: 190.63, high: 216.08 },
			{ low: 276.57, high: 302.03 },
			{ low: 445.2, high: 470.65 },
		],
		posthog: { anonymous: 1528.4, identified: 3892.5, errors: 0 },
		amplitude: { events: 50000000, annual: 3312, monthly: 4140 },
		mixpanel: null,
	},
	{
		events: 100000000,
		plovent: [
			{ low: 200.28, high: 251.1 },
			{ low: 205.26, high: 256.08 },
			{ low: 205.73, high: 256.55 },
			{ low: 211.98, high: 262.8 },
			{ low: 219.17, high: 269.99 },
			{ low: 234.03, high: 284.85 },
			{ low: 286.67, high: 337.49 },
			{ low: 368.88, high: 419.7 },
			{ low: 537.63, high: 588.45 },
		],
		identified: [
			{ low: 257.71, high: 308.53 },
			{ low: 262.84, high: 313.66 },
			{ low: 263.31, high: 314.13 },
			{ low: 269.56, high: 320.38 },
			{ low: 276.75, high: 327.57 },
			{ low: 291.46, high: 342.28 },
			{ low: 344.25, high: 395.07 },
			{ low: 426.46, high: 477.28 },
			{ low: 595.06, high: 645.88 },
		],
		posthog: { anonymous: 2618.4, identified: 5712.5, errors: 0 },
		amplitude: null,
		mixpanel: null,
	},
	{
		events: 250000000,
		plovent: [
			{ low: 533.99, high: 660.94 },
			{ low: 534.48, high: 661.43 },
			{ low: 535.26, high: 662.21 },
			{ low: 541.2, high: 668.15 },
			{ low: 548.7, high: 675.65 },
			{ low: 567.74, high: 694.69 },
			{ low: 616.2, high: 743.15 },
			{ low: 702.59, high: 829.54 },
			{ low: 871.34, high: 998.29 },
		],
		identified: [
			{ low: 752.4, high: 879.36 },
			{ low: 752.9, high: 879.85 },
			{ low: 753.67, high: 880.63 },
			{ low: 759.62, high: 886.57 },
			{ low: 767.11, high: 894.07 },
			{ low: 786.15, high: 913.11 },
			{ low: 834.61, high: 961.57 },
			{ low: 921, high: 1047.96 },
			{ low: 1089.75, high: 1216.7 },
		],
		posthog: { anonymous: 4868.4, identified: 8517.5, errors: 55.5 },
		amplitude: null,
		mixpanel: null,
	},
];
