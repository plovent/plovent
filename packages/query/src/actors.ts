/**
 * Who is behind a number: the people, or groups, a cell of an insight
 * counts, as PostHog's actors queries list them (`InsightActorsQuery`, its
 * runners' `to_actors_query`, and `ActorsQueryRunner` at `6e7cc9f`).
 *
 * Each insight says which rows its cell counts (`ActorRows`: a trend's in
 * `trends.ts`, and the others' beside their own questions); this counts each
 * actor's, joins who they are now — a person's latest version, or a group's —
 * and lists them most events first, as PostHog's persons modal orders them,
 * then by actor, a page at a time.
 */

import { type Built, built, projectWhere, unique } from "./common.ts";
import { literal } from "./dialect.ts";
import type { BuildOptions, QueryPlan, Scan } from "./types.ts";

/** The rows a cell counts, each with its actor and its time. */
export interface ActorRows {
	funnelStage?: import("./basin-funnel.ts").FunnelStage | undefined;
	/** What `sql` reads. */
	ctes: string[];
	/**
	 * Rows of `(actor, ts)`: one for each of an actor's events the cell
	 * counts. An actor the cell counts with no event in it — lifecycle's
	 * dormant — has one row whose `ts` is null, and no events.
	 */
	sql: string;
	scans: Scan[];
	/** The group type the actors are, where they are groups. */
	group?: string;
	/**
	 * Where the actors are an expression's values, PostHog's
	 * `funnelAggregateByHogQL`: `session`, a session's id, each with its
	 * person, `sql` rows of `(actor, ts, person)`; `value`, any other.
	 */
	by?: "session" | "value";
	/**
	 * With the events each actor is counted at. `actor`: a row an actor, its
	 * one event carried with it as `mk`, the key a funnel keeps it by
	 * (`funnels.ts`'s `keyedSql`), listed as `matched_event` with its own time
	 * (a funnel's `matched`). `events`: each row its own event, as `msid`,
	 * `meid` and `mwid`, its session, id and window, and each actor's latest
	 * `MATCHED_EVENTS` in a session gathered as its rows are counted, as
	 * `matched_events` (a trend's).
	 */
	matched?: "actor" | "events";
	/** Retention counts distinct instants even when several recordings match at once. */
	distinctTimes?: boolean;
}

/** An event's session, id and window, as rows that carry it name them. */
export const MATCHED_SELECT = [
	{ column: "session_id", as: "msid" },
	{ column: "event_id", as: "meid" },
	{ column: "window_id", as: "mwid" },
] as const;

/** Extra event columns for an actor list that asked for its recordings. */
export function matchedColumns(columns: Set<string>): string {
	for (const { column } of MATCHED_SELECT) columns.add(column);
	return MATCHED_SELECT.map(({ column, as }) => `, e.${column} AS ${as}`).join("");
}

/**
 * The most of an actor's events listed with their recordings: PostHog's
 * `groupUniqArray(100)` of a trend's `matching_events`.
 */
export const MATCHED_EVENTS = 100;

/** Between a matched event's fields, and between its events, in `matched_events`. */
export const MATCHED_FIELD = 31;
const FIELD = MATCHED_FIELD;
const EVENT = 30;

/** An event a number counts its actor at, in a session: PostHog's matching event. */
export interface MatchedEvent {
	session: string;
	uuid: string;
	/** Epoch ms. */
	at: number;
	window: string | null;
}

/**
 * An actor's events in a session, the latest `MATCHED_EVENTS`, as one text:
 * each its time in epoch ms, session, id and window, apart by `FIELD`, the
 * events apart by `EVENT`, latest first, of several at once the least id
 * first. Of rows `(ts, msid, meid, mwid)` already made distinct, so each
 * event once; with aggregates Basin SQL documents and no window function.
 * A text rather than a list, as both engines answer a text alike.
 */
function matchedEventsSql(): string {
	const ms = "CAST(round(date_part('epoch', ts) * 1000) AS BIGINT)";
	const fields = [`CAST(${ms} AS VARCHAR)`, "msid", "coalesce(meid, '')", "coalesce(mwid, '')"];
	const text = `concat(${fields.join(`, chr(${FIELD}), `)})`;
	const sessioned = "msid IS NOT NULL AND msid <> '' AND ts IS NOT NULL";
	return `array_to_string(array_slice(array_agg(${text} ORDER BY ts DESC, meid) FILTER (WHERE ${sessioned}), 1, ${MATCHED_EVENTS}), chr(${EVENT}))`;
}

/**
 * The events a page's row lists its actor at: a trend's `matched_events`,
 * or a funnel's one, `matched_event`, including the time in its key. A
 * funnel trend can count a later attempt than the period's first entry.
 */
