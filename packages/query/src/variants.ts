/**
 * An experiment's variants seen as their visitors saw them (API.md §5.18, the
 * internal plan's C3): the recordings of a variant's sessions, from
 * its people's first exposure on, each said converted or not by the
 * experiment's metric, and with an error or a rage click or not; and a
 * variant's heatmap, its points per 1,000 of its exposed sessions.
 *
 * Who is in a variant is the experiment's own reading (`experiments.ts`):
 * its exposures, as its results count them, so a bot-marked first exposure,
 * one exposed to two variants, a global holdout's people, a call that split
 * no one and, unless the experiment splits them by visit day, a cookieless
 * visitor held in its control, are in no variant here as there. Their
 * sessions are those of their events, `$session_id`, from their first
 * exposure to the experiment's end. A group experiment's units are groups,
 * whose sessions are no one's: refused.
 *
 * Each heatmap point and recording's block also says which arms its visitor
 * was in when it was taken (`exposures`, `@plovent/schema`): a heatmap's
 * points are the variant's where both agree, so a point taken before a
 * visitor came to the experiment, or in another variant, is not counted.
 * The column alone is `exposureArmSql`, which the `heatmap` and `recordings`
 * questions filter by without reading events.
 */

import { EXPOSURE_COOKIELESS } from "@plovent/schema";
import {
	type Built,
	built,
	overridesCte,
	overridesSince,
	PERSON,
	personJoins,
	projectWhere,
	windowScanOf,
	windowSql,
} from "./common.ts";
import { literal, timestamp } from "./dialect.ts";
import {
	COOKIELESS_SEGMENT,
	type ExperimentMetric,
	type ExperimentScope,
	experimentExposuresQuery,
	experimentQuery,
} from "./experiments.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

/** An experiment's arm, as the `exposures` column names it. */
export interface ExposureArm {
	flag: string;
	variant: string;
	/**
	 * Whether a cookieless visitor's rows count: only where the experiment
	 * splits them by visit day. Otherwise it holds them in its control, so
	 * they are in no variant's view, the control's either.
	 */
	cookieless?: boolean;
}

/** Whether a row's `exposures` (`column`, SQL) names the arm, a cookieless visitor's only where asked. */
export function exposureArmSql(
	column: string,
	arm: ExposureArm,
	b: Pick<Built, "dialect">,
): string {
	const named = `${b.dialect.jsonText(column, literal(arm.flag))} = ${literal(arm.variant)}`;
	if (arm.cookieless) return named;
	return `(${named} AND ${b.dialect.jsonText(column, literal(EXPOSURE_COOKIELESS))} IS NULL)`;
}

/** A variant of an experiment, as its own results read who was in it. */
export interface VariantScope {
	scope: ExperimentScope;
	/** The variant's key. */
	variant: string;
	/** The metric whose conversion each session's person is said to have made; none for a heatmap. */
	metric?: ExperimentMetric;
}

/** CTEs and what they read: put after the overrides, which the caller writes once. */
export interface VariantCtes {
	ctes: string[];
	scans: Scan[];
}

/**
 * The CTEs a plan of `experiments.ts` is built of, less its own overrides
 * and its select: its `exposures`, and with a metric its `entity_metrics`.
 */
function experimentCtes(plan: QueryPlan): string {
	const head = "WITH overrides AS (";
	const start = plan.sql.indexOf("\n),\n");
	const end = plan.sql.lastIndexOf(")\nSELECT ");
	if (!plan.sql.startsWith(head) || start < 0 || end < start) {
		throw new Error("an experiment's plan is not the overrides, its CTEs and a select");
	}
	return plan.sql.slice(start + 4, end + 1);
}

/** The window an experiment's sessions are read over: its start to its end, the end included. */
const sessionWindow = (scope: ExperimentScope): TimeWindow => ({
	from: scope.from,
	to: new Date(scope.to.getTime() + 1),
});

/**
 * A funnel's exposed as `exposures`, where its plan has none: with no
 * activation it reads its exposures and its steps in one scan (`fev`, whose
 * first step is the exposure), and keeps who is in which variant as `farm`,
 * less the bots and the visits carried over. Each of `farm`'s with their
 * first exposure, the first row that was one: the funnel's own reading, so
 * its events are read once.
 */
