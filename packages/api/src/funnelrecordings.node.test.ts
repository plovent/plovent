/**
 * A funnel's actors with their recordings (API.md §5.15, `include_recordings`):
 * each person with the recorded sessions of the events the number counts
 * them at, through `handleApi`, the events and the recordings read by DuckDB.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2:
 * `products/product_analytics/backend/hogql_queries/funnels/test/test_funnel_persons.py`
 * (`test_funnel_person_recordings`), whose matched events PostHog's
 * `RecordingsHelper` keeps to the sessions with a recording.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_CATALOG } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { writeFixture } from "@plovent/query/fixture";
import { madeFixture } from "@plovent/query/made";
import { recordingBlockKey } from "@plovent/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
/** PostHog's frozen now, 2021-01-02, and the day after it; asked a week on. */
const DAY_ONE = Date.parse("2021-01-02T00:00:00Z");
const DAY_TWO = DAY_ONE + 86_400_000;
const NOW = Date.parse("2021-01-08T12:00:00Z");
const RETRY = "31111111-1111-1111-1111-111111111111";
const STEP_ONE = "11111111-1111-1111-1111-111111111111";
const STEP_TWO = "21111111-1111-1111-1111-111111111111";

const FUNNEL = {
	kind: "funnel",
	window: { from: "2021-01-01", to: "2021-01-08" },
	steps: [{ event: "step one" }, { event: "step two" }, { event: "step three" }],
	conversion_window: { value: 7, unit: "day" },
};

type Json = Record<string, unknown>;

