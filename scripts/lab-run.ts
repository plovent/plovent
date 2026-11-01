/**
 * Drives the ingest lab's load generator (packages/lab, research/ingest-lab.md):
 * starts a run, follows it, and downloads its summary to
 * `research/lab-runs/<run>/summary.json`.
 *
 *   pnpm lab:run start --url https://plovent-lab-loadgen.<sub>.workers.dev \
 *     --key-file <file holding LAB_KEY> --target https://plovent-lab.<sub>.workers.dev \
 *     --token phc_… [--arms a,b,c] [--scenarios browser-bounce,app-restart] \
 *     [--events 1000000] [--rate 2000] [--spike 20000] [--spike-share 0.2] \
 *     [--regions wnam,enam,weur,apac] \
 *     [--workers n] [--latency 1500] [--max-objects 4000] [--seed n] [--run name] \
 *     [--smoke | --suite | --soak [--minutes 90]] [--sizing-from <run>] [--no-follow]
 *   pnpm lab:run follow <run> --url … --key-file …
 *   pnpm lab:run stop <run> --url … --key-file … [--no-follow]
 *   pnpm lab:run summary <run> --url … --key-file …
 *
 * Unless `--workers` is given, the run counts its load objects from its rate
 * (packages/lab/src/plan.ts): each holds 6 connections, so at `--latency`
 * ms an answer (1,500 unless set) it moves so many requests a second. A run
 * whose sends waited for a connection past 50 ms at p95 ends in a loud
 * warning and exit code 3: its latencies are partly the generator's.
 *
 * `--soak` is arms h, d and i only, every browser scenario at once
 * (`browser-mix`), at a steady `--rate` (2,000 events a second) for
 * `--minutes` (90), from wnam, enam, weur and apac.
 *
 * `--sizing-from <run>` sizes the load objects by that run's answer times,
 * by scenario (research/lab-runs/<run>/summary.json); without it, by the
 * last suite's (`MEASURED_LATENCY_MS`). A scenario is sized the same alone
 * as in the suite, so `--suite --scenarios browser-errors,late-retry` runs
 * them as the suite would.
 *
 * `--suite` is every arm in every scenario (late-retry included), from
 * wnam, enam, weur and apac, 250,000 events a cell unless `--events` says:
 *
 *   pnpm lab:run start --suite --events 250000 --url … --key-file … --target … --token …
 *
 * `--smoke` is a few thousand events from one load object at 200 a second,
 * in the two scenarios whose visits end within seconds: a check that the
 * pipeline holds together before a real run. An app's visits last minutes
 * (sessions, then a restart's resend minutes later), so a run with them
 * takes at least ten minutes however small. Nothing
 * secret is printed: the key is read from its file and sent as a header.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { quantiles } from "../packages/lab/src/histogram.ts";
import { ALL_ARMS, DEFAULT_REGIONS } from "../packages/lab/src/config.ts";
import { latencyFromSummary, type LoadPlan } from "../packages/lab/src/plan.ts";
import { SUITE_SCENARIOS } from "../packages/lab/src/scenarios.ts";
import type { RunConfig, Summary } from "../packages/lab/src/summary.ts";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		url: { type: "string" },
		"key-file": { type: "string" },
		target: { type: "string" },
		token: { type: "string" },
		run: { type: "string" },
		arms: { type: "string" },
		scenarios: { type: "string" },
		events: { type: "string" },
		rate: { type: "string" },
		spike: { type: "string" },
		"spike-share": { type: "string" },
		regions: { type: "string" },
		workers: { type: "string" },
		concurrency: { type: "string" },
		latency: { type: "string" },
		seed: { type: "string" },
		smoke: { type: "boolean", default: false },
		suite: { type: "boolean", default: false },
		soak: { type: "boolean", default: false },
		minutes: { type: "string" },
		"sizing-from": { type: "string" },
		"max-objects": { type: "string" },
		"no-follow": { type: "boolean", default: false },
	},
});

const [command, given] = positionals;
if (!command || !values.url || !values["key-file"]) {
	console.error(
		"usage: pnpm lab:run start|follow <run>|stop <run>|summary <run> --url <loadgen> --key-file <file> …",
	);
	process.exit(2);
}
const BASE = values.url.replace(/\/$/, "");
const KEY = readFileSync(values["key-file"], "utf8").trim();
const headers = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
/** The soak's arms: the two that answer first and the queue in front. */
const SOAK_ARMS = ["h", "d", "i"];
const list = (value: string | undefined) =>
	value
		?.split(",")
		.map((one) => one.trim())
		.filter(Boolean);

