/**
 * Every way of asking, held to SQL's answer: the rule that keeps the API's
 * surfaces from drifting apart (API.md §3.11).
 *
 * `POST /v0/sql` is the reference: it reads every column and every property
 * path. Each other surface that reads a property — a trend's breakdown, its
 * filters, a series' math, property values, an events list's columns,
 * discovery's list of properties — must answer what SQL answers for the same
 * events, or refuse, naming SQL. Never a third thing. The properties asked
 * about are not chosen by hand: every property discovery lists, every one the
 * events model says a column holds (`EVENTS_VIEW`), a missing one, and names
 * that have broken lookups before — `toString`, `constructor`, `__proto__` —
 * or could: a dot, a space. So a column or a property added later is checked
 * by being added.
 *
 * And a surface added later is checked by being added: every path in the
 * OpenAPI document is here, or says below why it reads no property.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { COLUMN_PROPERTIES, HELD_PROPERTIES } from "@plovent/schema";
import { useParser } from "@plovent/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { openApi } from "./openapi.ts";
import { OPERATIONS } from "./operations.ts";
import { MemoryTokenStore } from "./tokens.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-09-24T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const FROM = "2026-09-24T09:00:00Z";
const TO = "2026-09-24T11:00:00Z";
const WINDOW = { from: FROM, to: TO };

/** Names that have broken, or could break, a lookup or a path. */
const AWKWARD = ["toString", "constructor", "__proto__", "hasOwnProperty", "a.b", "with space"];
const MISSING = "never_sent";

/**
 * Why each path that is not compared here reads no property, or reads through
 * a surface that is. A path the OpenAPI document gains fails the test until it
 * is compared here or says why not.
 */
