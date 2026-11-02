/**
 * What exists, for someone about to ask: the event names seen, the keys of
 * their properties, of people's and of groups', and the commonest values of
 * one.
 * `GET /v0/events` and `GET /v0/properties` (API.md §4) answer from these.
 *
 * ## From the tables, for now
 *
 * PostHog keeps definitions at ingest, which is fresher and never scans.
 * These read the tables instead, which needed nothing new to exist and is
 * exact. Measured on the test deployment on 2026-09-25, over four hours of
 * 386,000 events:
 *
 * - event names: 1.2 s, 0.8 MB;
 * - property keys: 3.5 s; with their types, 7.3 s and 11 MB;
 * - one property's values: 3.1 s, 8.2 MB.
 *
 * Answers are cached like any other, so the second ask is the cache's.
 *
 * The keys of a JSON column come from `unnest(json_object_keys(…))` in a
 * select list, which R2 SQL runs, though it refuses `UNNEST` as a table.
 * Basin SQL's JSON functions take 2,000 bytes at most (`json.ts`), so a
 * document over that is listed a member at a time (`jsonParts`): every key,
 * and every value within the cap. A member over it is listed with its value
 * unread, and a document whose members cannot be read apart, under a null
 * key, which the API counts in `meta.unlisted` (API.md §4.3).
 *
 * ## Promoted properties
 *
 * Ingest moves `$current_url` and the others in `PROMOTED_PROPERTIES` out of
 * the JSON and into columns, so the JSON has no key for them. Each is listed
 * from its column instead (`promotedProperties`), and its values read from
 * there.
 *
 * That is a second query, not a `UNION ALL` with the first: R2 SQL fails a
 * union of the key listing with anything else — "partition 1 not available.
 * The head plan ChildrenIsolatorUnionExec of the stage just has 1
 * partitions", measured 2026-09-25 — while each runs on its own.
 *
 * Each lists the project's own: its events, people and groups.
 *
 * ## Weighted
 *
 * What counts events counts each as many as it stands for (`weight` in
 * `common.ts`): how many events had a name, a key or a value. Names, keys
 * and values are listed once each, as copies of a person share them. People
 * and groups are counted as the tables hold them: the persons table keeps
 * no weight, and a group is one whoever's events it is in.
 */

import { PROMOTED_PROPERTIES } from "@plovent/schema";
import { catalogOf, quantizeWindow, RAW_LAG_MS } from "./catalog.ts";
import { projectArrivalWhere, projectOf, projectWhere, weight } from "./common.ts";
import { DIALECTS, type Dialect, literal, MAX_LIMIT, timestamp } from "./dialect.ts";
import type { BuildOptions, Catalog, QueryPlan, TimeWindow } from "./types.ts";

interface Built {
	project: string;
	catalog: Catalog;
	dialect: Dialect;
	lag: number;
}

function options(given: BuildOptions): Built {
	return {
		project: projectOf(given),
		catalog: catalogOf(given),
		dialect: DIALECTS[given.dialect ?? "r2sql"],
		lag: given.lag_ms ?? RAW_LAG_MS,
	};
}

/**
 * The window as every raw query reads it: the project's events, pruned on
 * arrival, late ones included, cut on when it happened.
 */
function within(window: TimeWindow, b: Built, given: BuildOptions): string {
	const asked = quantizeWindow(window, given);
	const read = { project: b.project, lag: b.lag, ...(given.late ? { late: given.late } : {}) };
	return `${projectArrivalWhere(asked, read, "").join(" AND ")}
  AND timestamp >= ${timestamp(asked.from)} AND timestamp < ${timestamp(asked.to)}`;
}

function onlyEvents(events: readonly string[] | undefined): string {
	return events?.length ? `\n  AND event IN (${events.map(literal).join(", ")})` : "";
}

/** The column a property lives in, if ingest promoted it; otherwise null. */
export function promotedColumn(key: string): string | null {
	// Only the map's own keys: a property may be named `toString`.
	return Object.hasOwn(PROMOTED_PROPERTIES, key) ? (PROMOTED_PROPERTIES[key] ?? null) : null;
}

export interface EventNamesSpec {
	window: TimeWindow;
}

/** Every event name in the window: how many there were, and the latest. */
export function eventNames(spec: EventNamesSpec, given: BuildOptions): QueryPlan {
	const b = options(given);
	const sql = `SELECT event, CAST(sum(${weight()}) AS BIGINT) AS events, max(timestamp) AS last_seen
FROM ${b.catalog.events}
WHERE ${within(spec.window, b, given)}
GROUP BY event
ORDER BY events DESC, event
LIMIT ${MAX_LIMIT}`;
	return {
		sql,
		reads: ["project_id", "event", "timestamp", "sample_interval", "__ingest_ts"],
		tables: [],
		source: "raw",
	};
}

