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
	identifiedPerMillion: 59,
	recordingsPerThousand: 1.5,
} as const;

/** What the deployment's figure assumes. */
export const MODEL = {
	eventsPerNewVisitor: 10,
	eventsPerRequest: 1.72,
	personBytes: 40500,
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
			{ low: 15.37, high: 15.5 },
			{ low: 15.37, high: 15.5 },
			{ low: 15.38, high: 15.51 },
			{ low: 20.11, high: 20.24 },
			{ low: 24.98, high: 25.11 },
			{ low: 39.23, high: 39.36 },
			{ low: 74.18, high: 74.31 },
			{ low: 140.03, high: 140.16 },
			{ low: 269.46, high: 269.58 },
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
			{ low: 56.42, high: 58.44 },
			{ low: 56.42, high: 58.44 },
			{ low: 56.49, high: 58.51 },
			{ low: 61.22, high: 63.24 },
			{ low: 66.09, high: 68.11 },
			{ low: 80.34, high: 82.36 },
			{ low: 115.89, high: 117.91 },
			{ low: 182.04, high: 184.06 },
			{ low: 314.11, high: 316.13 },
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
			{ low: 276.41, high: 280.79 },
		],
		identified: [
			{ low: 107.82, high: 112.21 },
			{ low: 107.88, high: 112.27 },
			{ low: 107.96, high: 112.35 },
			{ low: 112.68, high: 117.07 },
			{ low: 117.56, high: 121.95 },
			{ low: 132.41, high: 136.8 },
			{ low: 168.26, high: 172.65 },
			{ low: 234.9, high: 239.29 },
			{ low: 369.78, high: 374.17 },
		],
		posthog: { anonymous: 324.4, identified: 1080, errors: 0 },
		amplitude: { events: 10000000, annual: 576, monthly: 720 },
		mixpanel: { events: 10000000, annual: 840, monthly: 1176 },
	},
	{
		events: 25000000,
		plovent: [
			{ low: 45.82, high: 56.73 },
			{ low: 46.28, high: 57.18 },
			{ low: 46.43, high: 57.33 },
			{ low: 51.69, high: 62.59 },
			{ low: 57.25, high: 68.15 },
			{ low: 72.88, high: 83.78 },
			{ low: 111.36, high: 122.26 },
			{ low: 181.1, high: 192 },
			{ low: 316.37, high: 327.27 },
		],
		identified: [
			{ low: 280.53, high: 291.43 },
			{ low: 280.98, high: 291.89 },
			{ low: 281.14, high: 292.04 },
			{ low: 286.4, high: 297.3 },
			{ low: 291.96, high: 302.86 },
			{ low: 307.59, high: 318.49 },
			{ low: 346.07, high: 356.97 },
			{ low: 415.81, high: 426.71 },
			{ low: 551.08, high: 561.98 },
		],
		posthog: { anonymous: 790.9, identified: 2255, errors: 0 },
		amplitude: { events: 25000000, annual: 1610, monthly: 2013 },
		mixpanel: null,
	},
	{
		events: 50000000,
		plovent: [
			{ low: 92.75, high: 114.47 },
			{ low: 92.91, high: 114.62 },
			{ low: 93.36, high: 115.07 },
			{ low: 98.32, high: 120.03 },
			{ low: 104.18, high: 125.9 },
			{ low: 119.81, high: 141.52 },
			{ low: 158.29, high: 180 },
			{ low: 228.03, high: 249.74 },
			{ low: 363.45, high: 385.17 },
		],
		identified: [
			{ low: 564.97, high: 586.68 },
			{ low: 565.12, high: 586.83 },
			{ low: 565.57, high: 587.29 },
			{ low: 570.53, high: 592.24 },
			{ low: 576.39, high: 598.11 },
			{ low: 592.02, high: 613.74 },
			{ low: 630.5, high: 652.22 },
			{ low: 700.24, high: 721.96 },
			{ low: 835.66, high: 857.38 },
		],
		posthog: { anonymous: 1528.4, identified: 3892.5, errors: 0 },
		amplitude: { events: 50000000, annual: 3312, monthly: 4140 },
		mixpanel: null,
	},
	{
		events: 100000000,
		plovent: [
			{ low: 199.61, high: 242.95 },
			{ low: 204.26, high: 247.61 },
			{ low: 204.42, high: 247.77 },
			{ low: 209.7, high: 253.05 },
			{ low: 215.29, high: 258.64 },
			{ low: 226.78, high: 270.13 },
			{ low: 269.64, high: 312.99 },
			{ low: 335.48, high: 378.83 },
			{ low: 471.35, high: 514.7 },
		],
		identified: [
			{ low: 1194.03, high: 1237.38 },
			{ low: 1198.69, high: 1242.04 },
			{ low: 1198.85, high: 1242.2 },
			{ low: 1204.13, high: 1247.47 },
			{ low: 1209.72, high: 1253.07 },
			{ low: 1221.21, high: 1264.56 },
			{ low: 1264.07, high: 1307.42 },
			{ low: 1329.91, high: 1373.25 },
			{ low: 1465.78, high: 1509.13 },
		],
		posthog: { anonymous: 2618.4, identified: 5712.5, errors: 0 },
		amplitude: null,
		mixpanel: null,
	},
	{
		events: 250000000,
		plovent: [
			{ low: 532.3, high: 640.57 },
			{ low: 532.46, high: 640.72 },
			{ low: 532.92, high: 641.18 },
			{ low: 537.89, high: 646.16 },
			{ low: 543.79, high: 652.05 },
			{ low: 559.47, high: 667.74 },
			{ low: 598.14, high: 706.4 },
			{ low: 668.17, high: 776.44 },
			{ low: 804.05, high: 912.31 },
		],
		identified: [
			{ low: 3093.32, high: 3201.58 },
			{ low: 3093.47, high: 3201.74 },
			{ low: 3093.93, high: 3202.2 },
			{ low: 3098.91, high: 3207.18 },
			{ low: 3104.8, high: 3213.07 },
			{ low: 3120.49, high: 3228.76 },
			{ low: 3159.15, high: 3267.42 },
			{ low: 3229.19, high: 3337.46 },
			{ low: 3365.06, high: 3473.33 },
		],
		posthog: { anonymous: 4868.4, identified: 8517.5, errors: 55.5 },
		amplitude: null,
		mixpanel: null,
	},
];