const NOT_COMPARED: Readonly<Record<string, string>> = {
	"/v0": "describes the deployment",
	"/v0/openapi.json": "the contract itself",
	"/v0/slots/{key}/proposals":
		"a slot variant proposed and gated (§5.52): writes its draft, reads no event",
	"/v0/slots/screenshots/{name}": "a screenshot a slot variant's gates kept (§5.52): R2",
	"/v0/slots/assets": "a slot variant's image uploaded (§5.52): R2, reads no event",
	"/v0/slots/assets/{name}": "a slot variant's image, by its hash (§5.52): R2",
	"/v0/slots/edit_sessions":
		"an editor's session on the site's page (§5.67): a signed token, reads no event",
	"/v0/slots/drafts": "each slot's draft and its checks (§5.67): the flags object, reads no event",
	"/v0/slots/drafts/assets": "an image a person uploads in the props editor (§5.67): R2",
	"/v0/slots/requests":
		"the requests to the developer's agent (§5.67): the flags object, reads no event",
	"/v0/slots/requests/{id}": "a request to the agent claimed or answered (§5.67): reads no event",
	"/v0/slots/{key}/form": "a slot's props as a form (§5.67): its schema, reads no event",
	"/v0/slots/{key}/drafts": "a person's edit saved as a draft (§5.67): a proposal, reads no event",
	"/v0/slots/{key}/drafts/submit":
		"a draft asked to launch (§5.67): a change request, reads no event",
	"/v0/pages":
		"landing pages made without a merge (§5.68): the flags object, and each route's page views, which the trends compared here count",
	"/v0/pages/sections":
		"the landing route's sections as forms (§5.68): the catalogue, reads no event",
	"/v0/pages/{id}": "a landing page and a version (§5.68): the flags object, reads no event",
	"/v0/pages/{id}/versions": "a landing page's versions (§5.68): the flags object, reads no event",
	"/v0/pages/{id}/submit": "a version asked to go live (§5.68): a change request, reads no event",
	"/v0/pages/{id}/publish": "a version made live by an approval (§5.68): reads no event",
	"/v0/pages/{id}/unpublish": "a landing page taken down (§5.68): reads no event",
	"/v0/pages/{id}/preview": "a landing page's preview link (§5.68): a signed token, reads no event",
	"/v0/conversions":
		"conversions from a server (§5.61): stored as events, which the surfaces compared here read",
	"/v0/conversions/settings": "the project's conversions settings (§5.61): reads no event",
	"/v0/conversions/signing_secrets": "a signing secret made (§5.61): reads no event",
	// Forms (§5.65): definitions, submissions and their destinations, kept in the forms object.
	"/v0/forms": "the site's forms (§5.65): kept in the forms object, no event",
	"/v0/forms/{id}": "a form (§5.65): kept in the forms object, no event",
	"/v0/forms/{id}/destinations": "where a form's submissions go (§5.65): reads no event",
	"/v0/forms/{id}/destinations/{destination}":
		"a form's destination deleted (§5.65): reads no event",
	"/v0/forms/submissions": "what people wrote in forms (§5.65): the forms object's, never an event",
	"/v0/forms/submissions/{id}": "a submission (§5.65): the forms object's, never an event",
	"/v0/forms/export": "a form's submissions as a file (§5.65): the forms object's, never an event",
	"/v0/forms/erase": "submissions erased by an address (§5.65): reads no event",
	"/v0/forms/addresses": "addresses confirmed for email (§5.65): reads no event",
	"/v0/forms/addresses/{email}": "an address forgotten (§5.65): reads no event",
	"/v0/forms/addresses/verify": "an address's confirmation page (§5.65): reads no event",
	"/v0/ad_accounts": "ad accounts connected (§5.64): read from the platforms, no event",
	"/v0/ad_accounts/{id}": "an ad account (§5.64): read from the platforms, no event",
	"/v0/ad_accounts/{id}/test": "an ad account tested at its platform (§5.64): reads no event",
	"/v0/ad_accounts/{id}/sync": "an ad account's read started (§5.64): reads no event",
	"/v0/ad_accounts/performance":
		"ad spend beside the sessions it sent (§5.64): its sessions read as the AI bots' conversions are, held to both engines in `adperformance-dialect.test.ts`",
	"/v0/ad_accounts/tracking_suffix":
		"each platform's tracking suffix (§5.66): text, reads no event",
	"/v0/ad_accounts/match":
		"an ad group's words against its page (§5.66): its visits landed off a router's pages held to both engines in `adrouting-dialect.test.ts`",
	"/v0/search_console": "Search Console properties connected (§5.72): read from Google, no event",
	"/v0/search_console/{id}": "a Search Console property (§5.72): read from Google, no event",
	"/v0/search_console/{id}/test":
		"a Search Console property tested at Google (§5.72): reads no event",
	"/v0/search_console/{id}/sync":
		"a Search Console property's read started (§5.72): reads no event",
	"/v0/indexnow":
		"the site audit's IndexNow posts and key files (§5.72): kept in the ad accounts object, no event",
	"/v0/bing_webmaster": "Bing Webmaster Tools keys connected (§5.72): read from Bing, no event",
	"/v0/bing_webmaster/{id}": "a Bing Webmaster Tools key (§5.72): read from Bing, no event",
	"/v0/bing_webmaster/{id}/test":
		"a Bing Webmaster Tools key tested at Bing (§5.72): reads no event",
	"/v0/bing_webmaster/{id}/sync":
		"a Bing Webmaster Tools key's read started (§5.72): reads no event",
	"/v0/ai_visibility":
		"AI visibility's engines and runs (§5.72): asked of answer engines, no event",
	"/v0/ai_visibility/engines/{id}": "an answer engine's key (§5.72): reads no event",
	"/v0/ai_visibility/run": "AI visibility's run started (§5.72): reads no event",
	"/v0/ai_visibility/prompts": "AI visibility's prompts (§5.72): kept in the library, no event",
	"/v0/ai_visibility/prompts/{id}": "an AI visibility prompt (§5.72): reads no event",
	"/v0/events": "event names: reads no property",
	"/v0/events/{name}":
		"one event as /v0/events lists it, and what people wrote about it (§4.6): reads no property",
	"/v0/properties/{type}/{key}":
		"one property as /v0/properties lists it, compared here, and what people wrote about it (§4.6): reads no property's values",
	"/v0/schema": "SQL's tables, described from the events model SQL is built from",
	"/v0/exports": "SQL's own compile, written to R2 (exports.node.test.ts)",
	"/v0/exports/{id}": "an export's file",
	"/v0/persons": "a person by distinct id, from their Durable Object",
	"/v0/persons/{id}": "a person by id, from their Durable Object",
	"/v0/persons/{id}/events": "an events list, one person's: the list compared here",
	"/v0/persons/erase": "writes",
	"/v0/erasures": "the erasure queue",
	"/v0/erasures/run": "writes",
	"/v0/flags": "flag definitions, which read no event (FLAGS.md)",
	"/v0/flags/{key}": "a flag definition",
	"/v0/flags/{key}/rollout": "writes a flag's rollout (§5.45)",
	"/v0/flags/{key}/enable": "writes",
	"/v0/flags/{key}/disable": "writes",
	"/v0/flags/{key}/activity": "the activity record (§5.45): read no event",
	"/v0/flags/{key}/guardrails": "a flag's guardrails (§5.45): read no event",
	"/v0/flags/{key}/preview": "mints a preview link (§5.46): reads no event",
	"/v0/slots": "the deployed slot catalogue (§5.52): reads no event",
	"/v0/slots/catalogue": "a build's slot catalogue (§5.52): writes",
	"/v0/slots/{key}": "a slot and its live variants (§5.52): reads no event",
	"/v0/slots/{key}/rankings": "a slot's variants triaged (§5.57): the flags object, reads no event",
	"/v0/slots/rankings":
		"the variant predictor's calibration (§5.57): the flags object, reads no event",
	"/v0/slots/rankings/{id}": "a ranking (§5.57): the flags object, reads no event",
	"/v0/slots/rankings/{id}/votes": "a ranking's votes (§5.57): writes, reads no event",
	"/v0/brand": "the brand pack (§5.53): kept in the flags object, reads no event",
	"/v0/opportunities":
		"an evidence pack (§5.56): its pages by `web_vitals`, its friction and channels by plans held to both engines in `opportunities-dialect.test.ts`, the rest asked as questions compared here",
	"/v0/opportunities/evidence/{id}":
		"a kept evidence item (§5.56): the flags object, reads no event",
	"/v0/findings":
		"a findings digest (§5.58): its cells by one plan held to both engines in `findings-dialect.test.ts`, its tests and split by `findings-stats.test.ts`",
	"/v0/findings/digests/{id}": "a kept findings digest (§5.58): the flags object, reads no event",
	"/v0/findings/explain":
		"a change explained (§5.58): the findings plan of two windows, held to both engines in `findings-dialect.test.ts`",
	"/v0/findings/settings": "the findings settings (§5.58): the flags object, reads no event",
	"/v0/flags/{key}/graduation":
		"a flag's graduation (§5.54): its plan reads its calls as a trend does, held to the trend's tests; marking and archiving write",
	"/v0/stale_flags": "flags giving one answer (§5.54): read from the flags object, no event",
	"/v0/code_references":
		"a build's code references (§5.54): kept in the flags object, reads no event",
	"/v0/flags/{key}/blast_radius":
		"whom a flag reaches (§5.45): persons counted, held to PostHog's own blast radius tests in `blastradius.node.test.ts`",
	"/v0/blast_radius": "PostHog's user blast radius: likewise",
	"/v0/experiments/{id}/guardrails": "an experiment's guardrails (§5.45): read no event",
	"/v0/activity": "the activity record of flags, experiments and cohorts (§5.45): read no event",
	"/v0/activity/{id}": "an activity entry",
	"/v0/activity/{id}/revert": "writes",
	"/v0/agent_calls": "agents' tool calls (§5.48), in the library object: read no event",
	"/v0/agent_gaps": "the gaps agents reported (§5.48), and reporting one: read no event",
	"/v0/principals": "who made what (§5.51), in the library object: read no event",
	"/v0/approvals": "change requests of flags and experiments (§5.45): read no event",
	"/v0/approvals/{id}": "a change request",
	"/v0/approvals/{id}/approve": "writes",
	"/v0/approvals/{id}/deny": "writes",
	"/v0/approvals/{id}/comments": "writes",
	"/v0/experiments/{id}/rollout": "writes",
	"/v0/experiments/{id}/activity": "the activity record (§5.45): read no event",
	"/v0/cohorts": "cohort definitions, for flags, which read no event (FLAGS.md §5)",
	"/v0/cohorts/{id}": "a cohort definition",
	"/v0/cohorts/{id}/persons": "a static cohort's people, by person id",
	"/v0/cohorts/{id}/persons/remove": "a static cohort's people, by person id",
	"/v0/actions": "action definitions: the questions naming one are compared through /v0/query",
	"/v0/paths/funnel":
		"a journeys segment's funnel question, which it answers and does not ask; its count is held to the segment's in `journeys.node.test.ts`",
	"/v0/actions/{id}": "an action definition",
	"/v0/actions/{id}/references":
		"what names an action: insights, cohorts and destinations, kept in the library and flags objects",
	"/v0/insights": "saved insights, kept in the library object (API.md §5.28)",
	"/v0/insights/{id}": "a saved insight: its question as saved, not asked",
	"/v0/insights/{id}/answer":
		"a saved question, asked by /v0/query's own `ask()`: the questions are compared through /v0/query",
	"/v0/dashboards": "dashboards, kept in the library object (API.md §5.28)",
	"/v0/dashboards/{id}": "a dashboard: its tiles' questions as saved, not asked",
	"/v0/dashboards/{id}/answers": "saved questions, asked by /v0/query's own `ask()`, as above",
	"/v0/dashboards/{id}/create_insight_tile": "writes",
	"/v0/dashboards/{id}/create_text_tile": "writes",
	"/v0/dashboards/{id}/update_text_tile": "writes",
	"/v0/dashboards/{id}/delete_tile": "writes",
	"/v0/dashboards/{id}/move_tile": "writes",
	"/v0/dashboards/{id}/copy_tile": "writes",
	"/v0/dashboards/{id}/reorder_tiles": "writes",
	"/v0/insights/{id}/sharing": "a share link's settings (§5.47): reads no property",
	"/v0/insights/{id}/sharing/refresh": "writes",
	"/v0/insights/{id}/sharing/passwords": "writes",
	"/v0/insights/{id}/sharing/passwords/{password}": "writes",
	"/v0/dashboards/{id}/sharing": "a share link's settings (§5.47): reads no property",
	"/v0/dashboards/{id}/sharing/refresh": "writes",
	"/v0/dashboards/{id}/sharing/passwords": "writes",
	"/v0/dashboards/{id}/sharing/passwords/{password}": "writes",
	"/v0/shared/{token}":
		"saved questions, asked by /v0/query's own `ask()` through a link: the questions are compared through /v0/query",
	"/v0/alerts": "insight alerts, kept in the library object (API.md §5.29): read no event",
	"/v0/alerts/simulate":
		"a saved question, asked by /v0/query's own `ask()`, then scored: the questions are compared through /v0/query",
	"/v0/alerts/{id}": "an alert and its checks",
	"/v0/alerts/{id}/live":
		"a live alert's minutes, counted in the library object as events are stored (API.md §5.29): reads no property",
	"/v0/alerts/{id}/test-delivery": "sends an internal event",
	"/v0/alerts/{id}/destinations": "an alert's own destinations: hog functions, read no event",
	"/v0/alerts/{id}/destinations/delete": "writes",
	"/v0/subscriptions":
		"insight and dashboard subscriptions, kept in the library object (API.md §5.40): read no event",
	"/v0/subscriptions/{id}": "a subscription",
	"/v0/subscriptions/{id}/test-delivery":
		"saved questions, asked by /v0/query's own `ask()` as /v0/dashboards/{id}/answers lays them, then sent as an internal event",
	"/v0/subscriptions/{id}/deliveries": "a subscription's deliveries, kept in the library object",
	"/v0/subscriptions/{id}/deliveries/{delivery}": "a delivery",
	"/v0/annotations": "annotations, kept in the library object (API.md §5.30): read no event",
	"/v0/annotations/{id}": "an annotation",
	"/v0/links": "campaign links, kept in the library object (API.md §5.71): read no event",
	"/v0/links/{id}": "a campaign link",
	"/v0/notebooks": "notebooks, kept in the library object (API.md §5.31): read no event",
	"/v0/notebooks/{id}": "a notebook's markdown",
	"/v0/notebooks/{id}/revisions": "a notebook's revisions",
	"/v0/notebooks/{id}/revisions/{version}": "a notebook's revision",
	"/v0/session_recording_playlists":
		"recording playlists, kept in the library object (API.md §5.32); a synthetic one's count is its sessions, by PostHog's query (playlists.node.test.ts)",
	"/v0/session_recording_playlists/{id}": "a recording playlist",
	"/v0/session_recording_playlists/{id}/recordings":
		"the `recordings` question, asked by its own `askRecordings` (recordings.node.test.ts)",
	"/v0/session_recording_playlists/{id}/recordings/bulk_add": "writes",
	"/v0/session_recording_playlists/{id}/recordings/bulk_delete": "writes",
	"/v0/session_recording_playlists/{id}/recordings/{session}": "writes",
	"/v0/endpoints": "endpoints, kept in the library object (API.md §5.36): read no event",
	"/v0/endpoints/{name}": "an endpoint: its query as kept, not asked",
	"/v0/endpoints/{name}/run":
		"a question asked by /v0/query's own `ask()`, or SQL by /v0/sql's own compile: both compared here",
	"/v0/endpoints/{name}/versions": "an endpoint's versions, their queries as kept",
	"/v0/endpoints/{name}/openapi.json": "an endpoint's run, described",
	"/v0/endpoints/{name}/logs": "an endpoint's failed runs, kept in the library object",
	"/v0/endpoint_usage": "endpoints' runs' counts, kept in the library object",
	"/v0/group_types": "group type indexes, which read no event, and setting them",
	"/v0/ingestion_warnings": "what ingest dropped, kept by the person objects: reads no event",
	"/v0/bots": "what capture left out or marked, kept by the usage objects: reads no event",
	"/v0/project/budget": "the project's monthly budget, kept in its settings: reads no event",
	"/v0/project/settings":
		"the project's settings, which read no event; the questions reading them are held to PostHog's tests in `settings.node.test.ts`",
	"/v0/privacy/notice":
		"the project's privacy notice, written from its settings and the deployment's (privacy.test.ts): reads no event",
	"/v0/recordings/{id}": "a recording's summary, which reads no event (recordings.test.ts)",
	"/v0/recordings/{id}/snapshots": "a recording's blocks, from R2 (recordings.test.ts)",
	"/v0/tokens": "tokens",
	"/v0/tokens/{id}": "tokens",
	"/v0/health": "the deployment's own health, which reads no event (health.ts)",
	"/v0/surveys": "survey definitions, which read no event (API.md §5.19)",
	"/v0/surveys/{id}": "a survey definition",
	"/v0/surveys/{id}/launch": "writes",
	"/v0/surveys/{id}/stop": "writes",
	"/v0/surveys/question_labels": "surveys' questions, which read no event",
	"/v0/surveys/{id}/archived_responses": "archived responses' uuids, kept in the flags object",
	"/v0/surveys/{id}/archived_responses/remove": "writes",
	"/v0/surveys/stats":
		"surveys' own SQL, of no promoted column, run in DataFusion and DuckDB alike by `surveys-dialect.test.ts`",
	"/v0/surveys/{id}/stats": "as /v0/surveys/stats",
	"/v0/surveys/responses_count": "as /v0/surveys/stats",
	"/v0/surveys/{id}/responses": "as /v0/surveys/stats",
	"/v0/early_access_features": "early access features, which read no event (API.md §5.20)",
	"/v0/early_access_features/{id}": "an early access feature",
	"/v0/web_experiments": "web experiments, which read no event (API.md §5.21)",
	"/v0/web_experiments/{id}": "a web experiment",
	"/v0/web_experiments/{id}/launch": "writes",
	"/v0/web_experiments/{id}/end": "writes",
	"/v0/error_tracking/issues": "issues' state, kept in the issues object (API.md §5.22)",
	"/v0/error_tracking/issues/bulk": "writes",
	"/v0/error_tracking/issues/{id}": "an issue's state",
	"/v0/error_tracking/issues/{id}/merge": "writes",
	"/v0/error_tracking/issues/{id}/split": "writes",
	"/v0/error_tracking/fingerprints": "fingerprints, kept in the issues object",
	"/v0/error_tracking/spike_detection_config":
		"a project's spike detection, kept in the issues object",
	"/v0/error_tracking/spike_events":
		"the spikes found as exceptions arrived, kept in the issues object",
	"/v0/error_tracking/incidents": "issues' runs of exceptions, kept in the issues object's shards",
	"/v0/error_tracking/drift":
		"where live issue counts and the table's differed, kept in the issues object",
	"/v0/error_tracking/threshold_config":
		"a project's threshold, Plovent's own, kept in the issues object",
	"/v0/error_tracking/destinations":
		"where error tracking's notices go: internal destinations, kept in the flags object",
	"/v0/error_tracking/destinations/{id}": "a channel's change",
	"/v0/error_tracking/destinations/{id}/test": "a test sent through a channel",
	"/v0/error_tracking/issues/{id}/diagnosis":
		"an issue's AI diagnosis, a model's text kept in the issues object",
	"/v0/error_tracking/diagnosis_config": "a project's diagnosis config, kept in the issues object",
	"/v0/error_tracking/cloudflare":
		"a project's link to Cloudflare Workers Issues, kept in the issues object (API.md §5.22)",
	"/v0/error_tracking/cloudflare/webhook": "Cloudflare's deliveries, which PostHog has none of",
	"/v0/error_tracking/cloudflare/occurrences":
		"the Worker's errors Cloudflare told of, kept in the issues object",
	"/v0/recordings/{id}/cloudflare": "a recording's Ray IDs, read from its blocks in R2",
	"/v0/recordings/{id}/timeline":
		"a recording's moments: its session's events read whole, a few named properties taken from them, never asked of by name (timeline.node.test.ts)",
	"/v0/error_tracking/fingerprints/resolve": "a fingerprint",
	"/v0/error_tracking/suppression_rules": "rules, which read no event",
	"/v0/error_tracking/suppression_rules/reorder": "writes",
	"/v0/error_tracking/suppression_rules/{id}": "a rule",
	"/v0/error_tracking/grouping_rules": "rules, which read no event",
	"/v0/error_tracking/grouping_rules/reorder": "writes",
	"/v0/error_tracking/grouping_rules/{id}": "a rule",
	"/v0/error_tracking/severity_rules": "rules, which read no event",
	"/v0/error_tracking/severity_rules/reorder": "writes",
	"/v0/error_tracking/severity_rules/{id}": "a rule",
	"/v0/error_tracking/symbol_sets": "symbol sets, kept in the issues object and R2",
	"/v0/error_tracking/symbol_sets/bulk_check_upload": "writes",
	"/v0/error_tracking/symbol_sets/bulk_start_upload": "writes",
	"/v0/error_tracking/symbol_sets/bulk_finish_upload": "writes",
	"/v0/error_tracking/symbol_sets/bulk_delete": "writes",
	"/v0/error_tracking/symbol_sets/{id}": "a symbol set",
	"/v0/error_tracking/symbol_sets/{id}/download": "a symbol set's file",
	"/v0/error_tracking/symbol_sets/{id}/upload": "writes",
	"/v0/error_tracking/symbol_sets/{id}/file": "a symbol set's file",
	"/v0/error_tracking/releases": "releases, kept in the issues object",
	"/v0/error_tracking/releases/hash/{id}": "a release",
	"/v0/error_tracking/releases/{id}": "a release",
	"/v0/error_tracking/stack_frames/batch_get":
		"frames as ingest resolved them, which read no event",
	"/v0/hog_functions": "destinations, kept in the flags object",
	"/v0/hog_functions/{id}": "a destination",
	"/v0/hog_functions/{id}/invocations": "a test run of a destination, on the globals sent",
	"/v0/hog_functions/{id}/test_conversion":
		"a conversions destination checked against its ad platform (§5.63): reads no event",
	"/v0/hog_functions/{id}/logs": "a destination's logs, kept in its destinations object",
	"/v0/hog_functions/{id}/metrics": "a destination's counts, kept in its destinations object",
	"/v0/hog_functions/{id}/metrics/totals":
		"a destination's counts, kept in its destinations object",
	"/v0/hog_function_templates": "PostHog's templates, kept in the code",
	"/v0/hog_function_templates/{id}": "a template",
	"/v0/batch_exports": "batch exports, kept in the batch exports object",
	"/v0/batch_exports/{id}": "a batch export",
	"/v0/batch_exports/{id}/pause": "writes",
	"/v0/batch_exports/{id}/unpause": "writes",
	"/v0/batch_exports/{id}/logs": "a batch export's logs",
	"/v0/batch_exports/{id}/runs": "a batch export's runs",
	"/v0/batch_exports/{id}/backfills": "a batch export's backfills",
	"/v0/batch_export_runs/{id}": "a run",
	"/v0/batch_export_runs/{id}/retry": "writes",
	"/v0/batch_export_runs/{id}/cancel": "writes",
	"/v0/batch_export_backfills/{id}": "a backfill",
	"/v0/batch_export_backfills/{id}/cancel": "writes",
	"/v0/integrations": "the credentials batch exports write with",
	"/v0/integrations/{id}": "an integration",
	"/v0/external_data_sources": "imports' sources, kept in the imports object (API.md §5.27)",
	"/v0/external_data_sources/wizard": "sources' setup forms, kept in the code",
	"/v0/external_data_sources/database_schema": "a source's tables, as the source offers them",
	"/v0/external_data_sources/source_prefix": "a source's prefix, checked against the others'",
	"/v0/external_data_sources/{id}": "a source",
	"/v0/external_data_sources/{id}/reload": "writes",
	"/v0/external_data_sources/{id}/refresh_schemas": "writes",
	"/v0/external_data_sources/{id}/bulk_update_schemas": "writes",
	"/v0/external_data_sources/{id}/revenue_analytics_config": "writes",
	"/v0/external_data_sources/{id}/webhook_info": "a source's webhook, as Stripe has it",
	"/v0/external_data_sources/{id}/create_webhook": "writes",
	"/v0/external_data_sources/{id}/update_webhook_inputs": "writes",
	"/v0/external_data_sources/{id}/delete_webhook": "writes",
	"/v0/webhooks/stripe/{id}": "Stripe's deliveries, each a notice to read an object again",
	"/v0/external_data_sources/{id}/jobs": "a source's syncs",
	"/v0/external_data_schemas": "sources' tables, kept in the imports object",
	"/v0/external_data_schemas/{id}": "a source's table",
	"/v0/external_data_schemas/{id}/reload": "writes",
	"/v0/external_data_schemas/{id}/resync": "writes",
	"/v0/external_data_schemas/{id}/cancel": "writes",
	"/v0/external_data_schemas/{id}/delete_data": "writes",
	"/v0/external_data_schemas/{id}/incremental_fields":
		"a table's columns, as the source offers them",
	"/v0/external_data_schemas/{id}/logs": "a table's syncs' logs",
	// Views (API.md §5.37): their SQL is compiled as `/v0/sql` compiles it (views.node.test.ts).
	"/v0/warehouse_saved_queries": "views, kept in the imports object: their SQL as kept",
	"/v0/warehouse_saved_queries/resume_schedules": "writes",
	"/v0/warehouse_saved_queries/check_incremental": "parses a query, never runs it",
	"/v0/warehouse_saved_queries/{id}": "a view: its SQL as kept",
	"/v0/warehouse_saved_queries/{id}/materialize": "writes, and starts a run",
	"/v0/warehouse_saved_queries/{id}/revert_materialization": "writes",
	"/v0/warehouse_saved_queries/{id}/run": "starts a run",
	"/v0/warehouse_saved_queries/{id}/cancel": "writes",
	"/v0/warehouse_saved_queries/{id}/resume": "writes",
	"/v0/warehouse_saved_queries/{id}/ancestors": "a view's lineage",
	"/v0/warehouse_saved_queries/{id}/descendants": "a view's lineage",
	"/v0/warehouse_saved_queries/{id}/dependencies": "a view's lineage, counted",
	"/v0/warehouse_saved_queries/{id}/run_history": "a view's runs",
	"/v0/warehouse_saved_queries/{id}/logs": "a view's runs' logs",
	"/v0/data_modeling_jobs": "views' runs",
	"/v0/data_modeling_jobs/running": "views' runs",
	"/v0/data_modeling_jobs/recent": "views' runs",
	"/v0/data_modeling_jobs/{id}": "a view's run",
	"/v0/data_modeling_nodes": "views and the tables they read, as a graph",
	"/v0/data_modeling_nodes/lineage": "a node's lineage",
	"/v0/data_modeling_nodes/{id}": "a node",
	"/v0/data_modeling_nodes/{id}/run": "starts a run",
	// AI evaluations (API.md §5.43): kept in the flags object; their reads are questions or plans
	// held to both engines in their own tests.
	"/v0/evaluations": "evaluations, kept in the flags object: read no event",
	"/v0/evaluations/{id}": "an evaluation",
	"/v0/evaluations/test_hog":
		"Hog over recent generations, read by its own plan and held to both engines in its own test",
	"/v0/evaluations/{id}/backfills": "an evaluation's backfills, kept in the flags object",
	"/v0/evaluations/{id}/backfills/estimate":
		"a backfill's candidates counted by its own plan, held to both engines in its own test",
	"/v0/evaluations/{id}/backfills/{backfill}": "a backfill",
	"/v0/evaluations/{id}/backfills/{backfill}/cancel": "writes",
	"/v0/evaluation_runs": "one generation, read by uuid, judged: writes an event",
	"/v0/evaluation_directories": "evaluations' folders: read no event",
	"/v0/evaluation_directories/{id}": "a folder",
	"/v0/evaluation_config": "the project's active provider key",
	"/v0/llm_models": "the models a judge may use, from the code and the providers",
	"/v0/evaluation_templates": "PostHog's evaluation templates, kept in the code",
	"/v0/llm_provider_keys": "provider keys, sealed in the flags object: read no event",
	"/v0/llm_provider_keys/{id}": "a provider key",
	"/v0/llm_provider_keys/{id}/validate": "a live call to the key's provider",
	"/v0/llm_provider_keys/{id}/dependent_configs": "the evaluations a key runs",
	"/v0/llm_provider_key_validations": "a live call to a provider",
	"/v0/score_definitions": "scorers, kept in the flags object: read no event",
	"/v0/score_definitions/{id}": "a scorer",
	"/v0/score_definitions/{id}/new_version": "writes",
	"/v0/score_definitions/{id}/versions": "a scorer's versions",
	"/v0/score_definitions/{id}/versions/{version}": "a scorer's version",
	// Skills (API.md §5.44) and prompts (§5.42): text kept in the library object, or shipped.
	"/v0/skills": "agent skills, shipped or kept in the library object: read no event",
	"/v0/skills/{name}": "a skill",
	"/v0/skills/{name}/versions": "a skill's versions",
	"/v0/skills/{name}/files": "a skill's files",
	"/v0/skills/{name}/files_rename": "writes",
	"/v0/skills/{name}/duplicate": "writes",
	"/v0/skills/{name}/rename": "writes",
	"/v0/skills/{name}/files/{path}": "a skill's file",
	"/v0/prompts": "managed prompts, kept in the library object: read no event",
	"/v0/prompts/{name}": "a prompt",
	"/v0/prompts/{name}/versions": "a prompt's versions",
	"/v0/prompts/{name}/archive": "writes",
	"/v0/prompts/{name}/duplicate": "writes",
	"/v0/prompts/{name}/labels/{label}": "a prompt's label",
	// Saved experiments (API.md §5.39), kept in the flags object.
	"/v0/experiments": "saved experiments, kept in the flags object: read no event",
	"/v0/experiments/{id}": "an experiment: its metrics as saved, not asked",
	"/v0/experiments/{id}/launch": "writes",
	"/v0/experiments/{id}/end": "writes",
	"/v0/experiments/{id}/ship_variant": "writes",
	"/v0/experiments/{id}/pause": "writes",
	"/v0/experiments/{id}/add_arm": "writes: an optimizer's arm (§5.59)",
	"/v0/experiments/{id}/resume": "writes",
	"/v0/experiments/{id}/reset": "writes",
	"/v0/experiments/{id}/archive": "writes",
	"/v0/experiments/{id}/unarchive": "writes",
	"/v0/experiments/{id}/duplicate": "writes",
	"/v0/experiments/{id}/exposure_cohort": "writes: a cohort",
	"/v0/experiments/{id}/results":
		"an experiment's metrics, asked as `experiment` questions by /v0/query's own `ask()`",
	"/v0/experiments/{id}/timeseries":
		"an experiment's daily points, kept in the flags object, each asked as `experiment` questions are",
	"/v0/experiments/{id}/timeseries/backfill": "writes",
	"/v0/experiments/{id}/replays":
		"a variant's recordings, asked as an `experiment_replays` question by /v0/query's own `ask()`",
	"/v0/experiments/{id}/heatmap":
		"a variant's heatmap, asked as an `experiment_heatmap` question by /v0/query's own `ask()`",
	"/v0/experiments/estimate":
		"an estimate's traffic and metric, asked as an `experiment` question is, through /v0/query's own preparation",
	"/v0/experiments/{id}/estimate":
		"an estimate's traffic and metric, asked as an `experiment` question is, through /v0/query's own preparation",
	"/v0/experiments/seo_check":
		"the experiments' pages and the project's hosts, asked as `trend` questions by /v0/query's own `ask()`",
	"/v0/experiments/{id}/seo_check":
		"an experiment's pages and the project's hosts, asked as `trend` questions by /v0/query's own `ask()`",
	"/v0/agent_readiness":
		"the project's hosts, asked as a `trend` question by /v0/query's own `ask()`, then its site fetched",
	"/v0/experiment_saved_metrics": "shared metrics, kept in the flags object: read no event",
	"/v0/experiment_saved_metrics/{id}": "a shared metric",
	"/v0/experiment_holdouts": "holdouts, kept in the flags object: read no event",
	"/v0/experiment_holdouts/{id}": "a holdout",
	"/v0/global_holdout": "the project's global holdout (§5.55), kept in its settings: read no event",
	"/v0/global_holdout/lift":
		"a round's cumulative lift (§5.55), asked as `experiment` questions by /v0/query's own `ask()`",
	"/v0/global_holdout/suggest":
		"a holdout's size from the last 28 days (§5.55), asked as an `experiment` question by /v0/query's own `ask()`",
	"/v0/routers": "routers, experiments kept in the flags object (§5.62): read no event",
	"/v0/routers/{id}": "a router",
	"/v0/routers/{id}/simulate":
		"a request described, evaluated against a router's flag: read no event",
	"/v0/routers/{id}/results":
		"a router's lift (§5.62), asked as `experiment` questions by /v0/query's own `ask()`",
};
const COMPARED = ["/v0/sql", "/v0/query", "/v0/properties", "/v0/properties/values"];

