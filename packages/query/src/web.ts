/**
 * Web analytics, on PostHog's definitions (`products/web_analytics/backend/
 * hogql_queries/` at 6e7cc9f): the overview's figures, and the stats table's
 * breakdowns. Both read sessions (`sessions.ts`).
 *
 * ## The overview (`web_overview.py`)
 *
 * Its page and screen views are counted per session, from the window's
 * events that pass the filters, and each session is credited to the period
 * its first event fell in, whatever else of it came in the window. So a
 * session begun before the window is not counted, and one begun in the
 * period before counts there with all its views. Events in no session are
 * not counted at all.
 * - visitors: the people of those sessions, each once;
 * - views: those views;
 * - sessions: those sessions;
 * - session duration: their mean duration, whole sessions, in seconds;
 * - bounce rate: their bounce rate, as a fraction (the API's percent).
 *
 * With a conversion goal, as PostHog's: unless a filter reads a session,
 * visitors are the plain overview's, and the goal's events are counted by
 * their own time, with no session to credit (its split path). With one,
 * goal events are among each session's, and a session that has only those
 * still counts its visitor (its join path).
 *
 * ## Weights
 *
 * Every figure is of the visitors a sampled project's stand for (`weight`):
 * each session carries its events' least weight, its visitor's, and counts
 * as many; its views and conversions are its own, counted as many times; a
 * visitor, or a converter, counts their weight once (`firstWeight`); a
 * duration, a bounce rate or a time on page is the mean or the percentile
 * of the copies. A page, a channel or any other value is shared by the
 * copies, and a row once.
 */

import { quantizeWindow } from "./catalog.ts";
import {
	type Built,
	built,
	overridesCte,
	overridesSince,
	PERSON,
	personJoins,
	personsNowCte,
	sideScans,
	unique,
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
	filterSql,
	propertyColumns,
	propertyText,
	type RowContext,
} from "./filters.ts";
import { groupAliases, groupJoins, groupScans, groupTypesOf } from "./groups.ts";
import { pythonRound } from "./rounding.ts";
import { BOUNCE_SECONDS, domainSql, pathSql, sessionIdSql, sessionsCtes } from "./sessions.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

/**
 * A row as many times as `weight` says, as an item of a select list: each
 * copy one more row, so a quantile of the rows is the one of the events or
 * sessions they stand for, exactly, with each engine's own percentile and
 * its own interpolation (`weights.fixture.ts`). `unnest` in the select list,
 * which Basin SQL's engine takes as DuckDB does; as a table it refuses it.
 * The rows a quantile reads are as many as there were before sampling.
 */
export function copiesOf(weight: string): string {
	return `unnest(range(0, ${weight}))`;
}

/**
 * The weight of a distinct value's first row, else 0, as a column of a
 * select over rows weighted `w`: so the column's sum is the weights' of the
 * distinct values of `value`, each once — a count distinct of the people or
 * sessions the rows stand for, as each of those is one weight. Within
 * `partition`, where the sum is taken by it. A null is no value. The
 * greatest of a value's rows: a visitor's own rows are all their weight,
 * and a row of the events in no session, which is one visitor's of many,
 * weighs 1 (`webStatsQuery`), so a visitor in it and in sessions of their
 * own counts as their copies do.
 */
export function firstWeight(value: string, partition: readonly string[] = [], w = "w"): string {
	const by = [...partition, `(${value})`].join(", ");
	return `CASE WHEN (${value}) IS NOT NULL AND row_number() OVER (PARTITION BY ${by} ORDER BY ${w} DESC) = 1 THEN ${w} ELSE 0 END`;
}

/** The mean of `value` over rows weighted `w`, its nulls left out, as `avg` is of the copies. */
function weightedMean(value: string, w = "w"): string {
	return `CAST(sum((${value}) * ${w}) AS DOUBLE) / sum(CASE WHEN (${value}) IS NOT NULL THEN ${w} END)`;
}

/**
 * A conversion goal: an event, as PostHog's `customEventName`, or an action,
 * as its `actionId` — then the event is null, and the action among the filters.
 */
export interface WebGoal {
	event: string | null;
	filters?: FilterNode;
}

/** A goal's events, as SQL over an events row. */
function goalSqlOf(goal: WebGoal, row: RowContext): string {
	const parts = [
		...(goal.event === null ? [] : [`e.event = ${literal(goal.event)}`]),
		...(goal.filters ? [filterSql(goal.filters, row)] : []),
	];
	return parts.length === 0 ? "TRUE" : `(${parts.join(" AND ")})`;
}

export interface WebOverviewQuery {
	window: TimeWindow;
	/** The period compared with: PostHog's `compareFilter`. */
	previous?: TimeWindow;
	/** Event, person, cohort and session filters, as PostHog's `properties`. */
	filters?: FilterNode;
	goal?: WebGoal;
	person_properties?: "at_event" | "current";
	bounce_seconds?: number;
}

/** Whether any filter reads a session. */
function readsSessions(...nodes: Array<FilterNode | undefined>): boolean {
	return nodes.some((node) =>
		filterProperties(node).some((property) => property.type === "session"),
	);
}

/** `ts` within a window, as SQL over a column. */
function within(column: string, window: TimeWindow): string {
	const iso = (at: Date) => `TIMESTAMP '${at.toISOString().replace("T", " ").replace("Z", "")}'`;
	return `(${column} >= ${iso(window.from)} AND ${column} < ${iso(window.to)})`;
}