export function matchedEvents(row: Record<string, unknown>): MatchedEvent[] {
	if (typeof row.matched_events === "string") {
		return row.matched_events.split(String.fromCharCode(EVENT)).flatMap((text) => {
			const [ms, session, uuid, window] = text.split(String.fromCharCode(FIELD));
			const at = Number(ms);
			if (!session || ms === undefined || ms === "" || !Number.isFinite(at)) return [];
			return [{ session, uuid: uuid ?? "", at, window: window ? window : null }];
		});
	}
	if (typeof row.matched_event !== "string") return [];
	const [us, uuid, session, window] = row.matched_event.split(String.fromCharCode(FIELD));
	const at = Math.trunc(Number(us) / 1000);
	if (!session || !us || !Number.isFinite(at)) return [];
	return [{ session, uuid: uuid ?? "", at, window: window ? window : null }];
}

export interface ActorsPage {
	/** Rows to show; one more is read, which says there is another page. */
	limit: number;
	/** The last row shown before: its events and its actor. */
	after?: { events: number; actor: string };
}

/** A page of the actors `rows` counts: who they are, with how many events and the latest. */
export function actorsPlan(rows: ActorRows, page: ActorsPage, given: BuildOptions): QueryPlan {
	const b: Built = built(given);
	const { catalog, dialect, project } = b;
	const latest = (column: string) => `${dialect.first(column, "version DESC")} AS ${column}`;
	const person = rows.by === "session" ? ", min(person) AS person" : "";
	let counted: string;
	if (rows.matched === "events") {
		// Each event once, with how many rows it is, so an actor's count is still
		// its rows'; and its events gathered in the same pass that counts them,
		// as PostHog's `groupUniqArray(100)` is, not read again for the page.
		counted = `counted AS (
    SELECT actor, ${rows.distinctTimes ? "count(DISTINCT ts)" : "sum(CASE WHEN ts IS NOT NULL THEN n ELSE 0 END)"} AS events, max(ts) AS last_seen${person},
        ${matchedEventsSql()} AS matched_events
    FROM (
        SELECT actor, ts, msid, meid, mwid${person}, count(*) AS n
        FROM (${rows.sql}) r
        WHERE actor IS NOT NULL
        GROUP BY actor, ts, msid, meid, mwid
    ) d
    GROUP BY actor
)`;
	} else {
		// A row an actor, so any of its own is its event.
		const matched = rows.matched === "actor" ? ", min(mk) AS matched_event" : "";
		counted = `counted AS (
    SELECT actor, count(ts) AS events, max(ts) AS last_seen${person}${matched}
    FROM (${rows.sql}) r
    WHERE actor IS NOT NULL
    GROUP BY actor
)`;
	}
	const ctes = [...rows.ctes, counted];
	const scans: Scan[] = [...rows.scans];
	let select: string;
	let join: string;
	if (rows.by === "value") {
		select = "c.actor, c.events, c.last_seen";
		join = "";
	} else if (rows.group !== undefined) {
		ctes.push(`actor_groups AS (
    SELECT group_key, ${latest("properties")}, min(created_at) AS created_at
    FROM ${catalog.groups}
    WHERE ${projectWhere(project)}
      AND group_type = ${literal(rows.group)}
    GROUP BY group_key
)`);
		select = "c.actor, c.events, c.last_seen, g.properties, g.created_at";
		join = "LEFT JOIN actor_groups g ON g.group_key = c.actor";
		scans.push({
			table: "groups",
			columns: ["project_id", "group_type", "group_key", "properties", "created_at", "version"],
		});
	} else {
		ctes.push(`actor_people AS (
    SELECT * FROM (
        SELECT id, ${["key", "created_at", "properties", "is_identified", "is_deleted"].map(latest).join(", ")}
        FROM ${catalog.persons}
        WHERE ${projectWhere(project)}
        GROUP BY id
    ) latest
    WHERE is_deleted = false
)`);
		select = "c.actor, c.events, c.last_seen, p.id, p.properties, p.created_at, p.is_identified";
		// A session's person, by the key its events carry; a person's own.
		join = `LEFT JOIN actor_people p ON p.key = ${rows.by === "session" ? "c.person" : "c.actor"}`;
		scans.push({
			table: "persons",
			columns: [
				"project_id",
				"id",
				"key",
				"created_at",
				"properties",
				"is_identified",
				"is_deleted",
				"version",
			],
		});
	}
	const where = page.after
		? `\nWHERE c.events < ${Math.trunc(page.after.events)} OR (c.events = ${Math.trunc(page.after.events)} AND c.actor > ${literal(page.after.actor)})`
		: "";
	if (rows.matched === "actor") select += ", c.matched_event";
	if (rows.matched === "events") select += ", c.matched_events";
	const sql = `WITH ${ctes.join(",\n")}
SELECT ${select}
FROM counted c
${join}${where}
ORDER BY c.events DESC, c.actor
LIMIT ${Math.trunc(page.limit) + 1}`;
	return {
		sql,
		funnelStage: rows.funnelStage,
		reads: unique(scans.filter((scan) => scan.table === "events").flatMap((scan) => scan.columns)),
		tables: unique(scans.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}
