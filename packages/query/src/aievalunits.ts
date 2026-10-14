/**
 * What a trace or session evaluation reads of its unit (API.md §5.43), over
 * the events table: PostHog's reads in
 * posthog/temporal/ai_observability/run_aggregate_evaluation.py (the settle
 * probes and a backfill's quiet point), run_trace_evaluation.py (a trace's
 * count before its fetch, and the recent traces a dry run samples) and
 * run_session_evaluation.py (a session's count and payload before its
 * fetch, its traces' events, and the quiet sessions a dry run samples), at
 * 019dfc5109. One trace's events are `aitraces.ts`'s `aiTraceQuery`.
 *
 * - **The settle probe** reads arrivals: the latest `__ingest_ts` of the
 *   unit's liveness events since its bound, and how many arrived. Arrival,
 *   not the event's own time, so an event a client backdated still counts as
 *   activity rather than falling outside a window of its `timestamp`.
 * - **A backfill's quiet point** reads the unit's event times, the clock the
 *   fetch is bounded by, sorted, as many as the run reads at most.
 * - **A session** is every event of the traces one of whose events carries
 *   the session's `$ai_session_id`: a producer that tags only a trace's root
 *   still has the whole trace read, as PostHog's `SessionQueryRunner` reads
 *   it, and its count and payload are of exactly those rows.
 *
 * An event stored twice is counted, summed and read once.
 */

import { AI_ROW_FIELDS, AiSource } from "./aitraces.ts";
import { AI_TRACE_EVENTS } from "./aitree.ts";
import { built, projectArrivalWhere, projectWhere, unique, windowScanOf } from "./common.ts";
import { type Dialect, literal, timestamp } from "./dialect.ts";
import type { FilterNode } from "./filters.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

/** The events a unit's activity is read from, the liveness events, unless told: `aggregate.ts`'s `LIVENESS_EVENTS`. */
export const AI_UNIT_LIVENESS_EVENTS = [
	"$ai_generation",
	"$ai_span",
	"$ai_embedding",
	"$ai_trace",
] as const;

/** Which unit a read is of: a trace by its `$ai_trace_id`, a session by its `$ai_session_id`. */
export interface AiUnit {
	target: "trace" | "session";
	/** The trace id, or the `$ai_session_id`. */
	unit: string;
}

const UNIT_PROPERTY = { trace: "$ai_trace_id", session: "$ai_session_id" } as const;

/** The unit's id on an event, as text: a number as its digits, as `aitraces.ts` compares ids. */
const unitText = (dialect: Dialect, target: AiUnit["target"], alias = "e."): string =>
	dialect.jsonText(`${alias}properties`, literal(UNIT_PROPERTY[target]));

