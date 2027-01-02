/**
 * Every call the dashboard app (`apps/app`) makes of a deployment's API, by
 * method and path under `/v0` (`""` being `/v0` itself). Three places read
 * this one list, so they cannot drift apart:
 *
 * - the app, whose test fails on a call it makes that is not here
 *   (`apps/app/src/lib/app-calls.test.ts`);
 * - the auth Worker, which answers these alone from the app's page, each with
 *   a short token of the person's (`apps/auth/src/app.ts`, `changes.ts`,
 *   `proxy-secrets.ts`);
 * - edge-self, which sends these, from the page, to the auth Worker, and
 *   takes each kind's token on these routes alone (`apps/edge-self/src/app-page.ts`).
 *
 * A call missing from it reached the API with no token, and its 401 sent the
 * person back to sign in (the Funnels page's event names, 2026-11-10), or
 * the auth Worker answered it 404 (an issue's diagnosis, the same day).
 */

export type AppMethod = "GET" | "POST" | "PATCH" | "DELETE";

export interface AppCall {
	method: AppMethod;
	/** The path under `/v0`, its query aside. */
	path: RegExp;
}

/** A change, and the fields its JSON body may name: no others. */
export interface AppChange extends AppCall {
	fields: readonly string[];
	/** Its body's length at most, where it is longer than a change's 64 KiB: an image's. */
	maxBody?: number;
	/**
	 * The reads it needs beside its write, which its token alone carries,
	 * each where the person holds it: an alert's change, its question's
	 * (§5.29), as a live alert counts events and an SQL alert asks SQL.
	 */
	reads?: readonly ("query:read" | "sql:read")[];
}

/** What an alert's change needs beside `alert:write`: the read of what it asks. */
const ALERT_READS = ["query:read", "sql:read"] as const;

const ISSUE = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
/** A flag's key, never `local`: `/v0/flags/local` is a site's server's feed, its carry key in it. */
const FLAG = "(?!local(?:/|$))[A-Za-z0-9_-]+";
/** A person's id, as the person objects make one: never `erase`. */
const PERSON = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** A cohort's id. */
const COHORT = "[1-9][0-9]{0,15}";
/** A slot's key, as a catalogue holds one (`@plovent/flags`' `SLOT_KEY`). */
const SLOT = "[A-Za-z0-9][A-Za-z0-9_.-]{0,99}";
/** An image's base64 body at most (`slotassets.ts`' `ASSET_BODY_BYTES`: 2 MiB as base64, and room). */
export const SLOT_ASSET_BODY = Math.ceil((2 * 1024 * 1024) / 3) * 4 + 16 * 1024;
/** A landing page made without a merge, by its id (§5.68). */
const PAGE = "pg_[0-9a-f]{24}";
/** A campaign link's id, a UUID the server makes (§5.71). */
const LINK = ISSUE;
/** What a campaign link is made or changed with, but for its key and whether it is archived. */
const LINK_FIELDS = [
	"url",
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"note",
] as const;
/** A form's id (§5.65, `FORM_ID` of `forms.ts`), never the API's own paths beside it. */
const FORM = "(?!(?:submissions|addresses|export|erase)$)[a-z0-9][a-z0-9_-]{0,63}";
/** What a form is made or changed with from the Forms page, but for its id and whether it is on. */
const FORM_FIELDS = [
	"name",
	"fields",
	"layout",
	"redirect",
	"success_message",
	"retention_days",
	"agents",
	"turnstile",
] as const;
/** A Search Console connection's id (§5.72): `scc_` and a UUID's hex. */
const SEARCH_CONNECTION = "scc_[0-9a-f]{32}";
/** A Bing Webmaster Tools connection's id (§5.72): `bwc_` and a uuid's 32 hex digits. */
const BING_CONNECTION = "bwc_[0-9a-f]{32}";
/** An answer engine's provider, as AI visibility's routes name it (§5.72). */
const AI_PROVIDER = "(anthropic|openai|perplexity|dataforseo)";
/** An alert's id, a UUIDT (§5.29). */
const ALERT = ISSUE;
/** What a live alert is made or changed with from the Alerts page (§5.29): an insight alert's never. */
const LIVE_ALERT_FIELDS = [
	"name",
	"enabled",
	"calculation_interval",
	"live",
	"skip_weekend",
	"schedule_restriction",
	"snoozed_until",
	"notify_resolve",
	"renotify_interval_minutes",
] as const;
/** A hog function's id, a UUIDT: a channel for error tracking's notices named by one of its own (§5.22). */
const HOG_FUNCTION = ISSUE;
/** What a channel for error tracking's notices is made or changed with from the Alerts page (§5.22). */
const ERROR_CHANNEL_FIELDS = [
	"name",
	"events",
	"enabled",
	"webhook_url",
	"email_addresses",
	"inputs",
] as const;
/** An insight or a dashboard by its id, or an insight by its 8-character short id. */
const LIBRARY_ID = "[A-Za-z0-9]{1,20}";

