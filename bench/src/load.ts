/**
 * Sends realistic traffic at a deployed endpoint, and says what came back.
 *
 * This exists to put enough events in a real Iceberg table to measure things
 * that only show up at volume — whether R2 SQL prunes columns, what a stream's
 * sustained throughput actually is, how long an event takes to become
 * queryable. A general load generator would do the throughput part, but not
 * the first: **the events have to be shaped like real events.**
 *
 * The query layer's scan measurements, made on local Parquet with DuckDB,
 * moved substantially when the data's identity was made realistic, because `person_id` is a 36-character UUID and the single
 * largest column in the table. Traffic whose `distinct_id` is a counter
 * compresses far better than traffic from real visitors, so a pruning ratio
 * measured against it would not transfer to anyone's real table. This reuses
 * `generate.ts` — the same generator `bench` and those measurements use — so what
 * lands is comparable to what was modelled.
 *
 * Nothing here is a benchmark of Cloudflare. It is a way to fill a table and
 * watch the ingest path while it fills.
 *
 * Usage:
 *   node --experimental-strip-types bench/src/load.ts \
 *     --url https://your-worker.workers.dev --token phc_... \
 *     [--events 1000000] [--batch 500] [--concurrency 8] [--batching stream|session|browser]
 */

import { DEFAULT_PROFILE, generateBatches, type TrafficProfile } from "./generate.ts";

function arg(name: string, fallback: string): string {
	const index = process.argv.indexOf(`--${name}`);
	return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}
const num = (name: string, fallback: number) => Number(arg(name, String(fallback)));

const URL_ARG = arg("url", "");
const TOKEN = arg("token", "");
const EVENTS = num("events", 1_000_000);
const BATCH = num("batch", 500);
const CONCURRENCY = num("concurrency", 8);
const PATH = arg("path", "/posthog/e/");
/** `stream`, `session` or `browser`: how events become requests. See `TrafficProfile`. */
const BATCHING = arg("batching", "stream") as NonNullable<TrafficProfile["batching"]>;

if (!URL_ARG || !TOKEN) {
	console.error("Needs --url and --token. See the header of this file.");
	process.exit(2);
}

const endpoint = `${URL_ARG.replace(/\/$/, "")}${PATH}`;

/**
 * Traffic that looks like a product's, not like a load test's: returning
 * visitors, sessions of several events, some of whom identify. The returning
 * rate is what decides how many distinct persons the table ends up with, and
 * therefore how the identifier columns compress.
 */
const profile: TrafficProfile = {
	...DEFAULT_PROFILE,
	events: EVENTS,
	batch_size: BATCH,
	batching: BATCHING,
	// posthog-js's default, so most anonymous events are personless and the
	// mix of personful to personless is the one a real deployment sees.
	person_profiles: "identified_only",
};

interface Outcome {
	ms: number;
	status: number;
	events: number;
	ok: boolean;
}

const outcomes: Outcome[] = [];
let sent = 0;
let failed = 0;
const errors = new Map<string, number>();

const started = Date.now();
let lastReport = started;

function report(final = false): void {
	const elapsed = (Date.now() - started) / 1000;
	const rate = sent / elapsed;
	const done = ((sent / EVENTS) * 100).toFixed(1);
	const line =
		`  ${sent.toLocaleString("en-US")}/${EVENTS.toLocaleString("en-US")} events (${done}%)  ` +
		`${rate.toFixed(0)}/s  ${elapsed.toFixed(0)}s elapsed` +
		(failed > 0 ? `  ${failed} failed` : "");
	console.log(final ? line : `${line}  …`);
}

const batches = generateBatches(profile);

/**
 * One sender. Pulls batches from the shared generator until it is exhausted,
 * so the workers share the traffic rather than each generating their own —
 * which also keeps the visitor pool, and therefore the cardinality, realistic
 * across the whole run.
 */
async function sender(): Promise<void> {
	for (;;) {
		const next = batches.next();
		if (next.done) return;
		const events = next.value.events;
		const body = JSON.stringify({ api_key: TOKEN, batch: events });

		const at = Date.now();
		try {
			const response = await fetch(endpoint, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body,
			});
			// The body has to be read or the connection is not reused, which
			// quietly halves throughput.
			await response.text();
			const ms = Date.now() - at;
			outcomes.push({ ms, status: response.status, events: events.length, ok: response.ok });
			if (response.ok) {
				sent += events.length;
			} else {
				failed += events.length;
				errors.set(`HTTP ${response.status}`, (errors.get(`HTTP ${response.status}`) ?? 0) + 1);
				// A refused batch is usually the stream's rate limit. Backing off
				// rather than hammering is both kinder and more informative: the
				// rate it settles at is the ceiling.
				if (response.status === 429 || response.status >= 500) {
					await new Promise((resolve) => setTimeout(resolve, 1_000));
				}
			}
		} catch (error) {
			failed += events.length;
			const key = error instanceof Error ? error.message.slice(0, 60) : "unknown";
			errors.set(key, (errors.get(key) ?? 0) + 1);
			await new Promise((resolve) => setTimeout(resolve, 500));
		}

		if (Date.now() - lastReport > 10_000) {
			lastReport = Date.now();
			report();
		}
	}
}

function percentile(values: number[], p: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const index = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
	return sorted[index] as number;
}

console.log(`\nSending ${EVENTS.toLocaleString("en-US")} events to ${endpoint}`);
console.log(
	BATCHING === "stream"
		? `  ${BATCH} per batch, ${CONCURRENCY} concurrent senders\n`
		: `  batched per ${BATCHING === "session" ? "session" : "browser flush"}, one person a request, ${CONCURRENCY} concurrent senders\n`,
);

await Promise.all(Array.from({ length: CONCURRENCY }, () => sender()));

const elapsed = (Date.now() - started) / 1000;
const latencies = outcomes.filter((o) => o.ok).map((o) => o.ms);

console.log(`\n# Load run\n`);
console.log(`| | |`);
console.log(`|---|---|`);
console.log(`| Events accepted | ${sent.toLocaleString("en-US")} |`);
console.log(`| Events failed | ${failed.toLocaleString("en-US")} |`);
console.log(`| Requests | ${outcomes.length.toLocaleString("en-US")} |`);
console.log(`| Wall clock | ${elapsed.toFixed(1)}s |`);
console.log(`| **Throughput** | **${(sent / elapsed).toFixed(0)} events/s** |`);
console.log(`| Batching | ${BATCHING === "stream" ? `${BATCH} per request` : BATCHING} |`);
console.log(`| Concurrent senders | ${CONCURRENCY} |`);
console.log(`| Latency p50 | ${percentile(latencies, 50)} ms |`);
console.log(`| Latency p95 | ${percentile(latencies, 95)} ms |`);
console.log(`| Latency p99 | ${percentile(latencies, 99)} ms |`);
console.log(`| Latency max | ${percentile(latencies, 100)} ms |`);

if (errors.size > 0) {
	console.log(`\n## What went wrong\n`);
	for (const [key, count] of [...errors].sort((a, b) => b[1] - a[1])) {
		console.log(`- ${key}: ${count} requests`);
	}
	console.log(
		`\nA sustained 429 or 503 is the stream's rate limit, and the throughput\n` +
			`above is then the ceiling rather than what the senders could manage.`,
	);
}

console.log(`
Latency here is per *batch*, from this machine, so it carries the round trip to
the edge as well as the Worker's own time. It is not the number a single SDK
event sees — it is what a sender pushing this hard experiences.
`);
