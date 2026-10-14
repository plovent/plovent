/**
 * PostHog's session properties (`posthog/hogql/database/schema/
 * sessions_v3.py`), as the columns of `sessions` (`sessions.ts`) hold them.
 * Each is the column, and how a filter reads it as text.
 */
export const SESSION_PROPERTIES: Readonly<
	Record<string, { column: string; kind: "text" | "number" | "time" | "flag" }>
> = {
	$session_duration: { column: "duration", kind: "number" },
	$start_timestamp: { column: "start_ts", kind: "time" },
	$end_timestamp: { column: "end_ts", kind: "time" },
	$entry_current_url: { column: "entry_url", kind: "text" },
	$end_current_url: { column: "end_url", kind: "text" },
	$exit_current_url: { column: "end_url", kind: "text" },
	$entry_pathname: { column: "entry_pathname", kind: "text" },
	$end_pathname: { column: "end_pathname", kind: "text" },
	$exit_pathname: { column: "end_pathname", kind: "text" },
	$entry_hostname: { column: "entry_hostname", kind: "text" },
	$end_hostname: { column: "end_hostname", kind: "text" },
	$entry_referring_domain: { column: "entry_referring_domain", kind: "text" },
	$entry_utm_source: { column: "entry_utm_source", kind: "text" },
	$entry_utm_medium: { column: "entry_utm_medium", kind: "text" },
	$entry_utm_campaign: { column: "entry_utm_campaign", kind: "text" },
	$entry_utm_term: { column: "entry_utm_term", kind: "text" },
	$entry_utm_content: { column: "entry_utm_content", kind: "text" },
	$channel_type: { column: "channel_type", kind: "text" },
	$pageview_count: { column: "pageviews", kind: "number" },
	$screen_count: { column: "screens", kind: "number" },
	$autocapture_count: { column: "autocaptures", kind: "number" },
	$is_bounce: { column: "is_bounce", kind: "flag" },
	$last_external_click_url: { column: "last_external_click_url", kind: "text" },
};

/** Whether a session property is one PostHog's sessions have. */
export function isSessionProperty(key: string): boolean {
	return Object.hasOwn(SESSION_PROPERTIES, key);
}
