/**
 * How long an exception takes to be seen, step 1 of the urgent errors path:
 * no product change, only a measurement. Each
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
 * the next run; `--remove` deletes it after. Whatever happens, a run ends by
 * resolving each probe's issue and erasing the probe's one visitor, so runs
 * leave nothing behind to find the next time. The notice's time is the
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
/** The one visitor every probe's exception comes from, erased after a run. */
const DISTINCT_ID = "plovent-latency-probe";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The deployment's 5xx answers while polling, counted and said, not fatal: one
 * a platform fault answers (a Durable Object reset, seen 2026-12-08) is asked
 * again at the next poll, and the run reports how many there were.
 */
let serverErrors = 0;
const tolerant = async <T>(ask: () => Promise<T>): Promise<T | null> => {
	try {
		return await ask();
	} catch (error) {
		if (!/: 5\d\d /u.test(String(error))) throw error;
		serverErrors += 1;
		console.log(`a poll answered ${String(error).slice(0, 160)}`);
		return null;
	}
};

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

/** Every probe begun, as it is begun: the teardown resolves the issue of one that died midway too. */
const begun: Timing[] = [];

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
			distinct_id: DISTINCT_ID,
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
	begun.push(timing);
	const deadline = t0 + TIMEOUT_MS;
	const after = new Date(sent - 5_000).toISOString();

	const live = (async () => {
		while (Date.now() < deadline && timing.live_ms === null) {
			const listed = await tolerant(() => api("GET", "/v0/error_tracking/issues?limit=50"));
			const issue =
				listed &&
				(listed.issues as Array<{ id: string; name: string; description?: string }>).find((i) =>
					`${i.name} ${i.description ?? ""}`.includes(id),
				);
			if (issue) {
				timing.issue = issue.id;
				timing.live_ms = Date.now() - t0;
			} else await sleep(250);
		}
	})();
	const notice = (async () => {
		while (Date.now() < deadline && timing.notice_ms === null) {
			const logs = await tolerant(() =>
				api(
					"GET",
					`/v0/hog_functions/${fn}/logs?search=${encodeURIComponent(id)}&after=${encodeURIComponent(after)}`,
				),
			);
			const entry = logs && (logs.results as Array<{ timestamp: string }>)[0];
			if (entry) timing.notice_ms = Date.parse(entry.timestamp) - t0;
			else await sleep(1_000);
		}
	})();
	const committed = (async () => {
		while (Date.now() < deadline && timing.committed_ms === null) {
			const answer = await tolerant(() =>
				api("POST", "/v0/query", {
					kind: "error_issues",
					// Its own times: a relative window ends at the last whole five minutes.
					window: {
						from: new Date(sent - 3_600_000).toISOString(),
						to: new Date(Date.now() + 60_000).toISOString(),
					},
					search: id,
					refresh: true,
				}),
			);
			if ((answer?.results?.issues as unknown[] | undefined)?.length)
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
try {
	for (let i = 0; i < COUNT; i++) {
		const timing = await probe(fn);
		const s = (ms: number | null) => (ms === null ? "never" : `${(ms / 1000).toFixed(2)} s`);
		console.log(
			`${timing.probe}: live ${s(timing.live_ms)}, notice ${s(timing.notice_ms)}, committed ${s(timing.committed_ms)}`,
		);
		timings.push(timing);
	}
} finally {
	// Teardown, a failed probe's too, so runs never pile up: each probe's issue resolved, the
	// probe's visitor erased (its events hidden at once, their rows gone at the next daily job),
	// and with `--remove` the destination deleted. Each step is tried alone and said.
	for (const { issue } of begun) {
		if (!issue) continue;
		await api("PATCH", `/v0/error_tracking/issues/${issue}`, { status: "resolved" }).catch(
			(error: unknown) => console.log(`issue ${issue} not resolved: ${String(error)}`),
		);
	}
	await api("POST", "/v0/persons/erase", { distinct_id: DISTINCT_ID }).then(
		() => console.log(`${DISTINCT_ID} erased`),
		(error: unknown) => console.log(`${DISTINCT_ID} not erased: ${String(error)}`),
	);
	if (values.remove) {
		await api("DELETE", `/v0/hog_functions/${fn}`)
			.catch(() => api("PATCH", `/v0/hog_functions/${fn}`, { deleted: true }))
			.then(
				() => console.log(`destination ${fn} removed`),
				(error: unknown) => console.log(`destination ${fn} not removed: ${String(error)}`),
			);
	}
}
console.log(
	JSON.stringify({
		at: new Date().toISOString(),
		base: BASE,
		server_errors: serverErrors,
		timings,
	}),
);
