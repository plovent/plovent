/**
 * @vitest-environment jsdom
 *
 * Session replay from Plovent's own browser library, end to end: a page
 * records with `@plovent/browser` and its `sessionReplay()` extension, real
 * rrweb in jsdom, and every request it makes goes through Plovent's own
 * router as a deployment would answer it: remote config turns recording on,
 * and `/posthog/s/` keeps what is sent (REPLAY.md §3, §4). Then the recording
 * is read back as the API serves it: its blocks played back, and the session
 * listed by the `recordings` question over its summary rows, read through
 * DuckDB.
 *
 * posthog-js's own recording of the same path is `session-replay.test.ts`.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Blob as NodeBlob } from "node:buffer";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryRecordingSink, MemoryRecordingStore } from "../packages/adapters/src/index.ts";
import { handleApi } from "../packages/api/src/index.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import { type IngestDeps, personIdFor } from "../packages/ingest/src/index.ts";
import { LOCAL_CATALOG } from "../packages/query/src/index.ts";
import { DuckDbEngine } from "../packages/query/src/duckdb.ts";
import { decompressBlock } from "../packages/replay/src/index.ts";

const ADMIN = "admin-secret-for-tests";
const TOKEN = "phc_plovent_browser_replay";
const HOST = "https://ingest.example.test";

type Snapshot = { type: number; timestamp: number; data?: unknown; cv?: string };

/**
 * The browser library, imported where the page runs, by a path this
 * directory's typecheck does not follow: the library is typed against the
 * DOM, and this directory against Workers. Typed here by what the test uses.
 */
interface BrowserClient {
	readonly distinctId: string;
	readonly session: { sessionId: string; windowId: string };
	getExtension(name: string): { readonly started: boolean } | undefined;
	shutdown(timeoutMs?: number): Promise<void>;
}
const BROWSER = "../packages/browser/src";
const library = async () => {
	const core = (await import(/* @vite-ignore */ `${BROWSER}/core.ts`)) as {
		createPostHog: (options: Record<string, unknown>) => Promise<BrowserClient>;
	};
	const replay = (await import(/* @vite-ignore */ `${BROWSER}/replay/index.ts`)) as {
		sessionReplay: (options?: Record<string, unknown>) => unknown;
		SessionReplay: string;
	};
	return { ...core, ...replay };
};

/** The page jsdom gives the test, by what it uses. */
const page = globalThis as unknown as {
	document: {
		body: { innerHTML: string };
		getElementById(id: string): { dispatchEvent(event: unknown): boolean } | null;
	};
	MouseEvent: new (type: string, init: Record<string, unknown>) => unknown;
	Blob: unknown;
};

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/** A deployment that records, over memory: `/s/` and remote config, and the API. */
function deployment() {
	const store = new MemoryRecordingStore(() => Date.now());
	const rows = new MemoryRecordingSink();
	const deps = {
		tenants: {
			byToken: async (asked: string) =>
				asked === TOKEN
					? {
							project_id: "p1",
							enabled: true,
							quota: null,
							session_recording: { retention: "30d", console_logs: true },
						}
					: null,
		},
		clock: { now: () => Date.now() },
		meter: { record: () => {} },
	} as unknown as IngestDeps;
	const answered: Array<{ path: string; status: number; body: string; sent: unknown }> = [];
	const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const url = new URL(String(input));
		const body = init.body as Blob | string | undefined;
		const bytes =
			body === undefined
				? undefined
				: typeof body === "string"
					? new TextEncoder().encode(body)
					: new Uint8Array(await body.arrayBuffer());
		const response = await handleRequest(
			new Request(url, {
				method: init.method ?? "GET",
				headers: init.headers as Record<string, string>,
				...(bytes ? { body: bytes } : {}),
			}),
			{ deps, recordings: { store, rows } },
		);
		const text = await response.text();
		if (url.pathname === "/posthog/s/") {
			const sent = bytes && bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;
			answered.push({
				path: url.pathname,
				status: response.status,
				body: text,
				sent: JSON.parse(Buffer.from(sent as Uint8Array).toString("utf8")),
			});
		}
		return new Response(text, { status: response.status, headers: response.headers });
	};
	const api = async (path: string, extra: Record<string, unknown> = {}, init: RequestInit = {}) => {
		const response = await handleApi(
			new Request(`${HOST}${path}`, {
				...init,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			}),
			{ ADMIN_TOKEN: ADMIN, PROJECT_ID: "p1" },
			{
				now: () => Date.now(),
				recordings: {
					store,
					rows,
					hide: async () => ({ rows: 0, partitions: 0, delete_files: 0 }),
				},
				...extra,
			},
		);
		if (!response) throw new Error("not an API path");
		return response;
	};
	return { store, rows, fetch, answered, api };
}

