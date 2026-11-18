/**
 * Fixtures made by hand, a few events at a time, as PostHog's tests make
 * theirs: for the web analytics tests, and any other that needs one.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROMOTED_PROPERTIES } from "@plovent/schema";
import { DuckDbEngine } from "./duckdb.ts";
import type { FusionTable } from "./engines.fixture.ts";
import {
	collidingFixture,
	type Fixture,
	type FixtureHeatmap,
	OTHER_PROJECT,
	writeFixture,
} from "./questions.fixture.ts";

export interface Made {
	person: string;
	/** Its distinct id: `d-` and its person unless given. */
	distinct_id?: string;
	event: string;
	/** `YYYY-MM-DD`, or with a time, in UTC. */
	at: string;
	session?: string | null;
	properties?: Record<string, unknown>;
	person_properties?: Record<string, unknown>;
	/** An id of its own, to store an event twice. */
	id?: string;
	/** Its groups, by type name, as `$groups` sent them. */
	groups?: Record<string, string>;
	/** What was clicked, as autocapture's chain. */
	elements_chain?: string;
	/** When its person was first seen, as of the event: `YYYY-MM-DD`, or with a time, in UTC. */
	person_created_at?: string;
	/** The rate its visitor was kept at, one in this many (API.md §3.10): none for 1. */
	sample_interval?: number;
}

/** A group's version as the groups table keeps it, by hand: made at `at`, version 1 unless said. */
export interface MadeGroup {
	type: string;
	key: string;
	properties?: Record<string, unknown>;
	/** `YYYY-MM-DD`, or with a time, in UTC. */
	at: string;
	version?: number;
}

/** A person as the persons table keeps one, by hand: `key` is what events' `person` names. */
export interface MadePerson {
	key: string;
	/** Its id: the key unless said. */
	id?: string;
	properties?: Record<string, unknown>;
	/** `YYYY-MM-DD`, or with a time, in UTC: 2020-01-01 unless said. */
	at?: string;
}

