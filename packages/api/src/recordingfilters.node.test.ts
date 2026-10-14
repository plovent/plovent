/**
 * The `recordings` question's filters (API.md §5.8): `filters`, `actions`,
 * events with filters of their own, `filter_test_accounts` and
 * `visited_page`, through `handleApi`, the events, people and recordings in
 * DuckDB, the project's actions, cohorts, group types and settings in a
 * flags store, as PostHog's saved filters and recordings list use them.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2, each case named after its test:
 * `posthog/session_recordings/queries/test/listing_recordings/test_session_recording_list_from_query.py`,
 * `test_session_recording_list_operands_queries.py` and
 * `test_session_recording_list_by_top_level_event_property.py`. Each of its
 * recordings is made as PostHog's `produce_replay_summary` makes one: an
 * hour long, and with an event `foobarino` in its session unless the test
 * says not to (`ensure_analytics_event_in_session`).
 *
 * Where this differs from PostHog: a person property and a cohort are read
 * as people are now, by the person a distinct id belongs to now, as
 * PostHog's list reads them with persons on events off, which its tests
 * run with; a group type the project has not named is refused, where
 * PostHog matches nothing; a `sql` filter is any event's, its
 * `person.properties` as the event saw them.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { writeFixture } from "@plovent/query/fixture";
import { type Made, type MadeGroup, madeFixture } from "@plovent/query/made";
import { personKeyFor } from "@plovent/schema";
import { useParser } from "@plovent/sql";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import type { Recordings } from "./recordings.ts";
import { MemoryTokenStore } from "./tokens.ts";

// PostHog's HogQL filters are SQL here (§6): its parser reads them.
useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

type Json = Record<string, unknown>;

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "p1" };
const NOW = Date.parse("2026-10-01T12:00:00Z");
/** PostHog's `an_hour_ago`. */
const HOUR_AGO = NOW - 3_600_000;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 86_400_000;

/** A person's id, a UUID, by its number. */
const uuid = (n: number) => `0192f3a1-0000-7000-8000-${String(n).padStart(12, "0")}`;
/** A session's id, a UUIDv7, as PostHog's `uuid7` makes one: by its number. */
const sessionOf = (n: number) => `0199a1b2-0000-7000-8000-${String(n).padStart(12, "0")}`;

interface PersonSpec {
	id: string;
	distinct_ids: string[];
	properties?: Json;
}

/** A recording's block, as PostHog's `produce_replay_summary` makes one. */
interface BlockSpec {
	session: string;
	distinct_id?: string;
	/** `an_hour_ago` unless said. */
	first?: number;
	/** An hour after the first unless said. */
	last?: number;
	urls?: string[];
	click_count?: number;
	/** `ensure_analytics_event_in_session`: an event `foobarino` in the session, at its first. */
	event?: boolean;
}

interface EventSpec {
	distinct_id?: string;
	at?: number;
	event?: string;
	session?: string | null;
	properties?: Json;
	groups?: Record<string, string>;
}

interface WorldSpec {
	persons?: PersonSpec[];
	blocks: BlockSpec[];
	events?: EventSpec[];
	groups?: MadeGroup[];
	groupTypes?: Array<{ group_type_index: number; group_type: string }>;
	testAccounts?: unknown[];
	actions?: Array<{ name: string; steps: unknown[] }>;
	cohorts?: Array<{ name: string; filters: unknown }>;
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

/** Not read by a list: the API only needs them bound to answer recordings at all. */
const RECORDINGS: Recordings = {
	store: {
		put: async () => undefined,
		get: async () => null,
		list: async () => [],
		delete: async () => undefined,
	},
	rows: { emit: async () => undefined },
	hide: async () => ({ rows: 0, partitions: 0, delete_files: 0 }),
};

/**
 * A project of these people, recordings and events, and what it defines:
 * its actions and cohorts (each by its id, from 1), group types and test
 * account filters. Its `ids` asks a recordings question and answers the
 * sessions, sorted, as PostHog's `assert_query_matches_session_ids` compares
 * them.
 */
async function world(spec: WorldSpec) {
	const dir = mkdtempSync(join(tmpdir(), "recording-filters-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const persons = spec.persons ?? [];
	const owner = new Map<string, PersonSpec>();
	for (const person of persons) for (const id of person.distinct_ids) owner.set(id, person);
	const keyOf = (distinct: string) => {
		const person = owner.get(distinct);
		return person ? personKeyFor(person.id) : `anon-${distinct}`;
	};
	const made: Made[] = [];
	const add = (event: EventSpec) => {
		const distinct = event.distinct_id ?? "user";
		made.push({
			person: keyOf(distinct),
			event: event.event ?? "$pageview",
			at: new Date(event.at ?? HOUR_AGO).toISOString(),
			session: event.session ?? null,
			properties: {
				...(event.session ? { $session_id: event.session } : {}),
				...event.properties,
			},
			person_properties: owner.get(distinct)?.properties ?? {},
			...(event.groups ? { groups: event.groups } : {}),
		});
	};
	for (const block of spec.blocks) {
		if (block.event === false) continue;
		add({
			distinct_id: block.distinct_id ?? "user",
			at: block.first ?? HOUR_AGO,
			event: "foobarino",
			session: block.session,
		});
	}
	for (const event of spec.events ?? []) add(event);
	const fixture = madeFixture(
		made,
		spec.groups ?? [],
		persons.map((person) => ({
			key: personKeyFor(person.id),
			id: person.id,
			properties: person.properties ?? {},
		})),
	);
	fixture.distinctIds = persons.flatMap((person) =>
		person.distinct_ids.map((distinct_id) => ({
			distinct_id,
			person_id: person.id,
			version: 0,
			arrived_at: NOW - 30 * DAY,
		})),
	);
	const tables = writeFixture(fixture, dir, "p1");
	const iso = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
	const rows = spec.blocks.map((block, i) => {
		const first = block.first ?? HOUR_AGO;
		const last = block.last ?? first + 3600 * SECOND;
		return JSON.stringify({
			session_id: block.session,
			project_id: "p1",
			distinct_id: block.distinct_id ?? "user",
			person_id: "",
			first_timestamp: iso(first),
			last_timestamp: iso(last),
			block_key: `block-${i}`,
			first_url: "https://not-provided-by-test.com",
			urls: JSON.stringify(block.urls ?? []),
			click_count: block.click_count ?? 0,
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
			snapshot_mode: "",
			retention_period_days: 30,
			is_deleted: 0,
			__ingest_ts: iso(last + 2 * SECOND),
		});
	});
	writeFileSync(join(dir, "rows.jsonl"), rows.join("\n"));
	execFileSync("duckdb", [
		"-c",
		`COPY (SELECT * REPLACE (CAST(first_timestamp AS TIMESTAMP) AS first_timestamp,
		                         CAST(last_timestamp AS TIMESTAMP) AS last_timestamp,
		                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${join(dir, "rows.jsonl")}', format = 'newline_delimited',
		            columns = {session_id: 'VARCHAR', project_id: 'VARCHAR', distinct_id: 'VARCHAR',
		                       person_id: 'VARCHAR', first_timestamp: 'VARCHAR', last_timestamp: 'VARCHAR',
		                       block_key: 'VARCHAR', first_url: 'VARCHAR', urls: 'VARCHAR', click_count: 'BIGINT',
		                       keypress_count: 'BIGINT', mouse_activity_count: 'BIGINT',
		                       active_milliseconds: 'BIGINT', console_log_count: 'BIGINT',
		                       console_warn_count: 'BIGINT', console_error_count: 'BIGINT', size: 'BIGINT',
		                       event_count: 'BIGINT', message_count: 'BIGINT', snapshot_source: 'VARCHAR',
		                       snapshot_library: 'VARCHAR', snapshot_mode: 'VARCHAR',
		                       retention_period_days: 'INTEGER', is_deleted: 'INTEGER', __ingest_ts: 'VARCHAR'}))
		 TO '${join(dir, "recordings.parquet")}' (FORMAT PARQUET);`,
	]);
	const engine = new DuckDbEngine({
		tables: { ...tables, session_replay_events: join(dir, "recordings.parquet") },
	});
	const options = {
		tokens: new MemoryTokenStore(),
		now: () => NOW,
		engine,
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" as const },
		flags: new MemoryFlagStore(),
		recordings: RECORDINGS,
	};
	const call = async (method: string, path: string, body?: unknown) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			options,
		);
		if (!response) throw new Error("not an API path");
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : null) as Json };
	};
	const made_ = async (method: string, path: string, body: unknown) => {
		const answer = await call(method, path, body);
		if (answer.status >= 300) throw new Error(`${path}: ${JSON.stringify(answer.body)}`);
	};
	if (spec.groupTypes) await made_("PUT", "/v0/group_types", { group_types: spec.groupTypes });
	if (spec.testAccounts) {
		await made_("PATCH", "/v0/project/settings", { test_account_filters: spec.testAccounts });
	}
	for (const action of spec.actions ?? []) await made_("POST", "/v0/actions", action);
	for (const cohort of spec.cohorts ?? []) await made_("POST", "/v0/cohorts", cohort);
	const ask = (question: Json) => call("POST", "/v0/query", { kind: "recordings", ...question });
	const ids = async (question: Json = {}) => {
		const answer = await ask(question);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const results = answer.body.results as { recordings: Array<{ id: string }> };
		return results.recordings.map((recording) => recording.id).sort();
	};
	return { ask, ids };
}