/** Every `[windowId, event]` line a session's blocks hold, in the blocks' order. */
async function linesOf(store: MemoryRecordingStore, sessionId: string) {
	const lines: Array<[string, Snapshot]> = [];
	for (const { key } of await store.list(`recordings/30d/p1/${sessionId}/`)) {
		const text = await decompressBlock((await store.get(key)) as Uint8Array);
		for (const line of text.split("\n").filter(Boolean)) {
			lines.push(JSON.parse(line) as [string, Snapshot]);
		}
	}
	return lines;
}

/** A compressed full snapshot's DOM, as PostHog's player inflates it. */
const inflate = (data: string) => new TextDecoder().decode(gunzipSync(Buffer.from(data, "latin1")));

async function until(check: () => boolean, ms = 10_000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > ms) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

describe("@plovent/browser recording a page, through Plovent", () => {
	// The deployment's code runs here too, and streams its blocks from a Blob as a
	// Worker's does; jsdom's Blob has no `stream()`, so Node's stands in for both.
	const jsdomBlob = page.Blob;
	beforeAll(() => {
		page.Blob = NodeBlob;
	});
	afterAll(() => {
		page.Blob = jsdomBlob;
	});

	it("is kept, played back, and listed, its inputs masked", async () => {
		const { createPostHog, sessionReplay, SessionReplay } = await library();
		page.document.body.innerHTML =
			'<h1>Checkout</h1><button id="buy">Buy</button><input id="card" value="4242-secret">';
		const deployed = deployment();
		const client = await createPostHog({
			projectToken: TOKEN,
			apiHost: `${HOST}/posthog`,
			fetch: deployed.fetch,
			navigator: false,
			storage: false,
			extensions: [sessionReplay()],
		});
		const replay = client.getExtension(SessionReplay);
		await until(() => replay?.started === true);

		// a user's input releases the recording, which is sent on the next flush
		page.document
			.getElementById("buy")
			?.dispatchEvent(new page.MouseEvent("click", { bubbles: true, clientX: 10, clientY: 10 }));
		console.log("checked out");
		await until(() => deployed.answered.length > 0);

		expect(deployed.answered.map(({ status, body }) => ({ status, body }))).toEqual(
			deployed.answered.map(() => ({ status: 200, body: '{"status":"Ok"}' })),
		);
		const { sessionId, windowId } = client.session;
		const sent = deployed.answered.flatMap(
			({ sent }) =>
				sent as Array<{ properties: { $session_id: string; $snapshot_data: Snapshot[] } }>,
		);
		expect(new Set(sent.map((event) => event.properties.$session_id))).toEqual(
			new Set([sessionId]),
		);
		const rrweb = sent.flatMap((event) => event.properties.$snapshot_data);

		// every event it sent is kept, in order, unchanged, under its window
		const lines = await linesOf(deployed.store, sessionId);
		expect(lines.map(([window]) => window)).toEqual(rrweb.map(() => windowId));
		expect(lines.map(([, event]) => event)).toEqual(rrweb);

		// the page as recorded: the input's value masked, compressed as posthog-js compresses it
		const snapshot = rrweb.find((event) => event.type === 2);
		expect(snapshot?.cv).toBe("2024-10");
		const dom = inflate(snapshot?.data as string);
		expect(dom).toContain("Checkout");
		expect(dom).not.toContain("4242-secret");
		expect(dom).toContain("*".repeat("4242-secret".length));

		// counted as PostHog's consumer counts a recording
		const summary = deployed.rows.rows;
		expect(summary.length).toBe(deployed.answered.length);
		expect(summary[0]).toMatchObject({
			session_id: sessionId,
			distinct_id: client.distinctId,
			person_id: await personIdFor("p1", client.distinctId),
			snapshot_source: "web",
			snapshot_library: "plovent-browser",
			retention_period_days: 30,
		});
		expect(summary.reduce((n, row) => n + row.click_count, 0)).toBeGreaterThanOrEqual(1);
		expect(summary.reduce((n, row) => n + row.console_log_count, 0)).toBeGreaterThanOrEqual(1);
		expect(summary.reduce((n, row) => n + row.event_count, 0)).toBe(rrweb.length);

		// played back through the API, as PostHog's player reads it
		const sources = (await (
			await deployed.api(`/v0/recordings/${sessionId}/snapshots`)
		).json()) as { sources: Array<{ blob_key: string }> };
		const last = sources.sources.length - 1;
		const played = await deployed.api(
			`/v0/recordings/${sessionId}/snapshots?source=blob_v2&start_blob_key=0&end_blob_key=${last}`,
		);
		const playedLines = (await played.text()).split("\n").map((line) => JSON.parse(line));
		expect(playedLines).toEqual(rrweb.map((event) => [windowId, event]));

		// listed by the recordings question, its rows read through DuckDB
		if (hasDuckDb()) {
			const dir = mkdtempSync(join(tmpdir(), "plovent-browser-replay-"));
			try {
				const iso = (at: number) => new Date(at).toISOString().replace("T", " ").replace("Z", "");
				writeFileSync(
					join(dir, "rows.jsonl"),
					summary
						.map((row) =>
							JSON.stringify({
								...row,
								first_timestamp: iso(row.first_timestamp),
								last_timestamp: iso(row.last_timestamp),
								urls: JSON.stringify(row.urls),
								__ingest_ts: iso(Date.now()),
							}),
						)
						.join("\n"),
				);
				execFileSync("duckdb", [
					"-c",
					`COPY (SELECT * REPLACE (CAST(first_timestamp AS TIMESTAMP) AS first_timestamp,
					                         CAST(last_timestamp AS TIMESTAMP) AS last_timestamp,
					                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
					       FROM read_json('${join(dir, "rows.jsonl")}', format = 'newline_delimited'))
					 TO '${join(dir, "recordings.parquet")}' (FORMAT PARQUET);
					 COPY (SELECT 'p1' AS project_id, '' AS session_id, '' AS event, '' AS person_key,
					              TIMESTAMP '2026-01-01 00:00:00' AS timestamp, TIMESTAMP '2026-01-01 00:00:00' AS __ingest_ts WHERE false)
					 TO '${join(dir, "events.parquet")}' (FORMAT PARQUET);
					 COPY (SELECT 'p1' AS project_id, '' AS from_person_key, '' AS person_key, 0 AS version,
					              TIMESTAMP '2026-01-01 00:00:00' AS __ingest_ts WHERE false)
					 TO '${join(dir, "overrides.parquet")}' (FORMAT PARQUET);`,
				]);
				const engine = new DuckDbEngine({
					tables: {
						session_replay_events: join(dir, "recordings.parquet"),
						events: join(dir, "events.parquet"),
						person_overrides: join(dir, "overrides.parquet"),
					},
				});
				const answer = await deployed.api(
					"/v0/query",
					{ engine, build: { catalog: LOCAL_CATALOG, dialect: "duckdb" } },
					{ method: "POST", body: JSON.stringify({ kind: "recordings" }) },
				);
				const body = (await answer.json()) as {
					results: { recordings: Array<Record<string, unknown>> };
				};
				expect(answer.status, JSON.stringify(body)).toBe(200);
				expect(body.results.recordings).toEqual([
					expect.objectContaining({
						id: sessionId,
						distinct_id: client.distinctId,
						snapshot_library: "plovent-browser",
					}),
				]);
				expect(Number(body.results.recordings[0]?.click_count)).toBeGreaterThanOrEqual(1);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
		await client.shutdown(100);
	}, 30_000);
});
