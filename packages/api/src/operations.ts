/**
 * Every operation the API answers, as data: its method, its path as the
 * OpenAPI document writes paths, and what it needs. One table, read three
 * ways:
 * - `api.ts` routes by it. It authenticates first, then checks the scope an
 *   operation declares before the operation's handler runs; no handler checks
 *   a scope itself.
 * - `openapi.ts` builds the document's paths, and each operation's
 *   `security`, from it.
 * - `api.test.ts` holds every operation to a handler that answers it, and to
 *   the scope it declares.
 */

import type { Scope } from "./scopes.ts";

/**
 * What an operation needs:
 * - `nothing`: not even the API switched on;
 * - `a token`: any token at all;
 * - a scope;
 * - one of several scopes, which its handler picks from what is asked
 *   before it answers;
 * - or a scope, and then one of several, which its handler names from what
 *   it finds: a saved insight's answer needs the insight's read scope, and
 *   then whatever its question needs, as `/v0/query` would choose it
 *   (API.md §5.28). The router checks the first before the handler runs,
 *   and the second as the handler names it. `also` lists scopes needed
 *   beside the first, checked with it: an alert's simulation needs
 *   `alert:read` and `insight:read`, as PostHog's does, then its question's
 *   (§5.29).
 * - or any token, and then a scope its handler names from what it finds: a
 *   skill is Plovent's own, which any token reads, or the project's, which
 *   needs `llm_skill:read` (§5.44).
 */
export type Needs =
	| "nothing"
	| "a token"
	| Scope
	| readonly Scope[]
	| { readonly scope: Scope; readonly also?: readonly Scope[]; readonly and: readonly Scope[] }
	| { readonly scope: "a token"; readonly and: readonly Scope[] };

export interface Operation {
	/** Its `operationId`. */
	id: string;
	method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	path: `/v0${string}`;
	needs: Needs;
	/**
	 * Whether a `HEAD` of its path is answered as this `GET`, without its
	 * body: a file's, which a browser, a CDN or a link checker asks of.
	 */
	head?: true;
}

