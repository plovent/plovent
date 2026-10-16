/**
 * Session recording playlists (API.md §5.32, REPLAY.md §5), held to
 * PostHog's tests of them at `6e7cc9f` (MIT, (c) PostHog Inc.):
 * `posthog/session_recordings/test/test_session_recording_playlist.py` and
 * `test_synthetic_playlists.py`. Each test is named after PostHog's, a
 * parameterized one's rows as pytest names them. They run over a project's
 * real `LibraryDO`, on `node:sqlite`, recordings and events read through
 * DuckDB, blocks from R2 in memory.
 *
 * Asserted as PostHog asserts, but where plovent differs by design:
 * - A saved filter's `filters` is a `recordings` question: PostHog's
 *   `{"events": [{"id": "test"}]}` is `{"events": ["test"]}` here, and
 *   `{"foo": "bar"}` is refused.
 * - One synthetic collection, "Frustration signals", where PostHog has six;
 *   PostHog's tests of the others, and of watch history, comments, sharing,
 *   exports, users and Redis counts, are left out.
 * - Pages are by cursor, `limit` 1 to 500, refused outside it, where
 *   PostHog falls back to its default; `created_by` a token's id.
 * - Unknown fields are refused, `short_id` on a change among them; `type`
 *   is ignored, as PostHog ignores it. A session id must be one capture
 *   keeps: PostHog's `bulk_session_0` is `bulk-session-0` here.
 * - A playlist's recordings need `session_recording:read`, beside the
 *   playlist's own read scope. "Another team" is another project, its own
 *   object; another project's token is not this deployment's (401).
 * - "Frustration signals"' sessions are the recordings' list's
 *   `session_ids`, its recordings paged by cursor, newest first: PostHog
 *   pages the score-ordered ids, 50 at a time.
 *
 * Left out: query counts, `playlist_viewed`, experiments' access, folders,
 * legacy pins on saved filters, and the counts PostHog keeps in Redis.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryFlagStore } from "@plovent/flags";
import type { PlaylistType } from "@plovent/library";
import { LOCAL_CATALOG } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import type { RecordingStore } from "@plovent/replay";
import { type RecordingRetention, recordingBlockKey, RETENTION_DAYS } from "@plovent/schema";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Answer, ADMIN, type Json, libraryProject, type Project } from "./library.fixture.ts";
import type { Recordings } from "./recordings.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const NOW = Date.parse("2026-10-02T12:00:00Z");
const DAY = 86_400_000;
const PROJECT = "test";

/** A session id, as capture keeps them: sortable by `n`. */
const sid = (n: number) => `0199a1b2-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

interface MadeRecording {
	session: string;
	/** Epoch ms. */
	start: number;
	retention?: RecordingRetention;
}

interface MadeEvent {
	session: string;
	event: string;
	at: number;
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

const iso = (at: number) => new Date(at).toISOString().replace("T", " ").replace("Z", "");

/** Recordings' rows and events, as DuckDB tables; and their blocks, in R2. */
function recorded(recordings: MadeRecording[] = [], events: MadeEvent[] = []) {
	const dir = mkdtempSync(join(tmpdir(), "api-playlists-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const objects = new Map<string, { bytes: Uint8Array; uploaded: number }>();
	const rows = recordings.map((one, i) => {
		const retention = one.retention ?? "30d";
		const key = recordingBlockKey(
			retention,
			PROJECT,
			one.session,
			one.start,
			one.start + 30_000,
			"a".repeat(32),
		);
		objects.set(key, { bytes: new Uint8Array(), uploaded: one.start + 31_000 });
		return JSON.stringify({
			session_id: one.session,
			project_id: PROJECT,
			distinct_id: `user-${i}`,
			person_id: "",
			first_timestamp: iso(one.start),
			last_timestamp: iso(one.start + 30_000),
			block_key: key,
			first_url: "https://example.com/",
			urls: "[]",
			click_count: 1,
			keypress_count: 0,
			mouse_activity_count: 1,
			active_milliseconds: 10_000,
			console_log_count: 0,
			console_warn_count: 0,
			console_error_count: 0,
			size: 10,
			event_count: 1,
			message_count: 1,
			snapshot_source: "web",
			snapshot_library: "web",
			snapshot_mode: null,
			retention_period_days: RETENTION_DAYS[retention],
			is_deleted: 0,
			__ingest_ts: iso(one.start + 31_000),
		});
	});
	writeFileSync(join(dir, "rows.jsonl"), rows.join("\n"));
	writeFileSync(
		join(dir, "events.jsonl"),
		events
			.map((one, i) =>
				JSON.stringify({
					event_id: `e${i}`,
					project_id: PROJECT,
					event: one.event,
					distinct_id: "user",
					person_id: "",
					person_key: "k",
					session_id: one.session,
					properties: "{}",
					person_properties: "{}",
					timestamp: iso(one.at),
					__ingest_ts: iso(one.at + 1000),
				}),
			)
			.join("\n"),
	);
	const text = (names: string[]) => names.map((n) => `${n}: 'VARCHAR'`).join(", ");
	execFileSync("duckdb", [
		"-c",
		`COPY (SELECT * REPLACE (CAST(first_timestamp AS TIMESTAMP) AS first_timestamp,
		                         CAST(last_timestamp AS TIMESTAMP) AS last_timestamp,
		                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${join(dir, "rows.jsonl")}', format = 'newline_delimited', columns = {${text(["session_id", "project_id", "distinct_id", "person_id", "first_timestamp", "last_timestamp", "block_key", "first_url", "urls", "snapshot_source", "snapshot_library", "snapshot_mode", "__ingest_ts"])}, click_count: 'BIGINT', keypress_count: 'BIGINT', mouse_activity_count: 'BIGINT', active_milliseconds: 'BIGINT', console_log_count: 'BIGINT', console_warn_count: 'BIGINT', console_error_count: 'BIGINT', size: 'BIGINT', event_count: 'BIGINT', message_count: 'BIGINT', retention_period_days: 'BIGINT', is_deleted: 'BIGINT'}))
		 TO '${join(dir, "recordings.parquet")}' (FORMAT PARQUET);
		 COPY (SELECT * REPLACE (CAST(timestamp AS TIMESTAMP) AS timestamp, CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${join(dir, "events.jsonl")}', format = 'newline_delimited', columns = {${text(["event_id", "project_id", "event", "distinct_id", "person_id", "person_key", "session_id", "properties", "person_properties", "timestamp", "__ingest_ts"])}}))
		 TO '${join(dir, "events.parquet")}' (FORMAT PARQUET);
		 COPY (SELECT '' AS from_person_key, '' AS person_key, 0 AS version,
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
	const replay: Recordings = {
		store,
		rows: { emit: async () => {} },
		hide: async () => ({ rows: 0, partitions: 0, delete_files: 0 }),
	};
	return { engine, recordings: replay };
}

/** A project, its recordings and events where given. */
function project(recordings?: MadeRecording[], events?: MadeEvent[]): Project {
	// PostHog's queries leave test accounts in unless asked, as its tests' project does here
	// (§5.16); the memory store keeps it at once, unawaited.
	const flags = new MemoryFlagStore();
	void flags.changeProjectSettings({ test_account_filters_default_checked: false }, 0);
	if (!recordings && !events) return libraryProject(nodeSql(), { id: PROJECT, flags });
	const made = recorded(recordings, events);
	return libraryProject(nodeSql(), {
		id: PROJECT,
		flags,
		engine: made.engine,
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		recordings: made.recordings,
	});
}

/** A playlist written straight to its table, as `SessionRecordingPlaylist.objects.create`. */
function playlistRecord(
	p: Project,
	fields: {
		name?: string | null;
		type?: PlaylistType;
		pinned?: boolean;
		filters?: Json;
		created_by?: string;
		at?: number;
	} = {},
): string {
	const made = p.work.playlists.create({
		name: fields.name ?? null,
		derived_name: null,
		description: "",
		pinned: fields.pinned ?? false,
		type: fields.type ?? "collection",
		filters: fields.filters ?? {},
		by: fields.created_by ?? "admin",
		now: fields.at ?? p.now(),
	});
	return made.short_id;
}

/** A pin written straight to its table: what is known of its recording, as given. */
function pinRecord(p: Project, shortId: string, sessionId: string, start: number | null = null) {
	const outcome = p.work.playlists.pin(
		shortId,
		[
			{
				session_id: sessionId,
				start_time: start,
				expires_at: start === null ? null : Math.floor(start / DAY) * DAY + 30 * DAY,
			},
		],
		p.now(),
	);
	expect(outcome && !("refused" in outcome)).toBe(true);
}

async function createPlaylist(
	p: Project,
	data: Json,
	expected = 201,
	token = ADMIN,
): Promise<Answer> {
	const made = await p.call("POST", "/v0/session_recording_playlists", data, token);
	expect(made.status, JSON.stringify(made.body)).toBe(expected);
	return made;
}

const playlists = async (p: Project, query = ""): Promise<Json[]> => {
	const got = await p.call("GET", `/v0/session_recording_playlists${query}`);
	expect(got.status, JSON.stringify(got.body)).toBe(200);
	return got.body.session_recording_playlists as Json[];
};

const nonSynthetic = async (p: Project, query = "", synthetic = 1): Promise<Json[]> => {
	const all = await playlists(p, query);
	expect(all.filter((one) => one.is_synthetic)).toHaveLength(synthetic);
	return all.filter((one) => !one.is_synthetic);
};

/** Every page of a list, by its cursor. */
async function walk(p: Project, query: string): Promise<Json[]> {
	const seen: Json[] = [];
	let cursor: string | null = null;
	do {
		const page: Answer = await p.call(
			"GET",
			`/v0/session_recording_playlists?${query}${cursor ? `&cursor=${cursor}` : ""}`,
		);
		expect(page.status, JSON.stringify(page.body)).toBe(200);
		const results = page.body.session_recording_playlists as Json[];
		if (page.body.next_cursor)
			expect(results.length, "interior pages are full").toBe(
				Number(new URLSearchParams(query).get("limit")),
			);
		seen.push(...results);
		cursor = page.body.next_cursor as string | null;
	} while (cursor);
	return seen;
}

const recordingIds = (answer: Answer) =>
	((answer.body.results as Json).recordings as Json[]).map((one) => one.id);

describe("TestSessionRecordingPlaylist (test_session_recording_playlist.py)", () => {
	it("test_list_playlists_when_there_are_no_playlists", async () => {
		const p = project();
		const results = await playlists(p);
		expect(results.length).toBeGreaterThan(0);
		expect(results.every((one) => one.is_synthetic)).toBe(true);
	});

	it("test_list_playlists_when_there_are_some_playlists", async () => {
		const p = project();
		const one = (await createPlaylist(p, { name: "test", type: "collection" })).body;
		p.later();
		const two = (await createPlaylist(p, { name: "test2", type: "collection" })).body;
		const results = await nonSynthetic(p);
		const shape = (made: Json, name: string) => ({
			is_synthetic: false,
			created_at: "2026-10-02T12:00:0" + (name === "test2" ? "1Z" : "0Z"),
			created_by: "admin",
			deleted: false,
			derived_name: null,
			description: "",
			filters: {},
			id: made.id,
			last_modified_at: "2026-10-02T12:00:0" + (name === "test2" ? "1Z" : "0Z"),
			last_modified_by: "admin",
			name,
			pinned: false,
			recordings_counts: {
				collection: { count: null, watched_count: null },
				saved_filters: {
					count: null,
					has_more: null,
					watched_count: null,
					increased: null,
					last_refreshed_at: null,
				},
			},
			short_id: made.short_id,
			type: "collection",
		});
		expect(results).toEqual([shape(two, "test2"), shape(one, "test")]);
	});

	describe("test_rejects_invalid_playlist_type", () => {
		const cases: Array<[string, Json, Json]> = [
			[
				"without_type",
				{ name: "test" },
				{
					code: "invalid_input",
					detail: "Must provide a valid playlist type: either filters or collection",
					type: "validation_error",
				},
			],
			[
				"with_unknown_type",
				{ name: "test", type: "tomato" },
				{
					attr: "type",
					code: "invalid_choice",
					detail: '"tomato" is not a valid choice.',
					type: "validation_error",
				},
			],
		];
		for (const [name, data, expected] of cases) {
			it(`test_rejects_invalid_playlist_type_${name}`, async () => {
				const p = project();
				expect((await createPlaylist(p, data, 400)).body).toEqual(expected);
			});
		}
	});

	describe("test_creates_playlist_with_type", () => {
		const cases: Array<[string, Json, string]> = [
			[
				"filters",
				{ name: "test filters", type: "filters", filters: { events: ["test"] } },
				"filters",
			],
			["collection", { name: "test collection", type: "collection" }, "collection"],
		];
		for (const [name, data, type] of cases) {
			it(`test_creates_playlist_with_type_${name}`, async () => {
				const p = project();
				const made = (await createPlaylist(p, data)).body;
				expect(made).toMatchObject({ name: data.name, type });
				const stored = await p.call(
					"GET",
					`/v0/session_recording_playlists/${made.short_id as string}`,
				);
				expect(stored.body.type).toBe(type);
			});
		}
	});

	describe("test_rejects_invalid_filter_combinations", () => {
		const cases: Array<[string, Json, string]> = [
			[
				"saved_filters_with_no_filters",
				{ type: "filters" },
				"You must provide a valid filters when creating a saved filter",
			],
			[
				"collection_with_filters",
				{ type: "collection", filters: { events: [{ id: "test" }] } },
				"You cannot create a collection with filters",
			],
		];
		for (const [name, data, detail] of cases) {
			it(`test_rejects_invalid_filter_combinations_${name}`, async () => {
				const p = project();
				expect((await createPlaylist(p, data, 400)).body).toEqual({
					code: "invalid_input",
					detail,
					type: "validation_error",
				});
			});
		}
	});

	it("test_gets_individual_playlist_by_shortid", async () => {
		const p = project();
		const made = (await createPlaylist(p, { type: "collection" })).body;
		const got = await p.call("GET", `/v0/session_recording_playlists/${made.short_id as string}`);
		expect(got.body.short_id).toBe(made.short_id);
	});

	it("test_updates_playlist", async () => {
		const p = project();
		const made = (await createPlaylist(p, { type: "filters", filters: { events: ["original"] } }))
			.body;
		p.travel("2022-01-02T00:00:00Z");
		const changed = await p.call(
			"PATCH",
			`/v0/session_recording_playlists/${made.short_id as string}`,
			{
				name: "changed name",
				description: "changed description",
				filters: { events: ["updated"] },
				pinned: true,
			},
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(changed.body).toMatchObject({
			short_id: made.short_id,
			name: "changed name",
			description: "changed description",
			filters: { events: ["updated"] },
			pinned: true,
			created_at: made.created_at,
			last_modified_at: "2022-01-02T00:00:00Z",
		});
	});

	it("test_cannot_update_type", async () => {
		const p = project();
		const made = (await createPlaylist(p, { type: "collection" })).body;
		const changed = await p.call(
			"PATCH",
			`/v0/session_recording_playlists/${made.short_id as string}`,
			{
				type: "filters",
				filters: { events: ["test"] },
			},
		);
		expect(changed.status).toBe(400);
	});

	describe("test_cannot_update_saved_filter_to_have_no_filters", () => {
		for (const [name, filters] of [
			["empty_dict", {}],
			["none", null],
		] as const) {
			it(`test_cannot_update_saved_filter_to_have_no_filters_${name}`, async () => {
				const p = project();
				const made = (await createPlaylist(p, { type: "filters", filters: { events: ["test"] } }))
					.body;
				const changed = await p.call(
					"PATCH",
					`/v0/session_recording_playlists/${made.short_id as string}`,
					{ type: "filters", filters },
				);
				expect(changed.status).toBe(400);
			});
		}
	});

	it("test_does_not_count_empty_object_as_filters", async () => {
		const p = project();
		const made = (await createPlaylist(p, { type: "collection" })).body;
		const changed = await p.call(
			"PATCH",
			`/v0/session_recording_playlists/${made.short_id as string}`,
			{
				filters: {},
				deleted: true,
			},
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
	});

	it("test_cannot_update_collection_to_have_filters", async () => {
		const p = project();
		const made = (await createPlaylist(p, { type: "collection" })).body;
		const changed = await p.call(
			"PATCH",
			`/v0/session_recording_playlists/${made.short_id as string}`,
			{
				filters: { events: ["test"] },
			},
		);
		expect(changed.status).toBe(400);
		expect(changed.body.detail).toBe("You cannot update a collection to add filters");
	});

	it("test_rejects_updates_to_readonly_playlist_properties", async () => {
		// Adapted: `short_id` refused, as every field a change does not take; `type` ignored, as PostHog ignores it.
		const p = project();
		const made = (
			await createPlaylist(p, { name: "initial for readonly test", type: "collection" })
		).body;
		const path = `/v0/session_recording_playlists/${made.short_id as string}`;
		const readOnly = await p.call("PATCH", path, { short_id: "something else" });
		expect(readOnly.status).toBe(400);
		expect(readOnly.body.attr).toBe("short_id");
		const changed = await p.call("PATCH", path, {
			type: "filters",
			name: "updated name for readonly test",
			pinned: true,
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(changed.body).toMatchObject({
			short_id: made.short_id,
			type: "collection",
			name: "updated name for readonly test",
			pinned: true,
		});
	});

	describe("test_filters_based_on_params", () => {
		const cases: Array<[string, string, number[]]> = [
			["search_my", "search=my", [2]],
			["search_playlist", "search=playlist", [2, 0]],
			["user_true", "user=true", [1, 0]],
			["pinned_true", "pinned=true", [1]],
			["created_by_other", "created_by=tok_other", [2]],
		];
		for (const [name, query, expected] of cases) {
			it(`test_filters_based_on_params_${name}`, async () => {
				const p = project();
				const made = [
					playlistRecord(p, { name: "playlist", at: NOW }),
					playlistRecord(p, { pinned: true, at: NOW + 1 }),
					playlistRecord(p, { name: "my playlist", created_by: "tok_other", at: NOW + 2 }),
				];
				const results = await nonSynthetic(p, `?${query}`, 0);
				expect(results.map((one) => one.short_id)).toEqual(expected.map((i) => made[i]));
			});
		}
	});

	it("test_filters_saved_filters_type", async () => {
		const p = project();
		const one = playlistRecord(p, { name: "pinned only", type: "collection" });
		pinRecord(p, one, sid(1));
		// A collection with filters, as PostHog's older rows can be: written straight to its table.
		const two = playlistRecord(p, {
			name: "pinned and filters",
			type: "collection",
			filters: { events: ["test"] },
		});
		pinRecord(p, two, sid(2));
		playlistRecord(p, { name: "filters only", type: "filters", filters: { events: ["test"] } });
		playlistRecord(p, { name: "deleted pinned only", type: "collection" });
		const results = await playlists(p, "?type=filters");
		expect(results.map((one) => one.name)).toEqual(["filters only"]);
	});

	it("test_cannot_pin_items_to_filters_type_playlist", async () => {
		const p = project();
		const made = (
			await createPlaylist(p, {
				name: "test filters only",
				type: "filters",
				filters: { events: ["test"] },
			})
		).body;
		const pinned = await p.call(
			"POST",
			`/v0/session_recording_playlists/${made.short_id as string}/recordings/test-session-id`,
		);
		expect(pinned.status).toBe(400);
		expect(pinned.body).toEqual({
			type: "validation_error",
			code: "invalid_input",
			detail: "Cannot add recordings to a playlist that is type 'filters'.",
		});
		expect(p.work.playlists.pins(made.short_id as string)).toEqual([]);
	});

	it.skipIf(!hasDuckDb())("test_get_pinned_recordings_for_playlist", async () => {
		const threeDaysAgo = NOW - 3 * DAY;
		const p = project([
			{ session: sid(1), start: threeDaysAgo },
			{ session: sid(2), start: threeDaysAgo },
		]);
		const playlist = playlistRecord(p, { name: "playlist" });
		for (const session of [sid(1), sid(2), "session-missing"])
			expect(
				(await p.call("POST", `/v0/session_recording_playlists/${playlist}/recordings/${session}`))
					.status,
			).toBe(200);
		const got = await p.call("GET", `/v0/session_recording_playlists/${playlist}/recordings`);
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		expect(new Set(recordingIds(got))).toEqual(new Set([sid(1), sid(2)]));
	});

	it.skipIf(!hasDuckDb())("test_fetch_playlist_recordings", async () => {
		const threeDaysAgo = NOW - 3 * DAY;
		const p = project([
			{ session: sid(1), start: threeDaysAgo },
			{ session: sid(2), start: threeDaysAgo },
		]);
		const one = playlistRecord(p, { name: "playlist1" });
		const two = playlistRecord(p, { name: "playlist2" });
		await p.call("POST", `/v0/session_recording_playlists/${one}/recordings/${sid(1)}`);
		await p.call("POST", `/v0/session_recording_playlists/${one}/recordings/${sid(2)}`);
		await p.call("POST", `/v0/session_recording_playlists/${two}/recordings/${sid(1)}`);
		const first = await p.call("GET", `/v0/session_recording_playlists/${one}/recordings`);
		expect(new Set(recordingIds(first))).toEqual(new Set([sid(1), sid(2)]));
		const second = await p.call("GET", `/v0/session_recording_playlists/${two}/recordings`);
		expect(recordingIds(second)).toEqual([sid(1)]);
	});

	it.skipIf(!hasDuckDb())("test_collection_recordings_keep_one_year_search_bound", async () => {
		// Five years' retention keeps the old recording alive: only the collection's year leaves it out.
		const p = project([
			{ session: sid(1), start: NOW - 3 * DAY, retention: "5y" },
			{ session: sid(2), start: NOW - 400 * DAY, retention: "5y" },
		]);
		const playlist = playlistRecord(p, { name: "collection" });
		for (const session of [sid(1), sid(2)])
			await p.call("POST", `/v0/session_recording_playlists/${playlist}/recordings/${session}`);
		const got = await p.call("GET", `/v0/session_recording_playlists/${playlist}/recordings`);
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		expect(recordingIds(got)).toEqual([sid(1)]);
	});

	it("test_add_remove_static_playlist_items", async () => {
		const p = project();
		const one = playlistRecord(p, { name: "playlist1" });
		const two = playlistRecord(p, { name: "playlist2" });
		const base = (shortId: string, session: string) =>
			`/v0/session_recording_playlists/${shortId}/recordings/${session}`;
		for (const [shortId, session] of [
			[one, "1"],
			[one, "2"],
			[two, "2"],
		] as const) {
			const added = await p.call("POST", base(shortId, session));
			expect(added.status).toBe(200);
			expect(added.body).toEqual({ success: true });
		}
		expect(
			p.work.playlists
				.pins(one)
				?.map((pin) => pin.session_id)
				.sort(),
		).toEqual(["1", "2"]);
		expect(p.work.playlists.pins(two)?.map((pin) => pin.session_id)).toEqual(["2"]);
		for (const [shortId, session] of [
			[one, "1"],
			[one, "2"],
			[two, "2"],
		] as const) {
			const removed = await p.call("DELETE", base(shortId, session));
			expect(removed.body).toEqual({ success: true });
		}
		expect(p.work.playlists.pins(one)).toEqual([]);
		expect(p.work.playlists.pins(two)).toEqual([]);
	});

	it("test_filters_playlist_by_type", async () => {
		const p = project();
		const filters = playlistRecord(p, {
			name: "Filters Explicit",
			type: "filters",
			filters: { events: ["test"] },
		});
		const items = playlistRecord(p, {
			name: "Collection Explicit Items",
			type: "collection",
			filters: { events: ["test"] },
		});
		const noFilters = playlistRecord(p, {
			name: "Collection Explicit No Filters",
			type: "collection",
		});
		pinRecord(p, items, sid(1));
		pinRecord(p, noFilters, sid(1));
		expect((await playlists(p, "?type=filters")).map((one) => one.short_id)).toEqual([filters]);
		expect(new Set((await nonSynthetic(p, "?type=collection")).map((one) => one.short_id))).toEqual(
			new Set([items, noFilters]),
		);
		expect(await nonSynthetic(p)).toHaveLength(3);
	});

	describe("test_filters_playlist_by_collection_type", () => {
		const cases: Array<[string, string, number, number]> = [
			["no_filter", "", 1, 2],
			["custom_only", "?collection_type=custom", 0, 2],
			["synthetic_only", "?collection_type=synthetic", 1, 0],
		];
		for (const [name, query, synthetic, custom] of cases) {
			it(`test_filters_playlist_by_collection_type_${name}`, async () => {
				const p = project();
				const one = playlistRecord(p, { name: "Custom Collection One" });
				const two = playlistRecord(p, { name: "Custom Collection Two" });
				const results = await playlists(p, query);
				expect(results.filter((r) => r.is_synthetic)).toHaveLength(synthetic);
				const customs = results.filter((r) => !r.is_synthetic);
				expect(customs).toHaveLength(custom);
				if (custom > 0)
					expect(new Set(customs.map((r) => r.short_id))).toEqual(new Set([one, two]));
			});
		}
	});

	describe("test_bulk_add_remove_playlist_items", () => {
		for (const [name, count] of [
			["single_recording", 1],
			["small_batch", 3],
			["large_batch", 15],
		] as const) {
			it(`test_bulk_add_remove_playlist_items_${name}`, async () => {
				const p = project();
				const playlist = playlistRecord(p, { name: "bulk playlist" });
				const ids = Array.from({ length: count }, (_, i) => `bulk-session-${i}`);
				const added = await p.call(
					"POST",
					`/v0/session_recording_playlists/${playlist}/recordings/bulk_add`,
					{ session_recording_ids: ids },
				);
				expect(added.status, JSON.stringify(added.body)).toBe(200);
				expect(added.body).toEqual({ success: true, added_count: count, total_requested: count });
				expect(
					p.work.playlists
						.pins(playlist)
						?.map((pin) => pin.session_id)
						.sort(),
				).toEqual([...ids].sort());
				const removed = await p.call(
					"POST",
					`/v0/session_recording_playlists/${playlist}/recordings/bulk_delete`,
					{ session_recording_ids: ids },
				);
				expect(removed.body).toEqual({
					success: true,
					deleted_count: count,
					total_requested: count,
				});
				expect(p.work.playlists.pins(playlist)).toEqual([]);
			});
		}
	});

	describe("test_bulk_add_validation_errors", () => {
		const cases: Array<[string, unknown, string | null]> = [
			["empty_array", [], "must be provided as a non-empty array"],
			["non_array_input", "not_an_array", null],
			[
				"too_many_recordings",
				Array.from({ length: 21 }, (_, i) => `session-${i}`),
				"Cannot process more than 20 recordings at once",
			],
		];
		for (const [name, ids, message] of cases) {
			it(`test_bulk_add_validation_errors_${name}`, async () => {
				const p = project();
				const playlist = playlistRecord(p, { name: "bulk validation playlist" });
				const added = await p.call(
					"POST",
					`/v0/session_recording_playlists/${playlist}/recordings/bulk_add`,
					{ session_recording_ids: ids },
				);
				expect(added.status).toBe(400);
				if (message) expect(String(added.body.detail)).toContain(message);
			});
		}
	});

	it("test_cannot_bulk_add_to_filters_playlist", async () => {
		const p = project();
		const playlist = playlistRecord(p, {
			name: "filters only playlist",
			type: "filters",
			filters: { events: ["x"] },
		});
		const added = await p.call(
			"POST",
			`/v0/session_recording_playlists/${playlist}/recordings/bulk_add`,
			{ session_recording_ids: ["session-1", "session-2"] },
		);
		expect(added.status).toBe(400);
		expect(String(added.body.detail)).toContain(
			"Cannot add recordings to a playlist that is type 'filters'",
		);
	});

	it("test_bulk_add_partial_success", async () => {
		const p = project();
		const playlist = playlistRecord(p, { name: "partial success playlist" });
		await p.call("POST", `/v0/session_recording_playlists/${playlist}/recordings/existing-session`);
		const added = await p.call(
			"POST",
			`/v0/session_recording_playlists/${playlist}/recordings/bulk_add`,
			{ session_recording_ids: ["existing-session", "new-session-1", "new-session-2"] },
		);
		expect(added.body).toEqual({ success: true, added_count: 2, total_requested: 3 });
	});

	describe("test_pagination_covers_every_db_playlist_across_pages", () => {
		const cases: Array<[string, string, number]> = [
			["desc_boundary", "-last_modified_at", 30],
			["desc_smaller", "-last_modified_at", 17],
			["asc_boundary", "last_modified_at", 30],
			["name_asc", "name", 12],
		];
		for (const [name, order, limit] of cases) {
			it(`test_pagination_covers_every_db_playlist_across_pages_${name}`, async () => {
				const p = project();
				for (let i = 0; i < 50; i++)
					playlistRecord(p, { name: `playlist-${String(i).padStart(2, "0")}`, at: NOW + i });
				const seen = await walk(p, `order=${order}&limit=${limit}`);
				const synthetic = new Set(seen.filter((r) => r.is_synthetic).map((r) => r.short_id));
				expect(synthetic.size).toBeGreaterThan(0);
				const db = seen.filter((r) => !r.is_synthetic).map((r) => r.short_id);
				// Every playlist exactly once: no skips, no duplicates.
				expect(db).toHaveLength(50);
				expect(new Set(db).size).toBe(50);
				expect(seen).toHaveLength(50 + synthetic.size);
			});
		}
	});

	it("test_pagination_returns_displaced_db_playlists_on_later_pages", async () => {
		const p = project();
		for (let i = 0; i < 30; i++)
			playlistRecord(p, { name: `playlist-${String(i).padStart(2, "0")}`, at: NOW + i });
		const first = await p.call("GET", "/v0/session_recording_playlists?limit=30");
		const firstResults = first.body.session_recording_playlists as Json[];
		expect(firstResults).toHaveLength(30);
		expect(firstResults.filter((r) => r.is_synthetic).length).toBeGreaterThan(0);
		expect(first.body.next_cursor).not.toBeNull();
		const second = await p.call(
			"GET",
			`/v0/session_recording_playlists?limit=30&cursor=${first.body.next_cursor as string}`,
		);
		const secondResults = second.body.session_recording_playlists as Json[];
		// The playlists the synthetic one displaced are here.
		expect(secondResults).toHaveLength(1);
		expect(secondResults.every((r) => !r.is_synthetic)).toBe(true);
		expect(second.body.next_cursor).toBeNull();
		const firstDb = new Set(firstResults.filter((r) => !r.is_synthetic).map((r) => r.short_id));
		const secondDb = new Set(secondResults.map((r) => r.short_id));
		expect([...firstDb].some((id) => secondDb.has(id))).toBe(false);
		expect(firstDb.size + secondDb.size).toBe(30);
	});

	it("test_pagination_with_name_sort_places_synthetics_by_name", async () => {
		const p = project();
		playlistRecord(p, { name: "aaa-first" });
		playlistRecord(p, { name: "zzz-last" });
		const page = await p.call("GET", "/v0/session_recording_playlists?order=name&limit=2");
		const names = (page.body.session_recording_playlists as Json[]).map((r) => r.name);
		// "aaa-first" before the synthetic one; "zzz-last" after it, so not on this page.
		expect(names).toEqual(["aaa-first", "Frustration signals"]);
	});

	it("test_pagination_with_name_sort_is_case_insensitive", async () => {
		const p = project();
		const names = ["Banana", "apple", "Cherry", "date", "Elder", "fig", "Grape", "kiwi"];
		for (const name of names) playlistRecord(p, { name });
		const seen = await walk(p, "order=name&limit=5");
		expect(seen.filter((r) => !r.is_synthetic).map((r) => r.name)).toEqual([
			"apple",
			"Banana",
			"Cherry",
			"date",
			"Elder",
			"fig",
			"Grape",
			"kiwi",
		]);
	});

	it("test_pagination_with_name_ties_across_page_boundary", async () => {
		// Adapted: PostHog's "Expiring soon" collides with a synthetic name; here "Frustration signals" does.
		const p = project();
		const made = new Set<string>();
		for (const name of [
			"dup-a",
			"dup-a",
			"dup-a",
			"Frustration signals",
			"Frustration signals",
			"dup-z",
			"dup-z",
			"dup-z",
		])
			made.add(playlistRecord(p, { name }));
		const seen = (await walk(p, "order=name&limit=3"))
			.filter((r) => !r.is_synthetic)
			.map((r) => r.short_id);
		expect(new Set(seen)).toEqual(made);
		expect(seen).toHaveLength(made.size);
	});

	it("test_pagination_synthetics_only_when_no_db_collections", async () => {
		const p = project();
		const seen = await walk(p, "limit=3");
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every((r) => r.is_synthetic)).toBe(true);
		expect(new Set(seen.map((r) => r.short_id)).size).toBe(seen.length);
	});

	it("test_pagination_with_zero_synthetics", async () => {
		const p = project();
		const names = Array.from({ length: 8 }, (_, i) => `custom-${String(i).padStart(2, "0")}`);
		for (const name of names) playlistRecord(p, { name });
		const seen = await walk(p, "collection_type=custom&limit=3");
		expect(seen.some((r) => r.is_synthetic)).toBe(false);
		expect(seen.map((r) => r.name).sort()).toEqual(names);
	});
});

describe("TestSessionRecordingPlaylistPersonalAPIKey", () => {
	describe("test_personal_api_key_can_access_read_endpoints", () => {
		for (const [name, suffix] of [
			["list", ""],
			["retrieve", "/{short_id}"],
			["recordings", "/{short_id}/recordings"],
		] as const) {
			it(`test_personal_api_key_can_access_read_endpoints_${name}`, async () => {
				const p = project([], []);
				const playlist = playlistRecord(p, { name: "test playlist" });
				const path = `/v0/session_recording_playlists${suffix.replace("{short_id}", playlist)}`;
				const token = await p.issue(["session_recording_playlist:read"]);
				const got = await p.call("GET", path, undefined, token);
				if (name === "recordings") {
					// Adapted: a playlist's recordings need `session_recording:read` too.
					expect(got.status).toBe(403);
					expect(got.body).toMatchObject({ extra: { scope: "session_recording:read" } });
					const both = await p.issue(["session_recording_playlist:read", "session_recording:read"]);
					expect((await p.call("GET", path, undefined, both)).status).toBe(200);
					return;
				}
				expect(got.status).toBe(200);
			});
		}
	});

	const WRITES: Array<[string, string, Json | undefined]> = [
		["create", "", { name: "new playlist", type: "collection" }],
		["add_recording", "/{short_id}/recordings/test-session-id", undefined],
		["bulk_add", "/{short_id}/recordings/bulk_add", { session_recording_ids: ["test-session-id"] }],
		[
			"bulk_delete",
			"/{short_id}/recordings/bulk_delete",
			{ session_recording_ids: ["test-session-id"] },
		],
	];

	describe("test_personal_api_key_can_access_write_endpoints", () => {
		for (const [name, suffix, data] of WRITES) {
			it(`test_personal_api_key_can_access_write_endpoints_${name}`, async () => {
				const p = project();
				const playlist = playlistRecord(p, { name: "test playlist" });
				const token = await p.issue(["session_recording_playlist:write"]);
				const done = await p.call(
					"POST",
					`/v0/session_recording_playlists${suffix.replace("{short_id}", playlist)}`,
					data,
					token,
				);
				expect(done.status, JSON.stringify(done.body)).toBe(name === "create" ? 201 : 200);
			});
		}
	});

	describe("test_personal_api_key_with_read_scope_denied_on_write_endpoints", () => {
		for (const [name, suffix, data] of WRITES) {
			it(`test_personal_api_key_with_read_scope_denied_on_write_endpoints_${name}`, async () => {
				const p = project();
				const playlist = playlistRecord(p, { name: "test playlist" });
				const token = await p.issue(["session_recording_playlist:read"]);
				const done = await p.call(
					"POST",
					`/v0/session_recording_playlists${suffix.replace("{short_id}", playlist)}`,
					data,
					token,
				);
				expect(done.status).toBe(403);
			});
		}
	});

	describe("test_personal_api_key_denied_without_correct_scope_or_team", () => {
		it("test_personal_api_key_denied_without_correct_scope_or_team_wrong_scope", async () => {
			const p = project();
			const token = await p.issue(["insight:read"]);
			expect(
				(await p.call("GET", "/v0/session_recording_playlists", undefined, token)).status,
			).toBe(403);
		});

		it("test_personal_api_key_denied_without_correct_scope_or_team_wrong_team", async () => {
			// Adapted: another project's token is not this deployment's.
			const p = project();
			const other = libraryProject(nodeSql(), { id: "other" });
			const token = await other.issue(["session_recording_playlist:read"]);
			expect(
				(await p.call("GET", "/v0/session_recording_playlists", undefined, token)).status,
			).toBe(401);
		});
	});
});

describe("TestSessionRecordingPlaylistTeamIsolation", () => {
	it("test_list_only_returns_own_team_playlists", async () => {
		const other = project();
		playlistRecord(other, { name: "other team playlist" });
		const p = project();
		playlistRecord(p, { name: "my team playlist" });
		expect((await nonSynthetic(p)).map((r) => r.name)).toEqual(["my team playlist"]);
	});

	describe("test_cannot_access_playlist_from_another_team", () => {
		for (const [name, method, suffix, data] of [
			["retrieve", "GET", "/{short_id}", undefined],
			["update", "PATCH", "/{short_id}", { name: "hacked" }],
			["recordings", "GET", "/{short_id}/recordings", undefined],
			["add_recording", "POST", "/{short_id}/recordings/test-session", undefined],
		] as const) {
			it(`test_cannot_access_playlist_from_another_team_${name}`, async () => {
				const other = project();
				const theirs = playlistRecord(other, { name: "other team playlist" });
				const p = project([], []);
				const got = await p.call(
					method,
					`/v0/session_recording_playlists${suffix.replace("{short_id}", theirs)}`,
					data,
				);
				expect(got.status).toBe(404);
			});
		}
	});
});

describe("TestPrecomputeRecordingsCounts", () => {
	it("test_collection_with_items_attaches_count", async () => {
		const p = project();
		const playlist = playlistRecord(p, { name: "with items" });
		for (const n of [1, 2, 3]) pinRecord(p, playlist, sid(n));
		const got = await p.call("GET", `/v0/session_recording_playlists/${playlist}`);
		expect((got.body.recordings_counts as Json).collection).toEqual({
			count: 3,
			watched_count: null,
		});
	});

	it("test_gone_items_excluded_from_count_and_watched_expired", async () => {
		// Adapted: a pin is hard deleted here, so of PostHog's two only the expired one applies.
		const p = project();
		const playlist = playlistRecord(p, { name: "gone" });
		pinRecord(p, playlist, sid(1), NOW - 31 * DAY);
		pinRecord(p, playlist, sid(2), NOW - 29 * DAY);
		const listed = (await nonSynthetic(p)).find((r) => r.short_id === playlist) as Json;
		expect((listed.recordings_counts as Json).collection).toEqual({
			count: 1,
			watched_count: null,
		});
	});

	it("test_list_clamps_limit_query_param_to_max", async () => {
		// Adapted: past 500 is refused, where PostHog clamps it.
		const p = project();
		const got = await p.call("GET", "/v0/session_recording_playlists?limit=600");
		expect(got.status).toBe(400);
		expect(got.body.attr).toBe("limit");
		expect((await p.call("GET", "/v0/session_recording_playlists?limit=500")).status).toBe(200);
	});

	it("test_list_with_zero_limit_does_not_loop_pagination", async () => {
		// Adapted: refused, where PostHog falls back to its default page.
		const p = project();
		expect((await p.call("GET", "/v0/session_recording_playlists?limit=0")).status).toBe(400);
	});

	describe("test_parse_positive_int", () => {
		for (const [value, expected] of [
			["30", 200],
			["0", 400],
			["-5", 400],
			["abc", 400],
		] as const) {
			it(`test_parse_positive_int[${value}]`, async () => {
				const p = project();
				expect((await p.call("GET", `/v0/session_recording_playlists?limit=${value}`)).status).toBe(
					expected,
				);
			});
		}
	});
});

describe("TestSyntheticPlaylists (test_synthetic_playlists.py)", () => {
	it("test_list_includes_synthetic_playlists", async () => {
		const p = project();
		const synthetic = (await playlists(p)).filter((r) =>
			String(r.short_id).startsWith("synthetic-"),
		);
		expect(synthetic.map((r) => r.short_id)).toEqual(["synthetic-frustrated"]);
	});

	it("test_retrieve_synthetic_playlist", async () => {
		const p = project();
		const got = await p.call("GET", "/v0/session_recording_playlists/synthetic-frustrated");
		expect(got.status).toBe(200);
		expect(got.body).toMatchObject({
			short_id: "synthetic-frustrated",
			name: "Frustration signals",
			type: "collection",
			created_by: null,
			last_modified_by: null,
			created_at: null,
			last_modified_at: null,
		});
	});

	describe("test_filter_excludes_synthetic_playlists", () => {
		const cases: Array<[string, string, string[]]> = [
			["type_filters", "type=filters", []],
			["user", "user=true", []],
			["pinned", "pinned=true", []],
			["created_by", "created_by=admin", []],
			// Adapted: PostHog's "watch" finds its watch history; here the name and description are searched.
			["?search=rage", "search=rage", ["synthetic-frustrated"]],
		];
		for (const [name, query, expected] of cases) {
			it(`test_filter_excludes_synthetic_playlists_${name}`, async () => {
				const p = project();
				const synthetic = (await playlists(p, `?${query}`)).filter((r) => r.is_synthetic);
				expect(synthetic.map((r) => r.short_id)).toEqual(expected);
			});
		}
	});

	it("test_cannot_update_synthetic_playlist", async () => {
		const p = project();
		const changed = await p.call("PATCH", "/v0/session_recording_playlists/synthetic-frustrated", {
			name: "Modified name",
			description: "Modified description",
		});
		expect(changed.status).toBe(400);
		expect(changed.body.detail).toBe("Cannot update synthetic playlists");
	});

	it("test_cannot_delete_synthetic_playlist", async () => {
		const p = project();
		expect(
			(await p.call("DELETE", "/v0/session_recording_playlists/synthetic-frustrated")).status,
		).toBe(405);
	});

	it("test_cannot_add_recordings_to_synthetic_playlist", async () => {
		const p = project();
		const base = "/v0/session_recording_playlists/synthetic-frustrated/recordings";
		expect((await p.call("POST", `${base}/session-1`)).status).toBe(400);
		const bulk = await p.call("POST", `${base}/bulk_add`, { session_recording_ids: ["session-1"] });
		expect(bulk.status).toBe(400);
		expect(await nonSynthetic(p)).toEqual([]);
	});

	it("test_pagination_includes_synthetics_only_on_first_page", async () => {
		const p = project();
		for (let i = 0; i < 25; i++) playlistRecord(p, { name: `DB Playlist ${i}`, at: NOW + i });
		const first = await p.call("GET", "/v0/session_recording_playlists?limit=20");
		const firstResults = first.body.session_recording_playlists as Json[];
		expect(firstResults).toHaveLength(20);
		expect(firstResults.some((r) => r.is_synthetic)).toBe(true);
		const second = await p.call(
			"GET",
			`/v0/session_recording_playlists?limit=20&cursor=${first.body.next_cursor as string}`,
		);
		expect((second.body.session_recording_playlists as Json[]).some((r) => r.is_synthetic)).toBe(
			false,
		);
		expect(firstResults.length + (second.body.session_recording_playlists as Json[]).length).toBe(
			26,
		);
	});

	it("test_pagination_limit_constrains_combined_results", async () => {
		// Adapted: one synthetic collection, so a page of one holds it.
		const p = project();
		const page = await p.call("GET", "/v0/session_recording_playlists?limit=1");
		expect(page.body.session_recording_playlists as Json[]).toHaveLength(1);
		expect(page.body.next_cursor).toBeNull();
	});

	describe("test_synthetic_playlists_sort_position", () => {
		for (const [name, order, first] of [
			["descending", "-last_modified_at", true],
			["ascending", "last_modified_at", false],
		] as const) {
			it(`test_synthetic_playlists_sort_position_${name}`, async () => {
				const p = project();
				const old = playlistRecord(p, { name: "Old Playlist", at: NOW - 10 * DAY });
				const middle = playlistRecord(p, { name: "Middle Playlist", at: NOW - 5 * DAY });
				const latest = playlistRecord(p, { name: "New Playlist", at: NOW });
				const order_ = (await playlists(p, `?order=${order}`)).map((r) => r.short_id);
				expect(order_).toEqual(
					first
						? ["synthetic-frustrated", latest, middle, old]
						: [old, middle, latest, "synthetic-frustrated"],
				);
			});
		}
	});
});

describe.skipIf(!hasDuckDb())("TestFrustrationSignalsSyntheticPlaylist", () => {
	const rage = (session: string, count: number, at = NOW - DAY): MadeEvent[] =>
		Array.from({ length: count }, (_, i) => ({ session, event: "$rageclick", at: at + i }));
	const exceptions = (session: string, count: number, at = NOW - DAY): MadeEvent[] =>
		Array.from({ length: count }, (_, i) => ({ session, event: "$exception", at: at + 100 + i }));

	/** Its sessions, as the object keeps them once asked: the most frustrated first. */
	async function sessions(p: Project): Promise<string[]> {
		const got = await p.call("GET", "/v0/session_recording_playlists/synthetic-frustrated");
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		return (await p.library.syntheticSessions("synthetic-frustrated", p.now())) ?? [];
	}

	it("test_frustrated_playlist_appears_in_list", async () => {
		const p = project([], []);
		expect((await playlists(p)).map((r) => r.short_id)).toContain("synthetic-frustrated");
	});

	it("test_frustrated_playlist_retrieve", async () => {
		const p = project([], []);
		const got = await p.call("GET", "/v0/session_recording_playlists/synthetic-frustrated");
		expect(got.body).toMatchObject({
			short_id: "synthetic-frustrated",
			name: "Frustration signals",
			type: "collection",
			is_synthetic: true,
			created_by: null,
		});
	});

	it("test_frustrated_sessions_detected", async () => {
		const p = project([], rage(sid(1), 2));
		expect(await sessions(p)).toContain(sid(1));
	});

	it("test_frustrated_sessions_ordered_by_score", async () => {
		const a = sid(1);
		const b = sid(2);
		const c = sid(3);
		// a: 2 rage clicks, 6; b: 2 and an exception, 8; c: 3 and 2 exceptions, 13.
		const p = project(
			[],
			[...rage(a, 2), ...rage(b, 2), ...exceptions(b, 1), ...rage(c, 3), ...exceptions(c, 2)],
		);
		expect(await sessions(p)).toEqual([c, b, a]);
	});

	it("test_frustrated_sessions_excludes_old_data", async () => {
		const p = project([], rage(sid(1), 1, NOW - 10 * DAY));
		expect(await sessions(p)).not.toContain(sid(1));
	});

	it("test_frustrated_sessions_caching", async () => {
		const p = project([], rage(sid(1), 2));
		expect(await p.library.syntheticSessions("synthetic-frustrated", p.now())).toBeNull();
		expect(await sessions(p)).toContain(sid(1));
		expect(await p.library.syntheticSessions("synthetic-frustrated", p.now())).not.toBeNull();
		// Kept an hour, PostHog's `CACHE_TTL`.
		p.later(3_600_000);
		expect(await p.library.syntheticSessions("synthetic-frustrated", p.now())).toBeNull();
	});

	it("test_frustrated_sessions_count", async () => {
		const p = project([], [...rage(sid(1), 2), ...rage(sid(2), 2), ...rage(sid(3), 2)]);
		const got = await p.call("GET", "/v0/session_recording_playlists/synthetic-frustrated");
		expect((got.body.recordings_counts as Json).collection).toMatchObject({
			count: 3,
			has_more: false,
		});
	});

	it("test_frustrated_sessions_pagination", async () => {
		const ids = [1, 2, 3, 4, 5].map(sid);
		// Varying rage clicks, all over 5, so the order is set; and a recording of each.
		const p = project(
			ids.map((session, i) => ({ session, start: NOW - DAY - i * 60_000 })),
			ids.flatMap((session, i) => rage(session, 6 - i)),
		);
		const seen: unknown[] = [];
		const sizes: number[] = [];
		let cursor: string | null = null;
		do {
			const page: Answer = await p.call(
				"GET",
				`/v0/session_recording_playlists/synthetic-frustrated/recordings?limit=2${cursor ? `&cursor=${cursor}` : ""}`,
			);
			expect(page.status, JSON.stringify(page.body)).toBe(200);
			const results = page.body.results as Json;
			sizes.push((results.recordings as Json[]).length);
			seen.push(...(results.recordings as Json[]).map((r) => r.id));
			cursor = results.next_cursor as string | null;
		} while (cursor);
		expect(sizes).toEqual([2, 2, 1]);
		expect(new Set(seen)).toEqual(new Set(ids));
	});
});

describe.skipIf(!hasDuckDb())("playlists: plovent's own", () => {
	it("runs a saved filter's question as its recordings, where PostHog answers its legacy pins", async () => {
		const p = project(
			[
				{ session: sid(1), start: NOW - DAY },
				{ session: sid(2), start: NOW - DAY },
			],
			[{ session: sid(1), event: "signed_up", at: NOW - DAY + 1000 }],
		);
		const made = (
			await createPlaylist(p, {
				type: "filters",
				name: "Sign-ups",
				filters: { window: { from: "-3d" }, events: ["signed_up"] },
			})
		).body;
		const got = await p.call(
			"GET",
			`/v0/session_recording_playlists/${made.short_id as string}/recordings`,
		);
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		expect(recordingIds(got)).toEqual([sid(1)]);
	});

	it("checks a saved filter as `/v0/query` reads a `recordings` question, and keeps it when a change leaves it out", async () => {
		const p = project();
		const bad = await createPlaylist(p, { type: "filters", filters: { evnts: ["x"] } }, 400);
		expect(bad.body).toMatchObject({ code: "unknown_field", attr: "filters.evnts" });
		const kind = await createPlaylist(
			p,
			{ type: "filters", filters: { kind: "recordings", events: ["x"] } },
			400,
		);
		expect(kind.body.attr).toBe("filters.kind");
		const made = (await createPlaylist(p, { type: "filters", filters: { events: ["x"] } })).body;
		const renamed = await p.call(
			"PATCH",
			`/v0/session_recording_playlists/${made.short_id as string}`,
			{
				name: "renamed",
			},
		);
		expect(renamed.status).toBe(200);
		expect(renamed.body).toMatchObject({ name: "renamed", filters: { events: ["x"] } });
	});

	it("learns a pin's start and expiry from its blocks, and answers an empty collection with nothing", async () => {
		const p = project([{ session: sid(1), start: NOW - 2 * DAY }], []);
		const playlist = playlistRecord(p, { name: "c" });
		const empty = await p.call("GET", `/v0/session_recording_playlists/${playlist}/recordings`);
		expect(empty.body).toEqual({
			kind: "recordings",
			results: { recordings: [], next_cursor: null },
		});
		await p.call("POST", `/v0/session_recording_playlists/${playlist}/recordings/${sid(1)}`);
		await p.call("POST", `/v0/session_recording_playlists/${playlist}/recordings/${sid(9)}`);
		const pins = p.work.playlists.pins(playlist) ?? [];
		expect(pins.find((pin) => pin.session_id === sid(1))).toMatchObject({
			start_time: NOW - 2 * DAY,
			expires_at: Math.floor((NOW - 2 * DAY) / DAY) * DAY + 30 * DAY,
		});
		expect(pins.find((pin) => pin.session_id === sid(9))).toMatchObject({
			start_time: null,
			expires_at: null,
		});
		// Unpinning one not pinned is no error.
		const removed = await p.call(
			"DELETE",
			`/v0/session_recording_playlists/${playlist}/recordings/${sid(7)}`,
		);
		expect(removed.body).toEqual({ success: true });
	});

	it("pages a collection's and a synthetic one's recordings while time passes", async () => {
		const ids = [1, 2, 3].map(sid);
		const p = project(
			ids.map((session, i) => ({ session, start: NOW - 10 * 60_000 - i * 60_000 })),
			ids.flatMap((session) =>
				Array.from({ length: 2 }, (_, i) => ({
					session,
					event: "$rageclick",
					at: NOW - 5 * 60_000 + i,
				})),
			),
		);
		const playlist = playlistRecord(p, { name: "recent" });
		for (const session of ids)
			await p.call("POST", `/v0/session_recording_playlists/${playlist}/recordings/${session}`);
		for (const shortId of [playlist, "synthetic-frustrated"]) {
			const seen: unknown[] = [];
			let cursor: string | null = null;
			do {
				// A minute between pages: each page is the same question still.
				p.later(60_000);
				const page: Answer = await p.call(
					"GET",
					`/v0/session_recording_playlists/${shortId}/recordings?limit=1${cursor ? `&cursor=${cursor}` : ""}`,
				);
				expect(page.status, JSON.stringify(page.body)).toBe(200);
				const results = page.body.results as Json;
				seen.push(...(results.recordings as Json[]).map((r) => r.id));
				cursor = results.next_cursor as string | null;
			} while (cursor);
			expect(seen).toEqual(ids);
		}
	});

	it("refuses a malformed session id, and a playlist made deleted", async () => {
		const p = project();
		const playlist = playlistRecord(p, { name: "c" });
		const bad = await p.call(
			"POST",
			`/v0/session_recording_playlists/${playlist}/recordings/bulk_add`,
			{
				session_recording_ids: ["ok-1", "not ok!"],
			},
		);
		expect(bad.status).toBe(400);
		expect(bad.body.attr).toBe("session_recording_ids[1]");
		expect((await createPlaylist(p, { type: "collection", deleted: true }, 400)).body.attr).toBe(
			"deleted",
		);
	});

	it("finds the collections pinning a recording, and brings a deleted playlist back", async () => {
		const p = project();
		const one = playlistRecord(p, { name: "one" });
		playlistRecord(p, { name: "two" });
		pinRecord(p, one, sid(1));
		expect(
			(await nonSynthetic(p, `?session_recording_id=${sid(1)}`)).map((r) => r.short_id),
		).toEqual([one]);
		expect(
			(await p.call("PATCH", `/v0/session_recording_playlists/${one}`, { deleted: true })).status,
		).toBe(200);
		expect((await p.call("GET", `/v0/session_recording_playlists/${one}`)).status).toBe(404);
		const back = await p.call("PATCH", `/v0/session_recording_playlists/${one}`, {
			deleted: false,
		});
		expect(back.body.deleted).toBe(false);
	});
});