/** The overview's plan: one row, `readWebOverview` reads it. */
export function webOverviewQuery(input: WebOverviewQuery, given: BuildOptions): QueryPlan {
	const query: WebOverviewQuery = {
		...input,
		window: quantizeWindow(input.window, given),
		...(input.previous ? { previous: quantizeWindow(input.previous, given) } : {}),
	};
	const b: Built = built(given);
	const { catalog, dialect, lag } = b;
	const periods = [query.window, ...(query.previous ? [query.previous] : [])];
	const span: TimeWindow = {
		from: new Date(Math.min(...periods.map((w) => w.from.getTime()))),
		to: new Date(Math.max(...periods.map((w) => w.to.getTime()))),
	};
	const goal = query.goal;
	const joined = readsSessions(query.filters, goal?.filters);
	const current =
		query.person_properties === "current" &&
		[...filterProperties(query.filters), ...filterProperties(goal?.filters)].some(
			(property) => property.type === "person",
		);
	const joins = new CohortJoins(PERSON, b);
	const grouped = groupTypesOf([
		...filterProperties(query.filters),
		...filterProperties(goal?.filters),
	]);
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		joins,
		session: "s.",
		groups: groupAliases(grouped),
	};
	const columns = new Set([
		"project_id",
		"person_key",
		"timestamp",
		"event",
		"session_id",
		"__ingest_ts",
		"sample_interval",
	]);
	for (const node of [query.filters, goal?.filters])
		for (const column of filterColumns(node, row)) columns.add(column);
	const goalSql = goal ? goalSqlOf(goal, row) : null;
	const views = "e.event IN ('$pageview', '$screen')";
	const cur = (column: string) => within(column, query.window);
	const prev = (column: string) => (query.previous ? within(column, query.previous) : "FALSE");

	const sessions = sessionsCtes(span, b, {
		...(joined && filterProperties(query.filters).some((p) => p.key === "$channel_type")
			? { channel: true }
			: {}),
		bounceSeconds: query.bounce_seconds ?? BOUNCE_SECONDS,
	});
	const eventsScan: Scan = {
		table: "events",
		columns: unique([...columns]),
		...windowScanOf(span, lag, b.late),
	};
	const since = overridesSince([eventsScan]);
	const ctes = [overridesCte(b, since)];
	if (current) ctes.push(personsNowCte(b));
	ctes.push(...sessions.ctes);
	const where = [
		windowSql(span, b, "e."),
		`(${cur("e.timestamp")} OR ${prev("e.timestamp")})`,
		sessionIdSql("e.session_id", b),
	];
	if (query.filters) where.push(filterSql(query.filters, row));
	// The views, and where goal events join sessions, the goal's.
	const counted = goalSql && joined ? `(${views} OR ${goalSql})` : views;
	ctes.push(`wev AS (
    SELECT ${PERSON} AS person, s.sid AS sid, e.event AS event, s.start_ts AS start_ts, ${weight("e")} AS w,
        s.duration AS duration, s.is_bounce AS is_bounce${goalSql && joined ? `, CASE WHEN ${goalSql} THEN 1 ELSE 0 END AS goal` : ""}
    FROM ${catalog.events} e${personJoins(catalog, current)}${joins.sql()}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}
    JOIN sessions s ON s.sid = lower(e.session_id)
    WHERE ${[...where, counted].join("\n      AND ")}
)`);
	ctes.push(`per AS (
    SELECT sid, min(person) AS person, min(start_ts) AS start_ts, min(duration) AS duration, min(w) AS w,
        min(is_bounce) AS is_bounce, sum(CASE WHEN event IN ('$pageview', '$screen') THEN 1 ELSE 0 END) AS views${
					goalSql && joined
						? ", sum(goal) AS conversions, min(CASE WHEN goal = 1 THEN person END) AS converter"
						: ""
				}
    FROM wev
    GROUP BY sid
)`);
	const metric = (name: string, by: (column: string) => string, sql: (when: string) => string) => [
		`${sql(by("start_ts"))} AS ${name}`,
	];
	const both = (name: string, sql: (when: string) => string) => [
		...metric(name, cur, sql),
		...metric(`previous_${name}`, prev, sql),
	];
	// Each visitor and converter of each period once, at their weight.
	const firsts = [
		`${firstWeight(`CASE WHEN ${cur("start_ts")} THEN person END`)} AS visitor_w`,
		`${firstWeight(`CASE WHEN ${prev("start_ts")} THEN person END`)} AS previous_visitor_w`,
	];
	const select = [
		"coalesce(sum(visitor_w), 0) AS visitors",
		"coalesce(sum(previous_visitor_w), 0) AS previous_visitors",
		...both("views", (when) => `sum(CASE WHEN ${when} THEN views * w ELSE 0 END)`),
		...both("sessions", (when) => `sum(CASE WHEN ${when} THEN w ELSE 0 END)`),
		...both("duration", (when) => weightedMean(`CASE WHEN ${when} THEN duration END`)),
		...both("bounce_rate", (when) => weightedMean(`CASE WHEN ${when} THEN is_bounce END`)),
	];
	if (goalSql && joined) {
		firsts.push(
			`${firstWeight(`CASE WHEN ${cur("start_ts")} THEN converter END`)} AS converter_w`,
			`${firstWeight(`CASE WHEN ${prev("start_ts")} THEN converter END`)} AS previous_converter_w`,
		);
		select.push(
			...both("conversions", (when) => `sum(CASE WHEN ${when} THEN conversions * w ELSE 0 END)`),
			"coalesce(sum(converter_w), 0) AS converters",
			"coalesce(sum(previous_converter_w), 0) AS previous_converters",
		);
	}
	ctes.push(`ranked AS (SELECT *, ${firsts.join(",\n        ")} FROM per)`);
	let sql = `SELECT ${select.join(",\n    ")}\nFROM ranked`;
	let reads = 2;
	if (goalSql && !joined) {
		// PostHog's split path: the goal's events by their own time, in any session.
		ctes.push(`goal_events AS (
    SELECT ${PERSON} AS person, e.timestamp AS ts, ${weight("e")} AS w
    FROM ${catalog.events} e${personJoins(catalog, current)}${joins.sql()}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}
    WHERE ${[...where, goalSql].join("\n      AND ")}
)`);
		ctes.push(`goals AS (
    SELECT coalesce(sum(CASE WHEN ${cur("ts")} THEN w END), 0) AS conversions,
        coalesce(sum(CASE WHEN ${prev("ts")} THEN w END), 0) AS previous_conversions,
        coalesce(sum(converter_w), 0) AS converters,
        coalesce(sum(previous_converter_w), 0) AS previous_converters
    FROM (SELECT *, ${firstWeight(`CASE WHEN ${cur("ts")} THEN person END`)} AS converter_w,
        ${firstWeight(`CASE WHEN ${prev("ts")} THEN person END`)} AS previous_converter_w
        FROM goal_events) g
)`);
		sql = `SELECT o.*, g.* FROM (${sql}) o CROSS JOIN goals g`;
		reads = 3;
	}
	const scans = [eventsScan, sessions.scan, ...(reads === 3 ? [eventsScan] : [])];
	const all = [
		...scans,
		...sideScans(reads - 1, current ? reads - 1 : 0, since),
		...Array.from({ length: reads - 1 }, () => [...joins.scans(), ...groupScans(grouped)]).flat(),
	];
	return {
		sql: `WITH ${ctes.join(",\n")}\n${sql}`,
		reads: unique([...eventsScan.columns, ...sessions.scan.columns]),
		tables: unique(all.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans: all,
	};
}

