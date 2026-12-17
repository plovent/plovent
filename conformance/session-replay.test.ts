/**
 * Session replay as the SDKs send it, replayed through Plovent (REPLAY.md
 * §7): posthog-js recording a session in headless Chrome
 * (`adapters/chrome/session-replay.js`), and the iOS and Android SDKs'
 * golden `/s/` requests, from their own snapshot tests.
 *
 * Each request goes through Plovent's `/posthog/s/` as sent, at the time it
 * was sent, and what was stored is held to what the SDK did: the session and
 * window it named, every rrweb event it sent, in order and unchanged, the
 * clicks and console lines the page made, its pages, and its source. Then
 * the recording is played back through the API, as PostHog's player reads
 * it.
 *
 * The golden requests are MIT, (c) PostHog Inc.: posthog-ios at
 * 9269f84085fe32c3192c3c460e1bc72355d0a95f
 * (`PostHogTests/Resources/session-replay-request.json`) and posthog-android
 * at 9812772bd9bfd782b5e0040dfed9674f25da3b02
 * (`posthog-android/src/test/resources/json/snapshots/session-replay-request.json`),
 * the same at posthog-ios 4.5.10 and posthog-android 4.3.12, which still send
 * them to `/s/`. Their placeholders — versions, uuids, times — are filled in
 * here.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { MemoryRecordingSink, MemoryRecordingStore } from "../packages/adapters/src/index.ts";
import { handleApi } from "../packages/api/src/index.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import { type IngestDeps, personIdFor } from "../packages/ingest/src/index.ts";
import { decompressBlock } from "../packages/replay/src/index.ts";

const DIR = join(import.meta.dirname, "session-replay");
const ADMIN = "admin-secret-for-tests";

interface Recorded {
	sdk: { name: string; version: string };
	recorded_at: number;
	token: string;
	did: {
		clicks: number;
		typed: string;
		console: { log: number; warn: number; error: number };
		pages: string[];
	};
	requests: Array<{
		at: number;
		method: string;
		path: string;
		query: string;
		headers: Record<string, string>;
		body: string;
	}>;
}

type SnapshotEvent = { type: number; timestamp: number; data?: Record<string, unknown> };

interface Snapshot {
	uuid?: string;
	distinct_id?: string;
	properties: {
		$session_id: string;
		$window_id?: string;
		$lib?: string;
		$snapshot_data: SnapshotEvent | SnapshotEvent[];
		distinct_id?: string;
	};
}

/** A deployment that records: `/s/` and the API, over memory. */
function deployment(token: string) {
	let now = 0;
	const store = new MemoryRecordingStore(() => now);
	const rows = new MemoryRecordingSink();
	const deps = {
		tenants: {
			byToken: async (asked: string) =>
				asked === token
					? {
							project_id: "p1",
							enabled: true,
							quota: null,
							session_recording: { retention: "30d", console_logs: true },
						}
					: null,
		},
		clock: { now: () => now },
		meter: { record: () => {} },
	} as unknown as IngestDeps;
	const send = (at: number, request: Request) => {
		now = at;
		return handleRequest(request, { deps, recordings: { store, rows } });
	};
	const api = async (path: string) => {
		const response = await handleApi(
			new Request(`https://ingest.example.test${path}`, {
				headers: { authorization: `Bearer ${ADMIN}` },
			}),
			{ ADMIN_TOKEN: ADMIN, PROJECT_ID: "p1" },
			{
				now: () => now,
				recordings: {
					store,
					rows,
					hide: async () => ({ rows: 0, partitions: 0, delete_files: 0 }),
				},
			},
		);
		if (!response) throw new Error("not an API path");
		return response;
	};
	return { store, rows, send, api };
}

/** Every `[windowId, event]` line a session's blocks hold, in the blocks' order. */
async function linesOf(store: MemoryRecordingStore, sessionId: string) {
	const lines: Array<[string, SnapshotEvent]> = [];
	for (const { key } of await store.list(`recordings/30d/p1/${sessionId}/`)) {
		const text = await decompressBlock((await store.get(key)) as Uint8Array);
		for (const line of text.split("\n").filter(Boolean)) {
			lines.push(JSON.parse(line) as [string, SnapshotEvent]);
		}
	}
	return lines;
}