function planOf(sql: string, scans: Scan[]): QueryPlan {
	return {
		sql,
		reads: unique(scans.filter((scan) => scan.table === "events").flatMap((scan) => scan.columns)),
		tables: unique(scans.map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}

/** A window of event times with both ends included, `[from, to]`, as PostHog's `timestamp <= date_to` reads it. */
const inclusive = (from: number, to: number): { from: Date; to: Date; inclusive: true } => ({
	from: new Date(from),
	to: new Date(to),
	inclusive: true,
});

/** Its arrivals: the events a window of event times can hold arrived within it, give or take the lag. */
const arrivalsOf = (from: number, to: number): TimeWindow => ({
	from: new Date(from),
	to: new Date(to + 1),
});

// ---- Settling ---------------------------------------------------------------------

/**
 * A settle probe (`check_trace_settled_activity`,
 * `check_session_settled_activity`): of the unit's liveness events that
 * arrived at or after `since`, the latest arrival, `last_seen`, and how many,
 * `event_count`. One row always, `last_seen` null where none arrived.
 * `until`, now, bounds only what the estimate expects it to read.
 */
export function aiUnitArrivalQuery(
	probe: AiUnit & { events: readonly string[]; since: number; until: number },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const sql = `SELECT max(e.__ingest_ts) AS last_seen, count(*) AS event_count
FROM ${b.catalog.events} e
WHERE ${projectWhere(b.project, "e.")}
  AND e.__ingest_ts >= ${timestamp(new Date(probe.since))}
  AND e.event IN (${probe.events.map(literal).join(", ")})
  AND ${unitText(b.dialect, probe.target)} = ${literal(probe.unit)}`;
	return planOf(sql, [
		{
			table: "events",
			columns: ["project_id", "__ingest_ts", "event", "properties"],
			ingest: { from: new Date(probe.since), to: new Date(Math.max(probe.since, probe.until) + 1) },
			names: probe.events,
		},
	]);
}

/**
 * A backfill's quiet point's read (`find_evaluation_quiet_point_activity`):
 * the times of the unit's liveness events from `from` to `to`, both
 * included, earliest first, `limit` at most.
 */
export function aiUnitTimestampsQuery(
	read: AiUnit & { events: readonly string[]; from: number; to: number; limit: number },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const arrivals = arrivalsOf(read.from, read.to);
	const sql = `SELECT e.timestamp AS timestamp
FROM ${b.catalog.events} e
WHERE ${[
		...projectArrivalWhere(arrivals, b, "e."),
		`e.timestamp >= ${timestamp(new Date(read.from))}`,
		`e.timestamp <= ${timestamp(new Date(read.to))}`,
		`e.event IN (${read.events.map(literal).join(", ")})`,
		`${unitText(b.dialect, read.target)} = ${literal(read.unit)}`,
	].join("\n  AND ")}
ORDER BY e.timestamp
LIMIT ${Math.trunc(read.limit)}`;
	return planOf(sql, [
		{
			table: "events",
			columns: ["project_id", "__ingest_ts", "timestamp", "event", "properties"],
			...windowScanOf(arrivals, b.lag, b.late),
			names: read.events,
		},
	]);
}

// ---- A trace --------------------------------------------------------------------------

/**
 * A trace's fetch preflight (`_count_trace_events`): how many of its events
 * named in `events` happened from `from` to `to`, both included.
 */
export function aiTraceEventCountQuery(
	read: { trace_id: string; events: readonly string[]; from: number; to: number },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const source = new AiSource(b, []);
	source.columns.add("event_id");
	const window = {
		arrivals: arrivalsOf(read.from, read.to),
		happened: inclusive(read.from, read.to),
	};
	const where = [`${source.field("trace_id")} = ${literal(read.trace_id)}`];
	const sql = `${source.sql(["e.event_id AS uuid"], window, read.events, where)}
SELECT count(DISTINCT uuid) AS event_count
FROM ai_events`;
	return planOf(
		sql,
		source.scans(
			{ arrivals: window.arrivals, happened: arrivalsOf(read.from, read.to) },
			read.events,
			[],
		),
	);
}

// ---- A session -----------------------------------------------------------------------

/**
 * The events of a session's traces, as `ai_events` and `session_traces`:
 * the six kinds, of a trace one of whose events carries the session, from
 * `from` to `to`, both included. Made once the source's columns are named,
 * as its scans are read from them.
 */
function sessionRead(
	source: AiSource,
	read: { session_id: string; from: number; to: number },
	select: readonly string[],
): { sql: string; scans: Scan[] } {
	const window = {
		arrivals: arrivalsOf(read.from, read.to),
		happened: inclusive(read.from, read.to),
	};
	const ctes = source.sql(
		[
			`${source.field("trace_id")} AS trace_id`,
			`${source.field("session_id")} AS session_id`,
			...select,
		],
		window,
		AI_TRACE_EVENTS,
		[],
	);
	return {
		sql: `${ctes},
session_traces AS (
    SELECT DISTINCT trace_id
    FROM ai_events
    WHERE session_id = ${literal(read.session_id)}
)`,
		scans: source.scans(
			{ arrivals: window.arrivals, happened: arrivalsOf(read.from, read.to) },
			AI_TRACE_EVENTS,
			[],
		),
	};
}

/**
 * A session's fetch preflight (`_count_session_events`): how many events
 * its traces have from `from` to `to`, both included, and the earliest of
 * their times, `first_seen`, which is where the session really started.
 * One row always, as an ungrouped aggregate.
 */
export function aiSessionEventCountQuery(
	read: { session_id: string; from: number; to: number },
	given: BuildOptions,
): QueryPlan {
	const source = new AiSource(built(given), []);
	source.columns.add("event_id");
	const session = sessionRead(source, read, ["e.event_id AS uuid", "e.timestamp AS timestamp"]);
	return planOf(
		`${session.sql}
SELECT count(DISTINCT a.uuid) AS event_count, min(a.timestamp) AS first_seen
FROM ai_events a
JOIN session_traces s ON a.trace_id = s.trace_id`,
		session.scans,
	);
}

/** Text's length in bytes, as ClickHouse's `length` of a string counts it. */
const byteLength = (dialect: Dialect, text: string): string =>
	dialect.name === "duckdb" ? `strlen(${text})` : `octet_length(${text})`;

/**
 * A session's payload (`_sum_session_payload_bytes`): the bytes of its
 * traces' events' properties from `from` to `to`, both included, each event
 * once, as the fetch reads them — what the SDK sent, the columns ingest
 * moved some into put back — so every byte the fetch holds is summed: every
 * `$ai_*` conversation property is among them. A second read, after the
 * count: summing lengths reads the conversations, which a runaway session's
 * count rejects without paying for.
 */
export function aiSessionPayloadQuery(
	read: { session_id: string; from: number; to: number },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const source = new AiSource(b, []);
	source.columns.add("event_id");
	const session = sessionRead(source, read, [
		"e.event_id AS uuid",
		`${byteLength(b.dialect, source.properties())} AS payload_bytes`,
	]);
	return planOf(
		`${session.sql}
SELECT coalesce(sum(payload_bytes), 0) AS payload_bytes
FROM (
    SELECT a.uuid, min(a.payload_bytes) AS payload_bytes
    FROM ai_events a
    JOIN session_traces s ON a.trace_id = s.trace_id
    GROUP BY a.uuid
) events`,
		session.scans,
	);
}

/**
 * A session's traces' events (`SessionQueryRunner`, as an evaluation reads
 * it): every event of each trace from `from` to `to`, both included, each
 * once, as `aitree.ts` reads a row — its properties but a `$ai_trace`
 * event's, whose states come instead — by trace, then time and id; `limit`
 * rows and one more, so a session longer than a run may read is known to be.
 */
export function aiSessionRowsQuery(
	read: { session_id: string; from: number; to: number; limit: number },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const source = new AiSource(b, []);
	const fields: Array<[string, string]> = [
		["uuid", "e.event_id"],
		["event", "e.event"],
		["timestamp", "e.timestamp"],
		["distinct_id", "e.distinct_id"],
		...AI_ROW_FIELDS.filter((name) => name !== "trace_id" && name !== "session_id").map(
			(name): [string, string] => [name, source.field(name)],
		),
		["properties", `CASE WHEN e.event <> '$ai_trace' THEN ${source.properties()} END`],
		["input_state", state(b.dialect, "$ai_input_state")],
		["output_state", state(b.dialect, "$ai_output_state")],
	];
	source.columns.add("event_id").add("distinct_id");
	const session = sessionRead(
		source,
		read,
		fields.map(([name, sql]) => `${sql} AS ${name}`),
	);
	const picked = ["trace_id", "session_id", ...fields.map(([name]) => name)];
	return planOf(
		`${session.sql}
SELECT a.uuid, ${picked
			.filter((name) => name !== "uuid")
			.map((name) => `min(a.${name}) AS ${name}`)
			.join(", ")}
FROM ai_events a
JOIN session_traces s ON a.trace_id = s.trace_id
GROUP BY a.uuid
ORDER BY trace_id, timestamp, uuid
LIMIT ${Math.trunc(read.limit) + 1}`,
		session.scans,
	);
}

/** A `$ai_trace` event's state as its raw JSON: what `aitree.ts` parses into the trace's input and output. */
const state = (dialect: Dialect, key: string): string =>
	`CASE WHEN e.event = '$ai_trace' THEN ${dialect.jsonRaw("e.properties", literal(key))} END`;

// ---- Dry runs' samples ------------------------------------------------------------------

/**
 * The traces a dry run samples (`_sample_recent_traces`): those with a
 * generation from `from` to `to`, both included, that matched the
 * conditions, each with its earliest matching generation's time — when an
 * online run would have started, `trigger_timestamp` — newest first by its
 * latest one, ties by id, `limit` at most.
 */
export function aiRecentTracesQuery(
	sample: { from: number; to: number; limit: number; filters?: FilterNode },
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const source = new AiSource(b, [sample.filters]);
	const window = {
		arrivals: arrivalsOf(sample.from, sample.to),
		happened: inclusive(sample.from, sample.to),
	};
	const where = sample.filters ? [source.filter(sample.filters)] : [];
	const sql = `${source.sql(
		[`${source.field("trace_id")} AS trace_id`, "e.timestamp AS timestamp"],
		window,
		["$ai_generation"],
		where,
	)}
SELECT trace_id, min(timestamp) AS trigger_timestamp, max(timestamp) AS latest
FROM ai_events
GROUP BY trace_id
ORDER BY latest DESC, trace_id DESC
LIMIT ${Math.trunc(sample.limit)}`;
	return planOf(
		sql,
		source.scans(
			{ arrivals: window.arrivals, happened: arrivalsOf(sample.from, sample.to) },
			["$ai_generation"],
			[sample.filters],
		),
	);
}

/**
 * The sessions a dry run samples (`_sample_quiet_sessions`): those with a
 * liveness event from `from` to `to`, both included, a generation among them
 * that matched the conditions, and none after `quiet_cutoff` — gone quiet,
 * as a session evaluation would wait for — the most recently active first,
 * ties by id, `limit` at most. Quiet by the events' own time, not arrival:
 * an empty read here is an answer, not a failure.
 */
export function aiQuietSessionsQuery(
	sample: {
		from: number;
		to: number;
		quiet_cutoff: number;
		limit: number;
		filters?: FilterNode;
	},
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const source = new AiSource(b, [sample.filters]);
	const window = {
		arrivals: arrivalsOf(sample.from, sample.to),
		happened: inclusive(sample.from, sample.to),
	};
	const session = source.field("session_id");
	const matched = sample.filters
		? `e.event = '$ai_generation' AND ${source.filter(sample.filters)}`
		: "e.event = '$ai_generation'";
	const sql = `${source.sql(
		[
			`${session} AS session_id`,
			"e.timestamp AS timestamp",
			`CASE WHEN ${matched} THEN 1 ELSE 0 END AS matched`,
		],
		window,
		AI_UNIT_LIVENESS_EVENTS,
		[`${session} <> ''`],
		false,
	)}
SELECT session_id, min(timestamp) AS trigger_timestamp, max(timestamp) AS last_seen
FROM ai_events
GROUP BY session_id
HAVING sum(matched) > 0
   AND max(timestamp) <= ${timestamp(new Date(sample.quiet_cutoff))}
ORDER BY last_seen DESC, session_id DESC
LIMIT ${Math.trunc(sample.limit)}`;
	return planOf(
		sql,
		source.scans(
			{ arrivals: window.arrivals, happened: arrivalsOf(sample.from, sample.to) },
			AI_UNIT_LIVENESS_EVENTS,
			[sample.filters],
		),
	);
}
