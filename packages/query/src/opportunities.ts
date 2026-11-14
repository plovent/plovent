/**
 * What an opportunity's evidence reads of the events, page by page (API.md
 * §5.56, the internal plan's D1), in two plans:
 *
 * - **Friction** (`pageFrictionQuery`): each page's rage clicks
 *   (`$rageclick`) and dead clicks (`$dead_click`) by the element clicked,
 *   its autocapture chain (`elements_chain`, a column of its own, never a
 *   JSON read), and its exceptions (`$exception`) by the issue ingestion
 *   linked each to (`$exception_issue_id`), with the events and sessions
 *   behind each, the most first, a few a page and signal, and every one's
 *   total beside them. One read of the events.
 * - **Channels** (`pageChannelsQuery`): the sessions that viewed each page,
 *   by how the session came (its channel type, PostHog's, from its first
 *   view, `sessions.ts`) and its first view's UTM campaign and content (the
 *   ad group and ad, as ad platforms tag them).
 *
 * A page is `$pathname`, its trailing slashes aside (`/pricing/` is
 * `/pricing`, `/` itself). An exception's properties are always over Basin
 * SQL's 2,000-byte JSON cap, and its page and issue are read past it as every
 * property is (`json.ts`). Counts are of the visitors a sampled project's
 * stand for (`weight`): an event as many as it stands for, a session as its
 * least weight. An event stored twice counts once.
 */