export interface PropertiesSpec {
	window: TimeWindow;
	/** Only properties seen on these events. */
	events?: string[];
}

/**
 * The keys of the events' properties, and what their values were: how many
 * events had the key, how many had a value, and how many of those values were
 * JSON numbers and JSON booleans, and how many read as booleans as PostHog's
 * ingestion reads them (`boolean_like`: a JSON boolean, or the text `true`,
 * `false`, `TRUE` or `FALSE`), with one value to judge the rest by.
 * `property_type` is decided from these (`@plovent/api`), as PostHog's
 * ingestion decides it. Promoted properties are not here; see
 * `promotedProperties`.
 */
export function eventProperties(spec: PropertiesSpec, given: BuildOptions): QueryPlan {
	const b = options(given);
	const { catalog, dialect } = b;
	const where = `${within(spec.window, b, given)}${onlyEvents(spec.events)}`;
	const sql = `${keyStats(
		dialect,
		`SELECT properties, ${weight()} AS w
            FROM ${catalog.events}
            WHERE ${where.replaceAll("\n  ", "\n              ")}`,
		true,
	)}
ORDER BY present DESC, key
LIMIT ${MAX_LIMIT}`;
	const reads = ["project_id", "properties", "timestamp", "sample_interval", "__ingest_ts"];
	if (spec.events?.length) reads.push("event");
	return { sql, reads, tables: [], source: "raw" };
}

/**
 * The promoted properties in the same window: one row, with how many events
 * had each column set (`<column>_present`) and one of its values
 * (`<column>_sample`).
 */
export function promotedProperties(spec: PropertiesSpec, given: BuildOptions): QueryPlan {
	const b = options(given);
	const columns = Object.values(PROMOTED_PROPERTIES);
	const selected = columns.flatMap((column) => [
		`${counted(column, true)} AS ${column}_present`,
		`max(${column}) AS ${column}_sample`,
	]);
	const sql = `SELECT
    ${selected.join(",\n    ")}
FROM ${b.catalog.events}
WHERE ${within(spec.window, b, given)}${onlyEvents(spec.events)}`;
	const reads = [...columns, "project_id", "timestamp", "sample_interval", "__ingest_ts"];
	if (spec.events?.length) reads.push("event");
	return { sql, reads, tables: [], source: "raw" };
}

/**
 * How many rows `value` is not null in, as `count(value)`: weighed, each
 * as many as it stands for, `w`, or the events row's own `weight`.
 */
function counted(value: string, weighed: boolean, w = weight()): string {
	return weighed
		? `CAST(coalesce(sum(CASE WHEN (${value}) IS NOT NULL THEN ${w} ELSE 0 END), 0) AS BIGINT)`
		: `count(${value})`;
}

/** The same, for people's properties as they are now. */
export function personProperties(given: BuildOptions): QueryPlan {
	const b = options(given);
	const sql = `WITH ${latestPersons(b)}
${keyStats(b.dialect, "SELECT properties FROM latest")}
ORDER BY present DESC, key
LIMIT ${MAX_LIMIT}`;
	return { sql, reads: [], tables: ["persons"], source: "raw" };
}

/**
 * Each key of the `properties` that `listed` selects, and what its values
 * were. Read a member at a time where a document is over the cap: a member
 * over it on its own counts as present and not null, which a value that size
 * is, and as neither a number nor a boolean, which it cannot be. A document
 * whose members cannot be read apart is a row under a null key. `weighed`:
 * each row of `listed` counted as many as its `w`, as events are.
 */
function keyStats(dialect: Dialect, listed: string, weighed = false): string {
	const text = dialect.jsonText("part", "k");
	const count = (value: string) => counted(value, weighed, "w");
	const w = weighed ? ", w" : "";
	return `SELECT k AS key,
    ${count("1")} AS present,
    ${count(`CASE WHEN ${dialect.jsonOverCap("part")} THEN '' ELSE ${text} END`)} AS nonnull,
    ${count(dialect.jsonNumber("part", "k"))} AS numbers,
    ${count(dialect.jsonBoolean("part", "k"))} AS booleans,
    ${count(`CASE WHEN ltrim(rtrim(${text})) IN ('true', 'false', 'TRUE', 'FALSE') THEN 1 END`)} AS boolean_like,
    max(${text}) AS sample
FROM (
    SELECT part${w}, unnest(${dialect.jsonPartKeys("part")}) AS k
    FROM (
        SELECT unnest(coalesce(${dialect.jsonParts("properties")}, ${dialect.array("CAST(NULL AS VARCHAR)")})) AS part${w}
        FROM (
            ${listed}
        ) listed
    ) parted
) keyed
GROUP BY k`;
}

