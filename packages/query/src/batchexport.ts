/**
 * What a batch export's run writes: the events model's rows, and the persons
 * model's.
 *
 * The events, as PostHog's export query reads
 * them (`products/batch_exports/backend/temporal/sql/events.py` at
 * `6e7cc9f`, `EXPORT_TO_S3_FROM_EVENTS`): chosen by when they arrived, in
 * the run's half-open window, and dated no more than seven days before it
 * nor a day after (PostHog's `DEFAULT_TIMESTAMP_LOOKBACK_DAYS`); the
 * destination's `include_events` and `exclude_events`; the export's
 * filters, a person property read from the event's own snapshot, as
 * PostHog's export never joins persons. Each row's columns are PostHog's S3
 * export's, its properties as the SDK sent them, its person the one stored
 * on it, no override applied.
 *
 * Duplicates of one event are left to the reader, which drops them as it
 * writes: PostHog's `DISTINCT ON` has no counterpart R2 SQL is known to run.
 */

import { built, projectWhere } from "./common.ts";
import { literal, timestamp } from "./dialect.ts";
import { ARRIVAL_SKEW_MS } from "./catalog.ts";
import {
	filterColumns,
	type FilterNode,
	filterScans,
	filterSql,
	type RowContext,
} from "./filters.ts";
import { PROPERTIES_READS, propertiesSql } from "./properties.ts";
import type { BuildOptions, QueryPlan, Scan } from "./types.ts";

/** PostHog's `DEFAULT_TIMESTAMP_LOOKBACK_DAYS`. */
const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface BatchExportEvents {
	/** Epoch ms; null for a backfill from the beginning of time. */
	start: number | null;
	end: number;
	include?: readonly string[];
	exclude?: readonly string[];
	filters?: FilterNode;
}

export function batchExportEvents(spec: BatchExportEvents, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { catalog, dialect } = b;
	// No cohorts: an export's filters are event, person and SQL filters, each read from the row.
	const row: RowContext = { dialect, events: "e." };
	const columns = new Set<string>([
		"project_id",
		"__ingest_ts",
		"event_id",
		"timestamp",
		"ingested_at",
		"event",
		"distinct_id",
		"person_properties",
		"elements_chain",
		"person_id",
		...PROPERTIES_READS,
	]);
	const at = (ms: number) => timestamp(new Date(ms));
	const where = [
		projectWhere(b.project, "e."),
		// Arrived in the window: `__ingest_ts` trails `ingested_at` by up to the skew, and prunes the files.
		...(spec.start === null
			? []
			: [
					`e.__ingest_ts >= ${at(spec.start - ARRIVAL_SKEW_MS)}`,
					`e.ingested_at >= ${at(spec.start)}`,
				]),
		`e.__ingest_ts < ${at(spec.end + ARRIVAL_SKEW_MS)}`,
		`e.ingested_at < ${at(spec.end)}`,
		// Dated within PostHog's lookback of the window.
		...(spec.start === null ? [] : [`e.timestamp >= ${at(spec.start - LOOKBACK_MS)}`]),
		`e.timestamp < ${at(spec.end + DAY_MS)}`,
	];
	if (spec.include?.length) where.push(`e.event IN (${spec.include.map(literal).join(", ")})`);
	if (spec.exclude?.length) where.push(`e.event NOT IN (${spec.exclude.map(literal).join(", ")})`);
	if (spec.filters) {
		where.push(filterSql(spec.filters, row));
		for (const column of filterColumns(spec.filters, {})) columns.add(column);
	}
	const sql = `SELECT e.event_id AS uuid, e.timestamp AS timestamp, e.ingested_at AS _inserted_at, e.ingested_at AS created_at,
    e.event AS event, ${propertiesSql(dialect)} AS properties, e.distinct_id AS distinct_id,
    e.person_properties AS person_properties, e.elements_chain AS elements_chain, e.person_id AS person_id
FROM ${catalog.events} e
WHERE ${where.join("\n  AND ")}`;
	const scans: Scan[] = [
		{
			table: "events",
			columns: [...columns],
			ingest: {
				from: new Date(spec.start === null ? 0 : spec.start - ARRIVAL_SKEW_MS),
				to: new Date(spec.end + ARRIVAL_SKEW_MS),
			},
			...(spec.include?.length ? { names: spec.include } : {}),
		},
		...filterScans(spec.filters, b),
	];
	return { sql, reads: [...columns], tables: [], source: "raw", scans };
}

