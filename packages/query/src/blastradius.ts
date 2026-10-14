/**
 * Who a flag's rule could reach: PostHog's user blast radius
 * (`products/feature_flags/backend/user_blast_radius.py`, MIT, at
 * 0d892228384f), as SQL over the persons and groups tables.
 *
 * Like PostHog's, it counts the people (or a group type's groups) whose
 * properties match a rule's targeting, and all of them, and leaves the
 * rollout's share to whoever reads it: its rollout % is a hash of the id,
 * applied after. People are read as they are now — each one's latest
 * version, merged-away and erased ones left out — and groups as their latest
 * version by key, as `personsList` and `groupJoins` read them. Two plans,
 * each one count: a test of a cohort runs `IN (SELECT …)`, which R2 SQL
 * takes only in a WHERE, so the targeting is a WHERE, and the whole a count
 * of its own.
 */

import { built, projectWhere, unique } from "./common.ts";
import { literal } from "./dialect.ts";
import { type FilterNode, filterScans, filterSql, type RowContext } from "./filters.ts";
import type { BuildOptions, QueryPlan, Scan } from "./types.ts";

const PERSON_COLUMNS = ["project_id", "id", "key", "properties", "is_deleted", "version"];
const GROUP_COLUMNS = ["project_id", "group_type", "group_key", "properties", "version"];
const DISTINCT_ID_COLUMNS = ["project_id", "distinct_id", "person_id", "version"];

/** One of a rule's conditions, as the counts read it. */
export interface ReachCondition {
	/** As a question's filter reads it. */
	filter: FilterNode;
	/**
	 * Counted where it does not hold: a flag's `negation`, which a missing
	 * property passes, as a flag inverts a conclusive result. A cohort's is
	 * its `not_in`, which its SQL already is.
	 */
	negated?: boolean;
	/**
	 * Of a person's distinct ids, one of which must meet it: PostHog's
	 * `distinct_id` person property, which a flag reads off the request. Its
	 * filter reads `distinct_id` as an `event_metadata` property.
	 */
	on?: "distinct_id";
}

/**
 * Each condition as a WHERE's term, every one of which must hold. A
 * negated one holds where its test is false or unknown: missing.
 */
function where(
	conditions: readonly ReachCondition[],
	row: RowContext,
	ids?: (condition: string) => string,
): string {
	return conditions
		.map(({ filter, negated, on }) => {
			if (on === "distinct_id") {
				if (!ids) throw new Error("A group has no distinct ids");
				const test = filterSql(filter, { dialect: row.dialect, events: "d." });
				return ids(negated ? `NOT coalesce(${test}, FALSE)` : test);
			}
			const test = filterSql(filter, row);
			return negated ? `NOT coalesce(${test}, FALSE)` : `(${test})`;
		})
		.join("\n  AND ");
}

/** People who meet every condition, as they are now; all of them, with none. One row: `n`. */
export function personsReachPlan(
	conditions: readonly ReachCondition[],
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const latest = (column: string) => `${b.dialect.first(column, "version DESC")} AS ${column}`;
	const row: RowContext = {
		dialect: b.dialect,
		events: "p.",
		current: "p.properties",
		person: "p.key",
		tables: b,
	};
	const ids = (condition: string) => `p.id IN (
    SELECT d.person_id FROM (
        SELECT distinct_id, ${latest("person_id")}
        FROM ${b.catalog.person_distinct_ids}
        WHERE ${projectWhere(b.project)}
        GROUP BY distinct_id
    ) d
    WHERE ${condition}
)`;
	const sql = `WITH people AS (
    SELECT * FROM (
        SELECT id, ${["key", "properties", "is_deleted"].map(latest).join(", ")}
        FROM ${b.catalog.persons}
        WHERE ${projectWhere(b.project)}
        GROUP BY id
    ) latest
    WHERE is_deleted = false
)
SELECT COUNT(*) AS n
FROM people p${conditions.length > 0 ? `\nWHERE ${where(conditions, row, ids)}` : ""}`;
	const scans: Scan[] = [
		{ table: "persons", columns: PERSON_COLUMNS },
		...(conditions.some((condition) => condition.on === "distinct_id")
			? [{ table: "person_distinct_ids" as const, columns: DISTINCT_ID_COLUMNS }]
			: []),
		...conditions.flatMap((condition) =>
			condition.on === "distinct_id" ? [] : filterScans(condition.filter, b),
		),
	];
	return {
		sql,
		reads: PERSON_COLUMNS,
		tables: unique(scans.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}

/**
 * Groups of the type `groupType` (by name) that meet every condition, each
 * its latest version by key; all of them, with none. One row: `n`.
 */
export function groupsReachPlan(
	conditions: readonly ReachCondition[],
	groupType: string,
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const row: RowContext = {
		dialect: b.dialect,
		events: "g.",
		groups: new Map([[groupType, "g."]]),
	};
	const sql = `SELECT COUNT(*) AS n
FROM (
    SELECT group_key AS key, ${b.dialect.first("properties", "version DESC")} AS properties
    FROM ${b.catalog.groups}
    WHERE ${projectWhere(b.project)}
      AND group_type = ${literal(groupType)}
    GROUP BY group_key
) g${conditions.length > 0 ? `\nWHERE ${where(conditions, row)}` : ""}`;
	const scans: Scan[] = [{ table: "groups", columns: GROUP_COLUMNS }];
	return { sql, reads: GROUP_COLUMNS, tables: ["groups"], source: "raw", scans };
}
