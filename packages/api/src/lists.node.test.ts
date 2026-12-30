/**
 * The lists and the people routes, through `handleApi`: `events` and
 * `persons` paged through DuckDB until the last page, every row once; a
 * person's lookups and events; erasure, its status and its job under `/v0`;
 * and the scopes each needs.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_CATALOG, QueryError, type QueryEngine } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { personKeyFor } from "@plovent/schema";
import * as v from "valibot";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { EXTERNAL_COPIES } from "./externalcopies.ts";
import type { People, PersonView } from "./people.ts";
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
const NOW = Date.parse("2026-09-24T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const ALICE = "0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6";
const BOB = "932979b4-65c3-4424-8467-0b66ec27bc22";
/** Alice's anonymous self, merged into her: an override re-points its events. */
const ANON = "5e0a8c2d-1111-4222-8333-944455556666";
const WINDOW = { from: "2026-09-24T09:00:00Z", to: "2026-09-24T11:00:00Z" };

/** What the routes answer, as far as these tests read it. */
interface Answer {
	results: {
		rows: unknown[][];
		persons: Array<{ id: string }>;
		columns: string[];
		next_cursor: string | null;
	};
	meta: unknown;
	person: { id: string };
	token: string;
	extra: { scope: string };
}

function view(id: string, distinct_ids: string[]): PersonView {
	return {
		id,
		distinct_ids,
		properties: { email: `${distinct_ids[0]}@ex.com` },
		created_at: Date.parse("2026-09-01T00:00:00Z"),
		is_identified: true,
		last_seen_at: Date.parse("2026-09-24T10:00:00Z"),
	};
}

/** People as the objects hold them, and erasure, in memory. */
function people(): People & { erased: string[]; runs: number } {
	const erased: string[] = [];
	const state = { runs: 0 };
	return {
		erased,
		get runs() {
			return state.runs;
		},
		byDistinctId: async (id) => (id === "alice" ? view(ALICE, ["alice", "anon"]) : null),
		// Merged away, the anonymous id answers the person it was merged into.
		byId: async (id) =>
			id === ALICE || id === ANON
				? view(ALICE, ["alice", "anon"])
				: id === BOB
					? view(BOB, ["bob"])
					: null,
		erase: async (distinctId) => {
			erased.push(distinctId);
			return {
				person_id: ALICE,
				distinct_ids: ["alice", "anon"],
				objects_erased: 2,
				person_ids: [ALICE, ANON],
				person_keys: [personKeyFor(ALICE), personKeyFor(ANON)],
				request_id: "req-1",
				next: "queued",
				note: "another location may read this person from its cache for up to 5 minutes",
			};
		},
		erasures: async () => ({
			pending: erased.length,
			claimed: 0,
			oldest_pending_at: erased.length ? Date.parse("2026-09-24T11:00:00Z") : null,
			recent: [
				{
					id: "r-0",
					requested_at: Date.parse("2026-09-20T10:00:00Z"),
					completed_at: Date.parse("2026-09-21T03:10:00Z"),
					report: { events: 27 },
				},
			],
		}),
		runErasures: async () =>
			++state.runs === 1
				? { started: true }
				: { started: false, reason: "a run is already running" },
	};
}

