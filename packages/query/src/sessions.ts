/**
 * Sessions, as PostHog's sessions table has them (`posthog/models/
 * raw_sessions/sessions_v3.py` and `posthog/hogql/database/schema/
 * sessions_v3.py` at 6e7cc9f): one row per session, from every event of it.
 *
 * - A session is the events with one `$session_id`, a UUIDv7, in any case.
 *   Events with any other id, or none, are in no session, as in PostHog.
 * - Its entry and exit are its first and last page or screen view; another
 *   event counts only when no page or screen view has the field. Each entry
 *   field is the first view that has it. The channel type's inputs all come
 *   from the first view alone. This is PostHog's newest sessions table's
 *   order. The default one at that commit takes the first event of any kind.
 * - Empty and `"null"` values count as missing, and an empty `gclid` is no
 *   gclid. That is the default table's handling, which PostHog's tests have:
 *   its newest table counts an empty `gclid` as one.
 * - Bounce: one page or screen view, no `$autocapture`, and under ten seconds
 *   from first event to last, of any kind. Duration counts whole seconds
 *   crossed, as ClickHouse's `dateDiff('second', …)` does.
 * - Each event counts once by its id, however often it was stored.
 * - A session's own counts are its own, its events' weights aside: a
 *   sampled visitor is kept whole, so a kept session is whole too. Where
 *   sessions are counted, `weighted` gives each its least weight, `w`, as
 *   many sessions as it stands for (`common.ts`'s `weight`).
 *
 * A session's events are read from a day before the window to a day after
 * it. posthog-js ends a session at 24 hours, so that holds all of one that
 * has an event in the window. PostHog reads a session whose id was made up
 * to three days either side; one that ran longer than a day is cut here.
 */

import { channelStages } from "./channels.ts";
import type { Built } from "./common.ts";
import { weight, windowScanOf, windowSql } from "./common.ts";
import { propertyColumns, propertyText, type RowContext } from "./filters.ts";
import type { Scan, TimeWindow } from "./types.ts";

const DAY_MS = 86_400_000;

/** PostHog's `bounceRateDurationSeconds` default. */
export const BOUNCE_SECONDS = 10;

/** A session id PostHog makes a session of: a UUIDv7, in any case. */
const UUID_V7 = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-7[0-9a-fA-F]{3}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

/** The window a question's sessions are read from: a day either side of it. */
export function sessionsWindow(window: TimeWindow): TimeWindow {
	return {
		from: new Date(window.from.getTime() - DAY_MS),
		to: new Date(window.to.getTime() + DAY_MS),
	};
}

/** Whether `column` holds a session id PostHog makes a session of. */
export function sessionIdSql(column: string, b: Built): string {
	return b.dialect.regex(column, `'${UUID_V7}'`);
}

/** ClickHouse's `path()`: after `//` and the host, up to `?` or `#`; `''` without `//`. */
export function pathSql(url: string, b: Built): string {
	return `CASE WHEN ${url} IS NULL THEN NULL WHEN ${b.dialect.regex(url, "'^[^/]*//'")} THEN regexp_replace(${url}, '^[^/]*//[^/?#]*([^?#]*).*$', '\\1') ELSE '' END`;
}

/** ClickHouse's `domain()`: the host, without scheme, user or port; `''` without a dot. */
export function domainSql(url: string): string {
	const host = `regexp_replace(${url}, '^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?(?://)?(?:[^@/?#]*@)?([^:/?#]*).*$', '\\1')`;
	return `CASE WHEN ${url} IS NULL THEN NULL WHEN ${host} LIKE '%.%' THEN ${host} ELSE '' END`;
}

export interface Sessions {
	/** `sessions`, and the CTEs before it. */
	ctes: string[];
	/** The read of `events` it makes. */
	scan: Scan;
}

export interface SessionsOptions {
	/** Its channel type: three more stages, and SQL of some size. */
	channel?: boolean;
	bounceSeconds?: number;
	/** Each session's least weight, `w`, for a count of sessions to sum: its events' `sample_interval`. */
	weighted?: boolean;
}

/**
 * The sessions with an event in `window`: CTEs ending in `sessions`, keyed
 * by `sid`, the id in lower case.
 */