/** What the app reads, with a token carrying the person's reads (`purpose: "app"`). */
export const APP_READS: readonly AppCall[] = [
	{
		method: "GET",
		path: /^\/(surveys|early_access_features|subscriptions|external_data_sources|batch_exports|notebooks|evaluations|warehouse_saved_queries|endpoints|prompts)$/,
	},
	{ method: "GET", path: /^\/notebooks\/[a-zA-Z0-9_-]+$/ },
	{ method: "POST", path: /^\/endpoints\/[a-zA-Z0-9_-]+\/run$/ },

	// Discovery: the projects, their limits and what they have spent.
	{ method: "GET", path: /^$/ },
	{ method: "POST", path: /^\/query$/ },
	{ method: "GET", path: new RegExp(`^/flags(/${FLAG}(/activity)?)?$`) },
	{ method: "GET", path: /^\/experiments(\/[A-Za-z0-9_-]+(\/results)?)?$/ },
	// The shared metrics experiments link, and the holdouts their rules name (§5.39).
	{ method: "GET", path: /^\/experiment_(saved_metrics|holdouts)(\/[0-9]+)?$/ },
	{ method: "GET", path: new RegExp(`^/error_tracking/issues/${ISSUE}/diagnosis$`) },
	// The pickers' event names, the charts' annotations and the bot audit.
	{ method: "GET", path: /^\/(events|annotations|bots)$/ },
	// The week's findings digest, the overview's card (§5.58).
	{ method: "GET", path: /^\/findings$/ },
	// People: one by a distinct id (`?distinct_id=`), or by their id (§7.1, §7.2).
	{ method: "GET", path: new RegExp(`^/persons(/${PERSON})?$`) },
	// Cohorts, each, and a static one's people (FLAGS.md §5).
	{ method: "GET", path: new RegExp(`^/cohorts(/${COHORT}(/persons)?)?$`) },
	// A flag's and an experiment's guardrails, an experiment's record, how long one needs
	// (a question, as `/query` is), and the project's change requests (§5.39, §5.45).
	{ method: "GET", path: new RegExp(`^/flags/${FLAG}/guardrails$`) },
	{ method: "GET", path: /^\/experiments\/[0-9]+\/(activity|guardrails|replays|heatmap)$/ },
	{ method: "POST", path: /^\/experiments(\/[0-9]+)?\/estimate$/ },
	{ method: "GET", path: /^\/approvals(\/[0-9]+)?$/ },
	// A preview link of a flag's variant (§5.46): a read, `feature_flag:read`, so an approver
	// holding no write opens what a request would launch.
	{ method: "POST", path: new RegExp(`^/flags/${FLAG}/preview$`) },
	// A slot variant's screenshots, which its change request shows (§5.52): an image the page
	// loads from its own origin, as its CSP's `img-src 'self'` allows.
	{ method: "GET", path: /^\/slots\/screenshots\/[0-9a-f]{64}\.png$/ },
	// The insights' property pickers, the SQL page, saved insights and their answers, and dashboards.
	{ method: "GET", path: /^\/properties$/ },
	{ method: "POST", path: /^\/sql$/ },
	{ method: "GET", path: new RegExp(`^/insights(/${LIBRARY_ID}(/answer)?)?$`) },
	{ method: "GET", path: new RegExp(`^/dashboards(/${LIBRARY_ID})?$`) },
	// Who made what: a maker's id as their name (§5.51).
	{ method: "GET", path: /^\/principals$/ },
	// The site's forms and, for a role that reads it, what people wrote in them (§5.65).
	{ method: "GET", path: /^\/forms(\/submissions)?$/ },
	// The props editor (§5.67): the catalogue's slots and routes, the drafts, a slot's props as a
	// form, and the requests to the developer's agent.
	{ method: "GET", path: /^\/slots(\/drafts|\/requests)?$/ },
	{ method: "GET", path: new RegExp(`^/slots/${SLOT}/form$`) },
	// Landing pages made without a merge (§5.68): the pages, the landing route's sections as forms, a
	// page and its versions.
	{ method: "GET", path: /^\/pages(\/sections)?$/ },
	{ method: "GET", path: new RegExp(`^/pages/${PAGE}(/versions)?$`) },
	// The project's settings (§5.16): whether local development is left out, which the pages and
	// the Install page's switch say.
	{ method: "GET", path: /^\/project\/settings$/ },
	// The project's campaign links (§5.71).
	{ method: "GET", path: new RegExp(`^/links(/${LINK})?$`) },
	// The project's Search Console properties, Bing Webmaster Tools keys and ad accounts, the
	// Connections page's (§5.72, §5.64).
	{ method: "GET", path: /^\/(search_console|bing_webmaster|ad_accounts)$/ },
	// The project's IndexNow: its key files and the site audit's posts, the Connections page's (§5.72).
	{ method: "GET", path: /^\/indexnow$/ },
	// AI visibility's engines, runs and prompts, the Connections and Search pages' (§5.72).
	{ method: "GET", path: /^\/ai_visibility(\/prompts)?$/ },
	// The Alerts page (§5.29): the project's alerts, one with its checks, a live one's minutes and
	// notices, and an alert's own destinations.
	{ method: "GET", path: new RegExp(`^/alerts(/${ALERT}(/live|/destinations)?)?$`) },
	// The Alerts page's Errors tab (§5.22): where error tracking's notices go, and the threshold
	// and spike detection that send two of them.
	{
		method: "GET",
		path: /^\/error_tracking\/(destinations|threshold_config|spike_detection_config)$/,
	},
];