const sorted = (ids: string[]) => [...ids].sort();

/** PostHog's `_two_sessions_two_persons`: each person's session, of two blocks. */
function twoSessionsTwoPersons(
	label: string,
	one: Json,
	two: Json,
): WorldSpec & { sessions: string[] } {
	const sessions = [`${label}-session-0`, `${label}-session-1`];
	return {
		sessions,
		persons: [
			{ id: uuid(1), distinct_ids: [`${label}-user-0`], properties: one },
			{ id: uuid(2), distinct_ids: [`${label}-user-1`], properties: two },
		],
		blocks: sessions.flatMap((session, i) => [
			{ session, distinct_id: `${label}-user-${i}` },
			{ session, distinct_id: `${label}-user-${i}`, first: HOUR_AGO + 30 * SECOND },
		]),
	};
}

describe.skipIf(!hasDuckDb())("the recordings question's filters, as PostHog's list", () => {
	it("test_action_filter", async () => {
		const session = "test_action_filter-session-one";
		const window = "test_action_filter-window-id";
		const { ids } = await world({
			persons: [{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } }],
			actions: [
				{
					name: "with properties",
					steps: [
						{
							event: "custom-event",
							properties: [
								{ type: "event", key: "$browser", operator: "exact", value: "Firefox" },
								{ type: "event", key: "$session_id", operator: "exact", value: session },
								{ type: "event", key: "$window_id", operator: "exact", value: window },
							],
						},
					],
				},
				{
					name: "without properties",
					steps: [
						{
							event: "custom-event",
							properties: [
								{ type: "event", key: "$session_id", operator: "exact", value: session },
								{ type: "event", key: "$window_id", operator: "exact", value: window },
							],
						},
					],
				},
			],
			blocks: [{ session }, { session, first: HOUR_AGO + 30 * SECOND }],
			events: [
				{
					event: "custom-event",
					session,
					properties: { $browser: "Chrome", $window_id: window },
				},
			],
		});
		expect(await ids({ actions: [{ action: 1 }] })).toEqual([]);
		expect(await ids({ actions: [{ action: 2 }] })).toEqual([session]);
		// Adding properties to an action.
		const browser = (value: string) => [
			{ type: "event", key: "$browser", operator: "exact", value: [value] },
		];
		expect(await ids({ actions: [{ action: 2, filters: browser("Firefox") }] })).toEqual([]);
		// Adding matching properties to an action.
		expect(await ids({ actions: [{ action: 2, filters: browser("Chrome") }] })).toEqual([session]);
	});

	it("test_operand_or_person_filters", async () => {
		const one = "session_id_one";
		const two = "session_id_two";
		const { ids } = await world({
			persons: [
				{
					id: uuid(1),
					distinct_ids: ["test_operand_or_filter-user"],
					properties: { email: "test@posthog.com" },
				},
				{
					id: uuid(2),
					distinct_ids: ["test_operand_or_filter-second_user"],
					properties: { email: "david@posthog.com" },
				},
			],
			blocks: [
				{
					session: one,
					distinct_id: "test_operand_or_filter-user",
					last: HOUR_AGO + 30 * SECOND,
				},
				{
					session: two,
					distinct_id: "test_operand_or_filter-second_user",
					last: HOUR_AGO + 30 * SECOND,
				},
			],
		});
		const emails = [
			{ type: "person", key: "email", operator: "exact", value: ["test@posthog.com"] },
			{ type: "person", key: "email", operator: "exact", value: ["david@posthog.com"] },
		];
		expect(await ids({ filters: emails, operand: "and" })).toEqual([]);
		expect(await ids({ filters: emails, operand: "or" })).toEqual(sorted([one, two]));
	});

	it("test_all_filters_at_once", async () => {
		const target = "test_all_filters_at_once-target";
		const other = "test_all_filters_at_once-other";
		const threeDaysAgo = HOUR_AGO - 3 * DAY;
		const { ids } = await world({
			persons: [{ id: uuid(1), distinct_ids: ["u0", "u1"], properties: { email: "bla" } }],
			actions: [{ name: "custom-event", steps: [{ event: "custom-event" }] }],
			blocks: [
				{ session: target, distinct_id: "u0", first: threeDaysAgo },
				// Does not match because of the user's distinct id.
				{ session: target, distinct_id: "u2", first: threeDaysAgo },
				{ session: target, distinct_id: "u1", first: threeDaysAgo + 6 * 3600 * SECOND },
				// Does not match because of the session id.
				{ session: other, distinct_id: "u1", first: threeDaysAgo + 6 * 3600 * SECOND },
			],
			events: [
				{ distinct_id: "u0", at: threeDaysAgo, session: target },
				{
					distinct_id: "u0",
					at: threeDaysAgo,
					event: "custom-event",
					session: target,
					properties: { $browser: "Chrome" },
				},
			],
		});
		expect(
			await ids({
				person_id: uuid(1),
				window: {
					from: new Date(HOUR_AGO - 10 * DAY).toISOString().slice(0, 10),
					to: new Date(HOUR_AGO + 3 * DAY).toISOString().slice(0, 10),
				},
				having_predicates: [{ key: "duration", operator: "gt", value: 60 }],
				events: ["$pageview"],
				actions: [{ action: 1 }],
			}),
		).toEqual([target]);
	});

	it("test_filter_with_person_properties_exact", async () => {
		const spec = twoSessionsTwoPersons(
			"test_filter_with_person_properties_exact",
			{ email: "bla@gmail.com" },
			{ email: "bla2@hotmail.com" },
		);
		const { ids } = await world(spec);
		expect(
			await ids({
				filters: [{ type: "person", key: "email", operator: "exact", value: ["bla@gmail.com"] }],
			}),
		).toEqual([spec.sessions[0]]);
	});

	it("test_filter_with_person_properties_not_contains", async () => {
		const spec = twoSessionsTwoPersons(
			"test_filter_with_person_properties_not_contains",
			{ email: "bla@gmail.com" },
			{ email: "bla2@hotmail.com" },
		);
		const { ids } = await world(spec);
		expect(
			await ids({
				filters: [{ type: "person", key: "email", operator: "not_icontains", value: "gmail.com" }],
			}),
		).toEqual([spec.sessions[1]]);
	});

	it("test_event_filter_with_properties", async () => {
		const session = "test_event_filter_with_properties";
		const { ids } = await world({
			persons: [{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } }],
			blocks: [{ session }, { session, first: HOUR_AGO + 30 * SECOND }],
			events: [
				{ session, properties: { $browser: "Chrome" } },
				{ session, event: "a_different_event", properties: { $browser: "Safari" } },
			],
		});
		const browser = (event: string, value: string) => ({
			events: [
				{
					event,
					filters: [{ type: "event", key: "$browser", operator: "exact", value: [value] }],
				},
			],
		});
		expect(await ids(browser("$pageview", "Chrome"))).toEqual([session]);
		expect(await ids(browser("$pageview", "Firefox"))).toEqual([]);
		expect(await ids(browser("a_different_event", "Chrome"))).toEqual([]);
		expect(await ids(browser("a_different_event", "Safari"))).toEqual([session]);
	});

	it("test_multiple_event_filters", async () => {
		const session = "test_multiple_event_filters";
		const { ids } = await world({
			persons: [{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } }],
			blocks: [{ session }, { session, first: HOUR_AGO + 30 * SECOND }],
			events: [
				{ session, properties: { foo: "bar" } },
				{ session, properties: { bar: "foo" } },
				{ session, event: "new-event", properties: { bar: "foo" } },
			],
		});
		expect(await ids({ events: ["$pageview", "new-event"] })).toEqual([session]);
		expect(await ids({ events: ["$pageview", "new-event2"] })).toEqual([]);
		expect(await ids({ events: ["$pageview", "new-event2"], operand: "or" })).toEqual([session]);
		const holding = (event: string, key: string, value: string) => ({
			event,
			filters: [{ type: "event", key, operator: "exact", value: [value] }],
		});
		// Two events with the same name.
		expect(
			await ids({
				events: [holding("$pageview", "foo", "bar"), holding("$pageview", "bar", "foo")],
				operand: "and",
			}),
		).toEqual([session]);
		// Two events with different names.
		const different = [holding("$pageview", "foo", "bar"), holding("new-event", "foo", "bar")];
		expect(await ids({ events: different, operand: "and" })).toEqual([]);
		expect(await ids({ events: different, operand: "or" })).toEqual([session]);
	});

	it("test_event_filter_with_hogql_properties", async () => {
		const session = "test_event_filter_with_hogql_properties-1";
		const { ids } = await world({
			persons: [
				{
					id: uuid(1),
					distinct_ids: ["test_event_filter_with_hogql_properties-user"],
					properties: { email: "bla" },
				},
			],
			blocks: [
				{ session, distinct_id: "test_event_filter_with_hogql_properties-user" },
				{
					session,
					distinct_id: "test_event_filter_with_hogql_properties-user",
					first: HOUR_AGO + 30 * SECOND,
				},
			],
			events: [
				{
					distinct_id: "test_event_filter_with_hogql_properties-user",
					session,
					properties: { $browser: "Chrome" },
				},
			],
		});
		const sql = (key: string) => ({
			events: [{ event: "$pageview", filters: [{ type: "sql", key }] }],
		});
		expect(await ids(sql("properties.$browser = 'Chrome'"))).toEqual([session]);
		expect(await ids(sql("properties.$browser = 'Firefox'"))).toEqual([]);
	});

	it("test_event_filter_with_hogql_person_properties", async () => {
		const session = "test_event_filter_with_hogql_person_properties-1";
		const { ids } = await world({
			persons: [{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } }],
			blocks: [{ session }, { session, first: HOUR_AGO + 30 * SECOND }],
			events: [{ session, properties: { $browser: "Chrome" } }],
		});
		const sql = (key: string) => ({
			events: [{ event: "$pageview", filters: [{ type: "sql", key }] }],
		});
		expect(await ids(sql("person.properties.email = 'bla'"))).toEqual([session]);
		expect(await ids(sql("person.properties.email = 'something else'"))).toEqual([]);
	});

	it("test_any_event_filter_with_properties", async () => {
		const pageview = "pageview-session";
		const custom = "my-custom-event-session";
		const nonMatching = "non-matching-event-session";
		const { ids } = await world({
			persons: [{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } }],
			blocks: [
				{ session: pageview },
				{ session: custom, first: HOUR_AGO + 30 * SECOND },
				{ session: nonMatching, first: HOUR_AGO + 30 * SECOND },
			],
			events: [
				{ session: pageview, properties: { $browser: "Chrome" } },
				{ session: custom, event: "my-custom-event", properties: { $browser: "Chrome" } },
				{
					session: nonMatching,
					event: "my-non-matching-event",
					properties: { $browser: "Safari" },
				},
			],
		});
		// An event of null is any event.
		const anyEvent = (value?: string) => ({
			events: [
				{
					event: null,
					...(value === undefined
						? {}
						: { filters: [{ type: "event", key: "$browser", operator: "exact", value: [value] }] }),
				},
			],
		});
		expect(await ids(anyEvent())).toEqual(sorted([custom, nonMatching, pageview]));
		expect(await ids(anyEvent("Chrome"))).toEqual(sorted([custom, pageview]));
		expect(await ids(anyEvent("Firefox"))).toEqual([]);
	});

	it("test_recording_property_in_properties_is_routed_to_having_predicates", async () => {
		const short = "test_recording_prop_routing-short";
		const long = "test_recording_prop_routing-long";
		const { ids } = await world({
			blocks: [
				{ session: short, last: HOUR_AGO + 30 * SECOND },
				{ session: long, last: HOUR_AGO + 90 * SECOND },
			],
		});
		expect(
			await ids({ filters: [{ type: "recording", key: "duration", operator: "gt", value: 60 }] }),
		).toEqual([long]);
	});

	it("test_filter_for_recordings_by_visited_page", async () => {
		// With /pricing; with /billing; started, and no pages captured.
		const [s1, s2, s3] = ["session-one-id", "session-two-id", "session-three-id"];
		const { ids } = await world({
			blocks: [
				{ session: s1, urls: ["https://example.com/home", "https://example.com/pricing"] },
				{ session: s2, urls: ["https://example.com/home", "https://example.com/billing"] },
				{ session: s3, urls: [] },
			],
		});
		const page = (operator: string, value?: unknown) => ({
			type: "recording",
			key: "visited_page",
			operator,
			...(value === undefined ? {} : { value }),
		});
		// Test exact match.
		expect(await ids({ filters: [page("exact", ["https://example.com/pricing"])] })).toEqual([s1]);
		// Test contains match.
		expect(await ids({ filters: [page("icontains", "billing")] })).toEqual([s2]);
		// Test multiple values (OR).
		expect(await ids({ filters: [page("icontains", ["pricing", "billing"])] })).toEqual(
			sorted([s1, s2]),
		);
		// Test IS_SET: the sessions with URLs.
		expect(await ids({ filters: [page("is_set")] })).toEqual(sorted([s1, s2]));
		// Test IS_NOT_SET: the session with none.
		expect(await ids({ filters: [page("is_not_set")] })).toEqual([s3]);
		// Two ANDed visited_page filters need both pages in one session: none match.
		const twoPages = [
			page("exact", ["https://example.com/pricing"]),
			page("exact", ["https://example.com/billing"]),
		];
		expect(await ids({ filters: twoPages })).toEqual([]);
		// The same two ORed: either page.
		expect(await ids({ filters: twoPages, operand: "or" })).toEqual(sorted([s1, s2]));
	});

	it("test_filter_for_recordings_by_visited_page_negative_operator", async () => {
		const [pricingOnly, pricingAndBilling, noUrls] = [
			"pricing-only",
			"pricing-and-billing",
			"no-urls",
		];
		const { ids } = await world({
			blocks: [
				{ session: pricingOnly, urls: ["https://example.com/home", "https://example.com/pricing"] },
				{
					session: pricingAndBilling,
					urls: ["https://example.com/pricing", "https://example.com/billing"],
				},
				{ session: noUrls, urls: [] },
			],
		});
		const page = (operator: string) => ({
			type: "recording",
			key: "visited_page",
			operator,
			value: "billing",
		});
		// A negative filter is of the whole recording: one visit to a matching page excludes it,
		// and a recording of no pages cannot have visited one.
		expect(await ids({ filters: [page("not_icontains")] })).toEqual(sorted([pricingOnly, noUrls]));
		expect(await ids({ filters: [page("icontains")] })).toEqual([pricingAndBilling]);
	});

	it("test_duration_always_anded_with_visited_page_under_or", async () => {
		const [short, long] = ["short-pricing-session", "long-pricing-session"];
		const { ids } = await world({
			blocks: [
				{ session: short, last: HOUR_AGO + 10 * SECOND, urls: ["https://example.com/pricing"] },
				{ session: long, last: HOUR_AGO + 120 * SECOND, urls: ["https://example.com/pricing"] },
			],
		});
		// The duration control holds under OR too, so the short session is left out.
		expect(
			await ids({
				operand: "or",
				having_predicates: [{ key: "duration", operator: "gt", value: 60 }],
				filters: [
					{
						type: "recording",
						key: "visited_page",
						operator: "exact",
						value: ["https://example.com/pricing"],
					},
				],
			}),
		).toEqual([long]);
	});

	it("test_event_filter_with_test_accounts_excluded", async () => {
		const { ids } = await world({
			testAccounts: [
				{ type: "person", key: "email", operator: "not_icontains", value: "@posthog.com" },
				{ type: "event", key: "is_internal_user", operator: "exact", value: ["false"] },
				{ type: "sql", key: "properties.$browser = 'Chrome'" },
			],
			persons: [{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } }],
			blocks: [{ session: "1" }, { session: "1", first: HOUR_AGO + 30 * SECOND }],
			events: [{ session: "1", properties: { is_internal_user: "true" } }],
		});
		expect(await ids({ events: ["$pageview"], filter_test_accounts: true })).toEqual([]);
		expect(await ids({ events: ["$pageview"], filter_test_accounts: false })).toEqual(["1"]);
	});

	it("test_event_filter_with_hogql_event_properties_test_accounts_excluded", async () => {
		const spec: WorldSpec = {
			persons: [
				{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } },
				{ id: uuid(2), distinct_ids: ["user2"], properties: { email: "not-the-other-one" } },
			],
			blocks: [
				{ session: "1" },
				{ session: "1", first: HOUR_AGO + 30 * SECOND },
				{ session: "2", distinct_id: "user2" },
			],
			events: [
				{ session: "1", properties: { $browser: "Chrome" } },
				{ session: "2", distinct_id: "user2", properties: { $browser: "Firefox" } },
			],
		};
		// There are two pageviews.
		const unfiltered = await world({
			...spec,
			testAccounts: [{ type: "sql", key: "properties.$browser = 'Chrome'" }],
		});
		expect(await unfiltered.ids({ events: ["$pageview"], filter_test_accounts: false })).toEqual([
			"1",
			"2",
		]);
		// Only one pageview matches the SQL test account filter.
		const byPerson = await world({
			...spec,
			testAccounts: [{ type: "sql", key: "person.properties.email = 'bla'" }],
		});
		expect(await byPerson.ids({ events: ["$pageview"], filter_test_accounts: true })).toEqual([
			"1",
		]);
		// One user's sessions match the person and event test account filters.
		const both = await world({
			...spec,
			testAccounts: [
				{ type: "sql", key: "properties.$browser = 'Chrome'" },
				{ type: "sql", key: "person.properties.email = 'bla'" },
			],
		});
		expect(await both.ids({ filter_test_accounts: true })).toEqual(["1"]);
	});

	/** PostHog's two people with a session each, the first not an internal user, the second one. */
	const internal = (filters: unknown[]): WorldSpec => ({
		testAccounts: filters,
		persons: [
			{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } },
			{ id: uuid(2), distinct_ids: ["user2"], properties: { email: "not-the-other-one" } },
		],
		blocks: [
			{ session: "1" },
			{ session: "1", first: HOUR_AGO + 30 * SECOND },
			{ session: "2", distinct_id: "user2" },
		],
		events: [
			{ session: "1", properties: { is_internal_user: false } },
			{ session: "2", distinct_id: "user2", properties: { is_internal_user: true } },
		],
	});

	it("test_top_level_event_property_test_account_filter", async () => {
		const { ids } = await world(
			internal([{ type: "event", key: "is_internal_user", operator: "exact", value: ["false"] }]),
		);
		// There are two pageviews.
		expect(await ids({ events: ["$pageview"], filter_test_accounts: false })).toEqual(["1", "2"]);
		// Only one matches the test account filter.
		expect(await ids({ filter_test_accounts: true })).toEqual(["1"]);
	});

	it("test_top_level_hogql_event_property_test_account_filter", async () => {
		const { ids } = await world(
			internal([{ type: "sql", key: "properties.is_internal_user = 'false'" }]),
		);
		expect(await ids({ events: ["$pageview"], filter_test_accounts: false })).toEqual(["1", "2"]);
		expect(await ids({ filter_test_accounts: true })).toEqual(["1"]);
	});

	it("test_top_level_hogql_person_property_test_account_filter", async () => {
		const { ids } = await world(
			internal([{ type: "sql", key: "person.properties.email = 'bla'" }]),
		);
		expect(await ids({ events: ["$pageview"], filter_test_accounts: false })).toEqual(["1", "2"]);
		expect(await ids({ filter_test_accounts: true })).toEqual(["1"]);
	});

	it("test_top_level_person_property_test_account_filter", async () => {
		const spec = internal([{ type: "person", key: "email", operator: "exact", value: ["bla"] }]);
		const { ids } = await world({
			...spec,
			events: [
				// An event that will not match.
				{
					session: "1",
					properties: { event: "something that won't match", is_internal_user: false },
				},
				...(spec.events ?? []),
			],
		});
		expect(await ids({ events: ["$pageview"], filter_test_accounts: false })).toEqual(["1", "2"]);
		expect(await ids({ filter_test_accounts: true })).toEqual(["1"]);
	});

	it("test_event_filter_with_group_filter", async () => {
		const session = "test_event_filter_with_group_filter-ONE";
		const differentGroup = "test_event_filter_with_group_filter-TWO";
		const { ids, ask } = await world({
			persons: [{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } }],
			groupTypes: [
				{ group_type_index: 0, group_type: "project" },
				{ group_type_index: 1, group_type: "organization" },
			],
			groups: [
				{
					type: "project",
					key: "project:1",
					properties: { name: "project one" },
					at: "2026-01-01",
				},
				{ type: "organization", key: "org:1", properties: { name: "org one" }, at: "2026-01-01" },
			],
			blocks: [{ session }, { session: differentGroup }],
			events: [
				{ session, groups: { organization: "org:1" } },
				{ session: differentGroup, groups: { project: "project:1" } },
			],
		});
		const orgOne = (index: number) => ({
			type: "group",
			key: "name",
			operator: "exact",
			value: ["org one"],
			group_type_index: index,
		});
		expect(await ids({ events: [{ event: "$pageview", filters: [orgOne(1)] }] })).toEqual([
			session,
		]);
		expect(await ids({ filters: [orgOne(1)] })).toEqual([session]);
		// A group type the project has not named is refused here, where PostHog matches nothing.
		const unnamed = await ask({ filters: [orgOne(2)] });
		expect(unnamed.status).toBe(400);
		expect(unnamed.body).toMatchObject({ attr: "filters[0].group_type_index" });
	});

	it("test_top_level_event_host_property_test_account_filter", async () => {
		const { ids, ask } = await world({
			testAccounts: [
				{
					type: "event",
					key: "$host",
					operator: "not_regex",
					value: "^(localhost|127\\.0\\.0\\.1)($|:)",
				},
			],
			persons: [
				{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } },
				{ id: uuid(2), distinct_ids: ["user2"], properties: { email: "not-the-other-one" } },
			],
			blocks: [
				{ session: "1" },
				{ session: "1", first: HOUR_AGO + 30 * SECOND, click_count: 10 },
				{ session: "2", distinct_id: "user2", click_count: 10 },
			],
			// The session needs several events that match, or do not.
			events: [
				...Array.from({ length: 10 }, () => ({ session: "1", properties: { $host: "localhost" } })),
				...Array.from({ length: 10 }, () => ({
					session: "2",
					distinct_id: "user2",
					properties: { $host: "example.com" },
				})),
			],
		});
		expect(await ids({ events: ["$pageview"], filter_test_accounts: false })).toEqual(["1", "2"]);
		const answer = await ask({ events: ["$pageview"], filter_test_accounts: true });
		const { recordings } = answer.body.results as { recordings: Json[] };
		// Its sums once: in the bug PostHog's test guards, ten times the clicks, once an event.
		expect(recordings).toEqual([
			expect.objectContaining({
				id: "2",
				distinct_id: "user2",
				click_count: 10,
				recording_duration: 3600,
				active_seconds: 0,
				inactive_seconds: 3600,
				start_url: "https://not-provided-by-test.com",
			}),
		]);
	});

	it("test_test_account_filter_is_anded_even_in_or_operand", async () => {
		const { ids } = await world({
			testAccounts: [
				{
					type: "event",
					key: "$host",
					operator: "not_regex",
					value: "^(localhost|127\\.0\\.0\\.1)($|:)",
				},
			],
			persons: [{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } }],
			blocks: [{ session: "1" }, { session: "2" }],
			events: [
				// Internal (localhost), and matches a user filter ($pageview).
				{ session: "1", properties: { $host: "localhost" } },
				// External (example.com), and matches a user filter ($autocapture).
				{ session: "2", event: "$autocapture", properties: { $host: "example.com" } },
			],
		});
		// With OR, session 1 must not leak in for matching a user filter: test accounts are always ANDed.
		expect(
			await ids({
				events: ["$pageview", "$autocapture"],
				operand: "or",
				filter_test_accounts: true,
			}),
		).toEqual(["2"]);
	});

	/** PostHog's internal and actual users, the internal ones a cohort the test accounts leave out. */
	const excludedCohort = (events: boolean): WorldSpec => ({
		cohorts: [
			{
				name: "internal_users_cohort",
				filters: {
					properties: {
						type: "AND",
						values: [{ type: "person", key: "$is_internal", operator: "exact", value: "yes" }],
					},
				},
			},
		],
		testAccounts: [{ type: "cohort", key: "id", value: 1, operator: "not_in" }],
		persons: [
			{ id: uuid(1), distinct_ids: ["internal_user"], properties: { $is_internal: "yes" } },
			{ id: uuid(2), distinct_ids: ["actual_user"], properties: { $is_internal: "no" } },
		],
		blocks: [
			{ session: "internal_session", distinct_id: "internal_user", event: events },
			...(events
				? [
						{
							session: "internal_session",
							distinct_id: "internal_user",
							first: HOUR_AGO + 30 * SECOND,
						},
					]
				: []),
			{ session: "actual_session", distinct_id: "actual_user", event: events },
			...(events
				? [
						{
							session: "actual_session",
							distinct_id: "actual_user",
							first: HOUR_AGO + 30 * SECOND,
						},
					]
				: []),
		],
		events: events
			? [
					{ session: "internal_session", distinct_id: "internal_user" },
					{ session: "actual_session", distinct_id: "actual_user" },
				]
			: [],
	});

	it("test_filter_users_from_excluded_cohort", async () => {
		const { ids } = await world(excludedCohort(true));
		expect(await ids({ filter_test_accounts: false })).toEqual(
			sorted(["internal_session", "actual_session"]),
		);
		expect(await ids({ filter_test_accounts: true })).toEqual(["actual_session"]);
	});

	it("test_filter_users_from_excluded_cohort_no_events", async () => {
		const { ids } = await world(excludedCohort(false));
		expect(await ids({ filter_test_accounts: false })).toEqual(
			sorted(["internal_session", "actual_session"]),
		);
		// Without events, the sessions to leave out are still known: by who recorded them.
		expect(await ids({ filter_test_accounts: true })).toEqual(["actual_session"]);
	});

	it("test_session_property_filter_is_applied_to_query", async () => {
		// The cross-sell flow PostHog's regression test guards: a session-scoped UTM filter applied.
		const [google, bing] = [sessionOf(1), sessionOf(2)];
		const { ids } = await world({
			blocks: [{ session: google }, { session: bing }],
			events: [
				{ session: google, properties: { utm_source: "google" } },
				{ session: bing, properties: { utm_source: "bing" } },
			],
		});
		const source = (operator: string) => ({
			filters: [{ type: "session", key: "$entry_utm_source", operator, value: ["google"] }],
		});
		expect(await ids(source("exact"))).toEqual([google]);
		expect(await ids(source("is_not"))).toEqual([bing]);
	});

	it("test_event_filter_with_person_properties_materialized", async () => {
		const [one, two] = ["person-properties-1", "person-properties-2"];
		const { ids } = await world({
			persons: [
				{ id: uuid(1), distinct_ids: ["user-one"], properties: { email: "bla" } },
				{ id: uuid(2), distinct_ids: ["user-two"], properties: { email: "bla2" } },
			],
			blocks: [
				{ session: one, distinct_id: "user-one" },
				{ session: one, distinct_id: "user-one", first: HOUR_AGO + 30 * SECOND },
				{ session: two, distinct_id: "user-two" },
				{ session: two, distinct_id: "user-two", first: HOUR_AGO + 30 * SECOND },
			],
			events: [
				{ session: one, distinct_id: "user-one" },
				{ session: two, distinct_id: "user-two" },
			],
		});
		// Match everyone: PostHog's `properties: []`, here no `filters`.
		expect(await ids()).toEqual(sorted([one, two]));
		expect(
			await ids({ filters: [{ type: "person", key: "email", operator: "exact", value: ["bla"] }] }),
		).toEqual([one]);
	});
});