export function sessionsCtes(
	window: TimeWindow,
	b: Built,
	options: SessionsOptions = {},
): Sessions {
	const read = sessionsWindow(window);
	const row: RowContext = { dialect: b.dialect, events: "e." };
	const columns = new Set([
		"project_id",
		"session_id",
		"timestamp",
		"event",
		"event_id",
		"__ingest_ts",
		...(options.weighted ? ["sample_interval"] : []),
	]);
	const text = (key: string) => {
		const property = { type: "event" as const, key };
		for (const column of propertyColumns(property, row)) columns.add(column);
		return `nullif(nullif(${propertyText(property, row)}, ''), 'null')`;
	};
	const fields = {
		url: text("$current_url"),
		referrer: text("$referring_domain"),
		utm_source: text("utm_source"),
		utm_medium: text("utm_medium"),
		utm_campaign: text("utm_campaign"),
		utm_term: text("utm_term"),
		utm_content: text("utm_content"),
		gclid: text("gclid"),
		fbclid: text("fbclid"),
		gad_source: text("gad_source"),
		click: text("$external_click_url"),
	};
	const ctes = [
		`sev AS (
    SELECT lower(e.session_id) AS sid, e.timestamp AS ts, e.event_id AS id, e.event AS event,
        CASE WHEN e.event IN ('$pageview', '$screen') THEN 0 ELSE 1 END AS pri,${options.weighted ? ` ${weight("e")} AS w,` : ""}
        ${Object.entries(fields)
					.map(([name, sql]) => `${sql} AS ${name}`)
					.join(",\n        ")}
    FROM ${b.catalog.events} e
    WHERE ${windowSql(read, b, "e.")}
      AND ${sessionIdSql("e.session_id", b)}
)`,
	];
	const first = (x: string) =>
		b.dialect.first(x, `CASE WHEN ${x} IS NULL THEN 1 ELSE 0 END, pri, ts, id`);
	const last = (x: string) =>
		b.dialect.first(x, `CASE WHEN ${x} IS NULL THEN 1 ELSE 0 END, pri, ts DESC, id DESC`);
	// The first view's own values, missing or not: the channel's inputs.
	const own = (x: string) => b.dialect.first(x, "pri, ts, id");
	const distinct = (events: string) => `count(DISTINCT CASE WHEN event IN (${events}) THEN id END)`;
	ctes.push(`sagg AS (
    SELECT sid,${options.weighted ? " min(w) AS w," : ""}
        min(ts) AS start_ts, max(ts) AS end_ts,
        ${first("url")} AS entry_url, ${last("url")} AS end_url,
        ${first("referrer")} AS entry_referring_domain,
        ${first("utm_source")} AS entry_utm_source, ${first("utm_medium")} AS entry_utm_medium,
        ${first("utm_campaign")} AS entry_utm_campaign, ${first("utm_term")} AS entry_utm_term,
        ${first("utm_content")} AS entry_utm_content,
        ${own("utm_source")} AS ch_s, ${own("utm_medium")} AS ch_m, ${own("utm_campaign")} AS ch_c,
        ${own("referrer")} AS ch_r, ${own("gad_source")} AS ch_a,
        ${own("CASE WHEN gclid IS NULL THEN 0 ELSE 1 END")} AS ch_g,
        ${own("CASE WHEN fbclid IS NULL THEN 0 ELSE 1 END")} AS ch_f,
        ${b.dialect.first("click", "CASE WHEN click IS NULL THEN 1 ELSE 0 END, ts DESC, id DESC")} AS last_external_click_url,
        ${distinct("'$pageview'")} AS pageviews, ${distinct("'$screen'")} AS screens,
        ${distinct("'$autocapture'")} AS autocaptures, ${distinct("'$pageview', '$screen'")} AS views
    FROM sev
    GROUP BY sid
)`);
	const seconds = options.bounceSeconds ?? BOUNCE_SECONDS;
	const duration = `CAST(date_part('epoch', date_trunc('second', end_ts)) - date_part('epoch', date_trunc('second', start_ts)) AS BIGINT)`;
	ctes.push(`sbase AS (
    SELECT *, ${duration} AS duration,
        ${pathSql("entry_url", b)} AS entry_pathname, ${pathSql("end_url", b)} AS end_pathname,
        ${domainSql("entry_url")} AS entry_hostname, ${domainSql("end_url")} AS end_hostname
    FROM sagg
)`);
	const bounce = `CASE WHEN views = 0 THEN NULL WHEN views >= 2 OR autocaptures > 0 OR duration >= ${seconds} THEN 0 ELSE 1 END`;
	if (options.channel) {
		const [normal, kinds, channel] = channelStages(
			{
				source: "ch_s",
				medium: "ch_m",
				campaign: "ch_c",
				referring_domain: "ch_r",
				has_gclid: "ch_g = 1",
				has_fbclid: "ch_f = 1",
				gad_source: "ch_a",
			},
			b.dialect,
			// A project's own rules read the first view's UTM tags and referrer, not lowercased.
			b.channelRules
				? {
						rules: b.channelRules,
						fields: {
							utm_source: "ch_s",
							utm_medium: "ch_m",
							utm_campaign: "ch_c",
							referring_domain: "ch_r",
							url: "entry_url",
							hostname: "entry_hostname",
							pathname: "entry_pathname",
						},
					}
				: undefined,
		);
		ctes.push(
			`sch1 AS (SELECT *, ${bounce} AS is_bounce, ${(normal as string[]).join(", ")} FROM sbase)`,
		);
		ctes.push(`sch2 AS (SELECT *, ${(kinds as string[]).join(", ")} FROM sch1)`);
		ctes.push(`sessions AS (SELECT *, ${(channel as string[]).join(", ")} FROM sch2)`);
	} else {
		ctes.push(`sessions AS (SELECT *, ${bounce} AS is_bounce FROM sbase)`);
	}
	return {
		ctes,
		scan: { table: "events", columns: [...columns], ...windowScanOf(read, b.lag, b.late) },
	};
}