export interface BatchExportPersons {
	/** Epoch ms; null for a backfill from the beginning of time. */
	start: number | null;
	end: number;
	/**
	 * From the beginning of time, a page of it: the distinct ids after
	 * `after` (none: from the first) up to and including `last`, so that a run
	 * of everyone is read a page a step (`batchExportPersonsPage`).
	 */
	page?: { after: string | null; last: string };
}

/**
 * The latest version of each of the project's rows of `table` that `key`
 * names, by `version` then arrival: of those `joined` keeps, and `where`.
 */
const latestOf = (
	table: string,
	key: string,
	columns: readonly string[],
	project: string,
	joined = "",
	where: readonly string[] = [],
) =>
	`SELECT ${columns.join(", ")} FROM (
    SELECT ${columns.map((column) => `t.${column}`).join(", ")},
           row_number() OVER (PARTITION BY t.${key} ORDER BY t.version DESC, t.__ingest_ts DESC) AS rn
    FROM ${table} t${joined}
    WHERE ${[projectWhere(project, "t."), ...where].join(" AND ")}
  ) latest WHERE rn = 1`;

const PERSON_COLUMNS = [
	"project_id",
	"id",
	"version",
	"properties",
	"created_at",
	"is_deleted",
	"__ingest_ts",
];
const DISTINCT_ID_COLUMNS = ["distinct_id", "person_id", "version", "__ingest_ts"];

/**
 * The persons a batch export's run writes, a row a distinct id, as PostHog's
 * persons query reads them (`products/batch_exports/backend/temporal/sql/
 * persons.py` at `6e7cc9f`, `EXPORT_TO_S3_FROM_PERSONS`): the persons whose
 * latest version arrived in the window, with every distinct id they have
 * had, and the distinct ids whose latest version arrived in it; each id with
 * its person now and that person's latest version; arrived at the later of
 * the two to arrive in the window, else the earlier. From the beginning of
 * time (`…_BACKFILL`), every distinct id whose person or whose own row
 * arrived before the end. The `persons` table is PostHog's `person`, and
 * `person_distinct_ids` its `person_distinct_id2`; `__ingest_ts` stands for
 * `_timestamp`, and `project_id` for `team_id`.
 */
