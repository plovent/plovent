/**
 * The site's cost calculator, written from the month's model: what a
 * deployment costs on its owner's Cloudflare account at each of the
 * calculator's volumes, beside PostHog's, Amplitude's and Mixpanel's list
 * prices, into apps/site/src/lib/prices.gen.ts. The site
 * never imports the bench; it reads what this writes.
 *
 * The deployment's figure is the month's whole bill at each volume of events
 * and of session recordings, with anonymous visitors and with every one
 * identified: ingest as the lab was billed for it, storage kept a year and a dashboard's
 * questions (`month-model.ts`'s core, over 7-day windows at the low end and
 * 90-day ones at the high), with the recordings, the scenario's exceptions (one
 * in a thousand events) and its ten alerts, every allowance taken once, billed
 * as Cloudflare bills them (`bill.ts`). PostHog's is its product analytics,
 * session replay and error tracking at the same volumes. Plovent Hosted's
 * beta card is its price list, written out with them.
 *
 * And what a stored event, and a recording's block, cost past every
 * allowance, which a project's monthly budget counts them at, into
 * @plovent/schema's `event-cost.gen.ts`, which a Worker reads where it can't
 * read the bench.
 *
 * Usage: pnpm bench:prices
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { atListPrice, METERS, together } from "./bill.ts";
import { POSTHOG_PRODUCTS, posthogAnalyticsUsd, tiered } from "./cost.ts";
import { featureLines, replayBlocks, SCENARIO_EXCEPTIONS_PER_EVENT } from "./features.ts";
import {
	ask,
	asking,
	logged,
	billed,
	EVENTS_LAYOUT,
	EVENTS_PER_NEW_VISITOR,
	MEASURED,
	MONTHS_KEPT,
	type People,
	perEvent,
	QUESTIONS,
	running,
	sum,
	tablesAt,
	UNMODELLED,
	USD_PER_MILLION_EVENTS,
} from "./month-model.ts";
import { AMPLITUDE_PLUS, MIXPANEL_GROWTH, type Plan, planFor, REPLAY } from "./rivals.ts";
/**
 * Fifteen more products, researched on 2026-10-23 from each vendor's own pricing page or
 * calculator data: what each meters, how the calculator's events and recordings map to it,
 * its sources, and a price at every stop (`grid[events][recordings]`): billed yearly a month
 * where it sells yearly, else monthly; null where only a quote sets one.
 */
import MORE from "./rivals-more.json" with { type: "json" };

/** The calculator's stops, in events a month. */
const STOPS = [1e5, 1e6, 5e6, 10e6, 25e6, 50e6, 100e6, 250e6];
/** The calculator's stops, in session recordings a month. */
const RECORDINGS = [0, 5e3, 10e3, 25e3, 50e3, 100e3, 250e3, 500e3, 1e6];
/** The features a site runs the loop with, billed beside the core. */
const LOOP = new Set(["Session replay", "Error tracking", "Alerts, ten"]);
/** The question windows the range runs between, in days. */
const WINDOWS = [7, 90] as const;

/** When each rival's list price was read: `cost.ts` and `rivals.ts` say. */
const READ = {
	/** The billing API's product analytics tiers, and the identified events addon's; checked again 2026-10-23. */
	posthog: "2026-10-23",
	/** The pricing page's embedded Plus plans, all 17 unchanged on 2026-10-23. */
	amplitude: "2026-10-23",
	/** The pricing page's yearly and monthly tables, 2026-10-23: the 1.5M plan's yearly price corrected to $100. */
	mixpanel: "2026-10-23",
	/** heap.io/pricing: four plans, none with a price; Free to 10k sessions a month. */
	heap: "2026-10-23",
};

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "apps/site/src/lib/prices.gen.ts");
const MORE_OUT = join(ROOT, "apps/site/src/features/landing/pricing/more.gen.ts");
const COST_OUT = join(ROOT, "packages/schema/src/event-cost.gen.ts");

const cents = (usd: number) => Math.round(usd * 100) / 100;
const plan = (events: number, plans: readonly Plan[]) => {
	const found = planFor(events, plans);
	return found
		? { events: found.events, annual: cents(found.annual), monthly: cents(found.monthly) }
		: null;
};

