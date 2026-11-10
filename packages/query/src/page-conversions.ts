/**
 * Each page's sessions, and those of them that converted (`web_vitals`,
 * API.md §5.50): of the sessions that viewed a path in the window, how many
 * had the goal's event anywhere in the same session, in the window. Unlike
 * the `web_stats` table's goal, which credits a conversion to the page its
 * own event was on (`/thank-you`), this credits it to every page the
 * session saw, so a slow `/checkout` converting worse than a fast one is
 * visible beside Cloudflare's Core Web Vitals of it.
 *
 * Paths are `$pathname` as the page view sent it; views, sessions, visitors
 * and conversions are of the visitors a sampled project's stand for
 * (`weight`), a visitor counted once a path. Nothing here names a person:
 * one row a path.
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
import { sessionIdSql, sessionsCtes } from "./sessions.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";
import { firstWeight, type WebGoal } from "./web.ts";

export interface PageConversionsQuery {
	window: TimeWindow;
	/** Event, person, cohort and session filters, of the page views. */
	filters?: FilterNode;
	/** The conversion: an event, or an action among its filters. Without it, views alone. */
	goal?: WebGoal;
	person_properties?: "at_event" | "current";
	/** Paths answered, the most viewed first. */
	limit: number;
}

/** The plan: one row a path, `readPageConversions` reads them. */
export function pageConversionsQuery(input: PageConversionsQuery, given: BuildOptions): QueryPlan {
	const query: PageConversionsQuery = { ...input, window: quantizeWindow(input.window, given) };
	const b: Built = built(given);
	const { catalog, dialect, lag } = b;
	const goal = query.goal;
	const properties = [...filterProperties(query.filters), ...filterProperties(goal?.filters)];
	const current =
		query.person_properties === "current" &&
		properties.some((property) => property.type === "person");
	const sessioned = properties.some((property) => property.type === "session");
	const joins = new CohortJoins(PERSON, b);
	const grouped = groupTypesOf(properties);
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		joins,
		...(sessioned ? { session: "s." } : {}),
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
	for (const column of filterColumns(query.filters, row)) columns.add(column);
	if (goal?.filters) for (const column of filterColumns(goal.filters, row)) columns.add(column);
	const pathname = { type: "event" as const, key: "$pathname" };
	for (const column of propertyColumns(pathname, row)) columns.add(column);
	const iso = (at: Date) => `TIMESTAMP '${at.toISOString().replace("T", " ").replace("Z", "")}'`;
	const within = `(e.timestamp >= ${iso(query.window.from)} AND e.timestamp < ${iso(query.window.to)})`;
	const sessions = sessioned ? sessionsCtes(query.window, b) : null;
	const eventsScan: Scan = {
		table: "events",
		columns: unique([...columns]),
		...windowScanOf(query.window, lag, b.late),
	};
	const since = overridesSince([eventsScan]);
	const ctes = [overridesCte(b, since)];
	if (current) ctes.push(personsNowCte(b));
	if (sessions) ctes.push(...sessions.ctes);
	const from = `${catalog.events} e${personJoins(catalog, current)}${joins.sql()}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}${sessions ? "\n    JOIN sessions s ON s.sid = lower(e.session_id)" : ""}`;
	const base = [windowSql(query.window, b, "e."), within, sessionIdSql("e.session_id", b)];
	const views = [...base, "e.event = '$pageview'"];
	if (query.filters) views.push(filterSql(query.filters, row));
	ctes.push(`pcv AS (
    SELECT ${PERSON} AS person, lower(e.session_id) AS sid, ${propertyText(pathname, row)} AS path, ${weight("e")} AS w
    FROM ${from}
    WHERE ${views.join("\n      AND ")}
)`);
	if (goal) {
		const goalWhere = [
			...base,
			...(goal.event === null ? [] : [`e.event = ${literal(goal.event)}`]),
			...(goal.filters ? [filterSql(goal.filters, row)] : []),
		];
		ctes.push(`pcg AS (
    SELECT DISTINCT lower(e.session_id) AS sid
    FROM ${from}
    WHERE ${goalWhere.join("\n      AND ")}
)`);
	}
	// A session's views of a path, once a session; its visitor once a path.
	ctes.push(`pcs AS (
    SELECT path, sid, min(person) AS person, min(w) AS w, count(*) AS views
    FROM pcv
    WHERE path IS NOT NULL AND path <> ''
    GROUP BY path, sid
)`);
	ctes.push(`pcr AS (
    SELECT c.*, ${goal ? "CASE WHEN g.sid IS NULL THEN 0 ELSE 1 END" : "0"} AS converted,
        ${firstWeight("c.person", ["c.path"])} AS visitor_w${goal ? `,\n        ${firstWeight("CASE WHEN g.sid IS NOT NULL THEN c.person END", ["c.path"])} AS converter_w` : ""}
    FROM pcs c${goal ? " LEFT JOIN pcg g ON g.sid = c.sid" : ""}
)`);
	const sql = `SELECT path, sum(views * w) AS views, sum(w) AS sessions, coalesce(sum(visitor_w), 0) AS visitors,
    sum(converted * w) AS converted_sessions${goal ? ", coalesce(sum(converter_w), 0) AS converters" : ""}
FROM pcr
GROUP BY path
ORDER BY views DESC, path ASC
LIMIT ${Math.max(1, Math.floor(query.limit)) + 1}`;
	const reads = goal ? 2 : 1;
	const all = [
		...Array.from({ length: reads }, () => eventsScan),
		...(sessions ? [sessions.scan] : []),
		...sideScans(reads, current ? reads : 0, since),
		...Array.from({ length: reads }, () => [...joins.scans(), ...groupScans(grouped)]).flat(),
	];
	return {
		sql: `WITH ${ctes.join(",\n")}\n${sql}`,
		reads: unique([...eventsScan.columns, ...(sessions ? sessions.scan.columns : [])]),
		tables: unique(all.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans: all,
	};
}

/** A path's page views, sessions and visitors, and of them those that converted. */
export interface PageConversions {
	path: string;
	views: number;
	sessions: number;
	visitors: number;
	/** Null without a goal. */
	converted_sessions: number | null;
	converters: number | null;
	/** Converted sessions of its sessions, to four places; null without a goal or a session. */
	conversion_rate: number | null;
}

const numberOf = (value: unknown) => {
	const n = Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
};

/** `pageConversionsQuery`'s rows, read: at most `limit`, and whether there are more. */
export function readPageConversions(
	query: Pick<PageConversionsQuery, "goal" | "limit">,
	rows: ReadonlyArray<Record<string, unknown>>,
): { rows: PageConversions[]; has_more: boolean } {
	const goal = query.goal !== undefined;
	const read = rows.slice(0, query.limit).map((row): PageConversions => {
		const sessions = numberOf(row.sessions);
		const converted = goal ? numberOf(row.converted_sessions) : null;
		return {
			path: String(row.path ?? ""),
			views: numberOf(row.views),
			sessions,
			visitors: numberOf(row.visitors),
			converted_sessions: converted,
			converters: goal ? numberOf(row.converters) : null,
			conversion_rate:
				converted !== null && sessions > 0
					? Math.round((converted / sessions) * 10_000) / 10_000
					: null,
		};
	});
	return { rows: read, has_more: rows.length > query.limit };
}