/**
 * The scopes the app's changes' token may carry (`purpose: "app_change"`),
 * each only where the person holds it: what the auth Worker puts in it
 * (`apps/auth/src/changes.ts`, with full access beside them) and what the
 * API takes from it (`apps/edge-self/src/app-page.ts`), named once here so
 * neither drops one the other sends.
 */
export const APP_CHANGE_SCOPES = [
	"error_tracking:write",
	"feature_flag:write",
	// Cohorts made, changed and deleted, and a static one's people (FLAGS.md §5).
	"cohort:write",
	// A person erased (API.md §7.4), confirmed on the page.
	"person:write",
	// Experiments made and run (§5.39).
	"experiment:write",
	// Insights saved and dashboards kept (§5.28).
	"insight:write",
	"dashboard:write",
	// A change request decided by an approver, and commented on by whoever reads the record (§5.45).
	"change_request:write",
	"activity_log:read",
	// A slot's props edited by hand in the props editor, as drafts a person approves (§5.67).
	"slot_draft:write",
	// Local development counted or left out: the project's test account filters (§5.16).
	"project:write",
	// A campaign link made, changed or archived (§5.71).
	"link:write",
	// A live alert made, changed, snoozed or deleted, an insight alert turned off, snoozed or
	// deleted, and a test of either sent (§5.29).
	"alert:write",
	// An alert's own destination made, which sends where its maker says (§5.29), and a channel for
	// error tracking's notices made, changed, deleted or tested (§5.22).
	"hog_function:write",
	// One of the site's forms made, changed or turned off, never what people wrote (§5.65).
	"form:write",
	"survey:write",
	"early_access_feature:write",
	"notebook:write",
	"llm_prompt:write",
	"evaluation:write",
	"warehouse_view:write",
	"endpoint:write",
	"subscription:write",
	"batch_export:write",
] as const;

