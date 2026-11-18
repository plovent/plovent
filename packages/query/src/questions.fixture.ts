/**
 * Events made up for testing the question model, and the answers worked out
 * from them directly, in TypeScript, by the definitions API.md gives. The
 * tests run each builder's SQL through DuckDB over these events and require
 * the same answers.
 *
 * The events are chosen to be awkward:
 * - they span both October clock changes: Europe's on 25 October 2026 and
 *   New York's on 1 November;
 * - one event in six shares its millisecond with the one before, which is
 *   how funnels' same-instant steps are exercised;
 * - some anonymous visitors later identify, through `person_overrides`;
 * - property values are strings, numbers, numbers as strings, booleans, empty
 *   strings, JSON nulls, and missing.
 *
 * Seeded, so every run makes the same events.
 */

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Behaviour, CohortFilter, CohortNode, CohortPlan, Count } from "./cohorts.ts";
import type { ActionStep } from "./actions.ts";
import type { FilterNode, Property, PropertyFilter } from "./filters.ts";
import { cleanedPath } from "./property.ts";
import { PROMOTED_PROPERTIES } from "@plovent/schema";
import { versionOf } from "./semver.ts";
import { Zone } from "./zone.ts";

export interface FixtureEvent {
	event_id: string;
	event: string;
	timestamp: number;
	/** When it arrived: a second after `timestamp` unless given, as a test of an event dated ahead gives it. */
	ingested_at?: number;
	person_key: string;
	/** Its distinct id: `d-` and its person's key unless given. */
	distinct_id?: string;
	session_id: string | null;
	url: string | null;
	/** `$browser`, which ingest keeps in a column of its own: an empty string not kept. */
	browser: string | null;
	properties: Record<string, unknown>;
	person_properties: Record<string, unknown>;
	/** `propertyless` for an event of no person, as `$process_person_profile: false` makes one. */
	person_mode?: "full" | "propertyless";
	/** Its groups, by type name, as `$groups` sent them: none unless given. */
	groups?: Record<string, string>;
	/** What was clicked, as autocapture's chain: none unless given. */
	elements_chain?: string;
	/** When its person was first seen, as of the event: unknown unless given. */
	person_created_at?: number;
	/** How many events it stands for, its visitor sampled: 1 unless given (`weights.fixture.ts`). */
	sample_interval?: number;
}

/** A version of a group, as the groups table keeps it: the latest by key is the group now. */
export interface FixtureGroup {
	group_type: string;
	group_key: string;
	properties: Record<string, unknown>;
	created_at: number;
	version: number;
}

export interface FixturePerson {
	id: string;
	key: string;
	version: number;
	properties: Record<string, unknown>;
	is_deleted: boolean;
	created_at: number;
	is_identified: boolean;
	/** The hour of their latest event, or null for one never seen. */
	last_seen_at: number | null;
	/** When this version landed (`__ingest_ts`): a second after `created_at` unless said. */
	arrived_at?: number;
}

/** A version of a distinct id's home, as the `person_distinct_ids` table keeps it. */
export interface FixtureDistinctId {
	distinct_id: string;
	person_id: string;
	/** `person_id`'s key, which events carry: none unless said. */
	person_key?: string;
	version: number;
	/** When this version landed (`__ingest_ts`). */
	arrived_at: number;
}

export interface Fixture {
	events: FixtureEvent[];
	/** Anonymous key to identified key. */
	overrides: Map<string, string>;
	/** Each landed when its merge did: after every event its anonymous key was stamped on. */
	overrideRows: Array<{
		from_person_key: string;
		person_key: string;
		version: number;
		__ingest_ts: number;
	}>;
	persons: FixturePerson[];
	/** The groups table's rows: none unless given. */
	groups?: FixtureGroup[];
	/** The heatmaps table's rows, as ingest writes them: none unless given. */
	heatmaps?: FixtureHeatmap[];
	/** The `person_distinct_ids` table's rows: none unless given. */
	distinctIds?: FixtureDistinctId[];
}

/** A heatmap row: PostHog's columns, already divided by its scale factor. */
export interface FixtureHeatmap {
	session_id: string;
	distinct_id: string;
	timestamp: number;
	x: number;
	y: number;
	scale_factor: number;
	viewport_width: number;
	viewport_height: number;
	pointer_target_fixed: boolean;
	current_url: string;
	type: string;
	/** How many points it stands for, its visitor sampled: 1 unless given (`weights.fixture.ts`). */
	sample_interval?: number;
	/** The experiment arms it was taken in, as ingest writes them (`exposuresOf`): none unless given. */
	exposures?: string | null;
}

export const NAMES = ["$pageview", "click", "signup", "purchase", "$pageleave"] as const;
/** Versions, and texts that are none: a leading zero, two numbers, four, a capital `V`. */
const VERSIONS = [
	"1.2.3",
	"v1.10.0",
	" 2.0.0-beta.1 ",
	"0.9.12+build.7",
	"10.0.0",
	"1.2.3-rc.1",
	"1.3.0",
	"1.2",
	"01.2.3",
	"1.2.3.4",
	"V1.2.3",
	"0.0.3",
];

const BROWSERS = ["Chrome", "Safari", "Firefox", "Edge", "Brave", "Opera", "Vivaldi"];