function funnelExposures(scope: ExperimentScope): string[] {
	const segment = scope.cookieless ? `, a.${COOKIELESS_SEGMENT}` : "";
	return [
		"funnel_firsts AS (SELECT person, min(ts) AS first_exposure_time FROM fev WHERE s1 = 1 GROUP BY person)",
		`exposures AS (
    SELECT a.person AS entity_id, a.variant, a.weight${segment}, f.first_exposure_time
    FROM farm a
    JOIN funnel_firsts f ON f.person = a.person
)`,
	];
}

/**
 * Whether a row of the metric's `entity_metrics`, `m`, converted, as SQL:
 * what the metric itself counts as its success, of each exposed one from
 * their first exposure. A funnel's, its last step reached; a mean's, its
 * threshold where it has one, else a value over 0; a ratio's, a numerator
 * over 0, as a ratio has no success of its own and its numerator is what it
 * counts; a retention's, returned in its window. One with no row, a
 * retention's who never started, did not.
 */
function convertedSql(metric: ExperimentMetric): string {
	switch (metric.kind) {
		case "funnel":
			// `k`, the furthest step reached, the exposure the first.
			return `m.k >= ${metric.steps.length + 1}`;
		case "ratio":
			return "m.nvalue > 0";
		case "mean":
			return metric.threshold === undefined
				? "m.value > 0"
				: `m.value >= ${Number(metric.threshold)}`;
		case "retention":
			return "m.value > 0";
	}
}

/**
 * The variant's people and their sessions, as CTEs: `arm_entities`, each
 * exposed one in the variant with their first exposure, their weight and,
 * with a metric, whether they converted (`convertedSql`); and
 * `arm_sessions`, each session of theirs from their first exposure, with
 * when it first did anything after it, and whether it had a rage click or
 * an exception.
 */
export function variantCtes(variant: VariantScope, given: BuildOptions): VariantCtes {
	const { scope } = variant;
	if (scope.group !== undefined) {
		throw new Error("A group experiment's units are groups, whose sessions are no one's");
	}
	const b = built(given);
	const { metric } = variant;
	const plan = metric
		? experimentQuery(scope, metric, given)
		: experimentExposuresQuery(scope, "UTC", given);
	// Every plan has `exposures` but a funnel's without activation.
	const exposed =
		metric?.kind === "funnel" && scope.activation === undefined ? funnelExposures(scope) : [];
	const held =
		scope.cookieless === "control" ? `\n      AND x.${COOKIELESS_SEGMENT} <> 'cookieless'` : "";
	const converted = metric
		? `max(CASE WHEN ${convertedSql(metric)} THEN 1 ELSE 0 END)`
		: "CAST(NULL AS INTEGER)";
	const metrics = metric ? "\n    LEFT JOIN entity_metrics m ON m.entity_id = x.entity_id" : "";
	const window = sessionWindow(scope);
	const { catalog } = b;
	return {
		ctes: [
			experimentCtes(plan),
			...exposed,
			`arm_entities AS (
    SELECT x.entity_id, min(x.first_exposure_time) AS first_exposure_time, min(x.weight) AS weight,
        ${converted} AS converted
    FROM exposures x${metrics}
    WHERE x.variant = ${literal(variant.variant)}${held}
    GROUP BY x.entity_id
)`,
			`arm_sessions AS (
    SELECT e.session_id AS session_id, min(a.entity_id) AS entity_id,
        min(a.first_exposure_time) AS first_exposure_time, min(a.weight) AS weight,
        max(a.converted) AS converted, min(e.timestamp) AS first_seen,
        max(CASE WHEN e.event = '$rageclick' THEN 1 ELSE 0 END) AS rageclick,
        max(CASE WHEN e.event = '$exception' THEN 1 ELSE 0 END) AS exception
    FROM ${catalog.events} e${personJoins(catalog, false)}
    JOIN arm_entities a ON a.entity_id = ${PERSON}
    WHERE ${windowSql(window, b, "e.")}
      AND e.session_id IS NOT NULL
      AND e.session_id <> ''
      AND e.timestamp >= a.first_exposure_time
    GROUP BY e.session_id
)`,
		],
		scans: [
			...(plan.scans ?? []),
			{
				table: "events",
				columns: ["project_id", "session_id", "timestamp", "event", "person_key", "__ingest_ts"],
				...windowScanOf(window, b.lag, b.late),
			},
		],
	};
}