describe.skipIf(!hasDuckDb())("a funnel's actors with their recordings", () => {
	let dir = "";
	let engine: DuckDbEngine;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "api-funnel-recordings-"));
		const iso = (at: number) => new Date(at).toISOString().replace("T", " ").replace("Z", "");
		const tables = writeFixture(
			madeFixture(
				[
					{
						person: "user_1",
						event: "step one",
						at: "2021-01-02 00:00:00",
						session: "s1",
						id: STEP_ONE,
						properties: { $session_id: "s1", $window_id: "w1" },
					},
					{
						person: "user_1",
						event: "step two",
						at: "2021-01-03 00:00:00",
						session: "s2",
						id: STEP_TWO,
						properties: { $session_id: "s2", $window_id: "w2" },
					},
					{
						person: "user_1",
						event: "begin",
						at: "2021-01-03 00:00:01",
						session: "s1",
						properties: { channel: "first" },
					},
					{ person: "user_1", event: "stop", at: "2021-01-03 00:00:02", session: "s1" },
					{
						person: "user_1",
						event: "begin",
						at: "2021-01-03 00:00:03",
						session: "s2",
						id: RETRY,
						properties: { channel: "second", $session_id: "s2", $window_id: "w2" },
					},
					{
						person: "user_1",
						event: "finish",
						at: "2021-01-03 00:00:04",
						session: "s3",
						properties: { channel: "second" },
					},
					{
						person: "user_1",
						event: "repeat",
						at: "2021-01-03 00:00:06",
						session: "s1",
						id: "41111111-1111-1111-1111-111111111111",
						properties: { $session_id: "s1" },
					},
					{
						person: "user_1",
						event: "repeat",
						at: "2021-01-03 00:00:06",
						session: "s2",
						id: "51111111-1111-1111-1111-111111111111",
						properties: { $session_id: "s2", $window_id: "w2" },
					},
				],
				[],
				[{ key: "user_1", properties: { name: "p1" } }],
			),
			dir,
		);
		// Only `s2` was recorded: PostHog's `produce_replay_summary`.
		const recording = {
			session_id: "s2",
			project_id: "test",
			distinct_id: "d-user_1",
			person_id: "",
			first_timestamp: iso(DAY_TWO),
			last_timestamp: iso(DAY_TWO + 30_000),
			block_key: recordingBlockKey("30d", "test", "s2", DAY_TWO, DAY_TWO + 30_000, "a".repeat(32)),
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
			__ingest_ts: iso(DAY_TWO + 60_000),
		};
		writeFileSync(join(dir, "recording.jsonl"), JSON.stringify(recording));
		const recordings = join(dir, "recordings.parquet");
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT * REPLACE (CAST(first_timestamp AS TIMESTAMP) AS first_timestamp,
			                         CAST(last_timestamp AS TIMESTAMP) AS last_timestamp,
			                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
			       FROM read_json('${join(dir, "recording.jsonl")}', format = 'newline_delimited'))
			 TO '${recordings}' (FORMAT PARQUET);`,
		]);
		engine = new DuckDbEngine({ tables: { ...tables, session_replay_events: recordings } });
	});

	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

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

	async function setup(extra: Partial<ApiOptions> = {}) {
		const options: ApiOptions = {
			tokens: new MemoryTokenStore(),
			now: () => NOW,
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			recordings,
			...extra,
		};
		const call = async (path: string, body: unknown, token = ADMIN) => {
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
			(await call("/v0/tokens", { label: "t", scopes })).body.token as string;
		return { call, issue };
	}

	const actors = (body: Json) =>
		(body.results as { actors: Array<Json & { properties: Json }> }).actors;

	it("lists the step's event's recorded session, the one before's for those who dropped: test_funnel_person_recordings", async () => {
		const { call } = await setup();
		const ask = async (step: number, dropped = false) => {
			const answer = await call("/v0/query", {
				kind: "actors",
				question: FUNNEL,
				step,
				...(dropped ? { dropped } : {}),
				include_recordings: true,
			});
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			return actors(answer.body);
		};
		// The first event, in `s1`, which was not recorded.
		const first = await ask(1);
		expect(first.map((actor) => actor.properties.name)).toEqual(["p1"]);
		expect(first[0]?.matched_recordings).toEqual([]);
		// The second, in `s2`, which was.
		const s2 = [
			{
				session_id: "s2",
				events: [{ uuid: STEP_TWO, timestamp: "2021-01-03T00:00:00.000Z", window_id: "w2" }],
			},
		];
		expect((await ask(2))[0]?.matched_recordings).toEqual(s2);
		// Dropped before the third: their second step's.
		expect((await ask(3, true))[0]?.matched_recordings).toEqual(s2);
		// None asked for, none listed.
		const plain = await call("/v0/query", { kind: "actors", question: FUNNEL, step: 2 });
		expect(actors(plain.body)[0]).not.toHaveProperty("matched_recordings");
	});

	it("keeps distinct recordings for simultaneous repeated unordered steps", async () => {
		const { call } = await setup();
		const ask = async (step: number) => {
			const result = await call("/v0/query", {
				kind: "actors",
				question: {
					...FUNNEL,
					order: "unordered",
					steps: [{ event: "repeat" }, { event: "repeat" }],
				},
				step,
				include_recordings: true,
			});
			expect(result.status, JSON.stringify(result.body)).toBe(200);
			return actors(result.body)[0]?.matched_recordings;
		};
		expect(await ask(1)).toEqual([]);
		expect(await ask(2)).toEqual([
			{
				session_id: "s2",
				events: [
					{
						uuid: "51111111-1111-1111-1111-111111111111",
						timestamp: "2021-01-03T00:00:06.000Z",
						window_id: "w2",
					},
				],
			},
		]);
	});

	it("matches correlation events inside the funnel and entries for profiles and totals", async () => {
		const { call, issue } = await setup();
		const funnel = { ...FUNNEL, steps: [{ event: "step two" }, { event: "finish" }] };
		const read = async (options: Json, correlation?: Json, converted = true) => {
			const asked = {
				kind: "actors",
				question: { kind: "funnel_correlation", funnel, ...options },
				correlation,
				converted,
			};
			const plain = await call("/v0/query", asked);
			const result = await call("/v0/query", { ...asked, include_recordings: true });
			expect(result.status, JSON.stringify(result.body)).toBe(200);
			const [listed] = actors(result.body);
			if (!listed) throw new Error("Missing correlation actor");
			const { matched_recordings, ...actor } = listed;
			expect(actor).toEqual(actors(plain.body)[0]);
			return { actor, matched_recordings };
		};
		const event = { event: "begin" };
		const properties = { correlate: "event_properties", events: ["begin"] };
		const retry = [
			{
				session_id: "s2",
				events: [{ uuid: RETRY, timestamp: "2021-01-03T00:00:03.000Z", window_id: "w2" }],
			},
		];
		const all = await read({ correlate: "events" }, event);
		expect(all.actor.events).toBe(2);
		expect(all.matched_recordings).toEqual(retry);
		expect(
			(await read(properties, { ...event, property: "channel", value: "second" }))
				.matched_recordings,
		).toEqual(retry);
		expect(
			(await read(properties, { ...event, property: "channel", value: "first" }))
				.matched_recordings,
		).toEqual([]);
		const entry = [
			{
				session_id: "s2",
				events: [{ uuid: STEP_TWO, timestamp: "2021-01-03T00:00:00.000Z", window_id: "w2" }],
			},
		];
		expect((await read({})).matched_recordings).toEqual(entry);
		expect(
			(
				await read(
					{ correlate: "properties", properties: ["name"] },
					{ property: "name", value: "p1" },
				)
			).matched_recordings,
		).toEqual(entry);
		expect(
			(
				await read(
					{ funnel: { ...funnel, steps: [{ event: "step two" }, { event: "missing" }] } },
					event,
					false,
				)
			).matched_recordings,
		).toEqual(retry);
		const denied = await call(
			"/v0/query",
			{
				kind: "actors",
				question: { kind: "funnel_correlation", funnel },
				include_recordings: true,
			},
			await issue(["person:read"]),
		);
		expect(denied.status).toBe(403);
	});

	it.each(["ordered", "strict", "unordered"])(
		"%s trends match the surviving entry in the selected period",
		async (order) => {
			const { call } = await setup();
			for (const dropped of [false, true]) {
				const steps = [
					{ event: "begin" },
					{ event: "finish" },
					...(dropped ? [{ event: "missing" }] : []),
				];
				const question = {
					...FUNNEL,
					order,
					view: "trends",
					steps,
					exclusions: [{ event: "stop" }],
				};
				const request = { kind: "actors", question, period: "2021-01-03T00:00:00Z", dropped };
				const plain = await call("/v0/query", request);
				const result = await call("/v0/query", { ...request, include_recordings: true });
				expect(result.status, JSON.stringify(result.body)).toBe(200);
				expect(actors(result.body)).toHaveLength(1);
				const [listed] = actors(result.body);
				if (!listed) throw new Error("Missing funnel trend actor");
				const { matched_recordings, ...actor } = listed;
				expect(actor).toEqual(actors(plain.body)[0]);
				expect(matched_recordings).toEqual([
					{
						session_id: "s2",
						events: [{ uuid: RETRY, timestamp: "2021-01-03T00:00:03.000Z", window_id: "w2" }],
					},
				]);
			}
		},
	);
	it("keeps the trend entry and recording in the selected breakdown", async () => {
		const { call } = await setup();
		const result = await call("/v0/query", {
			kind: "actors",
			period: "2021-01-03T00:00:00Z",
			breakdown: ["second"],
			include_recordings: true,
			question: {
				...FUNNEL,
				view: "trends",
				steps: [{ event: "begin" }, { event: "finish" }],
				breakdowns: [{ type: "event", property: "channel" }],
				breakdown_attribution: "all_events",
			},
		});
		expect(result.status, JSON.stringify(result.body)).toBe(200);
		expect(actors(result.body)).toMatchObject([
			{
				events: 1,
				last_seen: "2021-01-03T00:00:03.000Z",
				matched_recordings: [{ session_id: "s2", events: [{ uuid: RETRY }] }],
			},
		]);
	});

	it("does not substitute the next day's recorded conversion for an unrecorded entry", async () => {
		const { call } = await setup();
		const result = await call("/v0/query", {
			kind: "actors",
			question: { ...FUNNEL, view: "trends", to_step: 2 },
			period: "2021-01-02T00:00:00Z",
			include_recordings: true,
		});
		expect(result.status, JSON.stringify(result.body)).toBe(200);
		expect(actors(result.body)[0]?.matched_recordings).toEqual([]);
	});
	it("names where each is watched, where the deployment has a player", async () => {
		const { call } = await setup({
			recordingPage: (session, project) =>
				`https://auth.example.com/recordings/${session}?project=${project}`,
		});
		const answer = await call("/v0/query", {
			kind: "actors",
			question: FUNNEL,
			step: 2,
			include_recordings: true,
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(actors(answer.body)[0]?.matched_recordings).toEqual([
			expect.objectContaining({
				session_id: "s2",
				player_url: "https://auth.example.com/recordings/s2?project=test",
			}),
		]);
	});

	it("needs session_recording:read, a deployment that records and a supported report", async () => {
		const { call, issue } = await setup();
		const people = await issue(["person:read"]);
		const asked = { kind: "actors", question: FUNNEL, step: 2, include_recordings: true };
		const refused = await call("/v0/query", asked, people);
		expect(refused.status, JSON.stringify(refused.body)).toBe(403);
		expect(
			(await call("/v0/query", { ...asked, include_recordings: undefined }, people)).status,
		).toBe(200);
		const both = await issue(["person:read", "session_recording:read"]);
		expect((await call("/v0/query", asked, both)).status).toBe(200);

		const unrecorded = await setup({ recordings: undefined });
		expect((await unrecorded.call("/v0/query", asked)).body.code).toBe("not_configured");

		// Stickiness uses the same session access check.
		const stickiness = await call("/v0/query", {
			kind: "actors",
			question: { kind: "stickiness", window: FUNNEL.window, series: [{ event: "step one" }] },
			intervals: 1,
			include_recordings: true,
		});
		expect(stickiness.status, JSON.stringify(stickiness.body)).toBe(200);
		expect(actors(stickiness.body)[0]?.matched_recordings).toEqual([]);
		const trends = await call("/v0/query", {
			...asked,
			step: undefined,
			question: { ...FUNNEL, view: "trends" },
			period: "2021-01-02T00:00:00Z",
		});
		expect(trends.status, JSON.stringify(trends.body)).toBe(200);
	});
});
