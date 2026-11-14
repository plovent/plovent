/**
 * Heatmaps (API.md §5.17), as PostHog's heatmaps API reads its `heatmaps`
 * table (`products/web_analytics/backend/api/heatmaps_api.py` at `6e7cc9f`):
 *
 * - **Points** (`click`, `rageclick`, `deadclick`, `mousemove`): each point
 *   where it was, as a fraction of the viewport's width across, `round(x /
 *   viewport_width, 2)`, and in pixels down, `y × scale_factor`, with whether
 *   it was fixed; counted, or its people counted, hottest first. Beside them
 *   the fold: how many of the unfixed points were below the viewport.
 * - **Scroll depth**: each page view's deepest scroll as the viewport's
 *   bottom, in buckets of 100 pixels; with how many reached each bucket or
 *   further, which the reader adds up.
 * - **Points' events**: the points at given places, newest first.
 *
 * Its rows are each its point's 16-pixel cell, as PostHog stores them, so
 * the answers are PostHog's to the cell. PostHog rounds in ClickHouse, half
 * to even, where Basin SQL and DuckDB round halves away from zero: here
 * `clickhouseRoundSql` rounds as ClickHouse does.
 *
 * A point stands for `sample_interval` of them, as its event does, its
 * visitor sampled past the project's budget (`weight`, API.md §3.10): so a
 * count of points is a sum of their weights, a count of the people behind
 * them a sum of each one's least, the fold's share one of weighted counts
 * and its median the weighted one. The events behind points are a list, of
 * the points kept, but their count is weighted, as a heatmap's is.
 *
 * A day is the project's: the window runs from the start of its first day to
 * the start of the day after its last, that instant included, as PostHog's
 * `timestamp <= date_to + 1 day` includes it.
 */

import {
	type Built,
	built,
	overridesCte,
	overridesSince,
	PERSON,
	personJoins,
	weight,
	windowScanOf,
	windowSql,
} from "./common.ts";
import { literal } from "./dialect.ts";
import {
	CohortJoins,
	filterColumns,
	type FilterNode,
	filterProperties,
	filterScans,
	filterSql,
	type RowContext,
} from "./filters.ts";
import { groupAliases, groupJoins, groupScans, groupTypesOf } from "./groups.ts";
import { clickhouseRoundSql, pythonRound } from "./rounding.ts";
import { weightedPercentileSql } from "./quantiles.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";
import { type ExposureArm, exposureArmSql, type VariantCtes } from "./variants.ts";

const DAY_MS = 86_400_000;

/** PostHog's `MAX_SELECT_HEATMAPS_LIMIT`: what a limit of 0 means. */
export const MAX_HEATMAP_ROWS = 1_000_000;

export type HeatmapAggregation = "total_count" | "unique_visitors";

/** Which points a heatmap reads: PostHog's predicates. */
export interface HeatmapScope {
	/** The start of the first day, in the project's zone. */
	from: Date;
	/** The start of the day after the last: points at it count too. */
	through: Date;
	/** `click`, `rageclick`, `deadclick`, `mousemove` or `scrolldepth`, or any other a client sent. */
	type: string;
	/**
	 * The page: `exact`, ignoring trailing slashes; or `pattern`, a regular
	 * expression the whole URL must match.
	 */
	url?: { exact: string } | { pattern: string };
	/** The viewport's width, as stored: PostHog's `round(pixels / 16)`. */
	viewport?: { min?: number; max?: number };
	aggregation: HeatmapAggregation;
	/** PostHog's `hide_zero_coordinates`: not the points in the cell at the origin. */
	hide_zero?: boolean;
	/**
	 * The project's test account filters: only the points of sessions with
	 * an event from the first day to the last that passes them.
	 */
	tests?: FilterNode;
	/**
	 * PostHog's event filter: only the points of sessions with each of these
	 * events, from a day before the first to a day after the last.
	 */
	events?: Array<{ event: string; filters?: FilterNode }>;
	/**
	 * Plovent's: only the points taken in an experiment's arm, as each point's
	 * `exposures` names it (`variants.ts`), a cookieless visitor's only where
	 * asked. Rows written before the column name none.
	 */
	exposure?: ExposureArm;
	/**
	 * Plovent's: only the points of an experiment variant's sessions, as its
	 * results read who is in it (`variantCtes`, `arm_sessions`).
	 */
	within?: VariantCtes;
}

