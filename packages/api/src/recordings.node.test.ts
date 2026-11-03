/**
 * Recordings through `handleApi` (REPLAY.md §5): the `recordings` list,
 * one recording, its snapshots and its deletion, the summaries read through
 * DuckDB and the blocks from R2 in memory, and the scopes each needs.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2:
 * `posthog/session_recordings/test/test_session_recordings.py`
 * (`test_get_single_session_recording_metadata`) and
 * `posthog/session_recordings/test/test_session_recording_snapshots_api_blob_v2.py`
 * (the parameter checks, the range cap, an index out of range, `decompress`).
 * PostHog's answers carry who viewed a recording and its person; this has no
 * users, and a person is `GET /v0/persons?distinct_id=`.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_CATALOG } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { compressBlock, type RecordingStore } from "@plovent/replay";
import {
	personKeyFor,
	type RecordingRow,
	recordingBlockKey,
	recordingDeletedKey,
} from "@plovent/schema";
import * as v from "valibot";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import type { PersonView } from "./people.ts";
import type { Recordings } from "./recordings.ts";
import * as schema from "./schema.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-10-01T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "p1" };
const ALICE = "0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6";

/** PostHog's single recording: a day ago, thirty seconds, nothing counted. */
const SINGLE = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const DAY_AGO = NOW - 86_400_000;
/** PostHog's test_basic_query: `one` in two blocks, `two` in one, an hour ago. */
const ONE = "0199a1b2-0000-7000-8000-000000000001";
const TWO = "0199a1b2-0000-7000-8000-000000000002";
const HOUR_AGO = NOW - 3_600_000;
const s = (seconds: number) => HOUR_AGO + seconds * 1000;

interface Block {
	session: string;
	suffix: string;
	start: number;
	end: number;
	uploaded: number;
	lines: string;
	row: Partial<RecordingRow>;
}

const BLOCKS: Block[] = [
	{
		session: SINGLE,
		suffix: "a".repeat(32),
		start: DAY_AGO,
		end: DAY_AGO + 30_000,
		// Ingested just now, as in PostHog's test: still ongoing.
		uploaded: NOW - 60_000,
		lines: `["w1",{"type":4,"timestamp":${DAY_AGO}}]\n["w1",{"type":2,"timestamp":${DAY_AGO + 30_000}}]\n`,
		row: {
			distinct_id: "d1",
			first_url: "https://not-provided-by-test.com",
			snapshot_library: null,
		},
	},
	{
		session: ONE,
		suffix: "b".repeat(32),
		start: s(0),
		end: s(20),
		uploaded: s(22),
		lines: '{"timestamp": 1000}\n{"timestamp": 2000}\n',
		row: {
			first_url: "https://example.io/home",
			click_count: 2,
			keypress_count: 2,
			mouse_activity_count: 2,
			active_milliseconds: 25_000,
		},
	},
	{
		session: ONE,
		suffix: "c".repeat(32),
		start: s(10),
		end: s(50),
		uploaded: s(52),
		lines: '{"timestamp": 3000}\n{"timestamp": 4000}\n',
		row: {
			first_url: "https://a-different-url.com",
			click_count: 2,
			keypress_count: 2,
			mouse_activity_count: 2,
		},
	},
	{
		session: TWO,
		suffix: "d".repeat(32),
		start: s(20),
		end: s(2000),
		uploaded: s(2002),
		lines: '["w",{"timestamp":1}]\n',
		row: {
			first_url: "https://another-url.com",
			click_count: 2,
			keypress_count: 2,
			mouse_activity_count: 2,
			active_milliseconds: 792_000,
		},
	},
];

/** What the routes answer, as far as these tests read it. */
interface Body {
	recording: Record<string, unknown>;
	results: { recordings: Array<Record<string, unknown> & { id: string }>; next_cursor: string };
	detail: string;
	attr: string;
	code: string;
	extra: { scope: string };
	features: Record<string, boolean>;
	token: string;
}

const keyOf = (block: Block) =>
	recordingBlockKey("30d", "p1", block.session, block.start, block.end, block.suffix);

/** R2 in memory: each object with when it was written. */
function bucket() {
	const objects = new Map<string, { bytes: Uint8Array; uploaded: number }>();
	const store: RecordingStore = {
		put: async (key, bytes) => void objects.set(key, { bytes, uploaded: NOW }),
		get: async (key) => objects.get(key)?.bytes ?? null,
		list: async (prefix) =>
			[...objects.entries()]
				.filter(([key]) => key.startsWith(prefix))
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([key, { uploaded }]) => ({ key, uploaded })),
		delete: async (keys) => {
			for (const key of keys) objects.delete(key);
		},
	};
	return { objects, store };
}