/**
 * What the app changes, with a token of its own (`purpose: "app_change"`):
 * an issue's status or severity, an issue diagnosed again, a flag turned
 * on or off, made, changed, deleted or rolled out, an experiment through its
 * lifecycle, changed, deleted, reset or copied, guardrails, a change put
 * back and a change request decided; a
 * cohort made, changed or deleted, and a static one's people added and taken
 * out; a person erased (§7.4); and an insight saved, changed or deleted, a
 * dashboard made, duplicated, renamed, described, filtered, arranged or
 * deleted, an insight or a text put on it, a text changed, and a tile taken
 * off (§5.28); and an alert made, changed, snoozed, deleted or tested, and
 * its own destinations made and taken off (§5.29); and a channel for error
 * tracking's notices made, changed, deleted or tested, and the threshold and
 * spike detection changed (§5.22); and one of the site's forms made, changed
 * or turned off (§5.65). One path may be a change
 * by two methods (a flag's or a cohort's `PATCH` and `DELETE`).
 */
export const APP_CHANGES: readonly AppChange[] = [
	{ method: "POST", path: /^\/surveys$/, fields: ["name", "questions", "type"] },
	{ method: "POST", path: /^\/early_access_features$/, fields: ["name", "stage", "description"] },
	{ method: "POST", path: /^\/notebooks$/, fields: ["title", "markdown"] },
	{ method: "POST", path: /^\/prompts$/, fields: ["name", "prompt"] },
	{
		method: "POST",
		path: /^\/evaluations$/,
		fields: ["name", "evaluation_type", "evaluation_config", "output_type"],
	},
	{
		method: "POST",
		path: /^\/(warehouse_saved_queries|endpoints)$/,
		fields: ["name", "query"],
		reads: ["sql:read", "query:read"],
	},
	{
		method: "POST",
		path: /^\/subscriptions$/,
		fields: ["insight", "frequency", "interval", "start_date", "send_test_now"],
	},
	{ method: "POST", path: /^\/batch_exports\/[a-zA-Z0-9_-]+\/pause$/, fields: [] },

	{
		method: "PATCH",
		path: new RegExp(`^/error_tracking/issues/${ISSUE}$`),
		fields: ["status", "severity"],
	},
	{ method: "POST", path: new RegExp(`^/error_tracking/issues/${ISSUE}/diagnosis$`), fields: [] },
	{
		method: "POST",
		path: new RegExp(`^/flags/${FLAG}/(enable|disable)$`),
		fields: ["expected_version", "reason"],
	},
	{ method: "POST", path: /^\/cohorts$/, fields: ["name", "description", "filters", "is_static"] },
	{
		method: "PATCH",
		path: new RegExp(`^/cohorts/${COHORT}$`),
		fields: ["name", "description", "filters"],
	},
	{ method: "DELETE", path: new RegExp(`^/cohorts/${COHORT}$`), fields: [] },
	{
		method: "POST",
		path: new RegExp(`^/cohorts/${COHORT}/persons(/remove)?$`),
		fields: ["person_ids", "distinct_ids"],
	},
	{ method: "POST", path: /^\/persons\/erase$/, fields: ["distinct_id"] },
	// Local development counted or left out (§5.16), with `project:write`: the test account filters,
	// and with full access where the campaign links answer on the site and where agents may link
	// (§5.71), and IndexNow turned on or off on the Connections page (§5.72); never the rest of the
	// settings.
	{
		method: "PATCH",
		path: /^\/project\/settings$/,
		fields: ["test_account_filters", "test_account_filters_default_checked", "links", "indexnow"],
	},
	// A Search Console property connected with its service account's key, its search types
	// changed, paused, given a new key, tested, read now or disconnected (§5.72), with
	// `project:write`.
	{
		method: "POST",
		path: /^\/search_console$/,
		fields: ["property", "credentials", "search_types", "test"],
	},
	{
		method: "PATCH",
		path: new RegExp(`^/search_console/${SEARCH_CONNECTION}$`),
		fields: ["search_types", "paused", "credentials"],
	},
	{
		method: "POST",
		path: new RegExp(`^/search_console/${SEARCH_CONNECTION}/(test|sync)$`),
		fields: [],
	},
	{ method: "DELETE", path: new RegExp(`^/search_console/${SEARCH_CONNECTION}$`), fields: [] },
	// A Bing Webmaster Tools key connected, its sites changed, paused, given a new key, tested, read
	// now or disconnected (§5.72), with `project:write`.
	{ method: "POST", path: /^\/bing_webmaster$/, fields: ["credentials", "sites", "test"] },
	{
		method: "PATCH",
		path: new RegExp(`^/bing_webmaster/${BING_CONNECTION}$`),
		fields: ["sites", "paused", "credentials"],
	},
	{
		method: "POST",
		path: new RegExp(`^/bing_webmaster/${BING_CONNECTION}/(test|sync)$`),
		fields: [],
	},
	{ method: "DELETE", path: new RegExp(`^/bing_webmaster/${BING_CONNECTION}$`), fields: [] },
	// An answer engine's key given, changed, paused or removed, a run now, and prompts added, changed,
	// archived or brought back (§5.72), with `project:write`.
	{
		method: "POST",
		path: new RegExp(`^/ai_visibility/engines/${AI_PROVIDER}$`),
		fields: ["credentials", "engines", "model"],
	},
	{
		method: "PATCH",
		path: new RegExp(`^/ai_visibility/engines/${AI_PROVIDER}$`),
		fields: ["credentials", "engines", "model", "paused"],
	},
	{ method: "DELETE", path: new RegExp(`^/ai_visibility/engines/${AI_PROVIDER}$`), fields: [] },
	{ method: "POST", path: /^\/ai_visibility\/run$/, fields: [] },
	{ method: "POST", path: /^\/ai_visibility\/prompts$/, fields: ["text"] },
	{
		method: "PATCH",
		path: new RegExp(`^/ai_visibility/prompts/${LINK}$`),
		fields: ["text", "archived"],
	},
	// A campaign link made, changed, archived or brought back (§5.71): never deleted, its key never changed.
	{ method: "POST", path: /^\/links$/, fields: ["key", ...LINK_FIELDS] },
	{
		method: "PATCH",
		path: new RegExp(`^/links/${LINK}$`),
		fields: [...LINK_FIELDS, "archived"],
	},
	// One of the site's forms made, changed, or turned on or off (§5.65), with `form:write`: never
	// deleted, as that takes what people wrote with it, nor told where to send it.
	{ method: "POST", path: /^\/forms$/, fields: ["id", ...FORM_FIELDS] },
	{ method: "PATCH", path: new RegExp(`^/forms/${FORM}$`), fields: [...FORM_FIELDS, "enabled"] },
	// The Alerts page (§5.29), with `alert:write`: a live alert made; any alert renamed, turned on
	// or off, snoozed or woken, its quiet hours or how it tells changed, a live one's `live`
	// whole; deleted; a test sent; and its own destinations made (`hog_function:write` too) and
	// taken off by group.
	{ method: "POST", path: /^\/alerts$/, fields: LIVE_ALERT_FIELDS, reads: ALERT_READS },
	{
		method: "PATCH",
		path: new RegExp(`^/alerts/${ALERT}$`),
		fields: LIVE_ALERT_FIELDS,
		reads: ALERT_READS,
	},
	{ method: "DELETE", path: new RegExp(`^/alerts/${ALERT}$`), fields: [], reads: ALERT_READS },
	{
		method: "POST",
		path: new RegExp(`^/alerts/${ALERT}/test-delivery$`),
		fields: [],
		reads: ALERT_READS,
	},
	{
		method: "POST",
		path: new RegExp(`^/alerts/${ALERT}/destinations$`),
		fields: ["type", "webhook_url", "email_addresses"],
		reads: ALERT_READS,
	},
	{
		method: "POST",
		path: new RegExp(`^/alerts/${ALERT}/destinations/delete$`),
		fields: ["hog_function_ids"],
		reads: ALERT_READS,
	},
	// The Alerts page's Errors tab (§5.22): a channel for error tracking's notices made, renamed,
	// turned on or off, its events or where it sends changed, deleted or tested, with
	// `hog_function:write`, through routes that change internal destinations hearing those four
	// events alone, never another hog function; and the threshold and spike detection changed,
	// with `error_tracking:write`.
	{
		method: "POST",
		path: /^\/error_tracking\/destinations$/,
		fields: ["type", ...ERROR_CHANNEL_FIELDS],
	},
	{
		method: "PATCH",
		path: new RegExp(`^/error_tracking/destinations/${HOG_FUNCTION}$`),
		fields: ERROR_CHANNEL_FIELDS,
	},
	{
		method: "DELETE",
		path: new RegExp(`^/error_tracking/destinations/${HOG_FUNCTION}$`),
		fields: [],
	},
	{
		method: "POST",
		path: new RegExp(`^/error_tracking/destinations/${HOG_FUNCTION}/test$`),
		fields: [],
	},
	{
		method: "PATCH",
		path: /^\/error_tracking\/threshold_config$/,
		fields: ["enabled", "occurrences", "visitors", "window_minutes"],
	},
	{
		method: "PATCH",
		path: /^\/error_tracking\/spike_detection_config$/,
		fields: ["threshold", "multiplier", "snooze_duration_minutes"],
	},
	// A flag made, changed or deleted, its rollout widened or narrowed, and its guardrails set
	// (FLAGS.md §5, API.md §5.45).
	{
		method: "POST",
		path: /^\/flags$/,
		fields: ["key", "name", "filters", "active", "evaluation_runtime"],
	},
	{
		method: "PATCH",
		path: new RegExp(`^/flags/${FLAG}$`),
		fields: ["name", "filters", "active", "evaluation_runtime", "agent_access", "expected_version"],
	},
	{ method: "DELETE", path: new RegExp(`^/flags/${FLAG}$`), fields: [] },
	{
		method: "POST",
		path: new RegExp(`^/flags/${FLAG}/rollout$`),
		fields: ["rollout_percentage", "rule_id", "expected_version", "reason", "dry_run"],
	},
	{
		method: "POST",
		path: new RegExp(`^/flags/${FLAG}/guardrails$`),
		fields: ["enabled", "exceptions", "alerts"],
	},
	// An experiment made, launched, paused, resumed, widened, ended or shipped, and its
	// guardrails set (§5.39, §5.45).
	{
		method: "POST",
		path: /^\/experiments$/,
		fields: [
			"name",
			"description",
			"feature_flag_key",
			"external",
			"variants",
			"rollout_percentage",
			"metrics",
			"metrics_secondary",
			"cookieless",
			"max_duration_days",
			"running_time_calculation",
			"saved_metrics",
			"holdout_id",
			"dry_run",
		],
	},
	{
		method: "POST",
		path: /^\/experiments\/[0-9]+\/launch$/,
		fields: ["expected_version", "dry_run"],
	},
	{ method: "POST", path: /^\/experiments\/[0-9]+\/(pause|resume)$/, fields: ["expected_version"] },
	{
		method: "POST",
		path: /^\/experiments\/[0-9]+\/end$/,
		fields: ["conclusion", "conclusion_comment", "expected_version"],
	},
	{
		method: "POST",
		path: /^\/experiments\/[0-9]+\/ship_variant$/,
		fields: [
			"variant_key",
			"release_to_everyone",
			"conclusion",
			"conclusion_comment",
			"expected_version",
			"dry_run",
		],
	},
	{
		method: "POST",
		path: /^\/experiments\/[0-9]+\/rollout$/,
		fields: [
			"rollout_percentage",
			"expected_version",
			"expected_flag_version",
			"reason",
			"dry_run",
		],
	},
	{
		method: "POST",
		path: /^\/experiments\/[0-9]+\/guardrails$/,
		fields: ["enabled", "metrics", "exceptions", "alerts"],
	},
	// An experiment changed or deleted (`deleted`), as it was at `version`; one launched made a
	// draft again; and one copied, a draft (§5.39).
	{
		method: "PATCH",
		path: /^\/experiments\/[0-9]+$/,
		fields: [
			"name",
			"description",
			"metrics",
			"metrics_secondary",
			"variants",
			"rollout_percentage",
			"cookieless",
			"max_duration_days",
			"running_time_calculation",
			"saved_metrics",
			"holdout_id",
			"stats",
			"baseline",
			"version",
			"deleted",
		],
	},
	{ method: "POST", path: /^\/experiments\/[0-9]+\/reset$/, fields: [] },
	{
		method: "POST",
		path: /^\/experiments\/[0-9]+\/duplicate$/,
		fields: ["name", "feature_flag_key"],
	},
	// One ended archived, its flag turned off too where asked (`feature_flag:write` as well), and
	// one archived brought back.
	{ method: "POST", path: /^\/experiments\/[0-9]+\/archive$/, fields: ["disable_feature_flag"] },
	{ method: "POST", path: /^\/experiments\/[0-9]+\/unarchive$/, fields: [] },
	// A shared metric and a holdout made, changed or deleted.
	{
		method: "POST",
		path: /^\/experiment_saved_metrics$/,
		fields: ["name", "description", "metric"],
	},
	{
		method: "PATCH",
		path: /^\/experiment_saved_metrics\/[0-9]+$/,
		fields: ["name", "description", "metric"],
	},
	{ method: "DELETE", path: /^\/experiment_saved_metrics\/[0-9]+$/, fields: [] },
	{
		method: "POST",
		path: /^\/experiment_holdouts$/,
		fields: ["name", "description", "exclusion_percentage"],
	},
	{
		method: "PATCH",
		path: /^\/experiment_holdouts\/[0-9]+$/,
		fields: ["name", "description", "exclusion_percentage"],
	},
	{ method: "DELETE", path: /^\/experiment_holdouts\/[0-9]+$/, fields: [] },
	// A change put back, and a change request approved or denied (§5.45).
	{
		method: "POST",
		path: /^\/activity\/[0-9]+\/revert$/,
		fields: ["force", "reason", "dry_run"],
	},
	{ method: "POST", path: /^\/approvals\/[0-9]+\/(approve|deny)$/, fields: ["note"] },
	// A comment on one, by a person who reads the record or decides requests (§5.45).
	{ method: "POST", path: /^\/approvals\/[0-9]+\/comments$/, fields: ["text"] },
	// An insight saved, changed or deleted; a dashboard made or duplicated, renamed, described,
	// its filters replaced, its tiles' boxes set, or deleted; an insight or a text put on it, a
	// text changed, and a tile taken off.
	{ method: "POST", path: /^\/insights$/, fields: ["name", "description", "question", "display"] },
	{
		method: "PATCH",
		path: new RegExp(`^/insights/${LIBRARY_ID}$`),
		fields: ["name", "description", "question", "display", "deleted"],
	},
	{
		method: "POST",
		path: /^\/dashboards$/,
		fields: ["name", "description", "use_dashboard", "duplicate_tiles"],
	},
	{
		method: "PATCH",
		path: new RegExp(`^/dashboards/${LIBRARY_ID}$`),
		fields: ["name", "description", "deleted", "filters", "tiles"],
	},
	{
		method: "POST",
		path: new RegExp(`^/dashboards/${LIBRARY_ID}/create_text_tile$`),
		fields: ["body", "layouts"],
	},
	{
		method: "POST",
		path: new RegExp(`^/dashboards/${LIBRARY_ID}/update_text_tile$`),
		fields: ["tile_id", "body"],
	},
	{
		method: "POST",
		path: new RegExp(`^/dashboards/${LIBRARY_ID}/create_insight_tile$`),
		fields: ["insight"],
	},
	{
		method: "POST",
		path: new RegExp(`^/dashboards/${LIBRARY_ID}/delete_tile$`),
		fields: ["tile_id"],
	},
	// The props editor (§5.67), with `slot_draft:write`: a session on the site's page for the
	// editor's frame, a slot's edit saved as its draft, the draft asked of a person to launch, an
	// image uploaded for it, and a request to the developer's agent.
	{
		method: "POST",
		path: /^\/slots\/edit_sessions$/,
		fields: ["url", "slot", "variant", "expires_in"],
	},
	{
		method: "POST",
		path: new RegExp(`^/slots/${SLOT}/drafts$`),
		fields: ["props", "variant", "page", "note"],
	},
	{
		method: "POST",
		path: new RegExp(`^/slots/${SLOT}/drafts/submit$`),
		fields: ["note", "acknowledge_unrendered"],
	},
	{
		method: "POST",
		path: /^\/slots\/drafts\/assets$/,
		fields: ["data", "alt", "source"],
		maxBody: SLOT_ASSET_BODY,
	},
	{
		method: "POST",
		path: /^\/slots\/requests$/,
		fields: ["slot", "note", "page", "variant", "props"],
	},
	// Landing pages made without a merge (§5.68), with `slot_draft:write`: a page made, a version
	// saved, one asked of a person to go live, a preview link, and a page no one is shown removed.
	// Making one live is an approval's, through the approvals' own routes; taking one down an
	// editor's, with `experiment:write`.
	{
		method: "POST",
		path: /^\/pages$/,
		fields: ["slug", "title", "description", "canonical", "indexable", "sections", "note"],
	},
	{
		method: "POST",
		path: new RegExp(`^/pages/${PAGE}/versions$`),
		fields: [
			"expected_version",
			"from",
			"title",
			"description",
			"canonical",
			"indexable",
			"sections",
			"note",
		],
	},
	{ method: "POST", path: new RegExp(`^/pages/${PAGE}/submit$`), fields: ["version", "note"] },
	{
		method: "POST",
		path: new RegExp(`^/pages/${PAGE}/preview$`),
		fields: ["version", "origin", "expires_in"],
	},
	{ method: "POST", path: new RegExp(`^/pages/${PAGE}/unpublish$`), fields: [] },
	{ method: "DELETE", path: new RegExp(`^/pages/${PAGE}$`), fields: [] },
];