import {
	type Built,
	built,
	overridesCte,
	overridesSince,
	PERSON,
	personJoins,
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

/** The signals friction counts, by the event that carries each. */
export const FRICTION_EVENTS = {
	rageclick: "$rageclick",
	deadclick: "$dead_click",
	exception: "$exception",
} as const;

export type FrictionSignal = keyof typeof FRICTION_EVENTS;

/** A page's path as compared: its trailing slashes aside, `/` itself. */
export function pagePath(path: string): string {
	const trimmed = path.replace(/[?#].*$/, "").replace(/\/+$/, "");
	return trimmed === "" ? "/" : trimmed;
}

/** The same in SQL: `/` and a missing path as they are. */
function pagePathSql(text: string): string {
	return `CASE WHEN ${text} IS NULL OR rtrim(${text}, '/') = '' THEN ${text} ELSE rtrim(${text}, '/') END`;
}

export interface PageEventsScope {
	/** From its start, included, to its end, not. */
	window: TimeWindow;
	/** The project's test account filters, or any other on the events. */
	filters?: FilterNode;
	/** Only these pages, as `pagePath` writes them; every page where absent. */
	paths?: readonly string[];
	person_properties?: "at_event" | "current";
}

/** What a plan over a page's events shares: its row context, its columns, its joins. */
function eventsOf(scope: PageEventsScope, b: Built) {
	const { catalog, dialect } = b;
	const properties = filterProperties(scope.filters);
	const current =
		scope.person_properties === "current" &&
		properties.some((property) => property.type === "person");
	const joins = new CohortJoins(PERSON, b);
	const grouped = groupTypesOf(properties);
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		joins,
		groups: groupAliases(grouped),
	};
	const columns = new Set([
		"project_id",
		"person_key",
		"timestamp",
		"event",
		"event_id",
		"session_id",
		"__ingest_ts",
		"sample_interval",
	]);
	for (const column of filterColumns(scope.filters, row)) columns.add(column);
	const pathname = { type: "event" as const, key: "$pathname" };
	for (const column of propertyColumns(pathname, row)) columns.add(column);
	const path = pagePathSql(propertyText(pathname, row));
	const iso = (at: Date) => `TIMESTAMP '${at.toISOString().replace("T", " ").replace("Z", "")}'`;
	const where = [
		windowSql(scope.window, b, "e."),
		`(e.timestamp >= ${iso(scope.window.from)} AND e.timestamp < ${iso(scope.window.to)})`,
	];
	if (scope.paths) {
		where.push(
			scope.paths.length === 0
				? "FALSE"
				: `${path} IN (${scope.paths.map((one) => literal(pagePath(one))).join(", ")})`,
		);
	}
	if (scope.filters) where.push(filterSql(scope.filters, row));
	const from = `${catalog.events} e${personJoins(catalog, current)}${joins.sql()}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}`;
	return { row, columns, path, where, from, current, joins, grouped };
}

export interface PageFrictionQuery extends PageEventsScope {
	/** The most elements or issues answered a page and signal: the rest are in its totals. */
	per_page: number;
}

/**
 * Each page's rage clicks, dead clicks and exceptions: rows of `path`,
 * `signal` (`rageclick`, `deadclick`, `exception`), `item` (the element's
 * chain, or the issue's id; `''` for none), its `events` and `sessions`, and
 * the page's and signal's `total_events` and `total_sessions`, the most
 * events first, at most `per_page` a page and signal.
 */
export function pageFrictionQuery(input: PageFrictionQuery, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { lag } = b;
	const e = eventsOf(input, b);
	e.columns.add("elements_chain");
	const issue = { type: "event" as const, key: "$exception_issue_id" };
	for (const column of propertyColumns(issue, e.row)) e.columns.add(column);
	const events = Object.values(FRICTION_EVENTS);
	const signal = `CASE e.event ${Object.entries(FRICTION_EVENTS)
		.map(([name, event]) => `WHEN ${literal(event)} THEN ${literal(name)}`)
		.join(" ")} END`;
	const item = `coalesce(CASE WHEN e.event = ${literal(FRICTION_EVENTS.exception)} THEN ${propertyText(issue, e.row)} ELSE e.elements_chain END, '')`;
	const sid = `CASE WHEN ${sessionIdSql("e.session_id", b)} THEN lower(e.session_id) END`;
	const scan: Scan = {
		table: "events",
		columns: unique([...e.columns]),
		...windowScanOf(input.window, lag, b.late),
		names: events,
	};
	const since = overridesSince([scan]);
	const ctes = [
		overridesCte(b, since),
		`pfe AS (
    SELECT ${e.path} AS path, ${signal} AS signal, ${item} AS item, ${sid} AS sid, e.event_id AS id, ${weight("e")} AS w
    FROM ${e.from}
    WHERE ${[...e.where, `e.event IN (${events.map(literal).join(", ")})`].join("\n      AND ")}
)`,
		// Each event once, however often it was stored.
		`pfo AS (
    SELECT path, signal, item, sid, id, min(w) AS w
    FROM pfe
    WHERE path IS NOT NULL AND path <> ''
    GROUP BY path, signal, item, sid, id
)`,
		// A session's events of an item, and the session once, as its least weight.
		`pfs AS (
    SELECT path, signal, item, sid, sum(w) AS events, min(w) AS w
    FROM pfo
    GROUP BY path, signal, item, sid
)`,
		`pfi AS (
    SELECT path, signal, item, sum(events) AS events,
        sum(CASE WHEN sid IS NULL THEN 0 ELSE w END) AS sessions
    FROM pfs
    GROUP BY path, signal, item
)`,
		// The page's sessions with the signal, each once whatever it clicked.
		`pft AS (
    SELECT path, signal, sum(CASE WHEN sid IS NULL THEN 0 ELSE w END) AS total_sessions
    FROM (SELECT path, signal, sid, min(w) AS w FROM pfo GROUP BY path, signal, sid) t
    GROUP BY path, signal
)`,
		`pfr AS (
    SELECT i.*, sum(i.events) OVER (PARTITION BY i.path, i.signal) AS total_events,
        row_number() OVER (PARTITION BY i.path, i.signal ORDER BY i.events DESC, i.sessions DESC, i.item) AS rn
    FROM pfi i
)`,
	];
	const sql = `WITH ${ctes.join(",\n")}
SELECT r.path, r.signal, r.item, r.events, r.sessions, r.total_events, t.total_sessions
FROM pfr r
JOIN pft t ON t.path = r.path AND t.signal = r.signal
WHERE r.rn <= ${Math.max(1, Math.floor(input.per_page))}
ORDER BY r.path, r.signal, r.rn`;
	const all = [
		scan,
		...sideScans(1, e.current ? 1 : 0, since),
		...e.joins.scans(),
		...groupScans(e.grouped),
	];
	return {
		sql,
		reads: scan.columns,
		tables: unique(all.filter((one) => !one.ingest).map((one) => one.table)),
		source: "raw",
		scans: all,
	};
}

/** An element or an issue of a page's signal, with its counts. */
export interface FrictionItem {
	/** The element's autocapture chain, or the issue's id: what the page sent, data. */
	item: string;
	events: number;
	sessions: number;
}

/** A page's signal: its most frequent items, and every one's totals. */
export interface PageFriction {
	path: string;
	signal: FrictionSignal;
	events: number;
	sessions: number;
	items: FrictionItem[];
}

const numberOf = (value: unknown) => {
	const n = Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
};

/** `pageFrictionQuery`'s rows, read: one a page and signal, its items the most first. */
export function readPageFriction(rows: ReadonlyArray<Record<string, unknown>>): PageFriction[] {
	const found = new Map<string, PageFriction>();
	for (const row of rows) {
		const path = String(row.path ?? "");
		const signal = String(row.signal ?? "") as FrictionSignal;
		if (!(signal in FRICTION_EVENTS)) continue;
		const key = `${signal} ${path}`;
		let one = found.get(key);
		if (!one) {
			one = {
				path,
				signal,
				events: numberOf(row.total_events),
				sessions: numberOf(row.total_sessions),
				items: [],
			};
			found.set(key, one);
		}
		one.items.push({
			item: String(row.item ?? ""),
			events: numberOf(row.events),
			sessions: numberOf(row.sessions),
		});
	}
	return [...found.values()];
}

export interface PageChannelsQuery extends PageEventsScope {
	/** The most channel, campaign and content combinations answered a page. */
	per_page: number;
}

/**
 * The sessions that viewed each page, by how each came: rows of `path`,
 * `channel` (PostHog's channel type of the session), `source`, `campaign`
 * and `content` (its first view's UTM tags; null for none), `sessions`, and
 * the page's `total_sessions`, the most first, at most `per_page` a page.
 */
export function pageChannelsQuery(input: PageChannelsQuery, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { lag } = b;
	const e = eventsOf(input, b);
	const sessions = sessionsCtes(input.window, b, { channel: true, weighted: true });
	const scan: Scan = {
		table: "events",
		columns: unique([...e.columns]),
		...windowScanOf(input.window, lag, b.late),
		names: ["$pageview"],
	};
	const since = overridesSince([scan, sessions.scan]);
	const ctes = [
		overridesCte(b, since),
		...sessions.ctes,
		`pcp AS (
    SELECT DISTINCT ${e.path} AS path, lower(e.session_id) AS sid
    FROM ${e.from}
    WHERE ${[...e.where, "e.event = '$pageview'", sessionIdSql("e.session_id", b)].join("\n      AND ")}
)`,
		`pcc AS (
    SELECT p.path AS path, s.channel_type AS channel, s.entry_utm_source AS source,
        s.entry_utm_campaign AS campaign, s.entry_utm_content AS content, sum(s.w) AS sessions
    FROM pcp p
    JOIN sessions s ON s.sid = p.sid
    WHERE p.path IS NOT NULL AND p.path <> ''
    GROUP BY p.path, s.channel_type, s.entry_utm_source, s.entry_utm_campaign, s.entry_utm_content
)`,
		`pcr AS (
    SELECT c.*, sum(c.sessions) OVER (PARTITION BY c.path) AS total_sessions,
        row_number() OVER (PARTITION BY c.path ORDER BY c.sessions DESC, c.channel, c.source, c.campaign, c.content) AS rn
    FROM pcc c
)`,
	];
	const sql = `WITH ${ctes.join(",\n")}
SELECT path, channel, source, campaign, content, sessions, total_sessions
FROM pcr
WHERE rn <= ${Math.max(1, Math.floor(input.per_page))}
ORDER BY path, rn`;
	const all = [
		scan,
		sessions.scan,
		...sideScans(1, e.current ? 1 : 0, since),
		...e.joins.scans(),
		...groupScans(e.grouped),
	];
	return {
		sql,
		reads: unique([...scan.columns, ...sessions.scan.columns]),
		tables: unique(all.filter((one) => !one.ingest).map((one) => one.table)),
		source: "raw",
		scans: all,
	};
}

/** A way a page's sessions came, and how many. */
export interface ChannelShare {
	channel: string;
	source: string | null;
	campaign: string | null;
	content: string | null;
	sessions: number;
}

/** A page's sessions by how they came: its most common ways, and its total. */
export interface PageChannels {
	path: string;
	sessions: number;
	mix: ChannelShare[];
}

const textOrNull = (value: unknown) =>
	value === null || value === undefined || value === "" ? null : String(value);

/** `pageChannelsQuery`'s rows, read: one a page, its ways the most first. */
export function readPageChannels(rows: ReadonlyArray<Record<string, unknown>>): PageChannels[] {
	const found = new Map<string, PageChannels>();
	for (const row of rows) {
		const path = String(row.path ?? "");
		let one = found.get(path);
		if (!one) {
			one = { path, sessions: numberOf(row.total_sessions), mix: [] };
			found.set(path, one);
		}
		one.mix.push({
			channel: textOrNull(row.channel) ?? "Unknown",
			source: textOrNull(row.source),
			campaign: textOrNull(row.campaign),
			content: textOrNull(row.content),
			sessions: numberOf(row.sessions),
		});
	}
	return [...found.values()];
}
