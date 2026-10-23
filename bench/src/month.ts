/**
 * What a month costs at scale, beside PostHog's list price.
 *
 * Ingest and storage come from the simulation's measured rates — requests,
 * Durable Object calls, and the bytes each stream is sent, per event — billed
 * as Cloudflare bills them (`bill.ts`): its allowances once, R2 and Durable
 * Objects rounded up to a whole unit. Questions come from the product's own builders and
 * estimate (`estimateScans`, within 5% of what R2 SQL read: API.md §3.9), over
 * tables built to the test deployment's measured layout and scaled up.
 *
 * A model, not a bill. Each input says where it came from, and what it leaves
 * out is printed rather than guessed.
 *
 * The model is `month-model.ts`; this prints it.
 *
 * Usage: pnpm bench:month [--events 100000]
 */

import { atListPrice, bill, METERS, together } from "./bill.ts";
import { POSTHOG_LIST_USD, posthogAnalyticsUsd } from "./cost.ts";
import { featureLines, SCENARIO } from "./features.ts";
import {
	ask,
	asking,
	billed,
	core,
	CPU_MS_PER_EVENT,
	EVENTS,
	EVENTS_LAYOUT,
	MONTHS_KEPT,
	parquetPerEvent,
	perEvent,
	QUESTIONS,
	running,
	sum,
	tablesAt,
	UNMODELLED,
} from "./month-model.ts";
import { AMPLITUDE_PLUS, MIXPANEL_GROWTH, type Plan, planFor } from "./rivals.ts";

const VOLUMES = [10e6, 100e6, 250e6];
const WINDOWS = [7, 30, 90];

// ---------------------------------------------------------------------------
// Dollars.

const usd = (value: number) =>
	`$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const size = (bytes: number) =>
	bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;
const label = (line: string) =>
	line === "R2 storage" ? `R2 storage, ${MONTHS_KEPT} months kept` : line;

// ---------------------------------------------------------------------------

console.log(`# A month at scale, beside PostHog

${EVENTS.toLocaleString("en-US")} events simulated on the mixed profile, through the real ingest
pipeline. Per event: ${perEvent.requests.toFixed(3)} requests, ${perEvent.objects.toFixed(3)} Durable Object calls
(touches and alarms), ${perEvent.streamed.toFixed(0)} bytes to Pipelines across its streams, and
${perEvent.overrides.toFixed(4)} overrides, kept ${MONTHS_KEPT} months. ${QUESTIONS.toLocaleString("en-US")} questions a month, five
shapes asked equally often, every one read: no answer from the cache.
`);

for (const volume of VOLUMES) {
	const millions = volume / 1e6;
	const posthog = POSTHOG_LIST_USD.find((p) => p.events === volume);
	const tables = tablesAt(volume, perEvent.overrides);
	const core = running(volume);
	const base = bill(core);
	const fixed = sum(base.values());
	console.log(`## ${millions}M events a month\n`);
	console.log(
		`Ingest and storage: **${usd(fixed)}** — ${[...base]
			.map(([line, cost]) => `${label(line)} ${usd(cost)}`)
			.join(", ")}.\n`,
	);
	console.log("| Window | What each question reads | Questions | Total |");
	console.log("|---|---|---|---|");
	for (const days of WINDOWS) {
		// By a property in a column of its own, and by one only the JSON holds.
		for (const breakdown of ["$browser", "plan"]) {
			const asked = ask(tables, days, breakdown);
			const reads = Object.entries(asked.bytes)
				.map(([label, bytes]) => `${label} ${size(bytes)}`)
				.join(" · ");
			const questionsUsd = billed(asking(asked));
			console.log(
				`| ${days} days | ${reads} | ${usd(questionsUsd)} | **${usd(fixed + questionsUsd)}** |`,
			);
		}
	}
	if (posthog) {
		console.log(
			`\nPostHog's list price: **${usd(posthog.anonymous)}** anonymous, **${usd(posthog.identified)}** identified.\n`,
		);
	}
	const lines = featureLines(volume, sum(Object.values(EVENTS_LAYOUT)));
	const here = sum(lines.map((line) => line.plovent));
	const theirs = sum(lines.map((line) => line.posthog ?? 0));
	console.log("Features, at the scenario below:\n");
	console.log("| Feature | Use | Here | PostHog |");
	console.log("|---|---|---|---|");
	for (const line of lines) {
		console.log(
			`| ${line.feature} | ${line.usage} | ${usd(line.plovent)} | ${line.posthog === null ? "—" : usd(line.posthog)} |`,
		);
	}
	console.log(`| **All of them** | | **${usd(here)}** | **${usd(theirs)}** |\n`);
	const month = billed(
		together(
			core,
			asking(ask(tables, 7, "$browser")),
			UNMODELLED,
			...lines.map((line) => line.use),
		),
	);
	if (posthog) {
		console.log(
			`Billed with the core, 7-day windows: **${usd(month)}** here, **${usd(posthog.anonymous + theirs)}** at PostHog's anonymous price.\n`,
		);
	}
}

