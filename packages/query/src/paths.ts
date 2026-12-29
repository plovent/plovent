/**
 * Paths, on PostHog's definitions (API.md §5.11): the steps people take, a
 * session at a time, and how often each step follows another. Read from
 * PostHog's `products/product_analytics/backend/hogql_queries/paths/paths_query_runner.py`,
 * at 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2.
 *
 * - **A step** is an event's name; a `$pageview` its `$current_url`, cut of its
 *   query string with `strip_query_string` and of one trailing slash; a
 *   `$screen` its `$screen_name`. Then the cleaning filters' replacements, in
 *   order, then the first grouping whose wildcard pattern it matches.
 * - **A session** is a person's events with no gap of 30 minutes or more.
 * - **Repeats are one step**: of a run of the same step, the last is kept.
 * - **From a start, to an end**: with `start_point`, a session's path from its
 *   first time at that step; with `end_point`, up to its first time there;
 *   sessions without them are left out. Then `step_limit` steps: the first
 *   ones, or with an end the last ones, or with both the first and last half
 *   either side of a `...`.
 * - **An edge** is a step and the one after it, `n_from` to `n+1_to`; its value
 *   is how many sessions took it, and its time the average between the two:
 *   in a weighted project, each session as many as it stands for (`common.ts`'s
 *   `weight`), so a sampled session counts as the sessions it was kept for.
 *   The commonest `edge_limit` edges are kept, then only those reachable from
 *   a first step.
 *
 * - **Around a funnel's step**: only the events of those who reached it, or
 *   dropped before it, after their time there, before it, or between it and
 *   the step before; and a session is then events with no gap as long as
 *   the funnel's conversion window.
 *
 * PostHog builds each path as an array and cuts it with lambdas, which Basin
 * SQL lacks; window functions over each session say the same of each step.
 * Events that happened at the same instant are ordered by id, where PostHog's
 * order is whichever its arrays met them in.
 */

import { quantizeWindow } from "./catalog.ts";
import {
	built,
	overridesCte,
	overridesScan,
	overridesSince,
	PERSON,
	personJoins,
	personsNowCte,
	sideScans,
	someone,
	unique,
	weight,
	windowScanOf,
	windowSql,
} from "./common.ts";
import { literal } from "./dialect.ts";
import {
	expressionSql,
	filterColumns,
	type FilterNode,
	filterProperties,
	filterScans,
	filterSql,
	propertyColumns,
	propertyText,
	type RowContext,
	type SqlExpression,
} from "./filters.ts";
import { type FunnelQuery, funnelActorRows } from "./funnels.ts";
import { groupAliases, groupJoins, groupKeySql, groupScans, groupTypesOf } from "./groups.ts";
import { type ActorRows, matchedColumns } from "./actors.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

/** PostHog's `PathType`s, less HogQL. */
/** `sql`: a step is `sql`'s value, PostHog's `hogql` type with its `pathsHogQLExpression`. */
export type PathEventType = "$pageview" | "$screen" | "custom_event" | "sql";

export interface PathCleaning {
	/** An RE2 regular expression. */
	regex: string;
	/** Its replacement: `\1` and the like name the expression's groups. */
	alias: string;
}

export interface PathsQuery {
	window: TimeWindow;
	/** Which events make steps; all of them unless said. */
	include_event_types?: readonly PathEventType[];
	/** Steps left out, as their names or cut URLs. */
	exclude_events?: readonly string[];
	start_point?: string;
	end_point?: string;
	strip_query_string?: boolean;
	cleaning?: readonly PathCleaning[];
	/** Wildcard patterns: a step matching one is that pattern. */
	groupings?: readonly string[];
	step_limit: number;
	edge_limit: number;
	min_edge_weight?: number;
	max_edge_weight?: number;
	filters?: FilterNode;
	person_properties?: "at_event" | "current";
	/** A step's value where its event is not a page or a screen: PostHog's `pathsHogQLExpression`. */
	sql?: SqlExpression;
	/** PostHog's `funnelPathsFilter`: only paths around a funnel's step. */
	funnel?: FunnelPaths;
}

/** A conversion window's unit, as a funnel's is asked. */
export type ConversionUnit = "second" | "minute" | "hour" | "day" | "week" | "month";

/**
 * Paths around a funnel's step, as PostHog's `funnelPathsFilter`: the events
 * of those its step counts, as its actors are (`funnelActorRows`), each
 * person's or group's own way.
 */