const bytesPerEvent = sum(Object.values(EVENTS_LAYOUT));
/** The deployment's whole month at `events` and `recordings`, its questions over `days` windows. */
const month = (events: number, recordings: number, days: number, people: People) => {
	const loop = featureLines(events, bytesPerEvent, recordings).filter((line) =>
		LOOP.has(line.feature),
	);
	return billed(
		together(
			running(events, people),
			asking(ask(tablesAt(events, perEvent.overrides), days, "$browser")),
			UNMODELLED,
			...loop.map((line) => line.use),
		),
	);
};

const stops = STOPS.map((events) => ({
	events,
	/** By recordings, in RECORDINGS' order. */
	plovent: RECORDINGS.map((recordings) => ({
		low: cents(month(events, recordings, WINDOWS[0], "anonymous")),
		high: cents(month(events, recordings, WINDOWS[1], "anonymous")),
	})),
	/** Every visitor identified, each a person kept. */
	identified: RECORDINGS.map((recordings) => ({
		low: cents(month(events, recordings, WINDOWS[0], "identified")),
		high: cents(month(events, recordings, WINDOWS[1], "identified")),
	})),
	posthog: {
		anonymous: cents(posthogAnalyticsUsd(events, false)),
		identified: cents(posthogAnalyticsUsd(events, true)),
		errors: cents(
			tiered(events * SCENARIO_EXCEPTIONS_PER_EVENT, POSTHOG_PRODUCTS.errorTracking.tiers),
		),
	},
	amplitude: plan(events, AMPLITUDE_PLUS),
	mixpanel: plan(events, MIXPANEL_GROWTH),
}));
/**
 * Plovent Hosted's beta card: a base a month with events and recordings
 * included, events past them by the million, identified events again by the
 * million on top, and recordings past them by the thousand. Error events
 * (`$exception`) aren't billed.
 */
const hosted = {
	base: 79,
	includedEvents: 1e6,
	includedRecordings: 5_000,
	eventsPerMillion: 14,
	identifiedPerMillion: 5,
	recordingsPerThousand: 1.75,
};

/** PostHog's session replay, by recordings, in RECORDINGS' order. */
const posthogReplay = RECORDINGS.map((recordings) =>
	cents(tiered(recordings, POSTHOG_PRODUCTS.sessionReplay.tiers)),
);

const source = `// Written by bench/src/site-prices.ts (pnpm bench:prices): re-run it rather than editing this file.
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
	 * over ${WINDOWS[0]}-day windows at the low end and ${WINDOWS[1]}-day ones at the high, the
	 * recordings, one exception in ${1 / SCENARIO_EXCEPTIONS_PER_EVENT} events, and ten alerts.
	 * Anonymous visitors, plovent-browser's default, which make no person.
	 */
	plovent: ReadonlyArray<{ low: number; high: number }>;
	/** The same with every visitor identified, each a person kept ${MONTHS_KEPT} months. */
	identified: ReadonlyArray<{ low: number; high: number }>;
	/** PostHog's list prices: product analytics, every event anonymous or every one identified, and error tracking. */
	posthog: { anonymous: number; identified: number; errors: number };
	/** Amplitude Plus; null past its largest plan, sold by quote. */
	amplitude: Plan | null;
	/** Mixpanel Growth; null past its largest plan, sold by quote. */
	mixpanel: Plan | null;
}

/** When each rival's list price was read. */
export const READ = ${JSON.stringify(READ)} as const;

/** The calculator's stops in session recordings a month. */
export const RECORDINGS = ${JSON.stringify(RECORDINGS)} as const;

/** Session replay on Amplitude Plus and Mixpanel Growth: what each includes, and how far Mixpanel's add-on goes, its price unpublished. */
export const REPLAY = ${JSON.stringify(REPLAY)} as const;

/** How many more products more.gen.ts lists: said on the button that loads it. */
export const MORE_COUNT = ${MORE.products.length};

/** PostHog's session replay list price at each of RECORDINGS. */
export const POSTHOG_REPLAY = ${JSON.stringify(posthogReplay)} as const;

/**
 * Plovent Hosted's beta card: a base a month with events and recordings included, events past them by the
 * million, identified events again by the million, recordings past them by the thousand.
 */
export const HOSTED = ${JSON.stringify(hosted)} as const;

/** What the deployment's figure assumes. */
export const MODEL = ${JSON.stringify({
	eventsPerNewVisitor: EVENTS_PER_NEW_VISITOR,
	eventsPerRequest: MEASURED.eventsPerRequest,
	personBytes: MEASURED.personStoredBytes,
	exceptionsPerEvent: SCENARIO_EXCEPTIONS_PER_EVENT,
	questions: QUESTIONS,
	windows: WINDOWS,
	monthsKept: MONTHS_KEPT,
	plan: METERS.plan.price,
})} as const;

/** The largest self-serve plan each sells, in events a month; past it, a quote. */
export const LARGEST = ${JSON.stringify({
	amplitude: AMPLITUDE_PLUS.at(-1)?.events,
	mixpanel: MIXPANEL_GROWTH.at(-1)?.events,
})} as const;

/** What each gives free a month, in events; Heap's in sessions, which it prices by. */
export const FREE = ${JSON.stringify({
	posthog: POSTHOG_PRODUCTS.productAnalytics.tiers[0].upTo,
	amplitude: AMPLITUDE_PLUS[0]?.events,
	mixpanel: MIXPANEL_GROWTH[0]?.events,
	heapSessions: 10_000,
})} as const;

export const STOPS: readonly Stop[] = ${JSON.stringify(stops)};
`;