// ---------------------------------------------------------------------------
// The events: every column of the events table, the promoted ones as ingest
// leaves them — out of `properties` — and properties of every awkward name.

interface Row {
	[column: string]: unknown;
}

function events(): Row[] {
	const rows: Row[] = [];
	for (let i = 0; i < 120; i++) {
		const at = Date.parse(FROM) + i * 60_000;
		// A map, so that every name is the event's own: `Object.fromEntries`
		// makes even `__proto__` a key JSON writes.
		const properties = new Map<string, unknown>();
		// `$browser`, `$os` and `$device_type` as ingest keeps them, in columns of their own.
		const browser = i % 4 === 3 ? null : (["Chrome", "Safari", "Firefox"][i % 4] as string);
		if (i % 2 === 0) properties.set("plan", i % 6 === 0 ? String(i % 5) : i % 5);
		if (i % 3 !== 2) properties.set("flag", i % 3 === 0);
		if (i % 5 === 0) properties.set("toString", `x${i % 2}`);
		if (i % 7 === 0) properties.set("constructor", "c");
		if (i % 11 === 0) properties.set("__proto__", "p");
		if (i % 13 === 0) properties.set("hasOwnProperty", null);
		if (i % 4 === 1) properties.set("a.b", "dot");
		if (i % 6 === 1) properties.set("with space", "");
		if (i % 9 === 0) properties.set("nested", { a: 1 });
		const person = i % 7;
		rows.push({
			event_id: i.toString(16).padStart(32, "0"),
			project_id: "test",
			event: ["$pageview", "click", "signup"][i % 3],
			timestamp: new Date(at).toISOString(),
			ingested_at: new Date(at + 60_000).toISOString(),
			__ingest_ts: new Date(at + 120_000).toISOString(),
			distinct_id: `d${person}`,
			person_id: `p${person}`,
			person_key: `k${person}`,
			properties: JSON.stringify(Object.fromEntries(properties)),
			person_properties: JSON.stringify(
				person % 3 === 0 ? {} : { email: `u${person}@ex.com`, toString: `t${person % 2}` },
			),
			person_mode: "full",
			session_id: i % 5 === 4 ? null : `s${i % 4}`,
			window_id: i % 2 === 0 ? `w${i % 3}` : null,
			elements_chain: i % 3 === 1 ? `a:nth-child="${i % 2}"` : null,
			url: i % 9 === 0 ? null : `https://ex.com/${i % 5}`,
			host: i % 9 === 0 ? null : "ex.com",
			pathname: i % 9 === 0 ? null : `/${i % 5}`,
			referrer: i % 4 === 0 ? "https://ref.com/" : null,
			lib: i % 2 === 0 ? "web" : "posthog-node",
			lib_version: i % 3 === 0 ? "1.0.0" : "2.0.0",
			groups: i % 3 === 0 ? "{}" : JSON.stringify({ company: `c${i % 2}` }),
			browser,
			os: i % 5 === 0 ? null : ["Mac OS X", "Windows", "iOS"][i % 3],
			device_type: i % 6 === 0 ? null : i % 2 === 0 ? "Desktop" : "Mobile",
			referring_domain: i % 4 === 0 ? "ref.com" : null,
			utm_source: i % 5 === 0 ? "hn" : i % 5 === 1 ? "" : null,
			utm_medium: i % 7 === 0 ? "social" : null,
			utm_campaign: i % 3 === 0 ? `c${i % 2}` : null,
			utm_term: null,
			utm_content: null,
			decision_id: i % 8 === 0 ? `dec${i % 3}` : null,
			// Where Cloudflare placed the request: none for some, as for one it could not place.
			country: i % 4 === 3 ? null : (["CA", "DE", "FR"][i % 4] as string),
			region: i % 4 === 3 ? null : (["Ontario", "Berlin", "Île-de-France"][i % 4] as string),
			city: i % 4 === 3 ? null : (["Toronto", "Berlin", "Paris"][i % 4] as string),
		});
	}
	return rows;
}