// ---------------------------------------------------------------------------
// Beside Amplitude and Mixpanel, and what the plan's allowances cover.

/** Volumes to set beside the others' plans: Mixpanel's stop at 20M, Amplitude's at 70M. */
const RIVAL_VOLUMES = [1e6, 2e6, 5e6, 10e6, 20e6, 50e6, 70e6, 100e6, 250e6];

const events = (n: number) =>
	n >= 1e9 ? `${+(n / 1e9).toFixed(2)}B` : `${+(n / 1e6).toFixed(1)}M`;
const planCell = (volume: number, plans: readonly Plan[]) => {
	const plan = planFor(volume, plans);
	return plan ? `${usd(plan.annual)} (${usd(plan.monthly)})` : "by quote";
};

console.log(`## Beside Amplitude and Mixpanel

Product analytics alone, by events a month: the core here, its questions over
7- and 90-day windows; PostHog's list, anonymous and identified; and the
smallest Amplitude Plus and Mixpanel Growth plan that covers the month, billed
a year at a time (monthly in brackets). Past their largest plan they sell by
quote. Both price every event alike.
`);
console.log(
	"| Events/month | Here, 7-day | 90-day | PostHog, anonymous | PostHog, identified | Amplitude Plus | Mixpanel Growth |",
);
console.log("|---|---|---|---|---|---|---|");
for (const volume of RIVAL_VOLUMES) {
	console.log(
		`| ${events(volume)} | **${usd(core(volume, 7))}** | ${usd(core(volume, 90))} | ${usd(posthogAnalyticsUsd(volume, false))} | ${usd(posthogAnalyticsUsd(volume, true))} | ${planCell(volume, AMPLITUDE_PLUS)} | ${planCell(volume, MIXPANEL_GROWTH)} |`,
	);
}

/** Each allowance the core draws on: its meter, its name, its unit, and what an event uses of it. */
const ALLOWANCES: Array<[keyof typeof METERS, string, string, number]> = [
	["workerRequests", "Workers requests", "requests", perEvent.requests],
	["workerCpuMs", "Workers CPU", "CPU-ms", CPU_MS_PER_EVENT],
	["objectRequests", "Durable Object requests", "requests", perEvent.objects],
	["pipelineTransformGb", "Pipelines, transform", "GB", perEvent.streamed / 1e9],
	["pipelineSinkGb", "Pipelines, sink", "GB", perEvent.streamed / 1e9],
	[
		"storedGbMonths",
		`R2 storage, ${MONTHS_KEPT} months kept`,
		"GB-months",
		(MONTHS_KEPT * parquetPerEvent) / 1e9,
	],
	["compactedGb", "Compaction", "GB", parquetPerEvent / 1e9],
];
const covered = ALLOWANCES.map(([meter, name, unit, use]) => ({
	meter,
	name,
	unit,
	events: METERS[meter].included / use,
}));
const pastAll = atListPrice(
	Object.fromEntries(ALLOWANCES.map(([meter, , , use]) => [meter, use * 1e6])),
);

console.log(`\n## What the plan's allowances cover

The Workers Paid plan's $${METERS.plan.price} a month brings allowances that are the
account's, shared by every Worker and every site it runs. Each, in events a month
at the core's measured use:
`);
console.log("| Allowance | Included a month | Covers, events a month |");
console.log("|---|---|---|");
for (const allowance of covered) {
	console.log(
		`| ${allowance.name} | ${METERS[allowance.meter].included.toLocaleString("en-US")} ${allowance.unit} | ${events(allowance.events)} |`,
	);
}
console.log(`
So ingest and storage cost the plan alone to about ${events(Math.min(...covered.map((allowance) => allowance.events)))} events a
month, and ${usd(pastAll)} a million events past every allowance. Questions draw on
R2 SQL's own ${METERS.scannedBytes.included / 1e9} GB of scans a month.
`);

console.log(`## The features' scenario\n\n${SCENARIO}\n`);

console.log(`Billed as Cloudflare bills: each meter's free allowance taken once from the
month's whole use, and R2's storage and operations and Durable Objects' requests
rounded up past it to a whole unit — a GB-month, a million operations — as their
pricing pages say they bill; the rest as used. Left out, each small or
unmeasured: Durable Object duration, storage and rows written; the core's Class A
and catalog operations, inside their free allowances at a five-minute roll, which
the bill with the features takes as the whole of them; and Workers CPU on Workers
rather than Node. Also left out, as they depend on what a team sets up: AI
evaluations, a judged run on Workers AI's default model about $0.36 a thousand,
at most EVALUATION_DAILY_RUNS a day; prompts, fetched from each location's cache
for 60 s, a miss one library object call; and subscriptions, experiments' daily
points, logs alerts and data modeling's runs, each a priced Basin SQL read held
to its own daily budget (ALERTS_DAILY_BYTES, EXPERIMENT_DAILY_BYTES,
MODELING_DAILY_BYTES), logs alerts at least about $0.22 a project a month. The
cache would lower the questions' line. PostHog's price
includes hosting, operations and support; this is the Cloudflare bill of a
deployment run by its owner.`);