/**
 * The other products, in a file of their own: the calculator loads it only when someone
 * opens the longer list, so it adds nothing to the page's first load.
 */
const more = `// Written by bench/src/site-prices.ts (pnpm bench:prices): re-run it rather than editing this file.
// Read from each vendor's own pricing page or calculator data on the date in MORE_READ.

/**
 * The other products the calculator lists: a price at every stop, \`[events][recordings]\`,
 * billed monthly and billed yearly (a month's share), each null where it isn't sold that
 * way; the whole cell null where only a quote sets one.
 */
export const MORE = ${JSON.stringify(
	MORE.products.map((product) => ({
		name: product.name,
		slug: product.slug,
		group: product.group,
		note: product.note,
		lacks: product.lacks,
		link: product.link,
		grid: product.grid.map((row) =>
			row.map((cell) =>
				cell.quote || cell.usd === null
					? null
					: {
							// A free plan is free billed either way.
							monthly:
								cell.billed === "monthly" || cell.usd === 0
									? cell.usd
									: "monthly" in cell
										? (cell.monthly ?? null)
										: null,
							yearly: cell.billed === "yearly" ? cell.usd : null,
							from: cell.prefix === "from",
						},
			),
		),
	})),
)} as const;

/** When the other products' prices were read. */
export const MORE_READ = ${JSON.stringify(MORE.read)};
`;

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, source);
writeFileSync(MORE_OUT, more);
writeFileSync(
	COST_OUT,
	`// Written by \`pnpm bench:prices\` from bench/src/month-model.ts. Do not edit.

/**
 * Ingest and a year's storage of a million events past every allowance of the
 * Workers Paid plan, at Cloudflare's list price: what a project's monthly
 * budget counts each stored event at (API.md §3.10).
 */
export const USD_PER_MILLION_EVENTS = ${Math.round(USD_PER_MILLION_EVENTS * 1e4) / 1e4};

/**
 * A million of a recording's blocks taken and written past every allowance,
 * at list price: the request and its CPU, its R2 write, its calls to the usage
 * object, its summary row and console lines piped, and their log lines, not
 * what R2 keeps, which is counted by the bytes (API.md §3.10). Measured on
 * plovent-test on 2026-11-03 (bench/src/features.ts, \`REPLAY_BLOCK\`).
 */
export const USD_PER_MILLION_RECORDING_BLOCKS = ${
		Math.round(atListPrice(logged(replayBlocks(1e6))) * 1e4) / 1e4
	};
`,
);
const format = spawnSync(join(ROOT, "node_modules/.bin/oxfmt"), [OUT, MORE_OUT, COST_OUT], {
	stdio: "inherit",
});
if (format.status !== 0) process.exit(format.status ?? 1);
console.log(`Wrote ${OUT.slice(ROOT.length + 1)} and ${MORE_OUT.slice(ROOT.length + 1)}`);
console.log(`Hosted: ${JSON.stringify(hosted)}`);
for (const stop of stops) {
	console.log(
		`${(stop.events / 1e6).toString().padStart(5)}M  Plovent $${stop.plovent[0]?.low}–$${stop.plovent.at(-1)?.high} (identified $${stop.identified[0]?.low}–$${stop.identified.at(-1)?.high})  PostHog $${stop.posthog.anonymous} ($${stop.posthog.identified} identified)  Amplitude ${stop.amplitude ? `$${stop.amplitude.annual}/$${stop.amplitude.monthly}` : "quote"}  Mixpanel ${stop.mixpanel ? `$${stop.mixpanel.annual}/$${stop.mixpanel.monthly}` : "quote"}`,
	);
}
