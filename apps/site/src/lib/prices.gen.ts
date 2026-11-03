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
			{ low: 6.42, high: 6.46 },
			{ low: 6.42, high: 6.46 },
			{ low: 6.42, high: 6.46 },
			{ low: 11.07, high: 11.11 },
			{ low: 15.85, high: 15.89 },
			{ low: 29.94, high: 29.98 },
			{ low: 64.9, high: 64.94 },
			{ low: 131.46, high: 131.5 },
			{ low: 263.61, high: 263.65 },
		],
		identified: [
			{ low: 6.42, high: 6.46 },
			{ low: 6.42, high: 6.46 },
			{ low: 6.42, high: 6.46 },
			{ low: 11.07, high: 11.11 },
			{ low: 15.85, high: 15.89 },
			{ low: 29.94, high: 29.98 },
			{ low: 64.9, high: 64.94 },
			{ low: 131.46, high: 131.5 },
			{ low: 263.62, high: 263.66 },
		],
		posthog: { anonymous: 0, identified: 0, errors: 0 },
		amplitude: { events: 2000000, annual: 0, monthly: 0 },
		mixpanel: { events: 1000000, annual: 0, monthly: 0 },
	},
	{
		events: 1000000,
		plovent: [
			{ low: 6.97, high: 7.2 },
			{ low: 6.97, high: 7.2 },
			{ low: 6.97, high: 7.2 },
			{ low: 11.63, high: 11.86 },
			{ low: 16.42, high: 16.65 },
			{ low: 30.65, high: 30.88 },
			{ low: 65.8, high: 66.03 },
			{ low: 132.21, high: 132.44 },
			{ low: 264.73, high: 264.96 },
		],
		identified: [
			{ low: 6.97, high: 7.2 },
			{ low: 6.97, high: 7.2 },
			{ low: 6.97, high: 7.2 },
			{ low: 11.63, high: 11.86 },
			{ low: 16.42, high: 16.65 },
			{ low: 30.65, high: 30.88 },
			{ low: 65.8, high: 66.03 },
			{ low: 132.21, high: 132.44 },
			{ low: 264.95, high: 265.18 },
		],
		posthog: { anonymous: 0, identified: 0, errors: 0 },
		amplitude: { events: 2000000, annual: 0, monthly: 0 },
		mixpanel: { events: 1000000, annual: 0, monthly: 0 },
	},
	{
		events: 5000000,
		plovent: [
			{ low: 10.52, high: 12.94 },
			{ low: 10.52, high: 12.94 },
			{ low: 10.55, high: 12.97 },
			{ low: 15.38, high: 17.8 },
			{ low: 20.16, high: 22.59 },
			{ low: 34.37, high: 36.79 },
			{ low: 70.22, high: 72.64 },
			{ low: 136.93, high: 139.35 },
			{ low: 271.97, high: 274.39 },
		],
		identified: [
			{ low: 11.02, high: 13.44 },
			{ low: 11.02, high: 13.44 },
			{ low: 11.05, high: 13.47 },
			{ low: 15.73, high: 18.15 },
			{ low: 20.51, high: 22.94 },
			{ low: 34.72, high: 37.14 },
			{ low: 70.57, high: 72.99 },
			{ low: 137.29, high: 139.71 },
			{ low: 272.68, high: 275.1 },
		],
		posthog: { anonymous: 152.9, identified: 560, errors: 0 },
		amplitude: { events: 5000000, annual: 225, monthly: 281 },
		mixpanel: { events: 5000000, annual: 438, monthly: 612.5 },
	},
	{
		events: 10000000,
		plovent: [
			{ low: 15.23, high: 20.38 },
			{ low: 15.26, high: 20.41 },
			{ low: 15.32, high: 20.47 },
			{ low: 20.06, high: 25.21 },
			{ low: 25.11, high: 30.26 },
			{ low: 40.02, high: 45.17 },
			{ low: 76.17, high: 81.32 },
			{ low: 143.76, high: 148.91 },
			{ low: 280.91, high: 286.06 },
		],
		identified: [
			{ low: 17.08, high: 22.23 },
			{ low: 17.11, high: 22.26 },
			{ low: 17.17, high: 22.32 },
			{ low: 21.91, high: 27.06 },
			{ low: 26.81, high: 31.96 },
			{ low: 41.72, high: 46.87 },
			{ low: 77.87, high: 83.02 },
			{ low: 146.18, high: 151.33 },
			{ low: 283.33, high: 288.48 },
		],
		posthog: { anonymous: 324.4, identified: 1080, errors: 0 },
		amplitude: { events: 10000000, annual: 576, monthly: 720 },
		mixpanel: { events: 10000000, annual: 840, monthly: 1176 },
	},
	{
		events: 25000000,
		plovent: [
			{ low: 45.99, high: 58.76 },
			{ low: 46.45, high: 59.22 },
			{ low: 46.62, high: 59.39 },
			{ low: 51.93, high: 64.7 },
			{ low: 57.59, high: 70.36 },
			{ low: 73.41, high: 86.18 },
			{ low: 112.59, high: 125.36 },
			{ low: 183.55, high: 196.32 },
			{ low: 321.27, high: 334.04 },
		],
		identified: [
			{ low: 53.5, high: 66.27 },
			{ low: 53.96, high: 66.73 },
			{ low: 54.13, high: 66.9 },
			{ low: 59.44, high: 72.21 },
			{ low: 65.1, high: 77.87 },
			{ low: 80.92, high: 93.69 },
			{ low: 120.25, high: 133.02 },
			{ low: 191.05, high: 203.82 },
			{ low: 328.77, high: 341.54 },
		],
		posthog: { anonymous: 790.9, identified: 2255, errors: 0 },
		amplitude: { events: 25000000, annual: 1610, monthly: 2013 },
		mixpanel: null,
	},
	{
		events: 50000000,
		plovent: [
			{ low: 93.09, high: 118.54 },
			{ low: 93.26, high: 118.71 },
			{ low: 93.72, high: 119.17 },
			{ low: 98.73, high: 124.18 },
			{ low: 104.69, high: 130.14 },
			{ low: 120.5, high: 145.96 },
			{ low: 159.83, high: 185.29 },
			{ low: 230.64, high: 256.1 },
			{ low: 369.17, high: 394.62 },
		],
		identified: [
			{ low: 108.9, high: 134.36 },
			{ low: 109.07, high: 134.53 },
			{ low: 109.53, high: 134.98 },
			{ low: 114.54, high: 140 },
			{ low: 120.5, high: 145.96 },
			{ low: 136.47, high: 161.92 },
			{ low: 175.65, high: 201.1 },
			{ low: 246.61, high: 272.06 },
			{ low: 384.98, high: 410.44 },
		],
		posthog: { anonymous: 1528.4, identified: 3892.5, errors: 0 },
		amplitude: { events: 50000000, annual: 3312, monthly: 4140 },
		mixpanel: null,
	},
	{
		events: 100000000,
		plovent: [
			{ low: 200.28, high: 251.1 },
			{ low: 204.96, high: 255.78 },
			{ low: 205.14, high: 255.96 },
			{ low: 210.47, high: 261.29 },
			{ low: 216.19, high: 267.01 },
			{ low: 228.03, high: 278.85 },
			{ low: 271.71, high: 322.53 },
			{ low: 338.91, high: 389.74 },
			{ low: 477.41, high: 528.23 },
		],
		identified: [
			{ low: 257.71, high: 308.53 },
			{ low: 262.54, high: 313.36 },
			{ low: 262.72, high: 313.54 },
			{ low: 268.04, high: 318.87 },
			{ low: 273.77, high: 324.59 },
			{ low: 285.46, high: 336.28 },
			{ low: 329.13, high: 379.95 },
			{ low: 396.34, high: 447.16 },
			{ low: 534.99, high: 585.81 },
		],
		posthog: { anonymous: 2618.4, identified: 5712.5, errors: 0 },
		amplitude: null,
		mixpanel: null,
	},
	{
		events: 250000000,
		plovent: [
			{ low: 533.99, high: 660.94 },
			{ low: 534.17, high: 661.12 },
			{ low: 534.67, high: 661.62 },
			{ low: 539.71, high: 666.66 },
			{ low: 545.7, high: 672.65 },
			{ low: 561.6, high: 688.55 },
			{ low: 601.21, high: 728.16 },
			{ low: 672.49, high: 799.44 },
			{ low: 811.12, high: 938.07 },
		],
		identified: [
			{ low: 752.4, high: 879.36 },
			{ low: 752.58, high: 879.54 },
			{ low: 753.08, high: 880.04 },
			{ low: 758.13, high: 885.08 },
			{ low: 764.11, high: 891.06 },
			{ low: 780.17, high: 907.12 },
			{ low: 819.63, high: 946.58 },
			{ low: 891.05, high: 1018 },
			{ low: 1029.54, high: 1156.49 },
		],
		posthog: { anonymous: 4868.4, identified: 8517.5, errors: 55.5 },
		amplitude: null,
		mixpanel: null,
	},
];
