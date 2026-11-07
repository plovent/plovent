/**
 * How long an exception takes to be seen, step 1 of the urgent errors path
 * (research/follow-ups.md): no product change, only a measurement. Each
 * probe captures an `$exception` of its own, a new issue, and times it from
 * the capture's answer to
 * - **live**: its issue in `GET /v0/error_tracking/issues`, as the issues
 *   shards linked it (polled every 250 ms);
 * - **notice**: the issue-created notice run by an internal destination
 *   hearing only probes, by the time its log entry says (the destination
 *   prints; no webhook leaves the deployment);
 * - **committed**: its issue in the `error_issues` question, read from the
 *   events table (polled every 10 s).
 *
 *   node --experimental-strip-types scripts/probe-error-latency.ts \
 *     --api-token-file infra/.api-token [--count 3] [--timeout-minutes 20] [--remove]
 *
 * The token needs `hog_function:write`, `error_tracking:read` and
 * `query:read`. The destination, "Latency probe", is made once and kept for
 * the next run; `--remove` deletes it after. The notice's time is the
 * deployment's clock and the others this machine's, so it is off by their
 * skew. The numbers are printed, and as JSON last.
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { parseJsonc } from "./setup-access.ts";

const { values } = parseArgs({
	options: {
		"api-token-file": { type: "string" },
		count: { type: "string", default: "1" },
		"timeout-minutes": { type: "string", default: "20" },
		remove: { type: "boolean", default: false },
	},
});
if (!values["api-token-file"]) throw new Error("--api-token-file names a token's file");
const TOKEN = readFileSync(values["api-token-file"], "utf8").trim();
const config = parseJsonc(readFileSync("apps/edge-self/wrangler.jsonc", "utf8")) as {
	vars: { PUBLIC_URL: string; PROJECT_TOKEN: string };
};
const BASE = config.vars.PUBLIC_URL;
const PROJECT_TOKEN = config.vars.PROJECT_TOKEN;
const COUNT = Number(values.count);
const TIMEOUT_MS = Number(values["timeout-minutes"]) * 60_000;
const TYPE = "PloventLatencyProbe";
const NAME = "Latency probe";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// oxlint-disable-next-line no-explicit-any -- a probe reads each answer as the docs give it
async function api(method: string, path: string, body?: unknown): Promise<any> {
	const response = await fetch(`${BASE}${path}`, {
		method,
		headers: {
			authorization: `Bearer ${TOKEN}`,
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const text = await response.text();
	if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 400)}`);
	return text ? JSON.parse(text) : null;
}

/** The destination hearing probes' issue-created notices: found, or made. */
async function destination(): Promise<string> {
	const listed = await api("GET", "/v0/hog_functions?type=internal_destination");
	const found = (listed.hog_functions as Array<{ id: string; name: string }>).find(
		(f) => f.name === NAME,
	);
	if (found) return found.id;
	const made = await api("POST", "/v0/hog_functions", {
		name: NAME,
		description:
			"scripts/probe-error-latency.ts: prints each probe's issue-created notice, sends nothing",
		type: "internal_destination",
		enabled: true,
		hog: "print('probe notice', event.properties.$exception_values)",
		filters: {
			events: [{ id: "$error_tracking_issue_created", type: "events" }],
			properties: [{ key: "$exception_types", value: TYPE, operator: "icontains", type: "event" }],
		},
	});
	return made.id as string;
}

interface Timing {
	probe: string;
	issue: string | null;
	live_ms: number | null;
	notice_ms: number | null;
	committed_ms: number | null;
}

async function probe(fn: string): Promise<Timing> {
	const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
	const message = `latency probe ${id}`;
	const sent = Date.now();
	const captured = await fetch(`${BASE}/posthog/i/v0/e/`, {
		method: "POST",
		headers: { "content-type": "application/json", "user-agent": "plovent-latency-probe/1" },
		body: JSON.stringify({
			api_key: PROJECT_TOKEN,
			event: "$exception",
			distinct_id: "plovent-latency-probe",
			properties: {
				$lib: "plovent-latency-probe",
				$exception_list: [
					{ type: TYPE, value: message, mechanism: { handled: false, type: "generic" } },
				],
			},
		}),
	});
	if (!captured.ok) throw new Error(`capture: ${captured.status} ${await captured.text()}`);
	const t0 = Date.now();
	const timing: Timing = {
		probe: id,
		issue: null,
		live_ms: null,
		notice_ms: null,
		committed_ms: null,
	};
	const deadline = t0 + TIMEOUT_MS;
	const after = new Date(sent - 5_000).toISOString();

	const live = (async () => {
		while (Date.now() < deadline && timing.live_ms === null) {
			const listed = await api("GET", "/v0/error_tracking/issues?limit=50");
			const issue = (
				listed.issues as Array<{ id: string; name: string; description?: string }>
			).find((i) => `${i.name} ${i.description ?? ""}`.includes(id));
			if (issue) {
				timing.issue = issue.id;
				timing.live_ms = Date.now() - t0;
			} else await sleep(250);
		}
	})();
	const notice = (async () => {
		while (Date.now() < deadline && timing.notice_ms === null) {
			const logs = await api(
				"GET",
				`/v0/hog_functions/${fn}/logs?search=${encodeURIComponent(id)}&after=${encodeURIComponent(after)}`,
			);
			const entry = (logs.results as Array<{ timestamp: string }>)[0];
			if (entry) timing.notice_ms = Date.parse(entry.timestamp) - t0;
			else await sleep(1_000);
		}
	})();
	const committed = (async () => {
		while (Date.now() < deadline && timing.committed_ms === null) {
			const answer = await api("POST", "/v0/query", {
				kind: "error_issues",
				// Its own times: a relative window ends at the last whole five minutes.
				window: {
					from: new Date(sent - 3_600_000).toISOString(),
					to: new Date(Date.now() + 60_000).toISOString(),
				},
				search: id,
				refresh: true,
			});
			if ((answer.results?.issues as unknown[] | undefined)?.length)
				timing.committed_ms = Date.now() - t0;
			else await sleep(10_000);
		}
	})();
	await Promise.all([live, notice, committed]);
	return timing;
}

const fn = await destination();
console.log(
	`destination ${fn}; ${COUNT} probe(s) to ${BASE}, up to ${values["timeout-minutes"]} min each`,
);
const timings: Timing[] = [];
for (let i = 0; i < COUNT; i++) {
	const timing = await probe(fn);
	const s = (ms: number | null) => (ms === null ? "never" : `${(ms / 1000).toFixed(2)} s`);
	console.log(
		`${timing.probe}: live ${s(timing.live_ms)}, notice ${s(timing.notice_ms)}, committed ${s(timing.committed_ms)}`,
	);
	timings.push(timing);
}
if (values.remove) {
	await api("DELETE", `/v0/hog_functions/${fn}`).catch(() =>
		api("PATCH", `/v0/hog_functions/${fn}`, { deleted: true }),
	);
	console.log(`destination ${fn} removed`);
}
console.log(JSON.stringify({ at: new Date().toISOString(), base: BASE, timings }));