const PERSONS = Array.from({ length: 7 }, (_, person) => ({
	project_id: "test",
	id: `p${person}`,
	key: `k${person}`,
	version: 1,
	properties: JSON.stringify(
		person % 3 === 0 ? {} : { email: `now${person}@ex.com`, toString: `n${person % 2}` },
	),
	is_deleted: false,
	created_at: "2026-09-01T00:00:00Z",
	is_identified: true,
	last_seen_at: "2026-09-24T10:00:00Z",
}));

/**
 * The companies the events name, as the groups table has them: `c0` changed
 * since it was made, so a question reads its latest version; `c2` named by no
 * event. Properties of awkward names, as the events' are.
 */
const GROUPS = [
	{ key: "c0", version: 1, properties: { industry: "tech", toString: "g0" } },
	{ key: "c0", version: 2, properties: { industry: "finance", toString: "g0", seats: 12 } },
	{ key: "c1", version: 1, properties: { industry: "retail", "a.b": "dot" } },
	{ key: "c2", version: 1, properties: { industry: "none" } },
].map((group) => ({
	project_id: "test",
	group_type: "company",
	group_key: group.key,
	properties: JSON.stringify(group.properties),
	created_at: "2026-09-01T00:00:00Z",
	version: group.version,
}));

// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

function setup(engine: DuckDbEngine, flags: MemoryFlagStore) {
	const options: ApiOptions = {
		tokens: new MemoryTokenStore(),
		flags,
		now: () => NOW,
		engine,
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
	};
	return async (method: string, path: string, body?: unknown) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			options,
		);
		if (!response) throw new Error(`not an API path: ${path}`);
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : null) as Json };
	};
}