/**
 * The project's people as they are now: the highest version of each,
 * merged-away ones left out. The same shape questions read them in
 * (`personsNowCte`).
 */
function latestPersons(b: Built): string {
	return `latest AS (
    SELECT p.properties
    FROM ${b.catalog.persons} p
    JOIN (SELECT id, max(version) AS version FROM ${b.catalog.persons} WHERE ${projectWhere(b.project)} GROUP BY id) newest
      ON p.id = newest.id AND p.version = newest.version
    WHERE ${projectWhere(b.project, "p.")}
      AND p.is_deleted = false
)`;
}

/**
 * The properties groups of one type have, as the groups are now, with how
 * many groups have each: PostHog's group property definitions, which it
 * keeps per type.
 */
export function groupProperties(type: string, given: BuildOptions): QueryPlan {
	const b = options(given);
	const { dialect } = b;
	const sql = `WITH ${latestGroups(b, type)}
${keyStats(dialect, "SELECT properties FROM latest")}
ORDER BY present DESC, key
LIMIT ${MAX_LIMIT}`;
	return { sql, reads: [], tables: ["groups"], source: "raw" };
}

/** The project's groups of one type as they are now: each one's highest version, as questions read them (`groups.ts`). */
function latestGroups(b: Built, type: string): string {
	return `latest AS (
    SELECT ${b.dialect.first("properties", "version DESC")} AS properties
    FROM ${b.catalog.groups}
    WHERE ${projectWhere(b.project)}
      AND group_type = ${literal(type)}
    GROUP BY group_key
)`;
}

export interface ValuesSpec {
	key: string;
	/** Case-insensitive text the values must contain. */
	search?: string;
	limit: number;
}

export interface EventValuesSpec extends ValuesSpec {
	window: TimeWindow;
	events?: string[];
}

/** The commonest values of one event property in the window, with how many events had each. */
export function eventPropertyValues(spec: EventValuesSpec, given: BuildOptions): QueryPlan {
	const b = options(given);
	const { catalog, dialect } = b;
	const column = promotedColumn(spec.key);
	const value = column ?? dialect.jsonText("properties", literal(spec.key));
	const sql = `SELECT ${value} AS value, CAST(sum(${weight()}) AS BIGINT) AS n
FROM ${catalog.events}
WHERE ${within(spec.window, b, given)}${onlyEvents(spec.events)}${searching(value, spec.search)}
GROUP BY 1
ORDER BY n DESC, value
LIMIT ${limitOf(spec.limit)}`;
	const reads = [
		column ?? "properties",
		"project_id",
		"timestamp",
		"sample_interval",
		"__ingest_ts",
	];
	if (spec.events?.length) reads.push("event");
	return { sql, reads, tables: [], source: "raw" };
}

/** The commonest values of one person property, over people as they are now. */
export function personPropertyValues(spec: ValuesSpec, given: BuildOptions): QueryPlan {
	const b = options(given);
	const value = b.dialect.jsonText("properties", literal(spec.key));
	const where = spec.search
		? `\nWHERE ${searching(value, spec.search).replace(/^\n  AND /, "")}`
		: "";
	const sql = `WITH ${latestPersons(b)}
SELECT ${value} AS value, count(*) AS n
FROM latest${where}
GROUP BY 1
ORDER BY n DESC, value
LIMIT ${limitOf(spec.limit)}`;
	return { sql, reads: [], tables: ["persons"], source: "raw" };
}

/** The commonest values of one property of groups of a type, as they are now. */
export function groupPropertyValues(
	type: string,
	spec: ValuesSpec,
	given: BuildOptions,
): QueryPlan {
	const b = options(given);
	const value = b.dialect.jsonText("properties", literal(spec.key));
	const where = spec.search
		? `\nWHERE ${searching(value, spec.search).replace(/^\n  AND /, "")}`
		: "";
	const sql = `WITH ${latestGroups(b, type)}
SELECT ${value} AS value, count(*) AS n
FROM latest${where}
GROUP BY 1
ORDER BY n DESC, value
LIMIT ${limitOf(spec.limit)}`;
	return { sql, reads: [], tables: ["groups"], source: "raw" };
}

/** Case-insensitive, and literal: no character in the text is a wildcard. */
function searching(value: string, search: string | undefined): string {
	return search ? `\n  AND strpos(lower(${value}), lower(${literal(search)})) > 0` : "";
}

function limitOf(limit: number): number {
	return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(limit)));
}
