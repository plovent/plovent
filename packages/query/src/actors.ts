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
	 * With the event each actor is counted at, a row an actor, as `msid`,
	 * `meid` and `mwid`: its session, id and window (a funnel's `matched`),
	 * listed beside each actor, its time `last_seen`.
	 */
	matched?: boolean;
}

/** An event's session, id and window, as rows that carry it name them. */
export const MATCHED_SELECT = [
	{ column: "session_id", as: "msid" },
	{ column: "event_id", as: "meid" },
	{ column: "window_id", as: "mwid" },
] as const;

/**
 * The most of an actor's events listed with their recordings: PostHog's
 * `groupUniqArray(100)` of a trend's `matching_events`.
 */
export const MATCHED_EVENTS = 100;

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
	// A row an actor, so any of its own is its event.
	const matched = rows.matched ? ", min(msid) AS msid, min(meid) AS meid, min(mwid) AS mwid" : "";
	const ctes = [
		...rows.ctes,
		`counted AS (
    SELECT actor, count(ts) AS events, max(ts) AS last_seen${rows.by === "session" ? ", min(person) AS person" : ""}${matched}
    FROM (${rows.sql}) r
    WHERE actor IS NOT NULL
    GROUP BY actor
)`,
	];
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
	if (rows.matched) select += ", c.msid, c.meid, c.mwid";
	const sql = `WITH ${ctes.join(",\n")}
SELECT ${select}
FROM counted c
${join}${where}
ORDER BY c.events DESC, c.actor
LIMIT ${Math.trunc(page.limit) + 1}`;
	return {
		sql,
		reads: unique(scans.filter((scan) => scan.table === "events").flatMap((scan) => scan.columns)),
		tables: unique(scans.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}

/**
 * The events some of a cell's actors are counted at, for their recordings:
 * PostHog's trends' `matching_events`, `groupUniqArray(100)` of each actor's
 * events' `(timestamp, uuid, $session_id, $window_id)`. `rows` carry each
 * event (`msid`, `meid`, `mwid`, as a trend's `matched` cell's do); read
 * again for the actors of a page, a row an event: each event once, those in
 * no session left out, as no recording holds them, and of the rest the
 * latest 100 an actor (`MATCHED_EVENTS`), where PostHog keeps any 100.
 */
export function matchedEventsPlan(rows: ActorRows, actors: readonly string[]): QueryPlan {
	if (actors.length === 0) throw new Error("A page's matched events are of its actors");
	const sql = `${rows.ctes.length ? `WITH ${rows.ctes.join(",\n")}\n` : ""}SELECT actor, ts, msid, meid, mwid
FROM (
    SELECT actor, ts, msid, meid, mwid,
        row_number() OVER (PARTITION BY actor ORDER BY ts DESC, meid) AS n
    FROM (
        SELECT r.actor, r.ts, r.msid, r.meid, r.mwid
        FROM (${rows.sql}) r
        WHERE r.actor IN (${actors.map((actor) => literal(actor)).join(", ")})
          AND r.msid IS NOT NULL
          AND r.msid <> ''
        GROUP BY r.actor, r.ts, r.msid, r.meid, r.mwid
    ) e
) m
WHERE n <= ${MATCHED_EVENTS}`;
	return {
		sql,
		reads: unique(
			rows.scans.filter((scan) => scan.table === "events").flatMap((scan) => scan.columns),
		),
		tables: unique(rows.scans.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans: rows.scans,
	};
}