/** One of the overview's figures, as PostHog's `WebOverviewItem`. */
export interface WebOverviewItem {
	key: string;
	kind: "unit" | "duration_s" | "percentage";
	value: number | null;
	previous: number | null;
	change_from_previous_pct: number | null;
	is_increase_bad: boolean | null;
}

/** The overview's row as PostHog's items; percentages as percent. */
export function readWebOverview(
	query: WebOverviewQuery,
	rows: Array<Record<string, unknown>>,
): WebOverviewItem[] {
	const row = rows[0] ?? {};
	const number = (key: string): number | null => {
		const value = row[key];
		if (value === null || value === undefined) return null;
		const n = Number(value);
		return Number.isNaN(n) ? null : n;
	};
	const compare = query.previous !== undefined;
	const item = (
		key: string,
		kind: WebOverviewItem["kind"],
		value: number | null,
		previous: number | null,
		bad: boolean | null = null,
	): WebOverviewItem => {
		const scale = (x: number | null) => (x === null ? null : kind === "percentage" ? x * 100 : x);
		const v = scale(value);
		const p = compare ? scale(previous) : null;
		return {
			key,
			kind,
			value: v,
			previous: p,
			change_from_previous_pct:
				v === null || p === null || p === 0 ? null : pythonRound((100 * (v - p)) / p),
			is_increase_bad: bad,
		};
	};
	const visitors = number("visitors") ?? 0;
	const previousVisitors = number("previous_visitors") ?? 0;
	if (query.goal) {
		const conversions = number("conversions") ?? 0;
		const converters = number("converters") ?? 0;
		const previousConverters = number("previous_converters") ?? 0;
		return [
			item("visitors", "unit", visitors, previousVisitors),
			item("total conversions", "unit", conversions, number("previous_conversions") ?? 0),
			item("unique conversions", "unit", converters, previousConverters),
			item(
				"conversion rate",
				"percentage",
				visitors === 0 ? null : converters / visitors,
				previousVisitors === 0 ? null : previousConverters / previousVisitors,
			),
		];
	}
	return [
		item("visitors", "unit", visitors, previousVisitors),
		item("views", "unit", number("views") ?? 0, number("previous_views") ?? 0),
		item("sessions", "unit", number("sessions") ?? 0, number("previous_sessions") ?? 0),
		item("session duration", "duration_s", number("duration"), number("previous_duration")),
		item("bounce rate", "percentage", number("bounce_rate"), number("previous_bounce_rate"), true),
	];
}

// ---------------------------------------------------------------------------
// The stats table (`stats_table.py`, `stats_table_strategies.py`).

/** PostHog's `WebStatsBreakdown`, as each is named here. */
export type WebBreakdown =
	| "page"
	| "initial_page"
	| "exit_page"
	| "exit_click"
	| "previous_page"
	| "screen_name"
	| "initial_channel_type"
	| "initial_referring_domain"
	| "initial_referring_url"
	| "initial_utm_source"
	| "initial_utm_medium"
	| "initial_utm_campaign"
	| "initial_utm_term"
	| "initial_utm_content"
	| "initial_utm_source_medium_campaign"
	| "browser"
	| "in_app_browser"
	| "os"
	| "device_type"
	| "country"
	| "region"
	| "city"
	| "viewport"
	| "language"
	| "timezone"
	| "frustration_metrics";

/** PostHog's `orderBy` fields, as named here. */
export type WebOrderField =
	| "visitors"
	| "views"
	| "bounce_rate"
	| "total_conversions"
	| "unique_conversions"
	| "conversion_rate"
	| "rage_clicks"
	| "dead_clicks"
	| "errors";

/** The frustration metrics' figures: each its event, PostHog's `FrustrationMetrics`. */
const FRUSTRATIONS = [
	["rage_clicks", "$rageclick"],
	["dead_clicks", "$dead_click"],
	["errors", "$exception"],
] as const;

/** Their order, PostHog's: errors, then rage clicks, then dead clicks. */
const FRUSTRATION_ORDER = ["errors", "rage_clicks", "dead_clicks"] as const;

export interface WebStatsQuery {
	window: TimeWindow;
	previous?: TimeWindow;
	breakdown: WebBreakdown;
	filters?: FilterNode;
	goal?: WebGoal;
	include_bounce_rate?: boolean;
	include_avg_time_on_page?: boolean;
	include_host?: boolean;
	include_traffic_metrics?: boolean;
	/** PostHog's path cleaning: each rule's regex replaced by its alias, in order. */
	path_cleaning?: Array<{ regex: string; alias: string }>;
	order_by?: { field: WebOrderField; direction: "ASC" | "DESC" };
	limit: number;
	offset: number;
	person_properties?: "at_event" | "current";
	bounce_seconds?: number;
}