/**
 * PostHog's four sessions of one pageview each, on a target page or not, by
 * a VIP or not (`TestSessionRecordingsListOperandsQueries.setUp`).
 */
function fourSessions() {
	const sessions = {
		targetVip: sessionOf(1),
		targetNonVip: sessionOf(2),
		nonTargetVip: sessionOf(3),
		nonTargetNonVip: sessionOf(4),
	};
	const pages: Array<[string, string, boolean]> = [
		[sessions.targetVip, "/my-target-page", true],
		[sessions.targetNonVip, "/my-target-page", false],
		[sessions.nonTargetVip, "/my-other-page", true],
		[sessions.nonTargetNonVip, "/my-other-page", false],
	];
	return {
		sessions,
		blocks: pages.map(([session], i) => ({ session, distinct_id: `user-${i}` })),
		events: pages.map(([session, pathname, vip], i) => ({
			session,
			distinct_id: `user-${i}`,
			properties: { $pathname: pathname, vip },
		})),
	};
}

const pageview = (...filters: Json[]) => ({ event: "$pageview", filters });
const VIP = { type: "event", key: "vip", operator: "exact", value: ["true"] };
const TARGET = { type: "event", key: "$pathname", operator: "icontains", value: "target" };

describe.skipIf(!hasDuckDb())("the recordings question's operand, as PostHog's", () => {
	it("test_multiple_event_filters_and_ed", async () => {
		const spec = fourSessions();
		const { ids } = await world(spec);
		expect(await ids({ operand: "and", events: [pageview(VIP), pageview(TARGET)] })).toEqual([
			spec.sessions.targetVip,
		]);
	});

	it("test_multiple_event_filters_or_ed", async () => {
		const spec = fourSessions();
		const { ids } = await world(spec);
		expect(await ids({ operand: "or", events: [pageview(VIP), pageview(TARGET)] })).toEqual(
			sorted([spec.sessions.targetVip, spec.sessions.targetNonVip, spec.sessions.nonTargetVip]),
		);
	});

	it("test_positive_and_negative_anded", async () => {
		const spec = fourSessions();
		const { ids } = await world(spec);
		expect(
			await ids({
				operand: "and",
				events: [pageview(VIP), pageview({ ...TARGET, operator: "not_icontains" })],
			}),
		).toEqual([spec.sessions.nonTargetVip]);
	});

	it("test_two_negative_anded", async () => {
		const spec = fourSessions();
		const { ids } = await world(spec);
		expect(
			await ids({
				operand: "and",
				events: [
					pageview({ ...VIP, operator: "is_not" }),
					pageview({ ...TARGET, operator: "not_icontains" }),
				],
			}),
		).toEqual([spec.sessions.nonTargetNonVip]);
	});

	it("test_two_negative_ORed", async () => {
		const spec = fourSessions();
		const { ids } = await world(spec);
		expect(
			await ids({
				operand: "or",
				events: [
					pageview({ ...VIP, operator: "is_not" }),
					pageview({ ...TARGET, operator: "not_icontains" }),
				],
			}),
		).toEqual(
			sorted([
				spec.sessions.nonTargetNonVip,
				spec.sessions.nonTargetVip,
				spec.sessions.targetNonVip,
			]),
		);
	});

	/** PostHog's flag-called and onboarding sessions: both events, the flag's alone, onboarding's alone. */
	function flagAndOnboarding() {
		const [both, onlyFlag, onlyOnboarding] = [sessionOf(11), sessionOf(12), sessionOf(13)];
		const flag = {
			event: "$feature_flag_called",
			properties: { $feature_flag_response: "test", $feature_flag: "onboarding-questionnaire" },
		};
		const spec: WorldSpec = {
			blocks: [both, onlyFlag, onlyOnboarding].map((session, i) => ({
				session,
				distinct_id: `user-${i}`,
				last: HOUR_AGO + 30 * SECOND,
			})),
			events: [
				{ ...flag, session: both, distinct_id: "user-0" },
				{ event: "onboarding-initialized", session: both, distinct_id: "user-0" },
				{ ...flag, session: onlyFlag, distinct_id: "user-1" },
				{ event: "onboarding-initialized", session: onlyOnboarding, distinct_id: "user-2" },
			],
		};
		return { spec, both, onlyFlag, onlyOnboarding };
	}
	const FLAG_CALLED_WITH_PROPERTIES = {
		event: "$feature_flag_called",
		filters: [
			{ type: "event", key: "$feature_flag_response", operator: "exact", value: ["test"] },
			{ type: "event", key: "$feature_flag", operator: "exact", value: "onboarding-questionnaire" },
		],
	};

	it("test_two_distinct_event_filters_anded_requires_both_events", async () => {
		const { spec, both } = flagAndOnboarding();
		const { ids } = await world(spec);
		expect(
			await ids({
				operand: "and",
				events: [FLAG_CALLED_WITH_PROPERTIES, "onboarding-initialized"],
			}),
		).toEqual([both]);
	});

	it("test_two_distinct_event_filters_ored_accepts_either_event", async () => {
		const { spec, both, onlyFlag, onlyOnboarding } = flagAndOnboarding();
		const { ids } = await world(spec);
		expect(
			await ids({ operand: "or", events: [FLAG_CALLED_WITH_PROPERTIES, "onboarding-initialized"] }),
		).toEqual(sorted([both, onlyFlag, onlyOnboarding]));
	});

	it.each(["and", "or"])(
		"test_duration_control_still_excludes_sessions_matching_event_filters: %s",
		async (operand) => {
			const [short, long] = [sessionOf(21), sessionOf(22)];
			const { ids } = await world({
				blocks: [
					{ session: short, distinct_id: "user-0", last: HOUR_AGO + 10 * SECOND },
					{ session: long, distinct_id: "user-1", last: HOUR_AGO + 120 * SECOND },
				],
				events: [
					{ event: "onboarding-initialized", session: short, distinct_id: "user-0" },
					{ event: "onboarding-initialized", session: long, distinct_id: "user-1" },
				],
			});
			const asked = (operator: string) => ({
				operand,
				events: ["onboarding-initialized"],
				having_predicates: [{ key: "duration", operator, value: 45 }],
			});
			expect(await ids(asked("lt"))).toEqual([short]);
			expect(await ids(asked("gt"))).toEqual([long]);
		},
	);

	it.each<[string, Json, Json, Json]>([
		[
			"not_icontains_entity_property",
			{ $pathname: "/target-page" },
			{ $pathname: "/other-page" },
			{
				operand: "and",
				events: [pageview({ ...TARGET, operator: "not_icontains" })],
			},
		],
		[
			"is_not_entity_property",
			{ vip: "true" },
			{ vip: "false" },
			{ operand: "and", events: [pageview({ ...VIP, operator: "is_not" })] },
		],
		[
			"not_icontains_top_level_property",
			{ email: "test@posthog.com" },
			{ email: "test@gmail.com" },
			{
				filters: [{ type: "event", key: "email", operator: "not_icontains", value: "posthog" }],
			},
		],
	])(
		"test_negative_filter_excludes_session_with_any_matching_event: %s",
		async (_name, matching, nonMatching, question) => {
			const [mixed, clean] = [sessionOf(31), sessionOf(32)];
			const { ids } = await world({
				blocks: [
					{ session: mixed, distinct_id: "user-0" },
					{ session: clean, distinct_id: "user-1" },
				],
				events: [
					{ session: mixed, distinct_id: "user-0", properties: matching },
					{ session: mixed, distinct_id: "user-0", at: HOUR_AGO + MINUTE, properties: nonMatching },
					{ session: clean, distinct_id: "user-1", properties: nonMatching },
					{ session: clean, distinct_id: "user-1", at: HOUR_AGO + MINUTE, properties: nonMatching },
				],
			});
			expect(await ids(question)).toEqual([clean]);
		},
	);
});

