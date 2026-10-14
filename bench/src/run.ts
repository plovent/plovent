/**
 * Runs the in-process simulation across a spread of traffic shapes and prints
 * the Durable Object touch ratio for each.
 *
 * Usage:
 *   node --experimental-strip-types bench/src/run.ts [--events 200000]
 */

import { PRICING } from "@plovent/schema";
import { DEFAULT_PROFILE, type TrafficProfile } from "./generate.ts";
import { type SimulationResult, simulate } from "./simulate.ts";

function arg(name: string, fallback: number): number {
	const index = process.argv.indexOf(`--${name}`);
	if (index < 0) return fallback;
	const value = Number(process.argv[index + 1]);
	return Number.isFinite(value) ? value : fallback;
}

const events = arg("events", 200_000);

/**
 * The spread matters more than any single run. The touch ratio is dominated by
 * how many visitors are returning and how many events a session holds, and
 * those vary enormously between a docs site and a logged-in product.
 */
const SCENARIOS: Array<{ name: string; profile: Partial<TrafficProfile> }> = [
	{
		name: "Product (logged-in, returning users, long sessions)",
		profile: { returning_rate: 0.85, identify_rate: 0.2, mean_events_per_session: 20 },
	},
	{
		name: "Marketing site (mostly new visitors, short sessions)",
		profile: { returning_rate: 0.3, identify_rate: 0.02, mean_events_per_session: 3 },
	},
	{
		name: "Mixed (the default assumption)",
		profile: {},
	},
	{
		name: "Worst case (every visitor new, one event each)",
		profile: { returning_rate: 0, identify_rate: 0, mean_events_per_session: 1, batch_size: 1 },
	},
	{
		name: "Mixed, posthog-js defaults (anonymous events personless)",
		profile: { person_profiles: "identified_only" },
	},
	{
		name: "Worst case, posthog-js defaults (anonymous events personless)",
		profile: {
			returning_rate: 0,
			identify_rate: 0,
			mean_events_per_session: 1,
			batch_size: 1,
			person_profiles: "identified_only",
		},
	},
	{
		name: "Best case (small returning population, long sessions, big batches)",
		profile: {
			returning_rate: 0.95,
			identify_rate: 0.05,
			mean_events_per_session: 40,
			batch_size: 50,
		},
	},
];

const results: Array<{ name: string; result: SimulationResult }> = [];

for (const scenario of SCENARIOS) {
	const profile: TrafficProfile = { ...DEFAULT_PROFILE, events, ...scenario.profile };
	results.push({ name: scenario.name, result: await simulate(profile) });
}

console.log(`\n# Durable Object touch ratio by traffic shape\n`);
console.log(`${events.toLocaleString("en-US")} events per scenario, simulated in-process.\n`);
console.log(
	"| Scenario | Returning | Events/session | DO touches | Per event | **Per request** | Cache hits | Person writes |",
);
console.log("|---|---|---|---|---|---|---|---|");

for (const { name, result } of results) {
	const p = result.profile;
	const perRequest = result.requests > 0 ? result.do_touches / result.requests : 0;
	console.log(
		`| ${name} | ${(p.returning_rate * 100).toFixed(0)}% | ${p.mean_events_per_session} | ` +
			`${result.do_touches.toLocaleString("en-US")} | **${result.touch_ratio.toFixed(4)}** | ` +
			`**${perRequest.toFixed(2)}** | ` +
			`${result.cache_hits.toLocaleString("en-US")} | ` +
			`${result.person_writes.toLocaleString("en-US")} |`,
	);
}

console.log(`
Person writes are \`persons\` rows, and the most delivery alarms there can be:
a PersonDO sends a burst of writes to one person as one row, from one alarm.

**Read both ratios.** Per event is the cost question, and the answer is good:
most events resolve from cache and touch nothing. Per request is the *latency*
question, and it is a different answer — a batch carries many events, so one
uncached visitor in it is enough to make the whole request wait. Above 1.0, the
typical SDK request waits on at least one Durable Object round trip before it
is acknowledged, and a Durable Object lives in one colo: a visitor in Sydney
whose object is in Frankfurt pays that RTT on the acknowledgement path.

This is the structural difference from PostHog, which acknowledges after its
Kafka write and resolves identity afterwards in a consumer. We resolve first.
The trade buys exactly-resolved identity at write time; it costs latency that
is invisible in the per-event ratio. See \`research/performance.md\`.`);

/**
 * What the ratio costs. This uses only the simulated ratio and verified list
 * prices — no assumptions about duration or row counts, which the deployed
 * harness has to measure.
 */
console.log(`\n## What the Durable Object line costs, by monthly event volume\n`);
console.log("| Events/month | Scenario | DO requests | Billable | Cost |");
console.log("|---|---|---|---|---|");

const VOLUMES = [10e6, 100e6, 250e6];
const INCLUDED_DO_REQUESTS = 1e6;

for (const volume of VOLUMES) {
	for (const { name, result } of results) {
		const requests = volume * result.touch_ratio;
		const billable = Math.max(0, requests - INCLUDED_DO_REQUESTS);
		const usd = (billable / 1e6) * PRICING.durableObjects.perMillionRequests.value;
		console.log(
			`| ${(volume / 1e6).toFixed(0)}M | ${name.split(" (")[0]} | ` +
				`${Math.round(requests).toLocaleString("en-US")} | ` +
				`${Math.round(billable).toLocaleString("en-US")} | $${usd.toFixed(2)} |`,
		);
	}
}

const mixed = results.find((r) => r.name.startsWith("Mixed"))?.result;
if (mixed) {
	console.log(`
## What this means

At the mixed profile, ${(mixed.touch_ratio * 100).toFixed(2)}% of events need a Durable Object.
The rest resolve from cache. ${mixed.distinct_persons.toLocaleString("en-US")} distinct persons
were created across ${mixed.events.toLocaleString("en-US")} events in ${mixed.requests.toLocaleString("en-US")} requests.

Person writes cost more than their touch. Each can set the alarm that delivers
the person to the \`persons\` table — another billed request — and delivery
records itself in a row write. At the mixed profile that is at most
${(mixed.person_writes / mixed.events).toFixed(4)} alarms per event, on top of the touches above; less in
practice, since one alarm sends a minute's writes to a person as one row.

Caveats, and they are not small:
- The simulated cache never expires. The real resolver's cache is per-colo with a
  5-minute TTL, so production will do worse. This is a lower bound.
- Latency is not simulated at all.
- Cost figures need the deployed harness; this establishes the structural ratio
  only, which is the input the cost model was missing.
`);
}