/** The overrides the CTEs' events need, written first. */
function withOverrides(b: Built, ctes: VariantCtes): string[] {
	const events = ctes.scans.filter((scan) => scan.table === "events");
	return [overridesCte(b, overridesSince(events)), ...ctes.ctes];
}

function planOf(sql: string, scans: Scan[]): QueryPlan {
	const unique = <T>(xs: T[]) => [...new Set(xs)];
	return {
		sql,
		reads: unique(scans.filter((scan) => scan.table === "events").flatMap((scan) => scan.columns)),
		tables: unique(scans.map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}

/** How many sessions the variant's exposed had, weighted: a heatmap's per-1,000 is of these. */
export function variantSessionsQuery(variant: VariantScope, given: BuildOptions): QueryPlan {
	const b = built(given);
	const ctes = variantCtes(variant, given);
	return planOf(
		`WITH ${withOverrides(b, ctes).join(",\n")}
SELECT count(*) AS sessions, coalesce(sum(weight), 0) AS weighted, count(DISTINCT entity_id) AS people
FROM arm_sessions`,
		ctes.scans,
	);
}

/** What a variant's recordings are narrowed to: PostHog's lists have none of these. */
export type VariantReplayFilter = "converted" | "not_converted" | "error" | "rageclick";

export interface VariantReplaysQuery extends VariantScope {
	filter?: VariantReplayFilter;
	/**
	 * Only recordings that went to this page, as its blocks' `urls` name it,
	 * whole: a variant's heatmap is laid over one of these.
	 */
	page?: string;
	limit: number;
	/** Now, epoch ms: a recording expired by then is left out. */
	now: number;
}

/** A block's row arrives this long after its session at most: its longest, a day, and capture's 7. */
const ARRIVED_AFTER_MS = 8 * 86_400_000;
const ARRIVED_BEFORE_MS = 3_600_000;

/**
 * The variant's recordings, newest first, a page and one more: each of its
 * sessions with a recording that runs past the person's first exposure, not
 * deleted or expired, with when they were first exposed and what the session
 * held. An error is an `$exception` in the session or a console error in its
 * recording; a rage click, a `$rageclick`, as PostHog's frustration signals
 * read them (`frustrated.ts`).
 */
export function variantReplaysQuery(query: VariantReplaysQuery, given: BuildOptions): QueryPlan {
	const b = built(given);
	const ctes = variantCtes(query, given);
	const { scope } = query;
	const arrivals: TimeWindow = {
		from: new Date(scope.from.getTime() - ARRIVED_BEFORE_MS),
		to: new Date(Math.min(scope.to.getTime() + ARRIVED_AFTER_MS, query.now + ARRIVED_BEFORE_MS)),
	};
	const scans: Scan[] = [
		...ctes.scans,
		{
			table: "recordings",
			columns: [
				"project_id",
				"session_id",
				"block_key",
				"distinct_id",
				"first_timestamp",
				"last_timestamp",
				"first_url",
				"console_error_count",
				"retention_period_days",
				"is_deleted",
				"exposures",
				...(query.page === undefined ? [] : ["urls"]),
				"__ingest_ts",
			],
			ingest: arrivals,
		},
	];
	const where = ["r.is_deleted = 0", "r.end_time >= s.first_exposure_time"];
	where.push(
		`date_part('epoch', date_trunc('day', r.start_time)) + r.retention_period_days * 86400 >= ${Math.floor(query.now / 1000)}`,
	);
	const error = "CASE WHEN s.exception = 1 OR r.console_errors > 0 THEN 1 ELSE 0 END";
	// A page among a block's, as its JSON array writes it: whole, never part of another.
	const onPage =
		query.page === undefined
			? ""
			: `,\n        max(CASE WHEN strpos(r.urls, ${literal(JSON.stringify(query.page))}) > 0 THEN 1 ELSE 0 END) AS on_page`;
	if (query.page !== undefined) where.push("r.on_page = 1");
	switch (query.filter) {
		case "converted":
			where.push("s.converted = 1");
			break;
		case "not_converted":
			where.push("coalesce(s.converted, 0) = 0");
			break;
		case "error":
			where.push(`${error} = 1`);
			break;
		case "rageclick":
			where.push("s.rageclick = 1");
			break;
		case undefined:
			break;
	}
	const sql = `WITH ${[
		...withOverrides(b, ctes),
		`arm_blocks AS (
    SELECT r.session_id, r.block_key, min(r.distinct_id) AS distinct_id,
        min(r.first_timestamp) AS first_timestamp, max(r.last_timestamp) AS last_timestamp,
        min(r.first_url) AS first_url, max(r.console_error_count) AS console_error_count,
        max(r.retention_period_days) AS retention_period_days, max(r.is_deleted) AS is_deleted,
        max(r.exposures) AS exposures${onPage}
    FROM ${b.catalog.recordings} r
    WHERE ${projectWhere(b.project, "r.")}
      AND r.__ingest_ts >= ${timestamp(arrivals.from)}
      AND r.__ingest_ts < ${timestamp(arrivals.to)}
      AND r.session_id IN (SELECT session_id FROM arm_sessions)
    GROUP BY r.session_id, r.block_key
)`,
		`arm_recordings AS (
    SELECT session_id, min(distinct_id) AS distinct_id,
        min(first_timestamp) AS start_time, max(last_timestamp) AS end_time,
        ${b.dialect.first("first_url", "first_url IS NULL, first_timestamp")} AS first_url,
        sum(console_error_count) AS console_errors,
        max(retention_period_days) AS retention_period_days, max(is_deleted) AS is_deleted,
        ${b.dialect.first("exposures", "exposures IS NULL, first_timestamp DESC")} AS exposures${query.page === undefined ? "" : ",\n        max(on_page) AS on_page"}
    FROM arm_blocks
    GROUP BY session_id
)`,
	].join(",\n")}
SELECT s.session_id, r.distinct_id, r.start_time, r.end_time,
    CAST(date_part('epoch', date_trunc('second', r.end_time)) AS BIGINT)
        - CAST(date_part('epoch', date_trunc('second', r.start_time)) AS BIGINT) AS duration,
    r.first_url, s.first_exposure_time, s.converted, ${error} AS error, s.rageclick, r.exposures
FROM arm_sessions s
JOIN arm_recordings r ON r.session_id = s.session_id
WHERE ${where.join("\n  AND ")}
ORDER BY r.start_time DESC, s.session_id DESC
LIMIT ${Math.trunc(query.limit) + 1}`;
	return planOf(sql, scans);
}

/** A row of `variantReplaysQuery`, as read. */
export interface VariantReplay {
	session_id: string;
	distinct_id: string;
	start_time: string;
	end_time: string;
	duration: number;
	first_url: string | null;
	first_exposure_time: string;
	/** Null where no metric was read. */
	converted: boolean | null;
	error: boolean;
	rageclick: boolean;
	/** The arms its recorder said it was in (`exposures`), parsed; null where it said none. */
	exposures: Record<string, unknown> | null;
}

const text = (value: unknown): string =>
	value instanceof Date ? value.toISOString() : String(value).replace(" ", "T");

/** The rows of a page of a variant's recordings, and whether there are more. */
export function readVariantReplays(
	query: Pick<VariantReplaysQuery, "limit">,
	rows: ReadonlyArray<Record<string, unknown>>,
): { rows: VariantReplay[]; has_more: boolean } {
	const more = rows.length > query.limit;
	const kept = more ? rows.slice(0, query.limit) : rows;
	return {
		rows: kept.map((row) => {
			let exposures: Record<string, unknown> | null = null;
			if (typeof row.exposures === "string") {
				try {
					exposures = JSON.parse(row.exposures) as Record<string, unknown>;
				} catch {
					exposures = null;
				}
			}
			return {
				session_id: String(row.session_id),
				distinct_id: String(row.distinct_id),
				start_time: text(row.start_time),
				end_time: text(row.end_time),
				duration: Number(row.duration),
				first_url:
					row.first_url === null || row.first_url === undefined ? null : String(row.first_url),
				first_exposure_time: text(row.first_exposure_time),
				converted:
					row.converted === null || row.converted === undefined
						? null
						: Number(row.converted) === 1,
				error: Number(row.error) === 1,
				rageclick: Number(row.rageclick) === 1,
				exposures,
			};
		}),
		has_more: more,
	};
}