async function start(): Promise<string> {
	if (!values.target || !values.token) throw new Error("start needs --target and --token");
	const { smoke, suite, soak } = values;
	if ([smoke, suite, soak].filter(Boolean).length > 1) {
		throw new Error("one of --smoke, --suite or --soak");
	}
	const rate = Number(values.rate ?? (smoke ? 200 : 2_000));
	const spike = Number(values.spike ?? (smoke ? 400 : 20_000));
	// The spike's share of the events: 0.2 unless set. The peak takes the rest.
	const spikeShare = Number(values["spike-share"] ?? 0.2);
	if (!(spikeShare > 0 && spikeShare < 1)) throw new Error("--spike-share is between 0 and 1");
	const minutes = Number(values.minutes ?? 90);
	// The soak: arms h, d and i, every browser scenario at once, at a steady rate.
	const arms = list(values.arms) ?? (suite ? ALL_ARMS : soak ? SOAK_ARMS : undefined);
	const scenarios =
		list(values.scenarios) ??
		(smoke
			? ["browser-bounce", "server-sdk"]
			: suite
				? [...SUITE_SCENARIOS]
				: soak
					? ["browser-mix"]
					: undefined);
	const eventsPerCell = values.events
		? Number(values.events)
		: smoke
			? 2_000
			: suite
				? 250_000
				: soak
					? Math.round((rate * 60 * minutes) / (arms ?? ALL_ARMS).length)
					: 1_000_000;
	const regions =
		list(values.regions) ?? (smoke ? ["wnam"] : suite || soak ? DEFAULT_REGIONS : undefined);
	// A past run's answer times, by scenario, to size this one by.
	const sizing = values["sizing-from"]
		? latencyFromSummary(
				JSON.parse(
					readFileSync(join("research", "lab-runs", values["sizing-from"], "summary.json"), "utf8"),
				) as Summary,
			)
		: undefined;
	const config: Partial<RunConfig> & {
		assumedLatencyMs?: number;
		maxObjects?: number;
		latencyByScenario?: Record<string, number>;
	} = {
		target: values.target,
		token: values.token,
		...(values.run ? { run: values.run } : {}),
		...(arms ? { arms } : {}),
		...(scenarios ? { scenarios } : {}),
		eventsPerCell,
		stages: soak
			? [{ name: "steady", eventsPerSecond: rate, share: 1 }]
			: [
					{ name: "peak", eventsPerSecond: rate, share: 1 - spikeShare },
					{ name: "spike", eventsPerSecond: spike, share: spikeShare },
				],
		...(regions ? { regions } : {}),
		// Unset, the load objects are counted from the rate (packages/lab/src/plan.ts).
		...(values.workers ? { workersPerRegion: Number(values.workers) } : {}),
		...(values.latency ? { assumedLatencyMs: Number(values.latency) } : {}),
		...(sizing ? { latencyByScenario: sizing } : {}),
		...(values["max-objects"] ? { maxObjects: Number(values["max-objects"]) } : {}),
		...(values.concurrency ? { concurrency: Number(values.concurrency) } : {}),
		...(values.seed ? { seed: Number(values.seed) } : {}),
	};
	const response = await fetch(`${BASE}/runs`, {
		method: "POST",
		headers,
		body: JSON.stringify(config),
	});
	const answer = (await response.json()) as {
		run?: string;
		workers?: number;
		error?: string;
		plan?: LoadPlan | null;
	};
	if (!response.ok || !answer.run)
		throw new Error(`not started: ${answer.error ?? response.status}`);
	console.log(`started ${answer.run}: ${answer.workers} load objects`);
	const plan = answer.plan;
	if (plan) printPlan(plan);
	return answer.run;
}