/** A page of points, hottest first; `limit` 0 for every one. */
export interface PageHeatmapQuery extends HeatmapScope {
	limit: number;
	offset: number;
}

/** A point asked of `heatmapEventsQuery`: as an answer gives it. */
export interface HeatmapPoint {
	/** Hundredths of the viewport's width, as `pointer_relative_x` × 100. */
	x: number;
	/** Pixels down, as `pointer_y`. */
	y: number;
	fixed: boolean;
}

export interface HeatmapEventsQuery extends HeatmapScope {
	points: HeatmapPoint[];
	limit: number;
	offset: number;
}

/** The fraction across, in hundredths: PostHog's `round(x / viewport_width, 2)` × 100, null without a width. */
const hundredths = (alias: string) =>
	`CASE WHEN ${alias}viewport_width = 0 THEN NULL ELSE ${clickhouseRoundSql(`CAST(${alias}x AS DOUBLE) / ${alias}viewport_width`, 2)} * 100 END`;

/** The fraction across, as PostHog answers it. */
const across = (alias: string) =>
	`CASE WHEN ${alias}viewport_width = 0 THEN NULL ELSE ${clickhouseRoundSql(`CAST(${alias}x AS DOUBLE) / ${alias}viewport_width`, 2)} END`;

/**
 * Anchors a page pattern as PostHog's `anchor_url_pattern` does: `^` and `$`
 * where it has none, and each `*` not after a `.` made `.+`.
 */
export function anchorUrlPattern(pattern: string): string {
	let anchored = pattern;
	if (!anchored.startsWith("^")) anchored = `^${anchored}`;
	if (!anchored.endsWith("$")) anchored = `${anchored}$`;
	return anchored.replace(/(?<!\.)\*/g, ".+");
}

/** Sessions with an event in `window` that passes `where`: a CTE, and what it reads. */
function sessionsWith(
	name: string,
	window: TimeWindow,
	b: Built,
	filters: FilterNode | undefined,
	event?: string,
): { ctes: string[]; scans: Scan[] } {
	const { catalog, dialect, lag } = b;
	const joins = new CohortJoins(PERSON, b);
	const grouped = groupTypesOf(filterProperties(filters));
	const row: RowContext = {
		dialect,
		events: "e.",
		person: PERSON,
		joins,
		groups: groupAliases(grouped),
	};
	const columns = new Set(["project_id", "session_id", "timestamp", "person_key", "__ingest_ts"]);
	for (const column of filterColumns(filters, row)) columns.add(column);
	const where = [windowSql(window, b, "e."), "e.session_id IS NOT NULL", "e.session_id <> ''"];
	if (event !== undefined) {
		where.push(`e.event = ${literal(event)}`);
		columns.add("event");
	}
	if (filters) where.push(filterSql(filters, row));
	const cte = `${name} AS (
    SELECT DISTINCT e.session_id AS session_id
    FROM ${catalog.events} e${personJoins(catalog, false)}${joins.sql()}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}
    WHERE ${where.join("\n      AND ")}
)`;
	return {
		ctes: [cte],
		scans: [
			{
				table: "events",
				columns: [...columns],
				...windowScanOf(window, lag, b.late),
				...(event === undefined ? {} : { names: [event] }),
			},
			...filterScans(filters, b),
			...joins.scans(),
			...groupScans(grouped, b),
		],
	};
}