const sum = (rows: Array<Record<string, unknown>>, key: string) =>
	rows.reduce((n, row) => n + Number(row[key]), 0);

/** The posthog-js the adapters install: its session is recorded again when it moves. */
const VERSION = (
	JSON.parse(readFileSync(join(import.meta.dirname, "adapters", "package.json"), "utf8")) as {
		dependencies: Record<string, string>;
	}
).dependencies["posthog-js"];

const recorded = JSON.parse(
	readFileSync(join(DIR, `posthog-js@${VERSION}.json`), "utf8"),
) as Recorded;

describe(`${recorded.sdk.name}@${recorded.sdk.version}, recording in Chrome`, () => {
	const sent = recorded.requests.map((request) => {
		const body = Buffer.from(request.body, "base64");
		const text = (body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body) : body).toString("utf8");
		const events = JSON.parse(text) as Snapshot[];
		return { request, body, events };
	});
	const snapshots = sent.flatMap(({ events }) => events);
	const session = snapshots[0]?.properties.$session_id as string;
	const window = snapshots[0]?.properties.$window_id as string;
	const rrweb = snapshots.flatMap((event) => [event.properties.$snapshot_data].flat());

	async function replayed() {
		const deployed = deployment(recorded.token);
		const answers = [];
		for (const { request, body } of sent) {
			const response = await deployed.send(
				request.at,
				new Request(`https://ingest.example.test/posthog${request.path}${request.query}`, {
					method: request.method,
					headers: request.headers,
					body,
				}),
			);
			answers.push({ status: response.status, body: await response.text() });
		}
		return { ...deployed, answers };
	}

	it("sent one session, in one window, over more than one request", () => {
		expect(recorded.requests.length).toBeGreaterThan(1);
		expect(new Set(snapshots.map((event) => event.properties.$session_id))).toEqual(
			new Set([session]),
		);
		expect(new Set(snapshots.map((event) => event.properties.$window_id))).toEqual(
			new Set([window]),
		);
	});

	it("is answered as PostHog's capture answers, every request", async () => {
		const { answers } = await replayed();
		expect(answers).toEqual(sent.map(() => ({ status: 200, body: '{"status":"Ok"}' })));
	});

	it("keeps every event it sent, in order, unchanged, under its window", async () => {
		const { store } = await replayed();
		const lines = await linesOf(store, session);
		expect(lines.map(([id]) => id)).toEqual(rrweb.map(() => window));
		expect(lines.map(([, event]) => event)).toEqual(rrweb);
	});

	it("counts what the page did, as PostHog's consumer counts it", async () => {
		const { rows } = await replayed();
		const summary = rows.rows as unknown as Array<Record<string, unknown>>;
		expect(summary).toHaveLength(recorded.requests.length);
		const distinctId = snapshots[0]?.properties.distinct_id as string;
		for (const row of summary) {
			expect(row).toMatchObject({
				session_id: session,
				distinct_id: distinctId,
				person_id: await personIdFor("p1", distinctId),
				snapshot_source: "web",
				snapshot_library: "web",
				snapshot_mode: null,
				retention_period_days: 30,
				is_deleted: 0,
			});
		}
		expect(sum(summary, "click_count")).toBe(recorded.did.clicks);
		expect(sum(summary, "console_log_count")).toBe(recorded.did.console.log);
		expect(sum(summary, "console_warn_count")).toBe(recorded.did.console.warn);
		expect(sum(summary, "console_error_count")).toBe(recorded.did.console.error);
		expect(sum(summary, "keypress_count")).toBeGreaterThan(0);
		expect(sum(summary, "event_count")).toBe(rrweb.length);
		expect(sum(summary, "active_milliseconds")).toBeGreaterThan(0);
		// Its pages, the first first.
		const pages = summary
			.flatMap((row) => row.urls as string[])
			.map((url) => new URL(url).pathname);
		expect(pages).toEqual(recorded.did.pages);
		expect(new URL(summary[0]?.first_url as string).pathname).toBe("/");
	});

	it("plays back through the API as PostHog's player reads it", async () => {
		const { api } = await replayed();
		const sources = (await (await api(`/v0/recordings/${session}/snapshots`)).json()) as {
			sources: Array<{ blob_key: string }>;
		};
		expect(sources.sources.map((source) => source.blob_key)).toEqual(
			recorded.requests.map((_, i) => String(i)),
		);
		const played = await api(
			`/v0/recordings/${session}/snapshots?source=blob_v2&start_blob_key=0&end_blob_key=${recorded.requests.length - 1}`,
		);
		expect(played.headers.get("content-type")).toBe("application/jsonl");
		const lines = (await played.text()).split("\n").map((line) => JSON.parse(line));
		expect(lines).toEqual(rrweb.map((event) => [window, event]));
	});
});