function view(id: string): PersonView {
	return {
		id,
		distinct_ids: ["user"],
		properties: {},
		created_at: NOW,
		is_identified: true,
		last_seen_at: null,
	};
}

describe.skipIf(!hasDuckDb())("recordings, through the API", () => {
	let dir = "";
	let engine: DuckDbEngine;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "api-recordings-"));
		const iso = (at: number) => new Date(at).toISOString().replace("T", " ").replace("Z", "");
		const rows = BLOCKS.map((block) =>
			JSON.stringify({
				session_id: block.session,
				project_id: "p1",
				distinct_id: "user",
				person_id: "",
				first_timestamp: iso(block.start),
				last_timestamp: iso(block.end),
				block_key: keyOf(block),
				first_url: null,
				urls: "[]",
				click_count: 0,
				keypress_count: 0,
				mouse_activity_count: 0,
				active_milliseconds: 0,
				console_log_count: 0,
				console_warn_count: 0,
				console_error_count: 0,
				size: 0,
				event_count: 0,
				message_count: 1,
				snapshot_source: "web",
				snapshot_library: "web",
				snapshot_mode: null,
				retention_period_days: 30,
				is_deleted: 0,
				...block.row,
				__ingest_ts: iso(block.uploaded + 1000),
			}),
		);
		writeFileSync(join(dir, "rows.jsonl"), rows.join("\n"));
		const events = [
			{ session_id: TWO, event: "$pageview", person_key: personKeyFor(ALICE), at: s(30) },
			{ session_id: ONE, event: "signed_up", person_key: "k2", at: s(5) },
		].map((e) =>
			JSON.stringify({
				session_id: e.session_id,
				event: e.event,
				person_key: e.person_key,
				timestamp: iso(e.at),
				__ingest_ts: iso(e.at + 1000),
			}),
		);
		writeFileSync(join(dir, "events.jsonl"), events.join("\n"));
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT * REPLACE (CAST(first_timestamp AS TIMESTAMP) AS first_timestamp,
			                         CAST(last_timestamp AS TIMESTAMP) AS last_timestamp,
			                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
			       FROM read_json('${join(dir, "rows.jsonl")}', format = 'newline_delimited'))
			 TO '${join(dir, "recordings.parquet")}' (FORMAT PARQUET);
			 COPY (SELECT 'p1' AS project_id, session_id, event, person_key, CAST(timestamp AS TIMESTAMP) AS timestamp,
			              CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts
			       FROM read_json('${join(dir, "events.jsonl")}', format = 'newline_delimited'))
			 TO '${join(dir, "events.parquet")}' (FORMAT PARQUET);
			 COPY (SELECT 'p1' AS project_id, '' AS from_person_key, '' AS person_key, 0 AS version,
			              TIMESTAMP '2026-01-01 00:00:00' AS __ingest_ts WHERE false)
			 TO '${join(dir, "overrides.parquet")}' (FORMAT PARQUET);`,
		]);
		engine = new DuckDbEngine({
			tables: {
				session_replay_events: join(dir, "recordings.parquet"),
				events: join(dir, "events.parquet"),
				person_overrides: join(dir, "overrides.parquet"),
			},
		});
	});

	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	/** What the next hides throw, in turn: a catalog that refuses the commit. */
	const refuseHide: Error[] = [];

	async function setup(extra: Partial<ApiOptions> = {}) {
		const r2 = bucket();
		for (const block of BLOCKS) {
			r2.objects.set(keyOf(block), {
				bytes: await compressBlock(block.lines),
				uploaded: block.uploaded,
			});
		}
		const hidden: Array<{
			session: Parameters<Recordings["hide"]>[0];
			arrivals: { from: number; to: number };
		}> = [];
		const rows: RecordingRow[] = [];
		const recordings: Recordings = {
			store: r2.store,
			rows: { emit: async (r) => void rows.push(...r) },
			hide: async (session, arrivals) => {
				const refused = refuseHide.shift();
				if (refused) throw refused;
				hidden.push({ session, arrivals });
				return { rows: 1, partitions: 1, delete_files: 1 };
			},
		};
		const options: ApiOptions = {
			tokens: new MemoryTokenStore(),
			now: () => NOW,
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			recordings,
			people: {
				byDistinctId: async () => null,
				byId: async (id) => (id === ALICE ? view(ALICE) : null),
				erase: async () => ({}),
				erasures: async () => null,
			},
			...extra,
		};
		const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
			const response = await handleApi(
				new Request(`https://example.com${path}`, {
					method,
					headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				}),
				ENV,
				options,
			);
			if (!response) throw new Error("not an API path");
			const bytes = new Uint8Array(await response.arrayBuffer());
			const text = new TextDecoder().decode(bytes);
			const json = /^application\/json(;|$)/.test(response.headers.get("content-type") ?? "");
			return {
				status: response.status,
				headers: response.headers,
				bytes,
				text,
				body: (json && text ? JSON.parse(text) : null) as Body | null,
			};
		};
		const issue = async (scopes: string[]) =>
			(await call("POST", "/v0/tokens", { label: "t", scopes })).body?.token as string;
		return { call, issue, r2, hidden, rows };
	}

	it("answers one recording as PostHog's metadata test does", async () => {
		const { call } = await setup();
		const { status, body } = await call("GET", `/v0/recordings/${SINGLE}`);
		expect(status, JSON.stringify(body)).toBe(200);
		expect(body).toEqual({
			recording: {
				id: SINGLE,
				distinct_id: "d1",
				recording_duration: 30,
				start_time: "2026-09-30T12:00:00.000Z",
				end_time: "2026-09-30T12:00:30.000Z",
				// Midnight of the day it began, plus 30 days.
				expiry_time: "2026-10-30T00:00:00.000Z",
				click_count: 0,
				keypress_count: 0,
				start_url: "https://not-provided-by-test.com",
				mouse_activity_count: 0,
				inactive_seconds: 30,
				active_seconds: 0,
				console_error_count: 0,
				console_log_count: 0,
				console_warn_count: 0,
				retention_period_days: 30,
				recording_ttl: 29,
				snapshot_source: "web",
				snapshot_library: null,
				ongoing: true,
				activity_score: 0,
				total_size: 0,
				event_count: 0,
			},
		});
		expect(v.is(schema.Recording, body)).toBe(true);
	});

	it("does not find a recording never made, nor one by an id capture would refuse", async () => {
		const { call } = await setup();
		expect((await call("GET", "/v0/recordings/0199a1b2-ffff-7fff-8fff-ffffffffffff")).status).toBe(
			404,
		);
		const odd = await call("GET", `/v0/recordings/${"x".repeat(71)}`);
		expect([odd.status, odd.body?.detail]).toEqual([404, "Recording not found"]);
	});

	it("does not find one past its expiry, though R2 has not let its blocks go yet", async () => {
		const { call } = await setup({ now: () => Date.parse("2026-10-30T00:00:01Z") });
		expect((await call("GET", `/v0/recordings/${SINGLE}`)).status).toBe(404);
		const sources = await call("GET", `/v0/recordings/${SINGLE}/snapshots`);
		expect(sources.status).toBe(404);
	});

	it("lists recordings, newest first, summed as PostHog sums them, a page at a time", async () => {
		const { call } = await setup();
		const first = await call("POST", "/v0/query", { kind: "recordings", limit: 2 });
		expect(first.status, first.text).toBe(200);
		expect(v.is(schema.Answer, first.body)).toBe(true);
		const page = first.body?.results.recordings as Array<Record<string, unknown>>;
		expect(page.map((r) => r.id)).toEqual([TWO, ONE]);
		expect(page[0]).toMatchObject({ recording_duration: 1980, activity_score: 40.16 });
		expect(page[1]).toMatchObject({
			recording_duration: 50,
			active_seconds: 25,
			inactive_seconds: 25,
			click_count: 4,
			start_url: "https://example.io/home",
			activity_score: 61.11,
			ongoing: false,
		});
		const second = await call("POST", "/v0/query", {
			kind: "recordings",
			limit: 2,
			cursor: first.body?.results.next_cursor,
		});
		expect(second.body?.results.recordings.map((r: { id: string }) => r.id)).toEqual([SINGLE]);
		expect(second.body?.results.next_cursor).toBeNull();
	});

	it("filters by duration, events, a person and the window, as PostHog's query does", async () => {
		const { call } = await setup();
		const ids = async (more: Record<string, unknown>) =>
			((await call("POST", "/v0/query", { kind: "recordings", ...more })).body?.results
				.recordings ?? []) as Array<{ id: string }>;
		expect(
			(await ids({ having_predicates: [{ key: "duration", operator: "gt", value: 60 }] })).map(
				(r) => r.id,
			),
		).toEqual([TWO]);
		expect((await ids({ events: ["signed_up"] })).map((r) => r.id)).toEqual([ONE]);
		expect((await ids({ person_id: ALICE })).map((r) => r.id)).toEqual([TWO]);
		expect(
			(await ids({ window: { from: "-2h" }, order: "activity_score", order_direction: "asc" })).map(
				(r) => r.id,
			),
		).toEqual([TWO, ONE]);
		const refused = await call("POST", "/v0/query", {
			kind: "recordings",
			having_predicates: [{ key: "snapshot_source", operator: "gt", value: 1 }],
		});
		expect([refused.status, refused.body?.attr]).toEqual([400, "having_predicates[0]"]);
	});

	it("lists a recording's blocks, by start, then plays a range back as PostHog does", async () => {
		const { call } = await setup();
		const sources = await call("GET", `/v0/recordings/${ONE}/snapshots`);
		expect(sources.status).toBe(200);
		expect(sources.body).toEqual({
			sources: [
				{
					source: "blob_v2",
					blob_key: "0",
					start_timestamp: new Date(s(0)).toISOString(),
					end_timestamp: new Date(s(20)).toISOString(),
				},
				{
					source: "blob_v2",
					blob_key: "1",
					start_timestamp: new Date(s(10)).toISOString(),
					end_timestamp: new Date(s(50)).toISOString(),
				},
			],
		});
		expect(v.is(schema.RecordingSources, sources.body)).toBe(true);

		const lines = await call(
			"GET",
			`/v0/recordings/${ONE}/snapshots?source=blob_v2&start_blob_key=0&end_blob_key=1`,
		);
		expect(lines.status).toBe(200);
		expect(lines.headers.get("content-type")).toBe("application/jsonl");
		expect(lines.text).toBe(
			'{"timestamp": 1000}\n{"timestamp": 2000}\n{"timestamp": 3000}\n{"timestamp": 4000}',
		);

		const framed = await call(
			"GET",
			`/v0/recordings/${ONE}/snapshots?source=blob_v2&start_blob_key=1&end_blob_key=1&decompress=false`,
		);
		expect(framed.headers.get("content-type")).toBe("application/octet-stream");
		const length = new DataView(framed.bytes.buffer).getUint32(0, false);
		expect(length).toBe(framed.bytes.length - 4);
	});

	it.each([
		["blob_v2", 400],
		[null, 200],
		["invalid_source", 400],
		["", 400],
		["BLOB_V2", 400],
	])("takes source=%s as PostHog does: %i", async (source, expected) => {
		const { call } = await setup();
		const query = source === null ? "" : `?source=${source}`;
		expect((await call("GET", `/v0/recordings/${ONE}/snapshots${query}`)).status).toBe(expected);
	});

	it("checks a range as PostHog does", async () => {
		const { call } = await setup();
		const ask = async (query: string) => {
			const { status, body } = await call(
				"GET",
				`/v0/recordings/${ONE}/snapshots?source=blob_v2&${query}`,
			);
			return [status, body?.detail];
		};
		expect(await ask("start_blob_key=0")).toEqual([
			400,
			"Must provide both start blob key and end blob key",
		]);
		expect(await ask("blob_key=0")).toEqual([
			400,
			"Must provide both start blob key and end blob key",
		]);
		expect(await ask("start_blob_key=a&end_blob_key=1")).toEqual([
			400,
			"Blob keys must be integers",
		]);
		expect(await ask("start_blob_key=-1&end_blob_key=1")).toEqual([
			400,
			"Blob keys must be integers",
		]);
		expect(await ask("start_blob_key=0&end_blob_key=101")).toEqual([
			400,
			"Cannot request more than 100 blob keys at once",
		]);
		expect(await ask("start_blob_key=0&end_blob_key=3")).toEqual([404, "Block index out of range"]);
		expect((await ask("start_blob_key=1&end_blob_key=0"))[0]).toBe(400);
		expect((await ask("start_blob_key=0&end_blob_key=0&decompress=maybe"))[0]).toBe(400);
	});

	it("deletes a recording: hidden where its rows arrived, its blocks gone, then not found", async () => {
		const { call, r2, hidden, rows } = await setup();
		const deleted = await call("DELETE", `/v0/recordings/${ONE}`);
		expect(deleted.status).toBe(204);
		// By the project's own blocks: another site's session of the same id keeps its rows.
		expect(hidden).toEqual([
			{
				session: {
					projectId: "p1",
					sessionId: ONE,
					blockKeys: BLOCKS.filter((block) => block.session === ONE).map(keyOf),
				},
				arrivals: { from: s(22) - 3_600_000, to: s(52) + 3_600_000 },
			},
		]);
		// Long finished: nothing on its way, no tombstone row.
		expect(rows).toEqual([]);
		expect([...r2.objects.keys()].filter((key) => key.includes(ONE))).toEqual([
			recordingDeletedKey("30d", "p1", ONE),
		]);
		expect((await call("GET", `/v0/recordings/${ONE}/snapshots`)).status).toBe(404);
		expect((await call("DELETE", `/v0/recordings/${ONE}`)).status).toBe(404);
	});

	// plovent-test, 2026-11-03: deletes four at a time were refused by the
	// catalog as too many commits to session_replay_events, and answered 500.
	it("answers 503 with Retry-After where the catalog takes no more commits, and deletes nothing", async () => {
		const { call, r2, hidden } = await setup();
		const busy = Object.assign(
			new Error("commit plovent.session_replay_events: 429 TooManyRequestsException"),
			{ name: "CatalogError", status: 429 },
		);
		refuseHide.push(busy);
		const refused = await call("DELETE", `/v0/recordings/${ONE}`);
		expect(refused.status).toBe(503);
		expect(refused.headers.get("retry-after")).toBe("10");
		expect(refused.body).toMatchObject({ type: "server_error", code: "catalog_busy" });
		expect(hidden).toEqual([]);
		expect([...r2.objects.keys()].filter((key) => key.includes(ONE)).length).toBe(
			BLOCKS.filter((block) => block.session === ONE).length,
		);
		// Asked again, it goes through.
		expect((await call("DELETE", `/v0/recordings/${ONE}`)).status).toBe(204);
		// Any other catalog refusal stays a 500.
		refuseHide.push(Object.assign(new Error("commit: 403"), { name: "CatalogError", status: 403 }));
		const { call: again } = await setup();
		expect((await again("DELETE", `/v0/recordings/${SINGLE}`)).status).toBe(500);
	});

	it("leaves a tombstone row when the recording may still have rows on their way", async () => {
		const { call, rows } = await setup();
		expect((await call("DELETE", `/v0/recordings/${SINGLE}`)).status).toBe(204);
		expect(rows).toEqual([expect.objectContaining({ session_id: SINGLE, is_deleted: 1 })]);
	});

	it("needs session_recording:read to read, and :write to delete", async () => {
		const { call, issue } = await setup();
		const counts = await issue(["query:read"]);
		const reader = await issue(["session_recording:read"]);
		const listed = await call("POST", "/v0/query", { kind: "recordings" }, counts);
		expect([listed.status, listed.body?.extra?.scope]).toEqual([403, "session_recording:read"]);
		expect((await call("POST", "/v0/query", { kind: "recordings" }, reader)).status).toBe(200);
		expect((await call("GET", `/v0/recordings/${ONE}`, undefined, reader)).status).toBe(200);
		const refused = await call("DELETE", `/v0/recordings/${ONE}`, undefined, reader);
		expect([refused.status, refused.body?.extra?.scope]).toEqual([403, "session_recording:write"]);
		const writer = await issue(["session_recording:write"]);
		expect((await call("GET", `/v0/recordings/${TWO}`, undefined, writer)).status).toBe(200);
		expect((await call("DELETE", `/v0/recordings/${TWO}`, undefined, writer)).status).toBe(204);
	});

	it("says recordings are not set up where the deployment has none", async () => {
		const { call } = await setup({ recordings: undefined });
		for (const [method, path, body] of [
			["GET", `/v0/recordings/${ONE}`, undefined],
			["GET", `/v0/recordings/${ONE}/snapshots`, undefined],
			["DELETE", `/v0/recordings/${ONE}`, undefined],
			["POST", "/v0/query", { kind: "recordings" }],
		] as const) {
			const { status, body: answer } = await call(method, path, body);
			expect([status, answer?.code], path).toEqual([404, "not_configured"]);
		}
		const root = await call("GET", "/v0");
		expect(root.body?.features.recordings).toBe(false);
	});
});