/** Fill fraction: a count's share of all rows', a rate as itself. */
const RATES = new Set<WebOrderField>(["bounce_rate", "conversion_rate"]);

/** A copy of filters without the event filters on one key, where they are ANDed. */
function without(node: FilterNode | undefined, key: string): FilterNode | undefined {
	if (!node) return undefined;
	if ("all" in node) {
		const all = node.all.flatMap((child) => {
			const kept = without(child, key);
			return kept ? [kept] : [];
		});
		return all.length ? { all } : undefined;
	}
	if ("any" in node) return node;
	if ("type" in node && node.type === "event" && node.key === key) return undefined;
	return node;
}

/** A copy of filters with one event property read as another. */
function renamed(node: FilterNode | undefined, from: string, to: string): FilterNode | undefined {
	if (!node) return undefined;
	if ("all" in node)
		return { all: node.all.map((child) => renamed(child, from, to) as FilterNode) };
	if ("any" in node)
		return { any: node.any.map((child) => renamed(child, from, to) as FilterNode) };
	if ("type" in node && node.type === "event" && node.key === from) return { ...node, key: to };
	return node;
}

/**
 * PostHog's "Frustrating pages", the `FrustrationMetrics` breakdown
 * (`stats_table_strategies.py`'s `FrustrationMetricsStrategy` at `6e7cc9f`):
 * each page's rage clicks, dead clicks and errors, by `$pathname`, cleaned
 * where asked.
 *
 * - Without a comparison every such event in the window counts, in a session
 *   or not; with one, each counts in the period its session began in, and
 *   one in no session in neither.
 * - A page is kept where any figure is above 0 in either period, and has a
 *   path: an event without one, as a phone's, is left out.
 * - Ordered errors, then rage clicks, then dead clicks, most first, each
 *   now then before; or by the one of them asked first, as PostHog's
 *   precomputed table orders them; then by page.
 */
