/**
 * The test account filter that leaves out a local development host's events
 * (API.md §5.16): `localhost`, a `*.localhost`, a `*.test`, `127.0.0.1` or
 * `::1`, bracketed as a browser's `$host` has it or not, any port; an event
 * without a `$host` kept. A project's whole default until it sets its own
 * (`settings.ts`), and what the app's "Local development" switch takes out
 * and puts back. Its own module, with nothing imported, so the app's page
 * takes it without the schema.
 */
export const LOCAL_DEVELOPMENT_FILTER = Object.freeze({
	type: "event",
	key: "$host",
	operator: "not_regex",
	value: "^((.+\\.)?localhost|.+\\.test|127\\.0\\.0\\.1|\\[::1\\]|::1)(:\\d+)?$",
} as const);

/** Whether a test account filter is the local development one, however it was sent back. */
export const isLocalDevelopmentFilter = (filter: unknown): boolean => {
	const one = filter as Record<string, unknown> | null;
	return (
		typeof one === "object" &&
		one !== null &&
		one.type === LOCAL_DEVELOPMENT_FILTER.type &&
		one.key === LOCAL_DEVELOPMENT_FILTER.key &&
		one.operator === LOCAL_DEVELOPMENT_FILTER.operator &&
		one.value === LOCAL_DEVELOPMENT_FILTER.value
	);
};

/**
 * The question kinds that take `filter_test_accounts`, by name, for the app's
 * page, which takes no schema: the settings' `TEST_FILTERED_KINDS`, read off
 * the schemas, is held to it by a test, so a kind that gains the field fails
 * that test until it is named here too.
 */
export const TEST_FILTERED_KIND_NAMES: readonly string[] = Object.freeze([
	"ai_evaluation_runs",
	"ai_evaluation_summary",
	"ai_sessions",
	"ai_trace",
	"ai_traces",
	"ai_users",
	"attribution",
	"error_issue_breakdowns",
	"error_issue_releases",
	"error_issues",
	"events",
	"experiment",
	"experiment_exposures",
	"experiment_heatmap",
	"experiment_replays",
	"funnel",
	"heatmap",
	"heatmap_events",
	"lifecycle",
	"paths",
	"paths_v1",
	"persons",
	"recordings",
	"retention",
	"scroll_depth",
	"stickiness",
	"trend",
	"web_ai_bots",
	"web_overview",
	"web_stats",
	"web_vitals",
]);