/** A golden request's placeholders, filled in: what an SDK would send. */
function filled(text: string, version: string, at: number): unknown {
	return JSON.parse(
		text
			.replaceAll("<sdk-version>", version)
			.replaceAll("<uuid-v7>", "0199a1b2-0000-7000-8000-00000000000a")
			.replaceAll("<uuid>", "0199a1b2-0000-7000-8000-00000000000b")
			.replaceAll("<iso8601-timestamp>", new Date(at).toISOString()),
	);
}

describe.each([
	{
		name: "posthog-ios's golden request",
		sdk: "posthog-ios",
		version: "4.5.10",
		file: "posthog-ios-9269f84.session-replay-request.json",
		at: 1704164645000,
		source: undefined,
		expected: { source: "mobile", mode: null },
	},
	{
		// Its test builds the event by hand, without the source: capture
		// reads that as web, as PostHog's does.
		name: "posthog-android's golden request",
		sdk: "posthog-android",
		version: "4.3.12",
		file: "posthog-android-9812772.session-replay-request.json",
		at: 1700000000123,
		source: undefined,
		expected: { source: "web", mode: null },
	},
	{
		// With the source its replay integration sets
		// (`PostHogReplayIntegration.kt`): a wireframe, as mobile.
		name: "posthog-android's golden request, with its replay integration's source",
		sdk: "posthog-android",
		version: "4.3.12",
		file: "posthog-android-9812772.session-replay-request.json",
		at: 1700000000123,
		source: "mobile",
		expected: { source: "mobile", mode: "wireframe" },
	},
])("$name", ({ sdk, version, file, at, source, expected }) => {
	const golden = filled(readFileSync(join(DIR, file), "utf8"), version, at) as {
		body: Array<Snapshot & { api_key: string }>;
		headers: Record<string, string>;
		path?: string;
		url?: { path: string };
	};
	const event = golden.body[0] as Snapshot & { api_key: string };
	if (source) (event.properties as Record<string, unknown>).$snapshot_source = source;
	const session = event.properties.$session_id;

	it("is kept as PostHog keeps a mobile recording", async () => {
		const { send, store, rows } = deployment(event.api_key);
		const headers = Object.fromEntries(
			Object.entries(golden.headers).filter(([name]) => name.toLowerCase() !== "content-length"),
		);
		const response = await send(
			at + 1000,
			new Request(`https://ingest.example.test/posthog${golden.path ?? golden.url?.path}`, {
				method: "POST",
				headers,
				body: gzipSync(JSON.stringify(golden.body)),
			}),
		);
		expect([response.status, await response.text()]).toEqual([200, '{"status":"Ok"}']);

		// One object or an array of them: capture takes either.
		const data = [event.properties.$snapshot_data].flat();
		// A window, or the session's own when the SDK names none.
		const window = event.properties.$window_id ?? session;
		expect(await linesOf(store, session)).toEqual(data.map((snapshot) => [window, snapshot]));
		expect(rows.rows).toEqual([
			expect.objectContaining({
				session_id: session,
				distinct_id: event.distinct_id,
				snapshot_source: expected.source,
				snapshot_library: sdk,
				snapshot_mode: expected.mode,
				event_count: data.length,
			}),
		]);
	});
});