/** A value as the comparison sees it: JSON text read as the JSON, so a column's object and SQL's text agree. */
function canon(value: unknown): string {
	if (typeof value === "string" && /^[[{]/.test(value)) {
		try {
			return JSON.stringify(JSON.parse(value));
		} catch {
			return JSON.stringify(value);
		}
	}
	return JSON.stringify(value ?? null);
}

function tally(pairs: Array<[unknown, unknown]>): Record<string, number> {
	const out: Record<string, number> = {};
	for (const [value, n] of pairs) out[canon(value)] = (out[canon(value)] ?? 0) + Number(n);
	return out;
}

const quoted = (key: string) => `'${key.replace(/'/g, "''")}'`;

/**
 * The one way a surface here differs from SQL on purpose, as API.md says:
 * a breakdown puts an empty string with the events without the property, and
 * cuts a value at 400 characters, as PostHog's does (§5.3). Nothing else may
 * differ; a difference found is written here and in API.md, or fixed.
 */
const asABreakdown = ([value, n]: [unknown, unknown]): [unknown, unknown] => [
	typeof value === "string" ? (value === "" ? null : value.slice(0, 400)) : value,
	n,
];

describe.skipIf(!hasDuckDb())("every surface, held to SQL's answer", () => {
	let dir = "";
	let call: ReturnType<typeof setup>;

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "api-parity-"));
		const tables = {
			events: join(dir, "events.parquet"),
			persons: join(dir, "persons.parquet"),
			person_overrides: join(dir, "overrides.parquet"),
			groups: join(dir, "groups.parquet"),
		};
		writeFileSync(
			join(dir, "events.jsonl"),
			events()
				.map((row) => JSON.stringify(row))
				.join("\n"),
		);
		writeFileSync(join(dir, "persons.jsonl"), PERSONS.map((row) => JSON.stringify(row)).join("\n"));
		writeFileSync(join(dir, "groups.jsonl"), GROUPS.map((row) => JSON.stringify(row)).join("\n"));
		const text = (names: string[]) => names.map((n) => `${n}: 'VARCHAR'`).join(", ");
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT * REPLACE (CAST(timestamp AS TIMESTAMP) AS timestamp, CAST(ingested_at AS TIMESTAMP) AS ingested_at,
			                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts),
			              CAST(NULL AS INTEGER) AS sample_interval
			       FROM read_json('${join(dir, "events.jsonl")}', format = 'newline_delimited', columns = {${text(
								[
									"event_id",
									"project_id",
									"event",
									"timestamp",
									"ingested_at",
									"__ingest_ts",
									"distinct_id",
									"person_id",
									"person_key",
									"properties",
									"person_properties",
									"person_mode",
									"session_id",
									"window_id",
									"elements_chain",
									"url",
									"host",
									"pathname",
									"referrer",
									"lib",
									"lib_version",
									"groups",
									"browser",
									"os",
									"device_type",
									"referring_domain",
									"utm_source",
									"utm_medium",
									"utm_campaign",
									"utm_term",
									"utm_content",
									"decision_id",
									"country",
									"region",
									"city",
								],
							)}}))
			 TO '${tables.events}' (FORMAT PARQUET);
			 COPY (SELECT * REPLACE (CAST(created_at AS TIMESTAMP) AS created_at, CAST(last_seen_at AS TIMESTAMP) AS last_seen_at)
			       FROM read_json('${join(dir, "persons.jsonl")}', format = 'newline_delimited',
			            columns = {project_id: 'VARCHAR', id: 'VARCHAR', key: 'VARCHAR', version: 'BIGINT', properties: 'VARCHAR',
			                       is_deleted: 'BOOLEAN', created_at: 'VARCHAR', is_identified: 'BOOLEAN', last_seen_at: 'VARCHAR'}))
			 TO '${tables.persons}' (FORMAT PARQUET);
			 COPY (SELECT 'test' AS project_id, 'k9' AS from_person_key, 'k1' AS person_key, 'p1' AS person_id,
			              'p9' AS from_person_id, CAST(1 AS BIGINT) AS version,
			              TIMESTAMP '${new Date(Date.parse(FROM) + 3 * 3_600_000).toISOString().replace("T", " ").replace("Z", "")}' AS __ingest_ts)
			 TO '${tables.person_overrides}' (FORMAT PARQUET);
			 COPY (SELECT * REPLACE (CAST(created_at AS TIMESTAMP) AS created_at)
			       FROM read_json('${join(dir, "groups.jsonl")}', format = 'newline_delimited',
			            columns = {project_id: 'VARCHAR', group_type: 'VARCHAR', group_key: 'VARCHAR', properties: 'VARCHAR',
			                       created_at: 'VARCHAR', version: 'BIGINT'}))
			 TO '${tables.groups}' (FORMAT PARQUET);`,
		]);
		const flags = new MemoryFlagStore();
		// Index 0, as PostHog would give the first type it saw.
		await flags.seeGroupTypes(["company"], NOW);
		call = setup(new DuckDbEngine({ tables }), flags);
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	const sql = async (query: string): Promise<unknown[][]> => {
		const { status, body } = await call("POST", "/v0/sql", {
			query,
			window: WINDOW,
			limit: 50_000,
		});
		expect(status, `${query}: ${JSON.stringify(body)}`).toBe(200);
		return (body.results as { rows: unknown[][] }).rows;
	};
	const trend = (more: Json, series: Json = { event: null }) =>
		call("POST", "/v0/query", {
			kind: "trend",
			window: WINDOW,
			interval: "total",
			series: [series],
			...more,
		});
	const total = (body: Json) =>
		((body.results as { series: Array<{ total: number }> }).series ?? []).reduce(
			(n, s) => n + s.total,
			0,
		);

	/** The event properties to ask about: discovery's, the model's, a missing one, the awkward ones. */
	async function eventKeys(): Promise<string[]> {
		const listed = await call("GET", `/v0/properties?type=event&from=${FROM}&to=${TO}&limit=1000`);
		expect(listed.status, JSON.stringify(listed.body)).toBe(200);
		const names = (listed.body.properties as Array<{ name: string }>).map((p) => p.name);
		return [...new Set([...names, ...HELD_PROPERTIES, ...AWKWARD, MISSING])];
	}

	it("documents every operation the API routes, so none escapes the check below", () => {
		// One table (`operations.ts`) routes the API and writes the document's paths.
		const documented = Object.entries(openApi().paths as Record<string, Json>).flatMap(
			([path, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`),
		);
		expect(documented.sort()).toEqual(OPERATIONS.map((o) => `${o.method} ${o.path}`).sort());
	});

	it("covers every path the API has, or says why a path reads no property", () => {
		const paths = Object.keys(openApi().paths as Json);
		const unaccounted = paths.filter((path) => !COMPARED.includes(path) && !(path in NOT_COMPARED));
		expect(unaccounted, "a path neither compared here nor excused").toEqual([]);
		expect(COMPARED.filter((path) => !paths.includes(path))).toEqual([]);
	});

	it("counts stickiness as SQL counts the hours each person was active in", async () => {
		for (const event of [null, "click"]) {
			const asked = await call("POST", "/v0/query", {
				kind: "stickiness",
				window: WINDOW,
				interval: "hour",
				series: [{ event }],
			});
			expect(asked.status, JSON.stringify(asked.body)).toBe(200);
			const counted = (await sql(
				`SELECT n, count(*) AS people FROM (
					SELECT person_id, count(DISTINCT date_trunc('hour', timestamp)) AS n FROM events
					${event === null ? "" : `WHERE event = '${event}'`} GROUP BY person_id) t GROUP BY n`,
			)) as Array<[unknown, unknown]>;
			const results = asked.body.results as {
				intervals: number[];
				series: Array<{ values: number[]; total: number }>;
			};
			expect(results.intervals).toEqual([1, 2]);
			expect(results.series[0]?.values, String(event)).toEqual(
				results.intervals.map((n) => Number(counted.find(([k]) => Number(k) === n)?.[1] ?? 0)),
			);
		}
	});

	it("counts each period's active people once in lifecycle, as SQL counts them", async () => {
		const asked = await call("POST", "/v0/query", {
			kind: "lifecycle",
			window: WINDOW,
			interval: "hour",
			series: [{ event: "click" }],
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(200);
		const results = asked.body.results as {
			periods: string[];
			series: Array<{ status: string; values: number[] }>;
		};
		const active = (await sql(
			`SELECT date_trunc('hour', timestamp) AS hour, count(DISTINCT person_id) AS people
			 FROM events WHERE event = 'click' GROUP BY hour ORDER BY hour`,
		)) as Array<[unknown, unknown]>;
		const of = (status: string) =>
			results.series.find((series) => series.status === status)?.values ?? [];
		// Everyone active in a period is new, returning or resurrecting in it, and one only.
		expect(
			results.periods.map(
				(_, i) => (of("new")[i] ?? 0) + (of("returning")[i] ?? 0) + (of("resurrecting")[i] ?? 0),
			),
		).toEqual(active.map(([, people]) => Number(people)));
	});

	it("joins each person's first two steps in paths, as the events have them", async () => {
		const asked = await call("POST", "/v0/query", {
			kind: "paths_v1",
			window: WINDOW,
			include_event_types: ["custom_event"],
			step_limit: 2,
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(200);
		// The definition, from the rows themselves: each person's custom events
		// in order, a run of one taken once, the first two joined.
		const steps = new Map<string, Array<{ at: string; event: string }>>();
		for (const row of events()) {
			const event = String(row.event);
			if (event.startsWith("$")) continue;
			const key = String(row.person_key);
			steps.set(key, [...(steps.get(key) ?? []), { at: String(row.timestamp), event }]);
		}
		const counted = new Map<string, number>();
		for (const list of steps.values()) {
			const ordered = list.sort((a, b) => a.at.localeCompare(b.at)).map((step) => step.event);
			const compact = ordered.filter((event, i) => ordered[i + 1] !== event);
			if (compact.length < 2) continue;
			const edge = `1_${compact[0]} 2_${compact[1]}`;
			counted.set(edge, (counted.get(edge) ?? 0) + 1);
		}
		const edges = (
			asked.body.results as { edges: Array<{ source: string; target: string; value: number }> }
		).edges;
		expect(
			Object.fromEntries(edges.map((edge) => [`${edge.source} ${edge.target}`, edge.value])),
		).toEqual(Object.fromEntries(counted));
	});

	it("counts an unordered funnel as the rows have who did both steps within ten minutes", async () => {
		const asked = await call("POST", "/v0/query", {
			kind: "funnel",
			window: WINDOW,
			order: "unordered",
			steps: [{ event: "click" }, { event: "signup" }],
			conversion_window: { value: 10, unit: "minute" },
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(200);
		const times = new Map<string, { click: number[]; signup: number[] }>();
		for (const row of events()) {
			const event = String(row.event);
			if (event !== "click" && event !== "signup") continue;
			const key = String(row.person_key);
			const seen = times.get(key) ?? { click: [], signup: [] };
			seen[event].push(Date.parse(String(row.timestamp)));
			times.set(key, seen);
		}
		const both = [...times.values()].filter(({ click, signup }) =>
			click.some((a) => signup.some((b) => Math.abs(a - b) <= 600_000)),
		).length;
		const steps = (asked.body.results as { steps: Array<{ persons: number }> }).steps;
		expect(steps.map((step) => step.persons)).toEqual([times.size, both]);
		expect(both).toBeGreaterThan(0);
	});

	it("counts funnel trends' entrants by hour as the rows have who clicked in it", async () => {
		const asked = await call("POST", "/v0/query", {
			kind: "funnel",
			window: WINDOW,
			view: "trends",
			interval: "hour",
			steps: [{ event: "click" }, { event: "signup" }],
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(200);
		const results = asked.body.results as {
			periods: string[];
			series: Array<{ entered: number[] }>;
		};
		const clicked = new Map<string, Set<string>>();
		for (const row of events()) {
			if (row.event !== "click") continue;
			const hour = `${String(row.timestamp).slice(0, 13)}:00:00Z`;
			clicked.set(hour, (clicked.get(hour) ?? new Set()).add(String(row.person_key)));
		}
		expect(results.series[0]?.entered).toEqual(
			results.periods.map((period) => clicked.get(period)?.size ?? 0),
		);
		expect(results.series[0]?.entered.some((n) => n > 0)).toBe(true);
	});

	it("counts an action's events, in each surface naming it, as SQL counts those any of its steps matches", async () => {
		const made = await call("POST", "/v0/actions", {
			name: "Saw page 2, or signed up on a plan",
			steps: [
				{ event: "$pageview", url: "/2" },
				{ event: "signup", properties: [{ type: "event", key: "plan", operator: "is_set" }] },
			],
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const [[events, people]] = (await sql(
			`SELECT count(*), count(DISTINCT person_id) FROM events
			 WHERE (event = '$pageview' AND properties['$current_url'] LIKE '%/2%')
			    OR (event = 'signup' AND properties['plan'] IS NOT NULL)`,
		)) as [[unknown, unknown]];
		expect(Number(events)).toBeGreaterThan(0);
		const action = { action: made.body.id };
		const counted = await trend({}, action);
		expect(counted.status, JSON.stringify(counted.body)).toBe(200);
		expect(total(counted.body)).toBe(Number(events));
		expect(counted.body.results).toMatchObject({
			series: [{ label: "Saw page 2, or signed up on a plan", event: null, action: made.body.id }],
		});
		expect(total((await trend({}, { ...action, math: "dau" })).body)).toBe(Number(people));
		const listed = await call("POST", "/v0/query", {
			kind: "events",
			window: WINDOW,
			...action,
			columns: ["uuid"],
			limit: 1000,
		});
		expect(listed.status, JSON.stringify(listed.body)).toBe(200);
		expect((listed.body.results as { rows: unknown[][] }).rows).toHaveLength(Number(events));
	});

	it("never lists a property a question would refuse, and lists the promoted ones it holds", async () => {
		const listed = await call("GET", `/v0/properties?type=event&from=${FROM}&to=${TO}&limit=1000`);
		const names = (listed.body.properties as Array<{ name: string }>).map((p) => p.name);
		expect(names.filter((name) => Object.hasOwn(COLUMN_PROPERTIES, name))).toEqual([]);
		for (const promoted of [
			"$current_url",
			"$referrer",
			"$session_id",
			"$lib",
			"$browser",
			"$os",
			"$device_type",
		]) {
			expect(names, promoted).toContain(promoted);
		}
	});

	it("reads each event property as SQL does, in every surface that answers — or refuses, naming SQL", async () => {
		const keys = await eventKeys();
		expect(keys.length).toBeGreaterThan(20);
		const byUuid = (rows: unknown[][]) =>
			Object.fromEntries(rows.map(([uuid, value]) => [String(uuid), canon(value)]));
		for (const key of keys) {
			const path = `properties[${quoted(key)}]`;
			const counted = (await sql(
				`SELECT ${path} AS v, count(*) AS n FROM events GROUP BY v`,
			)) as Array<[unknown, unknown]>;
			const reference = tally(counted);

			// An events list's column: per event.
			const listed = await call("POST", "/v0/query", {
				kind: "events",
				window: WINDOW,
				columns: ["uuid", path],
				limit: 1000,
			});
			expect(listed.status, `${key}: ${JSON.stringify(listed.body)}`).toBe(200);
			expect(
				byUuid((listed.body.results as { rows: unknown[][] }).rows),
				`${key}: the list`,
			).toEqual(byUuid(await sql(`SELECT uuid, ${path} FROM events`)));

			const asked = [
				[
					"a breakdown",
					await trend({ breakdowns: [{ type: "event", property: key }], breakdown_limit: 1000 }),
				],
				[
					"property values",
					await call(
						"GET",
						`/v0/properties/values?key=${encodeURIComponent(key)}&from=${FROM}&to=${TO}&limit=1000`,
					),
				],
				[
					"an is_set filter",
					await trend({ filters: [{ type: "event", key, operator: "is_set" }] }),
				],
				["a series' math", await trend({}, { event: null, math: "sum", math_property: key })],
			] as const;
			if (Object.hasOwn(COLUMN_PROPERTIES, key)) {
				for (const [what, reply] of asked) {
					expect(reply.status, `${key}: ${what}`).toBe(400);
					expect(reply.body, `${key}: ${what}`).toMatchObject({ code: "invalid_value" });
					expect(String(reply.body.detail), `${key}: ${what}`).toMatch(/POST \/v0\/sql/);
				}
				continue;
			}
			for (const [what, reply] of asked)
				expect(reply.status, `${key}: ${what}: ${JSON.stringify(reply.body)}`).toBe(200);
			const [breakdown, values, isSet, math] = asked.map(([, reply]) => reply.body) as [
				Json,
				Json,
				Json,
				Json,
			];
			expect(
				tally(
					(
						breakdown.results as { series: Array<{ breakdown: unknown[]; total: number }> }
					).series.map((s) => [s.breakdown?.[0], s.total]),
				),
				`${key}: a breakdown`,
			).toEqual(tally(counted.map(asABreakdown)));
			expect(
				tally(
					(values.values as Array<{ value: unknown; count: number }>).map((v) => [
						v.value,
						v.count,
					]),
				),
				`${key}: property values`,
			).toEqual(reference);
			const [[set]] = (await sql(`SELECT count(*) FROM events WHERE ${path} IS NOT NULL`)) as [
				[number],
			];
			expect(total(isSet as Json), `${key}: an is_set filter`).toBe(Number(set));
			const [[sum]] = (await sql(
				`SELECT coalesce(sum(try_cast(${path} AS DOUBLE)), 0) FROM events`,
			)) as [[number]];
			expect(total(math as Json), `${key}: a series' math`).toBeCloseTo(Number(sum), 6);
			// An exact filter on its commonest value, as SQL's text has it.
			const commonest = counted
				.filter(([value]) => value !== null)
				.sort((a, b) => Number(b[1]) - Number(a[1]))[0];
			if (commonest) {
				const exact = await trend({
					filters: [{ type: "event", key, operator: "exact", value: [String(commonest[0])] }],
				});
				expect(exact.status, `${key}: an exact filter: ${JSON.stringify(exact.body)}`).toBe(200);
				expect(total(exact.body), `${key}: an exact filter`).toBe(Number(commonest[1]));
			}
		}
	});

	it("reads each person property as SQL does: as of the event, and as the person is now", async () => {
		for (const key of ["email", "toString", "constructor", MISSING]) {
			const path = `person.properties[${quoted(key)}]`;
			const counted = (await sql(
				`SELECT ${path} AS v, count(*) AS n FROM events GROUP BY v`,
			)) as Array<[unknown, unknown]>;
			const reference = tally(counted);
			const breakdown = await trend({
				person_properties: "at_event",
				breakdowns: [{ type: "person", property: key }],
				breakdown_limit: 1000,
			});
			expect(breakdown.status, `${key}: ${JSON.stringify(breakdown.body)}`).toBe(200);
			expect(
				tally(
					(
						breakdown.body.results as { series: Array<{ breakdown: unknown[]; total: number }> }
					).series.map((s) => [s.breakdown?.[0], s.total]),
				),
				`${key}: a breakdown`,
			).toEqual(tally(counted.map(asABreakdown)));
			const listed = await call("POST", "/v0/query", {
				kind: "events",
				window: WINDOW,
				columns: ["uuid", path],
				limit: 1000,
			});
			expect(listed.status, key).toBe(200);
			const listedValues = tally(
				(listed.body.results as { rows: unknown[][] }).rows.map(([, v]) => [v, 1]),
			);
			expect(listedValues, `${key}: the list`).toEqual(reference);
			const now = tally(
				(await sql(
					`SELECT properties[${quoted(key)}] AS v, count(*) AS n FROM persons GROUP BY v`,
				)) as Array<[unknown, unknown]>,
			);
			const values = await call(
				"GET",
				`/v0/properties/values?key=${encodeURIComponent(key)}&type=person&limit=1000`,
			);
			expect(values.status, `${key}: ${JSON.stringify(values.body)}`).toBe(200);
			expect(
				tally(
					(values.body.values as Array<{ value: unknown; count: number }>).map((v) => [
						v.value,
						v.count,
					]),
				),
				`${key}: property values, as people are now`,
			).toEqual(now);
		}
	});

	/** SQL's join of each event to the company it is in, as the group is now. */
	const companies = `events e LEFT JOIN groups g ON g.type = 'company' AND g.key = e.properties.$groups.company`;

	it("reads each group property as SQL does, as the group is now, in a breakdown and a filter", async () => {
		for (const key of ["industry", "toString", "seats", "a.b", "$group_key", MISSING]) {
			const value = key === "$group_key" ? "g.key" : `g.properties[${quoted(key)}]`;
			const counted = (await sql(
				`SELECT ${value} AS v, count(*) AS n FROM ${companies} GROUP BY v`,
			)) as Array<[unknown, unknown]>;
			const group = { type: "group", group_type_index: 0 } as const;
			const breakdown = await trend({
				breakdowns: [{ ...group, property: key }],
				breakdown_limit: 1000,
			});
			expect(breakdown.status, `${key}: ${JSON.stringify(breakdown.body)}`).toBe(200);
			expect(
				tally(
					(
						breakdown.body.results as { series: Array<{ breakdown: unknown[]; total: number }> }
					).series.map((s) => [s.breakdown?.[0], s.total]),
				),
				`${key}: a breakdown`,
			).toEqual(tally(counted.map(asABreakdown)));
			const isSet = await trend({ filters: [{ ...group, key, operator: "is_set" }] });
			expect(isSet.status, `${key}: ${JSON.stringify(isSet.body)}`).toBe(200);
			const [[set]] = (await sql(
				`SELECT count(*) FROM ${companies} WHERE ${value} IS NOT NULL`,
			)) as [[number]];
			expect(total(isSet.body), `${key}: an is_set filter`).toBe(Number(set));
			const commonest = counted
				.filter(([v]) => v !== null)
				.sort((a, b) => Number(b[1]) - Number(a[1]))[0];
			if (commonest) {
				const exact = await trend({
					filters: [{ ...group, key, operator: "exact", value: [String(commonest[0])] }],
				});
				expect(total(exact.body), `${key}: an exact filter`).toBe(Number(commonest[1]));
			}
		}
	});

	it("lists each group property, and counts its values, as SQL reads the groups now", async () => {
		const listed = await call("GET", "/v0/properties?type=group&group_type_index=0&limit=1000");
		expect(listed.status, JSON.stringify(listed.body)).toBe(200);
		// Each company's latest version, as SQL's `groups` holds it.
		const latest = new Map<string, Record<string, unknown>>();
		for (const group of [...GROUPS].sort((a, b) => a.version - b.version)) {
			latest.set(group.group_key, JSON.parse(group.properties) as Record<string, unknown>);
		}
		const keys = [
			...new Set([...latest.values()].flatMap((properties) => Object.keys(properties))),
		];
		expect((listed.body.properties as Array<{ name: string }>).map((p) => p.name).sort()).toEqual(
			[...keys].sort(),
		);
		for (const key of [...keys, MISSING]) {
			const counted = (await sql(
				`SELECT properties[${quoted(key)}] AS v, count(*) AS n FROM groups WHERE type = 'company' GROUP BY v`,
			)) as Array<[unknown, unknown]>;
			const values = await call(
				"GET",
				`/v0/properties/values?type=group&group_type_index=0&key=${encodeURIComponent(key)}&limit=1000`,
			);
			expect(values.status, `${key}: ${JSON.stringify(values.body)}`).toBe(200);
			expect(
				tally(
					(values.body.values as Array<{ value: unknown; count: number }>).map((v) => [
						v.value,
						v.count,
					]),
				),
				key,
			).toEqual(tally(counted));
		}
	});

	it("takes a series' own filters as PostHog's `properties` too, alone or beside `filters`, as SQL counts them", async () => {
		const chrome = { type: "event", key: "$browser", operator: "exact", value: "Chrome" };
		const placed = { type: "event", key: "$geoip_country_code", operator: "is_set" };
		const counted = (await sql(
			"SELECT count(*) FROM events WHERE browser = 'Chrome' AND country IS NOT NULL",
		)) as Array<[unknown]>;
		const expected = Number(counted[0]?.[0]);
		expect(expected).toBeGreaterThan(0);
		for (const series of [
			{ event: null, filters: [chrome, placed] },
			{ event: null, properties: [chrome, placed] },
			{ event: null, filters: [chrome], properties: [placed] },
		]) {
			const asked = await trend({}, series);
			expect(asked.status, JSON.stringify(asked.body)).toBe(200);
			expect(total(asked.body), JSON.stringify(series)).toBe(expected);
		}
	});

	it("counts groups in place of people as SQL counts the companies the events name", async () => {
		const [[groups]] = (await sql(
			`SELECT count(DISTINCT e.properties.$groups.company) FROM events e WHERE e.properties.$groups.company <> ''`,
		)) as [[number]];
		expect(Number(groups)).toBe(2);
		for (const math of ["unique_group", "dau"]) {
			const asked = await trend({}, { event: null, math, math_group_type_index: 0 });
			expect(asked.status, JSON.stringify(asked.body)).toBe(200);
			expect(total(asked.body), math).toBe(Number(groups));
		}
		// Stickiness: the hours each company was active in.
		const sticky = await call("POST", "/v0/query", {
			kind: "stickiness",
			window: WINDOW,
			interval: "hour",
			series: [{ event: null, math: "unique_group", math_group_type_index: 0 }],
		});
		expect(sticky.status, JSON.stringify(sticky.body)).toBe(200);
		const hours = (await sql(
			`SELECT n, count(*) FROM (
				SELECT e.properties.$groups.company AS company, count(DISTINCT date_trunc('hour', timestamp)) AS n
				FROM events e WHERE e.properties.$groups.company <> '' GROUP BY company) t GROUP BY n`,
		)) as Array<[unknown, unknown]>;
		const results = sticky.body.results as {
			intervals: number[];
			series: Array<{ values: number[] }>;
		};
		expect(results.series[0]?.values).toEqual(
			results.intervals.map((n) => Number(hours.find(([k]) => Number(k) === n)?.[1] ?? 0)),
		);
		// A funnel's entrants, and lifecycle's actives, are the companies that clicked.
		const [[clicked]] = (await sql(
			`SELECT count(DISTINCT e.properties.$groups.company) FROM events e
			 WHERE e.event = 'click' AND e.properties.$groups.company <> ''`,
		)) as [[number]];
		const funnel = await call("POST", "/v0/query", {
			kind: "funnel",
			window: WINDOW,
			steps: [{ event: "click" }, { event: "signup" }],
			aggregation_group_type_index: 0,
		});
		expect(funnel.status, JSON.stringify(funnel.body)).toBe(200);
		expect((funnel.body.results as { steps: Array<{ persons: number }> }).steps[0]?.persons).toBe(
			Number(clicked),
		);
		const lifecycle = await call("POST", "/v0/query", {
			kind: "lifecycle",
			window: WINDOW,
			interval: "hour",
			series: [{ event: "click" }],
			aggregation_group_type_index: 0,
		});
		expect(lifecycle.status, JSON.stringify(lifecycle.body)).toBe(200);
		const active = (await sql(
			`SELECT date_trunc('hour', timestamp) AS hour, count(DISTINCT e.properties.$groups.company)
			 FROM events e WHERE e.event = 'click' AND e.properties.$groups.company <> '' GROUP BY hour ORDER BY hour`,
		)) as Array<[unknown, unknown]>;
		const of = (status: string) =>
			(
				lifecycle.body.results as { series: Array<{ status: string; values: number[] }> }
			).series.find((series) => series.status === status)?.values ?? [];
		expect(
			active.map(
				(_, i) => (of("new")[i] ?? 0) + (of("returning")[i] ?? 0) + (of("resurrecting")[i] ?? 0),
			),
		).toEqual(active.map(([, n]) => Number(n)));
	});
});