export const FIXTURE_FROM = Date.parse("2026-10-20T00:00:00Z");
export const FIXTURE_TO = Date.parse("2026-11-06T00:00:00Z");

/** When an event landed in its table, on `__ingest_ts`: a second after it arrived. */
export function arrivalOf(event: Pick<FixtureEvent, "timestamp" | "ingested_at">): number {
	return (event.ingested_at ?? event.timestamp + 1000) + 1000;
}

/** mulberry32: small, fast, and the same everywhere. */
function random(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function hex(rand: () => number, length: number): string {
	let out = "";
	while (out.length < length) out += Math.floor(rand() * 16).toString(16);
	return out;
}

export function makeFixture(seed = 7, people = 70): Fixture {
	const rand = random(seed);
	const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
	const events: FixtureEvent[] = [];
	const overrides = new Map<string, string>();
	const overrideRows: Fixture["overrideRows"] = [];
	const persons: FixturePerson[] = [];

	for (let p = 0; p < people; p++) {
		const key = hex(rand, 16);
		const anonymous = rand() < 0.3 ? hex(rand, 16) : null;
		// Two versions: the older points somewhere else, the newer wins. When
		// they landed is known once the events are: see below.
		const merged = anonymous
			? [
					{ from_person_key: anonymous, person_key: hex(rand, 16), version: 1, __ingest_ts: 0 },
					{ from_person_key: anonymous, person_key: key, version: 2, __ingest_ts: 0 },
				]
			: [];
		if (anonymous) overrides.set(anonymous, key);
		const plan = pick(["free", "pro", "team"]);
		const id = `person-${p}`;
		// Not from `rand`, so the events stay as they were: some people share a
		// creation hour, and one in seven was never seen.
		const created_at = FIXTURE_FROM - 30 * 86_400_000 + Math.floor(p / 2) * 3_600_000;
		const last_seen_at = p % 7 === 3 ? null : FIXTURE_FROM + (p % 5) * 86_400_000;
		persons.push({
			id,
			key,
			version: 1,
			properties: { plan: "free", email: `u${p}@ex.com` },
			is_deleted: false,
			created_at,
			is_identified: false,
			last_seen_at: null,
		});
		persons.push({
			id,
			key,
			version: 2,
			properties: {
				plan,
				email: `u${p}@ex.com`,
				seats: Math.floor(rand() * 10),
				...(p % 3 === 0 ? { name: `Person ${p}` } : {}),
			},
			is_deleted: p % 17 === 0,
			created_at,
			is_identified: true,
			last_seen_at,
		});

		const count = 5 + Math.floor(rand() * 60);
		let at = FIXTURE_FROM - 3 * 86_400_000 + Math.floor(rand() * 20 * 86_400_000);
		const browser = rand() < 0.15 ? null : pick(BROWSERS);
		let session = hex(rand, 8);
		for (let i = 0; i < count; i++) {
			// One in six shares the millisecond before it.
			if (i === 0 || rand() >= 1 / 6) at += Math.floor(rand() * rand() * 30 * 3_600_000);
			if (rand() < 0.2) session = hex(rand, 8);
			const properties: Record<string, unknown> = {};
			// As sent: null, empty, a name, or not at all. Ingest moves it into
			// `browser`, keeping a name.
			let sent: unknown;
			const roll = rand();
			if (roll < 0.1) sent = null;
			else if (roll < 0.15) sent = "";
			else if (roll < 0.95 && browser) sent = rand() < 0.1 ? pick(BROWSERS) : browser;
			// And the same in the JSON, as a property of the app's own: a null and
			// an empty string kept as they were sent.
			if (sent !== undefined) properties.client = sent;
			const price = rand();
			if (price < 0.3) properties.price = Math.round(rand() * 1000) / 10;
			else if (price < 0.4) properties.price = String(Math.round(rand() * 100));
			else if (price < 0.45) properties.price = "free";
			else if (price < 0.5) properties.price = true;
			if (rand() < 0.3) properties.paid = rand() < 0.5;
			if (rand() < 0.2) {
				properties.signed_up_at =
					rand() < 0.5
						? new Date(at - Math.floor(rand() * 10 * 86_400_000)).toISOString()
						: Math.floor((at - Math.floor(rand() * 10 * 86_400_000)) / 1000);
			}
			if (rand() < 0.1) properties.note = pick(["50%_off", "Hello World", "hello", "HELLO there"]);
			// Not from `rand`, as groups are not: an app's version, now and then one
			// PostHog's semver operators read as none.
			if ((p + i) % 4 === 1) properties.app_version = VERSIONS[(p * 3 + i) % VERSIONS.length];
			events.push({
				event_id:
					rand() < 0.03 && events.length > 0
						? (events.at(-1) as FixtureEvent).event_id
						: hex(rand, 32),
				event: pick(NAMES),
				timestamp: at,
				person_key: anonymous && i < count / 3 ? anonymous : key,
				session_id: rand() < 0.1 ? null : rand() < 0.05 ? "" : session,
				url: rand() < 0.2 ? null : `https://ex.com/${pick(["pricing", "docs", "", "blog/post"])}`,
				browser: typeof sent === "string" && sent !== "" ? sent : null,
				properties,
				person_properties:
					rand() < 0.1 ? {} : { plan: rand() < 0.8 ? plan : "free", email: `u${p}@ex.com` },
				// Not from `rand`, so the rest stays as it was: a person's company, now and then
				// another's or an empty key, and for some a team; one in eight in none.
				groups:
					p % 8 === 7
						? {}
						: {
								company: i % 13 === 12 ? "" : `c${(p + (i % 11 === 5 ? 1 : 0)) % 5}`,
								...(p % 3 === 0 ? { team: `t${p % 4}` } : {}),
							},
			});
		}
		// The merge, as ingest has it: after the last event stamped with the
		// anonymous key arrived, which is why every later one carries the person's
		// own. The older version an hour before.
		if (anonymous) {
			const stamped = events.filter((event) => event.person_key === anonymous);
			const last = Math.max(...stamped.map((event) => arrivalOf(event)));
			const [older, newer] = merged as [
				Fixture["overrideRows"][number],
				Fixture["overrideRows"][number],
			];
			overrideRows.push(
				{ ...older, __ingest_ts: last + 1000 - 3_600_000 },
				{ ...newer, __ingest_ts: last + 1000 },
			);
		}
	}
	events.sort((a, b) => a.timestamp - b.timestamp);
	return { events, overrides, overrideRows, persons, groups: groupsOf(events) };
}

const DAY_MS = 86_400_000;

/**
 * The groups the made-up events are in: companies `c0` to `c3` and teams
 * `t0` to `t2`, each made by its first event's time, as a group is often
 * identified then — `c1`, `c2` and `t1` at that very instant, the rest well
 * before. `c1` changed its industry, so its latest version is the group now;
 * `c4` and `t3` have no row.
 */
function groupsOf(events: readonly FixtureEvent[]): FixtureGroup[] {
	const first = new Map<string, number>();
	for (const e of events) {
		for (const [type, key] of Object.entries(e.groups ?? {})) {
			const id = `${type}:${key}`;
			first.set(id, Math.min(first.get(id) ?? Number.POSITIVE_INFINITY, e.timestamp));
		}
	}
	const made = (type: string, key: string, before: number) =>
		(first.get(`${type}:${key}`) ?? FIXTURE_FROM) - before * DAY_MS;
	const row = (
		type: string,
		key: string,
		before: number,
		properties: Record<string, unknown>,
		version = 1,
	): FixtureGroup => ({
		group_type: type,
		group_key: key,
		properties,
		created_at: made(type, key, before),
		version,
	});
	return [
		row("company", "c0", 40, { industry: "finance", seats: 40 }),
		row("company", "c1", 0, { industry: "retail", seats: 5 }),
		row("company", "c1", 0, { industry: "technology", seats: 7 }, 2),
		row("company", "c2", 0, { industry: "technology" }),
		row("company", "c3", 1, { industry: "finance", seats: 12 }),
		row("team", "t0", 5, { size: "small" }),
		row("team", "t1", 0, { size: "large" }),
		row("team", "t2", 3, {}),
	];
}

/** The project whose rows share every fixture's tables with the project a test asks about. */
export const OTHER_PROJECT = "other";

/** A person key of the other project's own, which no event of the fixture's carries. */
export const otherKey = (key: string) => `other-${key}`;

/**
 * Another project's rows, colliding with the fixture's wherever a key can:
 * every event again, at its time, with its name, person, distinct id,
 * session and groups; and again for a person of the other project's own;
 * each anonymous key merged into another person; each person, distinct id
 * and group a newer version with other values, made long before; each
 * heatmap point again.
 * What a read that forgot its project would count: so every suite over the
 * fixture checks, with its own answers, that each read keeps to its project.
 */
export function collidingFixture(fixture: Fixture): Fixture {
	const leaked = (properties: Record<string, unknown>) => ({
		...Object.fromEntries(Object.keys(properties).map((key) => [key, "leaked"])),
		leaked: true,
	});
	return {
		events: fixture.events.flatMap((e) => [
			{ ...e, event_id: `other-${e.event_id}` },
			{ ...e, event_id: `other-own-${e.event_id}`, person_key: otherKey(e.person_key) },
		]),
		overrides: new Map(
			[...fixture.overrides].map(([anonymous, person]) => [anonymous, otherKey(person)]),
		),
		overrideRows: fixture.overrideRows.map((row) => ({
			...row,
			person_key: otherKey(row.person_key),
			version: row.version + 10,
		})),
		persons: fixture.persons.map((person) => ({
			...person,
			version: person.version + 10,
			properties: leaked(person.properties),
			is_deleted: false,
			is_identified: !person.is_identified,
			created_at: person.created_at - 400 * DAY_MS,
		})),
		groups: (fixture.groups ?? []).map((group) => ({
			...group,
			version: group.version + 10,
			properties: leaked(group.properties),
			created_at: group.created_at - 400 * DAY_MS,
		})),
		heatmaps: [...(fixture.heatmaps ?? [])],
		distinctIds: (fixture.distinctIds ?? []).map((d) => ({
			...d,
			person_id: `other-${d.person_id}`,
			...(d.person_key === undefined ? {} : { person_key: otherKey(d.person_key) }),
			version: d.version + 10,
		})),
	};
}

/**
 * Writes the fixture as the Parquet tables `LOCAL_CATALOG` names, every row
 * the project `project`'s, `test` unless said; and beside them another
 * project's, colliding with them (`collidingFixture`), as projects share a
 * deployment's tables.
 */
export function writeFixture(
	fixture: Fixture,
	dir: string,
	project = "test",
): Record<string, string> {
	const iso = (at: number) => new Date(at).toISOString().replace("T", " ").replace("Z", "");
	const projects: Array<[string, Fixture]> = [
		[project, fixture],
		[project === OTHER_PROJECT ? `${OTHER_PROJECT}-2` : OTHER_PROJECT, collidingFixture(fixture)],
	];
	const write = (name: string, rows: (id: string, fixture: Fixture) => unknown[]) =>
		writeFileSync(
			join(dir, name),
			projects
				.flatMap(([id, one]) => rows(id, one))
				.map((row) => JSON.stringify(row))
				.join("\n"),
		);
	write("events.jsonl", (id, one) =>
		one.events.map((e) => ({
			event_id: e.event_id,
			project_id: id,
			event: e.event,
			timestamp: iso(e.timestamp),
			ingested_at: iso(e.ingested_at ?? e.timestamp + 1000),
			__ingest_ts: iso(arrivalOf(e)),
			person_key: e.person_key,
			distinct_id: e.distinct_id ?? null,
			session_id: e.session_id,
			url: e.url,
			browser: e.browser,
			properties: JSON.stringify(e.properties),
			person_properties: JSON.stringify(e.person_properties),
			person_mode: e.person_mode ?? "full",
			groups: JSON.stringify(e.groups ?? {}),
			elements_chain: e.elements_chain ?? null,
			person_created_at: e.person_created_at === undefined ? null : iso(e.person_created_at),
			sample_interval: e.sample_interval ?? null,
		})),
	);
	write("overrides.jsonl", (id, one) =>
		one.overrideRows.map((row) => ({ ...row, project_id: id, __ingest_ts: iso(row.__ingest_ts) })),
	);
	write("persons.jsonl", (id, one) =>
		one.persons.map(({ arrived_at, ...p }) => ({
			...p,
			project_id: id,
			properties: JSON.stringify(p.properties),
			created_at: iso(p.created_at),
			last_seen_at: p.last_seen_at === null ? null : iso(p.last_seen_at),
			__ingest_ts: iso(arrived_at ?? p.created_at + 1000),
		})),
	);
	write("person_distinct_ids.jsonl", (id, one) =>
		(one.distinctIds ?? []).map((d) => ({
			...d,
			project_id: id,
			arrived_at: undefined,
			__ingest_ts: iso(d.arrived_at),
		})),
	);
	write("groups.jsonl", (id, one) =>
		(one.groups ?? []).map((g) => ({
			...g,
			project_id: id,
			properties: JSON.stringify(g.properties),
			created_at: iso(g.created_at),
		})),
	);
	write("heatmaps.jsonl", (id, one) =>
		(one.heatmaps ?? []).map((h) => ({
			...h,
			project_id: id,
			timestamp: iso(h.timestamp),
			__ingest_ts: iso(h.timestamp + 1000),
			sample_interval: h.sample_interval ?? null,
			exposures: h.exposures ?? null,
		})),
	);
	const tables = {
		heatmaps: join(dir, "heatmaps.parquet"),
		groups: join(dir, "groups.parquet"),
		events: join(dir, "events.parquet"),
		person_overrides: join(dir, "person_overrides.parquet"),
		persons: join(dir, "persons.parquet"),
		person_distinct_ids: join(dir, "person_distinct_ids.parquet"),
		person_event_daily: join(dir, "rollup.parquet"),
		event_counts_15m: join(dir, "counts.parquet"),
		person_event_first: join(dir, "firsts.parquet"),
	};
	execFileSync("duckdb", [
		"-c",
		`COPY (SELECT event_id, project_id, event, CAST(timestamp AS TIMESTAMP) AS timestamp,
		              CAST(ingested_at AS TIMESTAMP) AS ingested_at, CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts,
		              person_key, coalesce(distinct_id, 'd-' || person_key) AS distinct_id, 'p-' || person_key AS person_id,
		              person_mode, elements_chain, CAST(person_created_at AS TIMESTAMP) AS person_created_at, session_id,
		              coalesce(url, json_extract_string(properties, '$."$current_url"')) AS url,
		              json_extract_string(properties, '$."$referrer"') AS referrer, json_extract_string(properties, '$."$window_id"') AS window_id,
		              json_extract_string(properties, '$."$lib"') AS lib, json_extract_string(properties, '$."$lib_version"') AS lib_version,
		              CAST(NULL AS VARCHAR) AS decision_id, json_extract_string(properties, '$."$geoip_country_code"') AS country,
		              json_extract_string(properties, '$."$geoip_subdivision_1_name"') AS region, json_extract_string(properties, '$."$geoip_city_name"') AS city,
		              coalesce(browser, json_extract_string(properties, '$."$browser"')) AS browser, json_extract_string(properties, '$."$os"') AS os,
		              json_extract_string(properties, '$."$device_type"') AS device_type, json_extract_string(properties, '$."$host"') AS host,
		              json_extract_string(properties, '$."$pathname"') AS pathname, json_extract_string(properties, '$."$referring_domain"') AS referring_domain,
		              json_extract_string(properties, '$."utm_source"') AS utm_source, json_extract_string(properties, '$."utm_medium"') AS utm_medium,
		              json_extract_string(properties, '$."utm_campaign"') AS utm_campaign, json_extract_string(properties, '$."utm_term"') AS utm_term,
		              json_extract_string(properties, '$."utm_content"') AS utm_content, properties, person_properties,
		              groups, sample_interval
		       FROM read_json('${join(dir, "events.jsonl")}', format = 'newline_delimited',
		            columns = {event_id: 'VARCHAR', project_id: 'VARCHAR', event: 'VARCHAR', timestamp: 'VARCHAR',
		                       ingested_at: 'VARCHAR', __ingest_ts: 'VARCHAR', person_key: 'VARCHAR', distinct_id: 'VARCHAR',
		                       session_id: 'VARCHAR', url: 'VARCHAR', browser: 'VARCHAR', properties: 'VARCHAR',
		                       person_properties: 'VARCHAR', person_mode: 'VARCHAR', groups: 'VARCHAR',
		                       elements_chain: 'VARCHAR', person_created_at: 'VARCHAR', sample_interval: 'INTEGER'}))
		 TO '${tables.events}' (FORMAT PARQUET);
		 COPY (SELECT project_id, session_id, distinct_id, CAST(timestamp AS TIMESTAMP) AS timestamp,
		              x, y, scale_factor, viewport_width, viewport_height, pointer_target_fixed, current_url, type,
		              sample_interval, exposures, CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts
		       FROM read_json('${join(dir, "heatmaps.jsonl")}', format = 'newline_delimited',
		            columns = {project_id: 'VARCHAR', session_id: 'VARCHAR', distinct_id: 'VARCHAR', timestamp: 'VARCHAR', x: 'INTEGER',
		                       y: 'INTEGER', scale_factor: 'INTEGER', viewport_width: 'INTEGER',
		                       viewport_height: 'INTEGER', pointer_target_fixed: 'BOOLEAN', current_url: 'VARCHAR',
		                       type: 'VARCHAR', sample_interval: 'INTEGER', exposures: 'VARCHAR', __ingest_ts: 'VARCHAR'}))
		 TO '${tables.heatmaps}' (FORMAT PARQUET);
		 COPY (SELECT project_id, group_type, group_key, properties,
		              CAST(created_at AS TIMESTAMP) AS created_at, version
		       FROM read_json('${join(dir, "groups.jsonl")}', format = 'newline_delimited',
		            columns = {project_id: 'VARCHAR', group_type: 'VARCHAR', group_key: 'VARCHAR', properties: 'VARCHAR',
		                       created_at: 'VARCHAR', version: 'BIGINT'}))
		 TO '${tables.groups}' (FORMAT PARQUET);
		 COPY (SELECT project_id, from_person_key, person_key, version, CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts,
		              'p-' || person_key AS person_id, 'p-' || from_person_key AS from_person_id
		       FROM read_json('${join(dir, "overrides.jsonl")}', format = 'newline_delimited',
		            columns = {project_id: 'VARCHAR', from_person_key: 'VARCHAR', person_key: 'VARCHAR', version: 'BIGINT',
		                       __ingest_ts: 'VARCHAR'}))
		 TO '${tables.person_overrides}' (FORMAT PARQUET);
		 COPY (SELECT project_id, id, key, version, properties, is_deleted, CAST(created_at AS TIMESTAMP) AS created_at,
		              is_identified, CAST(last_seen_at AS TIMESTAMP) AS last_seen_at,
		              CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts
		       FROM read_json('${join(dir, "persons.jsonl")}', format = 'newline_delimited',
		            columns = {project_id: 'VARCHAR', id: 'VARCHAR', key: 'VARCHAR', version: 'BIGINT', properties: 'VARCHAR', is_deleted: 'BOOLEAN',
		                       created_at: 'VARCHAR', is_identified: 'BOOLEAN', last_seen_at: 'VARCHAR',
		                       __ingest_ts: 'VARCHAR'}))
		 TO '${tables.persons}' (FORMAT PARQUET);
		 COPY (SELECT project_id, distinct_id, person_id, person_key, version,
		              CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts
		       FROM read_json('${join(dir, "person_distinct_ids.jsonl")}', format = 'newline_delimited',
		            columns = {project_id: 'VARCHAR', distinct_id: 'VARCHAR', person_id: 'VARCHAR', person_key: 'VARCHAR', version: 'BIGINT', __ingest_ts: 'VARCHAR'}))
		 TO '${tables.person_distinct_ids}' (FORMAT PARQUET);
		 COPY (SELECT project_id, date_trunc('day', timestamp) AS day, person_key, event,
		              sum(coalesce(sample_interval, 1)) AS events, min(timestamp) AS first_ts, max(timestamp) AS last_ts,
		              date_trunc('hour', ingested_at) AS slice,
		              date_trunc('hour', ingested_at) + INTERVAL '1 hour' AS __ingest_ts,
		              min(sample_interval) AS sample_interval
		       FROM read_parquet('${tables.events}')
		       -- One dated past the hour it arrived in is a row of its own (ROLLUP_SCHEMA).
		       GROUP BY 1, 2, 3, 4, 8, 9,
		                CASE WHEN timestamp >= date_trunc('hour', ingested_at) + INTERVAL '1 hour' THEN timestamp END)
		 TO '${tables.person_event_daily}' (FORMAT PARQUET);
		 COPY (SELECT project_id, time_bucket(INTERVAL '15 minutes', timestamp) AS bucket, event,
		              sum(coalesce(sample_interval, 1)) AS events, date_trunc('hour', ingested_at) AS slice,
		              date_trunc('hour', ingested_at) + INTERVAL '75 minutes' AS __ingest_ts
		       FROM read_parquet('${tables.events}') GROUP BY ALL)
		 TO '${tables.event_counts_15m}' (FORMAT PARQUET);
		 COPY (SELECT * EXCLUDE (m, r) FROM (
		          SELECT *, min(timestamp) OVER (PARTITION BY project_id, person_key, event) AS m,
		                 row_number() OVER (PARTITION BY project_id, person_key, event ORDER BY timestamp, event_id) AS r
		          FROM read_parquet('${tables.events}'))
		       -- Each pair's first events, ties and all; and its second, as a row a
		       -- first that arrived late superseded: readers must look past it.
		       WHERE timestamp = m OR r = 2)
		 TO '${tables.person_event_first}' (FORMAT PARQUET);`,
	]);
	return tables;
}

// ---------------------------------------------------------------------------
// The definitions, worked directly.

/** The person an event belongs to now. */
export function personOf(fixture: Fixture, event: FixtureEvent): string {
	return fixture.overrides.get(event.person_key) ?? event.person_key;
}

/** An event's key in a group type: null for none, or an empty one. */
export function groupKeyOf(event: FixtureEvent, type: string): string | null {
	const key = event.groups?.[type];
	return key === undefined || key === "" ? null : key;
}

/** The groups as they are now: each type's latest version of each key. */
export function groupsNow(fixture: Fixture): Map<string, Map<string, FixtureGroup>> {
	const out = new Map<string, Map<string, FixtureGroup>>();
	for (const group of fixture.groups ?? []) {
		const byKey = out.get(group.group_type) ?? new Map<string, FixtureGroup>();
		out.set(group.group_type, byKey);
		const known = byKey.get(group.group_key);
		if (!known || group.version > known.version) byKey.set(group.group_key, group);
	}
	return out;
}

/** People as they are now: latest version, not deleted, by key. */
export function personsNow(fixture: Fixture): Map<string, Record<string, unknown>> {
	const latest = new Map<string, FixturePerson>();
	for (const person of fixture.persons) {
		const known = latest.get(person.id);
		if (!known || person.version > known.version) latest.set(person.id, person);
	}
	const out = new Map<string, Record<string, unknown>>();
	for (const person of latest.values()) {
		if (!person.is_deleted) out.set(person.key, person.properties);
	}
	return out;
}

/** A JSON value's text, as the engines give it: null for missing or null. */
function textOf(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return JSON.stringify(value);
}

export interface Reading {
	fixture: Fixture;
	current: boolean;
	now: Map<string, Record<string, unknown>>;
	/** A cohort filter's people, by key: worked out by the test that asks one. */
	cohort?: (filter: CohortFilter) => Set<string>;
}

/** The promoted columns `writeFixture` fills from each event's properties. */
const FILLED = new Set([
	"referrer",
	"lib",
	"lib_version",
	"os",
	"device_type",
	"host",
	"pathname",
	"referring_domain",
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"window_id",
]);

export function propertyValue(
	read: Reading,
	property: Property,
	event: FixtureEvent,
): string | null {
	if (property.type === "group") {
		// The event's group of the type, as the group is now; a key with no row has no properties.
		const key = groupKeyOf(event, property.group_type ?? "");
		const group =
			key === null
				? undefined
				: groupsNow(read.fixture)
						.get(property.group_type ?? "")
						?.get(key);
		if (!group) return null;
		if (property.key === "$group_key") return group.group_key;
		return textOf(group.properties[property.key]);
	}
	if (property.type === "event") {
		const column = Object.hasOwn(PROMOTED_PROPERTIES, property.key)
			? PROMOTED_PROPERTIES[property.key]
			: undefined;
		if (column === "url") return event.url ?? textOf(event.properties.$current_url);
		if (column === "session_id") return event.session_id;
		if (column === "browser") return event.browser;
		// The other promoted columns are filled from the event's properties, as ingest fills them.
		if (column && !FILLED.has(column)) return null;
		return textOf(event.properties[property.key]);
	}
	if (read.current) {
		return textOf(read.now.get(personOf(read.fixture, event))?.[property.key]);
	}
	return textOf(event.person_properties[property.key]);
}

function toNumber(text: string | null): number | null {
	if (text === null || text.trim() === "") return null;
	const n = Number(text);
	return Number.isFinite(n) ? n : null;
}

function toTime(text: string | null): number | null {
	if (text === null) return null;
	const n = toNumber(text);
	if (n !== null) return Math.round(n * 1000);
	const at = Date.parse(text);
	return Number.isNaN(at) ? null : at;
}

export function one(read: Reading, filter: PropertyFilter, event: FixtureEvent): boolean {
	const x = propertyValue(read, filter, event);
	const lower = x?.toLowerCase() ?? null;
	const values = "value" in filter ? (filter.value as string[]) : [];
	const anyFolded = (test: (x: string, value: string) => boolean) =>
		lower !== null && values.some((value) => test(lower, value.toLowerCase()));
	const anyMatch = () => x !== null && values.some((value) => new RegExp(value, "s").test(x));
	// A version's numbers, compared in order.
	const version = x === null ? null : versionOf(x);
	const order = (b: readonly string[]) => {
		for (let i = 0; i < 3; i++) {
			const d = BigInt((version as string[])[i] as string) - BigInt(b[i] as string);
			if (d !== 0n) return d > 0n ? 1 : -1;
		}
		return 0;
	};
	switch (filter.operator) {
		case "exact":
			return x !== null && filter.value.includes(x);
		case "is_not":
			return x === null || !filter.value.includes(x);
		case "icontains":
			return anyFolded((x, v) => x.includes(v));
		case "not_icontains":
			return !anyFolded((x, v) => x.includes(v));
		case "starts_with":
			return anyFolded((x, v) => x.startsWith(v));
		case "not_starts_with":
			return !anyFolded((x, v) => x.startsWith(v));
		case "ends_with":
			return anyFolded((x, v) => x.endsWith(v));
		case "not_ends_with":
			return !anyFolded((x, v) => x.endsWith(v));
		case "regex":
			return anyMatch();
		case "not_regex":
			return !anyMatch();
		case "semver_eq":
			return version !== null && order(filter.value) === 0;
		case "semver_neq":
			return version !== null && order(filter.value) !== 0;
		case "semver_gt":
			return version !== null && order(filter.value) > 0;
		case "semver_gte":
			return version !== null && order(filter.value) >= 0;
		case "semver_lt":
			return version !== null && order(filter.value) < 0;
		case "semver_lte":
			return version !== null && order(filter.value) <= 0;
		case "semver_tilde":
		case "semver_caret":
		case "semver_wildcard":
			return version !== null && order(filter.value[0]) >= 0 && order(filter.value[1]) < 0;
		case "gt":
		case "gte":
		case "lt":
		case "lte": {
			const n = toNumber(x);
			if (n === null) return false;
			const v = filter.value;
			return filter.operator === "gt"
				? n > v
				: filter.operator === "gte"
					? n >= v
					: filter.operator === "lt"
						? n < v
						: n <= v;
		}
		case "between": {
			const n = toNumber(x);
			return n !== null && n >= filter.value[0] && n <= filter.value[1];
		}
		case "not_between": {
			const n = toNumber(x);
			return n === null || n < filter.value[0] || n > filter.value[1];
		}
		case "is_set":
			return x !== null;
		case "is_not_set":
			return x === null;
		case "is_cleaned_path_exact":
			return (
				x !== null && cleanedPath(x, filter.cleaning) === cleanedPath(filter.value, filter.cleaning)
			);
		case "is_date_before":
		case "is_date_after":
		case "is_date_exact": {
			const at = toTime(x);
			if (at === null) return false;
			if (filter.operator === "is_date_before") return at < filter.value;
			if (filter.operator === "is_date_after") return at >= filter.value + 1000;
			return at >= filter.value && at < filter.value + 1000;
		}
	}
}

export function matches(read: Reading, node: FilterNode | undefined, event: FixtureEvent): boolean {
	if (!node) return true;
	if ("any" in node) return node.any.some((child) => matches(read, child, event));
	if ("all" in node) return node.all.every((child) => matches(read, child, event));
	if (node.type === "cohort") {
		const people = read.cohort ? read.cohort(node) : cohortMembers(read.fixture, node.plan);
		return people.has(personOf(read.fixture, event)) !== node.not_in;
	}
	if (node.type === "action") {
		const { steps } = node.action;
		return steps.length === 0 || steps.some((step) => stepMatches(read, step, event));
	}
	if (node.type === "sql") throw new Error("The fixture reads no SQL");
	return one(read, node, event);
}

/**
 * An action's step, as PostHog's `steps_to_expr` means it: its event, the
 * page's URL, its filters. The fixture's events click nothing, so a step
 * naming the element clicked is not modelled.
 */
function stepMatches(read: Reading, step: ActionStep, event: FixtureEvent): boolean {
	if (step.event && event.event !== step.event) return false;
	if (
		step.event === "$autocapture" &&
		(step.selector || step.tag_name != null || step.href != null || step.text != null)
	)
		throw new Error("The fixture's events click nothing");
	if (step.url) {
		const url = propertyValue(read, { type: "event", key: "$current_url" }, event);
		if (url === null) return false;
		const matching = step.url_matching ?? "contains";
		// LIKE's `%` and `_` are wildcards in what it contains.
		const like = (pattern: string) =>
			new RegExp(
				`^.*${[...pattern].map((c) => (c === "%" ? ".*" : c === "_" ? "." : c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("")}.*$`,
				"s",
			);
		if (
			matching === "exact"
				? url !== step.url
				: matching === "regex"
					? !new RegExp(step.url, "s").test(url)
					: !like(step.url).test(url)
		)
			return false;
	}
	return matches(read, step.properties, event);
}

/** Who is in a cohort, worked out from the fixture as the SQL means it. */
export function cohortMembers(fixture: Fixture, plan: CohortPlan): Set<string> {
	const now = personsNow(fixture);
	const read: Reading = { fixture, current: true, now };
	if ("static" in plan) {
		const listed = new Set(plan.static);
		const merged = new Set(plan.static.map((key) => fixture.overrides.get(key)).filter(Boolean));
		return new Set([...now.keys()].filter((key) => listed.has(key) || merged.has(key)));
	}
	const events = fixture.events;
	const eventsOf = (name: string | null, filters?: FilterNode) =>
		events.filter(
			(e) =>
				(name === null || e.event === name) &&
				(!filters || matches({ fixture, current: false, now }, filters, e)),
		);
	const within = (e: FixtureEvent, w: { from: Date; to: Date }) =>
		e.timestamp >= w.from.getTime() && e.timestamp < w.to.getTime();
	const compare = (n: number, count: Count) =>
		count.operator === "gt"
			? n > count.value
			: count.operator === "gte"
				? n >= count.value
				: count.operator === "lt"
					? n < count.value
					: count.operator === "lte"
						? n <= count.value
						: n === count.value;
	const tally = (list: FixtureEvent[]) => {
		const counts = new Map<string, number>();
		for (const e of list)
			counts.set(personOf(fixture, e), (counts.get(personOf(fixture, e)) ?? 0) + 1);
		return counts;
	};
	const behaved = (b: Behaviour): Set<string> => {
		switch (b.kind) {
			case "performed": {
				const inWindow = (e: FixtureEvent) =>
					within(e, b.window) && (!b.after || e.timestamp > b.window.from.getTime());
				const counts = tally(eventsOf(b.event, b.filters).filter(inWindow));
				return new Set(
					[...counts].filter(([, n]) => !b.count || compare(n, b.count)).map(([key]) => key),
				);
			}
			case "first_time": {
				const first = new Map<string, number>();
				for (const e of eventsOf(b.event, b.filters)) {
					const key = personOf(fixture, e);
					first.set(key, Math.min(first.get(key) ?? Number.POSITIVE_INFINITY, e.timestamp));
				}
				return new Set(
					[...first]
						.filter(([, t]) => t >= b.window.from.getTime() && t < b.window.to.getTime())
						.map(([key]) => key),
				);
			}
			case "sequence": {
				const out = new Set<string>();
				const until = b.window.to.getTime() + b.within_seconds * 1000;
				const then = eventsOf(b.next, b.next_filters).filter(
					(e) => e.timestamp >= b.window.from.getTime() && e.timestamp < until,
				);
				for (const a of eventsOf(b.event, b.filters).filter((e) => within(e, b.window))) {
					const key = personOf(fixture, a);
					if (
						then.some(
							(z) =>
								personOf(fixture, z) === key &&
								z.timestamp > a.timestamp &&
								z.timestamp <= a.timestamp + b.within_seconds * 1000,
						)
					)
						out.add(key);
				}
				return out;
			}
			case "stopped": {
				const full = tally(eventsOf(b.event, b.filters).filter((e) => within(e, b.window)));
				const recent = tally(eventsOf(b.event, b.filters).filter((e) => within(e, b.recent)));
				return new Set([...full.keys()].filter((key) => !recent.has(key)));
			}
			case "restarted": {
				const out = new Set<string>();
				for (const key of new Set(eventsOf(b.event, b.filters).map((e) => personOf(fixture, e)))) {
					const mine = eventsOf(b.event, b.filters).filter((e) => personOf(fixture, e) === key);
					const first = Math.min(...mine.map((e) => e.timestamp));
					if (
						mine.some((e) => within(e, b.recent)) &&
						first < b.recent.from.getTime() &&
						!mine.some((e) => within(e, b.before))
					)
						out.add(key);
				}
				return out;
			}
			case "regularly": {
				const periods = new Map<string, number>();
				for (const period of b.periods) {
					const counts = tally(eventsOf(b.event, b.filters).filter((e) => within(e, period)));
					for (const [key, n] of counts) {
						if (compare(n, b.count)) periods.set(key, (periods.get(key) ?? 0) + 1);
					}
				}
				return new Set([...periods].filter(([, n]) => n >= b.min_periods).map(([key]) => key));
			}
		}
	};
	const holds = (node: CohortNode, key: string): boolean => {
		if ("any" in node) return node.any.some((child) => holds(child, key));
		if ("all" in node) return node.all.every((child) => holds(child, key));
		if ("person" in node) {
			const fake = { person_key: key } as FixtureEvent;
			return one(read, node.person, fake) !== node.negated;
		}
		const inside =
			"cohort" in node
				? cohortMembers(fixture, node.cohort).has(key)
				: behaved(node.behaviour).has(key);
		const outside = ("cohort" in node && node.not_in) !== node.negated;
		return inside !== outside;
	};
	// Who did it, whether the persons table holds them or not.
	if ("behaved" in plan) return behaved(plan.behaved);
	return new Set([...now.keys()].filter((key) => holds(plan.conditions, key)));
}

/** DuckDB's `quantile_cont`: linear between the two nearest ranks. */
export function quantile(values: number[], fraction: number): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const at = fraction * (sorted.length - 1);
	const low = Math.floor(at);
	const high = Math.ceil(at);
	const lowValue = sorted[low] as number;
	return lowValue + ((sorted[high] as number) - lowValue) * (at - low);
}

export { Zone };