describe.skipIf(!hasDuckDb())(
	"the recordings question's top-level event filters, as PostHog's",
	() => {
		/** PostHog's four sessions: the target flag true, false, another flag, and no flag. */
		function flags(): WorldSpec {
			return {
				persons: [{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } }],
				blocks: ["1", "2", "3", "4"].map((session) => ({ session, event: false })),
				events: [
					{ event: "foo", session: "1", properties: { "$feature/target-flag": true } },
					{ event: "bar", session: "2", properties: { "$feature/target-flag": false } },
					{ event: "baz", session: "3", properties: { "$feature/flag-that-is-different": false } },
					{ event: "foo", session: "4" },
				],
			};
		}

		it.each<[string, Json, string[]]>([
			[
				"session 1 matches target flag is True",
				{ type: "event", key: "$feature/target-flag", operator: "exact", value: ["true"] },
				["1"],
			],
			[
				"session 2 matches target flag is False",
				{ type: "event", key: "$feature/target-flag", operator: "exact", value: ["false"] },
				["2"],
			],
			[
				"sessions 1 and 2 match target flag is set",
				{ type: "event", key: "$feature/target-flag", operator: "is_set", value: "is_set" },
				["1", "2"],
			],
			[
				"sessions 3 and 4 match target flag is not set",
				{ type: "event", key: "$feature/target-flag", operator: "is_not_set", value: "is_not_set" },
				["3", "4"],
			],
		])("test_can_filter_for_flags: %s", async (_name, filter, expected) => {
			const { ids } = await world(flags());
			expect(await ids({ filters: [filter] })).toEqual(expected);
		});

		it("test_can_filter_for_two_is_not_event_properties", async () => {
			const { ids } = await world({
				persons: [{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } }],
				blocks: ["1", "3", "4"].map((session) => ({ session, event: false })),
				events: [
					{ session: "1", properties: { "probe-one": "val", "probe-two": "val" } },
					{
						session: "3",
						properties: { "probe-one": "something-else", "probe-two": "something-else" },
					},
					// Neither property there.
					{ session: "4", properties: { "$feature/target-flag-2": false } },
				],
			});
			expect(
				await ids({
					filters: [
						{ type: "event", key: "probe-one", operator: "is_not", value: ["val"] },
						{ type: "event", key: "probe-two", operator: "is_not", value: ["val"] },
					],
				}),
			).toEqual(["3", "4"]);
		});

		it("test_can_filter_for_does_not_match_regex_event_properties", async () => {
			const { ids } = await world({
				persons: [{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } }],
				blocks: ["1", "3", "4"].map((session) => ({ session, event: false })),
				events: [
					{ session: "1", properties: { $host: "google.com" } },
					{ session: "3", properties: { $host: "localhost:3000" } },
					// No host.
					{ session: "4" },
				],
			});
			expect(
				await ids({
					filters: [
						{
							type: "event",
							key: "$host",
							operator: "not_regex",
							value: "^(localhost|127\\.0\\.0\\.1)($|:)",
						},
					],
				}),
			).toEqual(["1", "4"]);
		});

		it("test_can_filter_for_does_not_contain_event_properties", async () => {
			const [paulGoogle, paulPaul, noEmail] = [sessionOf(41), sessionOf(42), sessionOf(43)];
			const { ids } = await world({
				persons: [{ id: uuid(1), distinct_ids: ["user"], properties: { email: "bla" } }],
				blocks: [
					{ session: paulGoogle, event: false },
					{ session: paulPaul, first: HOUR_AGO + 2 * MINUTE, event: false },
					{ session: noEmail, first: HOUR_AGO + 4 * MINUTE, event: false },
				],
				events: [
					{
						session: paulGoogle,
						at: HOUR_AGO + MINUTE,
						properties: { something: "paul@google.com", has: "paul@google.com" },
					},
					{
						session: paulPaul,
						at: HOUR_AGO + 3 * MINUTE,
						properties: { something: "paul@paul.com", has: "paul@paul.com" },
					},
					// No `something`.
					{ session: noEmail, at: HOUR_AGO + 5 * MINUTE, properties: { has: "no something" } },
				],
			});
			expect(
				await ids({
					filters: [
						{ type: "event", key: "something", operator: "not_icontains", value: "paul.com" },
					],
				}),
			).toEqual(sorted([paulGoogle, noEmail]));
		});
	},
);
