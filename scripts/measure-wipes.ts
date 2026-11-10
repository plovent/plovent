/**
 * How fast an erasure wipes a person of many ids, measured on a deployment:
 * makes a test person of `--ids` distinct ids (an `$identify` each, merging
 * a fresh anonymous id into them, sent to `/batch/`), waits until the person
 * holds them all, erases them (`POST /v0/persons/erase`), and times the
 * route and then the queue's alarm wiping the rest, page by page, from
 * `GET /v0/erasures`' `wiping`. The person is synthetic and erased by the
 * run. Reads its tokens from files and the deployment's config, and prints
 * no secret.
 *
 *   node --experimental-strip-types scripts/measure-wipes.ts \
 *     --token-file <a token with person:write> [--ids 5000] [--wait <minutes, 120>]
 *     [--person <a run's distinct id, to take it up>]
 */

import { readFileSync } from "node:fs";
import { parseJsonc } from "./setup-access.ts";
import { option } from "./r2-sql-direct.ts";

const USAGE =
	"node --experimental-strip-types scripts/measure-wipes.ts --token-file <file> [--ids 5000] [--wait 120]";
const token = readFileSync(option("token-file", USAGE), "utf8").trim();
const given = (name: string, fallback: number) => {
	const at = process.argv.indexOf(`--${name}`);
	return at >= 0 ? Number(process.argv[at + 1]) : fallback;
};
const count = given("ids", 5_000);
/** How long to wait for the person to hold every id: merges into one person are applied one at a time. */
const waitMs = given("wait", 120) * 60_000;
const config = parseJsonc(readFileSync("apps/edge-self/wrangler.jsonc", "utf8")) as {
	vars: { PUBLIC_URL: string; PROJECT_TOKEN: string };
};
const base = config.vars.PUBLIC_URL.replace(/\/+$/, "");
const projectToken = config.vars.PROJECT_TOKEN;

/** What the API answers, as far as this reads it. */
interface Answer {
	person?: { distinct_ids?: string[] };
	request_id?: string;
	erased?: { objects?: number; distinct_ids?: string[] };
	hidden?: Record<string, unknown>;
	wiping?: Array<{ id: string; objects: number; wiped: number }>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const stamp = () => new Date().toISOString().slice(11, 19);
const api = async (method: string, path: string, body?: unknown) => {
	const response = await fetch(`${base}${path}`, {
		method,
		headers: {
			authorization: `Bearer ${token}`,
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const text = await response.text();
	let json: Answer | null = null;
	try {
		json = JSON.parse(text) as Answer;
	} catch {}
	return { status: response.status, json, text };
};

// `--person <distinct id>` takes up a run's person whose events were sent: nothing is sent again.
const resumed = process.argv.indexOf("--person");
const run = crypto.randomUUID().slice(0, 8);
const main = resumed >= 0 ? (process.argv[resumed + 1] ?? "") : `wipe-measure-${run}`;
console.log(
	resumed >= 0
		? `${stamp()} taking up ${main}, of ${count} distinct ids`
		: `${stamp()} making a test person of ${count} distinct ids (${main})`,
);
const BATCH = 250;
const sent = Date.now();
for (let from = resumed < 0 ? 0 : count; from < count; from += BATCH) {
	const batch = Array.from({ length: Math.min(BATCH, count - from) }, (_, i) => ({
		event: "$identify",
		distinct_id: main,
		uuid: crypto.randomUUID(),
		timestamp: new Date().toISOString(),
		properties: { $anon_distinct_id: `wipe-measure-${run}-anon-${from + i}`, $lib: "measure" },
	}));
	const response = await fetch(`${base}/batch/`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ api_key: projectToken, batch }),
	});
	if (!response.ok) {
		console.error(`capture answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
		process.exit(1);
	}
}
console.log(
	`${stamp()} sent in ${((Date.now() - sent) / 1000).toFixed(1)} s; waiting for the person to hold them`,
);

let held = 0;
for (let waited = 0; waited < waitMs; waited += 10_000) {
	const found = await api("GET", `/v0/persons?distinct_id=${encodeURIComponent(main)}`);
	held = found.json?.person?.distinct_ids?.length ?? 0;
	if (held >= count + 1) break;
	if (waited % 60_000 === 0) console.log(`${stamp()}   holds ${held} (${found.status})`);
	await sleep(10_000);
}
console.log(`${stamp()} the person holds ${held} distinct ids`);

const erasing = Date.now();
const erased = await api("POST", "/v0/persons/erase", { distinct_id: main });
const routeMs = Date.now() - erasing;
if (erased.status !== 200) {
	console.error(`erase answered ${erased.status}: ${erased.text.slice(0, 300)}`);
	process.exit(1);
}
const request = erased.json?.request_id;
console.log(
	`${stamp()} erased by the route in ${(routeMs / 1000).toFixed(1)} s: objects ${erased.json?.erased?.objects}, distinct ids ${erased.json?.erased?.distinct_ids?.length}`,
);
for (const [table, hidden] of Object.entries(erased.json?.hidden ?? {}))
	console.log(`    hidden in ${table}: ${JSON.stringify(hidden)}`);

const first = Date.now();
let last = -1;
for (let waited = 0; waited < 45 * 60_000; waited += 5_000) {
	const status = await api("GET", "/v0/erasures");
	const mine = (status.json?.wiping ?? []).find((w) => w.id === request);
	if (!mine) {
		console.log(
			`${stamp()} wiped, ${((Date.now() - first) / 1000).toFixed(0)} s after the route answered`,
		);
		process.exit(0);
	}
	if (mine.wiped !== last) {
		console.log(
			`${stamp()}   ${mine.wiped} of ${mine.objects} wiped, ${((Date.now() - first) / 1000).toFixed(0)} s in`,
		);
		last = mine.wiped;
	}
	await sleep(5_000);
}
console.log(`${stamp()} still wiping after 45 minutes`);