export const OPERATIONS = [
	{ id: "project", method: "GET", path: "/v0", needs: "a token" },
	{ id: "openapi", method: "GET", path: "/v0/openapi.json", needs: "nothing" },
	{ id: "listEvents", method: "GET", path: "/v0/events", needs: "query:read" },
	{ id: "listProperties", method: "GET", path: "/v0/properties", needs: "query:read" },
	{
		id: "propertyValues",
		method: "GET",
		path: "/v0/properties/values",
		needs: ["event:read", "person:read", "group:read"],
	},
	// Definitions written (§4.6): read with discovery's scope, written with PostHog's.
	{ id: "eventDefinition", method: "GET", path: "/v0/events/{name}", needs: "query:read" },
	{
		id: "updateEventDefinition",
		method: "PATCH",
		path: "/v0/events/{name}",
		needs: "event_definition:write",
	},
	{
		id: "deleteEventDefinition",
		method: "DELETE",
		path: "/v0/events/{name}",
		needs: "event_definition:write",
	},
	{
		id: "propertyDefinition",
		method: "GET",
		path: "/v0/properties/{type}/{key}",
		needs: "query:read",
	},
	{
		id: "updatePropertyDefinition",
		method: "PATCH",
		path: "/v0/properties/{type}/{key}",
		needs: "property_definition:write",
	},
	{
		id: "deletePropertyDefinition",
		method: "DELETE",
		path: "/v0/properties/{type}/{key}",
		needs: "property_definition:write",
	},
	{ id: "sqlSchema", method: "GET", path: "/v0/schema", needs: "query:read" },
	{
		id: "query",
		method: "POST",
		path: "/v0/query",
		needs: [
			"query:read",
			"event:read",
			"person:read",
			"session_recording:read",
			"group:read",
			"heatmap:read",
			"error_tracking:read",
			"llm_analytics:read",
		],
	},
	{ id: "pathsFunnel", method: "POST", path: "/v0/paths/funnel", needs: "query:read" },
	{ id: "sql", method: "POST", path: "/v0/sql", needs: "sql:read" },
	{ id: "export", method: "POST", path: "/v0/exports", needs: "sql:read" },
	{ id: "exportFile", method: "GET", path: "/v0/exports/{id}", needs: "sql:read" },
	{ id: "personByDistinctId", method: "GET", path: "/v0/persons", needs: "person:read" },
	{ id: "person", method: "GET", path: "/v0/persons/{id}", needs: "person:read" },
	{ id: "personEvents", method: "GET", path: "/v0/persons/{id}/events", needs: "event:read" },
	{ id: "erasePerson", method: "POST", path: "/v0/persons/erase", needs: "person:write" },
	{ id: "erasures", method: "GET", path: "/v0/erasures", needs: "person:write" },
	{ id: "runErasures", method: "POST", path: "/v0/erasures/run", needs: "person:write" },
	{ id: "listFlags", method: "GET", path: "/v0/flags", needs: "feature_flag:read" },
	{ id: "createFlag", method: "POST", path: "/v0/flags", needs: "feature_flag:write" },
	{ id: "flag", method: "GET", path: "/v0/flags/{key}", needs: "feature_flag:read" },
	{ id: "updateFlag", method: "PATCH", path: "/v0/flags/{key}", needs: "feature_flag:write" },
	{ id: "deleteFlag", method: "DELETE", path: "/v0/flags/{key}", needs: "feature_flag:write" },
	// Narrow writes, each one thing of a flag, and its activity (§5.45).
	{
		id: "setFlagRollout",
		method: "POST",
		path: "/v0/flags/{key}/rollout",
		needs: "feature_flag:write",
	},
	{ id: "enableFlag", method: "POST", path: "/v0/flags/{key}/enable", needs: "feature_flag:write" },
	{
		id: "disableFlag",
		method: "POST",
		path: "/v0/flags/{key}/disable",
		needs: "feature_flag:write",
	},
	{
		id: "flagActivity",
		method: "GET",
		path: "/v0/flags/{key}/activity",
		needs: "activity_log:read",
	},
	// A widening's guardrails, and its watch (§5.45).
	{
		id: "flagGuardrails",
		method: "GET",
		path: "/v0/flags/{key}/guardrails",
		needs: "feature_flag:read",
	},
	{
		id: "setFlagGuardrails",
		method: "POST",
		path: "/v0/flags/{key}/guardrails",
		needs: "feature_flag:write",
	},
	// A link that shows one of a flag's variants on the site: whoever may read it (§5.46).
	{
		id: "flagPreview",
		method: "POST",
		path: "/v0/flags/{key}/preview",
		needs: "feature_flag:read",
	},
	// Who a flag reaches, and who a condition would: PostHog's user blast radius (§5.45).
	{
		id: "flagBlastRadius",
		method: "GET",
		path: "/v0/flags/{key}/blast_radius",
		needs: "feature_flag:read",
	},
	// Graduating a flag once its change is decided, and the flags that are dead code (§5.54): read
	// as a flag is, written as one; a build's code references written as its slot catalogue is.
	{
		id: "flagGraduation",
		method: "GET",
		path: "/v0/flags/{key}/graduation",
		needs: "feature_flag:read",
	},
	{
		id: "graduateFlag",
		method: "POST",
		path: "/v0/flags/{key}/graduation",
		needs: "feature_flag:write",
	},
	{ id: "staleFlags", method: "GET", path: "/v0/stale_flags", needs: "feature_flag:read" },
	{ id: "codeReferences", method: "GET", path: "/v0/code_references", needs: "feature_flag:read" },
	// A build's (§5.54): never an agent's, whose flags it graduates.
	{
		id: "uploadCodeReferences",
		method: "POST",
		path: "/v0/code_references",
		needs: "release:write",
	},
	// A condition of the asker's own choosing is a counting question about people, and needs the
	// scope one needs: with the flags' alone, a server library's key could ask whether anyone
	// has a given email. PostHog's asks the flags' scope only.
	{
		id: "blastRadius",
		method: "POST",
		path: "/v0/blast_radius",
		needs: { scope: "feature_flag:read", and: ["query:read"] },
	},
	// The activity record of flags, experiments and cohorts, and putting a change back (§5.45).
	{ id: "listActivity", method: "GET", path: "/v0/activity", needs: "activity_log:read" },
	{ id: "activityEntry", method: "GET", path: "/v0/activity/{id}", needs: "activity_log:read" },
	{
		id: "revertActivity",
		method: "POST",
		path: "/v0/activity/{id}/revert",
		needs: [
			"feature_flag:write",
			"experiment:write",
			"cohort:write",
			"insight:write",
			"dashboard:write",
			"llm_skill:write",
			"hog_function:write",
			"alert:write",
			"event_definition:write",
			"property_definition:write",
			"token:write",
			"budget:write",
			"link:write",
		],
	},
	// Agents' tool calls and the gaps they report (§5.48): any credential reports one.
	{ id: "listAgentCalls", method: "GET", path: "/v0/agent_calls", needs: "activity_log:read" },
	{ id: "listAgentGaps", method: "GET", path: "/v0/agent_gaps", needs: "activity_log:read" },
	{ id: "reportAgentGap", method: "POST", path: "/v0/agent_gaps", needs: "a token" },
	// Who made what, by the ids objects keep (§5.51): any credential that reads them.
	{ id: "listPrincipals", method: "GET", path: "/v0/principals", needs: "a token" },
	// Change requests: what the agent policy refuses an agent, asked of a person (§5.45).
	{ id: "listApprovals", method: "GET", path: "/v0/approvals", needs: "activity_log:read" },
	{ id: "approval", method: "GET", path: "/v0/approvals/{id}", needs: "activity_log:read" },
	{
		id: "approveApproval",
		method: "POST",
		path: "/v0/approvals/{id}/approve",
		needs: [
			// An approver's, deciding any request; or full access with the write scope of what it changes.
			"change_request:write",
			"feature_flag:write",
			"experiment:write",
			"cohort:write",
			"survey:write",
			"early_access_feature:write",
			"llm_skill:write",
			"hog_function:write",
			"insight:write",
			"dashboard:write",
			"alert:write",
			"budget:write",
			"error_tracking:write",
			"link:write",
		],
	},
	{
		id: "denyApproval",
		method: "POST",
		path: "/v0/approvals/{id}/deny",
		needs: [
			"change_request:write",
			"feature_flag:write",
			"experiment:write",
			"cohort:write",
			"survey:write",
			"early_access_feature:write",
			"llm_skill:write",
			"hog_function:write",
			"insight:write",
			"dashboard:write",
			"alert:write",
			"budget:write",
			"error_tracking:write",
			"link:write",
		],
	},
	// A comment, by whoever reads the record or decides requests (§5.45).
	{
		id: "commentApproval",
		method: "POST",
		path: "/v0/approvals/{id}/comments",
		needs: ["activity_log:read", "change_request:write"],
	},
	{ id: "listCohorts", method: "GET", path: "/v0/cohorts", needs: "cohort:read" },
	{ id: "createCohort", method: "POST", path: "/v0/cohorts", needs: "cohort:write" },
	{ id: "cohort", method: "GET", path: "/v0/cohorts/{id}", needs: "cohort:read" },
	{ id: "updateCohort", method: "PATCH", path: "/v0/cohorts/{id}", needs: "cohort:write" },
	{ id: "deleteCohort", method: "DELETE", path: "/v0/cohorts/{id}", needs: "cohort:write" },
	{ id: "cohortPersons", method: "GET", path: "/v0/cohorts/{id}/persons", needs: "cohort:read" },
	{
		id: "addCohortPersons",
		method: "POST",
		path: "/v0/cohorts/{id}/persons",
		needs: "cohort:write",
	},
	{
		id: "removeCohortPersons",
		method: "POST",
		path: "/v0/cohorts/{id}/persons/remove",
		needs: "cohort:write",
	},
	{ id: "listActions", method: "GET", path: "/v0/actions", needs: "action:read" },
	{ id: "createAction", method: "POST", path: "/v0/actions", needs: "action:write" },
	{ id: "action", method: "GET", path: "/v0/actions/{id}", needs: "action:read" },
	{ id: "updateAction", method: "PATCH", path: "/v0/actions/{id}", needs: "action:write" },
	{ id: "deleteAction", method: "DELETE", path: "/v0/actions/{id}", needs: "action:write" },
	{
		id: "actionReferences",
		method: "GET",
		path: "/v0/actions/{id}/references",
		needs: "action:read",
	},
	{ id: "listInsights", method: "GET", path: "/v0/insights", needs: "insight:read" },
	{ id: "createInsight", method: "POST", path: "/v0/insights", needs: "insight:write" },
	{ id: "insight", method: "GET", path: "/v0/insights/{id}", needs: "insight:read" },
	{ id: "updateInsight", method: "PATCH", path: "/v0/insights/{id}", needs: "insight:write" },
	{
		id: "insightAnswer",
		method: "GET",
		path: "/v0/insights/{id}/answer",
		needs: { scope: "insight:read", and: ["query:read", "sql:read"] },
	},
	{ id: "listDashboards", method: "GET", path: "/v0/dashboards", needs: "dashboard:read" },
	{ id: "createDashboard", method: "POST", path: "/v0/dashboards", needs: "dashboard:write" },
	{ id: "dashboard", method: "GET", path: "/v0/dashboards/{id}", needs: "dashboard:read" },
	{ id: "updateDashboard", method: "PATCH", path: "/v0/dashboards/{id}", needs: "dashboard:write" },
	{
		id: "dashboardAnswers",
		method: "GET",
		path: "/v0/dashboards/{id}/answers",
		needs: { scope: "dashboard:read", and: ["query:read", "sql:read"] },
	},
	{
		id: "createInsightTile",
		method: "POST",
		path: "/v0/dashboards/{id}/create_insight_tile",
		needs: "dashboard:write",
	},
	{
		id: "createTextTile",
		method: "POST",
		path: "/v0/dashboards/{id}/create_text_tile",
		needs: "dashboard:write",
	},
	{
		id: "updateTextTile",
		method: "POST",
		path: "/v0/dashboards/{id}/update_text_tile",
		needs: "dashboard:write",
	},
	{
		id: "deleteTile",
		method: "POST",
		path: "/v0/dashboards/{id}/delete_tile",
		needs: "dashboard:write",
	},
	{
		id: "moveTile",
		method: "POST",
		path: "/v0/dashboards/{id}/move_tile",
		needs: "dashboard:write",
	},
	{
		id: "copyTile",
		method: "POST",
		path: "/v0/dashboards/{id}/copy_tile",
		needs: "dashboard:write",
	},
	{
		id: "reorderTiles",
		method: "POST",
		path: "/v0/dashboards/{id}/reorder_tiles",
		needs: "dashboard:write",
	},
	// Share links (§5.47): the object's scope, then what its questions need, since a link shows their answers.
	{
		id: "insightSharing",
		method: "GET",
		path: "/v0/insights/{id}/sharing",
		needs: { scope: "insight:read", and: ["query:read"] },
	},
	{
		id: "updateInsightSharing",
		method: "PATCH",
		path: "/v0/insights/{id}/sharing",
		needs: { scope: "insight:write", and: ["query:read"] },
	},
	{
		id: "refreshInsightSharing",
		method: "POST",
		path: "/v0/insights/{id}/sharing/refresh",
		needs: { scope: "insight:write", and: ["query:read"] },
	},
	{
		id: "createInsightSharePassword",
		method: "POST",
		path: "/v0/insights/{id}/sharing/passwords",
		needs: "insight:write",
	},
	{
		id: "deleteInsightSharePassword",
		method: "DELETE",
		path: "/v0/insights/{id}/sharing/passwords/{password}",
		needs: "insight:write",
	},
	{
		id: "dashboardSharing",
		method: "GET",
		path: "/v0/dashboards/{id}/sharing",
		needs: { scope: "dashboard:read", and: ["query:read"] },
	},
	{
		id: "updateDashboardSharing",
		method: "PATCH",
		path: "/v0/dashboards/{id}/sharing",
		needs: { scope: "dashboard:write", and: ["query:read"] },
	},
	{
		id: "refreshDashboardSharing",
		method: "POST",
		path: "/v0/dashboards/{id}/sharing/refresh",
		needs: { scope: "dashboard:write", and: ["query:read"] },
	},
	{
		id: "createDashboardSharePassword",
		method: "POST",
		path: "/v0/dashboards/{id}/sharing/passwords",
		needs: "dashboard:write",
	},
	{
		id: "deleteDashboardSharePassword",
		method: "DELETE",
		path: "/v0/dashboards/{id}/sharing/passwords/{password}",
		needs: "dashboard:write",
	},
	// What a share link shows, to anyone with the link: its token is the credential (§5.47).
	{ id: "shared", method: "GET", path: "/v0/shared/{token}", needs: "nothing" },
	{ id: "unlockShared", method: "POST", path: "/v0/shared/{token}", needs: "nothing" },
	{
		id: "listAlerts",
		method: "GET",
		path: "/v0/alerts",
		// Each alert's own destinations' kinds, where the token reads destinations (§5.29).
		needs: { scope: "alert:read", and: ["query:read", "sql:read", "hog_function:read"] },
	},
	{
		id: "createAlert",
		method: "POST",
		path: "/v0/alerts",
		needs: { scope: "alert:write", and: ["query:read", "sql:read"] },
	},
	{
		id: "simulateAlert",
		method: "POST",
		path: "/v0/alerts/simulate",
		needs: {
			scope: "alert:read",
			also: ["insight:read"],
			and: ["query:read", "sql:read"],
		},
	},
	{
		id: "alert",
		method: "GET",
		path: "/v0/alerts/{id}",
		needs: { scope: "alert:read", and: ["query:read", "sql:read"] },
	},
	{
		id: "updateAlert",
		method: "PATCH",
		path: "/v0/alerts/{id}",
		needs: { scope: "alert:write", and: ["query:read", "sql:read"] },
	},
	{
		id: "deleteAlert",
		method: "DELETE",
		path: "/v0/alerts/{id}",
		needs: { scope: "alert:write", and: ["query:read", "sql:read"] },
	},
	// A live alert's last two hours a minute at a time (§5.29): counted events, so `query:read`.
	{
		id: "liveAlertReading",
		method: "GET",
		path: "/v0/alerts/{id}/live",
		needs: { scope: "alert:read", and: ["query:read"] },
	},
	{
		id: "testAlertDelivery",
		method: "POST",
		path: "/v0/alerts/{id}/test-delivery",
		needs: { scope: "alert:write", and: ["query:read", "sql:read"] },
	},
	// An alert's own destinations as read (§5.29): where each sends, so `hog_function:read` too.
	{
		id: "alertDestinations",
		method: "GET",
		path: "/v0/alerts/{id}/destinations",
		needs: {
			scope: "alert:read",
			also: ["hog_function:read"],
			and: ["query:read", "sql:read"],
		},
	},
	{
		id: "createAlertDestination",
		method: "POST",
		path: "/v0/alerts/{id}/destinations",
		// A URL or an address the caller chooses: what making a destination needs, beside the alert's.
		needs: {
			scope: "alert:write",
			also: ["hog_function:write"],
			and: ["query:read", "sql:read"],
		},
	},
	{
		id: "deleteAlertDestinations",
		method: "POST",
		path: "/v0/alerts/{id}/destinations/delete",
		needs: { scope: "alert:write", and: ["query:read", "sql:read"] },
	},
	// Subscriptions (§5.40): read with their own scope; made, changed and tested with it and what
	// each of their questions needs, since their deliveries ask them. DELETE is 405: `deleted: true`.
	{ id: "listSubscriptions", method: "GET", path: "/v0/subscriptions", needs: "subscription:read" },
	{
		id: "createSubscription",
		method: "POST",
		path: "/v0/subscriptions",
		needs: { scope: "subscription:write", and: ["query:read", "sql:read"] },
	},
	{ id: "subscription", method: "GET", path: "/v0/subscriptions/{id}", needs: "subscription:read" },
	{
		id: "updateSubscription",
		method: "PATCH",
		path: "/v0/subscriptions/{id}",
		needs: { scope: "subscription:write", and: ["query:read", "sql:read"] },
	},
	{
		id: "testSubscriptionDelivery",
		method: "POST",
		path: "/v0/subscriptions/{id}/test-delivery",
		needs: { scope: "subscription:write", and: ["query:read", "sql:read"] },
	},
	{
		id: "subscriptionDeliveries",
		method: "GET",
		path: "/v0/subscriptions/{id}/deliveries",
		needs: "subscription:read",
	},
	{
		id: "subscriptionDelivery",
		method: "GET",
		path: "/v0/subscriptions/{id}/deliveries/{delivery}",
		needs: "subscription:read",
	},
	{ id: "listAnnotations", method: "GET", path: "/v0/annotations", needs: "annotation:read" },
	{ id: "createAnnotation", method: "POST", path: "/v0/annotations", needs: "annotation:write" },
	{ id: "annotation", method: "GET", path: "/v0/annotations/{id}", needs: "annotation:read" },
	{
		id: "updateAnnotation",
		method: "PATCH",
		path: "/v0/annotations/{id}",
		needs: "annotation:write",
	},
	// Campaign links (§5.71): never deleted, since an address may be printed or posted.
	{ id: "listLinks", method: "GET", path: "/v0/links", needs: "link:read" },
	{ id: "createLink", method: "POST", path: "/v0/links", needs: "link:write" },
	{ id: "link", method: "GET", path: "/v0/links/{id}", needs: "link:read" },
	{ id: "updateLink", method: "PATCH", path: "/v0/links/{id}", needs: "link:write" },
	{ id: "listNotebooks", method: "GET", path: "/v0/notebooks", needs: "notebook:read" },
	{ id: "createNotebook", method: "POST", path: "/v0/notebooks", needs: "notebook:write" },
	{ id: "notebook", method: "GET", path: "/v0/notebooks/{id}", needs: "notebook:read" },
	{ id: "updateNotebook", method: "PATCH", path: "/v0/notebooks/{id}", needs: "notebook:write" },
	{
		id: "notebookRevisions",
		method: "GET",
		path: "/v0/notebooks/{id}/revisions",
		needs: "notebook:read",
	},
	{
		id: "notebookRevision",
		method: "GET",
		path: "/v0/notebooks/{id}/revisions/{version}",
		needs: "notebook:read",
	},
	{
		id: "listRecordingPlaylists",
		method: "GET",
		path: "/v0/session_recording_playlists",
		needs: "session_recording_playlist:read",
	},
	{
		id: "createRecordingPlaylist",
		method: "POST",
		path: "/v0/session_recording_playlists",
		needs: "session_recording_playlist:write",
	},
	{
		id: "recordingPlaylist",
		method: "GET",
		path: "/v0/session_recording_playlists/{id}",
		needs: "session_recording_playlist:read",
	},
	{
		id: "updateRecordingPlaylist",
		method: "PATCH",
		path: "/v0/session_recording_playlists/{id}",
		needs: "session_recording_playlist:write",
	},
	{
		id: "recordingPlaylistRecordings",
		method: "GET",
		path: "/v0/session_recording_playlists/{id}/recordings",
		needs: "session_recording:read",
	},
	// Before `…/recordings/{session}`, which would otherwise take them for a recording.
	{
		id: "pinRecordings",
		method: "POST",
		path: "/v0/session_recording_playlists/{id}/recordings/bulk_add",
		needs: "session_recording_playlist:write",
	},
	{
		id: "unpinRecordings",
		method: "POST",
		path: "/v0/session_recording_playlists/{id}/recordings/bulk_delete",
		needs: "session_recording_playlist:write",
	},
	{
		id: "pinRecording",
		method: "POST",
		path: "/v0/session_recording_playlists/{id}/recordings/{session}",
		needs: "session_recording_playlist:write",
	},
	{
		id: "unpinRecording",
		method: "DELETE",
		path: "/v0/session_recording_playlists/{id}/recordings/{session}",
		needs: "session_recording_playlist:write",
	},
	// Endpoints (API.md §5.36): making or changing one needs what its query needs; running it, only `endpoint:read`.
	{ id: "listEndpoints", method: "GET", path: "/v0/endpoints", needs: "endpoint:read" },
	{
		id: "createEndpoint",
		method: "POST",
		path: "/v0/endpoints",
		needs: { scope: "endpoint:write", and: ["query:read", "sql:read"] },
	},
	{ id: "endpoint", method: "GET", path: "/v0/endpoints/{name}", needs: "endpoint:read" },
	{
		id: "updateEndpoint",
		method: "PATCH",
		path: "/v0/endpoints/{name}",
		needs: { scope: "endpoint:write", and: ["query:read", "sql:read"] },
	},
	{ id: "deleteEndpoint", method: "DELETE", path: "/v0/endpoints/{name}", needs: "endpoint:write" },
	{ id: "runEndpoint", method: "POST", path: "/v0/endpoints/{name}/run", needs: "endpoint:read" },
	{
		id: "runEndpointByGet",
		method: "GET",
		path: "/v0/endpoints/{name}/run",
		needs: "endpoint:read",
	},
	{
		id: "endpointVersions",
		method: "GET",
		path: "/v0/endpoints/{name}/versions",
		needs: "endpoint:read",
	},
	{
		id: "endpointOpenApi",
		method: "GET",
		path: "/v0/endpoints/{name}/openapi.json",
		needs: "endpoint:read",
	},
	{ id: "endpointLogs", method: "GET", path: "/v0/endpoints/{name}/logs", needs: "endpoint:read" },
	{ id: "endpointUsage", method: "GET", path: "/v0/endpoint_usage", needs: "endpoint:read" },
	// Skills (API.md §5.44): Plovent's own to any token, the project's with `llm_skill:read`,
	// which the handler names once it finds the skill is the project's.
	{
		id: "listSkills",
		method: "GET",
		path: "/v0/skills",
		needs: { scope: "a token", and: ["llm_skill:read"] },
	},
	{ id: "createSkill", method: "POST", path: "/v0/skills", needs: "llm_skill:write" },
	{
		id: "skill",
		method: "GET",
		path: "/v0/skills/{name}",
		needs: { scope: "a token", and: ["llm_skill:read"] },
	},
	{ id: "publishSkill", method: "PATCH", path: "/v0/skills/{name}", needs: "llm_skill:write" },
	{ id: "archiveSkill", method: "DELETE", path: "/v0/skills/{name}", needs: "llm_skill:write" },
	{
		id: "skillVersions",
		method: "GET",
		path: "/v0/skills/{name}/versions",
		needs: "llm_skill:read",
	},
	{
		id: "createSkillFile",
		method: "POST",
		path: "/v0/skills/{name}/files",
		needs: "llm_skill:write",
	},
	{
		id: "renameSkillFile",
		method: "POST",
		path: "/v0/skills/{name}/files_rename",
		needs: "llm_skill:write",
	},
	{
		id: "duplicateSkill",
		method: "POST",
		path: "/v0/skills/{name}/duplicate",
		needs: "llm_skill:write",
	},
	{ id: "renameSkill", method: "POST", path: "/v0/skills/{name}/rename", needs: "llm_skill:write" },
	{
		id: "skillFile",
		method: "GET",
		path: "/v0/skills/{name}/files/{path}",
		needs: { scope: "a token", and: ["llm_skill:read"] },
	},
	{
		id: "deleteSkillFile",
		method: "DELETE",
		path: "/v0/skills/{name}/files/{path}",
		needs: "llm_skill:write",
	},
	// Prompts (API.md §5.42): PostHog's scopes. Their SDKs' fetch is outside `/v0`, at PostHog's path.
	{ id: "listPrompts", method: "GET", path: "/v0/prompts", needs: "llm_prompt:read" },
	{ id: "createPrompt", method: "POST", path: "/v0/prompts", needs: "llm_prompt:write" },
	{ id: "prompt", method: "GET", path: "/v0/prompts/{name}", needs: "llm_prompt:read" },
	{ id: "publishPrompt", method: "PATCH", path: "/v0/prompts/{name}", needs: "llm_prompt:write" },
	{
		id: "promptVersions",
		method: "GET",
		path: "/v0/prompts/{name}/versions",
		needs: "llm_prompt:read",
	},
	{
		id: "archivePrompt",
		method: "POST",
		path: "/v0/prompts/{name}/archive",
		needs: "llm_prompt:write",
	},
	{
		id: "duplicatePrompt",
		method: "POST",
		path: "/v0/prompts/{name}/duplicate",
		needs: "llm_prompt:write",
	},
	{
		id: "setPromptLabel",
		method: "PUT",
		path: "/v0/prompts/{name}/labels/{label}",
		needs: "llm_prompt:write",
	},
	{
		id: "deletePromptLabel",
		method: "DELETE",
		path: "/v0/prompts/{name}/labels/{label}",
		needs: "llm_prompt:write",
	},
	{ id: "recording", method: "GET", path: "/v0/recordings/{id}", needs: "session_recording:read" },
	{
		id: "recordingCloudflare",
		method: "GET",
		path: "/v0/recordings/{id}/cloudflare",
		needs: "session_recording:read",
	},
	{
		id: "recordingTimeline",
		method: "GET",
		path: "/v0/recordings/{id}/timeline",
		needs: "session_recording:read",
	},
	{
		id: "recordingSnapshots",
		method: "GET",
		path: "/v0/recordings/{id}/snapshots",
		needs: "session_recording:read",
	},
	{
		id: "deleteRecording",
		method: "DELETE",
		path: "/v0/recordings/{id}",
		needs: "session_recording:write",
	},
	{ id: "listSurveys", method: "GET", path: "/v0/surveys", needs: "survey:read" },
	{ id: "createSurvey", method: "POST", path: "/v0/surveys", needs: "survey:write" },
	{
		id: "surveyResponsesCount",
		method: "GET",
		path: "/v0/surveys/responses_count",
		needs: "survey:read",
	},
	{ id: "surveysStats", method: "GET", path: "/v0/surveys/stats", needs: "survey:read" },
	{
		id: "surveyQuestionLabels",
		method: "GET",
		path: "/v0/surveys/question_labels",
		needs: "survey:read",
	},
	{ id: "survey", method: "GET", path: "/v0/surveys/{id}", needs: "survey:read" },
	{ id: "updateSurvey", method: "PATCH", path: "/v0/surveys/{id}", needs: "survey:write" },
	{ id: "deleteSurvey", method: "DELETE", path: "/v0/surveys/{id}", needs: "survey:write" },
	{ id: "launchSurvey", method: "POST", path: "/v0/surveys/{id}/launch", needs: "survey:write" },
	{ id: "stopSurvey", method: "POST", path: "/v0/surveys/{id}/stop", needs: "survey:write" },
	{ id: "surveyStats", method: "GET", path: "/v0/surveys/{id}/stats", needs: "survey:read" },
	{
		id: "surveyResponses",
		method: "GET",
		path: "/v0/surveys/{id}/responses",
		needs: "survey:read",
	},
	{
		id: "archivedSurveyResponses",
		method: "GET",
		path: "/v0/surveys/{id}/archived_responses",
		needs: "survey:read",
	},
	{
		id: "archiveSurveyResponse",
		method: "POST",
		path: "/v0/surveys/{id}/archived_responses",
		needs: "survey:write",
	},
	{
		id: "unarchiveSurveyResponse",
		method: "POST",
		path: "/v0/surveys/{id}/archived_responses/remove",
		needs: "survey:write",
	},
	{
		id: "listFeatures",
		method: "GET",
		path: "/v0/early_access_features",
		needs: "early_access_feature:read",
	},
	{
		id: "createFeature",
		method: "POST",
		path: "/v0/early_access_features",
		needs: "early_access_feature:write",
	},
	{
		id: "feature",
		method: "GET",
		path: "/v0/early_access_features/{id}",
		needs: "early_access_feature:read",
	},
	{
		id: "updateFeature",
		method: "PATCH",
		path: "/v0/early_access_features/{id}",
		needs: "early_access_feature:write",
	},
	{
		id: "deleteFeature",
		method: "DELETE",
		path: "/v0/early_access_features/{id}",
		needs: "early_access_feature:write",
	},
	{
		id: "listWebExperiments",
		method: "GET",
		path: "/v0/web_experiments",
		needs: "experiment:read",
	},
	{
		id: "createWebExperiment",
		method: "POST",
		path: "/v0/web_experiments",
		needs: "experiment:write",
	},
	{
		id: "webExperiment",
		method: "GET",
		path: "/v0/web_experiments/{id}",
		needs: "experiment:read",
	},
	{
		id: "updateWebExperiment",
		method: "PATCH",
		path: "/v0/web_experiments/{id}",
		needs: "experiment:write",
	},
	{
		id: "deleteWebExperiment",
		method: "DELETE",
		path: "/v0/web_experiments/{id}",
		needs: "experiment:write",
	},
	{
		id: "launchWebExperiment",
		method: "POST",
		path: "/v0/web_experiments/{id}/launch",
		needs: "experiment:write",
	},
	{
		id: "endWebExperiment",
		method: "POST",
		path: "/v0/web_experiments/{id}/end",
		needs: "experiment:write",
	},
	// The props editor (§5.67): a person's session on the site's page, their edits saved as the slot's
	// draft through a proposal's path and asked of a person to launch, their images, and their
	// requests to the developer's agent, which an agent claims as an experiment's write. Before
	// `/v0/slots/{key}`, which `drafts` and `requests` are not.
	{
		id: "openSlotEditSession",
		method: "POST",
		path: "/v0/slots/edit_sessions",
		needs: "slot_draft:write",
	},
	{ id: "listSlotDrafts", method: "GET", path: "/v0/slots/drafts", needs: "experiment:read" },
	{
		id: "putSlotDraftAsset",
		method: "POST",
		path: "/v0/slots/drafts/assets",
		needs: "slot_draft:write",
	},
	{ id: "listSlotRequests", method: "GET", path: "/v0/slots/requests", needs: "experiment:read" },
	{ id: "askSlotAgent", method: "POST", path: "/v0/slots/requests", needs: "slot_draft:write" },
	{
		id: "actOnSlotRequest",
		method: "POST",
		path: "/v0/slots/requests/{id}",
		needs: "experiment:write",
	},
	{ id: "slotForm", method: "GET", path: "/v0/slots/{key}/form", needs: "experiment:read" },
	{
		id: "saveSlotDraft",
		method: "POST",
		path: "/v0/slots/{key}/drafts",
		needs: "slot_draft:write",
	},
	{
		id: "submitSlotDraft",
		method: "POST",
		path: "/v0/slots/{key}/drafts/submit",
		needs: "slot_draft:write",
	},
	// Landing pages made without a merge (§5.68): drafted by a person (`slot_draft:write`) or an
	// agent (`experiment:write`), the handler choosing by who asks; made live only by a person's
	// approval of a change request. `sections` before `{id}`, which it is not.
	{ id: "listPages", method: "GET", path: "/v0/pages", needs: "experiment:read" },
	{
		id: "createPage",
		method: "POST",
		path: "/v0/pages",
		needs: ["slot_draft:write", "experiment:write"],
	},
	{ id: "pageSections", method: "GET", path: "/v0/pages/sections", needs: "experiment:read" },
	{ id: "getPage", method: "GET", path: "/v0/pages/{id}", needs: "experiment:read" },
	{
		id: "deletePage",
		method: "DELETE",
		path: "/v0/pages/{id}",
		needs: ["slot_draft:write", "experiment:write"],
	},
	{
		id: "savePage",
		method: "POST",
		path: "/v0/pages/{id}/versions",
		needs: ["slot_draft:write", "experiment:write"],
	},
	{
		id: "listPageVersions",
		method: "GET",
		path: "/v0/pages/{id}/versions",
		needs: "experiment:read",
	},
	{
		id: "submitPage",
		method: "POST",
		path: "/v0/pages/{id}/submit",
		needs: ["slot_draft:write", "experiment:write"],
	},
	{
		id: "publishPage",
		method: "POST",
		path: "/v0/pages/{id}/publish",
		needs: "experiment:write",
	},
	{
		id: "unpublishPage",
		method: "POST",
		path: "/v0/pages/{id}/unpublish",
		needs: "experiment:write",
	},
	{ id: "previewPage", method: "POST", path: "/v0/pages/{id}/preview", needs: "experiment:read" },
	// A slot variant proposed (§5.52): an experiment's write, its draft's, gated; and the screenshots
	// its gates keep, read as the experiment is.
	{
		id: "proposeSlotVariant",
		method: "POST",
		path: "/v0/slots/{key}/proposals",
		needs: "experiment:write",
	},
	{
		id: "slotScreenshot",
		method: "GET",
		path: "/v0/slots/screenshots/{name}",
		needs: "experiment:read",
	},
	// Variant triage (§5.57): a ranking writes no flag and no experiment, only its panel and its
	// predictions, but it sets the order arms enter in and a bandit's prior, so an experiment's write;
	// read as the experiment is. Before `/v0/slots/{key}`, which a ranking's path is not.
	{
		id: "rankSlotVariants",
		method: "POST",
		path: "/v0/slots/{key}/rankings",
		needs: "experiment:write",
	},
	{
		id: "slotRankingCalibration",
		method: "GET",
		path: "/v0/slots/rankings",
		needs: "experiment:read",
	},
	{
		id: "slotRanking",
		method: "GET",
		path: "/v0/slots/rankings/{id}",
		needs: "experiment:read",
	},
	{
		id: "voteSlotRanking",
		method: "POST",
		path: "/v0/slots/rankings/{id}/votes",
		needs: "experiment:write",
	},
	// A slot variant's image (§5.52): uploaded as a proposal is written; read by anyone naming
	// its hash with the project's public token, as a site's Worker serves it to every visitor.
	{
		id: "putSlotAsset",
		method: "POST",
		path: "/v0/slots/assets",
		needs: "experiment:write",
	},
	{
		id: "slotAsset",
		method: "GET",
		path: "/v0/slots/assets/{name}",
		needs: "nothing",
		// A file: a site's Worker passes a visitor's `HEAD` of `/_p/a/<id>` on as one.
		head: true,
	},
	// Generative Slots' catalogue (§5.52): uploaded with a build, which may hold a live experiment's
	// variants back from rendering and is what every variant is checked against, so a build's own
	// `release:write`, never an agent's; read with the experiments.
	{ id: "listSlots", method: "GET", path: "/v0/slots", needs: "experiment:read" },
	{
		id: "uploadSlotCatalogue",
		method: "POST",
		path: "/v0/slots/catalogue",
		needs: "release:write",
	},
	{ id: "slot", method: "GET", path: "/v0/slots/{key}", needs: "experiment:read" },
	// The brand pack (§5.53): read as the project's settings are; written only as they are, so the
	// agent whose variants it holds to the brand never loosens it.
	{ id: "brand", method: "GET", path: "/v0/brand", needs: "project:read" },
	{ id: "putBrand", method: "PUT", path: "/v0/brand", needs: "project:write" },
	// Opportunities (§5.56): counts of the project's events, as `/v0/query`'s are; what else a
	// pack holds (heatmaps, issues, saved funnels, experiments) only where the caller reads it.
	{ id: "opportunities", method: "GET", path: "/v0/opportunities", needs: "query:read" },
	{
		id: "opportunityEvidence",
		method: "GET",
		path: "/v0/opportunities/evidence/{id}",
		needs: "query:read",
	},
	// Findings (§5.58): a digest is counts of the project's events, as `/v0/query`'s are, and the
	// context it was read beside only where the caller reads that; what is muted or turned off is
	// what the project is told of, an alert's.
	{ id: "listFindings", method: "GET", path: "/v0/findings", needs: "query:read" },
	{ id: "askFindings", method: "POST", path: "/v0/findings", needs: "query:read" },
	{ id: "findingsDigest", method: "GET", path: "/v0/findings/digests/{id}", needs: "query:read" },
	{ id: "explainChange", method: "POST", path: "/v0/findings/explain", needs: "query:read" },
	{ id: "findingsSettings", method: "GET", path: "/v0/findings/settings", needs: "query:read" },
	{
		id: "updateFindingsSettings",
		method: "PATCH",
		path: "/v0/findings/settings",
		needs: "alert:write",
	},
	// Conversions from a server (§5.61): sent with `conversion:write`, never a public project token;
	// what the project matches and requires is its settings', read and written as they are.
	{ id: "sendConversions", method: "POST", path: "/v0/conversions", needs: "conversion:write" },
	{
		id: "conversionSettings",
		method: "GET",
		path: "/v0/conversions/settings",
		needs: "project:read",
	},
	{
		id: "updateConversionSettings",
		method: "PATCH",
		path: "/v0/conversions/settings",
		needs: "project:write",
	},
	{
		id: "newConversionSigningSecret",
		method: "POST",
		path: "/v0/conversions/signing_secrets",
		needs: "project:write",
	},
	// Forms (§5.65): definitions and counts with `form:*`; what people wrote, and its export, with
	// `form_submission:read`, held by name; marking, deleting, and the destinations and addresses it
	// is sent to `form:write` beside it, a write as each is; erasing by an address `person:write`, as
	// erasing a person is; an address's link answered with no token.
	{ id: "listForms", method: "GET", path: "/v0/forms", needs: "form:read" },
	{ id: "createForm", method: "POST", path: "/v0/forms", needs: "form:write" },
	{
		id: "listFormSubmissions",
		method: "GET",
		path: "/v0/forms/submissions",
		needs: "form_submission:read",
	},
	{
		id: "exportFormSubmissions",
		method: "GET",
		path: "/v0/forms/export",
		needs: "form_submission:read",
	},
	{ id: "eraseFormSubmissions", method: "POST", path: "/v0/forms/erase", needs: "person:write" },
	{ id: "listFormAddresses", method: "GET", path: "/v0/forms/addresses", needs: "form:read" },
	{
		id: "addFormAddress",
		method: "POST",
		path: "/v0/forms/addresses",
		needs: "form:write",
	},
	{ id: "formAddressPage", method: "GET", path: "/v0/forms/addresses/verify", needs: "nothing" },
	{
		id: "verifyFormAddress",
		method: "POST",
		path: "/v0/forms/addresses/verify",
		needs: "nothing",
	},
	{
		id: "removeFormAddress",
		method: "DELETE",
		path: "/v0/forms/addresses/{email}",
		needs: "form:write",
	},
	{
		id: "formSubmission",
		method: "GET",
		path: "/v0/forms/submissions/{id}",
		needs: "form_submission:read",
	},
	{
		id: "updateFormSubmission",
		method: "PATCH",
		path: "/v0/forms/submissions/{id}",
		needs: "form:write",
	},
	{
		id: "deleteFormSubmission",
		method: "DELETE",
		path: "/v0/forms/submissions/{id}",
		needs: "form:write",
	},
	{ id: "form", method: "GET", path: "/v0/forms/{id}", needs: "form:read" },
	{ id: "updateForm", method: "PATCH", path: "/v0/forms/{id}", needs: "form:write" },
	{ id: "deleteForm", method: "DELETE", path: "/v0/forms/{id}", needs: "form:write" },
	{
		id: "listFormDestinations",
		method: "GET",
		path: "/v0/forms/{id}/destinations",
		needs: "form:read",
	},
	{
		id: "createFormDestination",
		method: "POST",
		path: "/v0/forms/{id}/destinations",
		needs: "form:write",
	},
	{
		id: "deleteFormDestination",
		method: "DELETE",
		path: "/v0/forms/{id}/destinations/{destination}",
		needs: "form:write",
	},
	// Ad accounts (§5.64): a credential is a project secret, `project:write` to give, never an
	// agent's (its handlers refuse the agent template whatever it holds); their spend against the
	// sessions they sent is a question, `query:read`.
	{ id: "listAdAccounts", method: "GET", path: "/v0/ad_accounts", needs: "project:read" },
	{ id: "connectAdAccount", method: "POST", path: "/v0/ad_accounts", needs: "project:write" },
	{
		id: "adPerformance",
		method: "POST",
		path: "/v0/ad_accounts/performance",
		needs: "query:read",
	},
	// Ad-to-page routing (§5.66): the tracking suffix a person sets, and the match report, a
	// question of the ad tables and the site's page.
	{
		id: "adTrackingSuffix",
		method: "GET",
		path: "/v0/ad_accounts/tracking_suffix",
		needs: "query:read",
	},
	{ id: "adMatch", method: "POST", path: "/v0/ad_accounts/match", needs: "query:read" },
	{ id: "adAccount", method: "GET", path: "/v0/ad_accounts/{id}", needs: "project:read" },
	{ id: "updateAdAccount", method: "PATCH", path: "/v0/ad_accounts/{id}", needs: "project:write" },
	{ id: "removeAdAccount", method: "DELETE", path: "/v0/ad_accounts/{id}", needs: "project:write" },
	{
		id: "testAdAccount",
		method: "POST",
		path: "/v0/ad_accounts/{id}/test",
		needs: "project:write",
	},
	{
		id: "syncAdAccount",
		method: "POST",
		path: "/v0/ad_accounts/{id}/sync",
		needs: "project:write",
	},
	// Search Console (§5.72): a service account's key is a project secret, `project:write` to give,
	// never an agent's (its handlers refuse the agent template whatever it holds).
	{ id: "listSearchConsole", method: "GET", path: "/v0/search_console", needs: "project:read" },
	{
		id: "connectSearchConsole",
		method: "POST",
		path: "/v0/search_console",
		needs: "project:write",
	},
	{
		id: "searchConsoleConnection",
		method: "GET",
		path: "/v0/search_console/{id}",
		needs: "project:read",
	},
	{
		id: "updateSearchConsole",
		method: "PATCH",
		path: "/v0/search_console/{id}",
		needs: "project:write",
	},
	{
		id: "removeSearchConsole",
		method: "DELETE",
		path: "/v0/search_console/{id}",
		needs: "project:write",
	},
	{
		id: "testSearchConsole",
		method: "POST",
		path: "/v0/search_console/{id}/test",
		needs: "project:write",
	},
	{
		id: "syncSearchConsole",
		method: "POST",
		path: "/v0/search_console/{id}/sync",
		needs: "project:write",
	},
	// IndexNow (§5.72): turned on by the `indexnow` setting; this says its key files and posts.
	{ id: "indexNow", method: "GET", path: "/v0/indexnow", needs: "project:read" },
	// Bing Webmaster Tools (§5.72): an API key is a project secret, `project:write` to give, never an
	// agent's (its handlers refuse the agent template whatever it holds).
	{ id: "listBingWebmaster", method: "GET", path: "/v0/bing_webmaster", needs: "project:read" },
	{
		id: "connectBingWebmaster",
		method: "POST",
		path: "/v0/bing_webmaster",
		needs: "project:write",
	},
	{
		id: "bingWebmasterConnection",
		method: "GET",
		path: "/v0/bing_webmaster/{id}",
		needs: "project:read",
	},
	{
		id: "updateBingWebmaster",
		method: "PATCH",
		path: "/v0/bing_webmaster/{id}",
		needs: "project:write",
	},
	{
		id: "removeBingWebmaster",
		method: "DELETE",
		path: "/v0/bing_webmaster/{id}",
		needs: "project:write",
	},
	{
		id: "testBingWebmaster",
		method: "POST",
		path: "/v0/bing_webmaster/{id}/test",
		needs: "project:write",
	},
	{
		id: "syncBingWebmaster",
		method: "POST",
		path: "/v0/bing_webmaster/{id}/sync",
		needs: "project:write",
	},
	// AI visibility (§5.72): an answer engine's key is a project secret, `project:write` to give, never
	// an agent's (its handlers refuse the agent template); prompts are `project:write` within the cap.
	{ id: "aiVisibility", method: "GET", path: "/v0/ai_visibility", needs: "project:read" },
	{
		id: "connectAiEngine",
		method: "POST",
		path: "/v0/ai_visibility/engines/{id}",
		needs: "project:write",
	},
	{
		id: "updateAiEngine",
		method: "PATCH",
		path: "/v0/ai_visibility/engines/{id}",
		needs: "project:write",
	},
	{
		id: "removeAiEngine",
		method: "DELETE",
		path: "/v0/ai_visibility/engines/{id}",
		needs: "project:write",
	},
	{
		id: "runAiVisibility",
		method: "POST",
		path: "/v0/ai_visibility/run",
		needs: "project:write",
	},
	{
		id: "listAiVisibilityPrompts",
		method: "GET",
		path: "/v0/ai_visibility/prompts",
		needs: "project:read",
	},
	{
		id: "createAiVisibilityPrompt",
		method: "POST",
		path: "/v0/ai_visibility/prompts",
		needs: "project:write",
	},
	{
		id: "updateAiVisibilityPrompt",
		method: "PATCH",
		path: "/v0/ai_visibility/prompts/{id}",
		needs: "project:write",
	},
	// Saved experiments (API.md §5.39): PostHog's scopes, `experiment:read` and `experiment:write`.
	{ id: "listExperiments", method: "GET", path: "/v0/experiments", needs: "experiment:read" },
	{ id: "createExperiment", method: "POST", path: "/v0/experiments", needs: "experiment:write" },
	{
		id: "estimateExperiment",
		method: "POST",
		path: "/v0/experiments/estimate",
		// Measuring its traffic reads events, as `/v0/query` does; PostHog's inputs alone read none.
		needs: { scope: "experiment:read", and: ["experiment:read", "query:read"] },
	},
	{
		id: "savedExperimentEstimate",
		method: "POST",
		path: "/v0/experiments/{id}/estimate",
		needs: { scope: "experiment:read", and: ["query:read"] },
	},
	// Its check for search engines (§5.39): its pages and hosts are read from events.
	{
		id: "experimentsSeoCheck",
		method: "POST",
		path: "/v0/experiments/seo_check",
		needs: { scope: "experiment:read", and: ["query:read"] },
	},
	{
		id: "experimentSeoCheck",
		method: "POST",
		path: "/v0/experiments/{id}/seo_check",
		needs: { scope: "experiment:read", and: ["query:read"] },
	},
	// A site's readiness for agents (§5.49): its hosts are read from events, its pages fetched.
	{ id: "agentReadiness", method: "POST", path: "/v0/agent_readiness", needs: "query:read" },
	{ id: "experiment", method: "GET", path: "/v0/experiments/{id}", needs: "experiment:read" },
	{
		id: "updateExperiment",
		method: "PATCH",
		path: "/v0/experiments/{id}",
		needs: "experiment:write",
	},
	{
		id: "launchExperiment",
		method: "POST",
		path: "/v0/experiments/{id}/launch",
		needs: "experiment:write",
	},
	{
		id: "endExperiment",
		method: "POST",
		path: "/v0/experiments/{id}/end",
		needs: "experiment:write",
	},
	{
		id: "shipExperimentVariant",
		method: "POST",
		path: "/v0/experiments/{id}/ship_variant",
		needs: "experiment:write",
	},
	{
		id: "pauseExperiment",
		method: "POST",
		path: "/v0/experiments/{id}/pause",
		needs: "experiment:write",
	},
	{
		id: "addExperimentArm",
		method: "POST",
		path: "/v0/experiments/{id}/add_arm",
		needs: "experiment:write",
	},
	{
		id: "setExperimentRollout",
		method: "POST",
		path: "/v0/experiments/{id}/rollout",
		needs: "experiment:write",
	},
	{
		id: "experimentActivity",
		method: "GET",
		path: "/v0/experiments/{id}/activity",
		needs: "activity_log:read",
	},
	{
		id: "experimentGuardrails",
		method: "GET",
		path: "/v0/experiments/{id}/guardrails",
		needs: "experiment:read",
	},
	{
		id: "setExperimentGuardrails",
		method: "POST",
		path: "/v0/experiments/{id}/guardrails",
		needs: "experiment:write",
	},
	{
		id: "resumeExperiment",
		method: "POST",
		path: "/v0/experiments/{id}/resume",
		needs: "experiment:write",
	},
	{
		id: "resetExperiment",
		method: "POST",
		path: "/v0/experiments/{id}/reset",
		needs: "experiment:write",
	},
	{
		id: "archiveExperiment",
		method: "POST",
		path: "/v0/experiments/{id}/archive",
		// Turning its flag off too is a flag's write, as PostHog's `archive` needs it.
		needs: { scope: "experiment:write", and: ["experiment:write", "feature_flag:write"] },
	},
	{
		id: "unarchiveExperiment",
		method: "POST",
		path: "/v0/experiments/{id}/unarchive",
		needs: "experiment:write",
	},
	{
		id: "duplicateExperiment",
		method: "POST",
		path: "/v0/experiments/{id}/duplicate",
		needs: "experiment:write",
	},
	{
		id: "experimentExposureCohort",
		method: "POST",
		path: "/v0/experiments/{id}/exposure_cohort",
		needs: { scope: "experiment:write", also: ["cohort:write"], and: ["cohort:write"] },
	},
	{
		id: "experimentResults",
		method: "GET",
		path: "/v0/experiments/{id}/results",
		needs: { scope: "experiment:read", and: ["query:read"] },
	},
	{
		id: "experimentTimeseries",
		method: "GET",
		path: "/v0/experiments/{id}/timeseries",
		needs: { scope: "experiment:read", and: ["query:read"] },
	},
	{
		id: "experimentReplays",
		method: "GET",
		path: "/v0/experiments/{id}/replays",
		needs: { scope: "experiment:read", and: ["session_recording:read"] },
	},
	{
		id: "experimentHeatmap",
		method: "GET",
		path: "/v0/experiments/{id}/heatmap",
		needs: { scope: "experiment:read", and: ["heatmap:read"] },
	},
	{
		id: "backfillExperimentTimeseries",
		method: "POST",
		path: "/v0/experiments/{id}/timeseries/backfill",
		needs: { scope: "experiment:write", and: ["query:read"] },
	},
	{
		id: "listSavedMetrics",
		method: "GET",
		path: "/v0/experiment_saved_metrics",
		needs: "experiment:read",
	},
	{
		id: "createSavedMetric",
		method: "POST",
		path: "/v0/experiment_saved_metrics",
		needs: "experiment:write",
	},
	{
		id: "savedMetric",
		method: "GET",
		path: "/v0/experiment_saved_metrics/{id}",
		needs: "experiment:read",
	},
	{
		id: "updateSavedMetric",
		method: "PATCH",
		path: "/v0/experiment_saved_metrics/{id}",
		needs: "experiment:write",
	},
	{
		id: "deleteSavedMetric",
		method: "DELETE",
		path: "/v0/experiment_saved_metrics/{id}",
		needs: "experiment:write",
	},
	{ id: "listHoldouts", method: "GET", path: "/v0/experiment_holdouts", needs: "experiment:read" },
	{
		id: "createHoldout",
		method: "POST",
		path: "/v0/experiment_holdouts",
		needs: "experiment:write",
	},
	{
		id: "holdout",
		method: "GET",
		path: "/v0/experiment_holdouts/{id}",
		needs: "experiment:read",
	},
	{
		id: "updateHoldout",
		method: "PATCH",
		path: "/v0/experiment_holdouts/{id}",
		needs: "experiment:write",
	},
	{
		id: "deleteHoldout",
		method: "DELETE",
		path: "/v0/experiment_holdouts/{id}",
		needs: "experiment:write",
	},
	// The project's global holdout (§5.55): read as experiments are; its lift and a suggested size
	// read events too; made, changed and rotated with full access alone, as the guardrails are.
	{ id: "globalHoldout", method: "GET", path: "/v0/global_holdout", needs: "experiment:read" },
	{
		id: "setGlobalHoldout",
		method: "POST",
		path: "/v0/global_holdout",
		needs: "experiment:write",
	},
	{
		id: "globalHoldoutLift",
		method: "GET",
		path: "/v0/global_holdout/lift",
		needs: { scope: "experiment:read", and: ["query:read"] },
	},
	{
		id: "suggestGlobalHoldout",
		method: "GET",
		path: "/v0/global_holdout/suggest",
		needs: { scope: "experiment:read", and: ["query:read"] },
	},
	// Routers (§5.62): experiments of `type: "router"`, launched, paused and ended as experiments
	// are; made and changed as an experiment is written, simulated as one is read, their lift read
	// of events.
	{ id: "listRouters", method: "GET", path: "/v0/routers", needs: "experiment:read" },
	{ id: "createRouter", method: "POST", path: "/v0/routers", needs: "experiment:write" },
	{ id: "router", method: "GET", path: "/v0/routers/{id}", needs: "experiment:read" },
	{ id: "updateRouter", method: "PATCH", path: "/v0/routers/{id}", needs: "experiment:write" },
	{
		id: "simulateRouter",
		method: "POST",
		path: "/v0/routers/{id}/simulate",
		needs: "experiment:read",
	},
	{
		id: "routerResults",
		method: "GET",
		path: "/v0/routers/{id}/results",
		needs: { scope: "experiment:read", and: ["query:read"] },
	},
	{
		id: "listIssues",
		method: "GET",
		path: "/v0/error_tracking/issues",
		needs: "error_tracking:read",
	},
	{
		id: "bulkIssues",
		method: "POST",
		path: "/v0/error_tracking/issues/bulk",
		needs: "error_tracking:write",
	},
	{
		id: "issue",
		method: "GET",
		path: "/v0/error_tracking/issues/{id}",
		needs: "error_tracking:read",
	},
	{
		id: "updateIssue",
		method: "PATCH",
		path: "/v0/error_tracking/issues/{id}",
		needs: "error_tracking:write",
	},
	{
		id: "mergeIssues",
		method: "POST",
		path: "/v0/error_tracking/issues/{id}/merge",
		needs: "error_tracking:write",
	},
	{
		id: "splitIssue",
		method: "POST",
		path: "/v0/error_tracking/issues/{id}/split",
		needs: "error_tracking:write",
	},
	{
		id: "spikeDetectionConfig",
		method: "GET",
		path: "/v0/error_tracking/spike_detection_config",
		needs: "error_tracking:read",
	},
	{
		id: "updateSpikeDetectionConfig",
		method: "PATCH",
		path: "/v0/error_tracking/spike_detection_config",
		needs: "error_tracking:write",
	},
	{
		id: "listSpikeEvents",
		method: "GET",
		path: "/v0/error_tracking/spike_events",
		needs: "error_tracking:read",
	},
	// Plovent's own: an issue's runs of exceptions, each from the first after a quiet half hour.
	{
		id: "listIncidents",
		method: "GET",
		path: "/v0/error_tracking/incidents",
		needs: "error_tracking:read",
	},
	// Plovent's own: where live issue counts and the events table's differed, an hour settled.
	{
		id: "listDrift",
		method: "GET",
		path: "/v0/error_tracking/drift",
		needs: "error_tracking:read",
	},
	// Plovent's own: an issue's AI diagnosis, and the project's config of them (§5.22).
	{
		id: "issueDiagnosis",
		method: "GET",
		path: "/v0/error_tracking/issues/{id}/diagnosis",
		needs: "error_tracking:read",
	},
	{
		id: "diagnoseIssue",
		method: "POST",
		path: "/v0/error_tracking/issues/{id}/diagnosis",
		needs: "error_tracking:write",
	},
	{
		id: "diagnosisConfig",
		method: "GET",
		path: "/v0/error_tracking/diagnosis_config",
		needs: "error_tracking:read",
	},
	{
		id: "updateDiagnosisConfig",
		method: "PATCH",
		path: "/v0/error_tracking/diagnosis_config",
		needs: "error_tracking:write",
	},
	// Plovent's own: when an issue says it reached its threshold, `$error_tracking_issue_threshold`.
	{
		id: "thresholdConfig",
		method: "GET",
		path: "/v0/error_tracking/threshold_config",
		needs: "error_tracking:read",
	},
	{
		id: "updateThresholdConfig",
		method: "PATCH",
		path: "/v0/error_tracking/threshold_config",
		needs: "error_tracking:write",
	},
	// Plovent's own: where error tracking's notices go, as channels the app's Alerts page lists and
	// changes; each a group of internal destinations, so the hog functions' scopes (§5.22).
	{
		id: "listErrorDestinations",
		method: "GET",
		path: "/v0/error_tracking/destinations",
		needs: "hog_function:read",
	},
	{
		id: "createErrorDestination",
		method: "POST",
		path: "/v0/error_tracking/destinations",
		needs: "hog_function:write",
	},
	{
		id: "updateErrorDestination",
		method: "PATCH",
		path: "/v0/error_tracking/destinations/{id}",
		needs: "hog_function:write",
	},
	{
		id: "deleteErrorDestination",
		method: "DELETE",
		path: "/v0/error_tracking/destinations/{id}",
		needs: "hog_function:write",
	},
	{
		id: "testErrorDestination",
		method: "POST",
		path: "/v0/error_tracking/destinations/{id}/test",
		needs: "hog_function:write",
	},
	// A project's link to Cloudflare Workers Issues: its account, token and webhook secret (§5.22).
	{
		id: "cloudflareConnection",
		method: "GET",
		path: "/v0/error_tracking/cloudflare",
		needs: "project:read",
	},
	{
		id: "setCloudflareConnection",
		method: "PUT",
		path: "/v0/error_tracking/cloudflare",
		needs: "project:write",
	},
	{
		id: "deleteCloudflareConnection",
		method: "DELETE",
		path: "/v0/error_tracking/cloudflare",
		needs: "project:write",
	},
	// What Cloudflare's Issues automations deliver to: `cf-webhook-auth` is the credential.
	{
		id: "cloudflareWebhook",
		method: "POST",
		path: "/v0/error_tracking/cloudflare/webhook",
		needs: "nothing",
	},
	{
		id: "listCloudflareOccurrences",
		method: "GET",
		path: "/v0/error_tracking/cloudflare/occurrences",
		needs: "error_tracking:read",
	},
	{
		id: "listIssueFingerprints",
		method: "GET",
		path: "/v0/error_tracking/fingerprints",
		needs: "error_tracking:read",
	},
	{
		id: "resolveIssueFingerprint",
		method: "GET",
		path: "/v0/error_tracking/fingerprints/resolve",
		needs: "error_tracking:read",
	},
	{
		id: "listSuppressionRules",
		method: "GET",
		path: "/v0/error_tracking/suppression_rules",
		needs: "error_tracking:read",
	},
	{
		id: "createSuppressionRule",
		method: "POST",
		path: "/v0/error_tracking/suppression_rules",
		needs: "error_tracking:write",
	},
	{
		id: "reorderSuppressionRules",
		method: "PATCH",
		path: "/v0/error_tracking/suppression_rules/reorder",
		needs: "error_tracking:write",
	},
	{
		id: "suppressionRule",
		method: "GET",
		path: "/v0/error_tracking/suppression_rules/{id}",
		needs: "error_tracking:read",
	},
	{
		id: "updateSuppressionRule",
		method: "PATCH",
		path: "/v0/error_tracking/suppression_rules/{id}",
		needs: "error_tracking:write",
	},
	{
		id: "deleteSuppressionRule",
		method: "DELETE",
		path: "/v0/error_tracking/suppression_rules/{id}",
		needs: "error_tracking:write",
	},
	{
		id: "listGroupingRules",
		method: "GET",
		path: "/v0/error_tracking/grouping_rules",
		needs: "error_tracking:read",
	},
	{
		id: "createGroupingRule",
		method: "POST",
		path: "/v0/error_tracking/grouping_rules",
		needs: "error_tracking:write",
	},
	{
		id: "reorderGroupingRules",
		method: "PATCH",
		path: "/v0/error_tracking/grouping_rules/reorder",
		needs: "error_tracking:write",
	},
	{
		id: "groupingRule",
		method: "GET",
		path: "/v0/error_tracking/grouping_rules/{id}",
		needs: "error_tracking:read",
	},
	{
		id: "updateGroupingRule",
		method: "PATCH",
		path: "/v0/error_tracking/grouping_rules/{id}",
		needs: "error_tracking:write",
	},
	{
		id: "deleteGroupingRule",
		method: "DELETE",
		path: "/v0/error_tracking/grouping_rules/{id}",
		needs: "error_tracking:write",
	},
	{
		id: "listSeverityRules",
		method: "GET",
		path: "/v0/error_tracking/severity_rules",
		needs: "error_tracking:read",
	},
	{
		id: "createSeverityRule",
		method: "POST",
		path: "/v0/error_tracking/severity_rules",
		needs: "error_tracking:write",
	},
	{
		id: "reorderSeverityRules",
		method: "PATCH",
		path: "/v0/error_tracking/severity_rules/reorder",
		needs: "error_tracking:write",
	},
	{
		id: "severityRule",
		method: "GET",
		path: "/v0/error_tracking/severity_rules/{id}",
		needs: "error_tracking:read",
	},
	{
		id: "updateSeverityRule",
		method: "PATCH",
		path: "/v0/error_tracking/severity_rules/{id}",
		needs: "error_tracking:write",
	},
	{
		id: "deleteSeverityRule",
		method: "DELETE",
		path: "/v0/error_tracking/severity_rules/{id}",
		needs: "error_tracking:write",
	},
	{
		id: "listSymbolSets",
		method: "GET",
		path: "/v0/error_tracking/symbol_sets",
		needs: "error_tracking:read",
	},
	{
		id: "bulkCheckUpload",
		method: "POST",
		path: "/v0/error_tracking/symbol_sets/bulk_check_upload",
		needs: "error_tracking:write",
	},
	{
		id: "bulkStartUpload",
		method: "POST",
		path: "/v0/error_tracking/symbol_sets/bulk_start_upload",
		needs: "error_tracking:write",
	},
	{
		id: "bulkFinishUpload",
		method: "POST",
		path: "/v0/error_tracking/symbol_sets/bulk_finish_upload",
		needs: "error_tracking:write",
	},
	{
		id: "bulkDeleteSymbolSets",
		method: "POST",
		path: "/v0/error_tracking/symbol_sets/bulk_delete",
		needs: "error_tracking:write",
	},
	{
		id: "symbolSet",
		method: "GET",
		path: "/v0/error_tracking/symbol_sets/{id}",
		needs: "error_tracking:read",
	},
	{
		id: "replaceSymbolSet",
		method: "PUT",
		path: "/v0/error_tracking/symbol_sets/{id}",
		needs: "error_tracking:write",
	},
	{
		id: "updateSymbolSet",
		method: "PATCH",
		path: "/v0/error_tracking/symbol_sets/{id}",
		needs: "error_tracking:write",
	},
	{
		id: "deleteSymbolSet",
		method: "DELETE",
		path: "/v0/error_tracking/symbol_sets/{id}",
		needs: "error_tracking:write",
	},
	{
		id: "downloadSymbolSet",
		method: "GET",
		path: "/v0/error_tracking/symbol_sets/{id}/download",
		needs: "error_tracking:read",
	},
	{
		id: "uploadSymbolSet",
		method: "PUT",
		path: "/v0/error_tracking/symbol_sets/{id}/upload",
		needs: "nothing",
	},
	{
		id: "symbolSetFile",
		method: "GET",
		path: "/v0/error_tracking/symbol_sets/{id}/file",
		needs: "nothing",
	},
	{
		id: "listReleases",
		method: "GET",
		path: "/v0/error_tracking/releases",
		needs: "error_tracking:read",
	},
	{
		id: "createRelease",
		method: "POST",
		path: "/v0/error_tracking/releases",
		needs: "error_tracking:write",
	},
	{
		id: "releaseByHash",
		method: "GET",
		path: "/v0/error_tracking/releases/hash/{id}",
		needs: "error_tracking:read",
	},
	{
		id: "release",
		method: "GET",
		path: "/v0/error_tracking/releases/{id}",
		needs: "error_tracking:read",
	},
	{
		id: "replaceRelease",
		method: "PUT",
		path: "/v0/error_tracking/releases/{id}",
		needs: "error_tracking:write",
	},
	{
		id: "updateRelease",
		method: "PATCH",
		path: "/v0/error_tracking/releases/{id}",
		needs: "error_tracking:write",
	},
	{
		id: "deleteRelease",
		method: "DELETE",
		path: "/v0/error_tracking/releases/{id}",
		needs: "error_tracking:write",
	},
	{
		id: "batchGetStackFrames",
		method: "POST",
		path: "/v0/error_tracking/stack_frames/batch_get",
		needs: "error_tracking:read",
	},
	{ id: "projectSettings", method: "GET", path: "/v0/project/settings", needs: "project:read" },
	// The project's privacy notice (§5.46): public, as the site publishes it.
	{ id: "privacyNotice", method: "GET", path: "/v0/privacy/notice", needs: "nothing" },
	{
		id: "updateProjectSettings",
		method: "PATCH",
		path: "/v0/project/settings",
		needs: "project:write",
	},
	// The monthly budget (§3.10): lowered by anyone who may, raised by a limited credential only once a person approves.
	{ id: "updateBudget", method: "PATCH", path: "/v0/project/budget", needs: "budget:write" },
	{ id: "groupTypes", method: "GET", path: "/v0/group_types", needs: "group:read" },
	{
		id: "ingestionWarnings",
		method: "GET",
		path: "/v0/ingestion_warnings",
		needs: "ingestion_warning:read",
	},
	// What capture left out, marked or refused as bots' (§4.9): ingestion's, as its warnings are.
	{ id: "bots", method: "GET", path: "/v0/bots", needs: "ingestion_warning:read" },
	{ id: "setGroupTypes", method: "PUT", path: "/v0/group_types", needs: "group:write" },
	{ id: "listTokens", method: "GET", path: "/v0/tokens", needs: "token:write" },
	{ id: "issueToken", method: "POST", path: "/v0/tokens", needs: "token:write" },
	{ id: "revokeToken", method: "DELETE", path: "/v0/tokens/{id}", needs: "token:write" },
	// The deployment's own health (§4.8): for a token on every project.
	{ id: "health", method: "GET", path: "/v0/health", needs: "project:read" },
	{ id: "listHogFunctions", method: "GET", path: "/v0/hog_functions", needs: "hog_function:read" },
	{
		id: "createHogFunction",
		method: "POST",
		path: "/v0/hog_functions",
		needs: "hog_function:write",
	},
	{ id: "hogFunction", method: "GET", path: "/v0/hog_functions/{id}", needs: "hog_function:read" },
	{
		id: "updateHogFunction",
		method: "PATCH",
		path: "/v0/hog_functions/{id}",
		needs: "hog_function:write",
	},
	{
		id: "invokeHogFunction",
		method: "POST",
		path: "/v0/hog_functions/{id}/invocations",
		needs: "hog_function:write",
	},
	// A conversions destination checked against its ad platform (§5.63).
	{
		id: "testConversion",
		method: "POST",
		path: "/v0/hog_functions/{id}/test_conversion",
		needs: "hog_function:write",
	},
	{
		id: "hogFunctionLogs",
		method: "GET",
		path: "/v0/hog_functions/{id}/logs",
		needs: "hog_function:read",
	},
	{
		id: "hogFunctionMetrics",
		method: "GET",
		path: "/v0/hog_functions/{id}/metrics",
		needs: "hog_function:read",
	},
	{
		id: "hogFunctionMetricsTotals",
		method: "GET",
		path: "/v0/hog_functions/{id}/metrics/totals",
		needs: "hog_function:read",
	},
	{
		id: "listHogFunctionTemplates",
		method: "GET",
		path: "/v0/hog_function_templates",
		needs: "hog_function:read",
	},
	{
		id: "hogFunctionTemplate",
		method: "GET",
		path: "/v0/hog_function_templates/{id}",
		needs: "hog_function:read",
	},
	{ id: "listBatchExports", method: "GET", path: "/v0/batch_exports", needs: "batch_export:read" },
	{
		id: "createBatchExport",
		method: "POST",
		path: "/v0/batch_exports",
		needs: "batch_export:write",
	},
	{ id: "batchExport", method: "GET", path: "/v0/batch_exports/{id}", needs: "batch_export:read" },
	{
		id: "replaceBatchExport",
		method: "PUT",
		path: "/v0/batch_exports/{id}",
		needs: "batch_export:write",
	},
	{
		id: "updateBatchExport",
		method: "PATCH",
		path: "/v0/batch_exports/{id}",
		needs: "batch_export:write",
	},
	{
		id: "deleteBatchExport",
		method: "DELETE",
		path: "/v0/batch_exports/{id}",
		needs: "batch_export:write",
	},
	{
		id: "pauseBatchExport",
		method: "POST",
		path: "/v0/batch_exports/{id}/pause",
		needs: "batch_export:write",
	},
	{
		id: "unpauseBatchExport",
		method: "POST",
		path: "/v0/batch_exports/{id}/unpause",
		needs: "batch_export:write",
	},
	{
		id: "batchExportLogs",
		method: "GET",
		path: "/v0/batch_exports/{id}/logs",
		needs: "batch_export:read",
	},
	{
		id: "listBatchExportRuns",
		method: "GET",
		path: "/v0/batch_exports/{id}/runs",
		needs: "batch_export:read",
	},
	{
		id: "listBatchExportBackfills",
		method: "GET",
		path: "/v0/batch_exports/{id}/backfills",
		needs: "batch_export:read",
	},
	{
		id: "createBatchExportBackfill",
		method: "POST",
		path: "/v0/batch_exports/{id}/backfills",
		needs: "batch_export:write",
	},
	{
		id: "batchExportRun",
		method: "GET",
		path: "/v0/batch_export_runs/{id}",
		needs: "batch_export:read",
	},
	{
		id: "retryBatchExportRun",
		method: "POST",
		path: "/v0/batch_export_runs/{id}/retry",
		needs: "batch_export:write",
	},
	{
		id: "cancelBatchExportRun",
		method: "POST",
		path: "/v0/batch_export_runs/{id}/cancel",
		needs: "batch_export:write",
	},
	{
		id: "batchExportBackfill",
		method: "GET",
		path: "/v0/batch_export_backfills/{id}",
		needs: "batch_export:read",
	},
	{
		id: "cancelBatchExportBackfill",
		method: "POST",
		path: "/v0/batch_export_backfills/{id}/cancel",
		needs: "batch_export:write",
	},
	{ id: "listIntegrations", method: "GET", path: "/v0/integrations", needs: "integration:read" },
	{ id: "createIntegration", method: "POST", path: "/v0/integrations", needs: "integration:write" },
	{ id: "integration", method: "GET", path: "/v0/integrations/{id}", needs: "integration:read" },
	{
		id: "deleteIntegration",
		method: "DELETE",
		path: "/v0/integrations/{id}",
		needs: "integration:write",
	},
	{
		id: "listExternalDataSources",
		method: "GET",
		path: "/v0/external_data_sources",
		needs: "external_data_source:read",
	},
	{
		id: "createExternalDataSource",
		method: "POST",
		path: "/v0/external_data_sources",
		needs: "external_data_source:write",
	},
	{
		id: "externalDataSourceWizard",
		method: "GET",
		path: "/v0/external_data_sources/wizard",
		needs: "external_data_source:read",
	},
	{
		id: "externalDataSourceDatabaseSchema",
		method: "POST",
		path: "/v0/external_data_sources/database_schema",
		needs: "external_data_source:write",
	},
	{
		id: "externalDataSourcePrefix",
		method: "POST",
		path: "/v0/external_data_sources/source_prefix",
		needs: "external_data_source:write",
	},
	{
		id: "externalDataSource",
		method: "GET",
		path: "/v0/external_data_sources/{id}",
		needs: "external_data_source:read",
	},
	{
		id: "updateExternalDataSource",
		method: "PATCH",
		path: "/v0/external_data_sources/{id}",
		needs: "external_data_source:write",
	},
	{
		id: "deleteExternalDataSource",
		method: "DELETE",
		path: "/v0/external_data_sources/{id}",
		needs: "external_data_source:write",
	},
	{
		id: "reloadExternalDataSource",
		method: "POST",
		path: "/v0/external_data_sources/{id}/reload",
		needs: "external_data_source:write",
	},
	{
		id: "refreshExternalDataSourceSchemas",
		method: "POST",
		path: "/v0/external_data_sources/{id}/refresh_schemas",
		needs: "external_data_source:write",
	},
	{
		id: "bulkUpdateExternalDataSchemas",
		method: "PATCH",
		path: "/v0/external_data_sources/{id}/bulk_update_schemas",
		needs: "external_data_source:write",
	},
	{
		id: "updateExternalDataSourceRevenueConfig",
		method: "PATCH",
		path: "/v0/external_data_sources/{id}/revenue_analytics_config",
		needs: "external_data_source:write",
	},
	{
		id: "externalDataSourceJobs",
		method: "GET",
		path: "/v0/external_data_sources/{id}/jobs",
		needs: "external_data_source:read",
	},
	{
		id: "externalDataSourceWebhookInfo",
		method: "GET",
		path: "/v0/external_data_sources/{id}/webhook_info",
		needs: "external_data_source:read",
	},
	{
		id: "createExternalDataSourceWebhook",
		method: "POST",
		path: "/v0/external_data_sources/{id}/create_webhook",
		needs: "external_data_source:write",
	},
	{
		id: "updateExternalDataSourceWebhookInputs",
		method: "POST",
		path: "/v0/external_data_sources/{id}/update_webhook_inputs",
		needs: "external_data_source:write",
	},
	{
		id: "deleteExternalDataSourceWebhook",
		method: "POST",
		path: "/v0/external_data_sources/{id}/delete_webhook",
		needs: "external_data_source:write",
	},
	// What Stripe delivers to: its signature is the credential (`webhooks.ts`).
	{ id: "stripeWebhook", method: "POST", path: "/v0/webhooks/stripe/{id}", needs: "nothing" },
	{
		id: "listExternalDataSchemas",
		method: "GET",
		path: "/v0/external_data_schemas",
		needs: "external_data_source:read",
	},
	{
		id: "externalDataSchema",
		method: "GET",
		path: "/v0/external_data_schemas/{id}",
		needs: "external_data_source:read",
	},
	{
		id: "updateExternalDataSchema",
		method: "PATCH",
		path: "/v0/external_data_schemas/{id}",
		needs: "external_data_source:write",
	},
	{
		id: "deleteExternalDataSchema",
		method: "DELETE",
		path: "/v0/external_data_schemas/{id}",
		needs: "external_data_source:write",
	},
	{
		id: "reloadExternalDataSchema",
		method: "POST",
		path: "/v0/external_data_schemas/{id}/reload",
		needs: "external_data_source:write",
	},
	{
		id: "resyncExternalDataSchema",
		method: "POST",
		path: "/v0/external_data_schemas/{id}/resync",
		needs: "external_data_source:write",
	},
	{
		id: "cancelExternalDataSchema",
		method: "POST",
		path: "/v0/external_data_schemas/{id}/cancel",
		needs: "external_data_source:write",
	},
	{
		id: "deleteExternalDataSchemaData",
		method: "DELETE",
		path: "/v0/external_data_schemas/{id}/delete_data",
		needs: "external_data_source:write",
	},
	{
		id: "externalDataSchemaIncrementalFields",
		method: "POST",
		path: "/v0/external_data_schemas/{id}/incremental_fields",
		needs: "external_data_source:write",
	},
	{
		id: "externalDataSchemaLogs",
		method: "GET",
		path: "/v0/external_data_schemas/{id}/logs",
		needs: "external_data_source:read",
	},
	// Data modeling (API.md §5.37): views, their lineage and runs. Writing a view's query, or a
	// cadence that runs it, needs what reading its rows does: `sql:read`.
	{
		id: "listViews",
		method: "GET",
		path: "/v0/warehouse_saved_queries",
		needs: "warehouse_view:read",
	},
	{
		id: "createView",
		method: "POST",
		path: "/v0/warehouse_saved_queries",
		needs: { scope: "warehouse_view:write", and: ["sql:read"] },
	},
	{
		id: "resumeViewSchedules",
		method: "POST",
		path: "/v0/warehouse_saved_queries/resume_schedules",
		needs: "warehouse_view:write",
	},
	{
		id: "checkIncrementalView",
		method: "POST",
		path: "/v0/warehouse_saved_queries/check_incremental",
		needs: "warehouse_view:read",
	},
	{
		id: "view",
		method: "GET",
		path: "/v0/warehouse_saved_queries/{id}",
		needs: "warehouse_view:read",
	},
	{
		id: "updateView",
		method: "PATCH",
		path: "/v0/warehouse_saved_queries/{id}",
		needs: { scope: "warehouse_view:write", and: ["sql:read"] },
	},
	{
		id: "deleteView",
		method: "DELETE",
		path: "/v0/warehouse_saved_queries/{id}",
		needs: "warehouse_view:write",
	},
	{
		id: "materializeView",
		method: "POST",
		path: "/v0/warehouse_saved_queries/{id}/materialize",
		needs: { scope: "warehouse_view:write", and: ["sql:read"] },
	},
	{
		id: "revertViewMaterialization",
		method: "POST",
		path: "/v0/warehouse_saved_queries/{id}/revert_materialization",
		needs: "warehouse_view:write",
	},
	{
		id: "runView",
		method: "POST",
		path: "/v0/warehouse_saved_queries/{id}/run",
		needs: { scope: "warehouse_view:write", and: ["sql:read"] },
	},
	{
		id: "cancelView",
		method: "POST",
		path: "/v0/warehouse_saved_queries/{id}/cancel",
		needs: "warehouse_view:write",
	},
	{
		id: "resumeView",
		method: "POST",
		path: "/v0/warehouse_saved_queries/{id}/resume",
		needs: "warehouse_view:write",
	},
	{
		id: "viewAncestors",
		method: "POST",
		path: "/v0/warehouse_saved_queries/{id}/ancestors",
		needs: "warehouse_view:read",
	},
	{
		id: "viewDescendants",
		method: "POST",
		path: "/v0/warehouse_saved_queries/{id}/descendants",
		needs: "warehouse_view:read",
	},
	{
		id: "viewDependencies",
		method: "GET",
		path: "/v0/warehouse_saved_queries/{id}/dependencies",
		needs: "warehouse_view:read",
	},
	{
		id: "viewRunHistory",
		method: "GET",
		path: "/v0/warehouse_saved_queries/{id}/run_history",
		needs: "warehouse_view:read",
	},
	{
		id: "viewLogs",
		method: "GET",
		path: "/v0/warehouse_saved_queries/{id}/logs",
		needs: "warehouse_view:read",
	},
	{
		id: "listModelJobs",
		method: "GET",
		path: "/v0/data_modeling_jobs",
		needs: "warehouse_view:read",
	},
	{
		id: "runningModelJobs",
		method: "GET",
		path: "/v0/data_modeling_jobs/running",
		needs: "warehouse_view:read",
	},
	{
		id: "recentModelJobs",
		method: "GET",
		path: "/v0/data_modeling_jobs/recent",
		needs: "warehouse_view:read",
	},
	{
		id: "modelJob",
		method: "GET",
		path: "/v0/data_modeling_jobs/{id}",
		needs: "warehouse_view:read",
	},
	{
		id: "listModelNodes",
		method: "GET",
		path: "/v0/data_modeling_nodes",
		needs: "warehouse_view:read",
	},
	{
		id: "modelNodeLineage",
		method: "GET",
		path: "/v0/data_modeling_nodes/lineage",
		needs: "warehouse_view:read",
	},
	{
		id: "modelNode",
		method: "GET",
		path: "/v0/data_modeling_nodes/{id}",
		needs: "warehouse_view:read",
	},
	{
		id: "runModelNode",
		method: "POST",
		path: "/v0/data_modeling_nodes/{id}/run",
		needs: { scope: "warehouse_view:write", and: ["sql:read"] },
	},
	// AI evaluations (API.md §5.43): a Hog dry run and a one-off run read generations, so they
	// need `llm_analytics:read` beside the evaluation's scope, as reading a trace does (§5.34).
	{ id: "listEvaluations", method: "GET", path: "/v0/evaluations", needs: "evaluation:read" },
	{ id: "createEvaluation", method: "POST", path: "/v0/evaluations", needs: "evaluation:write" },
	{
		id: "testEvaluationHog",
		method: "POST",
		path: "/v0/evaluations/test_hog",
		needs: { scope: "evaluation:read", and: ["llm_analytics:read"] },
	},
	{ id: "evaluation", method: "GET", path: "/v0/evaluations/{id}", needs: "evaluation:read" },
	{
		id: "updateEvaluation",
		method: "PATCH",
		path: "/v0/evaluations/{id}",
		needs: "evaluation:write",
	},
	{
		id: "listEvaluationBackfills",
		method: "GET",
		path: "/v0/evaluations/{id}/backfills",
		needs: "evaluation:read",
	},
	{
		id: "createEvaluationBackfill",
		method: "POST",
		path: "/v0/evaluations/{id}/backfills",
		needs: { scope: "evaluation:write", and: ["llm_analytics:read"] },
	},
	{
		id: "estimateEvaluationBackfill",
		method: "POST",
		path: "/v0/evaluations/{id}/backfills/estimate",
		needs: { scope: "evaluation:read", and: ["llm_analytics:read"] },
	},
	{
		id: "evaluationBackfill",
		method: "GET",
		path: "/v0/evaluations/{id}/backfills/{backfill}",
		needs: "evaluation:read",
	},
	{
		id: "cancelEvaluationBackfill",
		method: "POST",
		path: "/v0/evaluations/{id}/backfills/{backfill}/cancel",
		needs: "evaluation:write",
	},
	{
		id: "runEvaluation",
		method: "POST",
		path: "/v0/evaluation_runs",
		needs: { scope: "evaluation:write", and: ["llm_analytics:read"] },
	},
	{
		id: "listEvaluationDirectories",
		method: "GET",
		path: "/v0/evaluation_directories",
		needs: "evaluation:read",
	},
	{
		id: "createEvaluationDirectory",
		method: "POST",
		path: "/v0/evaluation_directories",
		needs: "evaluation:write",
	},
	{
		id: "updateEvaluationDirectory",
		method: "PATCH",
		path: "/v0/evaluation_directories/{id}",
		needs: "evaluation:write",
	},
	{
		id: "deleteEvaluationDirectory",
		method: "DELETE",
		path: "/v0/evaluation_directories/{id}",
		needs: "evaluation:write",
	},
	{
		id: "evaluationConfig",
		method: "GET",
		path: "/v0/evaluation_config",
		needs: "evaluation:read",
	},
	{
		id: "updateEvaluationConfig",
		method: "PATCH",
		path: "/v0/evaluation_config",
		needs: "evaluation:write",
	},
	{ id: "listLlmModels", method: "GET", path: "/v0/llm_models", needs: "evaluation:read" },
	{
		id: "listEvaluationTemplates",
		method: "GET",
		path: "/v0/evaluation_templates",
		needs: "evaluation:read",
	},
	{
		id: "listLlmProviderKeys",
		method: "GET",
		path: "/v0/llm_provider_keys",
		needs: "llm_provider_key:read",
	},
	{
		id: "createLlmProviderKey",
		method: "POST",
		path: "/v0/llm_provider_keys",
		needs: "llm_provider_key:write",
	},
	{
		id: "llmProviderKey",
		method: "GET",
		path: "/v0/llm_provider_keys/{id}",
		needs: "llm_provider_key:read",
	},
	{
		id: "updateLlmProviderKey",
		method: "PATCH",
		path: "/v0/llm_provider_keys/{id}",
		needs: "llm_provider_key:write",
	},
	{
		id: "deleteLlmProviderKey",
		method: "DELETE",
		path: "/v0/llm_provider_keys/{id}",
		needs: "llm_provider_key:write",
	},
	{
		id: "validateLlmProviderKey",
		method: "POST",
		path: "/v0/llm_provider_keys/{id}/validate",
		needs: "llm_provider_key:write",
	},
	{
		id: "llmProviderKeyDependents",
		method: "GET",
		path: "/v0/llm_provider_keys/{id}/dependent_configs",
		needs: "llm_provider_key:read",
	},
	{
		id: "checkLlmProviderKey",
		method: "POST",
		path: "/v0/llm_provider_key_validations",
		needs: "llm_provider_key:write",
	},
	{
		id: "listScoreDefinitions",
		method: "GET",
		path: "/v0/score_definitions",
		needs: "llm_analytics:read",
	},
	{
		id: "createScoreDefinition",
		method: "POST",
		path: "/v0/score_definitions",
		needs: "llm_analytics:write",
	},
	{
		id: "scoreDefinition",
		method: "GET",
		path: "/v0/score_definitions/{id}",
		needs: "llm_analytics:read",
	},
	{
		id: "updateScoreDefinition",
		method: "PATCH",
		path: "/v0/score_definitions/{id}",
		needs: "llm_analytics:write",
	},
	{
		id: "newScoreDefinitionVersion",
		method: "POST",
		path: "/v0/score_definitions/{id}/new_version",
		needs: "llm_analytics:write",
	},
	{
		id: "scoreDefinitionVersions",
		method: "GET",
		path: "/v0/score_definitions/{id}/versions",
		needs: "llm_analytics:read",
	},
	{
		id: "scoreDefinitionVersion",
		method: "GET",
		path: "/v0/score_definitions/{id}/versions/{version}",
		needs: "llm_analytics:read",
	},
] as const satisfies readonly Operation[];