/** The points a heatmap reads: PostHog's predicates over `h`, and the CTEs they need. */
function scoped(scope: HeatmapScope, b: Built) {
	const { catalog, dialect, lag } = b;
	// Its last instant counts: the window ends a millisecond after it.
	const window: TimeWindow = { from: scope.from, to: new Date(scope.through.getTime() + 1) };
	const where = [windowSql(window, b, "h."), `h.type = ${literal(scope.type)}`];
	if (scope.viewport?.min !== undefined) {
		where.push(`h.viewport_width >= ${Math.trunc(scope.viewport.min)}`);
	}
	if (scope.viewport?.max !== undefined) {
		where.push(`h.viewport_width <= ${Math.trunc(scope.viewport.max)}`);
	}
	if (scope.url && "exact" in scope.url) {
		where.push(`rtrim(h.current_url, '/') = rtrim(${literal(scope.url.exact)}, '/')`);
	} else if (scope.url) {
		where.push(dialect.regex("h.current_url", literal(scope.url.pattern)));
	}
	if (scope.hide_zero && scope.type !== "scrolldepth") where.push("NOT (h.x = 0 AND h.y = 0)");
	if (scope.exposure) where.push(exposureArmSql("h.exposures", scope.exposure, b));
	const ctes: string[] = [];
	const scans: Scan[] = [
		{
			table: "heatmaps",
			columns: [
				"project_id",
				"timestamp",
				"type",
				"x",
				"y",
				"scale_factor",
				"viewport_width",
				"viewport_height",
				"pointer_target_fixed",
				"current_url",
				"distinct_id",
				"session_id",
				"sample_interval",
				...(scope.exposure ? ["exposures"] : []),
				"__ingest_ts",
			],
			...windowScanOf(window, lag, b.late),
		},
	];
	const named: Array<{ ctes: string[]; scans: Scan[] }> = [];
	if (scope.within) {
		named.push(scope.within);
		where.push("h.session_id IN (SELECT session_id FROM arm_sessions)");
	}
	if (scope.tests) {
		// The first day to the last, as PostHog's test accounts' sessions are read.
		const days: TimeWindow = { from: scope.from, to: scope.through };
		const tested = sessionsWith("tested", days, b, scope.tests);
		named.push(tested);
		where.push("h.session_id IN (SELECT session_id FROM tested)");
	}
	for (const [i, given] of (scope.events ?? []).entries()) {
		// A day either side, PostHog's `EVENT_FILTER_SESSION_BUFFER`.
		const days: TimeWindow = {
			from: new Date(scope.from.getTime() - DAY_MS),
			to: new Date(scope.through.getTime() + DAY_MS),
		};
		const name = `did${i}`;
		named.push(sessionsWith(name, days, b, given.filters, given.event));
		where.push(`h.session_id IN (SELECT session_id FROM ${name})`);
	}
	for (const one of named) {
		ctes.push(...one.ctes);
		scans.push(...one.scans);
	}
	// The events read for sessions read their people through the overrides.
	const eventScans = scans.filter((scan) => scan.table === "events");
	if (eventScans.length > 0) {
		ctes.unshift(overridesCte(b, overridesSince(eventScans)));
	}
	return { from: `${catalog.heatmaps} h`, where, ctes, scans };
}