/** A UUIDv7 session id, sortable by `n`: what PostHog's tests make with `uuid7`. */
export function sessionId(n: number, at = "2023-12-01"): string {
	const ms = Date.parse(`${at.slice(0, 10)}T00:00:00Z`) + n;
	const hex = ms.toString(16).padStart(12, "0");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-${n.toString(16).padStart(12, "0")}`;
}

function instant(at: string): number {
	const text =
		at.length === 10 ? `${at}T00:00:00Z` : `${at.replace(" ", "T")}${at.endsWith("Z") ? "" : "Z"}`;
	return Date.parse(text);
}

/** A heatmap row as ingest writes it, by hand: `at` as an event's, the rest PostHog's columns. */
export interface MadeHeatmap extends Omit<FixtureHeatmap, "timestamp"> {
	/** `YYYY-MM-DD`, or with a time, in UTC. */
	at: string;
}

export function madeFixture(
	events: Made[],
	groups: MadeGroup[] = [],
	persons: MadePerson[] = [],
	heatmaps: MadeHeatmap[] = [],
): Fixture {
	return {
		heatmaps: heatmaps.map(({ at, ...row }) => ({ ...row, timestamp: instant(at) })),
		groups: groups.map((group) => ({
			group_type: group.type,
			group_key: group.key,
			properties: group.properties ?? {},
			created_at: instant(group.at),
			version: group.version ?? 1,
		})),
		events: events.map((made, i) => ({
			event_id: made.id ?? `e${String(i).padStart(6, "0")}`,
			event: made.event,
			timestamp: instant(made.at),
			person_key: made.person,
			...(made.distinct_id === undefined ? {} : { distinct_id: made.distinct_id }),
			session_id: made.session ?? null,
			url: null,
			browser: null,
			properties: made.properties ?? {},
			person_properties: made.person_properties ?? {},
			...(made.groups ? { groups: made.groups } : {}),
			...(made.elements_chain === undefined ? {} : { elements_chain: made.elements_chain }),
			...(made.person_created_at === undefined
				? {}
				: { person_created_at: instant(made.person_created_at) }),
			...(made.sample_interval === undefined ? {} : { sample_interval: made.sample_interval }),
		})),
		overrides: new Map(),
		overrideRows: [],
		persons: persons.map((person) => ({
			id: person.id ?? person.key,
			key: person.key,
			version: 0,
			properties: person.properties ?? {},
			is_deleted: false,
			created_at: instant(person.at ?? "2020-01-01"),
			is_identified: true,
			last_seen_at: null,
		})),
	};
}

/** A recording's block's summary row, by hand: what `/s/` writes to `session_replay_events`. */
export interface MadeBlock {
	session: string;
	block: string;
	distinct_id?: string;
	/** `YYYY-MM-DD hh:mm:ss`, in UTC: its first and last events. */
	first: string;
	last: string;
	urls?: string[];
	console_errors?: number;
	deleted?: 0 | 1;
	/** Its experiment arms, as `exposuresOf` writes them: none unless given. */
	exposures?: string | null;
}

/** The project's blocks' rows, and another project's copy of them, as a parquet file. */
function writeBlocks(blocks: readonly MadeBlock[], dir: string): string {
	const iso = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
	const rows = blocks.flatMap((b) =>
		["test", OTHER_PROJECT].map((project) => ({
			project_id: project,
			session_id: b.session,
			distinct_id: b.distinct_id ?? "user",
			person_id: "person",
			first_timestamp: iso(instant(b.first)),
			last_timestamp: iso(instant(b.last)),
			block_key: b.block,
			first_url: b.urls?.[0] ?? null,
			urls: JSON.stringify(b.urls ?? []),
			click_count: 1,
			keypress_count: 0,
			mouse_activity_count: 1,
			active_milliseconds: 1000,
			console_log_count: 0,
			console_warn_count: 0,
			console_error_count: b.console_errors ?? 0,
			size: 10,
			event_count: 3,
			message_count: 1,
			snapshot_source: "web",
			snapshot_library: "web",
			snapshot_mode: null,
			retention_period_days: 30,
			is_deleted: b.deleted ?? 0,
			exposures: project === "test" ? (b.exposures ?? null) : null,
			__ingest_ts: iso(instant(b.last) + 2000),
		})),
	);
	const source = join(dir, "blocks.jsonl");
	const path = join(dir, "recordings.parquet");
	writeFileSync(source, rows.map((row) => JSON.stringify(row)).join("\n"));
	const text = [
		"project_id",
		"session_id",
		"distinct_id",
		"person_id",
		"first_timestamp",
		"last_timestamp",
		"block_key",
		"first_url",
		"urls",
		"snapshot_source",
		"snapshot_library",
		"snapshot_mode",
		"exposures",
		"__ingest_ts",
	];
	const columns = Object.keys(rows[0] ?? { project_id: "" })
		.map((name) => `${name}: '${text.includes(name) ? "VARCHAR" : "BIGINT"}'`)
		.join(", ");
	execFileSync("duckdb", [
		"-c",
		`COPY (SELECT * REPLACE (CAST(first_timestamp AS TIMESTAMP) AS first_timestamp,
		                         CAST(last_timestamp AS TIMESTAMP) AS last_timestamp,
		                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${source}', format = 'newline_delimited', columns = {${columns}}))
		 TO '${path}' (FORMAT PARQUET);`,
	]);
	return path;
}

/** A DuckDB engine over the events, and its cleanup; with recordings' blocks, those too. */
export function madeEngine(
	events: Made[],
	groups: MadeGroup[] = [],
	persons: MadePerson[] = [],
	heatmaps: MadeHeatmap[] = [],
	blocks: MadeBlock[] = [],
): { engine: DuckDbEngine; done: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "made-"));
	const tables = writeFixture(madeFixture(events, groups, persons, heatmaps), dir);
	const engine = new DuckDbEngine({
		tables:
			blocks.length > 0 ? { ...tables, session_replay_events: writeBlocks(blocks, dir) } : tables,
	});
	return { engine, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * The events as DataFusion takes them (`engines.fixture.ts`), as
 * `madeEngine` writes them: the project `test`'s, and another's colliding
 * with them (`collidingFixture`); each property ingest promotes in its
 * column, which sessions read, and the event's own columns over them;
 * ingested two seconds after; no person overrides.
 */
export function madeFusionTables(
	events: Made[],
	groups: MadeGroup[] = [],
): Record<string, FusionTable> {
	const iso = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
	const promoted = Object.entries(PROMOTED_PROPERTIES);
	const colliding = collidingFixture(madeFixture(events, groups));
	const others: Made[] = colliding.events.map((event) => ({
		person: event.person_key,
		event: event.event,
		at: iso(event.timestamp),
		session: event.session_id,
		properties: event.properties,
		person_properties: event.person_properties,
		id: event.event_id,
		...(event.groups ? { groups: event.groups } : {}),
	}));
	const owned = [
		...events.map((event, i) => ({
			project: "test",
			event: { ...event, id: event.id ?? `e${String(i).padStart(6, "0")}` },
		})),
		...others.map((event) => ({ project: OTHER_PROJECT, event })),
	];
	const otherGroups = (colliding.groups ?? []).map((group) => ({
		project_id: OTHER_PROJECT,
		group_type: group.group_type,
		group_key: group.group_key,
		properties: JSON.stringify(group.properties),
		created_at: iso(group.created_at),
		version: group.version,
	}));
	return {
		events: {
			columns: {
				...Object.fromEntries(promoted.map(([, column]) => [column, "string" as const])),
				project_id: "string",
				event_id: "string",
				event: "string",
				timestamp: "timestamp",
				__ingest_ts: "timestamp",
				person_key: "string",
				person_id: "string",
				distinct_id: "string",
				session_id: "string",
				properties: "string",
				person_properties: "string",
				groups: "string",
				sample_interval: "int",
			},
			rows: owned.map(({ project, event }) => {
				const at = instant(event.at);
				return {
					...Object.fromEntries(
						promoted.map(([key, column]) => [column, event.properties?.[key] ?? null]),
					),
					project_id: project,
					event_id: event.id,
					event: event.event,
					timestamp: iso(at),
					__ingest_ts: iso(at + 2000),
					person_key: event.person,
					// As `madeEngine` writes them.
					person_id: `p-${event.person}`,
					distinct_id: event.distinct_id ?? `d-${event.person}`,
					session_id: event.session ?? null,
					properties: JSON.stringify(event.properties ?? {}),
					person_properties: JSON.stringify(event.person_properties ?? {}),
					groups: JSON.stringify(event.groups ?? {}),
					// Its visitor's rate where sampled, else null for 1, as `madeEngine` writes them.
					sample_interval: event.sample_interval ?? null,
				};
			}),
		},
		person_overrides: {
			columns: {
				project_id: "string",
				from_person_key: "string",
				person_key: "string",
				person_id: "string",
				version: "int",
				__ingest_ts: "timestamp",
			},
			rows: [],
		},
		groups: {
			columns: {
				project_id: "string",
				group_type: "string",
				group_key: "string",
				properties: "string",
				created_at: "timestamp",
				version: "int",
			},
			rows: [
				...groups.map((group) => ({
					project_id: "test",
					group_type: group.type,
					group_key: group.key,
					properties: JSON.stringify(group.properties ?? {}),
					created_at: iso(instant(group.at)),
					version: group.version ?? 1,
				})),
				...otherGroups,
			],
		},
	};
}