export interface FunnelPaths {
	/** Its breakdown is not read: each who reached a step, once, as without it. */
	funnel: FunnelQuery;
	/** 1-based: who reached it; with `dropped`, who reached the step before and not it. */
	step: number;
	dropped?: boolean;
	/**
	 * PostHog's `funnelPathType`: `after` their time at the step — for those
	 * who dropped, from a conversion window after the step before; `before`
	 * it, up to it; `between` the step before and it.
	 */
	type: "after" | "before" | "between";
	/** The funnel's conversion window, as it was asked. */
	conversion: { value: number; unit: ConversionUnit };
}

/** PostHog's defaults: five steps, fifty edges. */
export const PATHS_DEFAULTS = { step_limit: 5, edge_limit: 50 } as const;

/** Seconds between events that start a new session: PostHog's 30 minutes. */
const SESSION_GAP_S = 30 * 60;

const UNIT_SECONDS = { second: 1, minute: 60, hour: 3600, day: 86_400, week: 604_800 } as const;

/** A conversion window, to add to a time: months as months, as ClickHouse's `INTERVAL n MONTH`. */
function windowInterval(conversion: FunnelPaths["conversion"]): string {
	const value = Math.trunc(conversion.value);
	return conversion.unit === "month"
		? `INTERVAL '${value} months'`
		: `INTERVAL '${value * UNIT_SECONDS[conversion.unit]} seconds'`;
}

/**
 * A conversion window, in seconds, as PostHog's paths measure a gap against
 * it: from 2018-01-01, so its months are that year's.
 */
function windowSeconds(conversion: FunnelPaths["conversion"]): number {
	const value = Math.trunc(conversion.value);
	if (conversion.unit === "month") return (Date.UTC(2018, value, 1) - Date.UTC(2018, 0, 1)) / 1000;
	return value * UNIT_SECONDS[conversion.unit];
}