describe.skipIf(!hasDuckDb())("lists and people, through the API", () => {
	let dir = "";
	let engine: DuckDbEngine;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "api-lists-"));
		const at = (minutes: string) => `TIMESTAMP '2026-09-24 09:00:00' + to_minutes(${minutes})`;
		const key = (id: string) => `'${personKeyFor(id)}'`;
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT printf('%032x', i) AS event_id, 'test' AS project_id,
			              CASE i % 3 WHEN 0 THEN '$pageview' WHEN 1 THEN 'click' ELSE 'signup' END AS event,
			              ${at("i * 3")} AS timestamp, ${at("i * 3 + 1")} AS ingested_at, ${at("i * 3 + 2")} AS __ingest_ts,
			              CASE i % 3 WHEN 0 THEN 'alice' WHEN 1 THEN 'bob' ELSE 'anon' END AS distinct_id,
			              CASE i % 3 WHEN 0 THEN '${ALICE}' WHEN 1 THEN '${BOB}' ELSE '${ANON}' END AS person_id,
			              CASE i % 3 WHEN 0 THEN ${key(ALICE)} WHEN 1 THEN ${key(BOB)} ELSE ${key(ANON)} END AS person_key,
			              'full' AS person_mode, 's' || (i % 4) AS session_id, CAST(NULL AS VARCHAR) AS window_id,
			              CAST(NULL AS VARCHAR) AS elements_chain, CAST(NULL AS VARCHAR) AS url,
			              CASE WHEN i % 2 = 0 THEN 'Chrome' ELSE 'Safari' END AS browser,
			              CAST(NULL AS VARCHAR) AS os, CAST(NULL AS VARCHAR) AS device_type,
			              CAST(NULL AS VARCHAR) AS lib, CAST(NULL AS VARCHAR) AS lib_version,
			              CAST(NULL AS VARCHAR) AS referrer, CAST(NULL AS VARCHAR) AS decision_id, CAST(NULL AS INTEGER) AS sample_interval,
			              CAST(NULL AS VARCHAR) AS country, CAST(NULL AS VARCHAR) AS region, CAST(NULL AS VARCHAR) AS city,
			              CAST(NULL AS VARCHAR) AS host, CAST(NULL AS VARCHAR) AS pathname, '{}' AS groups,
			              CAST(NULL AS VARCHAR) AS referring_domain, CAST(NULL AS VARCHAR) AS utm_source, CAST(NULL AS VARCHAR) AS utm_medium, CAST(NULL AS VARCHAR) AS utm_campaign, CAST(NULL AS VARCHAR) AS utm_term, CAST(NULL AS VARCHAR) AS utm_content,
			              '{"n": ' || i || '}' AS properties,
			              '{"plan": "' || CASE WHEN i % 3 = 1 THEN 'pro' ELSE 'free' END || '"}' AS person_properties
			       FROM range(0, 40) t(i))
			 TO '${join(dir, "events.parquet")}' (FORMAT PARQUET);
			 COPY (SELECT 'test' AS project_id, ${key(ANON)} AS from_person_key, '${ANON}' AS from_person_id,
			              ${key(ALICE)} AS person_key, '${ALICE}' AS person_id, CAST(1 AS BIGINT) AS version,
			              TIMESTAMP '2026-09-24 11:00:00' AS __ingest_ts)
			 TO '${join(dir, "overrides.parquet")}' (FORMAT PARQUET);
			 COPY (SELECT 'test' AS project_id, * FROM (VALUES
			        ('${ALICE}', ${key(ALICE)}, TIMESTAMP '2026-09-01 00:00:00', '{"email": "alice@ex.com", "plan": "pro"}', true, TIMESTAMP '2026-09-24 10:00:00', false, CAST(2 AS BIGINT)),
			        ('${BOB}', ${key(BOB)}, TIMESTAMP '2026-09-02 00:00:00', '{"email": "bob@ex.com", "plan": "free"}', false, CAST(NULL AS TIMESTAMP), false, CAST(1 AS BIGINT)),
			        ('${ANON}', ${key(ANON)}, TIMESTAMP '2026-08-30 00:00:00', '{}', false, TIMESTAMP '2026-09-24 09:00:00', true, CAST(3 AS BIGINT)))
			       AS t(id, key, created_at, properties, is_identified, last_seen_at, is_deleted, version))
			 TO '${join(dir, "persons.parquet")}' (FORMAT PARQUET);`,
		]);
		engine = new DuckDbEngine({
			tables: {
				events: join(dir, "events.parquet"),
				person_overrides: join(dir, "overrides.parquet"),
				persons: join(dir, "persons.parquet"),
			},
		});
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	function setup(extra: Partial<ApiOptions> = {}) {
		const tokens = new MemoryTokenStore();
		const options: ApiOptions = {
			tokens,
			now: () => NOW,
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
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
			const text = await response.text();
			return {
				status: response.status,
				body: text ? (JSON.parse(text) as Answer) : null,
			};
		};
		const issue = async (scopes: string[]) =>
			(await call("POST", "/v0/tokens", { label: "t", scopes })).body?.token as string;
		return { call, issue };
	}

	/** Every page of a list, by its cursors. */
	async function every(
		ask: (cursor?: string) => Promise<{ status: number; body: Answer | null }>,
		field: "rows" | "persons",
	) {
		const pages: unknown[][] = [];
		let cursor: string | undefined;
		for (;;) {
			const { status, body } = await ask(cursor);
			expect(status, JSON.stringify(body).slice(0, 300)).toBe(200);
			const last = body as Answer;
			pages.push(last.results[field]);
			cursor = last.results.next_cursor ?? undefined;
			if (!cursor) return { pages, last };
		}
	}

	it("streams a 50,000-event page and resumes inside a timestamp tie", async () => {
		const events = join(dir, "large.parquet");
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT e.* REPLACE (printf('%032x', i) AS event_id)
			       FROM (SELECT * FROM read_parquet('${join(dir, "events.parquet")}') LIMIT 1) e
			       CROSS JOIN range(50001) t(i))
			 TO '${events}' (FORMAT PARQUET);`,
		]);
		const { call } = setup({
			engine: new DuckDbEngine({
				tables: {
					events,
					person_overrides: join(dir, "overrides.parquet"),
					persons: join(dir, "persons.parquet"),
				},
			}),
		});
		const question = { kind: "events", window: WINDOW, columns: ["uuid"], limit: 50_000 };
		const first = await call("POST", "/v0/query", question);
		expect(first.status).toBe(200);
		expect(first.body?.results.rows).toHaveLength(50_000);
		const cursor = first.body?.results.next_cursor;
		expect(cursor).toBeTruthy();
		const next = await call("POST", "/v0/query", { ...question, cursor });
		expect(next.status).toBe(200);
		expect(next.body?.results.rows).toHaveLength(1);
		expect(next.body?.results.next_cursor).toBeNull();
		const ids = [first, next].flatMap(({ body }) => body?.results.rows.map(([id]) => id) ?? []);
		expect(new Set(ids).size).toBe(50_001);
	});

	it("pages the events of a window, 15 at a time, every one once, newest first", async () => {
		const { call } = setup();
		const { pages, last } = await every(
			(cursor) =>
				call("POST", "/v0/query", {
					kind: "events",
					window: WINDOW,
					limit: 15,
					...(cursor ? { cursor } : {}),
				}),
			"rows",
		);
		expect(pages.map((page) => page.length)).toEqual([15, 15, 10]);
		const rows = pages.flat() as unknown[][];
		// uuid, event, timestamp, distinct_id, person_id, properties.
		expect(rows[0]).toEqual([
			"00000000000000000000000000000027",
			"$pageview",
			"2026-09-24T10:57:00.000Z",
			"alice",
			ALICE,
			// As sent: what ingest keeps in columns of their own put back.
			{ $session_id: "s3", $browser: "Safari", n: 39 },
		]);
		expect(rows.map((row) => row[0])).toEqual(
			Array.from({ length: 40 }, (_, i) => (39 - i).toString(16).padStart(32, "0")),
		);
		// The anonymous id's events belong to Alice now.
		expect(rows.filter((row) => row[3] === "anon").every((row) => row[4] === ALICE)).toBe(true);
		expect(last.results.columns).toEqual([
			"uuid",
			"event",
			"timestamp",
			"distinct_id",
			"person_id",
			"properties",
		]);
		expect(last.meta).toMatchObject({
			source: "raw",
			timezone: "UTC",
			sql: expect.stringContaining("LIMIT 16"),
		});
		// As the OpenAPI document says.
		expect(v.is(schema.Answer, last)).toBe(true);
	});

	it("reads a window's late arrivals too, each event once, where the late index found them", async () => {
		const { call } = setup({
			late_index: async (asks) =>
				asks.map(() => [
					{ from: new Date("2026-09-24T10:00:00Z"), to: new Date("2026-09-24T13:00:00Z") },
				]),
		});
		const { pages, last } = await every(
			(cursor) =>
				call("POST", "/v0/query", {
					kind: "events",
					window: WINDOW,
					limit: 40,
					...(cursor ? { cursor } : {}),
				}),
			"rows",
		);
		expect(pages.flat()).toHaveLength(40);
		expect(last.meta).toMatchObject({
			sql: expect.stringContaining(
				"OR (e.__ingest_ts >= TIMESTAMP '2026-09-24 09:55:00.000' AND e.__ingest_ts < TIMESTAMP '2026-09-24 13:05:00.000')",
			),
		});
	});

	it("takes names, a distinct id, filters, columns and the oldest first", async () => {
		const { call } = setup();
		const { pages } = await every(
			(cursor) =>
				call("POST", "/v0/query", {
					kind: "events",
					window: WINDOW,
					event: ["click", "signup"],
					filters: [{ type: "event", key: "$browser", value: "Chrome" }],
					columns: ["timestamp", "properties.n", "person.properties.plan", "$session_id"],
					order: "asc",
					limit: 4,
					...(cursor ? { cursor } : {}),
				}),
			"rows",
		);
		const want = Array.from({ length: 40 }, (_, i) => i).filter((i) => i % 3 !== 0 && i % 2 === 0);
		expect(pages.flat()).toEqual(
			want.map((i) => [
				new Date(Date.parse("2026-09-24T09:00:00Z") + i * 3 * 60_000).toISOString(),
				String(i),
				i % 3 === 1 ? "pro" : "free",
				`s${i % 4}`,
			]),
		);
	});

	it("finds a person's events under every id they carry, merged-away ids included", async () => {
		const { call } = setup({ people: people() });
		const theirs = (id: string) =>
			every(
				(cursor) =>
					call(
						"GET",
						`/v0/persons/${id}/events?from=${WINDOW.from}&to=${WINDOW.to}&limit=5&column=distinct_id${cursor ? `&cursor=${cursor}` : ""}`,
					),
				"rows",
			);
		const alice = (await theirs(ALICE)).pages.flat() as unknown[][];
		expect(alice).toHaveLength(27);
		expect(new Set(alice.map((row) => row[0]))).toEqual(new Set(["alice", "anon"]));
		// The id merged away is the person it was merged into.
		expect((await theirs(ANON)).pages.flat()).toEqual(alice);
	});

	it("refuses a cursor from another question, a column that is not one, and a person id that is not one", async () => {
		const { call } = setup();
		const first = await call("POST", "/v0/query", { kind: "events", window: WINDOW, limit: 5 });
		const other = await call("POST", "/v0/query", {
			kind: "events",
			window: WINDOW,
			event: "click",
			limit: 5,
			cursor: first.body?.results.next_cursor,
		});
		expect(other.status).toBe(400);
		expect(other.body).toMatchObject({ attr: "cursor" });
		// A page size is not the question: the next page may ask for more.
		const bigger = await call("POST", "/v0/query", {
			kind: "events",
			window: WINDOW,
			limit: 50,
			cursor: first.body?.results.next_cursor,
		});
		expect(bigger.body?.results.rows).toHaveLength(35);
		expect(
			(await call("POST", "/v0/query", { kind: "events", columns: ["nope"] })).body,
		).toMatchObject({
			attr: "columns[0]",
		});
		expect(
			(await call("POST", "/v0/query", { kind: "events", person_id: "someone" })).body,
		).toMatchObject({
			attr: "person_id",
		});
		expect(
			(await call("POST", "/v0/query", { kind: "events", cursor: "garbage" })).body,
		).toMatchObject({
			attr: "cursor",
		});
	});

	it("pages people as they are now, newest first, merged-away people left out", async () => {
		const { call } = setup();
		const { pages, last } = await every(
			(cursor) =>
				call("POST", "/v0/query", { kind: "persons", limit: 1, ...(cursor ? { cursor } : {}) }),
			"persons",
		);
		expect(v.is(schema.PersonsAnswer, last)).toBe(true);
		expect(pages.flat()).toEqual([
			{
				id: BOB,
				properties: { email: "bob@ex.com", plan: "free" },
				created_at: "2026-09-02T00:00:00.000Z",
				is_identified: false,
				last_seen_at: null,
			},
			{
				id: ALICE,
				properties: { email: "alice@ex.com", plan: "pro" },
				created_at: "2026-09-01T00:00:00.000Z",
				is_identified: true,
				last_seen_at: "2026-09-24T10:00:00.000Z",
			},
		]);
		const seen = await call("POST", "/v0/query", { kind: "persons", order: "last_seen_at" });
		expect(seen.body?.results.persons.map((p) => p.id)).toEqual([ALICE, BOB]);
		const pro = await call("POST", "/v0/query", {
			kind: "persons",
			filters: [{ type: "person", key: "plan", value: "pro" }],
			search: "ALICE@",
		});
		expect(pro.body?.results.persons.map((p) => p.id)).toEqual([ALICE]);
		const active = await call("POST", "/v0/query", { kind: "persons", window: WINDOW });
		expect(active.body?.results.persons.map((p) => p.id).sort()).toEqual([ALICE, BOB].sort());
		const wrong = await call("POST", "/v0/query", {
			kind: "persons",
			filters: [{ type: "event", key: "$browser", value: "Chrome" }],
		});
		expect(wrong).toMatchObject({ status: 400, body: { attr: "filters" } });
	});

	it("looks a person up by a distinct id or an id, and says when there is none", async () => {
		const { call } = setup({ people: people() });
		const found = await call("GET", "/v0/persons?distinct_id=alice");
		expect(v.is(schema.Person, found.body)).toBe(true);
		expect(found.body?.person).toMatchObject({
			id: ALICE,
			distinct_ids: ["alice", "anon"],
			created_at: "2026-09-01T00:00:00.000Z",
		});
		expect((await call("GET", `/v0/persons/${ANON}`)).body?.person.id).toBe(ALICE);
		expect((await call("GET", "/v0/persons?distinct_id=nobody")).status).toBe(404);
		expect((await call("GET", "/v0/persons")).body).toMatchObject({ attr: "distinct_id" });
		expect((await setup().call("GET", "/v0/persons?distinct_id=alice")).body).toMatchObject({
			code: "not_configured",
		});
	});

	it("says how far a large person's wipes have got, and passes on a refusal to erase one", async () => {
		const them = people();
		const started = Date.parse("2026-09-24T11:00:00Z");
		const large: People = {
			...them,
			erase: async (distinctId) =>
				distinctId === "unqueued"
					? {
							refused:
								"more objects than one request wipes: erasing them needs ERASURE_QUEUE bound",
						}
					: { ...(await them.erase(distinctId)), objects_erased: 1, objects_left: 59_000 },
			erasures: async (projects) => {
				const owed = await them.erasures(projects);
				return (
					owed && {
						...owed,
						wiping: [{ id: "req-1", requested_at: started, objects: 60_000, wiped: 1_000 }],
					}
				);
			},
		};
		const { call } = setup({ people: large });
		const erased = await call("POST", "/v0/persons/erase", { distinct_id: "alice" });
		expect((erased.body as unknown as { erased: unknown }).erased).toEqual({
			person_id: ALICE,
			distinct_ids: ["alice", "anon"],
			objects: 1,
			objects_left: 59_000,
		});
		expect(v.is(schema.Erasure, erased.body)).toBe(true);
		const owed = await call("GET", "/v0/erasures");
		expect((owed.body as unknown as { wiping: unknown }).wiping).toEqual([
			{ id: "req-1", requested_at: "2026-09-24T11:00:00.000Z", objects: 60_000, wiped: 1_000 },
		]);
		expect(v.is(schema.Erasures, owed.body)).toBe(true);
		expect(await call("POST", "/v0/persons/erase", { distinct_id: "unqueued" })).toMatchObject({
			status: 404,
			body: { code: "not_configured", detail: expect.stringContaining("ERASURE_QUEUE") },
		});
	});

	it("erases, says what is owed, and starts the job, with `person:write`", async () => {
		const them = people();
		const { call } = setup({ people: them });
		const erased = await call("POST", "/v0/persons/erase", { distinct_id: "alice" });
		expect(erased.body).toEqual({
			erased: { person_id: ALICE, distinct_ids: ["alice", "anon"], objects: 2 },
			request_id: "req-1",
			note: "another location may read this person from its cache for up to 5 minutes",
			external: EXTERNAL_COPIES,
		});
		expect(v.is(schema.Erasure, erased.body)).toBe(true);
		expect(them.erased).toEqual(["alice"]);
		const owed = await call("GET", "/v0/erasures");
		expect(owed.body).toEqual({
			pending: 1,
			claimed: 0,
			oldest_pending_at: "2026-09-24T11:00:00.000Z",
			recent: [
				{
					id: "r-0",
					requested_at: "2026-09-20T10:00:00.000Z",
					completed_at: "2026-09-21T03:10:00.000Z",
					report: { events: 27 },
				},
			],
			external: EXTERNAL_COPIES,
		});
		expect(v.is(schema.Erasures, owed.body)).toBe(true);
		const run = await call("POST", "/v0/erasures/run");
		expect(run).toMatchObject({ status: 202, body: { started: true } });
		expect(await call("POST", "/v0/erasures/run")).toMatchObject({
			status: 409,
			body: { code: "conflict", detail: "a run is already running" },
		});
		expect((await call("POST", "/v0/persons/erase", { distinct_id: " " })).status).toBe(400);
		expect(
			(await call("POST", "/v0/persons/erase", { distinct_id: "alice", everyone: true })).body,
		).toMatchObject({ code: "unknown_field", attr: "everyone" });
	});

	it("says what error tracking forgot, and what Cloudflare keeps that no erasure reaches", async () => {
		const them = people();
		const forgot = { cloudflare_occurrences: 3, activity: 1, thresholds: 0 };
		const { call } = setup({
			people: { ...them, erase: async (id) => ({ ...(await them.erase(id)), issues: forgot }) },
		});
		const erased = await call("POST", "/v0/persons/erase", { distinct_id: "alice" });
		const body = erased.body as unknown as {
			issues: unknown;
			external: Array<Record<string, unknown>>;
		};
		expect(body.issues).toEqual(forgot);
		expect(body.external).toEqual([
			expect.objectContaining({ where: "cloudflare", deletable: false }),
		]);
		expect(body.external[0]?.holds).toContain("never a distinct id");
		expect(body.external[0]?.expires).toContain("7 days");
		expect(v.is(schema.Erasure, erased.body)).toBe(true);

		// Where error tracking could not forget, the answer says its links stay until they expire.
		const failing = setup({
			people: {
				...them,
				erase: async (id) => ({
					...(await them.erase(id)),
					issues: { error: "not forgotten in error tracking" },
				}),
			},
		});
		const partly = await failing.call("POST", "/v0/persons/erase", { distinct_id: "alice" });
		const link = (partly.body as unknown as { external: Array<{ link: string }> }).external[0]
			?.link;
		expect(link).toContain("could not forget them");
		expect(v.is(schema.Erasure, partly.body)).toBe(true);
	});

	it("sends the rows before a failure part way, then `error`; and answers a refusal with its status", async () => {
		const failing: QueryEngine = {
			run: async () => ({ rows: [] }),
			stream: async () => ({
				rows: (async function* () {
					for (let i = 0; i < 3; i++) {
						yield {
							c0: `id${i}`,
							__ts: "2026-09-24T09:00:00Z",
							__id: `id${i}`,
							__at: "2026-09-24T09:00:01Z",
						};
					}
					throw new Error("the connection dropped");
				})(),
				tail: () => ({}),
			}),
		};
		const { call } = setup({ engine: failing });
		const page = await call("POST", "/v0/query", {
			kind: "events",
			window: WINDOW,
			columns: ["uuid"],
		});
		expect(page.status).toBe(200);
		expect(page.body?.results.rows).toEqual([["id0"], ["id1"], ["id2"]]);
		expect(page.body).toMatchObject({ error: { code: "engine_failed" } });
		expect(page.body).not.toHaveProperty("meta");

		const refusing: QueryEngine = {
			run: async () => ({ rows: [] }),
			stream: async (plan) => {
				throw new QueryError("R2 SQL answered 400: invalid query", plan, 400);
			},
		};
		const refused = await setup({ engine: refusing }).call("POST", "/v0/query", {
			kind: "events",
			window: WINDOW,
		});
		expect(refused).toMatchObject({ status: 422, body: { code: "engine_refused" } });
	});

	it("needs `event:read` for events, `person:read` for people, `person:write` to erase", async () => {
		const { call, issue } = setup({ people: people() });
		const counts = await issue(["query:read"]);
		const readers = await issue(["event:read", "person:read"]);
		for (const [method, path, body, scope] of [
			["POST", "/v0/query", { kind: "events" }, "event:read"],
			["POST", "/v0/query", { kind: "persons" }, "person:read"],
			["GET", "/v0/persons?distinct_id=alice", undefined, "person:read"],
			["GET", `/v0/persons/${ALICE}/events`, undefined, "event:read"],
		] as const) {
			const refused = await call(method, path, body, counts);
			expect(refused, path).toMatchObject({ status: 403, body: { code: "missing_scope" } });
			expect(refused.body?.extra.scope, path).toBe(scope);
		}
		expect(
			(await call("POST", "/v0/query", { kind: "events", window: WINDOW }, readers)).status,
		).toBe(200);
		for (const [method, path] of [
			["POST", "/v0/persons/erase"],
			["GET", "/v0/erasures"],
			["POST", "/v0/erasures/run"],
		] as const) {
			const body = method === "POST" ? { distinct_id: "alice" } : undefined;
			expect((await call(method, path, body, readers)).status, path).toBe(403);
		}
	});
});
