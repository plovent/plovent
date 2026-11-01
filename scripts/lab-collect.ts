/**
 * A run's summary built here from what its load objects saved to R2, for a
 * run whose load generator is gone before it summed them (stopped early by
 * deleting the Worker, say): the same merge `RunDO` does, over
 * `runs/<run>/partials/` read with Cloudflare's API.
 *
 *   set -a; . ./.env; set +a
 *   node --experimental-strip-types scripts/lab-collect.ts --run <id> \
 *     --target <lab url> --token <phc> [--suite] [--events 250000] [--stopped-at <iso>]
 *
 * Writes research/lab-runs/<run>/summary.json. What a load object recorded
 * after its last save, before the stop, is not there: the summary says so.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ALL_ARMS, DEFAULT_REGIONS, runConfigOf } from "../packages/lab/src/config.ts";
import { emptyHistogram, merge, quantile } from "../packages/lab/src/histogram.ts";
import { mergeCells } from "../packages/lab/src/records.ts";
import { SCENARIOS } from "../packages/lab/src/scenarios.ts";
import type { Cell, Summary } from "../packages/lab/src/summary.ts";

const { values } = parseArgs({
	options: {
		run: { type: "string" },
		target: { type: "string" },
		token: { type: "string" },
		suite: { type: "boolean", default: false },
		events: { type: "string", default: "250000" },
		bucket: { type: "string", default: "plovent-lab-results" },
		"stopped-at": { type: "string" },
	},
});
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
if (!ACCOUNT || !TOKEN || !values.run || !values.target || !values.token) {
	throw new Error("--run, --target, --token, and CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN");
}
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/r2/buckets/${values.bucket}`;
const headers = { authorization: `Bearer ${TOKEN}` };
const prefix = `runs/${values.run}/partials/`;

const keys: string[] = [];
let cursor: string | undefined;
do {
	const url = new URL(`${API}/objects`);
	url.searchParams.set("prefix", prefix);
	url.searchParams.set("per_page", "1000");
	if (cursor) url.searchParams.set("cursor", cursor);
	const body = (await (await fetch(url, { headers })).json()) as {
		result: Array<{ key: string }>;
		result_info?: { cursor?: string; is_truncated?: boolean };
	};
	keys.push(...body.result.map((one) => one.key));
	cursor = body.result_info?.is_truncated ? body.result_info.cursor : undefined;
} while (cursor);
console.error(`${keys.length} partials`);

interface Partial {
	cells: Cell[];
	worker: Summary["workers"][string];
}
const partials: Array<[string, Partial]> = [];
let next = 0;
await Promise.all(
	Array.from({ length: 24 }, async () => {
		while (next < keys.length) {
			const key = keys[next++] as string;
			for (let attempt = 0; attempt < 4; attempt++) {
				const response = await fetch(`${API}/objects/${encodeURIComponent(key)}`, { headers });
				if (response.ok) {
					partials.push([
						key.slice(prefix.length).replace(/\.json$/, ""),
						(await response.json()) as Partial,
					]);
					break;
				}
				await new Promise((done) => setTimeout(done, 500 * 2 ** attempt));
			}
		}
	}),
);

let cells: Cell[] = [];
const workers: Summary["workers"] = {};
const queue = emptyHistogram();
for (const [name, partial] of partials) {
	cells = mergeCells([...cells, ...partial.cells], prefix);
	workers[name] = partial.worker;
	for (const cell of partial.cells) if (cell.queue) merge(queue, cell.queue);
}

const config = runConfigOf({
	run: values.run,
	target: values.target,
	token: values.token,
	...(values.suite
		? { arms: ALL_ARMS, scenarios: SCENARIOS.map((one) => one.id), regions: DEFAULT_REGIONS }
		: {}),
	eventsPerCell: Number(values.events),
});
const queueP95Ms = quantile(queue, 0.95);
const lost = Object.values(workers).reduce((n, one) => n + one.lostState, 0);
const summary: Summary = {
	version: 1,
	config,
	// A run is named for its start, in UTC: lab-YYYYMMDDHHMMSS.
	startedAt: startOf(values.run),
	finishedAt: values["stopped-at"] ?? new Date().toISOString(),
	stages: config.stages.map((stage) => ({
		name: stage.name,
		startedAt: null,
		endedAt: null,
		eventsSent: 0,
	})),
	cells,
	generator: { queueP95Ms, saturated: queueP95Ms !== null && queueP95Ms > 50 },
	warnings: [
		`Collected from ${partials.length} saved partials after the run was stopped early: what a load object recorded after its last save is missing, so its last scenarios are undercounted or absent.`,
		...(lost > 0 ? [`${lost} load object restart(s): the visits in flight then were lost.`] : []),
	],
	workers,
};
function startOf(run: string): string {
	const m = /(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(run);
	return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : new Date().toISOString();
}

const dir = join("research", "lab-runs", values.run);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "summary.json"), JSON.stringify(summary));
console.log(`wrote ${join(dir, "summary.json")}: ${cells.length} cells`);