/** A URL cut of its query string: from the first `?` to the next `#`, as ClickHouse's `cutQueryString`. */
export function stripQueryString(url: string): string {
	return url.replace(/\?[^#]*/, "");
}

/** A start or end point as a step is made: query string first, then one trailing slash. */
export function normalizeTarget(url: string, strip: boolean): string {
	const cut = strip ? stripQueryString(url) : url;
	return cut.length > 1 && cut.endsWith("/") ? cut.slice(0, -1) : cut;
}

/** A grouping's wildcard pattern as a regular expression: `*` is anything. */
function groupingRegex(grouping: string): string {
	return grouping.replace(/[.+?^${}()|[\]\\*]/g, (c) => (c === "*" ? ".*" : `\\${c}`));
}

/** Whether steps of this event type are made at all: PostHog's `_should_query_event`. */
function queried(query: PathsQuery, event: string): boolean {
	const types = query.include_event_types ?? [];
	if (types.length === 0) return !(query.exclude_events ?? []).includes(event);
	return (types as readonly string[]).includes(event);
}

export function pathsQuery(input: PathsQuery, given: BuildOptions): QueryPlan {
	return pathsBuilt(input, given) as QueryPlan;
}

/** Which of a path's numbers: an edge, by its source and its target, as its answer gives them; or either alone. */
export interface PathsCell {
	matched?: boolean;
	source?: string;
	target?: string;
}

/**
 * Who a path's number counts, as PostHog's paths `to_actors_query`
 * (`pathStartKey`, `pathEndKey`): each time a person took the edge, at the
 * time they reached its target — or every edge from a source, or into a
 * target.
 */
export function pathsActorRows(input: PathsQuery, cell: PathsCell, given: BuildOptions): ActorRows {
	return pathsBuilt(input, given, cell) as ActorRows;
}

function pathsBuilt(
	input: PathsQuery,
	given: BuildOptions,
	cell?: PathsCell,
): QueryPlan | ActorRows {
	// Rounded down to the roll interval, so the same question is the same SQL.
	const query: PathsQuery = { ...input, window: quantizeWindow(input.window, given) };
	const b = built(given);
	const { catalog, dialect, lag } = b;
	const current = query.person_properties === "current";
	const grouped = groupTypesOf(filterProperties(query.filters));
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		tables: b,
		groups: groupAliases(grouped),
	};
	const columns = new Set<string>([
		"project_id",
		"__ingest_ts",
		"timestamp",
		"person_key",
		"event",
		"event_id",
		"sample_interval",
	]);
	const read = (key: string) => {
		const property = { type: "event" as const, key };
		for (const column of propertyColumns(property, row)) columns.add(column);
		return propertyText(property, row);
	};

	// The step, as PostHog's `construct_event_hogql` makes it: an expression's value, where asked.
	let step = "e.event";
	if (query.sql && queried(query, "sql")) {
		step = `CAST((${expressionSql(query.sql, "e.", dialect)}) AS VARCHAR)`;
		for (const column of query.sql.columns) columns.add(column);
	}
	if (queried(query, "$pageview")) {
		let url = `coalesce(${read("$current_url")}, '')`;
		if (query.strip_query_string) url = `regexp_replace(${url}, '\\?[^#]*', '')`;
		step = `CASE WHEN e.event = '$pageview' THEN (CASE WHEN ends_with(${url}, '/') AND character_length(${url}) > 1 THEN left(${url}, character_length(${url}) - 1) ELSE ${url} END) ELSE ${step} END`;
	}
	if (queried(query, "$screen")) {
		step = `CASE WHEN e.event = '$screen' THEN ${read("$screen_name")} ELSE ${step} END`;
	}
	step = `coalesce(${step}, '')`;
	for (const cleaning of query.cleaning ?? []) {
		step = b.dialect.replaceAll(step, cleaning.regex, cleaning.alias);
	}
	if (query.groupings?.length) {
		const cases = query.groupings.map(
			(grouping) =>
				`WHEN ${dialect.regex(step, literal(groupingRegex(grouping)))} THEN ${literal(grouping)}`,
		);
		step = `CASE ${cases.join(" ")} ELSE ${step} END`;
	}

	// No one's events (`personOf`) make no path: each was kept on its own.
	const where = [windowSql(query.window, b, "e."), someone("e")];
	const types = query.include_event_types ?? [];
	if (types.length > 0) {
		// PostHog's: `sql` keeps no events to itself, so with another type it keeps that type's.
		const kinds = types.flatMap((type) =>
			type === "sql"
				? []
				: [
						type === "custom_event"
							? "NOT starts_with(e.event, '$')"
							: `e.event = ${literal(type)}`,
					],
		);
		if (kinds.length) where.push(`(${kinds.join(" OR ")})`);
	}
	if (query.filters) {
		where.push(filterSql(query.filters, row));
		for (const column of filterColumns(query.filters, row)) columns.add(column);
	}
	const now = current && filterProperties(query.filters).some((p) => p.type === "person");

	// Around a funnel's step: its actors, each event bound by its actor's time there.
	const bounded = query.funnel;
	let funnelRows: ActorRows | null = null;
	let funnelJoin = "";
	if (bounded) {
		const { breakdown: _, view: __, ...funnel } = bounded.funnel;
		funnelRows = funnelActorRows(
			funnel,
			{
				step: bounded.step,
				...(bounded.dropped ? { dropped: true } : {}),
				...(bounded.type === "between" ? { preceding: true } : {}),
			},
			given,
		);
		// The event's actor as the funnel's: its person, its group of the type, or an expression's value.
		const byValue = funnel.aggregation ? undefined : funnel.aggregation_sql?.expression;
		const actor = funnel.aggregation
			? groupKeySql(funnel.aggregation, "e.", dialect)
			: byValue
				? `nullif(CAST((${expressionSql(byValue, "e.", dialect)}) AS VARCHAR), '')`
				: PERSON;
		if (funnel.aggregation) columns.add("groups");
		if (byValue) for (const column of byValue.columns) columns.add(column);
		funnelJoin = `\n    JOIN funnel_actors fa ON fa.actor = ${actor}`;
		if (bounded.type === "between") {
			where.push("e.timestamp >= fa.preceding_ts", "e.timestamp <= fa.ts");
		} else if (bounded.type === "before") {
			where.push("e.timestamp <= fa.ts");
		} else {
			// After a drop-off: once the step could no longer have been reached.
			const later = bounded.dropped ? ` + ${windowInterval(bounded.conversion)}` : "";
			where.push(`e.timestamp >= fa.ts${later}`);
		}
	}
	const gap = bounded ? windowSeconds(bounded.conversion) : SESSION_GAP_S;
	const excluded = (query.exclude_events ?? []).map((event) =>
		query.strip_query_string ? stripQueryString(event) : event,
	);

	// An event stored twice keeps its id, so the step breaks a tie the two
	// can still make: every read, and every copy of a person, in one order.
	const order = "ORDER BY ts, id, item";
	const start = query.start_point
		? normalizeTarget(query.start_point, query.strip_query_string === true)
		: null;
	const end = query.end_point
		? normalizeTarget(query.end_point, query.strip_query_string === true)
		: null;
	const limit = Math.trunc(query.step_limit);
	const half = Math.floor(limit / 2);

	// One `overrides` and `persons_now` for both the paths and the funnel.
	const since = overridesSince([
		{ table: "events", columns: [], ...windowScanOf(query.window, lag, b.late) },
		...(funnelRows?.scans ?? []),
	]);
	// Carry the destination event through repeat collapsing and path bounds.
	const select = cell?.matched ? matchedColumns(columns) : "";
	const fields = cell?.matched ? ", msid, meid, mwid" : "";
	const shared = (cte: string) =>
		cte.startsWith("overrides AS") || cte.startsWith("persons_now AS");
	const funnelNow = funnelRows?.ctes.some((cte) => cte.startsWith("persons_now AS")) ?? false;
	const ctes = [
		overridesCte(b, since),
		...(now || funnelNow ? [personsNowCte(b)] : []),
		...(funnelRows
			? [...funnelRows.ctes.filter((cte) => !shared(cte)), `funnel_actors AS (${funnelRows.sql})`]
			: []),
		`stepped AS (
    SELECT ${PERSON} AS person, e.timestamp AS ts, e.event_id AS id, ${step} AS item, ${weight("e")} AS w${select}
    FROM ${catalog.events} e${personJoins(catalog, now)}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}${funnelJoin}
    WHERE ${where.join("\n      AND ")}
)`,
		`gaps AS (
    SELECT person, ts, id, item, w${fields},
        CASE WHEN lag(ts) OVER (PARTITION BY person ${order}) IS NULL
              OR date_part('epoch', ts) - date_part('epoch', lag(ts) OVER (PARTITION BY person ${order})) >= ${gap}
             THEN 1 ELSE 0 END AS starts
    FROM stepped${excluded.length ? `\n    WHERE item NOT IN (${excluded.map(literal).join(", ")})` : ""}
)`,
		`spans AS (
    SELECT person, ts, id, item, w${fields},
        sum(starts) OVER (PARTITION BY person ${order} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS session
    FROM gaps
)`,
		// Of a run of one step, the last.
		`compacted AS (
    SELECT person, session, ts, id, item, w${fields},
        lead(item) OVER (PARTITION BY person, session ${order}) AS following
    FROM spans
)`,
		`kept AS (
    SELECT person, session, ts, id, item, w${fields},
        row_number() OVER (PARTITION BY person, session ${order}) AS pos
    FROM compacted
    WHERE following IS NULL OR following <> item
)`,
	];

	// Each kept step's place in the path shown, and the step shown there.
	let placed: string;
	if (start && end) {
		ctes.push(
			`starts AS (
    SELECT person, session, min(CASE WHEN item = ${literal(start)} THEN pos END) AS first
    FROM kept GROUP BY person, session
)`,
			`bounds AS (
    SELECT k.person, k.session, s.first,
        min(CASE WHEN k.item = ${literal(end)} AND k.pos >= s.first THEN k.pos END) - s.first + 1 AS span
    FROM kept k JOIN starts s ON k.person = s.person AND k.session = s.session
    WHERE s.first IS NOT NULL
    GROUP BY k.person, k.session, s.first
)`,
			`relative AS (
    SELECT k.person, k.session, k.ts, k.id, k.item, k.w${fields}, k.pos - b.first + 1 AS rel, b.span
    FROM kept k JOIN bounds b ON k.person = b.person AND k.session = b.session
    WHERE b.span IS NOT NULL AND k.pos >= b.first AND k.pos - b.first + 1 <= b.span
)`,
		);
		// Too long, the first and last halves either side of `...`, which stands
		// where the step after the first half was.
		placed = `SELECT person, session, ts, id, w${fields},
        CASE WHEN span > ${limit} AND rel = ${half + 1} THEN '...' ELSE item END AS item,
        CASE WHEN span <= ${limit} OR rel <= ${half + 1} THEN rel ELSE rel - span + ${2 * half + 1} END AS n
    FROM relative
    WHERE span <= ${limit} OR rel <= ${half + 1} OR rel > span - ${half}`;
	} else if (start || end) {
		const point = (start ?? end) as string;
		ctes.push(`targets AS (
    SELECT person, session, min(CASE WHEN item = ${literal(point)} THEN pos END) AS at
    FROM kept GROUP BY person, session
)`);
		const join = `FROM kept k JOIN targets t ON k.person = t.person AND k.session = t.session
    WHERE t.at IS NOT NULL`;
		placed = start
			? `SELECT k.person, k.session, k.ts, k.id, k.item, k.w${fields}, k.pos - t.at + 1 AS n
    ${join} AND k.pos >= t.at AND k.pos - t.at < ${limit}`
			: `SELECT k.person, k.session, k.ts, k.id, k.item, k.w${fields}, k.pos - greatest(t.at - ${limit}, 0) AS n
    ${join} AND k.pos <= t.at AND k.pos > t.at - ${limit}`;
	} else {
		placed = `SELECT person, session, ts, id, item, w${fields}, pos AS n FROM kept WHERE pos <= ${limit}`;
	}
	ctes.push(
		`placed AS (
    ${placed}
)`,
		`edges AS (
    SELECT${cell ? ` person, ts${fields},` : ""}
        CAST(n - 1 AS VARCHAR) || '_' || lag(item) OVER (PARTITION BY person, session ORDER BY n) AS source,
        CAST(n AS VARCHAR) || '_' || item AS target,
        date_part('epoch', ts) - date_part('epoch', lag(ts) OVER (PARTITION BY person, session ORDER BY n)) AS seconds,
        min(w) OVER (PARTITION BY person, session) AS w
    FROM placed
)`,
	);
	const having: string[] = [];
	// Each session that took an edge counts as many as it stands for, its
	// least weight (`common.ts`'s `weight`); its time weighted as often.
	if (query.min_edge_weight) having.push(`sum(w) >= ${Math.trunc(query.min_edge_weight)}`);
	if (query.max_edge_weight) having.push(`sum(w) <= ${Math.trunc(query.max_edge_weight)}`);
	const sql = `WITH ${ctes.join(",\n")}
SELECT source, target, sum(w) AS value, sum(seconds * w) / sum(CASE WHEN seconds IS NOT NULL THEN w END) AS seconds
FROM edges
WHERE source IS NOT NULL
GROUP BY source, target${having.length ? `\nHAVING ${having.join(" AND ")}` : ""}
ORDER BY value DESC, source, target
LIMIT ${Math.trunc(query.edge_limit)}`;

	const scans: Scan[] = [
		{
			table: "events",
			columns: unique(columns),
			...windowScanOf(query.window, lag, b.late),
		},
		...filterScans(query.filters, b),
		...groupScans(grouped, b),
		...sideScans(1, now ? 1 : 0, since),
		// The funnel's, its overrides from where the paths' are.
		...(funnelRows?.scans ?? []).map((scan) =>
			scan.table === "person_overrides" ? overridesScan(scan.columns, since) : scan,
		),
	];
	if (cell) {
		const where = ["source IS NOT NULL"];
		if (cell.source !== undefined) where.push(`source = ${literal(cell.source)}`);
		if (cell.target !== undefined) where.push(`target = ${literal(cell.target)}`);
		return {
			ctes,
			...(cell.matched ? { matched: "events" as const } : {}),
			sql: `SELECT person AS actor, ts${fields} FROM edges WHERE ${where.join(" AND ")}`,
			funnelStage: funnelRows?.funnelStage,
			scans,
		};
	}
	return {
		sql,
		reads: unique(scans.filter((scan) => scan.table === "events").flatMap((scan) => scan.columns)),
		tables: unique(scans.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		funnelStage: funnelRows?.funnelStage,
		scans,
	};
}

export interface PathEdge {
	source: string;
	target: string;
	/** Sessions that took it. */
	value: number;
	/** The average time between its two steps, milliseconds. */
	average_conversion_time: number;
}

/**
 * The edges, as PostHog keeps them: only those reachable from a first step,
 * following the edges kept (`validate_results`).
 */
export function readPaths(rows: Array<Record<string, unknown>>): PathEdge[] {
	const edges = rows.map((row) => ({
		source: String(row.source),
		target: String(row.target),
		value: Number(row.value),
		average_conversion_time: Number(row.seconds) * 1000,
	}));
	const next = new Map<string, string[]>();
	const stack: string[] = [];
	for (const edge of edges) {
		next.set(edge.source, [...(next.get(edge.source) ?? []), edge.target]);
		if (edge.source.startsWith("1_")) stack.push(edge.source);
	}
	const seen = new Set<string>();
	while (stack.length > 0) {
		const node = stack.pop() as string;
		seen.add(node);
		for (const target of next.get(node) ?? []) if (!seen.has(target)) stack.push(target);
	}
	return edges.filter((edge) => seen.has(edge.source));
}
