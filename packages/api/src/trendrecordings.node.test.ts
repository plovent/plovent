/**
 * A trend's actors with their recordings (API.md §5.15, `include_recordings`):
 * each person, or group, with the recorded sessions of the events the
 * number counts them at, through `handleApi`, the events and the recordings
 * read by DuckDB.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.). Its trends actors query,
 * `TrendsActorsQueryBuilder` at commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2
 * (`products/product_analytics/backend/hogql_queries/trends/trends_actors_query_builder.py`),
 * collects each actor's events as `matching_events`, which its
 * `RecordingsHelper` keeps to the sessions with a recording. Its tests at
 * that commit run every trends actors case with `includeRecordings=True`
 * (`trends/test/test_trends_persons.py`, `test_trends.py`) without reading
 * what comes back; those that do are the trends actors' own before HogQL,
 * at tag 1.43.0 (`posthog/queries/trends/test/test_person.py`:
 * `test_person_query_includes_recording_events`,
 * `test_person_query_does_not_include_recording_events_if_flag_not_set`,
 * `test_group_query_includes_recording_events`), whose `matching_events`
 * are the same `groupUniqArray(100)`.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG, MemoryQueryCache, type QueryPlan } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { writeFixture } from "@plovent/query/fixture";
import { type Made, type MadeGroup, madeFixture } from "@plovent/query/made";
import { recordingBlockKey } from "@plovent/schema";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import type { Recordings } from "./recordings.ts";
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
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
type Json = Record<string, unknown>;

/** A recording of a session from `at`, as `produce_replay_summary` makes one. */
interface Recorded {
	session: string;
	at: string;
	retention_period_days?: number;
	is_deleted?: boolean;
}

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const iso = (at: number) => new Date(at).toISOString().replace("T", " ").replace("Z", "");

/** DuckDB over the events, their groups and persons, and the recordings. */
function engineOf(events: Made[], groups: MadeGroup[], recorded: Recorded[]): DuckDbEngine {
	const dir = mkdtempSync(join(tmpdir(), "api-trend-recordings-"));
	dirs.push(dir);
	const people = [...new Set(events.map((event) => event.person))].map((key) => ({
		key,
		properties: { name: key },
	}));
	const tables = writeFixture(madeFixture(events, groups, people), dir);
	const rows = recorded.map((recording) => {
		const start = Date.parse(`${recording.at.replace(" ", "T")}Z`);
		return {
			session_id: recording.session,
			project_id: "test",
			distinct_id: "d-someone",
			person_id: "",
			first_timestamp: iso(start),
			last_timestamp: iso(start + 30_000),
			block_key: recordingBlockKey(
				"30d",
				"test",
				recording.session,
				start,
				start + 30_000,
				"a".repeat(32),
			),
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
			retention_period_days: recording.retention_period_days ?? 30,
			is_deleted: recording.is_deleted ? 1 : 0,
			__ingest_ts: iso(start + 60_000),
		};
	});
	writeFileSync(join(dir, "recordings.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n"));
	const parquet = join(dir, "recordings.parquet");
	execFileSync("duckdb", [
		"-c",
		`COPY (SELECT * REPLACE (CAST(first_timestamp AS TIMESTAMP) AS first_timestamp,
		                         CAST(last_timestamp AS TIMESTAMP) AS last_timestamp,
		                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${join(dir, "recordings.jsonl")}', format = 'newline_delimited'))
		 TO '${parquet}' (FORMAT PARQUET);`,
	]);
	return new DuckDbEngine({ tables: { ...tables, session_replay_events: parquet } });
}

const recordings: Recordings = {
	store: {
		put: async () => {},
		get: async () => null,
		list: async () => [],
		delete: async () => {},
	},
	rows: { emit: async () => {} },
	hide: async () => ({ rows: 0, partitions: 0, delete_files: 0 }),
};

async function setup(engine: DuckDbEngine, now: string, extra: Partial<ApiOptions> = {}) {
	const flags = new MemoryFlagStore();
	await flags.seeGroupTypes(["organization"], Date.parse(now));
	const options: ApiOptions = {
		tokens: new MemoryTokenStore(),
		flags,
		now: () => Date.parse(now),
		engine,
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		recordings,
		...extra,
	};
	const call = async (body: unknown, token = ADMIN, path = "/v0/query") => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
			ENV,
			options,
		);
		if (!response) throw new Error("not an API path");
		return { status: response.status, body: (await response.json()) as Json };
	};
	const issue = async (scopes: string[]) =>
		(await call({ label: "t", scopes }, ADMIN, "/v0/tokens")).body.token as string;
	const actors = async (body: Json) => {
		const answer = await call({ kind: "actors", include_recordings: true, ...body });
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return (answer.body.results as { actors: Array<Json & { properties: Json }> }).actors;
	};
	return { call, issue, actors };
}