/** What a run will do: its objects, and each stage's rate, reach, objects and time. */
function printPlan(plan: LoadPlan): void {
	console.log(
		`plan: ${plan.objects} load objects (${plan.perRegion} in each of ${plan.regions.join(", ")}), each ${plan.connections} connections kept to ${Math.round((plan.utilization ?? 1) * 100)}% busy; stages take ${(plan.durationMs / 60_000).toFixed(1)} min, then the last visits' tails`,
	);
	for (const need of plan.needs) {
		const short = need.reachesPerSecond < need.eventsPerSecond ? " (short of its rate)" : "";
		console.log(
			`  ${need.scenario} ${need.stage}: ${need.eventsPerSecond} events/s asked, ${need.reachesPerSecond} reached${short}; ${need.requestsPerSecond ?? "?"} requests/s of ${need.eventsPerRequest} events at ${need.latencyMs ?? plan.assumedLatencyMs} ms; ${need.objects} of ${need.needs} objects (set by ${need.limitedBy ?? "connections"}), ~${need.heldEventsPerObject ?? "?"} events held each; from ${(need.startOffsetMs / 60_000).toFixed(1)} min for ${(need.durationMs / 1000).toFixed(0)} s`,
		);
	}
	if (plan.limitedTo) {
		console.error(
			`!! held to ${plan.limitedTo} objects: stages that need more run slower (--max-objects)`,
		);
	}
}

interface Status {
	config?: RunConfig;
	workers: Record<
		string,
		{ requests: number; events: number; done: boolean; lostState: number; region: string }
	>;
	summary: string | null;
}

async function follow(run: string): Promise<void> {
	const began = Date.now();
	while (true) {
		const response = await fetch(`${BASE}/runs/${run}`, { headers });
		const status = (await response.json()) as Status;
		const workers = Object.values(status.workers);
		const total = status.config ? status.config.regions.length * status.config.workersPerRegion : 0;
		const requests = workers.reduce((n, one) => n + one.requests, 0);
		const events = workers.reduce((n, one) => n + one.events, 0);
		const lost = workers.reduce((n, one) => n + one.lostState, 0);
		const minutes = ((Date.now() - began) / 60_000).toFixed(1);
		console.log(
			`${minutes} min: ${workers.filter((one) => one.done).length}/${total} load objects done, ${requests.toLocaleString()} requests, ${events.toLocaleString()} events${lost ? `, ${lost} restarts` : ""}`,
		);
		if (status.summary) break;
		await new Promise((done) => setTimeout(done, 15_000));
	}
	await summary(run);
}

/**
 * Ends a run early: its load objects stop at their next alarm, write what
 * they recorded and report done; the summary follows, saying it stopped.
 */
async function stop(run: string): Promise<void> {
	const response = await fetch(`${BASE}/runs/${run}/stop`, { method: "POST", headers });
	const answer = (await response.json()) as { stopping?: number; error?: string };
	if (!response.ok) throw new Error(`not stopped: ${answer.error ?? response.status}`);
	console.log(`stopping ${run}: ${answer.stopping} load objects told, then the summary`);
}

async function summary(run: string): Promise<void> {
	const response = await fetch(`${BASE}/runs/${run}/summary`, { headers });
	if (!response.ok) throw new Error(`no summary yet: ${response.status}`);
	const text = await response.text();
	const dir = join("research", "lab-runs", run);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "summary.json"), text);
	const parsed = JSON.parse(text) as Summary;
	console.log(`summary: ${join(dir, "summary.json")}`);
	for (const warning of parsed.warnings ?? []) console.error(`!!! ${warning}`);
	console.log(
		"| Arm | Scenario | Requests | Distinct events | Abandoned | First send p50 / p95 ms | Claim p50 ms | Queue p95 ms |",
	);
	console.log("|---|---|---|---|---|---|---|---|");
	for (const cell of parsed.cells) {
		const first = quantiles(cell.latency.first);
		const waited = cell.queue ? quantiles(cell.queue).p95 : null;
		const claim = cell.server.dedupe ? quantiles(cell.server.dedupe).p50 : null;
		const requests = Object.values(cell.requests).reduce((n, one) => n + one, 0);
		console.log(
			`| ${cell.arm} | ${cell.scenario} | ${requests} | ${cell.distinctEvents} | ${cell.abandonedEvents} | ${Math.round(first.p50 ?? 0)} / ${Math.round(first.p95 ?? 0)} | ${claim === null ? "-" : Math.round(claim)} | ${waited === null ? "-" : Math.round(waited)} |`,
		);
	}
	// A saturated generator fails the run: its latencies are partly its own.
	if (parsed.generator?.saturated) process.exitCode = 3;
}

if (command === "start") {
	const run = await start();
	if (!values["no-follow"]) await follow(run);
} else if (command === "stop" && given) {
	await stop(given);
	if (!values["no-follow"]) await follow(given);
} else if (command === "follow" && given) await follow(given);
else if (command === "summary" && given) await summary(given);
else {
	console.error(`unknown command ${command}`);
	process.exit(2);
}