function frustrationQuery(query: WebStatsQuery, b: Built): QueryPlan {
	const { catalog, dialect, lag } = b;
	const compare = query.previous !== undefined;
	const periods = [query.window, ...(query.previous ? [query.previous] : [])];
	const span: TimeWindow = {
		from: new Date(Math.min(...periods.map((w) => w.from.getTime()))),
		to: new Date(Math.max(...periods.map((w) => w.to.getTime()))),
	};
	const current =
		query.person_properties === "current" &&
		filterProperties(query.filters).some((property) => property.type === "person");
	const joins = new CohortJoins(PERSON, b);
	const grouped = groupTypesOf(filterProperties(query.filters));
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		joins,
		session: "s.",
		groups: groupAliases(grouped),
	};
	const columns = new Set([
		"project_id",
		"person_key",
		"timestamp",
		"event",
		"session_id",
		"__ingest_ts",
	]);
	columns.add("sample_interval");
	const pathname = { type: "event" as const, key: "$pathname" };
	for (const column of propertyColumns(pathname, row)) columns.add(column);
	const page = (query.path_cleaning ?? []).reduce(
		(x, rule) => dialect.replaceAll(x, rule.regex, rule.alias),
		propertyText(pathname, row),
	);
	const cur = (column: string) => within(column, query.window);
	const prev = (column: string) => (query.previous ? within(column, query.previous) : "FALSE");
	// Sessions only where a comparison or a filter needs them.
	const joined = compare || readsSessions(query.filters);
	const sessions = joined ? sessionsCtes(span, b, {}) : null;
	const where = [
		windowSql(span, b, "e."),
		`(${cur("e.timestamp")} OR ${prev("e.timestamp")})`,
		`e.event IN (${FRUSTRATIONS.map(([, event]) => literal(event)).join(", ")})`,
	];
	if (query.filters) {
		for (const column of filterColumns(query.filters, row)) columns.add(column);
		where.push(filterSql(query.filters, row));
	}
	const figures = FRUSTRATIONS.flatMap(([name, event]) => {
		const is = `event = ${literal(event)}`;
		const now = compare ? `${is} AND ${cur("start_ts")}` : `${is} AND ${cur("ts")}`;
		return [
			`sum(CASE WHEN ${now} THEN w ELSE 0 END) AS ${name}`,
			compare
				? `sum(CASE WHEN ${is} AND ${prev("start_ts")} THEN w ELSE 0 END) AS previous_${name}`
				: `CAST(NULL AS BIGINT) AS previous_${name}`,
		];
	});
	const above = FRUSTRATIONS.flatMap(([name]) => [
		`${name} > 0`,
		...(compare ? [`previous_${name} > 0`] : []),
	]).join(" OR ");
	const asked =
		query.order_by && (FRUSTRATION_ORDER as readonly string[]).includes(query.order_by.field)
			? query.order_by
			: null;
	const direction = asked?.direction ?? "DESC";
	const fields = [
		...(asked ? [asked.field] : []),
		...FRUSTRATION_ORDER.filter((field) => field !== asked?.field),
	];
	const order = [
		...fields.flatMap((field) => [
			`${field} ${direction} NULLS LAST`,
			`previous_${field} ${direction} NULLS LAST`,
		]),
		"b1 ASC",
	].join(", ");
	const ctes = [
		`frustrations AS (
    SELECT ${page} AS b1, e.event AS event, e.timestamp AS ts, ${weight("e")} AS w${sessions ? ", s.start_ts AS start_ts" : ""}
    FROM ${catalog.events} e${personJoins(catalog, current)}${joins.sql()}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}${sessions ? "\n    LEFT JOIN sessions s ON s.sid = lower(e.session_id)" : ""}
    WHERE ${where.join("\n      AND ")}
)`,
		`counts AS (
    SELECT b1, ${figures.join(",\n        ")}
    FROM frustrations
    GROUP BY b1
    HAVING b1 IS NOT NULL AND (${above})
)`,
		`numbered AS (SELECT *, row_number() OVER (ORDER BY ${order}) AS rn FROM counts)`,
	];
	const eventsScan: Scan = {
		table: "events",
		columns: unique([...columns]),
		...windowScanOf(span, lag, b.late),
		names: FRUSTRATIONS.map(([, event]) => event),
	};
	const since = overridesSince([eventsScan]);
	const sql = `WITH ${[overridesCte(b, since), ...(current ? [personsNowCte(b)] : []), ...(sessions?.ctes ?? []), ...ctes].join(",\n")}
SELECT * FROM numbered
WHERE rn > ${query.offset} AND rn <= ${query.offset + query.limit + 1}
ORDER BY rn`;
	const scans = [
		...(sessions ? [sessions.scan] : []),
		eventsScan,
		...sideScans(1, current ? 1 : 0, since),
		...joins.scans(),
		...groupScans(grouped),
	];
	return {
		sql,
		reads: unique([...eventsScan.columns, ...(sessions?.scan.columns ?? [])]),
		tables: unique(scans.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}

/** The stats table's plan: its rows, ordered and paged; `readWebStats` reads them. */
export function webStatsQuery(input: WebStatsQuery, given: BuildOptions): QueryPlan {
	const query: WebStatsQuery = {
		...input,
		window: quantizeWindow(input.window, given),
		...(input.previous ? { previous: quantizeWindow(input.previous, given) } : {}),
	};
	const b: Built = built(given);
	if (query.breakdown === "frustration_metrics") return frustrationQuery(query, b);
	const { catalog, dialect, lag } = b;
	const compare = query.previous !== undefined;
	const periods = [query.window, ...(query.previous ? [query.previous] : [])];
	const span: TimeWindow = {
		from: new Date(Math.min(...periods.map((w) => w.from.getTime()))),
		to: new Date(Math.max(...periods.map((w) => w.to.getTime()))),
	};
	const goal = query.goal;
	const page = query.breakdown === "page";
	const strategy =
		page && !goal && query.include_avg_time_on_page
			? "time"
			: page && !goal && query.include_bounce_rate
				? "bounce"
				: "simple";
	const breakdown = query.breakdown === "page" && strategy === "simple" ? "page" : query.breakdown;
	const current =
		query.person_properties === "current" &&
		[...filterProperties(query.filters), ...filterProperties(goal?.filters)].some(
			(property) => property.type === "person",
		);
	const joins = new CohortJoins(PERSON, b);
	const grouped = groupTypesOf([
		...filterProperties(query.filters),
		...filterProperties(goal?.filters),
	]);
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		joins,
		session: "s.",
		groups: groupAliases(grouped),
	};
	const columns = new Set([
		"project_id",
		"person_key",
		"timestamp",
		"event",
		"session_id",
		"__ingest_ts",
		"sample_interval",
	]);
	const text = (key: string) => {
		const property = { type: "event" as const, key };
		for (const column of propertyColumns(property, row)) columns.add(column);
		return propertyText(property, row);
	};
	const number = (key: string) => `try_cast(${text(key)} AS DOUBLE)`;
	const clean = (path: string) =>
		(query.path_cleaning ?? []).reduce(
			(x, rule) => b.dialect.replaceAll(x, rule.regex, rule.alias),
			path,
		);
	const hosted = (path: string, host: string) =>
		query.include_host ? `nullif(${host} || ${path}, '')` : path;
	const parts = (which: WebBreakdown): string[] => {
		switch (which) {
			case "page":
				return [hosted(clean(text("$pathname")), text("$host"))];
			case "initial_page":
				return [hosted(clean("s.entry_pathname"), "s.entry_hostname")];
			case "exit_page":
				return [hosted(clean("s.end_pathname"), "s.end_hostname")];
			case "exit_click":
				return ["s.last_external_click_url"];
			case "previous_page": {
				const previous = text("$prev_pageview_pathname");
				const referrer = text("$referrer");
				const url = text("$current_url");
				return [
					`CASE WHEN ${previous} IS NOT NULL THEN ${clean(previous)} WHEN ${domainSql(url)} = ${domainSql(referrer)} THEN ${clean(pathSql(referrer, b))} ELSE ${referrer} END`,
				];
			}
			case "screen_name":
				return [text("$screen_name")];
			case "initial_channel_type":
				return ["s.channel_type"];
			case "initial_referring_domain":
				return ["s.entry_referring_domain"];
			case "initial_referring_url":
				return [`regexp_replace(${text("$session_entry_referrer")}, '[?#].*$', '')`];
			case "initial_utm_source":
			case "initial_utm_medium":
			case "initial_utm_campaign":
			case "initial_utm_term":
			case "initial_utm_content":
				return [`s.entry_${which.slice("initial_".length)}`];
			case "initial_utm_source_medium_campaign":
				return [
					`CASE WHEN s.entry_utm_source IS NOT NULL THEN s.entry_utm_source WHEN s.entry_referring_domain IS NOT NULL THEN 'referrer:' || s.entry_referring_domain ELSE '(none)' END || ' / ' || coalesce(s.entry_utm_medium, '(none)') || ' / ' || coalesce(s.entry_utm_campaign, '(none)')`,
				];
			case "browser":
				return [text("$browser")];
			case "in_app_browser":
				return [text("$webview_app")];
			case "os":
				return [text("$os")];
			case "device_type":
				return [text("$device_type")];
			case "country":
				return [text("$geoip_country_code")];
			case "region":
				return [
					text("$geoip_country_code"),
					text("$geoip_subdivision_1_code"),
					text("$geoip_subdivision_1_name"),
				];
			case "city":
				return [text("$geoip_country_code"), text("$geoip_city_name")];
			case "viewport":
				return [number("$viewport_width"), number("$viewport_height")];
			case "timezone":
				return [`-${number("$timezone_offset")} / 60`];
			case "language": {
				// The language, and the region after it: rows are a language's,
				// named with its commonest region, as PostHog's `topK(1)`.
				const tag = text("$browser_language");
				return [`nullif(split_part(${tag}, '-', 1), '')`, `split_part(${tag}, '-', 2)`];
			}
			case "frustration_metrics":
				throw new Error("the frustration metrics are a plan of their own");
		}
	};
	const keep = (which: WebBreakdown, values: string[]): string | null => {
		switch (which) {
			case "region":
			case "city":
				return `${values[0]} IS NOT NULL`;
			case "viewport":
				return values.map((v) => `${v} IS NOT NULL AND ${v} <> 0`).join(" AND ");
			case "country":
			case "browser":
			case "os":
			case "device_type":
			case "language":
			case "timezone":
			case "initial_referring_domain":
			case "initial_utm_source":
			case "initial_utm_medium":
			case "initial_utm_campaign":
			case "initial_utm_term":
			case "initial_utm_content":
				return null;
			case "initial_channel_type":
				return `${values[0]} IS NOT NULL AND ${values[0]} <> ''`;
			default:
				return `${values[0]} IS NOT NULL`;
		}
	};

	const channel =
		breakdown === "initial_channel_type" ||
		[...filterProperties(query.filters), ...filterProperties(goal?.filters)].some(
			(property) => property.type === "session" && property.key === "$channel_type",
		);
	const sessions = sessionsCtes(span, b, {
		channel,
		bounceSeconds: query.bounce_seconds ?? BOUNCE_SECONDS,
	});
	for (const column of filterColumns(goal?.filters, row)) columns.add(column);
	const goalSql = goal ? goalSqlOf(goal, row) : null;
	const cur = (column: string) => within(column, query.window);
	const prev = (column: string) => (query.previous ? within(column, query.previous) : "FALSE");
	const views = "e.event IN ('$pageview', '$screen')";
	const bvs = (n: number) => Array.from({ length: n }, (_, i) => `b${i + 1}`);

	const base = (filters: FilterNode | undefined, events: string, values: string[], extra = "") => {
		const where = [
			windowSql(span, b, "e."),
			`(${cur("e.timestamp")} OR ${prev("e.timestamp")})`,
			events,
		];
		if (filters) {
			for (const column of filterColumns(filters, row)) columns.add(column);
			where.push(filterSql(filters, row));
		}
		return `SELECT ${PERSON} AS person, s.sid AS sid, s.start_ts AS start_ts, s.is_bounce AS is_bounce,
        e.event AS event, e.timestamp AS ts, ${weight("e")} AS w, ${values.map((v, i) => `${v} AS b${i + 1}`).join(", ")}${extra}
    FROM ${catalog.events} e${personJoins(catalog, current)}${joins.sql()}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}
    LEFT JOIN sessions s ON s.sid = lower(e.session_id)
    WHERE ${where.join("\n      AND ")}`;
	};

	const values = parts(breakdown);
	const n = values.length;
	const by = bvs(n).join(", ");
	const ctes: string[] = [];
	const select: string[] = [];
	const goalFlag = goalSql ? `, CASE WHEN ${goalSql} THEN 1 ELSE 0 END AS goal` : "";
	const counted = goalSql ? `(${views} OR ${goalSql})` : views;
	ctes.push(`inner_events AS (${base(query.filters, counted, values, goalFlag)})`);
	const traffic = Boolean(query.include_traffic_metrics);
	// A session's weight, its visitor's; and its events, views and conversions, each its own.
	// The events in no session are one row, one visitor's, the least, as their copies' are:
	// so that visitor is one, its events each their own weight.
	ctes.push(`groups AS (
    SELECT sid, ${by}, min(person) AS person, CASE WHEN sid IS NULL THEN 1 ELSE min(w) END AS w,
        count(*) AS events, sum(w) AS weighted_events,
        sum(CASE WHEN event IN ('$pageview', '$screen') THEN 1 ELSE 0 END) AS views,
        sum(CASE WHEN event IN ('$pageview', '$screen') THEN w ELSE 0 END) AS weighted_views,
        min(is_bounce) AS is_bounce, min(start_ts) AS start_ts${
					goalSql
						? ", sum(goal * w) AS conversions, min(CASE WHEN goal = 1 THEN person END) AS converter"
						: ""
				}
    FROM inner_events
    GROUP BY sid, ${by}
)`);
	// Each figure for the window and the period before: without a comparison,
	// the window's from every group, and none before; PathBounce's always by
	// when the session began.
	const byStart = strategy !== "simple" || compare;
	const pair = (
		name: string,
		aggregate: (value: string) => string,
		value: string,
		zero: string | null,
	) => {
		const now = byStart
			? aggregate(`CASE WHEN ${cur("start_ts")} THEN ${value} END`)
			: aggregate(value);
		const then =
			byStart || compare
				? aggregate(`CASE WHEN ${prev("start_ts")} THEN ${value} END`)
				: "CAST(NULL AS DOUBLE)";
		select.push(`${zero === null ? now : `coalesce(${now}, ${zero})`} AS ${name}`);
		select.push(
			`${zero === null || (!byStart && !compare) ? then : `coalesce(${then}, ${zero})`} AS previous_${name}`,
		);
	};
	// A language's rows are its regions' together, the commonest region beside them.
	const language = query.breakdown === "language";
	const keyed = language ? "b1" : by;
	// Each distinct visitor, session or converter of a row once, at its weight: a column each.
	const firsts: string[] = [];
	const distinct = (value: string) => {
		const column = `first_${firsts.length}`;
		firsts.push(`${firstWeight(value, keyed.split(", "))} AS ${column}`);
		return `sum(${column})`;
	};
	const sum = (value: string) => `sum(${value})`;
	const avg = (value: string) => weightedMean(value);
	const trafficWhere = (value: string) =>
		traffic ? `CASE WHEN views > 0 THEN ${value} END` : value;
	pair("visitors", distinct, trafficWhere("person"), "0");
	if (!goalSql || traffic) pair("views", sum, goalSql ? "weighted_views" : "weighted_events", "0");
	if (traffic) pair("sessions", distinct, trafficWhere("sid"), "0");
	if (goalSql) {
		pair("total_conversions", sum, "conversions", "0");
		pair("unique_conversions", distinct, "converter", "0");
	}
	if (strategy === "simple" && !goalSql && query.include_bounce_rate)
		pair("bounce_rate", avg, "is_bounce", null);
	const keepRow = keep(query.breakdown, bvs(n));
	if (language) {
		// By its events, so a region ties less often than ClickHouse's `topK` lets one.
		ctes.push(
			`regions AS (SELECT *, sum(weighted_events) OVER (PARTITION BY b1, b2) AS rk FROM groups)`,
		);
	}
	ctes.push(
		`ranked AS (SELECT *${firsts.map((first) => `,\n        ${first}`).join("")}\n    FROM ${language ? "regions" : "groups"})`,
	);
	const extraBy = language ? `, ${dialect.first("b2", "rk DESC, b2")} AS b2` : "";
	ctes.push(`counts AS (
    SELECT ${keyed}${extraBy}, ${select.join(",\n        ")}
    FROM ranked
    GROUP BY ${keyed}${keepRow ? `\n    HAVING ${keepRow}` : ""}
)`);
	let rows = "counts";
	let reads = 2;
	if (strategy !== "simple") {
		// The bounce rate of the sessions that entered on each page, whatever
		// the path filters say.
		const entry = hosted(clean("s.entry_pathname"), "s.entry_hostname");
		ctes.push(`bounce_events AS (${base(without(query.filters, "$pathname"), views, [entry])})`);
		ctes.push(
			`bounce_groups AS (SELECT sid, b1, min(is_bounce) AS is_bounce, min(start_ts) AS start_ts, min(w) AS w FROM bounce_events GROUP BY sid, b1)`,
		);
		ctes.push(`bounces AS (
    SELECT b1, ${weightedMean(`CASE WHEN ${cur("start_ts")} THEN is_bounce END`)} AS bounce_rate,
        ${weightedMean(`CASE WHEN ${prev("start_ts")} THEN is_bounce END`)} AS previous_bounce_rate
    FROM bounce_groups
    GROUP BY b1
)`);
		reads += 2;
		const zero = strategy === "time";
		const bounce = (column: string) => (zero ? `coalesce(${column}, 0)` : column);
		let joined = `SELECT c.*, ${bounce("x.bounce_rate")} AS bounce_rate, ${bounce("x.previous_bounce_rate")} AS previous_bounce_rate
    FROM counts c LEFT JOIN bounces x ON c.b1 = x.b1`;
		if (strategy === "time") {
			const previous = hosted(clean(text("$prev_pageview_pathname")), text("$host"));
			const duration = `least(${number("$prev_pageview_duration")}, 86400)`;
			const filters = renamed(query.filters, "$pathname", "$prev_pageview_pathname");
			const where = [
				windowSql(span, b, "e."),
				`(${cur("e.timestamp")} OR ${prev("e.timestamp")})`,
				"e.event IN ('$pageview', '$pageleave', '$screen')",
				`${previous} IS NOT NULL`,
				`${number("$prev_pageview_duration")} IS NOT NULL`,
			];
			if (filters) where.push(filterSql(filters, row));
			// Each time as many times as its event is weighted: the copies' percentile.
			ctes.push(`time_copies AS (
    SELECT ${previous} AS b1, CASE WHEN ${cur("e.timestamp")} THEN ${duration} END AS now,
        CASE WHEN ${prev("e.timestamp")} THEN ${duration} END AS before, ${copiesOf(weight("e"))} AS copy
    FROM ${catalog.events} e${personJoins(catalog, current)}${joins.sql()}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}
    LEFT JOIN sessions s ON s.sid = lower(e.session_id)
    WHERE ${where.join("\n      AND ")}
)`);
			ctes.push(`times AS (
    SELECT b1, ${dialect.percentile("now", 0.9)} AS avg_time_on_page,
        ${dialect.percentile("before", 0.9)} AS previous_avg_time_on_page
    FROM time_copies
    GROUP BY b1
)`);
			joined = `SELECT c.*, coalesce(t.avg_time_on_page, 0) AS avg_time_on_page, coalesce(t.previous_avg_time_on_page, 0) AS previous_avg_time_on_page,
        ${bounce("x.bounce_rate")} AS bounce_rate, ${bounce("x.previous_bounce_rate")} AS previous_bounce_rate
    FROM counts c LEFT JOIN bounces x ON c.b1 = x.b1 LEFT JOIN times t ON c.b1 = t.b1`;
			reads += 2;
		}
		ctes.push(`stats AS (${joined}\n    WHERE c.b1 IS NOT NULL)`);
		rows = "stats";
	}
	if (goalSql) {
		ctes.push(`rated AS (
    SELECT *, CASE WHEN visitors = 0 THEN NULL ELSE CAST(unique_conversions AS DOUBLE) / visitors END AS conversion_rate,
        CASE WHEN previous_visitors = 0 OR previous_visitors IS NULL THEN NULL ELSE CAST(previous_unique_conversions AS DOUBLE) / previous_visitors END AS previous_conversion_rate
    FROM ${rows}
)`);
		rows = "rated";
	}

	// Order: the field asked for, then PostHog's tie-breakers in the same
	// direction, then the value; nulls last, as ClickHouse puts them.
	const present = new Set<WebOrderField>([
		"visitors",
		...(goalSql
			? (["total_conversions", "unique_conversions", "conversion_rate"] as const)
			: (["views"] as const)),
		...(traffic && goalSql ? (["views"] as const) : []),
		...(query.include_bounce_rate || strategy !== "simple" ? (["bounce_rate"] as const) : []),
	]);
	const asked = query.order_by && present.has(query.order_by.field) ? query.order_by : null;
	const direction = asked?.direction ?? "DESC";
	const fields: WebOrderField[] = [];
	if (asked) fields.push(asked.field);
	for (const field of ["unique_conversions", "total_conversions", "visitors", "views"] as const)
		if (present.has(field) && !fields.includes(field)) fields.push(field);
	const first = fields[0] as WebOrderField;
	// A share of nothing is PostHog's NaN: null here.
	const fill = RATES.has(first)
		? `CAST(${first} AS DOUBLE)`
		: `CASE WHEN sum(${first}) OVER () = 0 THEN NULL ELSE CAST(${first} AS DOUBLE) / sum(${first}) OVER () END`;
	const order = [
		...fields.flatMap((field) => [
			`${field} ${direction} NULLS LAST`,
			`previous_${field} ${direction} NULLS LAST`,
		]),
		...bvs(n).map((v) => `${v} ASC NULLS LAST`),
	].join(", ");
	ctes.push(`filled AS (SELECT *, ${fill} AS fill FROM ${rows})`);
	// Basin SQL takes no OFFSET: a page is a span of the rows' numbers.
	ctes.push(`numbered AS (SELECT *, row_number() OVER (ORDER BY ${order}) AS rn FROM filled)`);
	const eventsScan: Scan = {
		table: "events",
		columns: unique([...columns]),
		...windowScanOf(span, lag, b.late),
	};
	const since = overridesSince([eventsScan]);
	const sql = `WITH ${[overridesCte(b, since), ...(current ? [personsNowCte(b)] : []), ...sessions.ctes, ...ctes].join(",\n")}
SELECT * FROM numbered
WHERE rn > ${query.offset} AND rn <= ${query.offset + query.limit + 1}
ORDER BY rn`;
	const scans = [sessions.scan, ...Array.from({ length: reads - 1 }, () => eventsScan)];
	const all = [
		...scans,
		...sideScans(reads - 1, current ? reads - 1 : 0, since),
		...Array.from({ length: reads - 1 }, () => [...joins.scans(), ...groupScans(grouped)]).flat(),
	];
	return {
		sql,
		reads: unique([...eventsScan.columns, ...sessions.scan.columns]),
		tables: unique(all.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans: all,
	};
}

/** One row of the stats table: each figure the window's and the period before's. */
export interface WebStatsRow {
	/** The value, or its parts for a region, city or viewport. */
	breakdown_value: string | number | null | Array<string | number | null>;
	/** Every breakdown's but the frustration metrics'. */
	visitors?: [number, number | null];
	views?: [number, number | null];
	sessions?: [number, number | null];
	bounce_rate?: [number | null, number | null];
	avg_time_on_page?: [number | null, number | null];
	total_conversions?: [number, number | null];
	unique_conversions?: [number, number | null];
	conversion_rate?: [number | null, number | null];
	rage_clicks?: [number, number | null];
	dead_clicks?: [number, number | null];
	errors?: [number, number | null];
	/** PostHog's `ui_fill_fraction`: none for the frustration metrics. */
	fill: number | null;
}

/** The stats table's rows, at most `limit`, and whether there are more. */
export function readWebStats(
	query: WebStatsQuery,
	rows: Array<Record<string, unknown>>,
): { rows: WebStatsRow[]; has_more: boolean } {
	const parts = ["region", "city", "viewport"].includes(query.breakdown);
	// A number as itself, and -0 as 0: a time zone of UTC comes out of `-offset / 60` as -0.
	const value = (x: unknown): string | number | null =>
		x === null || x === undefined
			? null
			: typeof x === "number" || typeof x === "bigint"
				? Number(x) + 0
				: String(x);
	const number = (x: unknown): number | null => {
		if (x === null || x === undefined) return null;
		const n = Number(x);
		return Number.isNaN(n) ? null : n;
	};
	if (query.breakdown === "frustration_metrics") {
		return {
			rows: rows.slice(0, query.limit).map((row) => {
				const out: WebStatsRow = { breakdown_value: value(row.b1), fill: null };
				for (const [name] of FRUSTRATIONS) {
					out[name] = [number(row[name]) ?? 0, number(row[`previous_${name}`])];
				}
				return out;
			}),
			has_more: rows.length > query.limit,
		};
	}
	const read = rows.slice(0, query.limit).map((row): WebStatsRow => {
		const values = Object.keys(row)
			.filter((key) => /^b\d+$/.test(key))
			.sort()
			.map((key) => value(row[key]));
		// A language as PostHog names its row: `en-US`, or `nl-` with no region.
		const language = query.breakdown === "language";
		const named =
			language && values[0] !== null && values[0] !== undefined
				? `${values[0]}-${values[1] ?? ""}`
				: (values[0] ?? null);
		const out: WebStatsRow = {
			breakdown_value: parts ? values : named,
			visitors: [number(row.visitors) ?? 0, number(row.previous_visitors)],
			// PostHog keeps a language's value, visitors and views alone.
			fill: language ? null : number(row.fill),
		};
		for (const field of [
			"views",
			"sessions",
			"bounce_rate",
			"avg_time_on_page",
			"total_conversions",
			"unique_conversions",
			"conversion_rate",
		] as const) {
			// Times to the millisecond: a p90's interpolation leaves float noise.
			const of = (x: unknown) => {
				const n = number(x);
				return field === "avg_time_on_page" && n !== null ? Math.round(n * 1000) / 1000 : n;
			};
			if (field in row && !(language && field === "bounce_rate"))
				(out as unknown as Record<string, unknown>)[field] = [
					of(row[field]),
					of(row[`previous_${field}`]),
				];
		}
		return out;
	});
	return { rows: read, has_more: rows.length > query.limit };
}
