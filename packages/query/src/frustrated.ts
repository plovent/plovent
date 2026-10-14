/**
 * PostHog's "Frustration signals" collection (`synthetic-frustrated`,
 * `posthog/session_recordings/synthetic_playlists.py` at `6e7cc9f`,
 * `FrustrationSignalsPlaylistSource`): the sessions with rage clicks or
 * errors in a window, by a score of 3 a rage click and 2 an exception, those
 * scoring over 5, the highest first, at most 1,000. REPLAY.md §5.
 *
 * PostHog's query, over `events`, with `session_id` its
 * `properties.$session_id`. Two differences: an event stored twice counts
 * once, as PostHog's table keeps one copy once its parts merge; and sessions
 * with the same score are ordered by their id, where PostHog leaves the order
 * to chance.
 */

import { built, unique, windowScanOf, windowSql } from "./common.ts";
import { literal } from "./dialect.ts";
import type { BuildOptions, QueryPlan, TimeWindow } from "./types.ts";

/** PostHog's `MIN_FRUSTRATION_SCORE`: a session must score over it. */
export const MIN_FRUSTRATION_SCORE = 5;

/** PostHog's `LIMIT 1000`. */
export const MAX_FRUSTRATED_SESSIONS = 1000;

const RAGE_CLICK = "$rageclick";
const EXCEPTION = "$exception";

/**
 * The frustrated sessions of a window, both ends included as PostHog's are:
 * rows of `session_id` and `frustration_score`, the highest first.
 */
export function frustratedSessions(window: TimeWindow, given: BuildOptions): QueryPlan {
	const b = built(given);
	const { catalog, lag, late } = b;
	// PostHog's `timestamp <= now`: the window's end, kept.
	const read = { from: window.from, to: new Date(window.to.getTime() + 1) };
	const counted = (event: string) =>
		`count(DISTINCT CASE WHEN e.event = ${literal(event)} THEN e.event_id END)`;
	const score = `${counted(RAGE_CLICK)} * 3 + ${counted(EXCEPTION)} * 2`;
	const sql = `SELECT e.session_id AS session_id, ${score} AS frustration_score
FROM ${catalog.events} e
WHERE e.event IN (${literal(RAGE_CLICK)}, ${literal(EXCEPTION)})
  AND ${windowSql(read, b, "e.")}
  AND e.session_id IS NOT NULL
  AND e.session_id <> ''
GROUP BY e.session_id
HAVING ${score} > ${MIN_FRUSTRATION_SCORE}
ORDER BY frustration_score DESC, session_id
LIMIT ${MAX_FRUSTRATED_SESSIONS}`;
	const columns = unique([
		"project_id",
		"event",
		"event_id",
		"session_id",
		"timestamp",
		"__ingest_ts",
	]);
	return {
		sql,
		reads: columns,
		tables: [],
		source: "raw",
		scans: [
			{
				table: "events",
				columns,
				...windowScanOf(read, lag, late),
				names: [RAGE_CLICK, EXCEPTION],
			},
		],
	};
}
