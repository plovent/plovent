/**
 * What a recording's timeline reads of the tables (API.md §5.8): its
 * session's events over the recording's own span, and the console warnings
 * and errors its blocks carried. Both by the session's id, a column of each
 * table.
 *
 * An event's `properties` are read whole, as the text they are stored as,
 * and the few a timeline names are taken from it once it is read: no JSON
 * function runs in the query, so an exception's stack, or any document over
 * the 2,000 bytes Basin SQL's JSON functions refuse, reads as any other.
 * Events no timeline shows — `$$heatmap`'s points, `$set`, `$web_vitals`
 * and the rest of PostHog's own — are left out by name, and the site's own,
 * whose names never start with `$`, kept.
 */

import { built, projectWhere, unique, windowScanOf, windowSql } from "./common.ts";
import { literal, timestamp } from "./dialect.ts";
import type { BuildOptions, QueryPlan, TimeWindow } from "./types.ts";

/** PostHog's events a timeline shows, beside the site's own. */
export const TIMELINE_EVENTS = [
	"$pageview",
	"$screen",
	"$pageleave",
	"$autocapture",
	"$rageclick",
	"$dead_click",
	"$exception",
	"$feature_flag_called",
	"$identify",
] as const;

/** One session's events, over when they happened. */
export interface SessionEventsRead {
	session_id: string;
	/** When its events happened: the recording's span, and a margin either side. */
	window: TimeWindow;
	/** The rows wanted: one more is asked, which says there were more. */
	limit: number;
}

/**
 * A session's events in the order they happened, each with its id, name,
 * time, page, element chain and stored properties: `event_id`, `event`,
 * `timestamp`, `url`, `elements_chain`, `properties`.
 */
export function sessionEventsPlan(read: SessionEventsRead, given: BuildOptions): QueryPlan {
	const b = built(given);
	const columns = unique([
		"project_id",
		"__ingest_ts",
		"timestamp",
		"session_id",
		"event_id",
		"event",
		"url",
		"elements_chain",
		"properties",
	]);
	const sql = `SELECT e.event_id, e.event, e.timestamp, e.url, e.elements_chain, e.properties
FROM ${b.catalog.events} e
WHERE ${windowSql(read.window, b, "e.")}
  AND e.session_id = ${literal(read.session_id)}
  AND (e.event IN (${TIMELINE_EVENTS.map(literal).join(", ")}) OR NOT starts_with(e.event, '$'))
ORDER BY e.timestamp ASC, e.event_id ASC
LIMIT ${Math.trunc(read.limit) + 1}`;
	return {
		sql,
		reads: columns,
		tables: [],
		source: "raw",
		scans: [{ table: "events", columns, ...windowScanOf(read.window, b.lag, b.late) }],
	};
}

/** One session's console lines, over when its blocks were written. */
export interface SessionConsoleRead {
	session_id: string;
	/** When its blocks arrived: a line is written with its block. */
	arrivals: TimeWindow;
	/** The lines wanted: one more is asked, which says there were more. */
	limit: number;
}

/**
 * A session's console warnings and errors in the order they were logged:
 * `timestamp`, `level` and `message`. A block's line stored twice, as a
 * request sent again stores its block's, comes twice: the reader takes it
 * once.
 */
export function sessionConsolePlan(read: SessionConsoleRead, given: BuildOptions): QueryPlan {
	const b = built(given);
	const columns = ["project_id", "session_id", "timestamp", "level", "message", "__ingest_ts"];
	const sql = `SELECT c.timestamp, c.level, c.message
FROM ${b.catalog.console_logs} c
WHERE ${projectWhere(b.project, "c.")}
  AND c.__ingest_ts >= ${timestamp(read.arrivals.from)}
  AND c.__ingest_ts < ${timestamp(read.arrivals.to)}
  AND c.session_id = ${literal(read.session_id)}
  AND c.level IN ('warn', 'error')
ORDER BY c.timestamp ASC, c.level ASC, c.message ASC
LIMIT ${Math.trunc(read.limit) + 1}`;
	return {
		sql,
		reads: columns,
		tables: [],
		source: "raw",
		scans: [{ table: "console_logs", columns, ingest: read.arrivals }],
	};
}