export type Operations = (typeof OPERATIONS)[number];
export type OperationId = Operations["id"];

/**
 * A path's placeholder: `{id}`, `{key}`; and a second under the first's,
 * `{session}` or `{version}`.
 */
const PLACEHOLDER = /\{[a-z]+\}/;
const PLACEHOLDERS = /\{[a-z]+\}/g;

/**
 * What a path holds in place of each of `template`'s placeholders —
 * `/v0/tokens/{id}` — decoded, in order; otherwise null. None is empty or
 * holds a `/`.
 */
function idsIn(path: string, template: string): string[] | null {
	const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(`^${template.split(PLACEHOLDERS).map(literal).join("([^/]+)")}$`).exec(
		path,
	);
	if (!match) return null;
	try {
		return match.slice(1).map((id) => decodeURIComponent(id));
	} catch {
		// An escape that decodes to nothing (`%E0%A4%A`) names nothing: the path is none of this one's.
		return null;
	}
}

/**
 * The operations at a path, one per method, and what its placeholders hold:
 * `id` the first, `ids` each. A path written out wins over a template, so
 * `/v0/persons/erase` is not the person `erase`; and a template earlier in
 * the table over one later, so `…/recordings/bulk_add` is not a recording.
 */
export function operationsAt(
	path: string,
): { operations: Operations[]; id: string; ids: string[] } | null {
	const exact = OPERATIONS.filter((operation) => operation.path === path);
	if (exact.length > 0) return { operations: exact, id: "", ids: [] };
	for (const template of OPERATIONS) {
		if (!PLACEHOLDER.test(template.path)) continue;
		const ids = idsIn(path, template.path);
		if (ids === null) continue;
		return {
			operations: OPERATIONS.filter((o) => o.path === template.path),
			id: ids[0] ?? "",
			ids,
		};
	}
	return null;
}