const event = (uuid: string, at: string, window_id: string) => ({
	uuid,
	timestamp: `${at.replace(" ", "T")}:00.000Z`,
	window_id,
});

describe.skipIf(!hasDuckDb())("a trend's actors with their recordings", () => {
	// PostHog's frozen now, 2021-01-21T20:00:00Z, and its events of that evening.
	const NOW = "2021-01-21 20:00";
	const FIRST = "b06e5a5e-e001-4293-af81-ac73e194569d";
	const SECOND = "206e5a5e-e001-4293-af81-ac73e194569d";
	const PAGEVIEW = {
		kind: "trend",
		window: { from: "2021-01-21T00:00:00Z", to: "2021-01-22T00:00:00Z" },
		series: [{ event: "pageview" }],
	};
	const seen = (
		person: string,
		at: string,
		session: string | null,
		id?: string,
		properties: Json = {},
	): Made => ({
		person,
		event: "pageview",
		at,
		session,
		properties: {
			...properties,
			...(session === null ? {} : { $session_id: session, $window_id: `w${session.slice(1)}` }),
		},
		...(id ? { id } : {}),
	});

	it("matches retention entries and the returns that qualified for each interval", async () => {
		const later = "2021-01-23 20:02";
		const middle = "2021-01-22 20:01";
		const third = "306e5a5e-e001-4293-af81-ac73e194569d";
		const engine = engineOf(
			[
				seen("u1", NOW, "s1", FIRST),
				seen("u1", middle, "s2", SECOND),
				seen("u1", later, "s3", third),
				seen("u1", later, "s4", "406e5a5e-e001-4293-af81-ac73e194569d"),
			],
			[],
			[
				{ session: "s1", at: NOW },
				{ session: "s2", at: middle },
				{ session: "s3", at: later },
				{ session: "s4", at: later },
			],
		);
		const { actors, call } = await setup(engine, "2021-01-24T20:00:00Z");
		const read = async (interval: number, options: Json) => {
			const request = {
				question: {
					kind: "retention",
					target: { event: "pageview" },
					returning: { event: "pageview" },
					window: { from: "2021-01-21", to: "2021-01-25" },
					total_intervals: 4,
					...options,
				},
				cohort: "2021-01-21",
				interval,
			};
			const [listed] = await actors(request);
			if (!listed) throw new Error("Missing retention actor");
			const { matched_recordings, ...actor } = listed;
			const plain = await call({ kind: "actors", ...request });
			expect((plain.body.results as Json).actors).toEqual([actor]);
			return { matched_recordings, events: actor.events };
		};
		for (const retention_type of [
			"retention_recurring",
			"retention_first_time",
			"retention_first_ever_occurrence",
		]) {
			for (const extra of [
				{},
				{ time_window_mode: "24_hour_windows" },
				{ aggregation_type: "sum", aggregation_property: "amount" },
			]) {
				const options = { retention_type, ...extra };
				expect((await read(0, options)).matched_recordings).toEqual([
					{ session_id: "s1", events: [event(FIRST, NOW, "w1")] },
				]);
				expect((await read(1, options)).matched_recordings).toEqual([
					{ session_id: "s2", events: [event(SECOND, middle, "w2")] },
				]);
			}
		}
		for (const options of [{ custom_brackets: [2] }, { cumulative: true }]) {
			const got = await read(1, { ...options, minimum_occurrences: 2 });
			expect(got.events).toBe(1);
			expect(got.matched_recordings).toHaveLength(2);
			expect(got.matched_recordings).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ session_id: "s3" }),
					expect.objectContaining({ session_id: "s4" }),
				]),
			);
		}
	});
	it("matches path nodes, edge destinations and chain ends in journey order", async () => {
		const later = "2021-01-21 20:01";
		const source = { event: "start" };
		const target = { event: "finish" };
		const engine = engineOf(
			[
				{ ...seen("u1", NOW, "s1", FIRST), ...source },
				{ ...seen("u1", later, "s2", SECOND), ...target },
			],
			[],
			[
				{ session: "s1", at: NOW },
				{ session: "s2", at: later },
			],
		);
		const { actors } = await setup(engine, "2021-01-21T20:02:00Z");
		const question = { kind: "paths", window: PAGEVIEW.window, step_sources: [source, target] };
		const first = [{ session_id: "s1", events: [event(FIRST, NOW, "w1")] }];
		const second = [{ session_id: "s2", events: [event(SECOND, later, "w2")] }];
		for (const element of [
			{ type: "node", step: 2, item: target },
			{ type: "edge", step: 1, source, target },
			{ type: "edge", any_step: true, source, target },
			{ type: "drop_off", step: 2 },
		]) {
			expect((await actors({ question, element }))[0]?.matched_recordings).toEqual(second);
		}
		expect(
			(
				await actors({
					question: { ...question, anchor: { type: "start", item: source } },
					element: { type: "chain", chain: [source, target] },
				})
			)[0]?.matched_recordings,
		).toEqual(second);
		expect(
			(
				await actors({
					question: { ...question, anchor: { type: "end", item: target } },
					element: { type: "edge", step: 1, source: target, target: source },
				})
			)[0]?.matched_recordings,
		).toEqual(first);
		const legacy = {
			kind: "paths_v1",
			window: PAGEVIEW.window,
			include_event_types: ["custom_event"],
		};
		for (const bounds of [
			{},
			{ start_point: "start" },
			{ end_point: "finish" },
			{ start_point: "start", end_point: "finish" },
		]) {
			expect(
				(
					await actors({
						question: { ...legacy, ...bounds },
						source: "1_start",
						target: "2_finish",
					})
				)[0]?.matched_recordings,
			).toEqual(second);
		}
	});

	it("lists the recorded session's events, not those in no session or one unrecorded: test_person_query_includes_recording_events", async () => {
		const engine = engineOf(
			[
				// No $session_id, so not included.
				seen("u1", NOW, null),
				// No associated recording, so not included.
				seen("u1", NOW, "s2"),
				seen("u1", "2021-01-21 22:00", "s1", FIRST),
				seen("u1", "2021-01-21 23:00", "s1", SECOND),
			],
			[],
			[{ session: "s1", at: NOW }],
		);
		const { actors, call } = await setup(engine, "2021-01-21T20:00:00Z");
		for (const asked of [
			{ question: PAGEVIEW, period: "2021-01-21T00:00:00Z" },
			{ question: { ...PAGEVIEW, interval: "total" } },
		]) {
			const list = await actors(asked);
			expect(list.map((actor) => actor.properties.name)).toEqual(["u1"]);
			expect(list[0]?.events).toBe(4);
			expect(list[0]?.matched_recordings).toEqual([
				{
					session_id: "s1",
					events: [event(SECOND, "2021-01-21 23:00", "w1"), event(FIRST, "2021-01-21 22:00", "w1")],
				},
			]);
		}

		// test_person_query_does_not_include_recording_events_if_flag_not_set: none asked for, none listed.
		const plain = await call({
			kind: "actors",
			question: PAGEVIEW,
			period: "2021-01-21T00:00:00Z",
		});
		const [only] = (plain.body.results as { actors: Json[] }).actors;
		expect(only).not.toHaveProperty("matched_recordings");
	});

	it("opens stickiness and lifecycle with only the counted actor’s matching sessions", async () => {
		const engine = engineOf(
			[
				seen("u1", "2021-01-20 10:00", "s1", FIRST),
				seen("u1", "2021-01-21 10:00", "s2", SECOND),
				seen("u2", "2021-01-20 10:00", "s3"),
			],
			[],
			[
				{ session: "s1", at: "2021-01-20 10:00" },
				{ session: "s2", at: "2021-01-21 10:00" },
				{ session: "s3", at: "2021-01-20 10:00" },
			],
		);
		const { actors, issue, call } = await setup(engine, "2021-01-23T00:00:00Z");
		const source = {
			window: { from: "2021-01-20T00:00:00Z", to: "2021-01-22T00:00:00Z" },
			interval: "day",
			series: PAGEVIEW.series,
		};
		const stickiness = { question: { ...source, kind: "stickiness" }, intervals: 2 };
		const lifecycle = {
			question: { ...source, kind: "lifecycle" },
			period: "2021-01-21T00:00:00Z",
			status: "returning",
		};
		const first = { session_id: "s1", events: [event(FIRST, "2021-01-20 10:00", "w1")] };
		const second = { session_id: "s2", events: [event(SECOND, "2021-01-21 10:00", "w2")] };
		const people = await issue(["person:read"]);
		for (const request of [stickiness, lifecycle]) {
			expect(
				(await call({ kind: "actors", ...request, include_recordings: true }, people)).status,
			).toBe(403);
			const plain = await actors({ ...request, include_recordings: false });
			const list = await actors(request);
			expect(list).toMatchObject(plain);
			expect(list.map((actor) => actor.properties.name)).toEqual(["u1"]);
			expect(list[0]?.matched_recordings).toEqual(
				request === stickiness ? [second, first] : [second],
			);
		}
		const dormant = await actors({ ...lifecycle, status: "dormant" });
		expect(dormant.map((actor) => [actor.properties.name, actor.matched_recordings])).toEqual([
			["u2", []],
		]);
	});
	it("lists a group's: test_group_query_includes_recording_events", async () => {
		const inOrg = (at: string, session: string | null, id?: string): Made => ({
			...seen("u1", at, session, id),
			groups: { organization: "bla" },
		});
		const engine = engineOf(
			[inOrg(NOW, null), inOrg("2021-01-21 22:00", "s1", FIRST)],
			[{ type: "organization", key: "bla", at: "2021-01-01" }],
			[{ session: "s1", at: NOW }],
		);
		const { actors } = await setup(engine, "2021-01-21T20:00:00Z");
		const list = await actors({
			question: {
				...PAGEVIEW,
				series: [{ event: "pageview", math: "unique_group", math_group_type_index: 0 }],
			},
			period: "2021-01-21T00:00:00Z",
		});
		expect(list.map((actor) => [actor.type, actor.key])).toEqual([["group", "bla"]]);
		expect(list[0]?.matched_recordings).toEqual([
			{ session_id: "s1", events: [event(FIRST, "2021-01-21 22:00", "w1")] },
		]);
	});

	describe("as PostHog's trends actors cases ask them, with includeRecordings", () => {
		// A week from 2021-02-01, and the week before it; asked on 2021-02-10.
		const ASKED = "2021-02-10T12:00:00Z";
		const WEEK = { from: "2021-02-01T00:00:00Z", to: "2021-02-08T00:00:00Z" };
		const views = (series: Json = {}, more: Json = {}) => ({
			kind: "trend",
			window: WEEK,
			series: [{ event: "pageview", ...series }],
			...more,
		});
		const value = (fake_prop: string) => ({ fake_prop });
		const ana = (at: string, session: string, id: string, properties: Json = {}) =>
			seen("ana", at, session, id, properties);
		const EVENTS: Made[] = [
			ana("2021-01-27 10:00", "s-prev", "a0", value("value_1")),
			ana("2021-02-01 10:00", "s-old", "a1", value("value_1")),
			ana("2021-02-03 10:00", "s1", "a2", value("value_1")),
			// Stored twice: one event.
			ana("2021-02-03 11:00", "s1", "a3", value("value_1")),
			ana("2021-02-03 11:00", "s1", "a3", value("value_1")),
			ana("2021-02-03 12:00", "s2", "a4", value("value_2")),
			// A session never recorded; one whose recording expired; one deleted.
			ana("2021-02-03 13:00", "s-none", "a5", value("value_1")),
			ana("2021-02-03 14:00", "s-expired", "a6", value("value_1")),
			ana("2021-02-03 15:00", "s-deleted", "a7", value("value_1")),
			// More than a hundred, in one session.
			...Array.from({ length: 120 }, (_, i) =>
				seen(
					"bo",
					`2021-02-05 10:${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`,
					"s3",
					`b${String(i).padStart(3, "0")}`,
				),
			),
		];
		const RECORDED: Recorded[] = [
			{ session: "s-prev", at: "2021-01-27 10:00" },
			{ session: "s-old", at: "2021-02-01 10:00" },
			{ session: "s1", at: "2021-02-03 10:00" },
			{ session: "s2", at: "2021-02-03 12:00" },
			{ session: "s-expired", at: "2021-02-03 14:00", retention_period_days: 1 },
			{ session: "s-deleted", at: "2021-02-03 15:00", is_deleted: true },
			{ session: "s3", at: "2021-02-05 10:00" },
		];
		const engine = hasDuckDb() ? engineOf(EVENTS, [], RECORDED) : (null as never);
		const S1 = {
			session_id: "s1",
			events: [event("a3", "2021-02-03 11:00", "w1"), event("a2", "2021-02-03 10:00", "w1")],
		};
		const S2 = { session_id: "s2", events: [event("a4", "2021-02-03 12:00", "w2")] };
		const OLD = { session_id: "s-old", events: [event("a1", "2021-02-01 10:00", "w-old")] };
		const recordingsOf = async (body: Json) => {
			const { actors } = await setup(engine, ASKED);
			const list = await actors(body);
			return Object.fromEntries(
				list.map((actor) => [String(actor.properties.name), actor.matched_recordings]),
			);
		};

		it("of a day: the day's events, latest session first (test_trends_single_series_persons)", async () => {
			expect(
				(await recordingsOf({ question: views(), period: "2021-02-03T00:00:00Z" })).ana,
			).toEqual([S2, S1]);
			expect(
				(await recordingsOf({ question: views(), period: "2021-02-01T00:00:00Z" })).ana,
			).toEqual([OLD]);
		});

		it("of a breakdown's value: its events alone (test_trends.py's pie breakdown with includeRecordings)", async () => {
			const byProp = views({}, { breakdowns: [{ type: "event", property: "fake_prop" }] });
			expect(
				(
					await recordingsOf({
						question: byProp,
						period: "2021-02-03T00:00:00Z",
						breakdown: ["value_1"],
					})
				).ana,
			).toEqual([S1]);
			expect(
				(
					await recordingsOf({
						question: byProp,
						period: "2021-02-03T00:00:00Z",
						breakdown: ["value_2"],
					})
				).ana,
			).toEqual([S2]);
		});

		it("of a week's actives: their events in the seven days to the day (test_trends_math_weekly_active_persons)", async () => {
			expect(
				(
					await recordingsOf({
						question: views({ math: "weekly_active" }),
						period: "2021-02-03T00:00:00Z",
					})
				).ana,
			).toEqual([S2, S1, OLD]);
		});

		it("of a first time: the first event alone (test_trends_math_first_time_for_user_basic)", async () => {
			const firsts = views({ math: "first_time_for_user" });
			// Ana's first page view was the week before: she is no first time in this one.
			expect(await recordingsOf({ question: firsts, period: "2021-02-03T00:00:00Z" })).toEqual({});
			expect((await recordingsOf({ question: firsts, period: "2021-02-05T00:00:00Z" })).bo).toEqual(
				[{ session_id: "s3", events: [event("b000", "2021-02-05 10:00", "w3")] }],
			);
		});

		it("of the period before: its own day's (test_trends_compare_persons)", async () => {
			expect(
				(
					await recordingsOf({
						question: views({}, { compare: true }),
						period: "2021-01-27T00:00:00Z",
						previous: true,
					})
				).ana,
			).toEqual([{ session_id: "s-prev", events: [event("a0", "2021-01-27 10:00", "w-prev")] }]);
		});

		it("lists the latest hundred of an actor's events, as PostHog's groupUniqArray(100) keeps a hundred", async () => {
			const list = await recordingsOf({ question: views(), period: "2021-02-05T00:00:00Z" });
			const [s3] = list.bo as Array<{ session_id: string; events: Array<{ uuid: string }> }>;
			expect(s3?.session_id).toBe("s3");
			expect(s3?.events.length).toBe(100);
			expect(s3?.events[0]?.uuid).toBe("b119");
			expect(s3?.events.at(-1)?.uuid).toBe("b020");
		});

		it("names where each is watched, where the deployment has a player", async () => {
			const { actors } = await setup(engine, ASKED, {
				recordingPage: (session, project) =>
					`https://auth.example.com/recordings/${session}?project=${project}`,
			});
			const [first] = await actors({ question: views(), period: "2021-02-01T00:00:00Z" });
			expect(first?.matched_recordings).toEqual([
				{ ...OLD, player_url: "https://auth.example.com/recordings/s-old?project=test" },
			]);
		});

		it("reads the events once: the page gathers each actor's as it counts them, and asked again, the location's cache answers", async () => {
			const asked: string[] = [];
			const counting = {
				run: (plan: QueryPlan) => {
					asked.push(plan.sql);
					return engine.run(plan);
				},
			} as unknown as DuckDbEngine;
			const cache = new MemoryQueryCache(() => Date.parse(ASKED));
			const { call } = await setup(counting, ASKED, { cache });
			const body = {
				kind: "actors",
				question: views(),
				period: "2021-02-03T00:00:00Z",
				include_recordings: true,
			};
			const first = await call(body);
			expect(first.status).toBe(200);
			// The page, then the recordings lookup: no second read of the events.
			expect(asked).toHaveLength(2);
			expect(asked[0]).toContain("matched_events");
			expect(asked[1]).toContain("session_replay_events");
			expect((first.body.meta as Json).cached).toBe(false);
			const again = await call(body);
			expect(asked).toHaveLength(2);
			expect((again.body.meta as Json).cached).toBe(true);
			expect(again.body.results).toEqual(first.body.results);
			const ana = (first.body.results as { actors: Json[] }).actors[0];
			expect(ana?.matched_recordings).toEqual([S2, S1]);
			// `refresh` asks the engine again.
			await call({ ...body, question: { ...views(), refresh: true } });
			expect(asked).toHaveLength(4);
		});

		it("lists no one from before an erasure: a page of people is kept under the project's erasure epoch", async () => {
			const asked: string[] = [];
			const counting = {
				run: (plan: QueryPlan) => {
					asked.push(plan.sql);
					return engine.run(plan);
				},
			} as unknown as DuckDbEngine;
			const cache = new MemoryQueryCache(() => Date.parse(ASKED));
			let epoch = "1";
			const { call } = await setup(counting, ASKED, { cache, erasureEpoch: async () => epoch });
			const body = { kind: "actors", question: views(), period: "2021-02-03T00:00:00Z" };
			const cached = async () => ((await call(body)).body.meta as Json).cached;
			expect(await cached()).toBe(false);
			expect(await cached()).toBe(true);
			expect(asked).toHaveLength(1);
			// One of the people it lists is erased, and the epoch moves with their hiding: the
			// page kept a moment ago, its five minutes unspent, is the engine's to list again.
			epoch = "2";
			expect(await cached()).toBe(false);
			expect(asked).toHaveLength(2);
			expect(await cached()).toBe(true);
			expect(asked).toHaveLength(2);
		});

		it("prices the recordings lookup in a dry run, beside the page's own read", async () => {
			// Every table one file, as API.md §3.9's tests have it.
			const file = (columns: Record<string, number>) => ({
				snapshot_id: "1",
				files: [
					{
						content: 0,
						file_size: 50_000_000,
						record_count: 1_000_000,
						ingest: {
							min: Date.parse("2021-01-01T00:00:00Z"),
							max: Date.parse("2021-03-01T00:00:00Z"),
						},
						columns,
					},
				],
			});
			const tableFiles = async (table: string) =>
				(table === "recordings"
					? file({ session_id: 1_000_000, start_time: 1_000_000, __ingest_ts: 1_000_000 })
					: file({
							event: 1_000_000,
							timestamp: 2_000_000,
							__ingest_ts: 1_000_000,
							person_key: 8_000_000,
							session_id: 4_000_000,
							event_id: 4_000_000,
							window_id: 4_000_000,
						})) as never;
			const { call } = await setup(engine, ASKED, { tableFiles });
			const bytes = async (recordings: boolean) => {
				const dry = await call({
					kind: "actors",
					question: views(),
					period: "2021-02-03T00:00:00Z",
					dry_run: true,
					...(recordings ? { include_recordings: true } : {}),
				});
				expect(dry.status, JSON.stringify(dry.body)).toBe(200);
				return (dry.body.meta as { estimate: { bytes: number } }).estimate.bytes;
			};
			const plain = await bytes(false);
			const recorded = await bytes(true);
			// The events' sessions, ids and windows, and the recordings table's 3 MB once.
			expect(recorded - plain).toBeGreaterThanOrEqual(12_000_000 + 3_000_000);
		});

		it("needs session_recording:read", async () => {
			const { call, issue } = await setup(engine, ASKED);
			const asked = {
				kind: "actors",
				question: views(),
				period: "2021-02-01T00:00:00Z",
				include_recordings: true,
			};
			const people = await issue(["person:read"]);
			expect((await call(asked, people)).status).toBe(403);
			const both = await issue(["person:read", "session_recording:read"]);
			expect((await call(asked, both)).status).toBe(200);
		});
	});
});