export function batchExportPersons(spec: BatchExportPersons, given: BuildOptions): QueryPlan {
	const { catalog, project } = built(given);
	const at = (ms: number) => timestamp(new Date(ms));
	const end = at(spec.end);
	const select = (
		inWindow: (column: string) => string,
	) => `SELECT p.project_id AS team_id, pd.distinct_id AS distinct_id, pd.person_id AS person_id,
    p.properties AS properties, pd.version AS person_distinct_id_version, p.version AS person_version,
    p.created_at AS created_at,
    CASE
      WHEN ${inWindow("pd.__ingest_ts")} AND NOT (${inWindow("p.__ingest_ts")}) THEN pd.__ingest_ts
      WHEN ${inWindow("p.__ingest_ts")} AND NOT (${inWindow("pd.__ingest_ts")}) THEN p.__ingest_ts
      ELSE least(p.__ingest_ts, pd.__ingest_ts)
    END AS _inserted_at,
    p.is_deleted AS is_deleted
FROM latest_persons p
JOIN latest_ids pd ON p.id = pd.person_id`;

	let sql: string;
	if (spec.start === null) {
		const before = (column: string) => `${column} < ${end}`;
		// A page's ids, every version of each: an id's versions share it, so
		// its latest is the same, read a page at a time or all at once.
		const page = spec.page
			? [
					...(spec.page.after === null ? [] : [`t.distinct_id > ${literal(spec.page.after)}`]),
					`t.distinct_id <= ${literal(spec.page.last)}`,
				]
			: [];
		sql = `WITH latest_ids AS (
  ${latestOf(catalog.person_distinct_ids, "distinct_id", DISTINCT_ID_COLUMNS, project, "", page)}
),
latest_persons AS (
  ${latestOf(catalog.persons, "id", PERSON_COLUMNS, project, spec.page ? " JOIN (SELECT DISTINCT person_id FROM latest_ids) l ON l.person_id = t.id" : "")}
)
${select(before)}
WHERE ${before("pd.__ingest_ts")} OR ${before("p.__ingest_ts")}
ORDER BY _inserted_at`;
	} else {
		const start = at(spec.start);
		const inWindow = (column: string) => `${column} >= ${start} AND ${column} < ${end}`;
		const arrived = (table: string, key: string) =>
			`(SELECT DISTINCT ${key} FROM ${table} WHERE ${projectWhere(project)} AND ${inWindow("__ingest_ts")})`;
		sql = `WITH new_persons AS (
  SELECT id FROM (
  ${latestOf(catalog.persons, "id", ["id", "__ingest_ts"], project, ` JOIN ${arrived(catalog.persons, "id")} c ON c.id = t.id`)}
  ) persons WHERE ${inWindow("__ingest_ts")}
),
new_ids AS (
  SELECT distinct_id FROM (
  ${latestOf(catalog.person_distinct_ids, "distinct_id", ["distinct_id", "__ingest_ts"], project, ` JOIN ${arrived(catalog.person_distinct_ids, "distinct_id")} c ON c.distinct_id = t.distinct_id`)}
  ) ids WHERE ${inWindow("__ingest_ts")}
),
chosen AS (
  SELECT distinct_id FROM new_ids
  UNION
  SELECT d.distinct_id FROM ${catalog.person_distinct_ids} d JOIN new_persons n ON n.id = d.person_id
  WHERE ${projectWhere(project, "d.")}
),
latest_ids AS (
  ${latestOf(catalog.person_distinct_ids, "distinct_id", DISTINCT_ID_COLUMNS, project, " JOIN chosen c ON c.distinct_id = t.distinct_id")}
),
latest_persons AS (
  ${latestOf(catalog.persons, "id", PERSON_COLUMNS, project, " JOIN (SELECT DISTINCT person_id FROM latest_ids) l ON l.person_id = t.id")}
)
${select(inWindow)}
ORDER BY _inserted_at`;
	}
	return {
		sql,
		reads: [],
		tables: ["persons", "person_distinct_ids"],
		source: "raw",
		scans: [
			{ table: "persons", columns: [...PERSON_COLUMNS] },
			{ table: "person_distinct_ids", columns: ["project_id", ...DISTINCT_ID_COLUMNS] },
		],
	};
}

/**
 * Where the next page of a run from the beginning of time ends: the
 * `size`th distinct id after `after` (none: from the first), in the order
 * their text sorts, and how many there are up to it — fewer than `size`
 * on the last page; `last` null where none are left. One row: what a step
 * may keep, where the page's rows are not.
 */
export function batchExportPersonsPage(
	spec: { after: string | null; size: number },
	given: BuildOptions,
): QueryPlan {
	const { catalog, project } = built(given);
	const where = [
		projectWhere(project),
		...(spec.after === null ? [] : [`distinct_id > ${literal(spec.after)}`]),
	];
	const sql = `SELECT max(distinct_id) AS last, count(*) AS ids FROM (
  SELECT DISTINCT distinct_id FROM ${catalog.person_distinct_ids} WHERE ${where.join(" AND ")}
  ORDER BY distinct_id LIMIT ${Math.trunc(spec.size)}
) page`;
	return {
		sql,
		reads: [],
		tables: ["person_distinct_ids"],
		source: "raw",
		scans: [{ table: "person_distinct_ids", columns: ["project_id", "distinct_id"] }],
	};
}