/**
 * The project's proxy secrets (API.md §8), listed, issued and revoked, with
 * a token of their own (`purpose: "proxy_secrets"`).
 */
export const APP_PROXY_SECRETS: readonly AppCall[] = [
	{ method: "GET", path: /^\/tokens$/ },
	{ method: "POST", path: /^\/tokens$/ },
	{ method: "DELETE", path: /^\/tokens\/tok_[0-9a-f]{20}$/ },
];

/** Every call the app makes. */
export const APP_CALLS: readonly AppCall[] = [...APP_READS, ...APP_CHANGES, ...APP_PROXY_SECRETS];

/** A pathname's route under `/v0`: `""` for `/v0`, null for a path elsewhere. */
export const routeUnderV0 = (pathname: string): string | null =>
	pathname === "/v0" ? "" : pathname.startsWith("/v0/") ? pathname.slice("/v0".length) : null;

/** The call among `calls` a method and a route under `/v0` are, if any. */
export const callAt = <C extends AppCall>(
	calls: readonly C[],
	method: string,
	route: string,
): C | undefined => calls.find((call) => call.method === method && call.path.test(route));

/** Whether a route under `/v0` is one of `calls`, by any method. */
export const anyCallAt = (calls: readonly AppCall[], route: string): boolean =>
	calls.some((call) => call.path.test(route));