function plan(sql: string, scans: Scan[]): QueryPlan {
	const unique = <T>(xs: T[]) => [...new Set(xs)];
	return {
		sql,
		reads: unique(scans.filter((scan) => scan.table === "events").flatMap((scan) => scan.columns)),
		tables: unique(scans.map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}

/**
 * Each place's count, `cnt`, of `rows`, which have `distinct_id` and `w`,
 * grouped by `keys`: its points' weights summed; or with `unique_visitors`,
 * each distinct id's least weight, as many visitors as theirs stands for.
 */
function countedSql(
	aggregation: HeatmapAggregation,
	rows: string,
	keys: readonly string[],
): string {
	const by = keys.join(", ");
	if (aggregation !== "unique_visitors") {
		return `SELECT ${by}, sum(w) AS cnt FROM ${rows} GROUP BY ${by}`;
	}
	return `SELECT ${by}, sum(w) AS cnt
    FROM (SELECT ${by}, distinct_id, min(w) AS w FROM ${rows} GROUP BY ${by}, distinct_id) v
    GROUP BY ${by}`;
}

/**
 * A heatmap's points, hottest first, a page of them and one more: PostHog's
 * `DEFAULT_QUERY`. Ties, which PostHog leaves in no order, are put in order
 * of where they are, so a page is the same page every time.
 */
export function pageHeatmapQuery(query: PageHeatmapQuery, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { from, where, ctes, scans } = scoped(query, b);
	const take = query.limit === 0 ? MAX_HEATMAP_ROWS : Math.trunc(query.limit) + 1;
	const offset = Math.trunc(query.offset);
	const sql = `WITH ${[
		...ctes,
		`points AS (
    SELECT h.distinct_id AS distinct_id, h.pointer_target_fixed AS pointer_target_fixed,
        ${across("h.")} AS pointer_relative_x, h.y * h.scale_factor AS pointer_y, ${weight("h")} AS w
    FROM ${from}
    WHERE ${where.join("\n      AND ")}
)`,
		`cells AS (
    ${countedSql(query.aggregation, "points", ["pointer_target_fixed", "pointer_relative_x", "pointer_y"])}
)`,
		`ranked AS (
    SELECT *, row_number() OVER (ORDER BY cnt DESC, pointer_y, pointer_relative_x, pointer_target_fixed) AS rn
    FROM cells
)`,
	].join(",\n")}
SELECT pointer_target_fixed, pointer_relative_x, pointer_y, cnt
FROM ranked
WHERE rn > ${offset} AND rn <= ${offset + take}
ORDER BY rn`;
	return plan(sql, scans);
}

/** A heatmap's page, as PostHog answers it: the points, and whether there are more. */
export function readPageHeatmap(
	query: Pick<PageHeatmapQuery, "limit">,
	rows: ReadonlyArray<Record<string, unknown>>,
): {
	results: Array<{
		count: number;
		pointer_y: number;
		pointer_relative_x: number | null;
		pointer_target_fixed: boolean;
	}>;
	has_more: boolean;
} {
	const more = query.limit !== 0 && rows.length > query.limit;
	const kept = more ? rows.slice(0, query.limit) : rows;
	return {
		results: kept.map((row) => ({
			count: Number(row.cnt),
			pointer_y: Number(row.pointer_y),
			pointer_relative_x: row.pointer_relative_x === null ? null : Number(row.pointer_relative_x),
			pointer_target_fixed: row.pointer_target_fixed === true || row.pointer_target_fixed === 1,
		})),
		has_more: more,
	};
}

/**
 * How many of a heatmap's unfixed points were below the viewport they were
 * seen in, and its points' median viewport height: PostHog's
 * `FOLD_SUMMARY_QUERY`, over the same points, each counted as many as it
 * stands for. The median is of every point, fixed ones too, as PostHog's
 * is, and weighted (`weightedPercentileSql`), as `median` interpolates.
 */
export function heatmapFoldQuery(scope: HeatmapScope, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { from, where, ctes, scans } = scoped(scope, b);
	const sql = `WITH ${[
		...ctes,
		`points AS (
    SELECT h.pointer_target_fixed AS fixed, h.y > h.viewport_height AS below,
        h.viewport_height * h.scale_factor AS x, ${weight("h")} AS w
    FROM ${from}
    WHERE ${where.join("\n      AND ")}
)`,
		`middle AS (
${weightedPercentileSql("points", [], [["median_viewport_height", 0.5]])}
)`,
	].join(",\n")}
SELECT f.total, f.below_fold, m.median_viewport_height
FROM (
    SELECT sum(CASE WHEN NOT fixed THEN w ELSE 0 END) AS total,
        sum(CASE WHEN below AND NOT fixed THEN w ELSE 0 END) AS below_fold
    FROM points
) f
CROSS JOIN middle m`;
	return plan(sql, scans);
}

export interface HeatmapFold {
	total_count: number;
	below_fold_count: number;
	pct_below_fold: number;
	median_viewport_height: number | null;
}

/** The fold as PostHog's `parse_fold_summary_row` gives it: Python's rounding, each. */
export function readHeatmapFold(rows: ReadonlyArray<Record<string, unknown>>): HeatmapFold {
	const row = rows[0] ?? {};
	const total = Number(row.total ?? 0);
	const below = Number(row.below_fold ?? 0);
	const median = row.median_viewport_height;
	return {
		total_count: total,
		below_fold_count: below,
		pct_below_fold: total === 0 ? 0 : pythonRound((100 * below) / total, 1),
		median_viewport_height:
			median === null || median === undefined || Number.isNaN(Number(median))
				? null
				: pythonRound(Number(median)),
	};
}

/**
 * Each 100-pixel bucket of the viewport's bottom at page views' deepest
 * scrolls, deepest last: PostHog's `SCROLL_DEPTH_QUERY`, its running total
 * left to the reader. Counted as a heatmap's places are, weighted.
 */
export function scrollDepthQuery(scope: HeatmapScope, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { from, where, ctes, scans } = scoped({ ...scope, type: "scrolldepth" }, b);
	const sql = `WITH ${[
		...ctes,
		`depths AS (
    SELECT h.distinct_id AS distinct_id,
        CAST(floor(CAST((h.y + h.viewport_height) * h.scale_factor AS DOUBLE) / 100) AS BIGINT) * 100 AS bucket,
        ${weight("h")} AS w
    FROM ${from}
    WHERE ${where.join("\n      AND ")}
)`,
		`buckets AS (
    ${countedSql(scope.aggregation, "depths", ["bucket"])}
)`,
	].join(",\n")}
SELECT bucket, cnt
FROM buckets
ORDER BY bucket`;
	return plan(sql, scans);
}

/**
 * PostHog's scroll depth answer: each bucket's count, and the count of it and
 * every deeper one, which with `unique_visitors` counts a person once in each.
 */
export function readScrollDepth(rows: ReadonlyArray<Record<string, unknown>>): Array<{
	scroll_depth_bucket: number;
	bucket_count: number;
	cumulative_count: number;
}> {
	const buckets = rows.map((row) => ({ bucket: Number(row.bucket), count: Number(row.cnt) }));
	let running = 0;
	const cumulative = new Map<number, number>();
	for (const { bucket, count } of [...buckets].sort((a, b) => b.bucket - a.bucket)) {
		running += count;
		cumulative.set(bucket, running);
	}
	return buckets.map(({ bucket, count }) => ({
		scroll_depth_bucket: bucket,
		bucket_count: count,
		cumulative_count: cumulative.get(bucket) ?? count,
	}));
}

/** The points at the places asked, as SQL: PostHog's ORed point conditions. */
function atPoints(points: readonly HeatmapPoint[]): string {
	return `(${points
		.map(
			(point) =>
				`(${hundredths("h.")} = ${Math.trunc(point.x)} AND h.y * h.scale_factor = ${Math.trunc(point.y)} AND h.pointer_target_fixed = ${point.fixed ? "TRUE" : "FALSE"})`,
		)
		.join(" OR ")})`;
}

/** A page of the events behind points, newest first: PostHog's `events` endpoint's rows. */
export function heatmapEventsQuery(query: HeatmapEventsQuery, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { from, where, ctes, scans } = scoped(query, b);
	where.push(atPoints(query.points));
	const offset = Math.trunc(query.offset);
	const sql = `WITH ${[
		...ctes,
		`found AS (
    SELECT h.session_id AS session_id, h.distinct_id AS distinct_id, h.timestamp AS timestamp,
        ${across("h.")} AS pointer_relative_x, h.y * h.scale_factor AS pointer_y,
        h.current_url AS current_url, h.type AS type
    FROM ${from}
    WHERE ${where.join("\n      AND ")}
)`,
		`ranked AS (
    SELECT *, row_number() OVER (ORDER BY timestamp DESC, session_id, distinct_id) AS rn
    FROM found
)`,
	].join(",\n")}
SELECT session_id, distinct_id, timestamp, pointer_relative_x, pointer_y, current_url, type
FROM ranked
WHERE rn > ${offset} AND rn <= ${offset + Math.trunc(query.limit)}
ORDER BY rn`;
	return plan(sql, scans);
}

/**
 * How many events are behind the points: PostHog's `total_count`, each
 * counted as many as it stands for, as a heatmap counts them; and how many
 * were kept, `kept`, the rows a page of them is taken from.
 */
export function heatmapEventsCountQuery(query: HeatmapEventsQuery, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { from, where, ctes, scans } = scoped(query, b);
	where.push(atPoints(query.points));
	const sql = `${ctes.length ? `WITH ${ctes.join(",\n")}\n` : ""}SELECT sum(${weight("h")}) AS total, count(*) AS kept
FROM ${from}
WHERE ${where.join("\n  AND ")}`;
	return plan(sql, scans);
}
