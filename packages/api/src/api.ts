/**
 * The API: every path under `/v0`, on the deployment's Worker. API.md.
 *
 * ## Off until switched on
 *
 * Without the `ADMIN_TOKEN` secret there is no token that could be issued or
 * checked, so every path but the OpenAPI document answers `not_configured`,
 * saying how to switch it on. Issued tokens need the `TOKENS` Durable Object;
 * questions need R2 SQL. `GET /v0` says which of those a deployment has.
 *
 * ## Routed by a table
 *
 * `operations.ts` lists every operation: method, path and what it needs. The
 * router authenticates first, then checks the scope the operation declares,
 * then calls its handler here; no handler checks a scope itself. An operation
 * whose scope depends on what is asked (`/v0/query`, a property's values)
 * reads that first and names the scope, which must be one its operation
 * lists. The OpenAPI document's `security` is built from the same table.
 *
 * ## No CORS
 *
 * A token that reads events belongs on a server, not in a page, so nothing
 * here answers a preflight. A browser dashboard talks to its own server.
 */

import {
	AnswerError,
	type BuildOptions,
	type Coverage,
	type RevenueReads,
	type DerivedTable,
	epochCache,
	firstEventPlan,
	knownZone,
	type LateIndex,
	liveArrivalsQuery,
	type QueryCache,
	type QueryEngine,
	R2SqlEngine,
	readLiveArrivals,
	type Scan,
	type SqlView,
	type TableFiles,
	type TimeWindow,
	UTC,
	type WeekStart,
	Zone,
} from "@plovent/query";
import {
	type ActivityNote,
	agentCallsSettingsOf,
	type ChangeRequest,
	cohortTallyKeys,
	type CohortWritten,
	countedSiteHosts,
	currentTallies,
	definitionsFeed,
	definitionsOf,
	encodePreviewKey,
	CATALOGUE_BYTES,
	EXCEPTIONS_UNSEEN,
	localFeed,
	type FlagStore,
	forgetDefinitions,
	GLOBAL_HOLDOUT_SETTING,
	globalHoldoutSettingsOf,
	guardrailSettingsOf,
	legacyFeed,
	type Listed,
	MEMBERS_PER_CALL,
	previewKeyFor,
	type Refusal,
	roundsOf,
	type StoredCohort,
	type StoredFeature,
	type StoredFlag,
	type StoredWebExperiment,
	surveyFlagIds,
	truthy,
	webExperimentJson,
	webExperimentStatus,
	withActions,
	type Written,
	carriesLinks,
	cookielessOf,
	isRunning,
} from "@plovent/flags";
import {
	actingStrictCountries,
	type CookielessStore,
	carryKeyFor,
	consentRuleOf,
	DEFAULT_COOKIELESS_MODE,
	encodeCarryKey,
	projectSaltsFor,
} from "@plovent/cookieless/portable";
import type { InternalEvent } from "@plovent/destinations";
import {
	type IssueStore,
	pendingTranslator,
	r2Symbols,
	type RuleKind,
	SymbolCaches,
} from "@plovent/error-tracking";
import type { BackfillReads } from "@plovent/evaluations";
import { type EvaluationUnitReads, evaluationUnitReads } from "./evaluationunits.ts";
import { EXTERNAL_COPIES, externalCopiesOf } from "./externalcopies.ts";
import * as v from "valibot";
import { authenticate, type Caller, forgetCached, isLimited, need } from "./auth.ts";
import {
	fingerprintJson,
	issueIdOf,
	issueJson,
	issuesOf,
	noIssue,
	noRule,
	pastLimit,
	ruleIdOf,
	ruleJson,
	ruleTree,
} from "./errortracking.ts";
import {
	type CloudflareDeps,
	cloudflareOccurrenceJson,
	cloudflareTracesUrl,
	cloudflareWebhookUrl,
	deleteCloudflareConnection,
	getCloudflareConnection,
	listCloudflareOccurrences,
	rayTerm,
	receiveCloudflareDelivery,
	serverOccurrences,
	setCloudflareConnection,
} from "./cloudflareissues.ts";
import {
	diagnosisConfigJson,
	diagnosisJson,
	diagnosisRefused,
	readDiagnosisConfigChange,
} from "./issuediagnosis.ts";
import {
	CLOUDFLARE_OBSERVABILITY,
	issuesAnswered,
	readSpikeConfigChange,
	readThresholdConfigChange,
	reopenedByPerson,
	spikeConfigJson,
	driftAnswer,
	incidentsAnswer,
	spikeEventsAnswer,
	thresholdConfigJson,
} from "./issuelifecycle.ts";
import {
	createErrorDestination,
	deleteErrorDestination,
	type ErrorDestinationsContext,
	listErrorDestinations,
	testErrorDestination,
	updateErrorDestination,
} from "./errordestinations.ts";
import {
	ApiError,
	catalogBusy,
	conflict,
	invalid,
	json,
	methodNotAllowed,
	missingScope,
	notConfigured,
	notFound,
	tooLarge,
	unauthorized,
} from "./errors.ts";
import { type Operation, type Operations, operationsAt } from "./operations.ts";
import {
	eventDefinition,
	listEvents,
	listProperties,
	propertyDefinition,
	propertyValues,
	valuesType,
	type WrittenDefinitions,
} from "./discovery.ts";
import {
	type DefinitionRecord,
	definitionChangedSince,
	forgetEventDefinition,
	forgetPropertyDefinition,
	ownerOf,
	restoreDefinition,
	writeEventDefinition,
	writePropertyDefinition,
	writtenDefinitions,
} from "./definitions.ts";
import { problemOf } from "./issues.ts";
import {
	agentAlertCaps,
	agentWritesOf,
	budgetFloor,
	budgetRaise,
	DESTINATION_REVIEW,
	foreignLinkHost,
	notMadeByAgents,
	quoted,
	SHARE_REVIEW,
	SKILL_REVIEW,
	SUPPRESSION_REVIEW,
	THRESHOLD_OFF_REVIEW,
} from "./agentpolicy.ts";
import * as agentWrites from "./agentwrites.ts";
import * as approvals from "./approvals.ts";
import * as ownerPolicy from "./ownerpolicy.ts";
import * as blastRadius from "./blastradius.ts";
import * as previews from "./previews.ts";
import * as slotLaunch from "./slotlaunch.ts";
import * as slots from "./slots.ts";
import * as slotRankings from "./slotrankings.ts";
import * as brand from "./brand.ts";
import * as graduation from "./graduation.ts";
import * as opportunitiesApi from "./opportunities.ts";
import * as findingsApi from "./findings.ts";
import * as routersApi from "./routers.ts";
import * as adRoutingApi from "./adrouting.ts";
import * as conversionsApi from "./conversions.ts";
import * as formsApi from "./forms.ts";
import * as linksApi from "./links.ts";
import { hostAllowed, linksSettingsChanged, linksSettingsOf } from "./linksettings.ts";
import * as seoCheck from "./seocheck.ts";
import { checkAgentReadiness } from "./agentreadiness.ts";
import * as globalHoldout from "./globalholdout.ts";
import * as guardrails from "./guardrails.ts";
import { openApi } from "./openapi.ts";
import {
	ask,
	type Answering,
	buildOf,
	engineError,
	MAX_CELLS,
	type Meter,
	questionScope,
	readQuestion,
	settingOf,
} from "./question.ts";
import {
	type AgentAlertCaps,
	type AgentCall,
	type AlertView,
	checkQuestionAt,
	type LibraryClient,
	type LiveFilters,
	type StoredLink,
	type Writer,
} from "@plovent/library";
import {
	dashboardAnswers,
	insightAnswerJson,
	laidQuestion,
	readInsightAnswer,
	type SqlAsked,
} from "./answers.ts";
import {
	copyTile,
	createDashboard,
	createInsightTile,
	createTextTile,
	dashboardAt,
	dashboardJson,
	deleteTile,
	listDashboards,
	moveTile,
	reorderTiles,
	tileJson,
	updateDashboard,
	updateTextTile,
} from "./dashboards.ts";
import { referenceCounts, referencesTo } from "./references.ts";
import {
	alertAt,
	type AlertDestinationsContext,
	createAlertDestination,
	listAlertDestinations,
	withDestinationTypes,
	deleteAlertDestinations,
	alertJson,
	type AlertsDeps,
	checkEstimateJson,
	admitTestDelivery,
	createAlert,
	deleteAlert,
	listAlerts,
	type Priced,
	pricedAtWrite,
	questionOfWrite,
	readAlertChange,
	readNewAlert,
	readSimulation,
	savedQuestionScope,
	simulateAlert,
	testAlertDelivery,
	updateAlert,
	withAlertsSwept,
} from "./alerts.ts";
import {
	createLiveAlert,
	deleteLiveAlert,
	isLiveRequest,
	LIVE_ALERT_SCOPE,
	listedLiveAlerts,
	liveAlertJson,
	liveReadingAt,
	readLiveChange,
	readNewLiveAlert,
	updateLiveAlert,
	visibleLiveAlert,
} from "./livealerts.ts";
import {
	createSubscription,
	listSubscriptions,
	readNewSubscription,
	readSubscriptionChange,
	subscriptionAt,
	subscriptionDeliveries,
	subscriptionDeliveryAt,
	type SubscriptionsContext,
	type SubscriptionsDeps,
	testSubscriptionDelivery,
	updateSubscription,
	withSubscriptionsSwept,
} from "./subscriptions.ts";
import {
	createInsight,
	currentQuestion,
	insightAt,
	insightJson,
	listInsights,
	type SqlReader,
	updateInsight,
} from "./savedinsights.ts";
import {
	annotationAt,
	annotationJson,
	createAnnotation,
	listAnnotations,
	updateAnnotation,
} from "./annotations.ts";
import {
	createNotebook,
	listNotebooks,
	MAX_NOTEBOOK_BODY_BYTES,
	notebookAt,
	notebookJson,
	notebookRevision,
	notebookRevisions,
	readNotebookBody,
	updateNotebook,
} from "./notebooks.ts";
import { nulFreeEngine } from "./nul.ts";
import {
	createPlaylist,
	listPlaylists,
	NO_RECORDINGS,
	pinRecording,
	pinRecordings,
	playlistAt,
	playlistJson,
	playlistQuestion,
	syntheticCount,
	unpinRecording,
	unpinRecordings,
	updatePlaylist,
} from "./playlists.ts";
import {
	createEndpoint,
	endpointAt,
	endpointDocument,
	type EndpointCache,
	endpointJson,
	endpointLogs,
	endpointScope,
	endpointUsage,
	endpointVersions,
	forgetEndpoint,
	listEndpoints,
	runEndpoint,
	runInputOf,
	updateEndpoint,
	versionJson,
	type RunDeps,
	type WriteContext,
} from "./endpoints.ts";
import {
	archiveSkill,
	createSkill,
	createSkillFile,
	deleteSkillFile,
	duplicateSkill,
	listSkills,
	publishSkill,
	renameSkill,
	renameSkillFile,
	type SkillsContext,
	skillAt,
	skillFile,
	skillsMaxBytes,
	skillVersions,
} from "./skills.ts";
import * as promptsApi from "./prompts.ts";
import * as sharing from "./sharing.ts";
import * as agents from "./agents.ts";
import * as principals from "./principals.ts";
import { mayRecordFullAccess, noteBody, recordApiCall, type RouteSeen } from "./apicalls.ts";
import { actionFieldsOf, actionIdsIn, actionJson, listedActions, loadActions } from "./actions.ts";
import { cohortIdsIn, loadCohorts } from "./cohorts.ts";
import { groupTypesOf, namesGroupTypes } from "./groups.ts";
import { checkBehaviour, readFilters } from "./filters.ts";
import { flagJson } from "./flagjson.ts";
import { askActors, askEvents, askPersons, askRecordings } from "./lists.ts";
import * as variantViews from "./variantviews.ts";
import { askAiSessions, askAiTrace, askAiTraces, askAiUsers } from "./aitraces.ts";
import { askAiEvaluationRuns, askAiEvaluationSummary } from "./aievaluations.ts";
import {
	getRecording,
	issueRecordings,
	recordingCloudflare,
	type Recordings,
	recordingSnapshots,
	removeRecording,
} from "./recordings.ts";
import { recordingTimeline } from "./timeline.ts";
import { owedJson, type People, personJson } from "./people.ts";
import {
	CohortChange,
	CohortPersonsRequest,
	ActionChange,
	ActionRequest,
	CohortRequest,
	ErasureRequest,
	Events,
	type EventsQuestion,
	type ExperimentQuestion,
	Export,
	FlagChange,
	PathsFunnel,
	type QuestionInput,
	FlagRequest,
	GroupTypesRequest,
	PAGE,
	ProjectSettingsRequest,
	BudgetRequest,
	ArchivedResponseRequest,
	FeatureChange,
	FeatureRequest,
	Sql,
	SurveyChange,
	SurveyRequest,
	TokenRequest,
	WebExperimentChange,
	WebExperimentRequest,
	GroupingRuleChange,
	GroupingRuleRequest,
	IssueBulk,
	IssueChange,
	IssueMerge,
	IssueSplit,
	RuleReorder,
	SeverityRuleChange,
	SeverityRuleRequest,
	SuppressionRuleChange,
	SuppressionRuleRequest,
	type TrendQuestion,
} from "./schema.ts";
import {
	globalSurveyStats,
	listedSurveys,
	noSurvey,
	questionLabels,
	responsesCount,
	responseUuidOf,
	type SurveyContext,
	surveyContextOf,
	surveyFieldsOf,
	surveyJson,
	surveyResponses,
	surveyStats,
	type SurveyTickReport,
	surveyTick,
	uuidOf,
} from "./surveys.ts";
import {
	NO_PRIVACY_FACTS,
	noticeHtml,
	noticeMarkdown,
	type PrivacyFacts,
	privacyNotice,
} from "./privacy.ts";
import {
	attributionSettingsOf,
	changesReplay,
	checkSettings,
	defaultsTestAccounts,
	filtersTestAccounts,
	budgetSetOf,
	type ProjectSettings,
	readsSettings,
	refuseRevenueSettings,
	settingsOf,
	withReplayKept,
	withRevenueKept,
} from "./settings.ts";
import {
	convertsRevenue,
	type EventsAsked,
	ratesFor,
	readsRevenue,
	revenueGroupIndexes,
	revenueReads,
	sqlViews,
	type ViewsAsked,
} from "./revenue.ts";
import {
	askSql,
	readSqlDefinition,
	runSqlDefinition,
	type SqlDefinition,
	type SqlProbe,
	sqlClock,
	sqlDefaults,
} from "./sql.ts";
import {
	type DestinationsDeps,
	hogFunctionAt,
	hogFunctionLogs,
	hogFunctionMetrics,
	hogFunctionMetricsTotals,
	hogFunctionOut,
	invokeHogFunction,
	leavesOutTestAccounts,
	listHogFunctions,
	listTemplates,
	MAX_HOG_FUNCTION_BODY_BYTES,
	namesAction,
	refreshHogFunctions,
	templateAt,
	writeHogFunction,
} from "./hogfunctions.ts";
import { MAX_CONVERSION_TEST_BYTES, testHogFunctionConversion } from "./adconversions.ts";
import {
	adPartnerTemplatesOf,
	FLOOR_BUDGET,
	offers,
	parkedOf,
	type Product,
	uuidT,
} from "@plovent/schema";
import { kindProduct, parked, pathProduct, refuseParked } from "./products.ts";
import {
	backfillAt,
	type BatchExportsDeps,
	batchExportLogs,
	cancelBackfill,
	cancelRun,
	createBackfill,
	createIntegration,
	deleteIntegration,
	exportAt,
	exportOut,
	integrationAt,
	listBackfills,
	listBatchExports,
	listIntegrations,
	listRuns,
	pauseBatchExport,
	retryRun,
	runAt,
	unpauseBatchExport,
	writeBatchExport,
} from "./batchexports.ts";
import { backfillJson, integrationJson, runJson } from "@plovent/batch-exports";
import * as warehouse from "./warehouse.ts";
import * as views from "./views.ts";
import { CHECK_INCREMENTAL_MAX_QUERY_LENGTH } from "./view-incremental.ts";
import * as webhooks from "./webhooks.ts";
import * as experimentsApi from "./savedexperiments.ts";
import * as proposals from "./proposals.ts";
import * as slotAssets from "./slotassets.ts";
import * as slotEdits from "./slotedits.ts";
import * as pagesApi from "./pages.ts";
import * as slotGates from "./slotgates.ts";
import type { SlotRenders } from "./slotrenders.ts";
import * as estimates from "./experimentestimate.ts";
import { askEligible } from "./experiments.ts";
import { journeySegmentFunnel } from "./journeys.ts";
import { askExport, getExport } from "./exports.ts";
import type { ModelPlanner } from "@plovent/warehouse";
import { type IndexNowState, isIndexNowKey, newIndexNowKey } from "@plovent/warehouse/audit";
import {
	accessOf,
	beyond,
	expandScopes,
	type Grant,
	grants,
	PROXY_ISSUER_SCOPE,
	PROXY_SCOPE,
	RELEASES,
	CONVERSIONS,
	type Scope,
	FORM_SUBMISSIONS,
} from "./scopes.ts";
import { type Clock, instantOf, iso, readTime } from "./time.ts";
import { sqlSchema } from "./virtual.ts";
import * as symbols from "./symbolsets.ts";
import { hasParser, type WarehouseTableRef } from "@plovent/sql";
import {
	DEFAULT_TOKEN_LIFETIME_MS,
	EVERY_PROJECT,
	hashOf,
	hourOf,
	isProxySecret,
	maskOf,
	newSecret,
	newTokenId,
	objectTokenStore,
	PROXY_SECRET_PREFIX,
	type TokenDO,
	type TokenRecord,
	type TokenStore,
} from "./tokens.ts";
import {
	type ApiProject,
	namedProject,
	namesOf,
	ownProjects,
	type ProjectList,
	projectByToken,
	projectEnv,
	projectFor,
	projectJson,
	reaches,
	wrongProject,
} from "./projects.ts";
import type { EvaluationRoute, EvaluationsDeps } from "./evaluationroutes.ts";
import { type Health, healthJson } from "./health.ts";
import { type CrawlerDeps, crawlerReaderOf, type Fetcher } from "./crawlers.ts";
import { type AiBotsExtras, askWebAiBots } from "./aibots.ts";
import * as adsApi from "./ads.ts";
import * as aiVisibilityApi from "./aivisibility.ts";
import * as bingApi from "./bingwebmaster.ts";
import { askBingPerformance } from "./bingperformance.ts";
import * as searchConsoleApi from "./searchconsole.ts";
import * as siteAuditApi from "./siteaudit.ts";
import * as indexNowApi from "./indexnow.ts";
import {
	agentRequestsReaderOf,
	crawlsReaderOf,
	servedReaderOf,
	type TurnstileRead,
	turnstileReaderOf,
	vitalsReaderOf,
} from "./account-analytics.ts";
import { askWebServed } from "./webserved.ts";
import { askCrawls } from "./crawls.ts";
import { askSearchOpportunities, askSearchPerformance } from "./searchperformance.ts";
import { askWebVitals } from "./webvitals.ts";
import * as evaluationsApi from "./evaluations.ts";
import * as evaluationBackfillsApi from "./evaluationbackfills.ts";
import * as providerKeysApi from "./providerkeys.ts";
import * as scoreDefinitionsApi from "./scoredefinitions.ts";

export interface ApiEnv {
	/** Switches the API on: every scope, and the token that issues the rest. */
	ADMIN_TOKEN?: string;
	/** Issued tokens. Without it, only `ADMIN_TOKEN` works. */
	TOKENS?: DurableObjectNamespace<TokenDO>;
	PROJECT_ID?: string;
	/** The project's token, which SDKs send `/flags/definitions` as `?token=`. */
	PROJECT_TOKEN?: string;
	/** `sunday`, PostHog's default, or `monday`. */
	WEEK_START?: string;
	/**
	 * The project's time zone, an IANA name: where a question's periods and
	 * dates are cut unless it names its own. UTC when unset. Nothing stored
	 * depends on it, so changing it changes no data.
	 */
	PROJECT_TIMEZONE?: string;
	/** The most one question may read, in bytes. 10 GB when unset. */
	QUERY_MAX_BYTES?: string | number;
	/**
	 * The most one token's questions may read in an hour, in bytes: 20 GB when
	 * unset, PostHog's for a personal API key. Kept only with `TOKENS`.
	 */
	TOKEN_HOURLY_BYTES?: string | number;
	R2_SQL_ACCOUNT_ID?: string;
	R2_SQL_BUCKET?: string;
	R2_SQL_TOKEN?: string;
	/**
	 * A Cloudflare API token with Account Analytics Read, and Analytics Read
	 * on the zones `web_ai_bots` reads (§5.49): the deployment's analytics
	 * token. Without it, that question answers the site's side alone.
	 */
	ACCOUNT_ANALYTICS_TOKEN?: string;
	/**
	 * The ids of the project's Cloudflare zones, comma-separated, and the
	 * hosts of them its site is, if not all: a project's `cloudflare_zones`
	 * and `cloudflare_hosts` in `PROJECTS`, these where none are listed
	 * (`projectEnv`). What `web_ai_bots` reads Cloudflare's requests of (§5.49).
	 */
	CLOUDFLARE_ZONES?: string;
	CLOUDFLARE_HOSTS?: string;
	/** Fraction of settled cache hits to check against R2 SQL. Default 0. */
	QUERY_CACHE_VERIFY_FRACTION?: string | number;
	/** The deployment's public origin, which destinations' globals link to. */
	PUBLIC_URL?: string;
	/** The most a project's skills' distinct bodies and files may hold, in bytes: 1 GiB unless set (§5.44). */
	SKILLS_MAX_BYTES?: string | number;
	/** `off`: no agent writes flags or experiments anywhere in the deployment (§5.45). */
	AGENT_WRITES?: string;
	/** Views a minute of one share link in each location: 1,200 unless set; false for none (§5.47). */
	SHARE_RATE_LIMIT?: string | number | boolean;
	/** Views a minute of share links from one client address in each location: 120 unless set; false for none. */
	SHARE_CLIENT_RATE_LIMIT?: string | number | boolean;
	/** What one share link's questions may read an hour, in bytes: a token's hour, `TOKEN_HOURLY_BYTES`, unless set. Kept only with `TOKENS`. */
	SHARE_HOURLY_BYTES?: string | number;
}

/** What `GET /v0` says of a project's public ingest's limits (§3.10, §4.1); null for none held. */
export interface IngestLimitsFacts {
	/** Events it stores a UTC day; null for no quota. */
	daily_event_quota: number | null;
	/** What it has taken today, sampled-out visitors' events among them, as the deployment has counted it; null where nothing counts. */
	events_today: number | null;
	/** The bytes of rows it stores a UTC day, held beside its events; null for no quota, absent where the deployment says none. */
	daily_byte_quota?: number | null;
	/** What its stored events have taken as rows today, in bytes; null where nothing counts. */
	bytes_today?: number | null;
	/** What its events may cost a month before its owner is told, in US dollars; null for none. */
	monthly_budget: number | null;
	/** One visitor in how many it keeps today, past its budget: 1 for all; null where nothing counts. */
	sample: number | null;
	/** Its month so far against it, as the deployment has counted it; null where nothing counts. */
	month: {
		month: string;
		events: number;
		spent: number;
		costs: { events: number; recordings: number; evaluations: number };
		projected: number | null;
	} | null;
	/** Requests a minute it takes in each location, and from each client address; null for none. */
	rate_limit: number | null;
	client_rate_limit: number | null;
	/** The most events one request may carry. */
	max_batch_events: number;
}

/** What capture did with one event for being a bot's, or over a rate limit (§4.9). */
export type BotVerdictFact = "dropped" | "marked" | "refused";

/**
 * What `GET /v0/bots` reads of a project (§4.9): its bot filter, and the
 * audit its usage object keeps of what capture left out, marked or refused.
 */
export interface BotFacts {
	/** What capture does with a bot's events: `drop`, `mark` or `off`. */
	bot_filter: "drop" | "mark" | "off";
	/** The first UTC day the audit keeps, `YYYY-MM-DD`. */
	since: string;
	/** The UTC days read, `YYYY-MM-DD`, both included: the range asked, within those kept. */
	from?: string;
	to?: string;
	/** The project's daily event quota as it stands, null for none; absent where unread. */
	daily_event_quota?: number | null;
	/** Each day's events by verdict and reason, the oldest day first. */
	days: Array<{ day: string; verdict: BotVerdictFact; reason: string; events: number }>;
	/**
	 * Each day's events by verdict and bot: its name, else its first reason;
	 * null for the rest past the day's first 50. Absent before names were counted.
	 */
	names?: Array<{
		day: string;
		verdict: BotVerdictFact;
		name: string | null;
		reason: string;
		events: number;
	}>;
	/**
	 * Each day's events by verdict and network, its ASN and organisation
	 * null where unknown; `other` for the rest past the day's first 50.
	 */
	networks?: Array<{
		day: string;
		verdict: BotVerdictFact;
		asn: number | null;
		as_organization: string | null;
		other: boolean;
		events: number;
	}>;
	/** Each day's events taken: stored, sampled out and left out as bots'. */
	taken?: Array<{ day: string; events: number }>;
	/** The newest few of each verdict and reason, newest first. */
	samples: Array<{
		/** When capture took it, epoch ms. */
		at: number;
		verdict: BotVerdictFact;
		reasons: string[];
		event: string | null;
		lib: string | null;
		user_agent: string | null;
		host: string | null;
		country: string | null;
		asn: number | null;
		as_organization: string | null;
		cloudflare_score: number | null;
	}>;
}

export interface ApiOptions {
	/** In place of R2 SQL, for tests. */
	engine?: QueryEngine;
	/** Where answers are kept. */
	cache?: QueryCache;
	/**
	 * The project's erasure epoch (§3.8), which every answer kept is keyed by
	 * beside its question: in `cache`, and an endpoint's in `endpointCache`.
	 * It moves when an erasure hides its person, and nothing kept before is
	 * read again. Null where it cannot be read: the question is asked afresh
	 * and its answer not kept. A deployment that keeps answers and erases
	 * people gives it; without it they are keyed by their question alone.
	 */
	erasureEpoch?: () => Promise<string | null>;
	/** The location's cache, for verified tokens. */
	tokenCache?: Cache;
	/** In place of the `TOKENS` object, for tests. */
	tokens?: TokenStore;
	waitUntil?: (promise: Promise<unknown>) => void;
	now?: () => number;
	random?: () => number;
	/** Whether reconciliation vouches for the rollup over a window. */
	rollup_covers?: (window: TimeWindow, table?: DerivedTable) => Promise<Coverage>;
	/** Where windows' events arrived after their lag: the late index. */
	late_index?: LateIndex;
	/** A table's live files, from its manifests, for pricing a question: a synced one's too (§5.27). */
	tableFiles?: (table: Scan["table"]) => Promise<TableFiles>;
	/** The person objects, and erasure: `/v0/persons` and `/v0/erasures`. */
	people?: People;
	/**
	 * The project's public ingest's limits, and its day so far (§3.10), which
	 * `GET /v0` reports, where the deployment holds them.
	 */
	ingest?: () => Promise<IngestLimitsFacts>;
	/**
	 * The project's bot filter and its audit (§4.9), which `GET /v0/bots`
	 * answers, where the deployment keeps one: of the UTC days asked, both
	 * included, else every day kept, held to those kept.
	 */
	bots?: (range: { from?: string; to?: string }) => Promise<BotFacts>;
	/**
	 * The project's monthly budget as the deployment's configuration sets
	 * it, in US dollars, null for none: what `PATCH /v0/project/budget`'s
	 * own replaces (§3.10). Absent where the deployment keeps no budgets.
	 */
	monthlyBudget?: number | null;
	/** In place of R2 SQL's catalog and dialect, for lists, for tests. */
	build?: Pick<BuildOptions, "catalog" | "dialect">;
	/**
	 * The caller, authenticated already by what is in front: the MCP endpoint,
	 * for a person who signed in with OAuth. The request's own credentials
	 * are then not read. Only an in-process call can set it.
	 */
	caller?: Caller;
	/**
	 * How the request came, where it came through MCP: the tool and the
	 * client, kept with what it writes (§5.45). Only an in-process call can
	 * set it.
	 */
	via?: agentWrites.Via;
	/**
	 * Where a REST request by a limited credential is recorded, as tool calls
	 * are (§5.48): its operation, outcome, time and size, never a value. The
	 * deployment hands it only for a request from outside, never one through
	 * a service binding; and a call made with `caller` or `via`, in-process,
	 * is never recorded here. Without it, none is.
	 */
	agentCalls?: (project: string, call: AgentCall) => void;
	/**
	 * Where a person approves a change request (§5.45): the auth Worker's
	 * page, where the deployment has one. Without it, a request is approved
	 * with its route alone.
	 */
	approvalPage?: (id: number, project: string) => string;
	/**
	 * The app's origin (§5.67): the one origin an editor's session lets frame
	 * the site's page, the auth Worker's. Without it, the props editor opens
	 * no session.
	 */
	editorOrigin?: string;
	/**
	 * Where a person watches a recording (§5.8): the auth Worker's player,
	 * where the deployment has one (`recordingPageOf`). Without it,
	 * recordings name no `player_url`.
	 */
	recordingPage?: (session: string, project: string) => string;
	/** Where exports are written: an R2 bucket. Without it, `POST /v0/exports` is 404. */
	exports?: R2Bucket;
	/** The project's feature flags (FLAGS.md). Without them, `/v0/flags` is 404. */
	flags?: FlagStore;
	/** The project's error tracking issues and rules (§5.22). Without them, its resources are 501. */
	issues?: IssueStore;
	/** Where symbol sets' files are: R2. Without it, nothing can be uploaded or downloaded. */
	symbolSets?: R2Bucket;
	/** The location's cache, where `/flags` keeps a copy of the flags: dropped on a change. */
	flagsCache?: Cache;
	/**
	 * The deployment's carry key (`CookielessStore.carryKey`), where cookieless
	 * mode runs: the local flags feed gives each project its own, derived from
	 * it (§5.46). Without it, the feed carries none.
	 */
	carryKey?: () => Promise<Uint8Array>;
	/**
	 * The deployment's key each project's preview key is derived from
	 * (`previewKeyFor`): the one the carry keys are, which the deployment
	 * hands here too. Preview links are signed with the project's (§5.46),
	 * and the local flags feed carries it, so the site's Worker checks them.
	 * Without it, no link is made and the feed carries none.
	 */
	previewKey?: () => Promise<Uint8Array>;
	/**
	 * The deployment's daily salts, where cookieless mode runs: the local
	 * flags feed carries the project's own salts of the days, derived from
	 * them (`cookieless`, `projectSaltsFor`), so its site's Worker works out
	 * a cookieless visitor's id as `/flags` does, for their first page
	 * (§5.46). Never a day's salt itself, which keys every project's hash.
	 */
	cookielessSalts?: Pick<CookielessStore, "salt">;
	/** Session replay's blocks, rows and hiding (REPLAY.md §5). Without them, recordings are 404. */
	recordings?: Recordings;
	/** Destinations' health, logs and metrics, and their secrets' key (§5.25). Without them, hog functions are 501. */
	destinations?: DestinationsDeps;
	/** The project's batch exports object and the key their integrations are sealed with (§5.26). Without it, batch exports and integrations are 501. */
	batchExports?: BatchExportsDeps;
	/** Where saved experiments' backfills run: the `EXPERIMENT_POINTS` Workflow (§5.39). Without it, `features.experiment_points` is false. */
	experimentPoints?: experimentsApi.ExperimentPointsStarter;
	/** The project's imports object, the key sources' secrets are sealed with, and what checks and discovers a source (§5.27). Without it, imports answer `not_configured`, as batch exports do. */
	warehouse?: warehouse.WarehouseDeps;
	/** The project's library object: its insights and dashboards (§5.28). Without it, they answer `not_configured`. */
	library?: LibraryClient;
	/** What alerts need besides the library object: their checks run, and their test deliveries sent (§5.29). Without it, `features.alerts` is false. */
	alerts?: AlertsDeps;
	/**
	 * An internal event handed to the project's internal destinations: an
	 * issue a person reopened (§5.22). Without it, none is sent.
	 */
	internalEvents?: (project: string, event: InternalEvent) => Promise<unknown>;
	/**
	 * What the link to Cloudflare Workers Issues needs beside the issues
	 * object: `ENCRYPTION_KEY`'s box, Cloudflare's API, and the project's
	 * events recorded as its SDKs would send them (§5.22). Without it, a
	 * connection cannot be set, and deliveries answer `not_configured`.
	 */
	cloudflare?: CloudflareDeps;
	/**
	 * Where an issue's AI diagnosis runs: the `ISSUE_DIAGNOSES` Workflow, an
	 * instance started for the issue (§5.22). Without it, a diagnosis cannot
	 * be asked for, and none is written.
	 */
	diagnose?: (project: string, issueId: string) => Promise<void>;
	/** Where subscriptions' deliveries run: the `SUBSCRIPTION_DELIVERIES` Workflow (§5.40). Without it, they are kept and never sent, and `features.subscriptions` is false. */
	subscriptions?: SubscriptionsDeps;
	/** Where a location keeps endpoints' definitions and answers (§5.36): the Cache API. Without it, every run asks. */
	endpointCache?: EndpointCache;
	/** Where a location keeps what was written about events and properties, a minute (§4.6): the Cache API. Without it, every list reads the library object. */
	definitionCache?: EndpointCache;
	/** Where a location keeps what PostHog's SDKs fetch prompts by, a minute (§5.42): the Cache API. Without it, every fetch asks the library object. */
	promptCache?: EndpointCache;
	/** Where a location keeps what a share link shows, a minute (§5.47): the Cache API. Without it, every view asks the library object. */
	shareCache?: EndpointCache;
	/** What holds share links to their rates (§5.47): Workers Rate Limiting. Without it, none is held. */
	shareLimiter?: sharing.ShareLimiter;
	/** Whether views can be materialized (§5.37): the `MODEL_RUNS` Workflow, `TABLES` and a catalog token that writes. */
	models?: { materializes: boolean };
	/** What AI evaluations need besides the flags object: their keys' seal, model calls, runs and backfills (§5.43). Without it, they answer `not_configured`. */
	evaluations?: EvaluationsDeps;
	/**
	 * The parked products the deployment offers, as its `PRODUCTS` names them
	 * (§3.12): any other is refused, `not_configured`, whatever is bound.
	 * Without it, every product is offered as far as its bindings allow.
	 */
	products?: ReadonlySet<Product>;
	/**
	 * The deployment's projects, where it serves several sites (§3.2): each
	 * request acts on one, with that project's vars and objects. Without
	 * them, the deployment's one, `PROJECT_ID`.
	 */
	projects?: ApiProjects;
	/**
	 * What the project's privacy notice says of the deployment beyond the
	 * API's own (§5.46): its replay, heatmaps and dead clicks switches, whether
	 * it counts without cookies, and where its data is kept. Without it, as if
	 * none were on.
	 */
	privacy?: PrivacyFacts;
	/**
	 * The deployment's health, asked now (§4.8): its heartbeats, its daily
	 * job and erasures, and what Pipelines dropped. Without it, `GET
	 * /v0/health` answers `not_configured`.
	 */
	health?: () => Promise<Health>;
	/**
	 * How `web_ai_bots` reads Cloudflare's analytics (§5.49): the location's
	 * cache, and in place of the global `fetch`, a test's. Without it,
	 * Cloudflare is asked every time, where `ACCOUNT_ANALYTICS_TOKEN` is set.
	 */
	crawlers?: CrawlerDeps;
	/**
	 * How an experiment's check for search engines fetches the site's pages
	 * (§5.39, `seocheck.ts`): the global `fetch` unless a test says.
	 */
	seoFetch?: Fetcher;
	/**
	 * What a proposed slot variant's gates are given (§5.52, `slotgates.ts`):
	 * Browser Run, the screenshots' bucket, axe-core, the brand pack's lints
	 * and a vision model. Each missing skips what needs it, as a warning.
	 */
	slotGates?: slotGates.SlotGateOptions;
	/**
	 * Where a proposed slot variant's render runs, apart from its request
	 * (§5.52, `slotrenders.ts`): a Workflow instance in a deployment. Without
	 * it, the render warns and nothing is rendered.
	 */
	slotRenders?: SlotRenders;
	/**
	 * Where a slot variant's images are kept (§5.52, `slotassets.ts`): the
	 * deployment's bucket, under `assets/<project>/`. Without it, uploading one
	 * is 501 and an image prop names none.
	 */
	slotAssets?: slotAssets.AssetStore;
	/**
	 * Conversions from a server (§5.61, `conversions.ts`): the project's
	 * conversions objects, its email match, its signing secrets sealed, and
	 * ingest. Without it, `/v0/conversions` says it is not set up.
	 */
	conversions?: conversionsApi.ConversionsDeps;
	/**
	 * Forms (§5.65, `forms.ts`): the project's forms object, the box their
	 * values are sealed in, the email key their addresses are erased by,
	 * where their submissions are told, and the Email Service an address is
	 * confirmed through. Without it, `/v0/forms` says it is not set up.
	 */
	forms?: formsApi.FormsDeps;
	/**
	 * Ad accounts (§5.64, `ads.ts`): the project's ad accounts object, the box
	 * their credentials are sealed with, and what reaches the platforms.
	 * Without it, `/v0/ad_accounts` says it is not set up.
	 */
	ads?: adsApi.AdsDeps;
	/**
	 * Search Console (§5.72, `searchconsole.ts`): the project's connections, kept in
	 * its ad accounts object, the box their keys are sealed with, and what
	 * reaches Google. Without it, `/v0/search_console` says it is not set up.
	 */
	searchConsole?: searchConsoleApi.SearchDeps;
	/**
	 * Bing Webmaster Tools (§5.72, `bingwebmaster.ts`): the project's keys, kept
	 * in its ad accounts object, the box they are sealed with, and what reaches
	 * Bing. Without it, `/v0/bing_webmaster` says it is not set up.
	 */
	bingWebmaster?: bingApi.BingDeps;
	/**
	 * AI visibility (§5.72, `aivisibility.ts`): the project's answer engines'
	 * keys and runs, kept in its ad accounts object and run by the same
	 * Workflow, and the box keys are sealed with. Without it,
	 * `/v0/ai_visibility` says it is not set up.
	 */
	aiVisibility?: aiVisibilityApi.AiVisibilityDeps;
	/**
	 * The daily site audit (§5.72, `siteaudit.ts`): its runs and tables, kept in
	 * the project's ad accounts object and run by the same Workflow. Without
	 * it, `site_audit` says the deployment runs none.
	 */
	siteAudit?: siteAuditApi.SiteAuditDeps;
}

/** A deployment's projects, and what each one's requests are answered with. */
export interface ApiProjects extends ProjectList {
	/** The options a project's requests are answered with: its own objects, over the deployment's. */
	optionsFor(project: ApiProject): ApiOptions;
}

/**
 * The vars and options a project's work is done with, outside a request too:
 * an hourly task's, a workflow's (§3.2).
 */
export function forProject(
	env: ApiEnv,
	options: ApiOptions,
	project: ApiProject,
): { env: ApiEnv; options: ApiOptions } {
	const own = options.projects?.optionsFor(project) ?? {};
	return { env: projectEnv(env, project), options: { ...options, ...own } };
}

/** `QUERY_MAX_BYTES` unless set: 10 GB, R2 SQL's monthly allowance. */
export const DEFAULT_MAX_BYTES = 10_000_000_000;

/** `TOKEN_HOURLY_BYTES` unless set: 20 GB, what PostHog allows a personal API key an hour. */
export const DEFAULT_HOURLY_BYTES = 20_000_000_000;

/** A question is small. This is room for a long funnel of long names. */
export const MAX_BODY_BYTES = 64 * 1024;
/** A code-reference manifest's body: 5,000 references, each a key, a kind, a path and a line. */
const CODE_REFERENCES_BYTES = 4 * 1024 * 1024;
/** A brand pack's body: its cap as canonical JSON (256 KiB), and room for the file's own whitespace. */
const BRAND_BODY_BYTES = 1024 * 1024;

/**
 * Whether a path is the API's, one `handleApi` answers: `/v0` and under it,
 * and PostHog's paths answered as its own — posthog-cli's error tracking
 * (§5.22), the server SDKs' flag definitions (§3.1) and their prompts
 * (§5.42). What a deployment hands its recorder of REST requests for
 * (§5.48), so a call by PostHog's path is recorded as the same call by
 * `/v0`'s is.
 */
export function isApiPath(pathname: string): boolean {
	const path = pathname.replace(/\/+$/, "") || "/";
	return (
		path === "/v0" ||
		path.startsWith("/v0/") ||
		path === "/posthog/flags/definitions" ||
		symbols.isPostHogPath(path) ||
		promptsApi.sdkPromptsRoute(path) !== null
	);
}

/** Handles a request to one of the API's paths (`isApiPath`), or returns null for any other. */
export async function handleApi(
	request: Request,
	env: ApiEnv,
	options: ApiOptions = {},
): Promise<Response | null> {
	if (!isApiPath(new URL(request.url).pathname)) return null;
	// PostHog's paths posthog-cli calls, as this API's own (§5.22).
	const posthog = await symbols.fromPostHogPath(request);
	const asked = posthog ?? request;
	const path = new URL(asked.url).pathname.replace(/\/+$/, "") || "/";
	// PostHog's path, under the prefix its SDK protocol is served at (API.md §3.1).
	const definitions = path === "/posthog/flags/definitions";
	// PostHog's prompt fetch, at the path its SDKs ask (§5.42).
	const prompts = promptsApi.sdkPromptsRoute(path);
	// A REST request recorded as a tool call is (§5.48): where the deployment
	// hands a recorder, and never one asked in-process, as the MCP server's
	// are, with their caller or `via`: those are their tool call's.
	const record = options.agentCalls && !options.caller && !options.via ? options.agentCalls : null;
	const at = (options.now ?? Date.now)();
	const started = Date.now();
	const seen: RouteSeen = {};
	let response: Response;
	let thrownCode: string | null = null;
	try {
		// A server's feeds — its prompts, its flags, PostHog's definitions — are no operation:
		// its SDK's poll, on a timer, and no agent's call, so none leaves a record (§5.48).
		if (prompts) response = await promptsForSdk(asked, env, options, prompts);
		// A site's own server's flags, asked as `/flags/definitions` is (§5.46).
		else if (path === "/v0/flags/local") response = await localFlags(asked, env, options);
		// Its landing pages (§5.68): which version is live where, and each version's content.
		else if (path === "/v0/pages/local" || path.startsWith("/v0/pages/local/"))
			response = await localPages(asked, env, options, path);
		else
			response = definitions
				? await flagDefinitions(asked, env, options)
				: await route(path, asked, env, options, record ? seen : undefined);
	} catch (error) {
		const busy = error instanceof ApiError ? null : catalogBusy(error);
		if (error instanceof ApiError || busy) {
			const refused = busy ?? (error as ApiError);
			response = refused.response();
			thrownCode = refused.body.code;
		} else {
			// Named, not dumped: a request body can hold a person's properties.
			console.error(
				"api failed",
				error instanceof Error ? `${error.name}: ${error.message}` : "error",
			);
			response = new ApiError(500, {
				type: "server_error",
				code: "internal",
				detail: "something went wrong on the server; its logs say what",
			}).response();
			thrownCode = "internal";
		}
	}
	if (!record) return response;
	return recordApiCall({
		request: asked,
		seen,
		at,
		started,
		response,
		thrownCode,
		record,
		...(options.waitUntil ? { waitUntil: options.waitUntil } : {}),
	});
}

/**
 * The project a site's own server asks for, and its flag store: the
 * project's token as `?token=`, and a token with `feature_flag:read` as the
 * bearer, or the deployment's `Site` binding (§5.46). Its flags feed and
 * its landing pages (§5.68) are asked alike.
 */
async function localProject(
	request: Request,
	env: ApiEnv,
	options: ApiOptions,
): Promise<{ project: ApiEnv; flagStore: FlagStore }> {
	if (request.method !== "GET") throw methodNotAllowed(["GET"]);
	if (!env.ADMIN_TOKEN && !options.caller) {
		throw notConfigured(
			"the API is off until the ADMIN_TOKEN secret is set: `wrangler secret put ADMIN_TOKEN`",
		);
	}
	const now = options.now ?? Date.now;
	const store = options.tokens ?? (env.TOKENS ? objectTokenStore(env.TOKENS) : undefined);
	const caller =
		options.caller ??
		(await authenticate(request, {
			adminToken: env.ADMIN_TOKEN as string,
			now: now(),
			...(store ? { store } : {}),
			...(options.tokenCache ? { cache: options.tokenCache } : {}),
		}));
	need(caller, "feature_flag:read");
	const url = new URL(request.url);
	const token = url.searchParams.get("token");
	if (!token) throw invalid("missing_field", "send the project token as `token`", "token");
	let project = env;
	let flagStore = options.flags;
	if (options.projects) {
		const scoped = forProject(env, options, projectByToken(options.projects, caller, token));
		project = scoped.env;
		flagStore = scoped.options.flags;
	} else if (token !== env.PROJECT_TOKEN) {
		throw new ApiError(403, {
			type: "permission_denied",
			code: "wrong_project",
			detail: "that is not this project's token",
			attr: "token",
		});
	}
	if (!flagStore) {
		throw notConfigured("flags need the FLAGS Durable Object, which this deployment has not bound");
	}
	return { project, flagStore };
}

/**
 * `GET /v0/pages/local` and `GET /v0/pages/local/{hash}` (§5.68): which
 * version of which landing page is live, and a version's content by its
 * hash, for the site's own server, asked as its flags feed is.
 */
async function localPages(
	request: Request,
	env: ApiEnv,
	options: ApiOptions,
	path: string,
): Promise<Response> {
	const { flagStore } = await localProject(request, env, options);
	if (path === "/v0/pages/local") return pagesApi.localIndex(flagStore, request);
	return pagesApi.localContent(flagStore, path.slice("/v0/pages/local/".length));
}

/**
 * `GET /v0/flags/local`: what a site's own server keeps to answer its pages'
 * flags itself, as `/flags` would (§5.46, `@plovent/flags`' `local.ts`),
 * asked as `/flags/definitions` is: the project's token as `?token=`, and a
 * token with `feature_flag:read`, PostHog's `local_evaluation` preset, as the
 * bearer; or through the deployment's `Site` entrypoint, a service binding
 * only the account's own Workers can hold, with none. An ETag spares a poll
 * that finds nothing new.
 */
async function localFlags(request: Request, env: ApiEnv, options: ApiOptions): Promise<Response> {
	const { project, flagStore } = await localProject(request, env, options);
	const now = options.now ?? Date.now;
	const id = projectOf(project);
	const definitions = await definitionsOf(flagStore, id, now(), options.flagsCache);
	const carryKey = options.carryKey
		? encodeCarryKey(await carryKeyFor(await options.carryKey(), id))
		: undefined;
	// The project's own preview key, never the deployment's: what checks a preview link (§5.46).
	const previewKey = options.previewKey
		? encodePreviewKey(await previewKeyFor(await options.previewKey(), id))
		: undefined;
	// The project's own salts of the days, where cookieless mode runs: never a day's own (§5.46).
	const mode = definitions.cookielessMode ?? DEFAULT_COOKIELESS_MODE;
	const cookieless =
		options.cookielessSalts && mode !== 0
			? {
					mode,
					salts: await projectSaltsFor(options.cookielessSalts, id, now()),
					// None unless the project counts by country: a site's Worker holds no one apart then.
					strict: actingStrictCountries(
						definitions.consentBeforeAnswer,
						definitions.consentStrictCountries,
					),
				}
			: undefined;
	const body = JSON.stringify({
		...localFeed(definitions, {
			id,
			timezone: zoneOf(project),
			weekStart: weekStartOf(project),
			carryKey,
			previewKey,
			consent: consentRuleOf(
				definitions.consentRequired ?? null,
				definitions.consentRequiredUnknownCountry,
				definitions.consentPrivacySignal,
				definitions.consentVisitCountries,
				definitions.consentHashCountries,
				definitions.consentCookieCountries,
				definitions.consentBeforeAnswer === "by_country" ? "by_country" : "hash",
			),
		}),
		...(cookieless ? { cookieless } : {}),
	});
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)),
	);
	const etag = `W/"local-${Array.from(digest.slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("")}"`;
	const headers = { etag, "cache-control": "private, must-revalidate" };
	if (request.headers.get("if-none-match") === etag) {
		return new Response(null, { status: 304, headers });
	}
	return new Response(body, {
		status: 200,
		headers: { ...headers, "content-type": "application/json" },
	});
}

/**
 * `GET /posthog/flags/definitions`: the flags for server SDKs to evaluate themselves
 * (FLAGS.md §5), asked as PostHog's are: the project's token as `?token=`,
 * and a token of the API's, with `feature_flag:read`, as the bearer, where
 * PostHog takes a personal API key. `v=2` gets the contract's feed, and no
 * version the one every current SDK reads (`feed.ts`). An ETag spares a
 * poll that finds nothing new, as in PostHog.
 */
async function flagDefinitions(
	request: Request,
	env: ApiEnv,
	options: ApiOptions,
): Promise<Response> {
	if (request.method !== "GET") throw methodNotAllowed(["GET"]);
	if (!env.ADMIN_TOKEN) {
		throw notConfigured(
			"the API is off until the ADMIN_TOKEN secret is set: `wrangler secret put ADMIN_TOKEN`",
		);
	}
	const now = options.now ?? Date.now;
	const store = options.tokens ?? (env.TOKENS ? objectTokenStore(env.TOKENS) : undefined);
	const caller =
		options.caller ??
		(await authenticate(request, {
			adminToken: env.ADMIN_TOKEN,
			now: now(),
			...(store ? { store } : {}),
			...(options.tokenCache ? { cache: options.tokenCache } : {}),
		}));
	need(caller, "feature_flag:read");
	const url = new URL(request.url);
	const token = url.searchParams.get("token");
	if (!token) throw invalid("missing_field", "send the project token as `token`", "token");
	// The project is the token's: one of the deployment's several, or its one.
	let project = env;
	let flagStore = options.flags;
	if (options.projects) {
		const scoped = forProject(env, options, projectByToken(options.projects, caller, token));
		project = scoped.env;
		flagStore = scoped.options.flags;
	} else if (token !== env.PROJECT_TOKEN) {
		// 403, which posthog-node stops on: a 404 it would ask again on every flag.
		throw new ApiError(403, {
			type: "permission_denied",
			code: "wrong_project",
			detail: "that is not this project's token",
			attr: "token",
		});
	}
	if (!flagStore) {
		throw notConfigured("flags need the FLAGS Durable Object, which this deployment has not bound");
	}
	// An empty version is no version, as PostHog reads it.
	const version = url.searchParams.get("v") || null;
	const v2 = version !== null && Number.parseInt(version, 10) >= 2;
	const { flags, cohorts, groupTypes, revision, surveyFlags } = await definitionsOf(
		flagStore,
		projectOf(project),
		now(),
		options.flagsCache,
	);
	const headers = {
		etag: v2 ? `W/"v2-${revision}"` : 'W/"legacy"',
		"cache-control": "private, must-revalidate",
	};
	if (request.headers.get("if-none-match") === headers.etag) {
		return new Response(null, { status: 304, headers });
	}
	// What surveys own is theirs: PostHog's local evaluation leaves it out too.
	const owned = new Set(surveyFlags ?? []);
	const evaluable = flags.filter((flag) => !owned.has(flag.id));
	return json(v2 ? definitionsFeed(evaluable, cohorts, groupTypes) : legacyFeed(), 200, headers);
}

/**
 * `GET /posthog/api/environments/@current/llm_prompts/name/{name}/` and
 * `…/llm_prompts/`: prompts as PostHog's SDKs fetch them (§5.42), asked as
 * `/flags/definitions` is: the project's token as `?token=`, and a token of
 * the API's, with `llm_prompt:read`, as the bearer, where PostHog takes a
 * personal API key. A path under it PostHog does not route is its 404.
 */
async function promptsForSdk(
	request: Request,
	env: ApiEnv,
	options: ApiOptions,
	asked: NonNullable<ReturnType<typeof promptsApi.sdkPromptsRoute>>,
): Promise<Response> {
	if (asked.kind === "unrouted") return json({ detail: "Not found." }, 404);
	if (request.method !== "GET") throw methodNotAllowed(["GET"]);
	// Parked, a 404 the SDKs read as no such prompt: they fall back to their own (§3.12).
	refuseParked(options.products, "prompts");
	if (!env.ADMIN_TOKEN) {
		throw notConfigured(
			"the API is off until the ADMIN_TOKEN secret is set: `wrangler secret put ADMIN_TOKEN`",
		);
	}
	const now = options.now ?? Date.now;
	const store = options.tokens ?? (env.TOKENS ? objectTokenStore(env.TOKENS) : undefined);
	const caller =
		options.caller ??
		(await authenticate(request, {
			adminToken: env.ADMIN_TOKEN,
			now: now(),
			...(store ? { store } : {}),
			...(options.tokenCache ? { cache: options.tokenCache } : {}),
		}));
	need(caller, "llm_prompt:read");
	const url = new URL(request.url);
	const token = url.searchParams.get("token");
	if (!token) throw invalid("missing_field", "send the project token as `token`", "token");
	// The project is the token's: one of the deployment's several, or its one.
	let project = env;
	let scoped = options;
	if (options.projects) {
		const chosen = forProject(env, options, projectByToken(options.projects, caller, token));
		project = chosen.env;
		scoped = chosen.options;
	} else if (token !== env.PROJECT_TOKEN) {
		// 403, which both SDKs read as access denied: a 404 would read as no such prompt.
		throw new ApiError(403, {
			type: "permission_denied",
			code: "wrong_project",
			detail: "that is not this project's token",
			attr: "token",
		});
	}
	return promptsApi.sdkPrompts(
		{
			library: scoped.library,
			by: caller.id,
			now: now(),
			cache: scoped.promptCache,
			project: projectOf(project),
		},
		asked,
		url,
	);
}

/** A request matched to an operation, and authenticated: what its handler is given. */
interface Asked {
	request: Request;
	url: URL;
	/** The path's `{id}`, decoded, where the operation's path has one. */
	id: string;
	/** Each of the path's placeholders, decoded, in order: `{id}`, then one under it. */
	ids: string[];
	caller: Caller;
	/** The deployment's vars, as its project's requests read them. */
	env: ApiEnv;
	/** What it is answered with: its project's objects. */
	options: ApiOptions;
	store: TokenStore | undefined;
	now: () => number;
	/** The project it acts on, where the deployment has several (§3.2); else null. */
	project: ApiProject | null;
	/**
	 * The change request this call makes again, approved (§5.45): what it
	 * writes is recorded as the caller's, linked to the request.
	 */
	approval?: { request: number };
}

type Handler = (asked: Asked) => Promise<Response> | Response;

/**
 * Issues a person set active, told to the project's internal destinations
 * as reopened (§5.22): a failed hand-over is logged, never the change's.
 */
async function tellReopened(
	a: Asked,
	store: IssueStore,
	issues: ReadonlyArray<Parameters<typeof reopenedByPerson>[1]>,
): Promise<void> {
	const send = a.options.internalEvents;
	if (!send) return;
	const project = projectOf(a.env);
	await Promise.all(
		issues.map((issue) =>
			reopenedByPerson(store, issue, a.now(), (event) => send(project, event)).catch(
				(error: unknown) => {
					console.error("an issue's reopening not sent to its destinations", error);
				},
			),
		),
	);
}

/**
 * A handler for an operation that needs one of several scopes: it reads what
 * is asked, names the scope that needs, and answers once the router has
 * checked it.
 */
interface Choosing<I> {
	read(asked: Asked): Promise<I> | I;
	scope(input: I): Scope;
	handle(asked: Asked, input: I): Promise<Response> | Response;
}

/** A choosing handler, its input's type kept inside it and erased outside. */
const choosing = <I>(handler: Choosing<I>) => handler as unknown as Choosing<unknown>;

/**
 * A handler for an operation that needs a scope and then others, which asks
 * of each thing it answers whether the caller holds what that needs: a
 * dashboard's tiles, each answered or refused alone. The router answers
 * `holds`, for the scopes the operation lists and no other.
 */
interface Holding {
	holding(asked: Asked, holds: (scope: Scope) => boolean): Promise<Response> | Response;
}

/** What an operation that needs nothing is given: no caller, as none was asked for. */
type Unauthenticated = Omit<Asked, "caller" | "store">;

/**
 * What each operation's handler is: one of several scopes to choose; a
 * scope, then one to choose or several to ask about; nothing asked; or none
 * of these.
 */
type HandlerOf<O extends Operations> = O["needs"] extends readonly Scope[]
	? Choosing<unknown>
	: O["needs"] extends { readonly scope: Scope | "a token" }
		? Choosing<unknown> | Holding
		: O["needs"] extends "nothing"
			? (asked: Unauthenticated) => Promise<Response> | Response
			: Handler;

/** Each operation's handler: one for every operation in the table, and no other. */
/**
 * A slot variant proposed (§5.52), its body read: an agent's at its own
 * route, a person's edit through the props editor's (§5.67).
 */
/**
 * What a landing page's routes are given (§5.68): the page's store, who
 * asks, the brand lints and image assets a slot's proposal has, and how a
 * change request is asked. `request` an unread copy, for an escalation.
 */
function pagesAsked(a: Asked, request: Request = a.request): pagesApi.PagesAsked {
	const hosts = () => siteHosts(a);
	return {
		store: flagsOf(a),
		forms: a.options.forms?.store(projectOf(a.env)),
		project: projectOf(a.env),
		caller: a.caller,
		via: a.options.via,
		now: a.now,
		request,
		url: a.url,
		id: a.id,
		killed: a.env.AGENT_WRITES?.trim().toLowerCase() === "off",
		approval: a.approval,
		gates: {
			lint: slotAssets.imageLints(brand.lintWithBrand, a.options.slotAssets, projectOf(a.env)),
			...a.options.slotGates,
		},
		hosts,
		previewKey: a.options.previewKey,
		page: a.options.approvalPage,
		// A section's images, listed as a slot variant lists them.
		assets: async (slot, props) => {
			const filled = (await slotAssets.withImageAssets(
				{ props },
				{
					store: a.options.slotAssets,
					flags: flagsOf(a),
					project: projectOf(a.env),
					key: slot,
				},
			)) as { assets?: unknown[] };
			return filled.assets ?? [];
		},
		traffic: () =>
			pagesApi.trafficOf(async (question) => ask(question, await prepared(a, question)), a.now()),
		escalation: {
			killed: a.env.AGENT_WRITES?.trim().toLowerCase() === "off",
			project: projectOf(a.env),
			...(a.options.approvalPage ? { page: a.options.approvalPage } : {}),
			...(a.options.internalEvents ? { notify: notifyOf(a) } : {}),
			previewKey: a.options.previewKey,
			hosts,
		},
	};
}

/** A landing page's write, its body read and an unread copy kept: a person's draft, or an agent's (§5.68). */
const pageWrite = (
	write: (asked: pagesApi.PagesAsked, body: unknown) => Promise<Response>,
	readsBody = true,
) =>
	choosing({
		read: async (a) => {
			const request = a.request.clone();
			return {
				request,
				body: readsBody ? await readBodyOrNothing(a.request) : undefined,
				scope: pagesApi.pageWriteScope(a.caller, a.options.via) as Scope,
			};
		},
		scope: (input) => input.scope,
		handle: (a, input: { request: Request; body: unknown; scope: Scope }) =>
			write(pagesAsked(a, input.request), input.body),
	});

async function proposeSlot(a: Asked, body: unknown): Promise<Response> {
	return proposals.proposeVariant({
		experiments: experimentsAsked(a),
		key: a.id,
		// Its image props each an image of the project's, the variant's `assets` filled from them.
		body: await slotAssets.withImageAssets(body, {
			store: a.options.slotAssets,
			flags: flagsOf(a),
			project: projectOf(a.env),
			key: a.id,
		}),
		settings: slotGates.slotCheckSettingsOf((await flagsOf(a).projectSettings()).slot_checks),
		// The brand pack's lints are pure, so every deployment runs them; the rest are its own.
		// Each image's provenance is linted beside them.
		gates: {
			lint: slotAssets.imageLints(brand.lintWithBrand, a.options.slotAssets, projectOf(a.env)),
			...a.options.slotGates,
		},
		hosts: () => siteHosts(a),
		previewKey: a.options.previewKey,
		// The gates that render run apart from the request, as a job (§5.52).
		renders: a.options.slotRenders,
	});
}

const HANDLERS: { [O in Operations as O["id"]]: HandlerOf<O> } = {
	project: async (a) => json(await project(a)),
	openapi: () => json(openApi()),
	listEvents: async (a) =>
		json(await listEvents(a.url, answering(a.env, a.options, a.now), definitionsWrittenOf(a))),
	listProperties: async (a) =>
		json(await listProperties(a.url, await discovering(a), definitionsWrittenOf(a))),
	propertyValues: choosing({
		read: (a) => valuesType(a.url),
		// A property's values are data: emails, as often as not.
		scope: (type) =>
			type === "person" ? "person:read" : type === "group" ? "group:read" : "event:read",
		handle: async (a) =>
			json(await propertyValues(a.url, await discovering(a), definitionsWrittenOf(a))),
	}),
	// Definitions written (§4.6): kept in the library object, laid over discovery's lists.
	eventDefinition: async (a) =>
		json(
			await eventDefinition(
				a.url,
				a.id,
				answering(a.env, a.options, a.now),
				definitionsWrittenOf(a),
			),
		),
	updateEventDefinition: async (a) =>
		json(
			await writeEventDefinition(
				definitionStoreOf(a),
				a.options.definitionCache,
				projectOf(a.env),
				a.id,
				await readBody(a.request),
				libraryWriterOf(a),
				definitionRecordOf(a),
			),
		),
	deleteEventDefinition: async (a) => {
		await forgetEventDefinition(
			definitionStoreOf(a),
			a.options.definitionCache,
			projectOf(a.env),
			a.id,
			{ ...definitionRecordOf(a), now: a.now() },
		);
		return new Response(null, { status: 204 });
	},
	propertyDefinition: async (a) =>
		json(
			await propertyDefinition(
				a.url,
				a.id,
				a.ids[1] ?? "",
				await discovering(a, a.id),
				definitionsWrittenOf(a),
			),
		),
	updatePropertyDefinition: async (a) =>
		json(
			await writePropertyDefinition(
				definitionStoreOf(a),
				a.options.definitionCache,
				projectOf(a.env),
				ownerOf(a.url, a.id),
				a.ids[1] ?? "",
				await readBody(a.request),
				libraryWriterOf(a),
				definitionRecordOf(a),
			),
		),
	deletePropertyDefinition: async (a) => {
		await forgetPropertyDefinition(
			definitionStoreOf(a),
			a.options.definitionCache,
			projectOf(a.env),
			ownerOf(a.url, a.id),
			a.ids[1] ?? "",
			{ ...definitionRecordOf(a), now: a.now() },
		);
		return new Response(null, { status: 204 });
	},
	sqlSchema: async (a) =>
		json(
			sqlSchema(
				await syncedTablesOf(a),
				await revenueViewsOf(a),
				a.options.warehouse && offers(a.options.products, "data_modeling")
					? await a.options.warehouse.store.views()
					: [],
			),
		),
	query: choosing({
		read: async (a) => readQuestion(await readBody(a.request)),
		// Counts need `query:read`; rows are data, and need their own.
		scope: questionScope,
		handle: async (a, question) => {
			// Its points name sessions and distinct ids: rows of people's data, which need
			// their own scope as an events list does, beside the heatmaps' (§5.17).
			if (question.kind === "heatmap_events") need(a.caller, "event:read");
			const asking = await prepared(a, question);
			if (question.kind === "events") return askEvents(question, asking);
			if (question.kind === "persons") return askPersons(question, asking);
			if (question.kind === "actors") {
				// Their recordings are recordings: the scope that reads them, where the deployment records.
				if (question.include_recordings) {
					need(a.caller, "session_recording:read");
					recordingsOf(a.options);
				}
				return askActors(question, asking);
			}
			if (question.kind === "recordings") {
				recordingsOf(a.options);
				return askRecordings(question, asking);
			}
			// A variant's recordings (§5.18), where the deployment records.
			if (question.kind === "experiment_replays") recordingsOf(a.options);
			// AI observability's (§5.34): answered whole, by `aitraces.ts`.
			if (question.kind === "ai_traces") return json(await askAiTraces(question, asking));
			if (question.kind === "ai_trace") return json(await askAiTrace(question, asking));
			if (question.kind === "ai_sessions") return json(await askAiSessions(question, asking));
			if (question.kind === "ai_users") return json(await askAiUsers(question, asking));
			// AI evaluations' results (§5.43): answered by `aievaluations.ts`.
			if (question.kind === "ai_evaluation_runs") {
				return json(await askAiEvaluationRuns(question, asking));
			}
			if (question.kind === "ai_evaluation_summary") {
				return json(await askAiEvaluationSummary(question, asking));
			}
			// AI bots' reads and the visits they send (§5.49): answered by `aibots.ts`, Cloudflare asked beside.
			if (question.kind === "web_ai_bots") {
				return json(await askWebAiBots(question, asking, aiBotsExtras(a)));
			}
			// Core Web Vitals by path (§5.50): answered by `webvitals.ts`, Cloudflare Web Analytics asked beside.
			if (question.kind === "web_vitals") return json(await askWebVitals(question, asking));
			// Pages served, for everyone (§5.46): answered by `webserved.ts` from Analytics Engine.
			if (question.kind === "web_served") return json(await askWebServed(question, asking));
			// What search crawlers were answered, and pages not found (§5.49): `crawls.ts`, the same.
			if (question.kind === "crawls") return json(await askCrawls(question, asking));
			// Search Console's clicks and positions (§5.72): read from the tables its daily read writes.
			if (question.kind === "search_performance") {
				return json(await askSearchPerformance(question, asking));
			}
			if (question.kind === "search_opportunities") {
				return json(await askSearchOpportunities(question, asking));
			}
			// The daily site audit (§5.72): its findings worked out from the pages it fetched.
			if (question.kind === "site_audit") {
				return json(await siteAuditApi.askSiteAudit(question, asking));
			}
			if (question.kind === "site_audit_page") {
				return json(await siteAuditApi.askSiteAuditPage(question, asking));
			}
			// Bing Webmaster Tools' figures (§5.72): read from the tables its weekly read writes.
			if (question.kind === "bing_performance") {
				return json(await askBingPerformance(question, asking));
			}
			// AI visibility (§5.72): read from the table its daily run writes.
			if (question.kind === "ai_visibility") {
				return json(await aiVisibilityApi.askAiVisibility(question, asking));
			}
			return json(await ask(question, asking));
		},
	}),
	sql: async (a) => {
		const parsed = v.safeParse(Sql, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "a SQL question");
		const synced = await syncedTablesOf(a);
		const views = await readViews(a, parsed.output.materialized);
		const revenue = await sqlRevenue(a, parsed.output.query);
		return askSql(parsed.output, {
			...metered(a),
			...(synced.length ? { warehouse: synced } : {}),
			...(views.length ? { views } : {}),
			...(revenue ? { revenue } : {}),
		});
	},
	export: async (a) => {
		const parsed = v.safeParse(Export, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "an export");
		const synced = await syncedTablesOf(a);
		const views = await readViews(a, parsed.output.materialized);
		const revenue = await sqlRevenue(a, parsed.output.query);
		return askExport(
			parsed.output,
			{
				...metered(a),
				...(synced.length ? { warehouse: synced } : {}),
				...(views.length ? { views } : {}),
				...(revenue ? { revenue } : {}),
			},
			a.options.exports,
			a.caller,
		);
	},
	pathsFunnel: async (a) => {
		const parsed = v.safeParse(PathsFunnel, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "a segment of journeys");
		const { question, items } = parsed.output;
		const asking = await prepared(a, question);
		return json({ funnel: await journeySegmentFunnel(question, items, asking) }, 200);
	},
	exportFile: (a) =>
		getExport(a.id, a.request, a.options.exports, a.env.PROJECT_ID ?? "default", a.now()),
	personByDistinctId: async (a) => {
		const distinctId = a.url.searchParams.get("distinct_id");
		if (!distinctId) {
			throw invalid(
				"missing_field",
				"`?distinct_id=` names the person; for many, ask the `persons` question",
				"distinct_id",
			);
		}
		const person = await peopleOf(a.options).byDistinctId(distinctId);
		if (!person) throw notFound("no person has that distinct id");
		return json({ person: personJson(person) });
	},
	person: async (a) => {
		const found = await peopleOf(a.options).byId(a.id);
		if (!found) throw notFound("there is no person with that id");
		return json({ person: personJson(found) });
	},
	personEvents: (a) => askEvents(theirEvents(a.url, a.id), metered(a)),
	erasePerson: async (a) => {
		const parsed = v.safeParse(ErasureRequest, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "an erasure");
		const distinctId = parsed.output.distinct_id;
		if (distinctId.trim() === "") {
			throw invalid(
				"invalid_value",
				"`distinct_id` must be an id the person was sent under",
				"distinct_id",
			);
		}
		const erased = await peopleOf(a.options).erase(distinctId);
		// Refused before anything was touched: more objects than one request wipes, and no queue.
		if (typeof erased.refused === "string") throw notConfigured(erased.refused);
		// The materialized views that read people owe a rebuild, read inline until then (§5.37).
		const owed = await views.oweRebuilds(a.options.warehouse?.store);
		return json({ ...erasureJson(erased), ...(owed > 0 ? { views_owed: owed } : {}) });
	},
	erasures: async (a) => {
		// The caller's projects' requests alone: another site's are none of its business (§7.5).
		const owed = await peopleOf(a.options).erasures(erasureReach(a));
		if (owed === null) throw notConfigured("nothing queues erasures here: bind ERASURE_QUEUE");
		// And, where it has views, those still owing a rebuild for an erasure, read inline until then (§5.37).
		const store = a.options.warehouse?.store;
		return json({
			...owedJson(owed),
			...(store ? { views_owed: await store.owedRebuilds() } : {}),
			external: EXTERNAL_COPIES,
		});
	},
	runErasures: async (a) => {
		const run = peopleOf(a.options).runErasures;
		if (!run) throw notConfigured("there is no daily job here to start: bind DAILY_JOB");
		// The whole job for a caller on every project; else its projects' erasures alone (§7.5).
		const projects = erasureReach(a);
		const outcome = await run(projects);
		if (!outcome.started) throw conflict(outcome.reason ?? "the daily job is already running");
		return json({ started: true, ...(projects ? { projects } : {}) }, 202);
	},
	listFlags: async (a) => {
		const listed = await flagsOf(a).list();
		// A survey's own flags are listed with it, not here: PostHog's list leaves them out.
		const owned = new Set(listed.surveys.flatMap(surveyFlagIds));
		return json({ flags: listed.flags.filter((flag) => !owned.has(flag.id)).map(flagJson) });
	},
	createFlag: async (a) => {
		const body = await readBody(a.request);
		refuseRulesV1(body);
		const parsed = v.safeParse(FlagRequest, body);
		if (!parsed.success) throw problemOf(parsed.issues, "a flag");
		const { key, ...fields } = parsed.output;
		// A slot experiment's values, checked against the deployed catalogue (§5.52).
		await slots.checkSlotFlag(flagsOf(a), fields.filters);
		const w = writesAsked(a);
		await agentWrites.guardFlagCreate(w, fields);
		const made = writtenOf(
			await flagsOf(a).create(key, fields, a.caller.id, a.now(), { note: agentWrites.noteOf(w) }),
		);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(flagJson(made), 201);
	},
	flag: async (a) => {
		const found = await flagsOf(a).get(a.id);
		if (!found) throw notFound(`there is no flag with the key ${a.id}`);
		return json(flagJson(found));
	},
	updateFlag: async (a) => {
		const body = await readBody(a.request);
		refuseRulesV1(body);
		const parsed = v.safeParse(FlagChange, body);
		if (!parsed.success) throw problemOf(parsed.issues, "a change to a flag");
		const w = writesAsked(a);
		agentWrites.guardFlagWhole(w, false);
		const { expected_version, ...fields } = parsed.output;
		// A slot experiment's rule kept as it is, and its variants served no sooner than its launch (§5.52).
		const before = await flagsOf(a).get(a.id);
		await slots.checkSlotFlag(flagsOf(a), fields.filters, before);
		if (before) {
			await slotLaunch.checkSlotServing(
				flagsOf(a),
				before,
				{ ...before, ...(fields as Partial<StoredFlag>) },
				{ limited: isLimited(a.caller), now: a.now() },
			);
		}
		const written = await flagsOf(a).update(a.id, fields, a.now(), {
			note: agentWrites.noteOf(w),
			...(expected_version === undefined ? {} : { ifVersion: expected_version }),
		});
		if (!written) throw notFound(`there is no flag with the key ${a.id}`);
		const changed = writtenOf(written);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(flagJson(changed));
	},
	deleteFlag: async (a) => {
		const w = writesAsked(a);
		agentWrites.guardFlagWhole(w, true);
		const deleted = await flagsOf(a).delete(a.id, a.now(), { note: agentWrites.noteOf(w) });
		if (!deleted) throw notFound(`there is no flag with the key ${a.id}`);
		if ("refused" in deleted) throw refused(deleted.refused);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return new Response(null, { status: 204 });
	},
	setFlagRollout: (a) => agentWrites.setFlagRollout(writesAsked(a)),
	enableFlag: (a) => agentWrites.toggleFlag(writesAsked(a), true),
	disableFlag: (a) => agentWrites.toggleFlag(writesAsked(a), false),
	flagActivity: (a) => agentWrites.flagActivity(writesAsked(a)),
	flagGuardrails: (a) => guardrails.flagGuardrails(writesAsked(a)),
	setFlagGuardrails: (a) => guardrails.setFlagGuardrails(writesAsked(a)),
	// Graduating a flag once its change is decided, and the flags that are dead code (§5.54).
	flagGraduation: (a) => graduation.graduationPlan(graduationAsked(a)),
	graduateFlag: async (a) =>
		graduation.graduateFlag(graduationAsked(a), await readBodyOrNothing(a.request)),
	staleFlags: (a) => graduation.listStaleFlags(flagsOf(a), a.now()),
	codeReferences: (a) => graduation.codeReferences(flagsOf(a), a.url),
	uploadCodeReferences: async (a) => {
		buildsOnly(a.caller);
		return graduation.uploadCodeReferences(
			flagsOf(a),
			await readBody(a.request, CODE_REFERENCES_BYTES),
			a.caller.id,
			a.now(),
		);
	},
	// Agents' tool calls and reported gaps (§5.48), in the library object.
	listAgentCalls: async (a) => json(await agents.listAgentCalls(libraryOf(a), a.url, clockOf(a))),
	listAgentGaps: async (a) => json(await agents.listAgentGaps(libraryOf(a), a.url, clockOf(a))),
	reportAgentGap: async (a) =>
		json(
			await agents.reportAgentGap({
				store: libraryOf(a),
				body: await readBody(a.request),
				caller: a.caller,
				...(a.options.via ? { via: a.options.via } : {}),
				now: a.now(),
				...(a.options.internalEvents ? { notify: notifyOf(a) } : {}),
			}),
			201,
		),
	// Who made what: ids as the labels they wrote with (§5.51).
	listPrincipals: async (a) =>
		json(await principals.listPrincipals(a.options.library, a.options.flags, a.url, a.now())),
	listActivity: (a) => agentWrites.listActivity(writesAsked(a)),
	activityEntry: (a) => agentWrites.activityEntry(writesAsked(a)),
	revertActivity: choosing({
		read: (a) => agentWrites.revertScope(flagsOf(a), a.id),
		scope: (scope) => scope,
		handle: (a) => agentWrites.revertActivity(writesAsked(a)),
	}),
	// A slot variant proposed: its draft written, as an experiment's is, and gated (§5.52).
	proposeSlotVariant: async (a) => proposeSlot(a, await readBody(a.request)),
	// The props editor (§5.67): a person's session on the site's page, the slot's props as a form,
	// their edits saved through a proposal's path and asked of a person to launch, and the queue of
	// requests to the developer's agent.
	openSlotEditSession: async (a) =>
		slotEdits.openEditSession({
			store: flagsOf(a),
			project: projectOf(a.env),
			caller: a.caller,
			via: a.options.via,
			body: await readBody(a.request),
			now: a.now(),
			editorOrigin: a.options.editorOrigin,
			previewKey: a.options.previewKey,
		}),
	slotForm: (a) =>
		slotEdits.slotForm({
			store: flagsOf(a),
			key: a.id,
			now: a.now(),
			project: projectOf(a.env),
			page: a.options.approvalPage,
			editor: a.options.editorOrigin !== undefined && a.options.previewKey !== undefined,
		}),
	listSlotDrafts: (a) =>
		slotEdits.listDrafts({
			store: flagsOf(a),
			now: a.now(),
			project: projectOf(a.env),
			page: a.options.approvalPage,
			hosts: () => siteHosts(a),
		}),
	saveSlotDraft: async (a) =>
		slotEdits.saveDraft({
			store: flagsOf(a),
			caller: a.caller,
			via: a.options.via,
			key: a.id,
			body: await readBody(a.request),
			propose: (body) => proposeSlot(a, body),
		}),
	submitSlotDraft: async (a) =>
		slotEdits.submitDraft({
			store: flagsOf(a),
			caller: a.caller,
			via: a.options.via,
			key: a.id,
			body: await readBodyOrNothing(a.request),
			now: a.now,
			origin: a.url.origin,
			escalation: {
				killed: a.env.AGENT_WRITES?.trim().toLowerCase() === "off",
				project: projectOf(a.env),
				...(a.options.approvalPage ? { page: a.options.approvalPage } : {}),
				...(a.options.internalEvents ? { notify: notifyOf(a) } : {}),
				previewKey: a.options.previewKey,
				hosts: () => siteHosts(a),
			},
		}),
	putSlotDraftAsset: async (a) => {
		slotEdits.personOf(a.caller, a.options.via);
		return slotAssets.putAsset({
			store: a.options.slotAssets,
			project: projectOf(a.env),
			token: a.env.PROJECT_TOKEN ?? null,
			body: await readBody(a.request, slotAssets.ASSET_BODY_BYTES),
			by: a.caller.id,
			now: a.now(),
		});
	},
	askSlotAgent: async (a) =>
		slotEdits.askAgent({
			store: flagsOf(a),
			caller: a.caller,
			via: a.options.via,
			body: await readBody(a.request),
			now: a.now(),
		}),
	listSlotRequests: (a) => slotEdits.listRequests({ store: flagsOf(a), url: a.url, now: a.now() }),
	actOnSlotRequest: async (a) =>
		slotEdits.actOnRequest({
			store: flagsOf(a),
			caller: a.caller,
			id: a.id,
			body: await readBody(a.request),
			now: a.now(),
		}),
	// Landing pages made without a merge (§5.68): drafted by a person (`slot_draft:write`) or an
	// agent (`experiment:write`, where agents write), checked, and made live by a person's approval.
	listPages: (a) => pagesApi.listPages(pagesAsked(a)),
	pageSections: (a) => pagesApi.pageSections(pagesAsked(a)),
	getPage: (a) => pagesApi.getPage(pagesAsked(a)),
	listPageVersions: (a) => pagesApi.listVersions(pagesAsked(a)),
	createPage: pageWrite(pagesApi.createPage),
	savePage: pageWrite(pagesApi.savePage),
	submitPage: pageWrite(pagesApi.submitPage),
	deletePage: pageWrite((asked) => pagesApi.deletePage(asked), false),
	publishPage: async (a) => {
		const request = a.request.clone();
		return pagesApi.publishPage(pagesAsked(a, request), await readBody(a.request));
	},
	unpublishPage: (a) => pagesApi.unpublishPage(pagesAsked(a, a.request.clone())),
	previewPage: async (a) => pagesApi.previewPage(pagesAsked(a), await readBodyOrNothing(a.request)),

	// A screenshot a slot variant's gates kept, the project's own, on the deployment's origin (§5.52).
	slotScreenshot: (a) => proposals.screenshotAnswer(projectOf(a.env), a.id, a.options.slotGates),
	// Variant triage before traffic: a panel planned, its votes taken, a ranking and the predictor read (§5.57).
	rankSlotVariants: async (a) =>
		slotRankings.rankVariants({
			store: flagsOf(a),
			key: a.id,
			body: await readBody(a.request),
			by: a.caller.id,
			now: a.now(),
			origin: a.url.origin,
		}),
	slotRanking: (a) => slotRankings.rankingAt(flagsOf(a), a.id, a.now(), a.url.origin),
	voteSlotRanking: async (a) =>
		slotRankings.voteRanking({
			store: flagsOf(a),
			id: a.id,
			body: await readBody(a.request),
			now: a.now(),
			origin: a.url.origin,
		}),
	slotRankingCalibration: (a) => slotRankings.rankingCalibration(flagsOf(a), a.now()),
	// A slot variant's image, kept by its hash, and read by anyone naming it (§5.52).
	putSlotAsset: async (a) =>
		slotAssets.putAsset({
			store: a.options.slotAssets,
			project: projectOf(a.env),
			token: a.env.PROJECT_TOKEN ?? null,
			body: await readBody(a.request, slotAssets.ASSET_BODY_BYTES),
			by: a.caller.id,
			now: a.now(),
		}),
	slotAsset: (a) => answerSlotAsset(a),
	// Generative Slots' catalogue: a build's, kept as deployed unless it strands live variants (§5.52).
	listSlots: (a) => slots.listSlots(flagsOf(a)),
	uploadSlotCatalogue: async (a) => {
		buildsOnly(a.caller);
		return slots.uploadCatalogue(
			flagsOf(a),
			await readBody(a.request, CATALOGUE_BYTES + 65_536),
			a.caller.id,
			a.now(),
		);
	},
	slot: (a) => slots.slotAt(flagsOf(a), a.id, a.now()),
	// The brand pack: `plovent/brand.json`, kept by its hash (§5.53).
	brand: (a) => brand.readBrand(flagsOf(a), a.url),
	putBrand: async (a) =>
		brand.putBrand(flagsOf(a), await readBody(a.request, BRAND_BODY_BYTES), a.caller.id, a.now()),
	// Opportunities: an evidence pack, ranked, each item kept to be cited (§5.56).
	opportunities: async (a) => json(await opportunitiesApi.opportunities(opportunitiesAsked(a))),
	opportunityEvidence: async (a) => json(await opportunitiesApi.evidenceItem(flagsOf(a), a.id)),
	listFindings: async (a) => json(await findingsApi.listDigests(findingsAsked(a), a.url)),
	askFindings: async (a) =>
		json(await findingsApi.askDigest(findingsAsked(a), await readBody(a.request))),
	findingsDigest: async (a) => json(await findingsApi.oneDigest(findingsAsked(a), a.id)),
	explainChange: async (a) =>
		json(await findingsApi.explainChange(findingsAsked(a), await readBody(a.request))),
	findingsSettings: async (a) =>
		json(
			findingsApi.settingsJson(
				findingsApi.findingsSettingsOf(
					(await flagsOf(a).projectSettings())[findingsApi.FINDINGS_SETTING],
				),
			),
		),
	updateFindingsSettings: async (a) =>
		json(
			await findingsApi.changeFindingsSettings(
				flagsOf(a),
				await readBody(a.request),
				{ limited: isLimited(a.caller), template: a.caller.template ?? "custom" },
				a.now(),
			),
		),
	// Conversions from a server (§5.61): `conversion:write` by name, as a build's uploads are held.
	sendConversions: async (a) => {
		conversionsOnly(a.caller);
		return conversionsApi.sendConversions(conversionsAsked(a), a.request);
	},
	conversionSettings: async (a) =>
		json(await conversionsApi.conversionSettings(conversionsAsked(a))),
	updateConversionSettings: async (a) =>
		json(
			await conversionsApi.changeConversionSettings(conversionsAsked(a), await readBody(a.request)),
		),
	newConversionSigningSecret: async (a) =>
		conversionsApi.newSigningSecret(conversionsAsked(a), await readBodyOrNothing(a.request)),
	// Forms (§5.65): their definitions and counts `form:read`/`form:write`; what people wrote in them
	// `form_submission:read`, held by name, as are the destinations it is sent to.
	listForms: async (a) => json(await formsApi.listForms(formsAsked(a))),
	createForm: async (a) =>
		json(await formsApi.createForm(formsAsked(a), await readBody(a.request)), 201),
	form: async (a) => json(await formsApi.getForm(formsAsked(a), a.id)),
	updateForm: async (a) =>
		json(await formsApi.updateForm(formsAsked(a), a.id, await readBody(a.request))),
	deleteForm: async (a) => {
		formSubmissionsOnly(a.caller);
		return json(await formsApi.deleteForm(formsAsked(a), a.id));
	},
	listFormSubmissions: async (a) => {
		formSubmissionsOnly(a.caller);
		return json(await formsApi.listSubmissions(formsAsked(a), a.url));
	},
	formSubmission: async (a) => {
		formSubmissionsOnly(a.caller);
		return json(await formsApi.getSubmission(formsAsked(a), a.id));
	},
	updateFormSubmission: async (a) => {
		formSubmissionsOnly(a.caller);
		return json(await formsApi.markSubmission(formsAsked(a), a.id, await readBody(a.request)));
	},
	deleteFormSubmission: async (a) => {
		formSubmissionsOnly(a.caller);
		await formsApi.deleteSubmission(formsAsked(a), a.id);
		return new Response(null, { status: 204 });
	},
	exportFormSubmissions: async (a) => {
		formSubmissionsOnly(a.caller);
		return formsApi.exportSubmissions(formsAsked(a), a.url);
	},
	eraseFormSubmissions: async (a) =>
		json(await formsApi.eraseByEmail(formsAsked(a), await readBody(a.request))),
	listFormDestinations: async (a) => {
		const form = await formsApi.getForm(formsAsked(a), a.id);
		const functions = (await flagsOf(a).listHogFunctions()) as unknown as formsApi.FormFunction[];
		return json({
			results: functions
				.filter((fn) => formsApi.isFormDestination(fn, form.id))
				.map((fn) => ({
					id: fn.id,
					name: fn.name,
					enabled: fn.enabled,
					template_id: fn.template_id,
				})),
		});
	},
	createFormDestination: async (a) => {
		formSubmissionsOnly(a.caller);
		const asked = formsAsked(a);
		const store = (a.options.forms as formsApi.FormsDeps).store(asked.project);
		const form = await store.getForm(a.id);
		if (!form) throw notFound(`there is no form \`${a.id}\``);
		const request = formsApi.destinationRequestOf(await readBody(a.request));
		if (request.type === "email") {
			const missing = await formsApi.unverified(store, request.email_addresses);
			if (missing.length > 0)
				throw invalid(
					"unverified_address",
					`a form's submissions are emailed only to confirmed addresses: POST /v0/forms/addresses with ${missing.map((one) => `\`${one}\``).join(", ")} first, and follow the link it emails`,
					"email_addresses",
				);
		}
		const deps = destinationsOf(a);
		const fn = await writeHogFunction(
			formsApi.destinationBody(form, request),
			null,
			flagsOf(a),
			deps,
			{
				...writerOf(a),
				review: destinationReview(a),
				allowReserved: formsApi.FORM_DESTINATION_EVENTS,
			},
		);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(await hogFunctionOut(fn, deps), 201);
	},
	deleteFormDestination: async (a) => {
		formSubmissionsOnly(a.caller);
		const store = flagsOf(a);
		const fn = await hogFunctionAt(store, a.ids[1] ?? "");
		if (!formsApi.isFormDestination(fn as unknown as formsApi.FormFunction, a.id))
			throw notFound(`the form \`${a.id}\` has no destination with that id`);
		await writeHogFunction({ deleted: true }, fn, store, destinationsOf(a), {
			...writerOf(a),
			allowReserved: formsApi.FORM_DESTINATION_EVENTS,
		});
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return new Response(null, { status: 204 });
	},
	listFormAddresses: async (a) => json(await formsApi.listAddresses(formsAsked(a))),
	addFormAddress: async (a) => {
		formSubmissionsOnly(a.caller);
		return json(
			await formsApi.addAddress(
				formsAsked(a),
				await readBody(a.request),
				a.url.origin,
				Boolean(a.options.projects),
			),
			201,
		);
	},
	removeFormAddress: async (a) => {
		formSubmissionsOnly(a.caller);
		// Confirmed is what lets a destination email it: removed while one still does, it would go on.
		const email = a.id.trim().toLowerCase();
		const functions = (await flagsOf(a).listHogFunctions()) as unknown as formsApi.FormFunction[];
		const sending = functions.filter(
			(fn) =>
				!fn.deleted &&
				fn.type === "internal_destination" &&
				formsApi.addressesOf(fn).includes(email) &&
				formsApi.FORM_DESTINATION_EVENTS.some((event) =>
					JSON.stringify(fn.filters ?? {}).includes(`"${event}"`),
				),
		);
		if (sending.length > 0)
			throw new ApiError(409, {
				type: "invalid_request",
				code: "address_in_use",
				detail: `a form's destination still emails \`${email}\` (${sending.map((fn) => fn.id).join(", ")}): delete it first, DELETE /v0/forms/{id}/destinations/{destination}`,
			});
		await formsApi.removeAddress(formsAsked(a), a.id);
		return new Response(null, { status: 204 });
	},
	formAddressPage: (a) => formsApi.verifyPage(a.url),
	verifyFormAddress: (a) =>
		formsApi.verifyAddress(a.options.forms, projectOf(a.env), a.request, a.now()),
	// Ad accounts (§5.64): connected, changed, tested and read again by a person, never the agent template.
	listAdAccounts: async (a) => adsApi.listAdAccounts(adsAsked(a)),
	connectAdAccount: async (a) => adsApi.connectAdAccount(adsAsked(a), await readBody(a.request)),
	adAccount: async (a) => adsApi.adAccount(adsAsked(a), a.id),
	updateAdAccount: async (a) =>
		adsApi.updateAdAccount(adsAsked(a), a.id, await readBody(a.request)),
	removeAdAccount: async (a) => adsApi.removeAdAccount(adsAsked(a), a.id),
	testAdAccount: async (a) => adsApi.testAdAccountRoute(adsAsked(a), a.id),
	syncAdAccount: async (a) => adsApi.syncAdAccount(adsAsked(a), a.id),
	// Search Console (§5.72): connected, changed, tested and read again by a person, never the agent template.
	listSearchConsole: async (a) => searchConsoleApi.listSearchConsole(searchAsked(a)),
	connectSearchConsole: async (a) =>
		searchConsoleApi.connectSearchConsole(searchAsked(a), await readBody(a.request)),
	searchConsoleConnection: async (a) =>
		searchConsoleApi.searchConsoleConnection(searchAsked(a), a.id),
	updateSearchConsole: async (a) =>
		searchConsoleApi.updateSearchConsole(searchAsked(a), a.id, await readBody(a.request)),
	removeSearchConsole: async (a) => searchConsoleApi.removeSearchConsole(searchAsked(a), a.id),
	testSearchConsole: async (a) => searchConsoleApi.testSearchConsoleRoute(searchAsked(a), a.id),
	syncSearchConsole: async (a) => searchConsoleApi.syncSearchConsole(searchAsked(a), a.id),
	// IndexNow (§5.72): the `indexnow` setting's key files and the site audit's posts.
	indexNow: async (a) =>
		indexNowApi.indexNowRoute({
			settings: async () => settingsOf(await flagsOf(a).projectSettings()),
			setting: async () =>
				siteAuditApi.siteAuditSetting(flagsOf(a), a.env.CLOUDFLARE_HOSTS, a.now()),
			state: a.options.siteAudit?.store.indexNow
				? (a.options.siteAudit.store.indexNow as () => Promise<IndexNowState>)
				: undefined,
		}),
	// Bing Webmaster Tools (§5.72): connected, changed, tested and read again by a person, never the agent template.
	listBingWebmaster: async (a) => bingApi.listBingWebmaster(bingAsked(a)),
	connectBingWebmaster: async (a) =>
		bingApi.connectBingWebmaster(bingAsked(a), await readBody(a.request)),
	bingWebmasterConnection: async (a) => bingApi.bingWebmasterConnection(bingAsked(a), a.id),
	updateBingWebmaster: async (a) =>
		bingApi.updateBingWebmaster(bingAsked(a), a.id, await readBody(a.request)),
	removeBingWebmaster: async (a) => bingApi.removeBingWebmaster(bingAsked(a), a.id),
	testBingWebmaster: async (a) => bingApi.testBingWebmasterRoute(bingAsked(a), a.id),
	syncBingWebmaster: async (a) => bingApi.syncBingWebmaster(bingAsked(a), a.id),
	// AI visibility (§5.72): keys given by a person, never the agent template; prompts within the cap.
	aiVisibility: async (a) => aiVisibilityApi.aiVisibility(aiVisibilityAsked(a)),
	connectAiEngine: async (a) =>
		aiVisibilityApi.connectAiEngine(aiVisibilityAsked(a), a.id, await readBody(a.request)),
	updateAiEngine: async (a) =>
		aiVisibilityApi.updateAiEngine(aiVisibilityAsked(a), a.id, await readBody(a.request)),
	removeAiEngine: async (a) => aiVisibilityApi.removeAiEngine(aiVisibilityAsked(a), a.id),
	runAiVisibility: async (a) => aiVisibilityApi.runAiVisibility(aiVisibilityAsked(a)),
	listAiVisibilityPrompts: async (a) => aiVisibilityApi.listAiPrompts(aiVisibilityAsked(a), a.url),
	createAiVisibilityPrompt: async (a) =>
		aiVisibilityApi.createAiPrompt(aiVisibilityAsked(a), uuidT(a.now()), await readBody(a.request)),
	updateAiVisibilityPrompt: async (a) =>
		aiVisibilityApi.updateAiPrompt(aiVisibilityAsked(a), a.id, await readBody(a.request)),
	// Spend against the sessions it sent (§5.64): a question, priced and metered as one.
	adPerformance: async (a) =>
		json(
			await adsApi.askAdPerformance(await readBodyOrNothing(a.request), metered(a), {
				goal: aiBotsExtras(a).goal,
				metrics: async () =>
					(await adsApi.adSqlTables(a.options.ads, projectOf(a.env))).find(
						(table) => table.name === "ad_metrics",
					)?.location ?? null,
			}),
		),
	// Ad-to-page routing (§5.66): the suffix a person sets, and the match report, its pages
	// fetched as the SEO check fetches them, its findings kept as evidence.
	adTrackingSuffix: async (a) => json(adRoutingApi.trackingSuffix(a.url)),
	adMatch: async (a) =>
		json(
			await adRoutingApi.adMatchReport(await readBodyOrNothing(a.request), metered(a), {
				tables: () => adsApi.adSqlTables(a.options.ads, projectOf(a.env)),
				flags: flagsOf(a),
				hosts: () => siteHosts(a),
				fetch: a.options.seoFetch ?? ((url, init) => fetch(url, init)),
			}),
		),
	// A link that shows one of the flag's variants on the site, recorded as its actions are (§5.46).
	flagPreview: async (a) =>
		previews.mintFlagPreview({
			store: flagsOf(a),
			key: a.id,
			body: await readBody(a.request),
			project: projectOf(a.env),
			now: a.now(),
			deploymentKey: a.options.previewKey,
			note: agentWrites.noteOf(writesAsked(a)),
		}),
	flagBlastRadius: async (a) => {
		const flag = await flagsOf(a).get(a.id);
		if (!flag) throw notFound(`there is no flag with the key ${a.id}`);
		const reach = await blastRadius.flagReach(reachPrepare(a), flag, a.now(), zoneOf(a.env));
		return json({ key: flag.key, ...reach });
	},
	// A count of people by any condition asked: a question's scope beside the flags' (`operations.ts`).
	blastRadius: choosing({
		read: () => null,
		scope: () => "query:read",
		handle: async (a) =>
			json(
				await blastRadius.conditionReachOf(
					await readBody(a.request),
					reachPrepare(a),
					a.now(),
					zoneOf(a.env),
				),
			),
	}),
	listApprovals: (a) => approvals.listRequests(approvalsAsked(a)),
	approval: (a) => approvals.oneRequest(approvalsAsked(a)),
	approveApproval: choosing({
		read: (a) => approvals.requestScope(approvalsAsked(a)),
		scope: (scope) => scope,
		handle: (a) => approvals.approveRequest(approvalsAsked(a)),
	}),
	denyApproval: choosing({
		read: (a) => approvals.requestScope(approvalsAsked(a)),
		scope: (scope) => scope,
		handle: (a) => approvals.denyRequest(approvalsAsked(a)),
	}),
	// Whoever reads the record comments, or an approver, who may hold none of it.
	commentApproval: choosing({
		read: (a): Scope =>
			approvals.approves(a.caller) ? "change_request:write" : "activity_log:read",
		scope: (scope) => scope,
		handle: (a) => approvals.commentRequest(approvalsAsked(a)),
	}),
	listCohorts: async (a) => {
		const listed = await flagsOf(a).list();
		const realtime = await realtimeOf(a, listed);
		return json({ cohorts: listed.cohorts.map((cohort) => cohortJson(cohort, realtime)) });
	},
	createCohort: async (a) => {
		const parsed = v.safeParse(CohortRequest, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "a cohort");
		checkBehaviour(parsed.output.filters, clockOf(a));
		const made = cohortWrittenOf(
			await flagsOf(a).createCohort(parsed.output, a.caller.id, a.now(), recordedAs(a)),
		);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(cohortJson(made, await realtimeOf(a)), 201);
	},
	cohort: async (a) => json(cohortJson(await cohortAt(a), await realtimeOf(a))),
	updateCohort: async (a) => {
		const id = cohortIdOf(a.id);
		const parsed = v.safeParse(CohortChange, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "a change to a cohort");
		checkBehaviour(parsed.output.filters, clockOf(a));
		// A limited credential's change to whom a running flag reaches is a person's (§5.45).
		if (parsed.output.filters !== undefined) {
			await ownerPolicy.guardCohortChange(writesAsked(a), id, { kind: "definition" });
		}
		const written = await flagsOf(a).updateCohort(id, parsed.output, a.now(), recordedAs(a));
		if (!written) throw noCohort(a.id);
		const changed = cohortWrittenOf(written);
		// Destinations leaving out test accounts inline a cohort those filters name.
		if (await testAccountsName(a, id)) await refreshed(a, leavesOutTestAccounts);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(cohortJson(changed, await realtimeOf(a)));
	},
	deleteCohort: async (a) => {
		const deleted = await flagsOf(a).deleteCohort(cohortIdOf(a.id), a.now(), recordedAs(a));
		if (!deleted) throw noCohort(a.id);
		if ("refused" in deleted) throw refused(deleted.refused);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return new Response(null, { status: 204 });
	},
	cohortPersons: async (a) => {
		const cohort = staticOnly(await cohortAt(a));
		const { limit, after } = membersPage(a.url);
		const page = (await flagsOf(a).members(cohort.id, after, limit + 1)) ?? [];
		const persons = page.slice(0, limit);
		return json({
			persons,
			next_cursor: page.length > limit ? (persons[persons.length - 1] ?? null) : null,
		});
	},
	addCohortPersons: (a) => changeMembers(a, true),
	removeCohortPersons: (a) => changeMembers(a, false),
	listActions: async (a) => {
		const actions = listedActions(a.url, await flagsOf(a).listActions());
		// PostHog's: any value asks for each action's references counted.
		const counts = a.url.searchParams.has("include_reference_count")
			? await referenceCounts(flagsOf(a), a.options.library)
			: null;
		return json({
			actions: actions.map((action) => ({
				...actionJson(action, iso),
				...(counts ? { reference_count: counts.get(action.id) ?? 0 } : {}),
			})),
		});
	},
	createAction: async (a) => {
		const parsed = v.safeParse(ActionRequest, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "an action");
		const fields = actionFieldsOf(parsed.output, clockOf(a));
		const written = await flagsOf(a).createAction(fields, a.caller.id, a.now());
		if ("refused" in written) throw refused(written.refused);
		await refreshed(a, namesAction(written.action.id));
		return json(actionJson(written.action, iso), 201);
	},
	action: async (a) => {
		const found = await flagsOf(a).getAction(actionIdOf(a.id));
		if (!found) throw noAction(a.id);
		return json(actionJson(found, iso));
	},
	updateAction: async (a) => {
		const id = actionIdOf(a.id);
		const parsed = v.safeParse(ActionChange, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "a change to an action");
		const fields = actionFieldsOf(parsed.output, clockOf(a));
		const written = await flagsOf(a).updateAction(id, fields, a.now());
		if (!written) throw noAction(a.id);
		if ("refused" in written) throw refused(written.refused);
		// Destinations naming it compile it into their filters.
		await refreshed(a, namesAction(id));
		// A cohort naming it is evaluated with it: flags read it anew.
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(actionJson(written.action, iso));
	},
	deleteAction: async (a) => {
		const deleted = await flagsOf(a).deleteAction(actionIdOf(a.id), a.now());
		if (!deleted) throw noAction(a.id);
		if ("refused" in deleted) throw refused(deleted.refused);
		await refreshed(a, namesAction(actionIdOf(a.id)));
		return new Response(null, { status: 204 });
	},
	actionReferences: async (a) => {
		const id = actionIdOf(a.id);
		if (!(await flagsOf(a).getAction(id))) throw noAction(a.id);
		return json({ references: await referencesTo(id, flagsOf(a), a.options.library) });
	},
	listInsights: async (a) => json(await listInsights(libraryOf(a), a.url, clockOf(a))),
	createInsight: async (a) => {
		const body = await readBody(a.request);
		return json(
			insightJson(await createInsight(libraryOf(a), body, libraryWriterOf(a), insightSqlReader(a))),
			201,
		);
	},
	insight: async (a) => json(insightJson(await insightAt(libraryOf(a), a.id))),
	updateInsight: async (a) => {
		const body = await readBody(a.request);
		await refuseUnlessAgentMade(a, "insight");
		// Its alerts go with it, or with a question none can watch, and its subscriptions with it
		// deleted: their destinations too (§5.29, §5.40).
		const {
			changed: { changed, swept },
			swept: subscriptionsSwept,
		} = await withSubscriptionsSwept(libraryOf(a), a.options.flags, a.id, a.now(), () =>
			withAlertsSwept(libraryOf(a), a.options.flags, a.id, a.now(), () =>
				updateInsight(libraryOf(a), a.id, body, libraryWriterOf(a), insightSqlReader(a)),
			),
		);
		if (swept + subscriptionsSwept > 0)
			await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(insightJson(changed));
	},
	insightAnswer: choosing({
		read: (a) => readInsightAnswer(libraryOf(a), a.id, a.url, clockOf(a)),
		// The insight's own read is checked first; then what its question needs: SQL's, `sql:read`.
		scope: (asked) => ("sql" in asked ? "sql:read" : questionScope(asked.question)),
		handle: async (a, asked) =>
			json(
				insightAnswerJson(
					asked,
					"sql" in asked
						? await answerInsightSql(a, asked.sql)
						: await ask(asked.question, await prepared(a, asked.question)),
				),
			),
	}),
	listDashboards: async (a) => json(await listDashboards(libraryOf(a), a.url)),
	createDashboard: async (a) =>
		json(
			dashboardJson(
				await createDashboard(
					libraryOf(a),
					await readBody(a.request),
					libraryWriterOf(a),
					clockOf(a),
				),
			),
			201,
		),
	dashboard: async (a) => json(dashboardJson(await dashboardAt(libraryOf(a), a.id))),
	updateDashboard: async (a) => {
		const body = await readBody(a.request);
		await refuseUnlessAgentMade(a, "dashboard");
		return json(
			dashboardJson(
				await updateDashboard(libraryOf(a), a.id, body, libraryWriterOf(a), clockOf(a)),
			),
		);
	},
	dashboardAnswers: {
		// Each tile's question asked, or refused, alone: its scope asked of the router.
		holding: async (a, holds) => {
			// A deployment that cannot ask a question says so once, not once a tile.
			answering(a.env, a.options, a.now);
			return json(
				await dashboardAnswers(libraryOf(a), a.id, a.url, clockOf(a), {
					scopeOf: questionScope,
					holds,
					ask: async (question) => ask(question, await prepared(a, question)),
					askSql: (sql) => answerInsightSql(a, sql),
				}),
			);
		},
	},
	// A dashboard's tiles are the dashboard's: a person's changed by a limited credential is asked of a person (§5.45).
	createInsightTile: async (a) => {
		const body = await readBody(a.request);
		await refuseUnlessAgentMade(a, "dashboard");
		return json(
			tileJson(await createInsightTile(libraryOf(a), a.id, body, libraryWriterOf(a), clockOf(a))),
			201,
		);
	},
	createTextTile: async (a) => {
		const body = await readBody(a.request);
		await refuseUnlessAgentMade(a, "dashboard");
		return json(tileJson(await createTextTile(libraryOf(a), a.id, body, libraryWriterOf(a))), 201);
	},
	updateTextTile: async (a) => {
		const body = await readBody(a.request);
		await refuseUnlessAgentMade(a, "dashboard");
		return json(tileJson(await updateTextTile(libraryOf(a), a.id, body, libraryWriterOf(a))));
	},
	deleteTile: async (a) => {
		const body = await readBody(a.request);
		await refuseUnlessAgentMade(a, "dashboard");
		await deleteTile(libraryOf(a), a.id, body);
		return new Response(null, { status: 204 });
	},
	moveTile: async (a) => {
		const body = await readBody(a.request);
		await refuseUnlessAgentMade(a, "dashboard");
		// The dashboard it moves to changes too.
		const to = (body as { to_dashboard?: unknown } | null)?.to_dashboard;
		if (typeof to === "number") await refuseUnlessAgentMade(a, "dashboard", String(to));
		return json(dashboardJson(await moveTile(libraryOf(a), a.id, body)));
	},
	copyTile: async (a) => {
		const body = await readBody(a.request);
		await refuseUnlessAgentMade(a, "dashboard");
		return json(dashboardJson(await copyTile(libraryOf(a), a.id, body)));
	},
	reorderTiles: async (a) => {
		const body = await readBody(a.request);
		await refuseUnlessAgentMade(a, "dashboard");
		return json(dashboardJson(await reorderTiles(libraryOf(a), a.id, body)));
	},
	// Share links (§5.47): the object's scope, then what the link would show, asked of the router.
	insightSharing: {
		holding: async (a, holds) =>
			json(await sharing.readSharing(shareOwnerOf(a, holds), "insight", a.id)),
	},
	updateInsightSharing: {
		holding: async (a, holds) => {
			const body = await readBody(a.request);
			await refuseUnlessShareable(a, holds, "insight", body);
			return json(await sharing.updateSharing(shareOwnerOf(a, holds), "insight", a.id, body));
		},
	},
	refreshInsightSharing: {
		holding: async (a, holds) => {
			await refuseUnlessShareable(a, holds, "insight");
			return json(await sharing.refreshSharing(shareOwnerOf(a, holds), "insight", a.id));
		},
	},
	createInsightSharePassword: async (a) => {
		const body = await readBodyOrNothing(a.request);
		await refuseUnlessAgentMade(a, "insight");
		return json(await sharing.createSharePassword(shareOwnerOf(a), "insight", a.id, body), 201);
	},
	deleteInsightSharePassword: async (a) => {
		await refuseUnlessAgentMade(a, "insight");
		await sharing.deleteSharePassword(shareOwnerOf(a), "insight", a.id, a.ids[1] ?? "");
		return new Response(null, { status: 204 });
	},
	dashboardSharing: {
		holding: async (a, holds) =>
			json(await sharing.readSharing(shareOwnerOf(a, holds), "dashboard", a.id)),
	},
	updateDashboardSharing: {
		holding: async (a, holds) => {
			const body = await readBody(a.request);
			await refuseUnlessShareable(a, holds, "dashboard", body);
			return json(await sharing.updateSharing(shareOwnerOf(a, holds), "dashboard", a.id, body));
		},
	},
	refreshDashboardSharing: {
		holding: async (a, holds) => {
			await refuseUnlessShareable(a, holds, "dashboard");
			return json(await sharing.refreshSharing(shareOwnerOf(a, holds), "dashboard", a.id));
		},
	},
	createDashboardSharePassword: async (a) => {
		const body = await readBodyOrNothing(a.request);
		await refuseUnlessAgentMade(a, "dashboard");
		return json(await sharing.createSharePassword(shareOwnerOf(a), "dashboard", a.id, body), 201);
	},
	deleteDashboardSharePassword: async (a) => {
		await refuseUnlessAgentMade(a, "dashboard");
		await sharing.deleteSharePassword(shareOwnerOf(a), "dashboard", a.id, a.ids[1] ?? "");
		return new Response(null, { status: 204 });
	},
	// What a share link shows, to anyone with it: the token is the credential.
	shared: (a) => sharing.answerShared(shareLinkOf(a), a.request, a.id),
	unlockShared: async (a) =>
		sharing.unlockShared(shareLinkOf(a), a.request, a.id, await readBody(a.request)),
	// Insight alerts (§5.29): one the token may not ask the question of is not there.
	listAlerts: {
		holding: async (a, holds) => {
			const listed = await listAlerts(
				libraryOf(a),
				a.url,
				holds,
				listedLiveAlerts(libraryOf(a), holds, a.now()),
			);
			// Each alert's own destinations' kinds, where asked: reading where alerts tell is
			// reading destinations.
			if (a.url.searchParams.get("destinations") !== "true") return json(listed);
			if (!holds("hog_function:read")) throw missingScope("hog_function:read");
			const functions = a.options.flags ? await a.options.flags.listHogFunctions() : [];
			return json(withDestinationTypes(listed, functions));
		},
	},
	createAlert: choosing({
		read: async (a) => {
			const body = await readBody(a.request);
			// A live alert counts events as they are stored, and watches no insight (§5.29).
			if (isLiveRequest(body)) return { live: readNewLiveAlert(body, a.now()) };
			const request = readNewAlert(body, a.now());
			return { request, question: await questionOfWrite(libraryOf(a), request.input.insight) };
		},
		// Making one asks its question at every check: what the question needs, the token needs.
		scope: (read) => (read.live ? LIVE_ALERT_SCOPE : savedQuestionScope(read.question)),
		handle: async (a, read) => {
			const library = libraryOf(a);
			// A limited credential's alerts are held to agents' own limits too.
			const caps = await alertCapsOf(a);
			if (read.live) {
				const made = await createLiveAlert(
					library,
					a.options.flags,
					read.live,
					libraryWriterOf(a),
					caps,
				);
				await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
				return json(liveAlertJson(made, a.now()), 201);
			}
			// An SQL alert is priced as its check would be now, refused over budget before it is kept.
			const estimate = pricedAtWrite(read.question)
				? await alertWriteEstimate(
						a,
						await createAlert(library, read.request, libraryWriterOf(a), { dry: true, caps }),
					)
				: undefined;
			return json(
				alertJson(
					await createAlert(library, read.request, libraryWriterOf(a), { caps }),
					undefined,
					estimate,
				),
				201,
			);
		},
	}),
	simulateAlert: choosing({
		read: async (a) => readSimulation(libraryOf(a), await readBody(a.request)),
		scope: (read) => savedQuestionScope(read.insight.question),
		handle: async (a, read) => {
			const asking = answering(a.env, a.options, a.now);
			return json(
				await simulateAlert(
					read,
					(question) => askSaved(a.env, a.options, question),
					{ now: a.now(), zone: asking.zone, weekStart: asking.weekStart },
					(question, options) => askSavedSql(a.env, a.options, question, options ?? {}),
				),
			);
		},
	}),
	alert: {
		holding: async (a, holds) => {
			const live = await visibleLiveAlert(libraryOf(a), a.id, holds);
			if (live) return json(liveAlertJson(live, a.now()));
			return json(await alertAt(libraryOf(a), a.id, a.url, a.now(), holds));
		},
	},
	liveAlertReading: {
		holding: async (a, holds) => {
			const files = a.options.tableFiles;
			return json(
				await liveReadingAt(
					libraryOf(a),
					a.id,
					a.now(),
					holds,
					files && (async () => (await files("events")).committed_at),
				),
			);
		},
	},
	updateAlert: choosing({
		read: async (a) => {
			const body = await readBody(a.request);
			if (await libraryOf(a).liveAlert(a.id)) return { live: readLiveChange(body, a.now()) };
			const change = readAlertChange(body, a.now());
			return { change, question: await questionOfWrite(libraryOf(a), change.insight, a.id) };
		},
		scope: (read) => (read.live ? LIVE_ALERT_SCOPE : savedQuestionScope(read.question)),
		handle: async (a, read) => {
			await refuseUnlessAgentMade(a, "alert");
			const library = libraryOf(a);
			const caps = await alertCapsOf(a);
			if (read.live) {
				const changed = await updateLiveAlert(
					library,
					a.options.flags,
					a.id,
					read.live,
					libraryWriterOf(a),
					caps,
				);
				await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
				return json(liveAlertJson(changed, a.now()));
			}
			const estimate = pricedAtWrite(read.question)
				? await alertWriteEstimate(
						a,
						await updateAlert(library, a.id, read.change, libraryWriterOf(a), () => true, {
							dry: true,
							caps,
						}),
					)
				: undefined;
			return json(
				alertJson(
					await updateAlert(library, a.id, read.change, libraryWriterOf(a), () => true, { caps }),
					undefined,
					estimate,
				),
			);
		},
	}),
	deleteAlert: {
		holding: async (a, holds) => {
			await refuseUnlessAgentMade(a, "alert");
			if (await visibleLiveAlert(libraryOf(a), a.id, holds)) {
				await deleteLiveAlert(libraryOf(a), a.options.flags, a.id, a.now());
				await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
				return new Response(null, { status: 204 });
			}
			const swept = await deleteAlert(libraryOf(a), a.options.flags, a.id, a.now(), holds);
			if (swept > 0) await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
			return new Response(null, { status: 204 });
		},
	},
	testAlertDelivery: {
		holding: async (a, holds) =>
			json(
				await testAlertDelivery(
					libraryOf(a),
					a.options.flags,
					a.options.alerts,
					a.id,
					projectOf(a.env),
					a.now(),
					holds,
				),
				202,
			),
	},
	alertDestinations: {
		holding: async (a, holds) =>
			json(await listAlertDestinations(alertDestinationsOf(a, holds), a.id)),
	},
	createAlertDestination: {
		holding: async (a, holds) => {
			const body = await readBody(a.request);
			if (isLimited(a.caller) && body && typeof body === "object" && "slack_code" in body)
				throw new ApiError(403, {
					type: "permission_denied",
					code: "forbidden",
					detail: "Connect Slack with an unrestricted alert writer.",
				});
			const made = await createAlertDestination(
				{ ...alertDestinationsOf(a, holds), review: destinationReview(a) },
				a.id,
				body,
			);
			await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
			return json(made, 201);
		},
	},
	deleteAlertDestinations: {
		holding: async (a, holds) => {
			await refuseUnlessAgentMade(a, "alert");
			await deleteAlertDestinations(alertDestinationsOf(a, holds), a.id, await readBody(a.request));
			await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
			return new Response(null, { status: 204 });
		},
	},
	// Subscriptions (§5.40): kept in the library object, delivered through internal destinations.
	listSubscriptions: async (a) => json(await listSubscriptions(subscriptionsOf(a), a.url)),
	createSubscription: {
		holding: async (a, holds) => {
			const request = readNewSubscription(await readBody(a.request));
			return json(
				await createSubscription(subscriptionsOf(a, holds), request, libraryWriterOf(a)),
				201,
			);
		},
	},
	subscription: async (a) => json(await subscriptionAt(subscriptionsOf(a), a.id)),
	updateSubscription: {
		holding: async (a, holds) => {
			const request = readSubscriptionChange(await readBody(a.request));
			return json(
				await updateSubscription(subscriptionsOf(a, holds), a.id, request, libraryWriterOf(a)),
			);
		},
	},
	testSubscriptionDelivery: {
		holding: async (a, holds) =>
			json(await testSubscriptionDelivery(subscriptionsOf(a, holds), a.id), 202),
	},
	subscriptionDeliveries: async (a) =>
		json(await subscriptionDeliveries(subscriptionsOf(a), a.id, a.url)),
	subscriptionDelivery: async (a) =>
		json(await subscriptionDeliveryAt(subscriptionsOf(a), a.id, a.ids[1] ?? "")),
	// Campaign links (§5.71).
	listLinks: async (a) =>
		json(await linksApi.listLinks(libraryOf(a), a.url, await linkAddresses(a))),
	createLink: async (a) => {
		const input = linksApi.readNewLink(await readBody(a.request));
		await refuseForeignLink(a, input.fields.url);
		const link = await linksApi.createLink(libraryOf(a), input, libraryWriterOf(a));
		await recordLink(a, "created", null, link);
		return json(linksApi.linkJson(link, await linkAddresses(a)), 201);
	},
	link: async (a) =>
		json(linksApi.linkJson(await linksApi.linkAt(libraryOf(a), a.id), await linkAddresses(a))),
	updateLink: async (a) => {
		const fields = linksApi.readLinkChange(await readBody(a.request));
		if (isLimited(a.caller)) {
			// One not there is the write's to answer, 404; a person's is asked of a person (§5.45).
			const current = await linksApi.linkAt(libraryOf(a), a.id);
			if (!current.agent_made) {
				throw new agentWrites.PolicyRefusal(
					notMadeByAgents(`the link \`${current.key}\``),
					a.now(),
				);
			}
			if (fields.url !== undefined && fields.url !== current.url) {
				await refuseForeignLink(a, fields.url);
			}
		}
		const { link, before } = await linksApi.updateLink(
			libraryOf(a),
			a.id,
			fields,
			libraryWriterOf(a),
		);
		if (linksApi.linkChanged(before, link)) await recordLink(a, "updated", before, link);
		return json(linksApi.linkJson(link, await linkAddresses(a)));
	},
	listAnnotations: async (a) => json(await listAnnotations(libraryOf(a), a.url, clockOf(a))),
	createAnnotation: async (a) =>
		json(
			annotationJson(
				await createAnnotation(libraryOf(a), await readBody(a.request), libraryWriterOf(a)),
			),
			201,
		),
	annotation: async (a) => json(annotationJson(await annotationAt(libraryOf(a), a.id))),
	updateAnnotation: async (a) =>
		json(
			annotationJson(
				await updateAnnotation(libraryOf(a), a.id, await readBody(a.request), libraryWriterOf(a)),
			),
		),
	listNotebooks: async (a) =>
		json(await listNotebooks(libraryOf(a), a.url, clockOf(a), a.caller.id)),
	createNotebook: async (a) =>
		json(
			notebookJson(
				await createNotebook(libraryOf(a), await readNotebookBody(a.request), libraryWriterOf(a)),
			),
			201,
		),
	notebook: (a) => notebookAt(libraryOf(a), a.id, a.request),
	updateNotebook: async (a) =>
		json(
			notebookJson(
				await updateNotebook(
					libraryOf(a),
					a.id,
					await readNotebookBody(a.request),
					libraryWriterOf(a),
				),
			),
		),
	notebookRevisions: async (a) => json(await notebookRevisions(libraryOf(a), a.id)),
	notebookRevision: async (a) => json(await notebookRevision(libraryOf(a), a.id, a.ids[1] ?? "")),
	listRecordingPlaylists: async (a) =>
		json(await listPlaylists(libraryOf(a), a.url, clockOf(a), a.caller.id, () => metered(a))),
	createRecordingPlaylist: async (a) =>
		json(
			playlistJson(
				await createPlaylist(libraryOf(a), await readBody(a.request), libraryWriterOf(a)),
			),
			201,
		),
	recordingPlaylist: async (a) => {
		const store = libraryOf(a);
		const found = await playlistAt(store, a.id, a.now());
		const sessions = found.is_synthetic
			? await syntheticCount(store, found.short_id, () => metered(a))
			: null;
		return json(playlistJson(found, sessions));
	},
	updateRecordingPlaylist: async (a) =>
		json(
			playlistJson(
				await updatePlaylist(libraryOf(a), a.id, await readBody(a.request), libraryWriterOf(a)),
			),
		),
	recordingPlaylistRecordings: async (a) => {
		const store = libraryOf(a);
		recordingsOf(a.options);
		const question = await playlistQuestion(store, a.id, a.url, () => metered(a), clockOf(a));
		if (!question) return json(NO_RECORDINGS);
		return askRecordings(question, await prepared(a, question));
	},
	pinRecordings: async (a) =>
		json(
			await pinRecordings(
				libraryOf(a),
				a.id,
				await readBody(a.request),
				a.options.recordings,
				projectOf(a.env),
				a.now(),
			),
		),
	unpinRecordings: async (a) =>
		json(await unpinRecordings(libraryOf(a), a.id, await readBody(a.request))),
	pinRecording: async (a) =>
		json(
			await pinRecording(
				libraryOf(a),
				a.id,
				a.ids[1] ?? "",
				a.options.recordings,
				projectOf(a.env),
				a.now(),
			),
		),
	unpinRecording: async (a) => json(await unpinRecording(libraryOf(a), a.id, a.ids[1] ?? "")),
	// Endpoints (§5.36): kept in the library object; a change is seen here at once.
	listEndpoints: async (a) => json(await listEndpoints(libraryOf(a), a.url)),
	createEndpoint: choosing({
		read: (a) => readBody(a.request),
		// Making one needs what its query needs: SQL's, or a question's.
		scope: endpointScope,
		handle: async (a, body) => {
			const made = await createEndpoint(libraryOf(a), body, libraryWriterOf(a), endpointWriting(a));
			await forgetEndpoint(a.options.endpointCache, projectOf(a.env), made.endpoint.name);
			return json(endpointJson(made), 201);
		},
	}),
	endpoint: async (a) => json(await endpointAt(libraryOf(a), a.id, a.url)),
	updateEndpoint: {
		holding: async (a, holds) => {
			const { view, targeted } = await updateEndpoint(
				libraryOf(a),
				a.id,
				await readBody(a.request),
				a.url,
				libraryWriterOf(a),
				endpointWriting(a),
				holds,
			);
			await forgetEndpoint(a.options.endpointCache, projectOf(a.env), a.id);
			return json(targeted ? versionJson(view) : endpointJson(view));
		},
	},
	deleteEndpoint: async (a) => {
		if (!(await libraryOf(a).deleteEndpoint(a.id, a.now())))
			throw notFound(`there is no endpoint named ${a.id}`);
		await forgetEndpoint(a.options.endpointCache, projectOf(a.env), a.id);
		return new Response(null, { status: 204 });
	},
	runEndpoint: async (a) =>
		runEndpoint(a.id, await runInputOf(a.request, a.url, MAX_BODY_BYTES), endpointRunning(a)),
	runEndpointByGet: async (a) =>
		runEndpoint(a.id, await runInputOf(a.request, a.url, MAX_BODY_BYTES), endpointRunning(a)),
	endpointVersions: async (a) => json(await endpointVersions(libraryOf(a), a.id, a.url)),
	endpointOpenApi: async (a) =>
		json(await endpointDocument(libraryOf(a), a.id, a.url, siteUrlOf(a))),
	endpointLogs: async (a) => json(await endpointLogs(libraryOf(a), a.id, a.url, a.now())),
	endpointUsage: async (a) => json(await endpointUsage(libraryOf(a), a.url, clockOf(a))),
	// Skills (§5.44): Plovent's own to any token; the project's, in the library object, with `llm_skill:read`.
	listSkills: { holding: async (a, holds) => json(await listSkills(skillsOf(a, holds), a.url)) },
	createSkill: async (a) =>
		json(await createSkill(skillsOf(a), await readBody(a.request, MAX_NOTEBOOK_BODY_BYTES)), 201),
	skill: { holding: async (a, holds) => json(await skillAt(skillsOf(a, holds), a.id, a.url)) },
	publishSkill: async (a) =>
		json(await publishSkill(skillsOf(a), a.id, await readBody(a.request, MAX_NOTEBOOK_BODY_BYTES))),
	archiveSkill: async (a) => {
		await archiveSkill(skillsOf(a), a.id);
		return new Response(null, { status: 204 });
	},
	skillVersions: async (a) => json(await skillVersions(skillsOf(a), a.id, a.url)),
	createSkillFile: async (a) =>
		json(
			await createSkillFile(skillsOf(a), a.id, await readBody(a.request, MAX_NOTEBOOK_BODY_BYTES)),
			201,
		),
	renameSkillFile: async (a) =>
		json(await renameSkillFile(skillsOf(a), a.id, await readBody(a.request))),
	duplicateSkill: async (a) =>
		json(await duplicateSkill(skillsOf(a), a.id, await readBody(a.request), a.url), 201),
	renameSkill: async (a) => json(await renameSkill(skillsOf(a), a.id, await readBody(a.request))),
	skillFile: {
		holding: async (a, holds) =>
			json(await skillFile(skillsOf(a, holds), a.id, a.ids[1] ?? "", a.url)),
	},
	deleteSkillFile: async (a) =>
		json(await deleteSkillFile(skillsOf(a), a.id, a.ids[1] ?? "", a.url)),
	// Prompts (§5.42): kept in the library object, PostHog's managed prompts.
	listPrompts: async (a) => json(await promptsApi.listPrompts(promptsOf(a), a.url)),
	createPrompt: async (a) =>
		json(
			await promptsApi.createPrompt(
				promptsOf(a),
				await readBody(a.request, MAX_NOTEBOOK_BODY_BYTES),
			),
			201,
		),
	prompt: async (a) => json(await promptsApi.promptAt(promptsOf(a), a.id, a.url)),
	publishPrompt: async (a) =>
		json(
			await promptsApi.publishPrompt(
				promptsOf(a),
				a.id,
				await readBody(a.request, MAX_NOTEBOOK_BODY_BYTES),
			),
		),
	promptVersions: async (a) => json(await promptsApi.promptVersions(promptsOf(a), a.id, a.url)),
	archivePrompt: async (a) => {
		await promptsApi.archivePrompt(promptsOf(a), a.id);
		return new Response(null, { status: 204 });
	},
	duplicatePrompt: async (a) =>
		json(await promptsApi.duplicatePrompt(promptsOf(a), a.id, await readBody(a.request)), 201),
	setPromptLabel: async (a) => {
		const set = await promptsApi.setPromptLabel(
			promptsOf(a),
			a.id,
			a.ids[1] ?? "",
			await readBody(a.request),
		);
		return json(set.body, set.status);
	},
	deletePromptLabel: async (a) => {
		await promptsApi.deletePromptLabel(promptsOf(a), a.id, a.ids[1] ?? "");
		return new Response(null, { status: 204 });
	},
	listHogFunctions: async (a) => json(await listHogFunctions(a.url, flagsOf(a), destinationsOf(a))),
	createHogFunction: async (a) => {
		const store = flagsOf(a);
		const deps = destinationsOf(a);
		const body = await readBody(a.request, MAX_HOG_FUNCTION_BODY_BYTES);
		const fn = await writeHogFunction(body, null, store, deps, {
			...writerOf(a),
			review: destinationReview(a),
		});
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(await hogFunctionOut(fn, deps), 201);
	},
	hogFunction: async (a) =>
		json(await hogFunctionOut(await hogFunctionAt(flagsOf(a), a.id), destinationsOf(a))),
	updateHogFunction: async (a) => {
		const store = flagsOf(a);
		const deps = destinationsOf(a);
		const body = await readBody(a.request, MAX_HOG_FUNCTION_BODY_BYTES);
		// A deleted function is found only to be brought back.
		const undeleting = (body as { deleted?: unknown } | null)?.deleted === false;
		const current = await hogFunctionAt(store, a.id, undeleting);
		const fn = await writeHogFunction(body, current, store, deps, {
			...writerOf(a),
			review: destinationReview(a),
		});
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(await hogFunctionOut(fn, deps));
	},
	invokeHogFunction: async (a) => {
		const store = flagsOf(a);
		const current = a.id === "new" ? null : await hogFunctionAt(store, a.id);
		const project = projectOf(a.env);
		const body = await readBody(a.request, MAX_HOG_FUNCTION_BODY_BYTES);
		// A mocked test sends nothing; a real one sends what a person never chose (§5.25).
		if (
			isLimited(a.caller) &&
			(body as { mock_async_functions?: unknown } | null)?.mock_async_functions === false
		) {
			throw new ApiError(403, {
				type: "permission_denied",
				code: "agent_real_send",
				detail:
					"A limited credential's test invocation sends nothing for real: leave `mock_async_functions` out, or `true`, to see what it would send. One with full access can send it.",
				extra: { template: a.caller.template ?? "custom", limited: true },
			});
		}
		return json(
			await invokeHogFunction(body, current, store, destinationsOf(a), {
				project,
				projectName: project,
				siteUrl: siteUrlOf(a),
				now: a.now(),
				newId: () => crypto.randomUUID(),
			}),
		);
	},
	testConversion: async (a) => {
		const fn = await hogFunctionAt(flagsOf(a), a.id);
		const body = await readBody(a.request, MAX_CONVERSION_TEST_BYTES);
		return json(
			await testHogFunctionConversion(body, fn, destinationsOf(a), {
				project: projectOf(a.env),
				now: a.now(),
				newId: () => crypto.randomUUID(),
				limited: isLimited(a.caller),
			}),
		);
	},
	hogFunctionLogs: async (a) =>
		json(
			await hogFunctionLogs(
				a.url,
				await hogFunctionAt(flagsOf(a), a.id),
				destinationsOf(a),
				a.now(),
			),
		),
	hogFunctionMetrics: async (a) =>
		json(
			await hogFunctionMetrics(
				a.url,
				await hogFunctionAt(flagsOf(a), a.id),
				destinationsOf(a),
				clockOf(a),
			),
		),
	hogFunctionMetricsTotals: async (a) =>
		json(
			await hogFunctionMetricsTotals(
				a.url,
				await hogFunctionAt(flagsOf(a), a.id),
				destinationsOf(a),
				clockOf(a),
			),
		),
	listHogFunctionTemplates: async (a) => json(await listTemplates(a.url, flagsOf(a))),
	listBatchExports: async (a) => json(await listBatchExports(batchExportsOf(a), projectOf(a.env))),
	createBatchExport: async (a) => {
		const deps = batchExportsOf(a);
		const exported = await writeBatchExport(deps, await readBody(a.request), null, writerOf(a));
		return json(await exportOut(deps, exported, projectOf(a.env)), 201);
	},
	batchExport: async (a) => {
		const deps = batchExportsOf(a);
		return json(await exportOut(deps, await exportAt(deps, a.id), projectOf(a.env)));
	},
	replaceBatchExport: async (a) => {
		const deps = batchExportsOf(a);
		const current = await exportAt(deps, a.id);
		const exported = await writeBatchExport(deps, await readBody(a.request), current, writerOf(a));
		return json(await exportOut(deps, exported, projectOf(a.env)));
	},
	updateBatchExport: async (a) => {
		const deps = batchExportsOf(a);
		const current = await exportAt(deps, a.id);
		const body = await readBody(a.request);
		const exported = await writeBatchExport(deps, body, current, writerOf(a), true);
		return json(await exportOut(deps, exported, projectOf(a.env)));
	},
	deleteBatchExport: async (a) => {
		const deps = batchExportsOf(a);
		await exportAt(deps, a.id);
		await deps.store.delete(a.id);
		return new Response(null, { status: 204 });
	},
	pauseBatchExport: async (a) => json(await pauseBatchExport(batchExportsOf(a), a.id, a.now())),
	unpauseBatchExport: async (a) =>
		json(await unpauseBatchExport(batchExportsOf(a), a.id, await readBody(a.request), a.now())),
	batchExportLogs: async (a) =>
		json(await batchExportLogs(batchExportsOf(a), a.id, a.url, a.now())),
	listBatchExportRuns: async (a) =>
		json(await listRuns(batchExportsOf(a), a.id, a.url, clockOf(a))),
	listBatchExportBackfills: async (a) =>
		json(await listBackfills(batchExportsOf(a), a.id, projectOf(a.env))),
	createBatchExportBackfill: async (a) =>
		json(await createBackfill(batchExportsOf(a), a.id, await readBody(a.request), a.now()), 201),
	batchExportRun: async (a) => json(runJson(await runAt(batchExportsOf(a), a.id))),
	retryBatchExportRun: async (a) => json(await retryRun(batchExportsOf(a), a.id), 201),
	cancelBatchExportRun: async (a) => json(await cancelRun(batchExportsOf(a), a.id)),
	batchExportBackfill: async (a) =>
		json(backfillJson(await backfillAt(batchExportsOf(a), a.id), projectOf(a.env))),
	cancelBatchExportBackfill: async (a) => json(await cancelBackfill(batchExportsOf(a), a.id)),
	listIntegrations: async (a) => json(await listIntegrations(batchExportsOf(a), a.url)),
	createIntegration: async (a) =>
		json(await createIntegration(batchExportsOf(a), await readBody(a.request), writerOf(a)), 201),
	integration: async (a) => json(integrationJson(await integrationAt(batchExportsOf(a), a.id))),
	deleteIntegration: async (a) => {
		await deleteIntegration(batchExportsOf(a), a.id);
		return new Response(null, { status: 204 });
	},
	listExternalDataSources: async (a) =>
		json(await warehouse.listSources(warehouseOf(a), a.url, importerOf(a))),
	createExternalDataSource: async (a) =>
		json(
			await warehouse.createSource(warehouseOf(a), await readBody(a.request), importerOf(a)),
			201,
		),
	externalDataSourceWizard: (a) => {
		warehouseOf(a);
		return warehouse.wizard(a.url);
	},
	externalDataSourceDatabaseSchema: async (a) =>
		json(await warehouse.databaseSchema(warehouseOf(a), await readBody(a.request))),
	externalDataSourcePrefix: async (a) => {
		await warehouse.checkSourcePrefix(warehouseOf(a), await readBody(a.request));
		return new Response(null, { status: 200 });
	},
	externalDataSource: async (a) =>
		json(await warehouse.getSource(warehouseOf(a), a.id, importerOf(a))),
	updateExternalDataSource: async (a) =>
		json(
			await warehouse.updateSource(warehouseOf(a), a.id, await readBody(a.request), importerOf(a)),
		),
	deleteExternalDataSource: async (a) => {
		await warehouse.deleteSource(warehouseOf(a), a.id, importerOf(a));
		return new Response(null, { status: 204 });
	},
	reloadExternalDataSource: async (a) => {
		await warehouse.reloadSource(warehouseOf(a), a.id, importerOf(a));
		return new Response(null, { status: 200 });
	},
	refreshExternalDataSourceSchemas: async (a) =>
		json(await warehouse.refreshSchemas(warehouseOf(a), a.id, importerOf(a))),
	updateExternalDataSourceRevenueConfig: async (a) =>
		json(
			await warehouse.updateRevenueConfig(
				warehouseOf(a),
				a.id,
				await readBody(a.request),
				importerOf(a),
			),
		),
	bulkUpdateExternalDataSchemas: async (a) =>
		json(
			await warehouse.bulkUpdateSchemas(
				warehouseOf(a),
				a.id,
				await readBody(a.request),
				importerOf(a),
			),
		),
	externalDataSourceJobs: async (a) =>
		json(await warehouse.sourceJobs(warehouseOf(a), a.id, a.url)),
	externalDataSourceWebhookInfo: async (a) =>
		json(await webhooks.webhookInfo(warehouseOf(a), a.id, importerOf(a))),
	createExternalDataSourceWebhook: async (a) =>
		json(
			await webhooks.createWebhook(
				warehouseOf(a),
				a.id,
				{ publicUrl: a.env.PUBLIC_URL, project: a.project?.id ?? null },
				importerOf(a),
			),
		),
	updateExternalDataSourceWebhookInputs: async (a) =>
		json(
			await webhooks.updateWebhookInputs(
				warehouseOf(a),
				a.id,
				await readBody(a.request),
				importerOf(a),
			),
		),
	deleteExternalDataSourceWebhook: async (a) =>
		json(await webhooks.deleteWebhook(warehouseOf(a), a.id, importerOf(a))),
	// Stripe's deliveries: no token, the signature the credential (§5.27).
	stripeWebhook: (a) =>
		webhooks.handleStripeWebhook(
			a.options.warehouse,
			a.id,
			a.request,
			a.now(),
			a.project?.id ?? null,
		),
	listExternalDataSchemas: async (a) =>
		json(await warehouse.listSchemas(warehouseOf(a), a.url, importerOf(a))),
	externalDataSchema: async (a) =>
		json(await warehouse.getSchema(warehouseOf(a), a.id, importerOf(a))),
	updateExternalDataSchema: async (a) =>
		json(
			await warehouse.updateSchema(warehouseOf(a), a.id, await readBody(a.request), importerOf(a)),
		),
	deleteExternalDataSchema: async (a) => {
		await warehouse.deleteSchema(warehouseOf(a), a.id, importerOf(a));
		return new Response(null, { status: 204 });
	},
	reloadExternalDataSchema: async (a) => {
		await warehouse.reloadSchema(warehouseOf(a), a.id, importerOf(a));
		return new Response(null, { status: 200 });
	},
	resyncExternalDataSchema: async (a) => {
		await warehouse.resyncSchema(warehouseOf(a), a.id, importerOf(a));
		return new Response(null, { status: 200 });
	},
	cancelExternalDataSchema: async (a) => {
		const corrected = await warehouse.cancelSchemaSync(warehouseOf(a), a.id, importerOf(a));
		return corrected ? json(corrected) : new Response(null, { status: 200 });
	},
	deleteExternalDataSchemaData: async (a) => {
		await warehouse.deleteSchemaData(warehouseOf(a), a.id, importerOf(a));
		return new Response(null, { status: 200 });
	},
	externalDataSchemaIncrementalFields: async (a) =>
		json(await warehouse.incrementalFields(warehouseOf(a), a.id)),
	externalDataSchemaLogs: async (a) =>
		json(await warehouse.schemaLogs(warehouseOf(a), a.id, a.url, a.now())),
	hogFunctionTemplate: (a) => json(templateAt(a.id)),
	// AI evaluations (§5.43): each handler is given the request as an `EvaluationRoute`.
	listEvaluations: async (a) => evaluationsApi.listEvaluations(evaluationRoute(a)),
	createEvaluation: async (a) => evaluationsApi.createEvaluation(evaluationRoute(a)),
	testEvaluationHog: readingGenerations(evaluationsApi.testEvaluationHog),
	evaluation: async (a) => evaluationsApi.evaluation(evaluationRoute(a)),
	updateEvaluation: async (a) => evaluationsApi.updateEvaluation(evaluationRoute(a)),
	listEvaluationBackfills: async (a) =>
		evaluationBackfillsApi.listEvaluationBackfills(evaluationRoute(a)),
	createEvaluationBackfill: readingGenerations(evaluationBackfillsApi.createEvaluationBackfill),
	estimateEvaluationBackfill: readingGenerations(evaluationBackfillsApi.estimateEvaluationBackfill),
	evaluationBackfill: async (a) => evaluationBackfillsApi.evaluationBackfill(evaluationRoute(a)),
	cancelEvaluationBackfill: async (a) =>
		evaluationBackfillsApi.cancelEvaluationBackfill(evaluationRoute(a)),
	runEvaluation: readingGenerations(evaluationsApi.runEvaluation),
	listEvaluationDirectories: async (a) =>
		evaluationsApi.listEvaluationDirectories(evaluationRoute(a)),
	createEvaluationDirectory: async (a) =>
		evaluationsApi.createEvaluationDirectory(evaluationRoute(a)),
	updateEvaluationDirectory: async (a) =>
		evaluationsApi.updateEvaluationDirectory(evaluationRoute(a)),
	deleteEvaluationDirectory: async (a) =>
		evaluationsApi.deleteEvaluationDirectory(evaluationRoute(a)),
	evaluationConfig: async (a) => evaluationsApi.evaluationConfig(evaluationRoute(a)),
	updateEvaluationConfig: async (a) => evaluationsApi.updateEvaluationConfig(evaluationRoute(a)),
	listLlmModels: async (a) => evaluationsApi.listLlmModels(evaluationRoute(a)),
	listEvaluationTemplates: async (a) => evaluationsApi.listEvaluationTemplates(evaluationRoute(a)),
	listLlmProviderKeys: async (a) => providerKeysApi.listLlmProviderKeys(evaluationRoute(a)),
	createLlmProviderKey: async (a) => providerKeysApi.createLlmProviderKey(evaluationRoute(a)),
	llmProviderKey: async (a) => providerKeysApi.llmProviderKey(evaluationRoute(a)),
	updateLlmProviderKey: async (a) => providerKeysApi.updateLlmProviderKey(evaluationRoute(a)),
	deleteLlmProviderKey: async (a) => providerKeysApi.deleteLlmProviderKey(evaluationRoute(a)),
	validateLlmProviderKey: async (a) => providerKeysApi.validateLlmProviderKey(evaluationRoute(a)),
	llmProviderKeyDependents: async (a) =>
		providerKeysApi.llmProviderKeyDependents(evaluationRoute(a)),
	checkLlmProviderKey: async (a) => providerKeysApi.checkLlmProviderKey(evaluationRoute(a)),
	listScoreDefinitions: async (a) => scoreDefinitionsApi.listScoreDefinitions(evaluationRoute(a)),
	createScoreDefinition: async (a) => scoreDefinitionsApi.createScoreDefinition(evaluationRoute(a)),
	scoreDefinition: async (a) => scoreDefinitionsApi.scoreDefinition(evaluationRoute(a)),
	updateScoreDefinition: async (a) => scoreDefinitionsApi.updateScoreDefinition(evaluationRoute(a)),
	newScoreDefinitionVersion: async (a) =>
		scoreDefinitionsApi.newScoreDefinitionVersion(evaluationRoute(a)),
	scoreDefinitionVersions: async (a) =>
		scoreDefinitionsApi.scoreDefinitionVersions(evaluationRoute(a)),
	scoreDefinitionVersion: async (a) =>
		scoreDefinitionsApi.scoreDefinitionVersion(evaluationRoute(a)),
	recording: async (a) => json(await getRecording(a.id, recordingsOf(a.options), metered(a))),
	recordingCloudflare: async (a) => {
		// The traces view in the project's own account, where its Cloudflare connection names it.
		const connection = a.options.issues
			? await a.options.issues.cloudflareConnection().catch(() => null)
			: null;
		const answer = await recordingCloudflare(
			a.id,
			recordingsOf(a.options),
			projectOf(a.env),
			a.now(),
			CLOUDFLARE_OBSERVABILITY,
			cloudflareTracesUrl(connection?.account_id),
		);
		// And the Worker's errors in the session, where the project's Cloudflare connection recorded them.
		const session = answer["session.id"] as string;
		const rows = a.options.issues
			? await serverOccurrences(a.options.issues, { session_ids: [session], limit: 100 })
			: [];
		const search = new Set(answer.search as string[]);
		for (const row of rows) if (row.ray_id) search.add(rayTerm(row.ray_id));
		return json({
			...answer,
			occurrences: rows.map(cloudflareOccurrenceJson),
			search: [...search],
		});
	},
	recordingTimeline: async (a) => {
		const recordings = recordingsOf(a.options);
		// What the project's settings say recordings mask, where the site's SDK says nothing (§5.16).
		const settings = a.options.flags ? settingsOf(await a.options.flags.projectSettings()) : null;
		return json(
			await recordingTimeline(
				a.id,
				a.url,
				recordings,
				metered(a),
				settings?.session_recording_masking_config ?? null,
			),
		);
	},
	recordingSnapshots: (a) =>
		recordingSnapshots(a.id, a.url, recordingsOf(a.options), projectOf(a.env), a.now()),
	deleteRecording: (a) => removeRecording(a.id, recordingsOf(a.options), projectOf(a.env), a.now()),
	listFeatures: async (a) => {
		const store = flagsOf(a);
		const [features, listed] = await Promise.all([store.listFeatures(), store.list()]);
		const flags = new Map(listed.flags.map((flag) => [flag.id, flag]));
		return json({ early_access_features: features.map((one) => featureJson(one, flags)) });
	},
	createFeature: async (a) => {
		const parsed = v.safeParse(FeatureRequest, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "an early access feature");
		const { _create_in_folder: _folder, ...fields } = parsed.output;
		const store = flagsOf(a);
		// A limited credential's, judged by whom its flag would reach (§5.45).
		await ownerPolicy.guardOwnerWrite(writesAsked(a), {
			op: "create_feature",
			fields,
			by: a.caller.id,
			now: a.now(),
		});
		const written = await store.createFeature(fields, a.caller.id, a.now(), recordedAs(a));
		if ("refused" in written) throw refused(written.refused);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(await featureAnswer(written.feature, store), 201);
	},
	feature: async (a) => {
		const store = flagsOf(a);
		const found = await store.getFeature(surveyIdOf(a.id));
		if (!found) throw noFeature(a.id);
		return json(await featureAnswer(found, store));
	},
	updateFeature: async (a) => {
		const parsed = v.safeParse(FeatureChange, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "a change to an early access feature");
		const store = flagsOf(a);
		await ownerPolicy.guardOwnerWrite(writesAsked(a), {
			op: "update_feature",
			id: surveyIdOf(a.id),
			fields: parsed.output,
			by: a.caller.id,
			now: a.now(),
		});
		const written = await store.updateFeature(
			surveyIdOf(a.id),
			parsed.output,
			a.caller.id,
			a.now(),
			recordedAs(a),
		);
		if (!written) throw noFeature(a.id);
		if ("refused" in written) throw refused(written.refused);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(await featureAnswer(written.feature, store));
	},
	deleteFeature: async (a) => {
		const deleted = await flagsOf(a).deleteFeature(surveyIdOf(a.id), a.now(), recordedAs(a));
		if (!deleted) throw noFeature(a.id);
		if ("refused" in deleted) throw refused(deleted.refused);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return new Response(null, { status: 204 });
	},
	listWebExperiments: async (a) => {
		const store = flagsOf(a);
		const [experiments, listed] = await Promise.all([store.listWebExperiments(), store.list()]);
		const flags = new Map(listed.flags.map((flag) => [flag.id, flag]));
		return json({
			web_experiments: experiments.map((one) => webExperimentAnswerOf(one, flags)),
		});
	},
	createWebExperiment: async (a) => {
		const parsed = v.safeParse(WebExperimentRequest, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "a web experiment");
		const store = flagsOf(a);
		// A limited credential's: held to the agent policy as an experiment is (§5.45).
		const fields = await ownerPolicy.webExperimentGuard(writesAsked(a)).create(parsed.output);
		const written = await store.createWebExperiment(fields, a.caller.id, a.now(), recordedAs(a));
		if ("refused" in written) throw refused(written.refused);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(await webExperimentAnswer(written.experiment, store), 201);
	},
	webExperiment: async (a) => {
		const store = flagsOf(a);
		const found = await store.getWebExperiment(webExperimentIdOf(a.id));
		if (!found) throw noWebExperiment(a.id);
		return json(await webExperimentAnswer(found, store));
	},
	updateWebExperiment: async (a) => {
		const id = webExperimentIdOf(a.id);
		const parsed = v.safeParse(WebExperimentChange, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "a change to a web experiment");
		const store = flagsOf(a);
		await ownerPolicy.webExperimentGuard(writesAsked(a)).update(id, parsed.output);
		const written = await store.updateWebExperiment(id, parsed.output, a.now(), recordedAs(a));
		if (!written) throw noWebExperiment(a.id);
		if ("refused" in written) throw refused(written.refused);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(await webExperimentAnswer(written.experiment, store));
	},
	deleteWebExperiment: async (a) => {
		await ownerPolicy.webExperimentGuard(writesAsked(a)).remove(webExperimentIdOf(a.id));
		const deleted = await flagsOf(a).deleteWebExperiment(
			webExperimentIdOf(a.id),
			a.now(),
			recordedAs(a),
		);
		if (!deleted) throw noWebExperiment(a.id);
		if ("refused" in deleted) throw refused(deleted.refused);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return new Response(null, { status: 204 });
	},
	launchWebExperiment: (a) => webExperimentLifecycle(a, "launch"),
	endWebExperiment: (a) => webExperimentLifecycle(a, "end"),
	// Saved experiments (§5.39): `savedexperiments.ts`.
	listExperiments: (a) => experimentsApi.listExperiments(experimentsAsked(a)),
	createExperiment: (a) => experimentsApi.createExperiment(experimentsAsked(a)),
	// How long one needs (§5.39): `experimentestimate.ts`, reading events only where it measures.
	estimateExperiment: choosing({
		read: (a) => estimates.readEstimate(a.request),
		scope: (body) => (estimates.estimateReads(body) ? "query:read" : "experiment:read"),
		handle: (a, body) => estimates.estimateExperiment(experimentsAsked(a), body),
	}),
	savedExperimentEstimate: choosing({
		read: () => null,
		scope: () => "query:read",
		handle: (a) => estimates.estimateSavedExperiment(experimentsAsked(a)),
	}),
	// Its check for search engines (§5.39): `seocheck.ts`, its pages and hosts read from events.
	experimentsSeoCheck: choosing({
		read: (a) => readBodyOrNothing(a.request),
		scope: () => "query:read",
		handle: (a, body) => seoCheck.checkExperimentSeo(seoAsked(a, body, undefined)),
	}),
	experimentSeoCheck: choosing({
		read: (a) => readBodyOrNothing(a.request),
		scope: () => "query:read",
		handle: (a, body) => seoCheck.checkExperimentSeo(seoAsked(a, body, a.id)),
	}),
	// A site's readiness for agents: `agentreadiness.ts`, on the project's own hosts.
	agentReadiness: async (a) =>
		json(
			await checkAgentReadiness({
				body: await readBodyOrNothing(a.request),
				now: a.now(),
				ask: async (question) => ask(question, await prepared(a, question)),
				hosts: () => siteHosts(a),
				fetch: a.options.seoFetch ?? ((url, init) => fetch(url, init)),
			}),
		),
	experiment: (a) => experimentsApi.experimentAt(experimentsAsked(a)),
	updateExperiment: (a) => experimentsApi.updateExperiment(experimentsAsked(a)),
	launchExperiment: (a) => experimentsApi.launchExperiment(experimentsAsked(a)),
	endExperiment: (a) => experimentsApi.endExperiment(experimentsAsked(a)),
	shipExperimentVariant: (a) => experimentsApi.shipVariant(experimentsAsked(a)),
	pauseExperiment: (a) => experimentsApi.pauseExperiment(experimentsAsked(a)),
	addExperimentArm: (a) => experimentsApi.addExperimentArm(experimentsAsked(a)),
	setExperimentRollout: (a) => agentWrites.setExperimentRollout(writesAsked(a)),
	experimentActivity: (a) => agentWrites.experimentActivity(writesAsked(a)),
	experimentGuardrails: (a) => guardrails.experimentGuardrails(writesAsked(a)),
	setExperimentGuardrails: (a) =>
		guardrails.setExperimentGuardrails(writesAsked(a), agentWrites.restoreCutVariants),
	resumeExperiment: (a) => experimentsApi.resumeExperiment(experimentsAsked(a)),
	resetExperiment: (a) => experimentsApi.resetExperiment(experimentsAsked(a)),
	archiveExperiment: choosing({
		read: (a) => experimentsApi.archiveDisables(a.request),
		scope: (disables) => (disables ? "feature_flag:write" : "experiment:write"),
		handle: (a) => experimentsApi.archiveExperiment(experimentsAsked(a)),
	}),
	unarchiveExperiment: (a) => experimentsApi.unarchiveExperiment(experimentsAsked(a)),
	duplicateExperiment: (a) => experimentsApi.duplicateExperiment(experimentsAsked(a)),
	experimentExposureCohort: choosing({
		read: () => null,
		scope: () => "cohort:write",
		handle: async (a) => {
			const realtime = await realtimeOf(a);
			return experimentsApi.exposureCohort(experimentsAsked(a), (cohort) =>
				cohortJson(cohort as StoredCohort, realtime),
			);
		},
	}),
	experimentResults: choosing({
		read: () => null,
		scope: () => "query:read",
		handle: (a) => experimentsApi.experimentResults(experimentsAsked(a)),
	}),
	// Routers (§5.62): `routers.ts`, over the experiments' own store.
	listRouters: (a) => routersApi.listRouters(experimentsAsked(a)),
	createRouter: (a) => routersApi.createRouter(experimentsAsked(a)),
	router: (a) => routersApi.routerAt(experimentsAsked(a)),
	updateRouter: (a) => routersApi.updateRouter(experimentsAsked(a)),
	simulateRouter: (a) => routersApi.simulate(experimentsAsked(a)),
	routerResults: choosing({
		read: () => null,
		scope: () => "query:read",
		// Its arms beside the spend of the ads its routes name (§5.66).
		handle: (a) =>
			routersApi.routerResults(
				experimentsAsked(a),
				adRoutingApi.routerAds(metered(a), () =>
					adsApi.adSqlTables(a.options.ads, projectOf(a.env)),
				),
			),
	}),
	experimentTimeseries: choosing({
		read: () => null,
		scope: () => "query:read",
		handle: (a) => experimentsApi.experimentTimeseries(experimentsAsked(a)),
	}),
	experimentReplays: choosing({
		read: () => null,
		// Its recordings are data: the question's own scope.
		scope: () => "session_recording:read",
		handle: (a) => {
			recordingsOf(a.options);
			return variantViews.experimentReplays(experimentsAsked(a));
		},
	}),
	experimentHeatmap: choosing({
		read: () => null,
		scope: () => "heatmap:read",
		handle: (a) => variantViews.experimentHeatmap(experimentsAsked(a)),
	}),
	backfillExperimentTimeseries: choosing({
		read: () => null,
		scope: () => "query:read",
		handle: (a) => experimentsApi.backfillTimeseries(experimentsAsked(a)),
	}),
	listSavedMetrics: (a) => experimentsApi.listSavedMetrics(experimentsAsked(a)),
	createSavedMetric: (a) => experimentsApi.createSavedMetric(experimentsAsked(a)),
	savedMetric: (a) => experimentsApi.savedMetricAt(experimentsAsked(a)),
	updateSavedMetric: (a) => experimentsApi.updateSavedMetric(experimentsAsked(a)),
	deleteSavedMetric: (a) => experimentsApi.deleteSavedMetric(experimentsAsked(a)),
	listHoldouts: (a) => experimentsApi.listHoldouts(experimentsAsked(a)),
	createHoldout: (a) => experimentsApi.createHoldout(experimentsAsked(a)),
	holdout: (a) => experimentsApi.holdoutAt(experimentsAsked(a)),
	updateHoldout: (a) => experimentsApi.updateHoldout(experimentsAsked(a)),
	deleteHoldout: (a) => experimentsApi.deleteHoldout(experimentsAsked(a)),
	// The project's global holdout, its lift and a suggested size (§5.55).
	globalHoldout: (a) => globalHoldout.globalHoldout(experimentsAsked(a)),
	setGlobalHoldout: (a) => globalHoldout.setGlobalHoldout(experimentsAsked(a)),
	globalHoldoutLift: choosing({
		read: () => null,
		scope: () => "query:read",
		handle: (a) => globalHoldout.globalHoldoutLift(experimentsAsked(a)),
	}),
	suggestGlobalHoldout: choosing({
		read: () => null,
		scope: () => "query:read",
		handle: (a) => globalHoldout.suggestGlobalHoldout(experimentsAsked(a)),
	}),
	listIssues: async (a) => {
		const { limit, after } = membersPage(a.url);
		const store = issuesOf(a.options.issues);
		const all = await store.listIssues();
		const later = after === null ? all : all.filter((issue) => issue.id < after);
		const page = later.slice(0, limit);
		return json({
			// Each with its counts as exceptions arrive, and where Cloudflare has its latest (§5.22).
			issues: await issuesAnswered(store, page, a.now()),
			next_cursor: later.length > limit ? (page[page.length - 1]?.id ?? null) : null,
		});
	},
	issue: async (a) => {
		const store = issuesOf(a.options.issues);
		const id = issueIdOf(a.id);
		// PostHog's: a fingerprint another issue has now says where it went, as a merge leaves it.
		const fingerprint = a.url.searchParams.get("fingerprint");
		if (fingerprint) {
			const owner = await store.issueOfFingerprint(fingerprint);
			if (owner !== null && owner !== id) return json({ issue_id: owner }, 308);
		}
		const found = await store.getIssue(id);
		if (!found) throw noIssue(a.id);
		const [answered] = await issuesAnswered(store, [found], a.now());
		const recordings = await recordingsOfIssue(a, store, id, answered?.live.last_seen ?? null);
		return json(recordings === undefined ? answered : { ...answered, recordings });
	},
	updateIssue: async (a) => {
		const id = issueIdOf(a.id);
		const parsed = v.safeParse(IssueChange, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "a change to an issue");
		if (parsed.output.status === "suppressed") suppressionReview(a);
		const store = issuesOf(a.options.issues);
		// A person setting an issue active reopens it, which its destinations hear, as PostHog's do.
		const before =
			parsed.output.status === "active" && a.options.internalEvents
				? await store.getIssue(id)
				: null;
		const changed = await store.updateIssue(id, parsed.output);
		if (!changed) throw noIssue(a.id);
		if (before && before.status !== "active") {
			await tellReopened(a, store, [changed]);
		}
		return json(issueJson(changed));
	},
	mergeIssues: async (a) => {
		const id = issueIdOf(a.id);
		const parsed = v.safeParse(IssueMerge, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "a merge");
		const ids = parsed.output.ids.map((raw, i) => {
			const one = uuidOf(raw);
			if (!one) throw invalid("invalid_value", "an issue's id is a UUID", `ids[${i}]`);
			return one;
		});
		const store = issuesOf(a.options.issues);
		// Merged into a suppressed issue, the others' exceptions are dropped too.
		if (isLimited(a.caller) && (await store.getIssue(id))?.status === "suppressed") {
			suppressionReview(a);
		}
		const result = await store.mergeIssues(id, ids);
		if (result === null) throw noIssue(a.id);
		if (result === "past_limit") throw pastLimit("merged into another", "ids");
		return json({ success: result === "merged" });
	},
	splitIssue: async (a) => {
		const id = issueIdOf(a.id);
		const parsed = v.safeParse(IssueSplit, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "a split");
		const made = await issuesOf(a.options.issues).splitIssue(
			id,
			parsed.output.fingerprints,
			a.now(),
		);
		if (made === null) throw noIssue(a.id);
		if (made === "past_limit") throw pastLimit("split", "fingerprints");
		return json({ success: true, new_issue_ids: made });
	},
	bulkIssues: async (a) => {
		const parsed = v.safeParse(IssueBulk, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "a bulk change to issues");
		const ids = parsed.output.ids.flatMap((raw) => uuidOf(raw) ?? []);
		if (parsed.output.status === "suppressed" && ids.length > 0) suppressionReview(a);
		const store = issuesOf(a.options.issues);
		const changed = await store.setStatus(ids, parsed.output.status);
		if (parsed.output.status === "active" && changed.length > 0 && a.options.internalEvents) {
			const reopened = await Promise.all(changed.map((one) => store.getIssue(one)));
			await tellReopened(
				a,
				store,
				reopened.filter((issue): issue is NonNullable<typeof issue> => issue !== null),
			);
		}
		return json({ success: true });
	},
	spikeDetectionConfig: async (a) =>
		json(spikeConfigJson(await issuesOf(a.options.issues).spikeConfig())),
	updateSpikeDetectionConfig: async (a) => {
		const change = readSpikeConfigChange(await readBody(a.request));
		return json(spikeConfigJson(await issuesOf(a.options.issues).updateSpikeConfig(change)));
	},
	listSpikeEvents: async (a) => json(await spikeEventsAnswer(issuesOf(a.options.issues), a.url)),
	listDrift: async (a) => json(await driftAnswer(issuesOf(a.options.issues), a.url)),
	listIncidents: async (a) =>
		json(await incidentsAnswer(issuesOf(a.options.issues), a.url, (a.options.now ?? Date.now)())),
	issueDiagnosis: async (a) => {
		const id = issueIdOf(a.id);
		const store = issuesOf(a.options.issues);
		if (!(await store.getIssue(id))) throw noIssue(a.id);
		return json({ diagnosis: diagnosisJson(await store.diagnosis(id)) });
	},
	diagnoseIssue: async (a) => {
		const id = issueIdOf(a.id);
		const store = issuesOf(a.options.issues);
		const diagnose = a.options.diagnose;
		if (!diagnose) throw notConfigured("Diagnoses need the deployment's ISSUE_DIAGNOSES Workflow");
		if (!(await store.getIssue(id))) throw noIssue(a.id);
		// Claimed here, so a refusal is answered; the Workflow writes what was claimed.
		const [incident] = await store.incidents(1, id);
		const claim = await store.claimDiagnosis(
			{ issue_id: id, incident_id: incident?.id ?? null, by: "asked", again: true },
			a.now(),
		);
		if (!claim.claimed) throw diagnosisRefused(claim.reason);
		const running = await store.diagnosis(id);
		try {
			await diagnose(projectOf(a.env), id);
		} catch (error) {
			if (running) {
				await store.finishDiagnosis({
					...running,
					state: "failed",
					reason: "the diagnosis could not be started",
					finished_at: a.now(),
				});
			}
			throw error;
		}
		return json({ diagnosis: diagnosisJson(running) }, 202);
	},
	diagnosisConfig: async (a) => {
		const store = issuesOf(a.options.issues);
		const [config, today] = await Promise.all([
			store.diagnosisConfig(),
			store.diagnosisDay(a.now()),
		]);
		return json(diagnosisConfigJson(config, today));
	},
	updateDiagnosisConfig: async (a) => {
		const change = readDiagnosisConfigChange(await readBody(a.request));
		// Which provider reads the project's errors, and what it spends, is full access's (§5.22).
		if (isLimited(a.caller)) {
			throw new ApiError(403, {
				type: "permission_denied",
				code: "agent_no_limits",
				detail: `How issues are diagnosed is set with full access: this credential, on the \`${a.caller.template ?? "custom"}\` template, is limited, and may not change the diagnosis config.`,
				extra: { template: a.caller.template ?? "custom", limited: true },
			});
		}
		const store = issuesOf(a.options.issues);
		const config = await store.updateDiagnosisConfig(change);
		return json(diagnosisConfigJson(config, await store.diagnosisDay(a.now())));
	},
	thresholdConfig: async (a) =>
		json(thresholdConfigJson(await issuesOf(a.options.issues).thresholdConfig())),
	updateThresholdConfig: async (a) => {
		const change = readThresholdConfigChange(await readBody(a.request));
		const store = issuesOf(a.options.issues);
		// Turned off by a limited credential, asked of a person (§5.22); its numbers are triage.
		if (
			change.enabled === false &&
			isLimited(a.caller) &&
			(await store.thresholdConfig()).enabled
		) {
			throw new agentWrites.PolicyRefusal(THRESHOLD_OFF_REVIEW, a.now());
		}
		return json(thresholdConfigJson(await store.updateThresholdConfig(change)));
	},
	listErrorDestinations: async (a) => json(await listErrorDestinations(errorDestinationsOf(a))),
	createErrorDestination: async (a) => {
		const made = await createErrorDestination(
			{ ...errorDestinationsOf(a), review: destinationReview(a) },
			await readBody(a.request),
		);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(made, 201);
	},
	updateErrorDestination: async (a) => {
		const changed = await updateErrorDestination(
			{ ...errorDestinationsOf(a), review: destinationReview(a) },
			a.id,
			await readBody(a.request),
		);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(changed);
	},
	deleteErrorDestination: async (a) => {
		await deleteErrorDestination(errorDestinationsOf(a), a.id);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return new Response(null, { status: 204 });
	},
	testErrorDestination: async (a) =>
		json(
			await testErrorDestination(errorDestinationsOf(a), a.id, () =>
				admitTestDelivery(libraryOf(a), a.now()),
			),
		),
	cloudflareConnection: (a) =>
		getCloudflareConnection(
			issuesOf(a.options.issues),
			cloudflareWebhookUrl(a.env.PUBLIC_URL, a.project?.id ?? null),
		),
	setCloudflareConnection: async (a) =>
		setCloudflareConnection(
			issuesOf(a.options.issues),
			await readBody(a.request),
			a.options.cloudflare,
			{
				project: projectOf(a.env),
				webhookUrl: cloudflareWebhookUrl(a.env.PUBLIC_URL, a.project?.id ?? null),
				now: a.now(),
			},
		),
	deleteCloudflareConnection: (a) => deleteCloudflareConnection(issuesOf(a.options.issues)),
	// Cloudflare's deliveries: no token, `cf-webhook-auth` the credential (§5.22).
	cloudflareWebhook: (a) =>
		receiveCloudflareDelivery(
			a.request,
			a.options.issues,
			a.options.cloudflare,
			projectOf(a.env),
			a.now(),
			a.options.waitUntil,
		),
	listCloudflareOccurrences: (a) => listCloudflareOccurrences(issuesOf(a.options.issues), a.url),
	listIssueFingerprints: async (a) => {
		const raw = a.url.searchParams.get("issue_id");
		const issueId = raw === null ? undefined : uuidOf(raw);
		if (issueId === null)
			throw invalid("invalid_value", "issue_id must be a valid UUID", "issue_id");
		const rows = await issuesOf(a.options.issues).fingerprints(issueId);
		return json({ fingerprints: rows.map(fingerprintJson) });
	},
	resolveIssueFingerprint: async (a) => {
		const fingerprint = a.url.searchParams.get("fingerprint");
		if (!fingerprint) {
			throw invalid("required", "fingerprint query parameter is required", "fingerprint");
		}
		const store = issuesOf(a.options.issues);
		const owner = await store.issueOfFingerprint(fingerprint);
		const row =
			owner === null
				? undefined
				: (await store.fingerprints(owner)).find((one) => one.fingerprint === fingerprint);
		if (!row) throw notFound("Fingerprint not found");
		return json(fingerprintJson(row));
	},
	listSuppressionRules: (a) => listRules(a, "suppression"),
	createSuppressionRule: (a) => createRule(a, "suppression"),
	reorderSuppressionRules: (a) => reorderRules(a, "suppression"),
	suppressionRule: (a) => oneRule(a, "suppression"),
	updateSuppressionRule: (a) => updateRule(a, "suppression"),
	deleteSuppressionRule: (a) => deleteRule(a, "suppression"),
	listGroupingRules: (a) => listRules(a, "grouping"),
	createGroupingRule: (a) => createRule(a, "grouping"),
	reorderGroupingRules: (a) => reorderRules(a, "grouping"),
	groupingRule: (a) => oneRule(a, "grouping"),
	updateGroupingRule: (a) => updateRule(a, "grouping"),
	deleteGroupingRule: (a) => deleteRule(a, "grouping"),
	listSeverityRules: (a) => listRules(a, "severity"),
	createSeverityRule: (a) => createRule(a, "severity"),
	reorderSeverityRules: (a) => reorderRules(a, "severity"),
	severityRule: (a) => oneRule(a, "severity"),
	updateSeverityRule: (a) => updateRule(a, "severity"),
	deleteSeverityRule: (a) => deleteRule(a, "severity"),
	listSymbolSets: (a) => symbols.listSymbolSets(a),
	bulkCheckUpload: (a) => symbols.bulkCheckUpload(a),
	bulkStartUpload: (a) => symbols.bulkStartUpload(a),
	bulkFinishUpload: (a) => symbols.bulkFinishUpload(a),
	bulkDeleteSymbolSets: (a) => symbols.bulkDeleteSymbolSets(a),
	symbolSet: (a) => symbols.symbolSet(a),
	replaceSymbolSet: (a) => symbols.symbolSet(a),
	updateSymbolSet: (a) => symbols.symbolSet(a),
	deleteSymbolSet: (a) => symbols.deleteSymbolSet(a),
	downloadSymbolSet: (a) => symbols.downloadSymbolSet(a),
	uploadSymbolSet: (a) => symbols.uploadSymbolSet(a),
	symbolSetFile: (a) => symbols.symbolSetFile(a),
	listReleases: (a) => symbols.listReleases(a),
	createRelease: (a) => symbols.createRelease(a),
	releaseByHash: (a) => symbols.releaseByHash(a),
	release: (a) => symbols.release(a),
	replaceRelease: (a) => symbols.updateRelease(a),
	updateRelease: (a) => symbols.updateRelease(a),
	deleteRelease: (a) => symbols.deleteRelease(a),
	batchGetStackFrames: (a) => symbols.batchGetFrames(a),
	listSurveys: async (a) => {
		const store = flagsOf(a);
		const [surveys, context] = await Promise.all([store.listSurveys(), surveyContextOf(store)]);
		return json({
			surveys: listedSurveys(a.url, surveys).map(({ survey, match }) =>
				surveyJson(survey, context, match),
			),
		});
	},
	createSurvey: async (a) => {
		const parsed = v.safeParse(SurveyRequest, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "a survey");
		const store = flagsOf(a);
		const fields = surveyFieldsOf(parsed.output);
		// A limited credential's, judged by whom its flags would reach (§5.45).
		await ownerPolicy.guardOwnerWrite(writesAsked(a), {
			op: "create_survey",
			fields,
			by: a.caller.id,
			now: a.now(),
		});
		const written = await store.createSurvey(fields, a.caller.id, a.now(), recordedAs(a));
		if ("refused" in written) throw refused(written.refused);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(surveyJson(written.survey, await surveyContextOf(store)), 201);
	},
	survey: async (a) => {
		const store = flagsOf(a);
		const found = await surveyAt(a, store);
		return json(surveyJson(found, await surveyContextOf(store)));
	},
	updateSurvey: async (a) => {
		const parsed = v.safeParse(SurveyChange, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "a change to a survey");
		const store = flagsOf(a);
		const fields = surveyFieldsOf(parsed.output);
		await ownerPolicy.guardOwnerWrite(writesAsked(a), {
			op: "update_survey",
			id: surveyIdOf(a.id),
			fields,
			by: a.caller.id,
			now: a.now(),
		});
		const written = await store.updateSurvey(
			surveyIdOf(a.id),
			fields,
			a.caller.id,
			a.now(),
			recordedAs(a),
		);
		if (!written) throw noSurvey(a.id);
		if ("refused" in written) throw refused(written.refused);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(surveyJson(written.survey, await surveyContextOf(store)));
	},
	deleteSurvey: async (a) => {
		const deleted = await flagsOf(a).deleteSurvey(surveyIdOf(a.id), a.now(), recordedAs(a));
		if (!deleted) throw noSurvey(a.id);
		if ("refused" in deleted) throw refused(deleted.refused);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return new Response(null, { status: 204 });
	},
	launchSurvey: (a) => surveyLifecycle(a, "launch"),
	stopSurvey: (a) => surveyLifecycle(a, "stop"),
	surveyStats: async (a) => {
		const store = flagsOf(a);
		return json(await surveyStats(await surveyAt(a, store), a.url, store, metered(a)));
	},
	surveysStats: async (a) =>
		json(await globalSurveyStats(await flagsOf(a).listSurveys(), a.url, () => metered(a))),
	surveyResponsesCount: async (a) => {
		const store = flagsOf(a);
		return json(await responsesCount(await store.listSurveys(), a.url, store, () => metered(a)));
	},
	surveyResponses: async (a) => {
		const store = flagsOf(a);
		return json(await surveyResponses(await surveyAt(a, store), a.url, store, metered(a)));
	},
	surveyQuestionLabels: async (a) => json(questionLabels(await flagsOf(a).listSurveys())),
	archivedSurveyResponses: async (a) => {
		const uuids = await flagsOf(a).archivedSurveyResponses(surveyIdOf(a.id));
		if (!uuids) throw noSurvey(a.id);
		return json({ response_uuids: uuids });
	},
	archiveSurveyResponse: (a) => archiveResponse(a, true),
	unarchiveSurveyResponse: (a) => archiveResponse(a, false),
	projectSettings: async (a) => json(await settingsShown(a, await flagsOf(a).projectSettings())),
	updateBudget: (a) => updateBudget(a),
	privacyNotice: (a) => answerPrivacyNotice(a),
	updateProjectSettings: async (a) => {
		const body = await readBody(a.request);
		refuseRevenueSettings(body);
		const parsed = v.safeParse(ProjectSettingsRequest, body);
		if (!parsed.success) throw problemOf(parsed.issues, "project settings");
		checkSettings(parsed.output, clockOf(a));
		// The agent policy is full access's to set: its limits each replace their own (§5.45).
		if (parsed.output.agent_writes && isLimited(a.caller)) {
			throw new ApiError(403, {
				type: "permission_denied",
				code: "agent_no_limits",
				detail: `The agent policy is set with full access: this credential, on the \`${a.caller.template ?? "custom"}\` template, is limited, and may not change \`agent_writes\`.`,
				attr: "agent_writes",
				extra: { template: a.caller.template ?? "custom", limited: true },
			});
		}
		// The site's own hosts are full access's to name: what the deployment fetches and links
		// on, so a limited credential adding one would have it fetch, and link, where it likes.
		if (parsed.output.site_hosts !== undefined && isLimited(a.caller)) {
			throw new ApiError(403, {
				type: "permission_denied",
				code: "agent_no_limits",
				detail: `The site's own hosts are set with full access: this credential, on the \`${a.caller.template ?? "custom"}\` template, is limited, and may not change \`site_hosts\`.`,
				attr: "site_hosts",
				extra: { template: a.caller.template ?? "custom", limited: true },
			});
		}
		// What AI visibility may spend of the owner's own accounts is full access's to say (§5.72).
		if (parsed.output.ai_visibility_daily_usd !== undefined && isLimited(a.caller)) {
			throw new ApiError(403, {
				type: "permission_denied",
				code: "agent_no_limits",
				detail: `What AI visibility may spend a day is set with full access: this credential, on the \`${a.caller.template ?? "custom"}\` template, is limited, and may not change \`ai_visibility_daily_usd\`.`,
				attr: "ai_visibility_daily_usd",
				extra: { template: a.caller.template ?? "custom", limited: true },
			});
		}
		// Revenue analytics' two fields each replace their own, as PostHog's merge has them.
		const revenue = parsed.output.revenue_analytics
			? withRevenueKept(parsed.output, await flagsOf(a).projectSettings())
			: parsed.output;
		// Replay's are kept as PostHog's API answers them, `session_replay_config` merged.
		const change = changesReplay(revenue)
			? withReplayKept(revenue, await flagsOf(a).projectSettings())
			: revenue;
		const agentsKept = parsed.output.agent_writes
			? {
					agent_writes: agentWritesOf({
						...agentWritesOf((await flagsOf(a).projectSettings()).agent_writes),
						...parsed.output.agent_writes,
					}),
				}
			: {};
		// The guardrails are full access's to set too, each setting replacing its own (§5.45).
		if (parsed.output.guardrails && isLimited(a.caller)) {
			throw new ApiError(403, {
				type: "permission_denied",
				code: "agent_no_limits",
				detail: `The guardrails are set with full access: this credential, on the \`${a.caller.template ?? "custom"}\` template, is limited, and may not change \`guardrails\`.`,
				attr: "guardrails",
				extra: { template: a.caller.template ?? "custom", limited: true },
			});
		}
		const guardsKept = parsed.output.guardrails
			? {
					guardrails: guardrailSettingsOf({
						...guardrailSettingsOf((await flagsOf(a).projectSettings()).guardrails),
						...parsed.output.guardrails,
					}),
				}
			: {};
		// What of agents' calls is recorded and told is the owners' to choose, each setting replacing its own (§5.48).
		if (parsed.output.agent_calls && isLimited(a.caller)) {
			throw new ApiError(403, {
				type: "permission_denied",
				code: "agent_no_limits",
				detail: `What is recorded of agents' calls is set with full access: this credential, on the \`${a.caller.template ?? "custom"}\` template, is limited, and may not change \`agent_calls\`.`,
				attr: "agent_calls",
				extra: { template: a.caller.template ?? "custom", limited: true },
			});
		}
		const callsKept = parsed.output.agent_calls
			? {
					agent_calls: agentCallsSettingsOf({
						...agentCallsSettingsOf((await flagsOf(a).projectSettings()).agent_calls),
						...parsed.output.agent_calls,
					}),
				}
			: {};
		// A proposed slot variant's gates are the owners' too: what is rendered, and how much (§5.52).
		if (parsed.output.slot_checks && isLimited(a.caller)) {
			throw new ApiError(403, {
				type: "permission_denied",
				code: "agent_no_limits",
				detail: `A slot variant's gates are set with full access: this credential, on the \`${a.caller.template ?? "custom"}\` template, is limited, and may not change \`slot_checks\`.`,
				attr: "slot_checks",
				extra: { template: a.caller.template ?? "custom", limited: true },
			});
		}
		const checksKept = parsed.output.slot_checks
			? {
					slot_checks: slotGates.slotCheckSettingsOf({
						...slotGates.slotCheckSettingsOf((await flagsOf(a).projectSettings()).slot_checks),
						...parsed.output.slot_checks,
					}),
				}
			: {};
		// Where links are served and whom agents may link to are full access's to say (§5.71): a
		// limited credential listing a host would lead its links where it likes.
		if (parsed.output.links && isLimited(a.caller)) {
			throw new ApiError(403, {
				type: "permission_denied",
				code: "agent_no_limits",
				detail: `The campaign links' settings are set with full access: this credential, on the \`${a.caller.template ?? "custom"}\` template, is limited, and may not change \`links\`.`,
				attr: "links",
				extra: { template: a.caller.template ?? "custom", limited: true },
			});
		}
		const linksKept = parsed.output.links
			? {
					links: linksSettingsChanged(
						linksSettingsOf((await flagsOf(a).projectSettings()).links),
						parsed.output.links,
					),
				}
			: {};
		// An attribution question's defaults only: each of the two replaces its own (§5.70).
		const attributionKept = parsed.output.attribution
			? {
					attribution: attributionSettingsOf({
						...attributionSettingsOf((await flagsOf(a).projectSettings()).attribution),
						...parsed.output.attribution,
					}),
				}
			: {};
		// IndexNow's key is made the first time it is turned on, and kept after: the site's key
		// file stays the same, off and on again (§5.72).
		const indexNowKept =
			parsed.output.indexnow === true &&
			!isIndexNowKey((await flagsOf(a).projectSettings()).indexnow_key)
				? { indexnow_key: newIndexNowKey() }
				: {};
		const changed = await flagsOf(a).changeProjectSettings(
			{
				...change,
				...agentsKept,
				...guardsKept,
				...callsKept,
				...checksKept,
				...attributionKept,
				...linksKept,
				...indexNowKept,
			},
			a.now(),
		);
		if ("refused" in changed) throw refused(changed.refused);
		// Destinations leaving out test accounts compile the filters for them.
		const refreshing =
			parsed.output.test_account_filters !== undefined &&
			(await refreshed(a, leavesOutTestAccounts)) > 0;
		// Remote config reads `surveys_opt_in`, the autocapture switches, replay's and consent's
		// from the definitions' copy, and ingest and `/flags` the cookieless mode (§5.46), and
		// ingest the hosts source maps are fetched from (§5.22), and agents' calls' recorder
		// what it records and tells (§5.48).
		if (
			refreshing ||
			parsed.output.agent_calls !== undefined ||
			parsed.output.surveys_opt_in !== undefined ||
			parsed.output.autocapture_exceptions_opt_in !== undefined ||
			parsed.output.source_map_hosts !== undefined ||
			parsed.output.autocapture_opt_out !== undefined ||
			parsed.output.cookieless_server_hash_mode !== undefined ||
			parsed.output.consent_required !== undefined ||
			parsed.output.consent_required_unknown_country !== undefined ||
			parsed.output.consent_strict_countries !== undefined ||
			parsed.output.consent_strict_counting !== undefined ||
			parsed.output.consent_privacy_signal !== undefined ||
			parsed.output.consent_before_answer !== undefined ||
			parsed.output.consent_visit_countries !== undefined ||
			parsed.output.consent_hash_countries !== undefined ||
			parsed.output.consent_cookie_countries !== undefined ||
			// The local flags feed carries the IndexNow key to the site's server while it is on.
			parsed.output.indexnow !== undefined ||
			changesReplay(parsed.output)
		) {
			await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		}
		return json(await settingsShown(a, changed.settings));
	},
	groupTypes: async (a) => json(groupTypesJson(await flagsOf(a).listGroupTypes())),
	// What capture left out, marked or refused as bots', from the project's usage object (§4.9).
	bots: async (a) => {
		if (!a.options.bots) {
			throw notConfigured("the bot filter's audit needs the usage objects: bind `USAGE`");
		}
		const range = botRange(a.url);
		const answer = botsAnswer(await a.options.bots(range), a.now());
		// Turnstile's challenges on the project's hosts, as Cloudflare counts them, read beside (§4.9).
		const read = await turnstileReaderOf(
			a.env,
			a.options.crawlers ?? {},
			a.now,
		)({
			from: new Date(`${answer.from}T00:00:00Z`),
			to: new Date(Date.parse(`${answer.to}T00:00:00Z`) + 86_400_000),
		}).catch((error: unknown): TurnstileRead => ({
			...UNREAD_TURNSTILE,
			detail: `Cloudflare's side was not read (${error instanceof Error ? error.name : "error"})`,
		}));
		return json({ ...answer, turnstile: turnstileJson(read) });
	},
	// PostHog's ingestion warnings, from the project's flags object, which the person objects tell (§4.7).
	ingestionWarnings: async (a) => {
		const q = a.url.searchParams.get("q");
		return json({ results: await flagsOf(a).ingestionWarnings(q === "" ? null : q, a.now()) });
	},
	setGroupTypes: async (a) => {
		const parsed = v.safeParse(GroupTypesRequest, await readBody(a.request));
		if (!parsed.success) throw problemOf(parsed.issues, "group types");
		const next: Record<string, string> = {};
		for (const [i, { group_type_index, group_type }] of parsed.output.group_types.entries()) {
			if (Object.hasOwn(next, String(group_type_index))) {
				throw invalid(
					"not_unique",
					`index ${group_type_index} is given twice`,
					`group_types[${i}].group_type_index`,
				);
			}
			next[String(group_type_index)] = group_type;
		}
		const set = await flagsOf(a).setGroupTypes(next, a.now());
		if ("refused" in set) throw refused(set.refused);
		await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
		return json(groupTypesJson(set.groupTypes));
	},
	// Data modeling (§5.37): views, their lineage and runs.
	listViews: async (a) => json(await views.listViews(viewsOf(a), a.url)),
	createView: choosing({
		read: (a) => readBody(a.request),
		// A view's query is published rows: making one needs what reading them does.
		scope: () => "sql:read",
		handle: async (a, body) => {
			const made = await views.createView(viewsOf(a), body, a.caller.id);
			return json(made.body, made.status);
		},
	}),
	resumeViewSchedules: async (a) => {
		await views.resumeSchedules(viewsOf(a), await readBody(a.request));
		return new Response(null, { status: 202 });
	},
	// A query parsed, never run: PostHog's 256 KiB of it, beside what any body may hold.
	checkIncrementalView: async (a) =>
		json(
			await views.checkIncrementalView(
				viewsOf(a),
				await readBody(a.request, MAX_BODY_BYTES + CHECK_INCREMENTAL_MAX_QUERY_LENGTH),
			),
		),
	view: async (a) => json(await views.viewAt(viewsOf(a), a.id)),
	updateView: {
		holding: async (a, holds) => {
			const body = await readBody(a.request);
			const scope = views.writeScope(body);
			if (scope && !holds(scope)) throw missingScope(scope);
			return json(await views.updateView(viewsOf(a), a.id, body, a.caller.id));
		},
	},
	deleteView: async (a) => {
		await views.deleteView(viewsOf(a), a.id);
		return new Response(null, { status: 204 });
	},
	materializeView: choosing({
		read: (a) => readBodyOrNothing(a.request),
		scope: () => "sql:read",
		handle: async (a, body) =>
			json(await views.materializeView(viewsOf(a), a.id, body, a.caller.id)),
	}),
	revertViewMaterialization: async (a) => json(await views.revertView(viewsOf(a), a.id)),
	runView: choosing({
		read: (a) => readBodyOrNothing(a.request),
		scope: () => "sql:read",
		handle: async (a, body) => json(await views.runView(viewsOf(a), a.id, body, a.caller.id)),
	}),
	cancelView: async (a) => json(await views.cancelView(viewsOf(a), a.id)),
	resumeView: async (a) => json(await views.resumeView(viewsOf(a), a.id)),
	viewAncestors: async (a) =>
		json(await views.ancestors(viewsOf(a), a.id, await readBodyOrNothing(a.request))),
	viewDescendants: async (a) =>
		json(await views.descendants(viewsOf(a), a.id, await readBodyOrNothing(a.request))),
	viewDependencies: async (a) => json(await views.dependencies(viewsOf(a), a.id)),
	viewRunHistory: async (a) => json(await views.runHistory(viewsOf(a), a.id)),
	viewLogs: async (a) => json(await views.viewLogs(viewsOf(a), a.id, a.url)),
	listModelJobs: async (a) => json(await views.listJobs(viewsOf(a), a.url)),
	runningModelJobs: async (a) => json(await views.runningJobs(viewsOf(a))),
	recentModelJobs: async (a) => json(await views.recentJobs(viewsOf(a))),
	modelJob: async (a) => json(await views.jobAt(viewsOf(a), a.id)),
	listModelNodes: async (a) => json(await views.listNodes(viewsOf(a), a.url)),
	modelNodeLineage: async (a) => json(await views.nodeLineage(viewsOf(a), a.url)),
	modelNode: async (a) => json(await views.nodeAt(viewsOf(a), a.id)),
	runModelNode: choosing({
		read: (a) => readBodyOrNothing(a.request),
		scope: () => "sql:read",
		handle: async (a, body) => json(await views.runNode(viewsOf(a), a.id, body, a.caller.id)),
	}),
	listTokens: async (a) =>
		json({
			tokens: (await issued(a.store).list())
				.filter((record) => withinReach(a, record))
				// The app's person managing proxy secrets sees those alone (§8).
				.filter((record) => !a.caller.proxySecretsOnly || isProxySecret(record))
				.map((record) => tokenOf(record, defaultProjectsOf(a))),
		}),
	issueToken: (a) => issue(a, issued(a.store)),
	revokeToken: async (a) => {
		const store = issued(a.store);
		const record = (await store.list()).find((candidate) => candidate.id === a.id);
		// Another project's token is none of this one's business: as if there were none; and
		// to the app's person managing proxy secrets, any token but one.
		if (a.options.projects || a.caller.proxySecretsOnly) {
			if (!record || !withinReach(a, record)) throw notFound("there is no token with that id");
			if (a.caller.proxySecretsOnly && !isProxySecret(record))
				throw notFound("there is no proxy secret with that id");
		}
		// It, and every token it issued, down the line (`created_by`), but the proxy secrets those
		// issued, which outlive their issuer (§8): this location's copies of those revoked dropped.
		const gone = await store.revoke(a.id);
		if (!gone) throw notFound("there is no token with that id");
		for (const hash of [gone.hash, ...gone.minted.map((token) => token.hash)])
			await forgetCached(a.options.tokenCache, hash);
		// A proxy secret revoked by its own id is recorded (§5.45): none goes with its issuer.
		if (record && isProxySecret(record)) await recordProxySecret(a, record, "deleted");
		return new Response(null, { status: 204 });
	},
	health: async (a) => {
		// The deployment's, not a project's: a token that acts on every one asks it (§4.8).
		const { projects, health } = a.options;
		if (projects && !ownProjects(a.caller, projects).includes(EVERY_PROJECT)) {
			throw wrongProject(
				'the deployment\'s health is for a token that acts on every project: issue one with `projects: ["*"]`',
			);
		}
		if (!health) throw notConfigured("this deployment does not check its own health");
		return json(healthJson(await health()));
	},
};

async function route(
	path: string,
	request: Request,
	env: ApiEnv,
	options: ApiOptions,
	seen?: RouteSeen,
): Promise<Response> {
	const found = operationsAt(path);
	// A `HEAD` is answered by the `GET` that says it answers one (`head`), which sends no body.
	const heads = (o: Operation) => o.method === "GET" && o.head === true;
	const operation =
		found?.operations.find((o) => o.method === request.method) ??
		(request.method === "HEAD" ? found?.operations.find(heads) : undefined);
	const methods = () =>
		methodNotAllowed(
			found?.operations.flatMap((o) => (heads(o) ? [o.method, "HEAD"] : [o.method])) ?? [],
		);
	// What needs nothing answers before anything else, even with the API off.
	if (found?.operations.every((o) => o.needs === "nothing")) {
		if (!operation) throw methods();
		// A parked product's, refused as an unbound one is (§3.12).
		refuseParked(options.products, pathProduct(operation.path));
		const url = new URL(request.url);
		// What it reads is checked by its own credential: a signature, a URL's token.
		const scoped = scopeOf(request, url, env, options, null);
		const unauthenticated: Unauthenticated = {
			request,
			url,
			id: found.id,
			ids: found.ids,
			env: scoped.env,
			options: scoped.options,
			now: options.now ?? Date.now,
			project: scoped.project,
		};
		return (HANDLERS[operation.id] as (a: Unauthenticated) => Promise<Response> | Response)(
			unauthenticated,
		);
	}
	if (!env.ADMIN_TOKEN) {
		throw notConfigured(
			"the API is off until the ADMIN_TOKEN secret is set: `wrangler secret put ADMIN_TOKEN`",
		);
	}
	const now = options.now ?? Date.now;
	const store = options.tokens ?? (env.TOKENS ? objectTokenStore(env.TOKENS) : undefined);
	const caller =
		options.caller ??
		(await authenticate(request, {
			adminToken: env.ADMIN_TOKEN,
			now: now(),
			...(store ? { store } : {}),
			...(options.tokenCache ? { cache: options.tokenCache } : {}),
		}));
	if (!found)
		throw notFound(`there is nothing at ${path}; GET /v0/openapi.json lists what there is`);
	if (!operation) throw methods();
	// The app's person managing proxy secrets lists, issues and revokes those, and asks nothing else (§8).
	if (caller.proxySecretsOnly && !PROXY_SECRET_OPERATIONS.has(operation.id))
		throw proxySecretsOnly();
	// A parked product's, before anything of it is read (§3.12).
	refuseParked(options.products, pathProduct(operation.path));
	const url = new URL(request.url);
	const scoped = scopeOf(request, url, env, options, caller);
	// Who writes here, by id and label, for what they make to say who made it (§5.51): off the
	// request's path, and once an hour a location unless the label changed.
	if (request.method !== "GET" && request.method !== "HEAD" && scoped.options.library) {
		principals.notePrincipal(
			scoped.options.library,
			projectOf(scoped.env),
			caller,
			now(),
			options.waitUntil,
		);
	}
	// Whose call this is, and to which operation and project, for its record (§5.48);
	// and for a full-access token, whether the project records those too, read
	// from the flags' cached copy while the request is answered.
	if (seen) {
		Object.assign(seen, { operation: operation.id, caller, project: projectOf(scoped.env) });
		const flags = scoped.options.flags;
		if (flags && mayRecordFullAccess(caller)) {
			seen.fullAccess = definitionsOf(flags, projectOf(scoped.env), now(), options.flagsCache).then(
				(definitions) => definitions.agentCalls?.full_access === true,
				() => false,
			);
		}
	}
	const asked: Asked = {
		request,
		url,
		id: found.id,
		ids: found.ids,
		caller,
		env: scoped.env,
		options: scoped.options,
		store,
		now,
		project: scoped.project,
	};
	return answer(operation, asked, seen);
}

/**
 * The project a request acts on, and the vars and options it is answered
 * with (§3.2). `?project=` is the router's, so it is taken off the URL its
 * handler reads. A deployment that lists no projects has one: naming
 * another is 404.
 */
function scopeOf(
	request: Request,
	url: URL,
	env: ApiEnv,
	options: ApiOptions,
	caller: Caller | null,
): { project: ApiProject | null; env: ApiEnv; options: ApiOptions } {
	const named = namedProject(request, url);
	url.searchParams.delete("project");
	if (!options.projects) {
		if (named !== null && named !== projectOf(env)) {
			throw notFound(
				`there is no project \`${named}\` here; this deployment has one, \`${projectOf(env)}\``,
			);
		}
		return { project: null, env, options };
	}
	const project = projectFor(options.projects, caller, named);
	return { project, ...forProject(env, options, project) };
}

/**
 * An operation answered; and a limited credential's write the policy refuses
 * asked of full access instead, where the project has approvals on (§5.45): a
 * copy of the call is kept before its handler reads it, for the request to
 * make again. A refusal that stands names the template behind it.
 */
async function answer(operation: Operation, asked: Asked, seen?: RouteSeen): Promise<Response> {
	const copy =
		isLimited(asked.caller) && asked.request.method !== "GET" ? asked.request.clone() : null;
	try {
		return await answered(operation, asked);
	} catch (error) {
		const store = asked.options.flags;
		if (!(error instanceof agentWrites.PolicyRefusal)) throw error;
		if (!copy || !store) throw error.named(asked.caller);
		const escalated = await approvals.escalate(
			{
				operation: operation.id,
				store,
				request: copy,
				url: asked.url,
				id: asked.id,
				caller: asked.caller,
				...(asked.options.via ? { via: asked.options.via } : {}),
				now: asked.now,
				killed: asked.env.AGENT_WRITES?.trim().toLowerCase() === "off",
				project: projectOf(asked.env),
				...(asked.options.approvalPage ? { page: asked.options.approvalPage } : {}),
				...(asked.options.internalEvents ? { notify: notifyOf(asked) } : {}),
				// Preview links of its flag's variants, where the agent names the site's page (§5.46),
				// one of the project's own hosts'.
				previewKey: asked.options.previewKey,
				hosts: () => siteHosts(asked),
				// A launch of variants an agent generated: a slot's, with its gates' checks (§5.52).
				generated: error.blockers.some((one) => one.code === "agent_generated_review"),
				...(asked.options.library
					? {
							alertName: alertNameOf(asked.options.library),
							insightName: insightNameOf(asked.options.library),
							dashboardName: dashboardNameOf(asked.options.library),
							linkKey: linkKeyOf(asked.options.library),
						}
					: {}),
			},
			error,
		);
		if (escalated instanceof Response) {
			if (seen) seen.escalated = true;
			return escalated;
		}
		// Refused: a dry run's says whether the write itself would be asked of a person.
		throw error.named(asked.caller).asking(escalated !== null);
	}
}

/** An alert's name, for a change request to say which it is for. */
const alertNameOf =
	(library: LibraryClient) =>
	async (id: string): Promise<string | null> =>
		(await library.alert(id))?.alert.name ?? null;

/** An insight's name, or what a client derived for it, by its id or short id: what a change request is for. */
const insightNameOf =
	(library: LibraryClient) =>
	async (ref: string): Promise<string | null> => {
		const insight = await library.insight(ref, true);
		return insight ? insight.name || insight.derived_name || null : null;
	};

/** A dashboard's name, by its id: what a change request about it is for. */
const dashboardNameOf =
	(library: LibraryClient) =>
	async (ref: string): Promise<string | null> =>
		/^[1-9][0-9]{0,14}$/.test(ref)
			? ((await library.dashboard(Number(ref)))?.dashboard.name ?? null)
			: null;

/** A campaign link's key, by its id: what a change request about it is for. */
const linkKeyOf =
	(library: LibraryClient) =>
	async (id: string): Promise<string | null> =>
		(await linksApi.linkAt(library, id).catch(() => null))?.key ?? null;

/** An internal event told to the asking project's internal destinations: a change request waiting (§5.45). */
const notifyOf = (asked: Asked) => (event: InternalEvent) =>
	(asked.options.internalEvents as NonNullable<ApiOptions["internalEvents"]>)(
		projectOf(asked.env),
		event,
	);

/** The scope the operation declares, checked, then its handler: there is no other check. */
async function answered(operation: Operation, asked: Asked): Promise<Response> {
	const { needs } = operation;
	const handler = HANDLERS[operation.id as Operations["id"]];
	if (typeof needs === "object" && !Array.isArray(needs)) {
		// A scope, then the scope of what the handler finds: a saved question's own.
		const {
			scope: first,
			also,
			and,
		} = needs as { scope: Scope | "a token"; also?: readonly Scope[]; and: readonly Scope[] };
		// Any token, then what the handler finds needs: a skill of the project's (§5.44).
		if (first !== "a token") need(asked.caller, first);
		for (const scope of also ?? []) need(asked.caller, scope);
		const listed = (scope: Scope) => {
			if (!and.includes(scope))
				throw new Error(`${operation.id} chose ${scope}, which its operation does not list`);
		};
		if (typeof handler === "object" && "holding" in handler) {
			return handler.holding(asked, (scope) => {
				listed(scope);
				return grants(asked.caller.scopes, scope);
			});
		}
		const choose = handler as Choosing<unknown>;
		const input = await choose.read(asked);
		const scope = choose.scope(input);
		listed(scope);
		need(asked.caller, scope);
		return choose.handle(asked, input);
	}
	if (typeof needs !== "string") {
		const choose = handler as Choosing<unknown>;
		const input = await choose.read(asked);
		const scope = choose.scope(input);
		if (!(needs as readonly Scope[]).includes(scope))
			throw new Error(`${operation.id} chose ${scope}, which its operation does not list`);
		need(asked.caller, scope);
		return choose.handle(asked, input);
	}
	if (needs !== "a token" && needs !== "nothing") need(asked.caller, needs);
	return (handler as Handler)(asked);
}

/** What a question is answered with, its token's hour metered where tokens are kept. */
/** Discovery's answering: with the project's group types, where a group's properties are asked for. */
async function discovering(a: Asked, type = a.url.searchParams.get("type")): Promise<Answering> {
	const asking = answering(a.env, a.options, a.now);
	if (type !== "group") return asking;
	return { ...asking, groupTypes: groupTypesOf(await flagsOf(a).listGroupTypes()) };
}

/**
 * What people wrote about events and properties (§4.6), as discovery reads
 * it: the library object's, kept a minute by the location. None where the
 * deployment has no library object: the lists answer as before, every
 * written field at its default.
 */
function definitionsWrittenOf(a: Asked): WrittenDefinitions | undefined {
	const store = a.options.library;
	return store ? writtenDefinitions(store, a.options.definitionCache, projectOf(a.env)) : undefined;
}

/**
 * Where a written definition's change is recorded (§5.45): the flags
 * object's record, after the write, where the deployment binds it.
 */
function definitionRecordOf(a: Asked): DefinitionRecord {
	const flags = a.options.flags;
	const record = flags?.recordActivity?.bind(flags);
	return {
		note: flags ? agentWrites.noteOf(writesAsked(a)) : null,
		...(record ? { record } : {}),
	};
}

/** A written definition's change put back, in the library object, and recorded with its note. */
function definitionRevertsOf(a: Asked, library: LibraryClient): agentWrites.DefinitionReverts {
	const flags = a.options.flags;
	const record = flags?.recordActivity?.bind(flags);
	return {
		changedSince: (entry) => definitionChangedSince(library, entry),
		restore: (entry, note) =>
			restoreDefinition(
				{
					store: library,
					cache: a.options.definitionCache,
					project: projectOf(a.env),
					writer: libraryWriterOf(a),
					record: { note, ...(record ? { record } : {}) },
				},
				entry,
			),
	};
}

/** Where definitions are written: the library object, or `not_configured`. */
function definitionStoreOf(a: Asked): LibraryClient {
	if (!a.options.library) {
		throw notConfigured(
			"what is written about events and properties is kept in the LIBRARY Durable Object, which this deployment has not bound: the lists answer without it",
		);
	}
	return a.options.library;
}

/**
 * The project's settings, into what a question is asked with: its own
 * channel types into every plan built for it. A deployment without the
 * flags object has none: nothing could have set them.
 */
async function settle(asking: Answering, store: FlagStore | undefined): Promise<void> {
	const settings = settingsOf(store ? await store.projectSettings() : {});
	asking.settings = settings;
	if (settings.custom_channel_type_rules.length > 0) {
		asking.build = { ...asking.build, channel_rules: settings.custom_channel_type_rules };
	}
}

function metered({ env, options, caller, store, now }: Asked): Answering {
	const meter = store ? meterOf(env, caller, store, now(), options.waitUntil) : undefined;
	return { ...answering(env, options, now), ...(meter ? { meter } : {}) };
}

/**
 * The visits that hit an issue (§5.22): its newest recordings, for a caller
 * who may watch recordings, where the deployment records and can ask. The
 * issue's answer never waits on them: null where they could not be read.
 */
async function recordingsOfIssue(
	a: Asked,
	store: IssueStore,
	issue: string,
	lastSeen: string | null,
): Promise<Array<Record<string, unknown>> | null | undefined> {
	if (!a.options.recordings || !grants(a.caller.scopes, "session_recording:read")) return undefined;
	if (!engineOf(a.env, a.options)) return undefined;
	try {
		const asking = metered(a);
		asking.issueState = { issues: [], moved: await store.overrides() };
		return await issueRecordings(issue, lastSeen === null ? null : Date.parse(lastSeen), asking);
	} catch (error) {
		const why =
			error instanceof ApiError ? error.body.code : error instanceof Error ? error.name : "error";
		console.warn(`an issue's recordings were not read: ${why}`);
		return null;
	}
}

function recordingsOf(options: ApiOptions): Recordings {
	if (!options.recordings) {
		throw notConfigured(
			"recordings need the RECORDINGS stream and the TABLES bucket, which this deployment has not bound",
		);
	}
	return options.recordings;
}

function peopleOf(options: ApiOptions): People {
	if (!options.people) {
		throw notConfigured("people need the PERSON objects, which this deployment has not bound");
	}
	return options.people;
}

/**
 * `GET /v0/persons/{id}/events`, as the `events` question it is: `from`,
 * `to`, `event` and `column` (either repeated), `order`, `limit`, `cursor`.
 */
function theirEvents(url: URL, id: string): EventsQuestion {
	const params = url.searchParams;
	const all = (name: string) => params.getAll(name);
	const one = (name: string) => params.get(name) ?? undefined;
	const limit = one("limit");
	const window = { from: one("from"), to: one("to") };
	const asked = {
		kind: "events",
		person_id: id,
		// One person's own events, whoever they are: never the project's default leaving them out.
		filter_test_accounts: false,
		...(window.from || window.to ? { window: withoutUndefined(window) } : {}),
		...(all("event").length ? { event: all("event") } : {}),
		...(all("column").length ? { columns: all("column") } : {}),
		...(one("order") ? { order: one("order") } : {}),
		...(limit ? { limit: /^\d+$/.test(limit) ? Number(limit) : limit } : {}),
		...(one("cursor") ? { cursor: one("cursor") } : {}),
		...(one("timezone") ? { timezone: one("timezone") } : {}),
	};
	const result = v.safeParse(Events, asked);
	if (!result.success) throw problemOf(result.issues, "a person's events");
	return result.output;
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
	return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** An erasure's answer, as API.md §7.4 shows it: the ids for the script only where nothing queues. */
function erasureJson(erased: Record<string, unknown>): Record<string, unknown> {
	return {
		erased: {
			person_id: erased.person_id,
			distinct_ids: erased.distinct_ids,
			objects: erased.objects_erased,
			...(typeof erased.objects_left === "number" && erased.objects_left > 0
				? { objects_left: erased.objects_left }
				: {}),
		},
		...(erased.hidden ? { hidden: erased.hidden } : {}),
		...(erased.recordings ? { recordings: erased.recordings } : {}),
		...(erased.issues ? { issues: erased.issues } : {}),
		...(erased.request_id
			? { request_id: erased.request_id }
			: { person_ids: erased.person_ids, next: erased.next }),
		note: erased.note,
		// What no erasure reaches, and why the person can no longer be found through it.
		external: externalCopiesOf(erased.issues),
	};
}

/**
 * The isolate's parsed source maps and frames for stacks translated on
 * read (§5.22), across requests: a map read once serves the issue's next.
 */
const readCaches = new SymbolCaches({ maxSetBytes: 24_000_000, maxFrames: 2_000 });

/**
 * What a question reads besides its events, fetched before it is read: the
 * project's settings, where it reads one; the actions it names and the
 * cohorts its filters and theirs name; an experiment's flag; and the
 * project's group types, where any of those names one by its index.
 */
async function prepared(a: Asked, question: QuestionInput): Promise<Answering> {
	return preparing(metered(a), a.options, question);
}

/** `prepared`'s work, over what is asked with and the deployment's objects: a request's, or none (`askSaved`). */
async function preparing(
	asking: Answering,
	options: ApiOptions,
	question: QuestionInput,
): Promise<Answering> {
	// A parked product's question, refused wherever it is asked from (§3.12).
	refuseParked(options.products, kindProduct(question.kind));
	// One that takes `filter_test_accounts` and says nothing is asked with the project's
	// default (§5.16), written into it so whatever reads it next reads the default. A
	// deployment without the flags object keeps no settings, and so no default.
	const defaulted = options.flags !== undefined && defaultsTestAccounts(question);
	// The project's settings, where it reads one; then its test account filters are its own too.
	if (readsSettings(question) || defaulted) await settle(asking, options.flags);
	if (defaulted) {
		(question as { filter_test_accounts?: boolean }).filter_test_accounts =
			asking.settings?.test_account_filters_default_checked !== false;
	}
	// The exchange rates, where it converts amounts to the base currency (§5.35).
	if (convertsRevenue(question)) {
		refuseParked(options.products, "revenue_analytics");
		asking.rates = await ratesFor(options.warehouse);
	}
	const tests = asking.settings && filtersTestAccounts(question);
	const own = [question, ...(tests ? [asking.settings?.test_account_filters] : [])];
	const actions = actionIdsIn(own);
	if (actions.length > 0) asking.actions = await loadActions(actions, flagsOf({ options }));
	const steps = [...(asking.actions?.values() ?? [])];
	// An action's step can read a session's channel type too.
	if (!asking.settings && readsSettings(steps)) await settle(asking, options.flags);
	const named = [...own, ...steps];
	const cohorts = cohortIdsIn(named);
	if (cohorts.length > 0) asking.cohorts = await loadCohorts(cohorts, flagsOf({ options }));
	if (question.kind === "ai_evaluation_runs" || question.kind === "ai_evaluation_summary") {
		// Their names and current rules: what a result's outcome is judged by now (§5.43).
		asking.evaluations = options.flags ? await options.flags.evaluationDocs("evaluation") : [];
	}
	if (
		question.kind === "experiment" ||
		question.kind === "experiment_exposures" ||
		question.kind === "experiment_replays" ||
		question.kind === "experiment_heatmap"
	) {
		// Another service's flag is not this deployment's of the same key.
		asking.flag =
			options.flags && !question.external ? await options.flags.get(question.flag) : undefined;
		// A saved experiment's own `cookieless` and `cut_variants`, where the question says none: as
		// its saved results ask them (§5.46, §5.45).
		const unsaid =
			question.cookieless === undefined ||
			question.cut_variants === undefined ||
			question.bandit_epochs === undefined;
		if (asking.flag && options.flags && unsaid) {
			const rules = asking.flag.filters.rules.filter((rule) => rule.rule_type === "experiment");
			const rule =
				question.experiment_id === undefined
					? rules.length === 1
						? rules[0]
						: undefined
					: rules.find((one) => one.experiment_id === question.experiment_id);
			const saved =
				rule && rule.rule_type === "experiment"
					? await options.flags.experiments({ op: "get", id: rule.experiment_id })
					: null;
			if (saved && !saved.experiment.external) {
				if (question.cookieless === undefined) {
					// A router carrying its routes in links splits cookieless visitors, counted as visits are (§5.62).
					asking.experimentCookieless = carriesLinks(saved.experiment)
						? "visits"
						: cookielessOf(saved.experiment);
				}
				const cut = saved.experiment.cut_variants ?? [];
				if (question.cut_variants === undefined && cut.length > 0) {
					asking.experimentCut = cut.map((one) => ({
						key: one.key,
						at: one.at,
						restored_at: one.restored_at,
					}));
				}
				// A bandit's versions, each its people's stratum (§5.59).
				const versions = saved.experiment.bandit?.versions ?? [];
				if (question.bandit_epochs === undefined && versions.length > 0 && rule) {
					const keys = rule.rule_type === "experiment" ? rule.variants.map((one) => one.key) : [];
					asking.experimentBandit = versions.map((one) => ({
						from: one.from,
						weights: Object.fromEntries(keys.map((key, i) => [key, one.weights[i] ?? 0])),
						// An optimizer's graduation: its arm's confirmatory read starts here.
						...(one.graduated ? { graduated: [one.graduated] } : {}),
					}));
				}
			}
		}
		// The global holdout's rounds, where it says none: whom each held out is no one's exposure (§5.55).
		if (
			asking.flag &&
			options.flags &&
			question.held_out === undefined &&
			question.global_holdout === undefined
		) {
			const holdout = globalHoldoutSettingsOf(
				(await options.flags.projectSettings())[GLOBAL_HOLDOUT_SETTING],
			);
			if (holdout) {
				asking.heldOut = roundsOf(holdout, asking.now()).map((round) => ({
					salt: round.salt,
					size: round.size,
					from: round.started_at,
					to: round.ended_at,
				}));
			}
		}
	}
	const lists = question.kind === "error_issues" || question.kind === "error_issue_correlation";
	if (
		(lists ||
			question.kind === "error_issue_breakdowns" ||
			question.kind === "error_issue_releases" ||
			(question.kind === "events" && question.issue)) &&
		options.issues
	) {
		// One issue's questions read only which fingerprints moved; the list, every issue.
		const [issues, moved] = await Promise.all([
			lists ? options.issues.listIssues() : [],
			options.issues.overrides(),
		]);
		const store = options.issues;
		asking.issueState = {
			issues,
			moved,
			// What the shards counted ahead of the table, for the list's provisional rows (§5.22).
			...(question.kind === "error_issues"
				? { live: (ids: readonly string[], since: number) => store.live(ids, asking.now(), since) }
				: {}),
		};
		// Its rows' names, and the events asked, where a stack was stored pending.
		if (question.kind === "error_issues") {
			asking.translatePending = pendingTranslator({
				store: options.issues,
				...(options.symbolSets ? { bucket: r2Symbols(options.symbolSets) } : {}),
				// The project's own: a map or frame kept for one never answers another's read.
				caches: readCaches.of(asking.project),
			});
		}
	}
	const definitions = [...(asking.cohorts?.values() ?? [])].map((c) => c.definition);
	if (
		namesGroupTypes(named) ||
		namesGroupTypes(definitions) ||
		asking.flag?.filters.aggregation_group_type_index !== undefined
	) {
		asking.groupTypes = groupTypesOf(await flagsOf({ options }).listGroupTypes());
	}
	// A person's or a group's revenue now, where it, or a cohort or action it names, reads one (§5.35).
	const reading = [...named, ...definitions];
	if (readsRevenue(reading)) {
		refuseParked(options.products, "revenue_analytics");
		if (!asking.settings) await settle(asking, options.flags);
		const types = asking.groupTypes;
		const groups = revenueGroupIndexes(reading).flatMap((index) => types?.get(index) ?? []);
		const clock: Clock = {
			now: asking.now(),
			weekStart: asking.weekStart,
			zone: Zone.of(asking.zone),
		};
		const settings = asking.settings;
		asking.build = {
			...asking.build,
			revenue: await revenueReads(
				options.warehouse,
				askedViews(
					options,
					asking.now(),
					asking.zone,
					clock,
					settings ? async () => settings : undefined,
				),
				async () =>
					asking.rollup_covers
						? asking.rollup_covers({ from: new Date(0), to: new Date(asking.now()) }, "revenue")
						: null,
				groups,
			),
		};
	}
	return asking;
}

/**
 * A JSON body, its fields' names noted for the request's record (§5.48).
 * Read no further than `max` bytes: a share link's unlock reads one before
 * any credential is checked, so none is held past what it may be.
 */
async function readBody(request: Request, max = MAX_BODY_BYTES): Promise<unknown> {
	const raw = await webhooks.rawBody(request, max);
	if (raw === null) throw tooLarge(max);
	let body: unknown;
	try {
		body = JSON.parse(new TextDecoder().decode(raw)) as unknown;
	} catch {
		throw invalid("invalid_json", "the body is not JSON");
	}
	noteBody(request, body);
	return body;
}

function weekStartOf(env: ApiEnv): WeekStart {
	return env.WEEK_START?.toLowerCase() === "monday" ? "monday" : "sunday";
}

function zoneOf(env: ApiEnv): string {
	const zone = env.PROJECT_TIMEZONE?.trim() || "UTC";
	if (!knownZone(zone)) {
		throw notConfigured(
			`PROJECT_TIMEZONE is \`${zone}\`, which is not an IANA time zone; set one such as \`Europe/Berlin\`, or unset it for UTC`,
		);
	}
	return zone;
}

function maxBytesOf(env: ApiEnv): number {
	const n = Number(env.QUERY_MAX_BYTES ?? DEFAULT_MAX_BYTES);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_BYTES;
}

function hourlyBytesOf(env: ApiEnv): number {
	const n = Number(env.TOKEN_HOURLY_BYTES ?? DEFAULT_HOURLY_BYTES);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_HOURLY_BYTES;
}

/** The asking token's hour: what it has read, and what it may. */
function meterOf(
	env: ApiEnv,
	caller: Caller,
	store: TokenStore,
	now: number,
	waitUntil: ((promise: Promise<unknown>) => void) | undefined,
): Meter {
	const hour = hourOf(now);
	return {
		budget: hourlyBytesOf(env),
		resets: hour + 3_600_000,
		used: () => store.used(caller.id, hour),
		charge: (bytes) => {
			const charged = store.charge(caller.id, hour, bytes).catch((error: unknown) => {
				console.error(
					"could not charge a token's hour",
					error instanceof Error ? error.message : "error",
				);
			});
			if (waitUntil) waitUntil(charged);
		},
	};
}

function engineOf(env: ApiEnv, options: ApiOptions): QueryEngine | null {
	if (options.engine) return options.engine;
	const { R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_SQL_TOKEN } = env;
	if (!R2_SQL_ACCOUNT_ID || !R2_SQL_BUCKET || !R2_SQL_TOKEN) return null;
	return new R2SqlEngine({
		account_id: R2_SQL_ACCOUNT_ID,
		bucket: R2_SQL_BUCKET,
		token: R2_SQL_TOKEN,
	});
}

/** How long an isolate keeps the time of the first event: `all` asks it. */
const FIRST_EVENT_MS = 3_600_000;

/** By engine — a test's, or a deployment's R2 SQL — the project, and the names asked. */
const firstEvents = new Map<string, { at: number; until: number }>();
const engineKeys = new WeakMap<QueryEngine, string>();

/**
 * When the project's first event happened, as `all` asks it: kept an hour,
 * and only once there is one, so a project with no events yet asks again. It
 * moves only when an event older than every other arrives, or the oldest are
 * erased. Kept by project, as projects that share an engine share its tables.
 */
async function firstEventOf(
	engine: QueryEngine,
	where: string,
	now: number,
	events: ReadonlyArray<string | null> | undefined,
	build: BuildOptions,
): Promise<number | null> {
	const key = JSON.stringify([where, build.project, events ?? "any"]);
	const kept = firstEvents.get(key);
	if (kept && kept.until > now) return kept.at;
	// Of the tables the questions read: a test's, or another catalog's.
	const plan = firstEventPlan(build, events);
	let first: number | null;
	try {
		first = readTime((await engine.run(plan)).rows[0]?.first ?? null);
	} catch (error) {
		throw engineError(new AnswerError(plan, error));
	}
	if (first !== null) {
		if (firstEvents.size >= 64) firstEvents.clear();
		firstEvents.set(key, { at: first, until: now + FIRST_EVENT_MS });
	}
	return first;
}

/** Which engine a first event was asked of: a deployment's bucket, or a test's engine. */
function engineKey(env: ApiEnv, options: ApiOptions): string {
	if (!options.engine) return `${env.R2_SQL_ACCOUNT_ID}/${env.R2_SQL_BUCKET}`;
	let key = engineKeys.get(options.engine);
	if (!key) {
		key = `engine-${crypto.randomUUID()}`;
		engineKeys.set(options.engine, key);
	}
	return key;
}

/**
 * A saved question asked outside a request, as `POST /v0/query` would answer
 * it (§5.29): upgraded to the current version, read, and asked with what it
 * reads besides its events; no token's hour is metered, as no token asks.
 * An insight alert's check asks its insight's question so, and fails as
 * `/v0/query` would: an `ApiError` with its status.
 */
export async function askSaved(
	env: ApiEnv,
	options: ApiOptions,
	saved: Record<string, unknown>,
	checking: CheckAsking = {},
): Promise<unknown> {
	const { v: _version, ...asked } = currentQuestion(saved);
	const question = readQuestion(checking.dry_run ? { ...asked, dry_run: true } : asked);
	if (
		question.kind === "events" ||
		question.kind === "persons" ||
		question.kind === "recordings" ||
		question.kind === "actors" ||
		question.kind === "ai_traces" ||
		question.kind === "ai_trace" ||
		question.kind === "ai_sessions" ||
		question.kind === "ai_users" ||
		question.kind === "ai_evaluation_runs" ||
		question.kind === "ai_evaluation_summary"
	) {
		throw invalid(
			"invalid_value",
			"a saved question counts: lists are asked a page at a time",
			"kind",
		);
	}
	// Half of it is Cloudflare's, read now: no insight saves it (§5.49).
	if (question.kind === "web_ai_bots") {
		throw invalid("invalid_value", "`web_ai_bots` is asked, never saved", "kind");
	}
	// Its vitals are Cloudflare's, read now (§5.50).
	if (question.kind === "web_vitals") {
		throw invalid("invalid_value", "`web_vitals` is asked, never saved", "kind");
	}
	// Its counts are Analytics Engine's, read now (§5.46).
	if (question.kind === "web_served") {
		throw invalid("invalid_value", "`web_served` is asked, never saved", "kind");
	}
	if (question.kind === "crawls") {
		throw invalid("invalid_value", "`crawls` is asked, never saved", "kind");
	}
	// Its rows are Search Console's tables', read as they are now (§5.72).
	if (question.kind === "search_performance") {
		throw invalid("invalid_value", "`search_performance` is asked, never saved", "kind");
	}
	if (question.kind === "search_opportunities") {
		throw invalid("invalid_value", "`search_opportunities` is asked, never saved", "kind");
	}
	// Its rows are the site audit's, read as they are now (§5.72).
	if (question.kind === "site_audit" || question.kind === "site_audit_page") {
		throw invalid("invalid_value", `\`${question.kind}\` is asked, never saved`, "kind");
	}
	// Its rows are Bing's tables', read as they are now (§5.72).
	if (question.kind === "bing_performance") {
		throw invalid("invalid_value", "`bing_performance` is asked, never saved", "kind");
	}
	// Its rows are AI visibility's checks, read as they are now (§5.72).
	if (question.kind === "ai_visibility") {
		throw invalid("invalid_value", "`ai_visibility` is asked, never saved", "kind");
	}
	const now = options.now ?? Date.now;
	const meter = checkMeter(checking);
	return heldToBudget(checking, async () =>
		ask(
			question,
			await preparing(
				{ ...answering(env, options, now), ...(meter ? { meter } : {}) },
				options,
				question,
			),
		),
	);
}

/**
 * How an alert's check asks (§5.29): held to the project's daily budget for
 * alert checks (`ALERTS_DAILY_BYTES`), its estimate refused where it does
 * not fit what is left of the day; each read told as it is made, what the
 * check records; or priced and not read.
 */
export interface CheckAsking {
	budget?: { daily: number; spent: number; resets: number };
	read?: (bytes: number) => void;
	dry_run?: boolean;
}

/** A check's budget as a token's hour is metered: its day's reads so far, and each of its own told. */
function checkMeter(checking: CheckAsking): Meter | undefined {
	const { budget, read } = checking;
	if (!budget && !read) return undefined;
	return {
		budget: budget?.daily ?? Number.MAX_SAFE_INTEGER,
		resets: budget?.resets ?? 0,
		used: async () => budget?.spent ?? 0,
		charge: (bytes) => read?.(bytes),
	};
}

/** A check's asking, its meter's refusal said as the daily budget's: the check errs, and is due again as scheduled. */
async function heldToBudget<T>(checking: CheckAsking, work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		const { budget } = checking;
		if (
			!budget ||
			!(error instanceof ApiError) ||
			error.status !== 429 ||
			error.body.code !== "hourly_budget"
		)
			throw error;
		const extra = error.body.extra as
			| { used?: number; estimate?: { bytes?: number }; unpriced?: boolean; max_bytes?: number }
			| undefined;
		const used = extra?.used ?? budget.spent;
		const more = extra?.estimate?.bytes;
		// Unpriced, it is taken to read its whole budget (§3.9).
		const whole = extra?.unpriced === true ? extra.max_bytes : undefined;
		const would =
			more !== undefined
				? `, and this one would read about ${more} more`
				: whole !== undefined
					? `, and this one, unpriced, is taken to read its whole budget, ${whole} bytes`
					: "";
		throw new ApiError(429, {
			type: "throttled_error",
			code: "daily_budget",
			detail: `Over the daily budget: the project's alert checks have read about ${used} bytes today${would}: ALERTS_DAILY_BYTES is ${budget.daily}`,
			extra: {
				used,
				budget: budget.daily,
				...(more === undefined ? {} : { estimate: more }),
				...(whole === undefined ? {} : { unpriced: true, max_bytes: whole }),
			},
		});
	}
}

/**
 * A live alert's events that arrived in an hour, as the events table holds
 * them (§5.29), what the hourly drift check holds its own count to: its
 * event and filters read as `/v0/query` reads a trend's — the project's
 * test account filters only where it asks for them, as a destination's are,
 * a cohort as it is now — counted by arrival, each once. Refused as
 * `/v0/query` refuses filters it cannot read, an `ApiError`, or where the
 * table cannot count them (`LiveArrivalsUncountable`); an engine's failure
 * thrown as a question's is. No token's hour is metered, as no token asks.
 */
export async function countLiveArrivals(
	env: ApiEnv,
	options: ApiOptions,
	target: { event: string; filters: LiveFilters },
	hour: number,
): Promise<number> {
	const question = readQuestion({
		kind: "trend",
		series: [{ event: target.event }],
		filters: target.filters.properties,
		filter_test_accounts: target.filters.filter_test_accounts === true,
		timezone: "UTC",
	});
	const now = options.now ?? Date.now;
	const asking = await preparing(answering(env, options, now), options, question);
	const setting = settingOf(question as TrendQuestion, asking);
	const plan = liveArrivalsQuery(
		{ event: target.event, ...(setting.filters ? { filters: setting.filters } : {}) },
		new Date(hour),
		buildOf(asking),
	);
	try {
		return readLiveArrivals((await asking.engine.run(plan)).rows);
	} catch (error) {
		throw engineError(new AnswerError(plan, error));
	}
}

/**
 * An insight's SQL asked outside a request, as an alert's check asks it
 * (§5.29): its variables' defaults spliced in, its own `LIMIT` asked one row
 * more so the answer says whether every row came (`has_more`, null where it
 * cannot be proven), as the project, no token's hour metered. `probed` is
 * told what the probe read before anything is priced or read; `limit`, the
 * rows shown, 100 unless given (a live alert's first-seen values ask more).
 */
export async function askSavedSql(
	env: ApiEnv,
	options: ApiOptions,
	saved: Record<string, unknown>,
	checking: CheckAsking & { probed?: (probe: SqlProbe) => void; limit?: number } = {},
): Promise<unknown> {
	if (!hasParser()) {
		throw notConfigured("SQL needs its parser, which this deployment has not been given");
	}
	const { v: _version, ...definition } = saved;
	const stored = definition as unknown as SqlDefinition;
	const a = projectAsked(env, options, options.now ?? Date.now);
	const answering = await sqlAnsweringOf(a, stored.query);
	const meter = checkMeter(checking);
	return heldToBudget(checking, () =>
		runSqlDefinition(
			stored,
			{
				values: sqlDefaults(stored, sqlClock(stored, clockOf(a))),
				limit: Math.min(checking.limit ?? PAGE.default, PAGE.most),
				probe: true,
				...(checking.probed ? { probed: checking.probed } : {}),
				dry_run: checking.dry_run,
			},
			meter ? { ...answering, meter } : answering,
		),
	);
}

/**
 * A subscribed insight's question asked outside a request (§5.40), as its
 * delivery asks it: a dashboard's filters and its tile's laid over it, as
 * `GET /v0/dashboards/{id}/answers` lays them, then asked as `POST /v0/query`
 * answers it — an SQL insight's as `/v0/sql` does — as the project, no
 * token's hour metered, each read told. The question as asked, and its
 * answer; or the API's error.
 */
export async function askSubscribed(
	env: ApiEnv,
	options: ApiOptions,
	asked: {
		question: Record<string, unknown>;
		dashboard_filters: Record<string, unknown> | null;
		tile_filters: Record<string, unknown> | null;
	},
	checking: CheckAsking = {},
): Promise<{ question: Record<string, unknown>; answer: unknown }> {
	const laid = laidQuestion(asked.question, asked.dashboard_filters, asked.tile_filters);
	const answer = laid.sql
		? await askSavedSql(env, options, laid.shown, checking)
		: await askSaved(env, options, laid.shown, checking);
	return { question: laid.shown, answer };
}

/**
 * What a subscription route is answered with (§5.40): the library object,
 * the destinations, who asks and when, and how a delivery someone asks for
 * is priced, dry, as it would be asked, and charged to their token's hour.
 */
function subscriptionsOf(
	a: Asked,
	holds: (scope: Scope) => boolean = () => true,
): SubscriptionsContext {
	return {
		library: libraryOf(a),
		flags: a.options.flags,
		deps: a.options.subscriptions,
		by: a.caller.id,
		now: a.now(),
		project: projectOf(a.env),
		holds,
		price: async (asked) => {
			const dry = await askSubscribed(a.env, a.options, asked, { dry_run: true });
			const estimate = (dry.answer as { meta?: { estimate?: { bytes?: unknown } } }).meta?.estimate
				?.bytes;
			return typeof estimate === "number" ? estimate : null;
		},
		meter: a.store ? meterOf(a.env, a.caller, a.store, a.now(), a.options.waitUntil) : undefined,
	};
}

/** What an alert's own destinations are written with: the library, flags and destinations objects, and who asks. */
function alertDestinationsOf(a: Asked, holds: (scope: Scope) => boolean): AlertDestinationsContext {
	return {
		library: libraryOf(a),
		flags: a.options.flags,
		destinations: a.options.destinations,
		by: a.caller.id,
		now: a.now(),
		holds,
	};
}

/** What error tracking's channels are read and written with: the flags and destinations objects, and who asks. */
function errorDestinationsOf(a: Asked): ErrorDestinationsContext {
	return {
		flags: a.options.flags,
		destinations: a.options.destinations,
		by: a.caller.id,
		now: a.now(),
		project: projectOf(a.env),
		siteUrl: siteUrlOf(a),
	};
}

/** An asking as the project, outside any request, as an alert's check asks: no token, so no hour metered. */
function projectAsked(env: ApiEnv, options: ApiOptions, now: () => number): Asked {
	const url = new URL("https://plovent.invalid/v0/alerts");
	return {
		request: new Request(url),
		url,
		id: "",
		ids: [],
		caller: { id: "project", label: "an alert's check", scopes: [] },
		env,
		options,
		store: undefined,
		now,
		project: null,
	};
}

/**
 * The hourly survey tasks (API.md §5.19): surveys stopped at their
 * responses limit or after their last iteration, moved to their next
 * iteration, and sampled. Null where there is no flags object to keep
 * surveys in.
 */
export async function surveyTasks(
	env: ApiEnv,
	options: ApiOptions,
): Promise<SurveyTickReport | null> {
	if (!options.flags) return null;
	const now = options.now ?? Date.now;
	const report = await surveyTick(options.flags, () => answering(env, options, now), now());
	const changed =
		report.stopped.length + report.ended.length + report.iterated.length + report.sampled.length;
	if (changed > 0) await forgetDefinitions(projectOf(env), options.flagsCache);
	return report;
}

/**
 * Where a request's answers are kept: the deployment's cache, each key
 * carrying the project's erasure epoch where it gives one (§3.8), so an
 * answer kept before an erasure hid its person is not read after. Every
 * question's answer and every list's page kept goes through it
 * (`Answering.cache`): there is no other way to the cache from a question.
 */
function answersKept(cache: QueryCache, epoch: ApiOptions["erasureEpoch"]): QueryCache {
	return epoch ? epochCache(cache, epoch) : cache;
}

function answering(env: ApiEnv, options: ApiOptions, now: () => number): Answering {
	const found = engineOf(env, options);
	if (!found) {
		throw notConfigured(
			"questions need R2 SQL: set R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET and R2_SQL_TOKEN",
		);
	}
	// Asked nothing that holds a NUL, whichever way the request's values came (`nul.ts`, §3.6).
	const engine = nulFreeEngine(found);
	const fraction = Number(env.QUERY_CACHE_VERIFY_FRACTION ?? 0);
	const page = options.recordingPage;
	return {
		engine,
		project: env.PROJECT_ID ?? "default",
		...(page ? { player: (session: string) => page(session, env.PROJECT_ID ?? "default") } : {}),
		now,
		weekStart: weekStartOf(env),
		zone: zoneOf(env),
		maxBytes: maxBytesOf(env),
		verify_fraction: Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0,
		...(options.cache ? { cache: answersKept(options.cache, options.erasureEpoch) } : {}),
		...(options.random ? { random: options.random } : {}),
		...(options.waitUntil ? { waitUntil: options.waitUntil } : {}),
		...(options.rollup_covers ? { rollup_covers: options.rollup_covers } : {}),
		...(options.late_index ? { late_index: options.late_index } : {}),
		...(options.tableFiles ? { tableFiles: options.tableFiles } : {}),
		...(options.people ? { people: options.people } : {}),
		...(options.build ? { build: options.build } : {}),
		crawlers: crawlerReaderOf(env, options.crawlers ?? {}, now),
		vitals: vitalsReaderOf(env, options.crawlers ?? {}, now),
		served: servedReaderOf(env, options.crawlers ?? {}, now, projectOf(env)),
		crawls: crawlsReaderOf(env, options.crawlers ?? {}, now, projectOf(env)),
		...(options.searchConsole
			? { search: searchConsoleApi.searchReaderOf(options.searchConsole, projectOf(env)) }
			: {}),
		...(options.bingWebmaster
			? { bing: bingApi.bingReaderOf(options.bingWebmaster, projectOf(env)) }
			: {}),
		...(options.aiVisibility
			? {
					aiVisibility: aiVisibilityApi.aiVisibilityReaderOf(options.aiVisibility, projectOf(env)),
				}
			: {}),
		...(options.siteAudit
			? {
					audit: siteAuditApi.auditReaderOf(options.siteAudit, projectOf(env), () =>
						siteAuditApi.siteAuditSetting(options.flags, env.CLOUDFLARE_HOSTS, now()),
					),
				}
			: {}),
		firstEvent: (events) =>
			firstEventOf(engine, engineKey(env, options), now(), events, {
				...options.build,
				project: projectOf(env),
			}),
	};
}

/** The UTC days `GET /v0/bots` is asked for (§4.9): `date_from` and `date_to`, each `YYYY-MM-DD`. */
function botRange(url: URL): { from?: string; to?: string } {
	const day = (name: string) => {
		const said = url.searchParams.get(name);
		if (said === null || said === "") return undefined;
		if (!/^\d{4}-\d{2}-\d{2}$/.test(said) || Number.isNaN(Date.parse(`${said}T00:00:00Z`))) {
			throw invalid("invalid_value", `\`${name}\` is a UTC day, \`YYYY-MM-DD\``, name);
		}
		return said;
	};
	const from = day("date_from");
	const to = day("date_to");
	if (from !== undefined && to !== undefined && from > to) {
		throw invalid("invalid_value", "`date_from` is after `date_to`", "date_from");
	}
	return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

/** What `GET /v0/bots`' `turnstile` says where reading it failed outright. */
const UNREAD_TURNSTILE: TurnstileRead = {
	status: "unavailable",
	detail: null,
	scope: [],
	filtered: null,
	read: null,
	truncated: false,
	issued: 0,
	solved: 0,
	unsolved: 0,
	solve_rate: null,
	siteverify: { passed: 0, refused: 0 },
	events: [],
	hosts: [],
};

/** Turnstile's read as `GET /v0/bots` answers it (§4.9). */
function turnstileJson(read: TurnstileRead) {
	return {
		status: read.status,
		detail: read.detail,
		hosts: read.scope,
		filtered: read.filtered,
		from: read.read ? new Date(read.read.from).toISOString() : null,
		to: read.read ? new Date(read.read.to).toISOString() : null,
		issued: read.issued,
		solved: read.solved,
		unsolved: read.unsolved,
		solve_rate: read.solve_rate,
		siteverify: read.siteverify,
		events: read.events,
		by_host: read.hosts,
		truncated: read.truncated,
	};
}

/** The bots and networks `GET /v0/bots` lists by name, the most first; the rest are `other`. */
const BOTS_LISTED = 20;

/** A share, 0 to 1, to four places; null where there is nothing to be a share of. */
const shareOf = (part: number, whole: number) =>
	whole > 0 ? Math.round((part / whole) * 10_000) / 10_000 : null;

/** Whole UTC days from one to another, both included. */
const daysFrom = (from: string, to: string) =>
	Math.max(
		0,
		Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1,
	);

type BotCounted = Record<BotVerdictFact, number> & { events: number };

/**
 * Each sender's events, the most first, its first `BOTS_LISTED` kept and
 * the rest, with those already counted as other, as one `other`.
 */
function listed<T extends BotCounted>(
	counted: T[],
	other: (rest: T[]) => T,
	isOther: (row: T) => boolean,
): T[] {
	const ranked = counted.filter((row) => !isOther(row)).sort((a, b) => b.events - a.events);
	const rest = [...ranked.slice(BOTS_LISTED), ...counted.filter(isOther)];
	return rest.length > 0 ? [...ranked.slice(0, BOTS_LISTED), other(rest)] : ranked;
}

/** Each verdict's events of rows, summed. */
function summed(rows: BotCounted[]): BotCounted {
	const sum: BotCounted = { events: 0, dropped: 0, marked: 0, refused: 0 };
	for (const row of rows) {
		sum.events += row.events;
		sum.dropped += row.dropped;
		sum.marked += row.marked;
		sum.refused += row.refused;
	}
	return sum;
}

/**
 * `GET /v0/bots`' answer (§4.9): the filter, the range, what was done each
 * way in all, by bot and by network, most first, with each one's share of
 * the events capture had and of the daily quota, by reason, most first,
 * and by day, newest first, and the samples, each time as ISO 8601.
 */
function botsAnswer(facts: BotFacts, now: number) {
	const today = new Date(now).toISOString().slice(0, 10);
	const from = facts.from ?? facts.since;
	const to = facts.to ?? today;
	const quota = facts.daily_event_quota ?? null;
	const takenOn = new Map((facts.taken ?? []).map((row) => [row.day, row.events]));
	const taken = [...takenOn.values()].reduce((sum, events) => sum + events, 0);
	const totals: Record<BotVerdictFact, number> = { dropped: 0, marked: 0, refused: 0 };
	const byReason = new Map<string, { verdict: BotVerdictFact; reason: string; events: number }>();
	const byDay = new Map<
		string,
		Record<BotVerdictFact, number> & {
			day: string;
			reasons: Array<{ verdict: BotVerdictFact; reason: string; events: number }>;
		}
	>();
	for (const row of facts.days) {
		totals[row.verdict] += row.events;
		const key = `${row.verdict} ${row.reason}`;
		const counted = byReason.get(key);
		if (counted) counted.events += row.events;
		else byReason.set(key, { verdict: row.verdict, reason: row.reason, events: row.events });
		const day = byDay.get(row.day) ?? {
			day: row.day,
			dropped: 0,
			marked: 0,
			refused: 0,
			reasons: [],
		};
		day[row.verdict] += row.events;
		day.reasons.push({ verdict: row.verdict, reason: row.reason, events: row.events });
		byDay.set(row.day, day);
	}
	// Shares of what capture had in the range: taken, and refused by the rate limits.
	const received = taken + totals.refused;
	// Of the quota: what was taken, left out or marked, over the range's days' quotas.
	const quotaOf = (row: Record<BotVerdictFact, number>, days = daysFrom(from, to)) =>
		quota === null ? null : shareOf(row.dropped + row.marked, quota * days);
	const shares = <T extends BotCounted>(row: T) => ({
		...row,
		share: shareOf(row.events, received),
		quota_share: quotaOf(row),
	});

	const byName = new Map<
		string,
		BotCounted & {
			name: string | null;
			kind: "bot" | "reason" | "other";
			reasons: Map<string, number>;
		}
	>();
	for (const row of facts.names ?? []) {
		const kind = row.name === null ? "other" : row.name === row.reason ? "reason" : "bot";
		const key = row.name ?? "";
		const bot = byName.get(key) ?? {
			name: row.name,
			kind,
			events: 0,
			dropped: 0,
			marked: 0,
			refused: 0,
			reasons: new Map<string, number>(),
		};
		bot.events += row.events;
		bot[row.verdict] += row.events;
		bot.reasons.set(row.reason, (bot.reasons.get(row.reason) ?? 0) + row.events);
		byName.set(key, bot);
	}
	const bots = listed(
		[...byName.values()],
		(rest) => ({
			name: null,
			kind: "other" as const,
			...summed(rest),
			reasons: new Map(
				rest
					.flatMap((bot) => [...bot.reasons])
					.reduce((all, [reason, events]) => {
						all.set(reason, (all.get(reason) ?? 0) + events);
						return all;
					}, new Map<string, number>()),
			),
		}),
		(bot) => bot.kind === "other",
	).map(({ reasons, ...bot }) =>
		shares({
			...bot,
			reasons: [...reasons].sort((a, b) => b[1] - a[1]).map(([reason]) => reason),
		}),
	);

	const byNetwork = new Map<
		string,
		BotCounted & {
			asn: number | null;
			as_organization: string | null;
			kind: "network" | "unknown" | "other";
		}
	>();
	for (const row of facts.networks ?? []) {
		const kind = row.other ? "other" : row.asn === null ? "unknown" : "network";
		const key = kind === "network" ? String(row.asn) : kind;
		const network = byNetwork.get(key) ?? {
			asn: row.asn,
			as_organization: row.as_organization,
			kind,
			events: 0,
			dropped: 0,
			marked: 0,
			refused: 0,
		};
		network.events += row.events;
		network[row.verdict] += row.events;
		network.as_organization ??= row.as_organization;
		byNetwork.set(key, network);
	}
	const networks = listed(
		[...byNetwork.values()],
		(rest) => ({ asn: null, as_organization: null, kind: "other" as const, ...summed(rest) }),
		(network) => network.kind === "other",
	).map(shares);

	return {
		bot_filter: facts.bot_filter,
		since: facts.since,
		from,
		to,
		daily_event_quota: quota,
		taken,
		totals,
		share: shareOf(totals.dropped + totals.marked + totals.refused, received),
		quota_share: quotaOf(totals),
		bots,
		networks,
		reasons: [...byReason.values()].sort(
			(a, b) =>
				b.events - a.events ||
				a.verdict.localeCompare(b.verdict) ||
				a.reason.localeCompare(b.reason),
		),
		days: [...byDay.values()]
			.sort((a, b) => b.day.localeCompare(a.day))
			.map((day) => ({
				...day,
				taken: takenOn.get(day.day) ?? 0,
				quota_share: quotaOf(day, 1),
			})),
		samples: facts.samples.map(({ at, ...sample }) => ({
			...sample,
			timestamp: new Date(at).toISOString(),
		})),
	};
}

/** The project's ingest limits as `GET /v0` says them: `over_quota` beside them; null where unread. */
async function ingestFacts(
	read: () => Promise<IngestLimitsFacts>,
): Promise<(IngestLimitsFacts & { over_quota: boolean }) | null> {
	try {
		const facts = await read();
		// Over by its events, or by its rows' bytes: capture answers either the same (§3.10).
		const over = (taken: number | null | undefined, quota: number | null | undefined) =>
			typeof quota === "number" && typeof taken === "number" && taken >= quota;
		return {
			...facts,
			over_quota:
				over(facts.events_today, facts.daily_event_quota) ||
				over(facts.bytes_today, facts.daily_byte_quota),
		};
	} catch (error) {
		console.error("ingest limits unread", error instanceof Error ? error.message : "error");
		return null;
	}
}

async function project({ env, options, caller, store, project: chosen }: Asked) {
	const { projects, products } = options;
	const writes = options.flags
		? writesOf(settingsOf(await options.flags.projectSettings()), caller, env)
		: undefined;
	// Whether the deployment offers a parked product (§3.12).
	const on = (product: Product) => offers(products, product);
	const query = engineOf(env, options) !== null;
	return {
		api: "v1",
		project: {
			id: env.PROJECT_ID ?? "default",
			...(chosen ? { name: chosen.name } : {}),
			timezone: zoneOf(env),
			week_start: weekStartOf(env),
		},
		...(projects
			? {
					projects: projects
						.list()
						.filter((candidate) => reaches(caller, candidate.id, projects))
						.map(projectJson),
				}
			: {}),
		features: {
			query,
			discovery: query,
			rollup: options.rollup_covers !== undefined,
			estimates: options.tableFiles !== undefined,
			tokens: store !== undefined,
			people: options.people !== undefined,
			sql: query && hasParser(),
			// The AI bots report (§5.49), `web_ai_bots`: what a dashboard asks only where it's answered.
			ai_bots: query,
			// Core Web Vitals by path beside conversion (§5.50), `web_vitals`: the same.
			web_vitals: query,
			// Conversions credited across sessions (§5.70), `attribution`: wherever questions are.
			attribution: query,
			// Pages served, for everyone (§5.46), `web_served`: the same.
			web_served: query,
			// What search crawlers were answered (§5.49), `crawls`: the same.
			crawls: query,
			// The bot filter's audit (§4.9), `GET /v0/bots`, by bot and network: the usage objects bound.
			bots: options.bots !== undefined,
			// Ad accounts (§5.64): the ADS object and AD_READS Workflow bound. The loop's.
			ad_accounts: options.ads !== undefined,
			// Search Console (§5.72): kept in the same object, read by the same Workflow.
			search_console: options.searchConsole !== undefined,
			// Bing Webmaster Tools (§5.72): the same object and Workflow.
			bing_webmaster: options.bingWebmaster !== undefined,
			// AI visibility (§5.72): the same object and Workflow, and the library's prompts.
			ai_visibility: options.aiVisibility !== undefined && options.library !== undefined,
			// The daily site audit (§5.72): the same object and Workflow, wherever questions are.
			site_audit: query && options.siteAudit !== undefined,
			// Forms (§5.65): the FORMS object bound.
			forms: options.forms !== undefined,
			exports: query && hasParser() && options.exports !== undefined,
			flags: options.flags !== undefined,
			// Saved experiments' daily points and backfills (§5.39): the `EXPERIMENT_POINTS` Workflow.
			experiment_points: options.flags !== undefined && options.experimentPoints !== undefined,
			recordings: options.recordings !== undefined,
			destinations: options.flags !== undefined && options.destinations !== undefined,
			// Email destinations (§5.25): Cloudflare's Email Service bound, and a sender.
			email: options.flags !== undefined && options.destinations?.email !== undefined,
			insights: options.library !== undefined,
			// Insight alerts (§5.29): kept in the library object, and checked.
			alerts: options.library !== undefined && options.alerts !== undefined,
			// The library object: annotations and recording playlists, and notebooks where offered (§5.30 to §5.32).
			library: options.library !== undefined,
			// The project's own skills (§5.44): kept in the library object. Plovent's own answer without it.
			skills: options.library !== undefined,
			// Campaign links (§5.71): kept in the library object.
			links: options.library !== undefined,
			// Each parked product (§3.12): offered, and its machinery bound.
			batch_exports: options.batchExports !== undefined && on("batch_exports"),
			warehouse: options.warehouse !== undefined && on("warehouse"),
			// Views (§5.37): kept in the imports object.
			data_modeling: options.warehouse !== undefined && on("data_modeling"),
			// The base currency, the rates and the revenue views (§5.35).
			revenue_analytics: query && on("revenue_analytics"),
			// Subscriptions (§5.40): kept in the library object, delivered by the SUBSCRIPTION_DELIVERIES Workflow.
			subscriptions:
				options.library !== undefined &&
				options.subscriptions?.deliveries !== undefined &&
				on("subscriptions"),
			notebooks: options.library !== undefined && on("notebooks"),
			// Endpoints (§5.36): kept in the library object.
			endpoints: options.library !== undefined && on("endpoints"),
			// Surveys and early access features (§5.19, §5.20): kept in the flags object.
			surveys: options.flags !== undefined && on("surveys"),
			early_access_features: options.flags !== undefined && on("early_access_features"),
			// AI observability's trace views (§5.34), over the `$ai_*` events.
			ai_observability: query && on("ai_observability"),
			// Prompts (§5.42): kept in the library object, and fetched by PostHog's SDKs.
			prompts: options.library !== undefined && on("prompts"),
			// AI evaluations (§5.43): kept in the flags object, sampled at ingest, run from the queue
			// on the deployment's Workers AI or a provider key sealed with ENCRYPTION_KEY.
			evaluations:
				options.flags !== undefined &&
				options.evaluations !== undefined &&
				options.evaluations.queued &&
				(options.evaluations.transport.ai !== undefined || options.evaluations.box !== null) &&
				on("evaluations"),
			// Agent writes and the activity record (§5.45): kept in the flags object. `AGENT_WRITES=off`
			// stops agents' writes, and hides MCP's write tools; each project has its own switch too.
			agent_writes: options.flags !== undefined && env.AGENT_WRITES?.trim().toLowerCase() !== "off",
			// Guardrails on widenings (§5.45): checked by the points' Workflow.
			guardrails: options.flags !== undefined && options.experimentPoints !== undefined,
		},
		// The parked products this deployment does not offer, which its PRODUCTS can name (§3.12).
		parked: parkedOf(products),
		limits: {
			max_body_bytes: MAX_BODY_BYTES,
			// A notebook's write: 1 MiB of markdown, as JSON, and the rest.
			max_notebook_body_bytes: MAX_NOTEBOOK_BODY_BYTES,
			max_cells: MAX_CELLS,
			max_page_rows: PAGE.most,
			max_bytes: maxBytesOf(env),
			...(store ? { token_hourly_bytes: hourlyBytesOf(env) } : {}),
		},
		// Public ingest's limits, and the day so far: why events stopped, where they did (§3.10).
		...(options.ingest ? { ingest: await ingestFacts(options.ingest) } : {}),
		token: {
			id: caller.id,
			label: caller.label,
			scopes: caller.scopes,
			projects: projects ? ownProjects(caller, projects) : (caller.projects ?? [projectOf(env)]),
			// Its template, and whether the project's limits hold what it changes (§3.2, §5.45).
			template: caller.template ?? "custom",
			limited: isLimited(caller),
		},
		...(writes ? { writes } : {}),
	};
}

/**
 * What the caller's own changes of flags and experiments are held to, in the
 * project's settings (§5.45): a limited credential's ladder, ceiling and pace,
 * and whether a person approves what they refuse; and whether its widenings
 * are watched by guardrails, and how. What `project_settings` holds, for this
 * caller alone, so an agent reads its limits before it widens anything.
 */
function writesOf(
	settings: ReturnType<typeof settingsOf>,
	caller: Caller,
	env: ApiEnv,
): Record<string, unknown> {
	const limited = isLimited(caller);
	const policy = settings.agent_writes;
	const guard = settings.guardrails;
	return {
		limited,
		// Off where the deployment stopped agents' writes, or the project did.
		on: env.AGENT_WRITES?.trim().toLowerCase() !== "off" && (!limited || policy.enabled),
		...(limited
			? {
					rollout: {
						ladder: policy.ladder,
						ceiling: policy.ceiling,
						dwell_minutes: policy.dwell_minutes,
						increases_per_hour: policy.increases_per_hour,
						creates_per_day: policy.creates_per_day,
					},
					approvals: policy.approvals,
					alerts: {
						per_day: policy.alerts_per_day,
						real_time: policy.real_time_alerts,
						live: policy.live_alerts,
					},
					stop_experiments: policy.stop_experiments,
				}
			: {}),
		guardrails: {
			watched: guard.enabled && (limited ? guard.limited : guard.full_access),
			alpha: guard.alpha,
			min_exposures: guard.min_exposures,
			check_minutes: guard.check_minutes,
			watch_hours: guard.watch_hours,
			exceptions: guard.exceptions,
			// Every experiment's whole run, whoever launched it (§5.45).
			whole_run: guard.enabled && guard.whole_run,
			primary: guard.primary,
			primary_margin: guard.primary_margin,
			web_vitals: guard.web_vitals,
			srm: guard.srm,
			ab_action: guard.ab_action,
			// What the exceptions guardrail counts: nothing a page throws, where this is false.
			exceptions_captured: settings.autocapture_exceptions_opt_in,
			...(guard.exceptions && !settings.autocapture_exceptions_opt_in
				? { warning: EXCEPTIONS_UNSEEN }
				: {}),
		},
	};
}

const projectOf = (env: ApiEnv) => env.PROJECT_ID ?? "default";

/** The projects a token issued before tokens had any acts on: the default. */
const defaultProjectsOf = (a: Asked) => [a.options.projects?.defaultProject.id ?? projectOf(a.env)];

/**
 * The projects whose erasures a caller sees and runs (§7.5): null for every
 * one, where it reaches every project or the deployment lists none; else
 * its own. One deployment's queue holds every site's requests.
 */
function erasureReach(a: Asked): string[] | null {
	const { projects } = a.options;
	if (!projects) return null;
	const own = ownProjects(a.caller, projects);
	return own.includes(EVERY_PROJECT) ? null : [...own];
}

/**
 * Whether a token is the caller's to see and revoke: any, for a caller on
 * every project; else one whose projects are all the caller's own.
 */
function withinReach(a: Asked, record: TokenRecord): boolean {
	const { projects } = a.options;
	if (!projects) return true;
	const own = ownProjects(a.caller, projects);
	if (own.includes(EVERY_PROJECT)) return true;
	const theirs = record.projects ?? defaultProjectsOf(a);
	return theirs.every((id) => id !== EVERY_PROJECT && own.includes(id));
}

/**
 * The projects a new token acts on: those asked for, else the request's
 * project; never one beyond the issuer's, and `*` only from a token on every
 * project, and alone.
 */
function tokenProjects(a: Asked, asked: readonly string[] | undefined): string[] {
	const { projects } = a.options;
	const wanted = [...new Set(asked ?? [a.project?.id ?? projectOf(a.env)])];
	const own = projects
		? ownProjects(a.caller, projects)
		: (a.caller.projects ?? [projectOf(a.env)]);
	if (wanted.includes(EVERY_PROJECT)) {
		if (wanted.length > 1)
			throw invalid("invalid_value", "`*` is every project: name it alone", "projects");
		if (!own.includes(EVERY_PROJECT))
			throw wrongProject(
				`this token acts on ${namesOf(own)}, so cannot grant every project`,
				"projects",
			);
		return wanted;
	}
	for (const id of wanted) {
		if (!projects) {
			if (id !== projectOf(a.env))
				throw invalid(
					"invalid_value",
					`this deployment has one project, \`${projectOf(a.env)}\``,
					"projects",
				);
			continue;
		}
		if (!projects.list().some((candidate) => candidate.id === id))
			throw invalid("invalid_value", `there is no project \`${id}\` here`, "projects");
		if (!reaches(a.caller, id, projects))
			throw wrongProject(
				`this token cannot grant \`${id}\`, a project it does not act on`,
				"projects",
			);
	}
	return wanted;
}

function destinationsOf(a: Asked): DestinationsDeps {
	if (!a.options.destinations) {
		throw notConfigured(
			"hog functions need the DESTINATIONS Durable Object, which this deployment has not bound",
		);
	}
	return a.options.destinations;
}

/** An evaluation's body may hold a long judge prompt or Hog source, as a hog function's does. */
const MAX_EVALUATION_BODY_BYTES = 256 * 1024;

/**
 * An AI evaluations route's request (§5.43): the project's flags object,
 * what runs and seals for it, and a metered read of its events.
 */
function evaluationRoute(a: Asked): EvaluationRoute {
	const store = flagsOf(a);
	const project = projectOf(a.env);
	let body: Promise<unknown> | undefined;
	return {
		url: a.url,
		method: a.request.method,
		id: a.id,
		ids: a.ids,
		body: () => {
			body ??= readBody(a.request, MAX_EVALUATION_BODY_BYTES);
			return body;
		},
		store,
		deps: a.options.evaluations ?? null,
		project: { id: project, name: a.project?.name ?? project, siteUrl: siteUrlOf(a) },
		by: a.caller.id,
		holds: (scope) => grants(a.caller.scopes, scope),
		now: a.now(),
		newId: () => uuidT(a.now()),
		answering: () => metered(a),
		forget: () => forgetDefinitions(project, a.options.flagsCache),
	};
}

/**
 * An evaluations route that reads the project's generations — a Hog dry
 * run, a one-off run, a backfill's estimate and start — and so needs
 * `llm_analytics:read` beside its own scope, as reading a trace does.
 */
function readingGenerations(
	handler: (route: EvaluationRoute) => Promise<Response>,
): Choosing<unknown> {
	return choosing({
		read: () => undefined,
		scope: () => "llm_analytics:read",
		handle: (a) => handler(evaluationRoute(a)),
	});
}

function batchExportsOf(a: Asked): BatchExportsDeps {
	if (!a.options.batchExports) {
		throw notConfigured(
			"batch exports and integrations need the BATCH_EXPORTS Durable Object, which this deployment has not bound",
		);
	}
	return a.options.batchExports;
}

function warehouseOf(a: Asked): warehouse.WarehouseDeps {
	if (!a.options.warehouse) {
		throw notConfigured(
			"imports need the WAREHOUSE Durable Object, which this deployment has not bound",
		);
	}
	return a.options.warehouse;
}

/**
 * What a trace or session unit's Workflow reads outside a request (§5.43):
 * its settle probes, its quiet point, and the unit itself, each priced as a
 * question is and held to the project's budget, no token's hour metered.
 * R2 SQL is asked for at each read, so a deployment without it fails a step
 * rather than the Workflow.
 */
export function evaluationUnitReadsOf(env: ApiEnv, options: ApiOptions): EvaluationUnitReads {
	let reads: EvaluationUnitReads | undefined;
	const of = () =>
		(reads ??= evaluationUnitReads(answering(env, options, options.now ?? Date.now)));
	return {
		latestArrival: (probe) => of().latestArrival(probe),
		unitTimestamps: (unit, from, to) => of().unitTimestamps(unit, from, to),
		traceEventCount: (traceId, window, events) => of().traceEventCount(traceId, window, events),
		trace: (traceId, window) => of().trace(traceId, window),
		sessionEventCount: (sessionId, window) => of().sessionEventCount(sessionId, window),
		sessionPayloadBytes: (sessionId, window) => of().sessionPayloadBytes(sessionId, window),
		sessionTraces: (sessionId, window, limit) => of().sessionTraces(sessionId, window, limit),
		recentTraces: (sample) => of().recentTraces(sample),
		quietSessions: (sample) => of().quietSessions(sample),
	};
}

/**
 * What an evaluation backfill reads outside a request (§5.43): its
 * candidates, their count and their generations, priced as questions are
 * and held to the project's budget, no token's hour metered. The Worker
 * hands it to its `EvaluationBackfillsWorkflow`. R2 SQL is asked for at each
 * read, so a deployment without it fails a tick rather than the Workflow.
 */
export function evaluationBackfillReads(env: ApiEnv, options: ApiOptions): BackfillReads {
	const store = options.flags;
	if (!store) throw new Error("a backfill needs the project's flags object");
	let reads: BackfillReads | undefined;
	const of = () =>
		(reads ??= evaluationBackfillsApi.backfillReads(
			store,
			answering(env, options, options.now ?? Date.now),
		));
	return {
		candidates: (read) => of().candidates(read),
		count: (read) => of().count(read),
		generations: (units) => of().generations(units),
	};
}

/**
 * What plans a view's run outside a request (§5.37): the deployment's
 * objects and R2 SQL, the project's clock, and for a person's run their
 * token's hour. The Worker hands it to its `ModelRunWorkflow`.
 */
export function modelPlanner(env: ApiEnv, options: ApiOptions): ModelPlanner {
	const now = options.now ?? Date.now;
	return views.viewPlanner({
		context: async () => {
			const deps = options.warehouse;
			if (!deps) throw new Error("a view's run needs the WAREHOUSE object");
			const zone = zoneOf(env);
			const clock: Clock = { now: now(), weekStart: weekStartOf(env), zone: Zone.of(zone) };
			const asked = askedViews(options, clock.now, zone, clock);
			return {
				store: deps.store,
				project: projectOf(env),
				clock,
				maxBytes: maxBytesOf(env),
				warehouse: () =>
					offers(options.products, "warehouse") ? warehouse.sqlTables(deps) : Promise.resolve([]),
				revenue: () =>
					offers(options.products, "revenue_analytics")
						? sqlViews(deps, asked)
						: Promise.resolve([]),
				revenueReads: async (text) => {
					if (!/\b(revenue|mrr)\b/i.test(text) || !/\b(persons|groups)\b/i.test(text))
						return undefined;
					if (!offers(options.products, "revenue_analytics")) {
						return { refused: parked("revenue_analytics").body.detail };
					}
					try {
						return await revenueReads(deps, asked, async () => null);
					} catch (error) {
						if (error instanceof ApiError) return { refused: error.body.detail };
						throw error;
					}
				},
				materializes: true,
			};
		},
		answering: (params) => {
			const base = answering(env, options, now);
			const store = options.tokens ?? (env.TOKENS ? objectTokenStore(env.TOKENS) : undefined);
			if (params.trigger !== "manual" || !params.by || !store) return base;
			const caller = { id: params.by } as Caller;
			return { ...base, meter: meterOf(env, caller, store, now(), options.waitUntil) };
		},
	});
}

/** What views are read, written and run with (§5.37): the project's imports object, its tables, its clock. */
function viewsOf(a: Asked): views.ViewsContext {
	if (!a.options.warehouse) {
		throw notConfigured(
			"views need the WAREHOUSE Durable Object, which this deployment has not bound",
		);
	}
	return viewsContextOf(a, a.options.warehouse);
}

function viewsContextOf(a: Asked, deps: warehouse.WarehouseDeps): views.ViewsContext {
	return {
		store: deps.store,
		project: projectOf(a.env),
		clock: clockOf(a),
		maxBytes: maxBytesOf(a.env),
		warehouse: () =>
			offers(a.options.products, "warehouse") ? warehouse.sqlTables(deps) : Promise.resolve([]),
		revenue: () => revenueViewsOf(a),
		revenueReads: (text) => sqlRevenue(a, text),
		answering: () => metered(a),
		materializes: a.options.models?.materializes === true,
	};
}

/**
 * The views a query reads (§6.2): `exchange_rate` and the revenue views, and
 * the project's own, each its table where materialized, unless asked for
 * their definitions with `"materialized": false` (§5.37).
 */
async function readViews(a: Asked, materialized?: boolean) {
	// The project's own, only where data modeling is offered (§3.12).
	if (!a.options.warehouse || !offers(a.options.products, "data_modeling")) {
		return revenueViewsOf(a);
	}
	const read = await views.sqlViewsOf(
		viewsContextOf(a, a.options.warehouse),
		materialized === undefined ? {} : { materialized },
	);
	return read.views;
}

/** A body that may be empty: PostHog's actions take none. Its fields' names noted, as `readBody`'s are. */
async function readBodyOrNothing(request: Request): Promise<unknown> {
	const text = await request.text();
	if (text.trim() === "") return undefined;
	if (text.length > MAX_BODY_BYTES) throw tooLarge(MAX_BODY_BYTES);
	let body: unknown;
	try {
		body = JSON.parse(text) as unknown;
	} catch {
		throw invalid("invalid_json", "the body is not JSON");
	}
	noteBody(request, body);
	return body;
}

function libraryOf(a: Asked): LibraryClient {
	if (!a.options.library) {
		throw notConfigured(
			"insights, dashboards, annotations, notebooks and recording playlists need the LIBRARY Durable Object, which this deployment has not bound",
		);
	}
	return a.options.library;
}

/** Who writes an insight or a dashboard, and when; a limited credential's, marked so (§5.45). */
const libraryWriterOf = (a: Asked): Writer => ({
	by: a.caller.id,
	now: a.now(),
	...(isLimited(a.caller) ? { agent: true } : {}),
});

/**
 * A limited credential's own limits on alerts (§5.29): the project's
 * `agent_writes`, its defaults where the flags object is not bound; none for
 * full access.
 */
async function alertCapsOf(a: Asked): Promise<AgentAlertCaps | undefined> {
	if (!isLimited(a.caller)) return undefined;
	const flags = a.options.flags;
	return agentAlertCaps(agentWritesOf(flags ? (await flags.projectSettings()).agent_writes : {}));
}

/**
 * A limited credential's write to an insight, a dashboard or an alert
 * (§5.45): one limited credentials made is theirs to change; one a person
 * made is asked of a person, `answer` making the change request. One not
 * there, or not the token's to see, is the write's to answer, 404, never a
 * request that would say it is there. `ref` is a dashboard other than the
 * path's: one a tile moves to.
 */
async function refuseUnlessAgentMade(
	a: Asked,
	kind: "insight" | "dashboard" | "alert",
	ref = a.id,
): Promise<void> {
	if (!isLimited(a.caller)) return;
	const library = libraryOf(a);
	if (kind === "dashboard") {
		if (!/^[1-9][0-9]{0,14}$/.test(ref)) return;
		const view = await library.dashboard(Number(ref));
		if (!view || view.dashboard.agent_made) return;
		const { name, id } = view.dashboard;
		throw new agentWrites.PolicyRefusal(
			notMadeByAgents(`the dashboard ${name ? quoted(name) : String(id)}`),
			a.now(),
		);
	}
	if (kind === "insight") {
		const insight = await library.insight(a.id, true);
		if (!insight || insight.agent_made) return;
		const name = insight.name || insight.derived_name;
		throw new agentWrites.PolicyRefusal(
			notMadeByAgents(`the insight ${name ? quoted(name) : insight.short_id}`),
			a.now(),
		);
	}
	const view = await library.alert(a.id);
	if (!view) {
		// A live alert's maker, as an insight alert's (§5.29).
		const live = await library.liveAlert(a.id);
		if (!live || !grants(a.caller.scopes, LIVE_ALERT_SCOPE) || live.alert.agent_made) return;
		throw new agentWrites.PolicyRefusal(
			notMadeByAgents(`the alert ${live.alert.name ? quoted(live.alert.name) : live.alert.id}`),
			a.now(),
		);
	}
	// One the token may not see is the write's to answer, 404, as if it were not there.
	if (!grants(a.caller.scopes, savedQuestionScope(view.insight.question))) return;
	const { alert } = view;
	if (alert.agent_made) return;
	throw new agentWrites.PolicyRefusal(
		notMadeByAgents(`the alert ${alert.name ? quoted(alert.name) : alert.id}`),
		a.now(),
	);
}

/**
 * Where the project's campaign links answer (§5.71): the deployment's own
 * address, under `PUBLIC_URL` or the request's origin, naming the project
 * where the deployment serves several; and the site's own hosts, where the
 * project says its Worker serves links (`links.site_path`).
 */
async function linkAddresses(a: Asked): Promise<linksApi.LinkAddresses> {
	const origin = a.env.PUBLIC_URL?.replace(/\/+$/u, "") ?? new URL(a.request.url).origin;
	const flags = a.options.flags;
	const settings = flags ? linksSettingsOf((await flags.projectSettings()).links) : null;
	const sitePath = settings?.site_path ?? null;
	return {
		origin,
		project: a.project ? a.project.id : null,
		sitePath,
		siteHosts: sitePath === null ? [] : [...(await siteHosts(a))],
	};
}

/**
 * A limited credential's link to a host that is neither the project's own
 * nor one a person listed (`links.agent_hosts`): asked of a person, `answer`
 * making the change request (§5.71, §5.45). Full access links anywhere.
 */
async function refuseForeignLink(a: Asked, destination: string): Promise<void> {
	if (!isLimited(a.caller)) return;
	const host = new URL(destination).hostname;
	const listed = linksSettingsOf((await flagsOf(a).projectSettings()).links).agent_hosts;
	if (hostAllowed(host, listed) || hostAllowed(host, await siteHosts(a))) return;
	throw new agentWrites.PolicyRefusal(foreignLinkHost(host), a.now());
}

/**
 * A campaign link made or changed, in the project's activity record (§5.45)
 * as `Link`, whoever did it: what it led to and added before, and after.
 * Nothing where the flags object, which keeps the record, is not bound.
 */
async function recordLink(
	a: Asked,
	activity: "created" | "updated",
	before: StoredLink | null,
	after: StoredLink,
): Promise<void> {
	if (!a.options.flags?.recordActivity) return;
	await a.options.flags.recordActivity({
		at: a.now(),
		scope: "Link",
		item_id: after.id,
		item_key: after.key,
		activity,
		note: agentWrites.noteOf(writesAsked(a)),
		before: before ? linksApi.linkRecord(before) : null,
		after: linksApi.linkRecord(after),
		before_version: null,
		after_version: null,
		experiment_id: null,
	});
}

/**
 * A limited credential's change to a share link (§5.47): what the link
 * would show checked first — the object there, and every question it shows
 * the token's to ask, or 404 and 403 as the write would answer — then its
 * object limited credentials made, or a person's to approve; and a link
 * opened, or its password taken off, a person's to approve, its own
 * object's too: anyone with the link sees it.
 */
async function refuseUnlessShareable(
	a: Asked,
	holds: (scope: Scope) => boolean,
	kind: "insight" | "dashboard",
	body?: unknown,
): Promise<void> {
	if (!isLimited(a.caller)) return;
	await sharing.readSharing(shareOwnerOf(a, holds), kind, a.id);
	await refuseUnlessAgentMade(a, kind);
	const opens = body as { enabled?: unknown; password_required?: unknown } | null | undefined;
	if (opens?.enabled === true || opens?.password_required === false)
		throw new agentWrites.PolicyRefusal(SHARE_REVIEW, a.now());
}

/**
 * What a share's owner's routes are given (§5.47): the library, whether the
 * caller holds what the link shows, the link's URL — under `PUBLIC_URL`, or
 * the request's own origin, naming its project where the deployment serves
 * several — and the activity record, where the flags object keeps one.
 */
function shareOwnerOf(
	a: Asked,
	holds: (scope: Scope) => boolean = () => true,
): sharing.OwnerContext {
	const flags = a.options.flags;
	const record = flags?.recordActivity?.bind(flags);
	const origin = a.env.PUBLIC_URL?.replace(/\/+$/u, "") ?? new URL(a.request.url).origin;
	const project = a.project ? `?project=${encodeURIComponent(a.project.id)}` : "";
	return {
		store: libraryOf(a),
		holds,
		by: libraryWriterOf(a),
		urlOf: (token) => `${origin}/v0/shared/${token}${project}`,
		note: flags ? agentWrites.noteOf(writesAsked(a)) : null,
		...(record ? { record } : {}),
		...(a.options.shareCache ? { cache: a.options.shareCache } : {}),
		project: projectOf(a.env),
	};
}

/** A share link's limit from its var: the default unless set, false for none. */
function shareLimitOf(
	value: string | number | boolean | undefined,
	fallback: number,
): number | false {
	if (value === undefined || value === "") return fallback;
	if (value === false || String(value).trim().toLowerCase() === "false") return false;
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * What a share link is answered with (§5.47): the project's library, the
 * location's copy and rates, and `/v0/query`'s own asking, its questions
 * metered an hour by what the link shares — not by its token, so rotating
 * it starts no new hour.
 */
function shareLinkOf(a: Unauthenticated): sharing.LinkContext {
	const { env, options, now } = a;
	const tokens = options.tokens ?? (env.TOKENS ? objectTokenStore(env.TOKENS) : undefined);
	const budget = Number(env.SHARE_HOURLY_BYTES ?? hourlyBytesOf(env));
	return {
		store: options.library,
		project: projectOf(env),
		now: now(),
		...(options.shareCache ? { cache: options.shareCache } : {}),
		...(options.shareLimiter ? { limiter: options.shareLimiter } : {}),
		limits: {
			link: shareLimitOf(env.SHARE_RATE_LIMIT, sharing.DEFAULT_SHARE_RATE_LIMIT),
			client: shareLimitOf(env.SHARE_CLIENT_RATE_LIMIT, sharing.DEFAULT_SHARE_CLIENT_RATE_LIMIT),
		},
		ask: async (question, share) => {
			const hour = hourOf(now());
			const id = `share:${projectOf(env)}:${share.kind}:${share.object}`;
			const meter: Meter | undefined = tokens
				? {
						budget: Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : hourlyBytesOf(env),
						resets: hour + 3_600_000,
						used: () => tokens.used(id, hour),
						charge: (bytes) => {
							const charged = tokens.charge(id, hour, bytes).catch((error: unknown) => {
								console.error(
									"could not charge a share link's hour",
									error instanceof Error ? error.message : "error",
								);
							});
							options.waitUntil?.(charged);
						},
					}
				: undefined;
			const asking = { ...answering(env, options, now), ...(meter ? { meter } : {}) };
			return ask(question, await preparing(asking, options, question));
		},
	};
}

/**
 * What a skill route is answered with (§5.44): the project's library object,
 * who writes, its cap, and whether the caller reads the project's skills — as
 * the router answers it for a read; a write, needing `llm_skill:write`, does.
 */
const skillsOf = (a: Asked, holds: (scope: Scope) => boolean = () => true): SkillsContext => ({
	library: a.options.library,
	by: a.caller.id,
	now: a.now(),
	storeMaxBytes: skillsMaxBytes(a.env.SKILLS_MAX_BYTES),
	holds,
	// A limited credential's skill is asked of a person: `answer` makes the change request.
	review: () => {
		if (isLimited(a.caller)) throw new agentWrites.PolicyRefusal(SKILL_REVIEW, a.now());
	},
});

/** What a prompt route is answered with (§5.42): the project's library object, who writes, and the location's cache a change drops. */
const promptsOf = (a: Asked): promptsApi.PromptsContext => ({
	library: a.options.library,
	by: a.caller.id,
	now: a.now(),
	cache: a.options.promptCache,
	project: projectOf(a.env),
});

/**
 * An SQL alert's write priced as its check would be now (§5.29,
 * §3.9): its question dry-run as the project; refused over what one question
 * may read; null where pricing cannot be made here (no manifests).
 */
async function alertWriteEstimate(
	a: Asked,
	view: AlertView,
): Promise<ReturnType<typeof checkEstimateJson> | null> {
	const { alert, insight } = view;
	const asked = checkQuestionAt(currentQuestion(insight.question));
	if (!asked) return null;
	let answer: unknown;
	try {
		answer =
			asked.kind === "sql"
				? await askSavedSql(a.env, a.options, asked, { dry_run: true })
				: await askSaved(a.env, a.options, asked, { dry_run: true });
	} catch (error) {
		// Pricing needs the tables' manifests: a deployment without them prices nothing.
		if (error instanceof ApiError && error.body.code === "not_configured") return null;
		throw error;
	}
	const estimate = (answer as { meta?: { estimate?: Priced } } | null)?.meta?.estimate;
	if (!estimate) return null;
	const most = maxBytesOf(a.env);
	if (estimate.bytes > most) {
		throw new ApiError(422, {
			type: "invalid_request",
			code: "over_budget",
			detail: `each check of this alert would read about ${estimate.bytes} bytes, over the ${most} one question may read: give its insight a shorter window, or less to read`,
			extra: { estimate, max_bytes: most },
		});
	}
	return checkEstimateJson(estimate, alert.calculation_interval);
}

/** An insight's SQL, read as an endpoint's query is when it is saved, said of `question` (§5.28). */
const insightSqlReader =
	(a: Asked): SqlReader =>
	async (raw) =>
		(await readSqlDefinition(raw, endpointWriting(a), {
			attr: "question",
			noun: "insight",
		})) as unknown as Record<string, unknown>;

/**
 * An insight's SQL answered for a request, as `POST /v0/sql` answers, whole:
 * its variables' defaults spliced in, 100 rows unless its own `LIMIT` says,
 * the token's hour metered (§5.28).
 */
async function answerInsightSql(a: Asked, sql: SqlAsked): Promise<unknown> {
	if (!hasParser()) {
		throw notConfigured("SQL needs its parser, which this deployment has not been given");
	}
	const answering = await sqlAnsweringOf(a, sql.definition.query);
	return runSqlDefinition(
		sql.definition,
		{
			values: sqlDefaults(sql.definition, sqlClock(sql.definition, clockOf(a))),
			limit: PAGE.default,
			probe: true,
			dry_run: sql.dry_run,
			max_bytes: sql.max_bytes,
		},
		answering,
	);
}

/** What an endpoint's query is checked with when it is written (§5.36). */
const endpointWriting = (a: Asked): WriteContext => ({
	clock: clockOf(a),
	project: projectOf(a.env),
	maxBytes: maxBytesOf(a.env),
	warehouse: () => syncedTablesOf(a),
	views: () => readViews(a),
});

/** What an endpoint's run is answered with: the caller's token metered, as `/v0/query` meters it (§5.36). */
function endpointRunning(a: Asked): RunDeps {
	const clock = () => clockOf(a);
	return {
		store: libraryOf(a),
		cache: a.options.endpointCache,
		// What its kept answers are keyed by, beside what was asked (§3.8).
		...(a.options.erasureEpoch ? { epoch: a.options.erasureEpoch } : {}),
		project: projectOf(a.env),
		zone: clock().zone?.name ?? "UTC",
		clock,
		now: a.now,
		token: a.caller.id,
		maxBytes: maxBytesOf(a.env),
		...(a.options.waitUntil ? { waitUntil: a.options.waitUntil } : {}),
		askQuestion: async (question) => ask(question, await prepared(a, question)),
		sqlAnswering: (query) => sqlAnsweringOf(a, query),
	};
}

/** What saved SQL is answered with: the asker's answering, and the synced tables, views and revenue it may read. */
async function sqlAnsweringOf(a: Asked, query: string | undefined): Promise<Answering> {
	const synced = await syncedTablesOf(a);
	const views = await readViews(a);
	const revenue = query === undefined ? undefined : await sqlRevenue(a, query);
	return {
		...metered(a),
		...(synced.length ? { warehouse: synced } : {}),
		...(views.length ? { views } : {}),
		...(revenue ? { revenue } : {}),
	};
}

/**
 * What the views over the synced tables are made with (§5.35): the
 * project's base currency, read only where a source has views or it names
 * revenue events; its zone; now; and its revenue events, with its test
 * account filters and its group types where they read them.
 */
/**
 * What SQL reads a person's and a group's revenue now with, where a query
 * may name one: `persons.revenue`, `groups.mrr` (§5.35); or why it cannot,
 * which a query naming one is refused with.
 */
async function sqlRevenue(
	a: Asked,
	query: string,
): Promise<RevenueReads | { refused: string } | undefined> {
	if (!/\b(revenue|mrr)\b/i.test(query) || !/\b(persons|groups)\b/i.test(query)) return undefined;
	if (!offers(a.options.products, "revenue_analytics")) {
		return { refused: parked("revenue_analytics").body.detail };
	}
	try {
		return await revenueReads(a.options.warehouse, viewsAsked(a), async () =>
			a.options.rollup_covers
				? a.options.rollup_covers({ from: new Date(0), to: new Date(a.now()) }, "revenue")
				: null,
		);
	} catch (error) {
		if (error instanceof ApiError) return { refused: error.body.detail };
		throw error;
	}
}

function viewsAsked(a: Asked): ViewsAsked {
	return askedViews(a.options, a.now(), zoneOf(a.env), clockOf(a));
}

/**
 * The synced tables SQL may read: none of imports' where they are parked
 * (§3.12); the ad accounts' tables always, as the loop's (§5.64), and
 * Search Console's, the site audit's, Bing Webmaster Tools' and AI
 * visibility's (§5.72).
 */
async function syncedTablesOf(a: Asked): Promise<WarehouseTableRef[]> {
	const [synced, ads, search, audit, bing, visibility] = await Promise.all([
		offers(a.options.products, "warehouse")
			? warehouse.sqlTables(a.options.warehouse)
			: Promise.resolve([]),
		adsApi.adSqlTables(a.options.ads, projectOf(a.env)),
		searchConsoleApi.searchSqlTables(a.options.searchConsole, projectOf(a.env)),
		siteAuditApi.auditSqlTables(a.options.siteAudit, projectOf(a.env)),
		bingApi.bingSqlTables(a.options.bingWebmaster, projectOf(a.env)),
		aiVisibilityApi.aiVisibilitySqlTables(a.options.aiVisibility, projectOf(a.env)),
	]);
	return [...synced, ...ads, ...search, ...audit, ...bing, ...visibility];
}

/** `exchange_rate` and the revenue views SQL may read: none where revenue analytics is parked (§3.12). */
function revenueViewsOf(a: Asked): Promise<SqlView[]> {
	return offers(a.options.products, "revenue_analytics")
		? sqlViews(a.options.warehouse, viewsAsked(a))
		: Promise.resolve([]);
}

/**
 * `viewsAsked`, from what any request asks with: the deployment's objects,
 * now, the project's zone and its clock, and its settings where they are
 * read already.
 */
function askedViews(
	options: ApiOptions,
	now: number,
	zone: string,
	clock: Clock,
	read?: () => Promise<ProjectSettings>,
): ViewsAsked {
	let kept: Promise<ProjectSettings> | undefined;
	const settings = () =>
		(kept ??=
			read?.() ??
			(async () => settingsOf(options.flags ? await options.flags.projectSettings() : {}))());
	return {
		base: async () => (await settings()).base_currency,
		zone,
		now,
		events: async () => {
			const project = await settings();
			const events = project.revenue_analytics.events;
			if (events.length === 0) return null;
			const types = options.flags ? await options.flags.listGroupTypes() : {};
			const groupTypes = [0, 1, 2, 3, 4].map((index) => types[String(index)] ?? null);
			return { events, groupTypes, ...(await revenueTests(options, project, clock)) };
		},
	};
}

/**
 * The project's test account filters, as its revenue events' views read
 * them: where its revenue analytics leaves test accounts out. A filter that
 * cannot be read over events alone, a session's, is said rather than left out.
 */
async function revenueTests(
	options: ApiOptions,
	project: ProjectSettings,
	clock: Clock,
): Promise<Pick<EventsAsked, "test" | "refused">> {
	const given = project.test_account_filters;
	if (!project.revenue_analytics.filter_test_accounts || given.length === 0) return { test: null };
	try {
		const cohorts = cohortIdsIn([given]);
		const test = readFilters(given as never, "test_account_filters", clock, {
			...(cohorts.length > 0 ? { cohorts: await loadCohorts(cohorts, flagsOf({ options })) } : {}),
			...(namesGroupTypes(given)
				? { groupTypes: groupTypesOf(await flagsOf({ options }).listGroupTypes()) }
				: {}),
		});
		return { test: test ?? null };
	} catch (error) {
		if (!(error instanceof ApiError)) throw error;
		return {
			test: null,
			refused: `the project's test account filters cannot be read over its revenue events: ${error.body.detail}`,
		};
	}
}

/** Who asks of imports, and when: a token that may change them reads them as PostHog's `manager`. */
const importerOf = (a: Asked): warehouse.WarehouseCaller => ({
	by: a.caller.id,
	now: a.now(),
	newId: () => uuidT(a.now()),
	level: grants(a.caller.scopes, "external_data_source:write") ? "manager" : "viewer",
	publicUrl: a.env.PUBLIC_URL ?? null,
	project: a.project?.id ?? null,
});

/** Who writes a hog function or a batch export, and when; a new one's id time-ordered, as PostHog's `UUIDTModel`'s are. */
const writerOf = (a: Asked) => ({ by: a.caller.id, now: a.now(), newId: () => uuidT(a.now()) });

/**
 * What a destination's write calls where it would send anew (§5.25): a
 * limited credential's is asked of a person, `answer` making the change request.
 */
const destinationReview = (a: Asked) => () => {
	if (isLimited(a.caller)) throw new agentWrites.PolicyRefusal(DESTINATION_REVIEW, a.now());
};

/** The deployment's public origin, which destinations' links are made from. */
const siteUrlOf = (a: Asked) =>
	(a.env.PUBLIC_URL ?? new URL(a.request.url).origin).replace(/\/+$/, "");

/**
 * The project's hog functions `affected` names, their filters compiled again,
 * and the definitions' copies dropped where one changed. A deployment without
 * the flags object has none.
 */
async function refreshed(
	a: Asked,
	affected: Parameters<typeof refreshHogFunctions>[1],
): Promise<number> {
	if (!a.options.flags) return 0;
	const changed = await refreshHogFunctions(a.options.flags, affected, a.now());
	if (changed > 0) await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
	return changed;
}

/** Whether the project's test-account filters name the cohort. */
async function testAccountsName(a: Asked, cohortId: number): Promise<boolean> {
	const filters = settingsOf(await flagsOf(a).projectSettings()).test_account_filters;
	return filters.some(
		(filter) =>
			(filter as { type?: unknown; value?: unknown } | null)?.type === "cohort" &&
			Number((filter as { value?: unknown }).value) === cohortId,
	);
}

/**
 * `GET /v0/privacy/notice` (§5.46): public, the project named by its SDK's
 * token, `?token=`, else the one the request names or the default, as the
 * rest of the API's (§3.2); as JSON, unless it asks for Markdown or HTML. Cached five minutes
 * by whoever fetches it, and fetchable from any page.
 */
/**
 * `GET /v0/slots/assets/{name}?token=`: the image of the project whose
 * public token is sent (the deployment's one project's where it has one),
 * to anyone naming its hash (§5.52).
 */
async function answerSlotAsset(a: Unauthenticated): Promise<Response> {
	const token = a.url.searchParams.get("token");
	let { env, options } = a;
	if (token) {
		const found = options.projects?.list().find((candidate) => candidate.token === token);
		if (options.projects && found) ({ env, options } = forProject(env, options, found));
		else if (options.projects || token !== env.PROJECT_TOKEN) {
			throw notFound("no project here has that token: send the one its SDKs send, as `token`");
		}
	} else if (options.projects) {
		throw invalid("missing_field", "send the project's token as `token`", "token");
	}
	return slotAssets.assetAnswer(options.slotAssets, projectOf(env), a.id, a.request.method);
}

async function answerPrivacyNotice(a: Unauthenticated): Promise<Response> {
	const format = a.url.searchParams.get("format") ?? "json";
	if (format !== "markdown" && format !== "html" && format !== "json") {
		throw invalid("invalid_value", "`format` is `markdown`, `html` or `json`", "format");
	}
	const token = a.url.searchParams.get("token");
	let { env, options } = a;
	let project = a.project;
	if (token) {
		const projects = options.projects;
		const found = projects?.list().find((candidate) => candidate.token === token);
		if (projects && found) {
			({ env, options } = forProject(env, options, found));
			project = found;
		} else if (projects || token !== env.PROJECT_TOKEN) {
			throw notFound("no project here has that token: send the one its SDKs send, as `token`");
		}
	}
	const settings = settingsOf(options.flags ? await options.flags.projectSettings() : {});
	const running =
		options.flags && options.destinations
			? (await options.flags.listHogFunctions()).filter(
					(fn) => fn.enabled && !fn.deleted && fn.type === "destination",
				)
			: [];
	const destinations = running.map((fn) =>
		typeof fn.name === "string" && fn.name !== "" ? fn.name : "a destination",
	);
	const notice = privacyNotice({
		project: {
			id: projectOf(env),
			name: project?.name ?? projectOf(env),
			token: project?.token ?? env.PROJECT_TOKEN ?? "",
		},
		settings,
		facts: options.privacy ?? NO_PRIVACY_FACTS,
		offered: {
			errors: options.issues !== undefined,
			surveys: options.flags !== undefined && offers(options.products, "surveys"),
		},
		destinations: [...new Set(destinations)],
		// The ad platforms it sends conversions to, named with what each is sent.
		advertising: adPartnerTemplatesOf(running),
		// A running router carrying its routes in the site's own links (§5.62).
		routeLinks: options.flags
			? (await options.flags.experiments({ op: "list" })).experiments.some(
					(experiment) => !experiment.deleted && isRunning(experiment) && carriesLinks(experiment),
				)
			: false,
		// A campaign link kept, archived or not: each still redirects, and counts its clicks (§5.71).
		links: options.library
			? (await options.library.listLinks({ archived: true, limit: 1 })).links.length > 0
			: false,
	});
	const headers = {
		"cache-control": "public, max-age=300",
		"access-control-allow-origin": "*",
	};
	if (format === "json") return Response.json(notice, { headers });
	return new Response(format === "html" ? noticeHtml(notice) : noticeMarkdown(notice), {
		headers: {
			...headers,
			"content-type":
				format === "html" ? "text/html; charset=utf-8" : "text/markdown; charset=utf-8",
		},
	});
}

/**
 * What `web_ai_bots` reads beside its question: the agents' requests
 * the site's Worker counted into `PAGE_TALLIES`, and the project's goal, as
 * a findings digest picks it (§5.58), where the question names none.
 */
function aiBotsExtras(a: Asked): AiBotsExtras {
	return {
		agents: agentRequestsReaderOf(a.env, a.options.crawlers ?? {}, a.now, projectOf(a.env)),
		goal: async () => {
			if (!a.options.flags) return null;
			const store = a.options.flags;
			const settings = findingsApi.findingsSettingsOf(
				(await store.projectSettings())[findingsApi.FINDINGS_SETTING],
			);
			return (await findingsApi.measuredOf(store, settings)).goal;
		},
	};
}

function flagsOf(a: Pick<Asked, "options">): FlagStore {
	if (!a.options.flags) {
		throw notConfigured("flags need the FLAGS Durable Object, which this deployment has not bound");
	}
	return a.options.flags;
}

/**
 * Rules v1's `filters`, refused by name: without a version they would be
 * refused field by field, which says less.
 */
function refuseRulesV1(body: unknown): void {
	const filters = (body as { filters?: unknown } | null)?.filters;
	if (filters === null || typeof filters !== "object" || Array.isArray(filters)) return;
	if ("version" in filters && filters.version === 2) return;
	throw invalid(
		"unsupported",
		"`filters` must be Rules v2, config version 2: `version`, `return_type`, `default_value` and `rules` (FLAGS.md §5). Rules v1's `groups`, `multivariate` and `payloads` are not accepted",
		"filters.version",
	);
}

/** The API's code for a problem with a written flag's or cohort's fields. */
const CODES: Record<string, string> = { required: "missing_field", invalid: "invalid_value" };

function refused(refusal: Refusal): Error {
	if (refusal.status === 409) return conflict(refusal.detail);
	const [first, ...more] = refusal.problems;
	if (!first) return invalid("invalid_value", "the write was refused");
	const error = invalid(CODES[first.code] ?? first.code, first.detail, first.attr);
	// Every problem, where there is more than one: a form can mark each field.
	if (more.length > 0) {
		error.body.extra = {
			problems: refusal.problems.map((p) => ({
				code: CODES[p.code] ?? p.code,
				detail: p.detail,
				attr: p.attr,
			})),
		};
	}
	return error;
}

function writtenOf(written: Written): StoredFlag {
	if ("refused" in written) throw refused(written.refused);
	return written.flag;
}

function cohortWrittenOf(written: CohortWritten): StoredCohort {
	if ("refused" in written) throw refused(written.refused);
	return written.cohort;
}

const noCohort = (id: string) => notFound(`there is no cohort with the id ${id}`);

const noFeature = (id: string) => notFound(`there is no early access feature with the id ${id}`);

/**
 * A feature as PostHog's `EarlyAccessFeatureSerializer` gives it, but for
 * its owner and access level, which PostHog's users and roles set: its flag
 * as the flags API gives one.
 */
function featureJson(feature: StoredFeature, flags: ReadonlyMap<number, StoredFlag>) {
	const flag = feature.feature_flag_id === null ? undefined : flags.get(feature.feature_flag_id);
	return {
		id: feature.id,
		feature_flag: flag ? flagJson(flag) : null,
		name: feature.name,
		description: feature.description,
		stage: feature.stage,
		documentation_url: feature.documentation_url,
		payload: truthy(feature.payload) ? feature.payload : {},
		created_at: iso(feature.created_at),
		created_by: feature.created_by,
	};
}

async function featureAnswer(feature: StoredFeature, store: FlagStore) {
	const listed = await store.list();
	return featureJson(feature, new Map(listed.flags.map((flag) => [flag.id, flag])));
}

/** At most this many severity rules a project: PostHog's limit. */
const MAX_SEVERITY_RULES = 100;

const RULE_REQUESTS = {
	suppression: SuppressionRuleRequest,
	grouping: GroupingRuleRequest,
	severity: SeverityRuleRequest,
} as const;

const RULE_CHANGES = {
	suppression: SuppressionRuleChange,
	grouping: GroupingRuleChange,
	severity: SeverityRuleChange,
} as const;

/** A grouping rule's issue: the one its fingerprint, `custom-rule:<id>`, is in. */
async function groupedIssue(store: IssueStore, ruleId: string) {
	const owner = await store.issueOfFingerprint(`custom-rule:${ruleId}`);
	const issue = owner === null ? null : await store.getIssue(owner);
	return issue ? { id: issue.id, name: issue.name } : null;
}

async function listRules(a: Asked, kind: RuleKind): Promise<Response> {
	const store = issuesOf(a.options.issues);
	const rules = (await store.rules()).filter((rule) => rule.kind === kind);
	const answered = await Promise.all(
		rules.map(async (rule) =>
			ruleJson(rule, kind === "grouping" ? await groupedIssue(store, rule.id) : undefined),
		),
	);
	return json({ rules: answered });
}

async function oneRule(a: Asked, kind: RuleKind): Promise<Response> {
	const store = issuesOf(a.options.issues);
	const id = ruleIdOf(kind, a.id);
	const rule = (await store.rules()).find((one) => one.id === id && one.kind === kind);
	if (!rule) throw noRule(kind, a.id);
	return json(ruleJson(rule, kind === "grouping" ? await groupedIssue(store, rule.id) : undefined));
}

/**
 * What drops exceptions at ingest, a limited credential's asked of a person
 * (§5.22, §5.45): `answer` makes the change request.
 */
function suppressionReview(a: Asked): void {
	if (isLimited(a.caller)) throw new agentWrites.PolicyRefusal(SUPPRESSION_REVIEW, a.now());
}

async function createRule(a: Asked, kind: RuleKind): Promise<Response> {
	const parsed = v.safeParse(RULE_REQUESTS[kind], await readBody(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, `a ${kind} rule`);
	if (kind === "suppression") suppressionReview(a);
	const body = parsed.output as {
		filters?: v.InferOutput<typeof SuppressionRuleRequest>["filters"];
		sampling_rate?: number;
		severity?: "low" | "medium" | "high" | "critical";
		description?: string | null;
		order_key?: number;
	};
	const filters = body.filters ?? [];
	const tree = ruleTree(filters, "filters", clockOf(a));
	// PostHog's: a grouping rule matching everything would make one issue of every exception.
	if (kind === "grouping" && tree.length === 0) {
		throw invalid("invalid_value", "Filters must contain at least one filter value.", "filters");
	}
	const store = issuesOf(a.options.issues);
	if (kind === "severity") {
		const kept = (await store.rules()).filter((rule) => rule.kind === "severity").length;
		if (kept >= MAX_SEVERITY_RULES) {
			throw invalid(
				"limit_exceeded",
				`A project has at most ${MAX_SEVERITY_RULES} severity rules.`,
				"filters",
			);
		}
	}
	const made = await store.createRule(
		kind,
		{
			filters,
			tree,
			...(body.order_key === undefined ? {} : { order_key: body.order_key }),
			...(body.sampling_rate === undefined ? {} : { sampling_rate: body.sampling_rate }),
			...(body.severity === undefined ? {} : { severity: body.severity }),
			...(body.description === undefined || body.description === null
				? {}
				: { description: body.description }),
		},
		a.now(),
	);
	return json(ruleJson(made, kind === "grouping" ? null : undefined), 201);
}

async function updateRule(a: Asked, kind: RuleKind): Promise<Response> {
	const id = ruleIdOf(kind, a.id);
	const parsed = v.safeParse(RULE_CHANGES[kind], await readBody(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, `a change to a ${kind} rule`);
	const body = parsed.output as {
		filters?: v.InferOutput<typeof SuppressionRuleRequest>["filters"];
		sampling_rate?: number;
		severity?: "low" | "medium" | "high" | "critical";
		description?: string | null;
	};
	const tree =
		body.filters === undefined ? undefined : ruleTree(body.filters, "filters", clockOf(a));
	// What it drops: its filters, or how many of those they match.
	if (kind === "suppression" && (body.filters !== undefined || body.sampling_rate !== undefined)) {
		suppressionReview(a);
	}
	if (kind === "grouping" && tree !== undefined && tree.length === 0) {
		throw invalid("invalid_value", "Filters must contain at least one filter value.", "filters");
	}
	const store = issuesOf(a.options.issues);
	const changed = await store.updateRule(
		kind,
		id,
		{
			...(body.filters === undefined || tree === undefined ? {} : { filters: body.filters, tree }),
			...(body.sampling_rate === undefined ? {} : { sampling_rate: body.sampling_rate }),
			...(body.severity === undefined ? {} : { severity: body.severity }),
			...(body.description === undefined || body.description === null
				? {}
				: { description: body.description }),
		},
		a.now(),
	);
	if (!changed) throw noRule(kind, a.id);
	return json(
		ruleJson(changed, kind === "grouping" ? await groupedIssue(store, changed.id) : undefined),
	);
}

async function deleteRule(a: Asked, kind: RuleKind): Promise<Response> {
	const id = ruleIdOf(kind, a.id);
	if (!(await issuesOf(a.options.issues).deleteRule(kind, id))) throw noRule(kind, a.id);
	return new Response(null, { status: 204 });
}

async function reorderRules(a: Asked, kind: RuleKind): Promise<Response> {
	const parsed = v.safeParse(RuleReorder, await readBody(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, "an order of rules");
	const orders: Record<string, number> = {};
	for (const [raw, order] of Object.entries(parsed.output.orders)) {
		const id = uuidOf(raw);
		if (id) orders[id] = order;
	}
	await issuesOf(a.options.issues).reorderRules(kind, orders, a.now());
	return new Response(null, { status: 204 });
}

/**
 * A build's uploads (§5.52, §5.54): `release:write` held by name where the
 * credential is limited, never through `*` alone, as `change_request:write`
 * is held; full access holds it with everything.
 */
function buildsOnly(caller: Caller): void {
	if (isLimited(caller) && !caller.scopes.includes(RELEASES)) throw missingScope(RELEASES);
}

/**
 * Conversions (§5.61): `conversion:write` held by name where the credential
 * is limited, never through `*` alone, as `release:write` is held; full
 * access holds it with everything.
 */
function conversionsOnly(caller: Caller): void {
	if (isLimited(caller) && !caller.scopes.includes(CONVERSIONS)) throw missingScope(CONVERSIONS);
}

/** What the conversions routes are given (§5.61): the project, its token, and the deployment's objects. */
function conversionsAsked(a: Asked): conversionsApi.ConversionsAsked {
	return {
		deps: a.options.conversions,
		project: { id: projectOf(a.env), token: a.env.PROJECT_TOKEN ?? "" },
		now: a.now(),
	};
}

/**
 * What people wrote in the site's forms (§5.65): `form_submission:read` held
 * by name where the credential is limited, never through `*` alone, as
 * `conversion:write` is held; full access holds it with everything.
 */
function formSubmissionsOnly(caller: Caller): void {
	if (isLimited(caller) && !caller.scopes.includes(FORM_SUBMISSIONS))
		throw missingScope(FORM_SUBMISSIONS);
}

/** What the forms routes are given (§5.65): the project, who asks, and the deployment's objects. */
function formsAsked(a: Asked): formsApi.FormsAsked {
	return {
		deps: a.options.forms,
		project: projectOf(a.env),
		caller: { id: a.caller.id },
		now: a.now(),
	};
}

/** What Search Console's routes are given (§5.72): as the ad accounts' are, and the project's site hosts. */
function searchAsked(a: Asked): searchConsoleApi.SearchAsked {
	return {
		deps: a.options.searchConsole,
		project: projectOf(a.env),
		caller: { id: a.caller.id, ...(a.caller.template ? { template: a.caller.template } : {}) },
		now: a.now(),
		newId: () => uuidT(a.now()),
		hosts: async () => [...(await siteHosts(a))],
	};
}

/** What Bing Webmaster Tools' routes are given (§5.72): as Search Console's are. */
function bingAsked(a: Asked): bingApi.BingAsked {
	return {
		deps: a.options.bingWebmaster,
		project: projectOf(a.env),
		caller: { id: a.caller.id, ...(a.caller.template ? { template: a.caller.template } : {}) },
		now: a.now(),
		newId: () => uuidT(a.now()),
	};
}

/** What AI visibility's routes are given (§5.72): its object, the library's prompts, the settings. */
function aiVisibilityAsked(a: Asked): aiVisibilityApi.AiVisibilityAsked {
	return {
		deps: a.options.aiVisibility,
		library: a.options.library,
		project: projectOf(a.env),
		caller: { id: a.caller.id, ...(a.caller.template ? { template: a.caller.template } : {}) },
		writer: libraryWriterOf(a),
		config: () =>
			aiVisibilityApi.aiVisibilityConfigOf(
				a.options.library,
				a.options.flags,
				a.env.CLOUDFLARE_HOSTS,
				a.now(),
			),
		settings: async () => (a.options.flags ? a.options.flags.projectSettings() : {}),
	};
}

/** What the ad accounts' routes are given (§5.64): the project, who asks, and the deployment's objects. */
function adsAsked(a: Asked): adsApi.AdsAsked {
	return {
		deps: a.options.ads,
		project: projectOf(a.env),
		caller: { id: a.caller.id, ...(a.caller.template ? { template: a.caller.template } : {}) },
		now: a.now(),
		newId: () => uuidT(a.now()),
	};
}

/**
 * What a saved experiment's handler is given (§5.39): the project's flags
 * object, and its questions asked as `/v0/query` asks them, the token's
 * hour metered.
 */
function experimentsAsked(a: Asked): experimentsApi.ExperimentsAsked {
	return {
		store: flagsOf(a),
		url: a.url,
		request: a.request,
		id: a.id,
		by: a.caller.id,
		now: a.now,
		zone: zoneOf(a.env),
		weekStart: weekStartOf(a.env),
		maxBytes: maxBytesOf(a.env),
		project: projectOf(a.env),
		ask: async (question) => ask(question, await prepared(a, question)),
		...(a.store ? { meter: meterOf(a.env, a.caller, a.store, a.now(), a.options.waitUntil) } : {}),
		forget: () => forgetDefinitions(projectOf(a.env), a.options.flagsCache),
		...(a.options.experimentPoints ? { points: a.options.experimentPoints } : {}),
		guard: agentWrites.experimentGuard(writesAsked(a)),
		annotate: (experiment, change) =>
			agentWrites.annotateExperiment(writesAsked(a), experiment, change),
		reach: (before, after) =>
			blastRadius.writeReach(reachPrepare(a), before, after, a.now(), zoneOf(a.env)),
		eligible: async (question) =>
			askEligible(question as ExperimentQuestion, await prepared(a, question)),
		queries: grants(a.caller.scopes, "query:read"),
		limited: isLimited(a.caller),
		// A slot variant's images, each still the project's at its launch (§5.52).
		...(a.options.slotAssets
			? { assetExists: slotAssets.assetExistsIn(a.options.slotAssets, projectOf(a.env)) }
			: {}),
	};
}

/**
 * What a flag's graduation is given (§5.54): its events read only where the
 * caller may read them, its experiment's results only where it may read
 * those too.
 */
function graduationAsked(a: Asked): graduation.GraduationAsked {
	const queries = grants(a.caller.scopes, "query:read");
	const results = queries && grants(a.caller.scopes, "experiment:read");
	return {
		store: flagsOf(a),
		key: a.id,
		now: a.now(),
		by: a.caller.id,
		limited: isLimited(a.caller),
		note: () => agentWrites.noteOf(writesAsked(a)),
		policy: (action, flag) => agentWrites.guardGraduation(writesAsked(a), action, flag),
		forget: () => forgetDefinitions(projectOf(a.env), a.options.flagsCache),
		token: a.env.PROJECT_TOKEN ?? null,
		...(queries ? { ask: async (question) => ask(question, await prepared(a, question)) } : {}),
		...(results
			? {
					results: async (id: number) => {
						const answered = await experimentsApi.experimentResults({
							...experimentsAsked(a),
							id: String(id),
							url: new URL(`/v0/experiments/${id}/results`, a.url),
						});
						return (await answered.json()) as Record<string, unknown>;
					},
				}
			: {}),
	};
}

/**
 * What a findings digest is given (§5.58): its question asked as
 * `/v0/query` asks one, the token's hour metered where a token asks; the
 * context sources the deployment keeps, each item said with the scope it
 * needs, so a narrower caller is not shown it.
 */
function findingsAsked(a: Asked, holds?: (scope: string) => boolean): findingsApi.FindingsAsked {
	const issues = a.options.issues;
	const bots = a.options.bots;
	return {
		store: flagsOf(a),
		now: a.now(),
		prepare: (question) => prepared(a, question),
		holds: holds ?? ((scope) => grants(a.caller.scopes, scope as Scope)),
		...(issues
			? {
					releases: () => issues.releases(),
					issues: async () =>
						(await issues.listIssues()).map((issue) => ({
							id: issue.id,
							name: issue.name,
							status: issue.status,
							first_seen: issue.first_seen,
						})),
				}
			: {}),
		...(bots ? { bots: (range) => bots(range) } : {}),
	};
}

/**
 * A findings digest's reads as the project, outside any request (§5.58):
 * what the weekly Workflow computes with, every scope held, no token's
 * hour metered, as of `now`.
 */
export function findingsAskedFor(
	env: ApiEnv,
	options: ApiOptions,
	now: () => number,
): findingsApi.FindingsAsked {
	return findingsAsked(projectAsked(env, options, now), () => true);
}

/**
 * What an opportunities pack is given (§5.56): its questions asked as
 * `/v0/query` asks them, the token's hour metered; saved funnels and
 * experiments' results only where the caller reads them.
 */
function opportunitiesAsked(a: Asked): opportunitiesApi.OpportunitiesAsked {
	const results = grants(a.caller.scopes, "experiment:read");
	return {
		store: flagsOf(a),
		url: a.url,
		now: a.now(),
		prepare: (question) => prepared(a, question),
		vitals: (question, answering) => askWebVitals(question, answering),
		ask: async (question) => ask(question, await prepared(a, question)),
		holds: (scope) => grants(a.caller.scopes, scope as Scope),
		...(a.options.library
			? {
					funnels: async () => {
						const page = await libraryOf(a).listInsights({
							kinds: ["funnel"],
							order: { field: "last_modified_at", descending: true },
							limit: 50,
							offset: 0,
						});
						return page.insights.map((insight) => ({
							id: insight.id,
							short_id: insight.short_id,
							name: insight.name,
							question: insight.question,
						}));
					},
				}
			: {}),
		...(results
			? {
					results: async (id: number) => {
						const answered = await experimentsApi.experimentResults({
							...experimentsAsked(a),
							id: String(id),
							url: new URL(`/v0/experiments/${id}/results`, a.url),
						});
						return (await answered.json()) as Record<string, unknown>;
					},
				}
			: {}),
	};
}

/** What an experiment's check for search engines is given (§5.39). */
function seoAsked(a: Asked, body: unknown, id: string | undefined): seoCheck.SeoAsked {
	return {
		store: flagsOf(a),
		id,
		body,
		project: projectOf(a.env),
		now: a.now(),
		ask: async (question) => ask(question, await prepared(a, question)),
		hosts: () => siteHosts(a),
		fetch: a.options.seoFetch ?? ((url, init) => fetch(url, init)),
		deploymentKey: a.options.previewKey,
	};
}

/**
 * The project's own hosts, the main one first (`seoCheck.ownHosts`): its
 * `site_hosts` setting, else the hosts the deployment's configuration says
 * its site is served on (`CLOUDFLARE_HOSTS`, the project's `cloudflare_hosts`),
 * else the hosts its site's own server said it served a page on these 30
 * days (the flags object's `siteHostsSeen`, read only where neither names
 * one). What the deployment fetches a page of, links a preview on and
 * offers the editor; never the hosts its events name, which anyone sends.
 */
async function siteHosts(a: Asked): Promise<Set<string>> {
	const store = flagsOf(a);
	const settings = settingsOf(await store.projectSettings());
	const named = seoCheck.siteHostsOf(settings.site_hosts, a.env.CLOUDFLARE_HOSTS);
	if (named.source !== null) return new Set(named.hosts);
	return new Set(countedSiteHosts(await store.siteHostsSeen(), a.now()).map((row) => row.host));
}

/**
 * The project's settings as they are answered (§5.16): each as kept, and
 * beside `site_hosts`, to read and never to set, the hosts its site's own
 * server served a page on these 30 days (`site_hosts_learned`) and the hosts
 * the deployment acts on with what names them (`site_hosts_trusted`:
 * `seoCheck.siteHostsOf`), so that whoever reads them sees what is fetched,
 * and why.
 */
async function settingsShown(a: Asked, kept: Readonly<Record<string, unknown>>) {
	const settings = settingsOf(kept);
	const learned = countedSiteHosts(await flagsOf(a).siteHostsSeen(), a.now());
	const iso = (at: number) => new Date(at).toISOString();
	return {
		...settings,
		site_hosts_learned: learned.map((row) => ({
			host: row.host,
			first_seen: iso(row.first_seen),
			last_seen: iso(row.last_seen),
			days: row.days,
		})),
		site_hosts_trusted: seoCheck.siteHostsOf(
			settings.site_hosts,
			a.env.CLOUDFLARE_HOSTS,
			learned.map((row) => row.host),
		),
	};
}

/**
 * Whom flags reach, counted as a persons question is asked (`blastradius.ts`):
 * the conditions' cohorts read, and the project's group types for a group
 * flag; the token's hour metered.
 */
function reachPrepare(a: Asked): blastRadius.Prepare {
	return async (filters, groups) => {
		const asking = await prepared(a, { kind: "persons", filters } as never);
		if (groups && !asking.groupTypes) {
			asking.groupTypes = groupTypesOf(await flagsOf(a).listGroupTypes());
		}
		return asking;
	};
}

/** What the change requests' routes are given (§5.45). */
function approvalsAsked(a: Asked): approvals.ApprovalsAsked {
	return {
		store: flagsOf(a),
		request: a.request,
		url: a.url,
		id: a.id,
		caller: a.caller,
		now: a.now,
		project: projectOf(a.env),
		...(a.options.approvalPage ? { page: a.options.approvalPage } : {}),
		tokens: a.store,
		...(a.options.internalEvents ? { notify: notifyOf(a) } : {}),
		replay: (request, dryRun) => replayRequest(a, request, dryRun),
	};
}

/**
 * A change request's call made again, through its own route and every
 * check of it, as the caller: approving it, or only seeing what it would do.
 * What the route answered, refusals as their answers.
 */
async function replayRequest(a: Asked, request: ChangeRequest, dryRun: boolean): Promise<Response> {
	const call = approvals.replayed(request, dryRun);
	const url = new URL(call.path, a.url.origin);
	const found = operationsAt(url.pathname);
	const operation = found?.operations.find((o) => o.method === call.method);
	if (!found || !operation || operation.id !== request.operation) {
		return conflict(
			`this deployment no longer answers ${call.method} ${url.pathname} as ${request.operation}`,
		).response();
	}
	const replay = new Request(url, {
		method: call.method,
		headers: call.headers,
		...(call.body === null ? {} : { body: call.body }),
	});
	const asked: Asked = {
		...a,
		request: replay,
		url,
		id: found.id,
		ids: found.ids,
		// An approver's approval makes the call with what it needs, for this call alone (§5.45).
		caller: approvals.approvingCaller(a.caller, request),
		...(dryRun ? {} : { approval: { request: request.id } }),
	};
	try {
		return await answered(operation, asked);
	} catch (error) {
		if (error instanceof ApiError) return error.response();
		throw error;
	}
}

/**
 * `PATCH /v0/project/budget` (§3.10): the project's own monthly budget, or
 * null for the deployment's. A limited credential lowers it at once and
 * raises it only once a person approves, its refusal asked of one as a
 * change request (§5.45). Every change is recorded.
 */
async function updateBudget(a: Asked): Promise<Response> {
	if (a.options.monthlyBudget === undefined) {
		throw notConfigured("budgets need the usage objects: bind `USAGE`");
	}
	const parsed = v.safeParse(BudgetRequest, await readBody(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, "budget");
	const { monthly_budget: asked, dry_run: dry } = parsed.output;
	const store = flagsOf(a);
	const deployment = a.options.monthlyBudget;
	const before = budgetSetOf(await store.projectSettings());
	const from = before ?? deployment;
	const to = asked ?? deployment;
	const w = writesAsked(a);
	if (isLimited(a.caller)) {
		await agentWrites.admitted(w);
		// None is no budget at all: past any, so setting one lowers it.
		const raises = to === null ? from !== null : from !== null && to > from;
		if (raises) throw agentWrites.refusal(budgetRaise(from, to), a.now());
		// So low that most of a site's visitors could be sampled out: a person's to set.
		if (to !== null && to < FLOOR_BUDGET && to !== from) {
			throw agentWrites.refusal(budgetFloor(to, FLOOR_BUDGET), a.now());
		}
	}
	const answer = (set: number | null) => ({
		monthly_budget: set ?? deployment,
		set,
		deployment,
		...(dry ? { dry_run: true } : {}),
	});
	if (dry || asked === before) return json(answer(dry ? asked : before));
	const changed = await store.changeProjectSettings({ monthly_budget: asked }, a.now());
	if ("refused" in changed) throw refused(changed.refused);
	await store.recordActivity?.({
		at: a.now(),
		scope: "Project",
		item_id: projectOf(a.env),
		item_key: "monthly_budget",
		activity: "updated",
		note: agentWrites.noteOf(w, parsed.output.reason ? { reason: parsed.output.reason } : {}),
		before: { monthly_budget: before, effective: from },
		after: { monthly_budget: asked, effective: to },
		before_version: null,
		after_version: null,
		experiment_id: null,
	});
	return json(answer(asked));
}

/** What an agent write's handler is given: the project's flags, the caller, and how it came (§5.45). */
function writesAsked(a: Asked): agentWrites.WritesAsked {
	return {
		store: flagsOf(a),
		request: a.request,
		url: a.url,
		id: a.id,
		caller: a.caller,
		...(a.options.via ? { via: a.options.via } : {}),
		now: a.now,
		killed: a.env.AGENT_WRITES?.trim().toLowerCase() === "off",
		...(a.approval ? { approval: a.approval } : {}),
		// Guardrails are checked where the points' Workflow runs (§5.45).
		guardrailsRun: a.options.experimentPoints !== undefined,
		reach: (before, after) =>
			blastRadius.writeReach(reachPrepare(a), before, after, a.now(), zoneOf(a.env)),
		forget: () => forgetDefinitions(projectOf(a.env), a.options.flagsCache),
		...(a.options.library
			? {
					definitions: definitionRevertsOf(a, a.options.library),
					annotate: async (content: string, at: number) => {
						const made = await createAnnotation(
							a.options.library as LibraryClient,
							{ content, date_marker: new Date(at).toISOString(), creation_type: "USR" },
							{ by: a.caller.id, now: a.now() },
						);
						return String((made as { id: unknown }).id);
					},
				}
			: {}),
	};
}

/**
 * Who makes a write, as the activity record keeps it (API.md §5.45): every
 * change to a flag, an experiment or a cohort is recorded, whoever makes it,
 * through whatever owns the flag.
 */
function recordedAs(a: Asked): { note: ActivityNote } {
	return { note: agentWrites.noteOf(writesAsked(a)) };
}

const noWebExperiment = (id: string) => notFound(`there is no web experiment with the id ${id}`);

/** A web experiment's id from its path: a whole number, or no experiment. */
function webExperimentIdOf(id: string): number {
	if (!/^[1-9][0-9]{0,14}$/.test(id)) throw noWebExperiment(id);
	return Number(id);
}

/**
 * A web experiment as PostHog's `WebExperimentsAPISerializer` gives it, and
 * where it stands, which PostHog's experiments API gives: its status and
 * dates, and who made it.
 */
function webExperimentAnswerOf(
	experiment: StoredWebExperiment,
	flags: ReadonlyMap<number, StoredFlag>,
) {
	return {
		...webExperimentJson(experiment, flags, iso),
		status: webExperimentStatus(experiment),
		start_date: experiment.start_date === null ? null : iso(experiment.start_date),
		end_date: experiment.end_date === null ? null : iso(experiment.end_date),
		created_by: experiment.created_by,
	};
}

async function webExperimentAnswer(experiment: StoredWebExperiment, store: FlagStore) {
	const listed = await store.list();
	return webExperimentAnswerOf(experiment, new Map(listed.flags.map((flag) => [flag.id, flag])));
}

/** A web experiment launched or ended now. */
async function webExperimentLifecycle(a: Asked, change: "launch" | "end"): Promise<Response> {
	const store = flagsOf(a);
	await ownerPolicy.webExperimentGuard(writesAsked(a)).lifecycle(webExperimentIdOf(a.id), change);
	const written = await store.webExperimentLifecycle(
		webExperimentIdOf(a.id),
		change,
		a.now(),
		recordedAs(a),
	);
	if (!written) throw noWebExperiment(a.id);
	if ("refused" in written) throw refused(written.refused);
	await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
	return json(await webExperimentAnswer(written.experiment, store));
}

/** A survey's id from its path: a UUID, in any case, written as surveys keep it. */
const surveyIdOf = (id: string) => uuidOf(id) ?? id;

async function surveyAt(a: Asked, store: FlagStore) {
	const found = await store.getSurvey(surveyIdOf(a.id));
	if (!found) throw noSurvey(a.id);
	return found;
}

/** A survey launched or stopped now, its flags with it. */
async function surveyLifecycle(a: Asked, change: "launch" | "stop"): Promise<Response> {
	const store = flagsOf(a);
	// A stop never waits; a launch is judged by whom it reaches (§5.45).
	if (change === "launch") {
		await ownerPolicy.guardOwnerWrite(writesAsked(a), {
			op: "survey_lifecycle",
			id: surveyIdOf(a.id),
			change,
			now: a.now(),
		});
	}
	const written = await store.surveyLifecycle(surveyIdOf(a.id), change, a.now(), recordedAs(a));
	if (!written) throw noSurvey(a.id);
	if ("refused" in written) throw refused(written.refused);
	await forgetDefinitions(projectOf(a.env), a.options.flagsCache);
	const context: SurveyContext = await surveyContextOf(store);
	return json(surveyJson(written.survey, context));
}

/** A response archived, or out of the archive: the survey's archive after. */
async function archiveResponse(a: Asked, archived: boolean): Promise<Response> {
	const parsed = v.safeParse(ArchivedResponseRequest, await readBody(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, "an archived response");
	const uuid = responseUuidOf(parsed.output.response_uuid);
	const store = flagsOf(a);
	const id = surveyIdOf(a.id);
	if (!(await store.archiveSurveyResponse(id, uuid, archived, a.now()))) throw noSurvey(a.id);
	return json({ response_uuids: (await store.archivedSurveyResponses(id)) ?? [] });
}
const noAction = (id: string) => notFound(`there is no action with the id ${id}`);

/** An action's id from its path: a whole number, or no action. */
function actionIdOf(id: string): number {
	if (!/^[1-9][0-9]{0,14}$/.test(id)) throw noAction(id);
	return Number(id);
}

/** The clock a cohort's dates are checked on: now, in the project's zone. */
function clockOf(a: Asked): Clock {
	const zone = a.env.PROJECT_TIMEZONE?.trim() || "UTC";
	return {
		now: a.now(),
		weekStart: weekStartOf(a.env),
		zone: Zone.of(knownZone(zone) ? zone : "UTC"),
	};
}

/** A cohort's id from its path: a whole number, or no cohort. */
function cohortIdOf(id: string): number {
	if (!/^[1-9][0-9]{0,14}$/.test(id)) throw noCohort(id);
	return Number(id);
}

async function cohortAt(a: Asked): Promise<StoredCohort> {
	const found = await flagsOf(a).getCohort(cohortIdOf(a.id));
	if (!found) throw noCohort(a.id);
	return found;
}

/** A static cohort; a dynamic one's people are whoever matches, so none are added, taken out or listed. */
function staticOnly(cohort: StoredCohort): StoredCohort {
	if (cohort.is_static) return cohort;
	throw invalid(
		"invalid_value",
		`cohort ${cohort.id} is dynamic: its people are whoever matches its filters when a flag asks, so none are added, taken out or listed`,
	);
}

/** `?limit=` (1 to 1000, 100 unless asked) and `?cursor=`, for a static cohort's people. */
function membersPage(url: URL): { limit: number; after: string | null } {
	const raw = url.searchParams.get("limit");
	const limit = raw === null ? PAGE.default : Number(raw);
	if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
		throw invalid("invalid_value", "`limit` must be a whole number from 1 to 1000", "limit");
	}
	return { limit, after: url.searchParams.get("cursor") || null };
}

/** How many person objects one call changes at once. */
const MEMBERS_AT_ONCE = 10;

/**
 * Adds people to a static cohort, or takes them out: on each person's own
 * object, which `/flags` reads, then in the cohort's record of who was
 * added, which counts and lists them.
 */
async function changeMembers(a: Asked, member: boolean): Promise<Response> {
	const cohort = staticOnly(await cohortAt(a));
	const parsed = v.safeParse(CohortPersonsRequest, await readBody(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, "people");
	const named = [
		...(parsed.output.person_ids ?? []).map((id) => ({ id, byPersonId: true })),
		...(parsed.output.distinct_ids ?? []).map((id) => ({ id, byPersonId: false })),
	];
	if (named.length > MEMBERS_PER_CALL) {
		throw invalid(
			"invalid_value",
			`at most ${MEMBERS_PER_CALL} people a call, by person id and distinct id together`,
		);
	}
	// Before anyone's own object changes: a limited credential's, where running flags read it (§5.45).
	if (named.length > 0) {
		await ownerPolicy.guardCohortChange(writesAsked(a), cohort.id, {
			kind: "members",
			member,
			people: named.length,
		});
	}
	const people = peopleOf(a.options);
	const change = people.cohortMembership;
	if (!change) {
		throw notConfigured(
			"static cohorts need the PERSON objects, which this deployment has not bound",
		);
	}
	const outcomes: (string | null)[] = Array.from({ length: named.length }, () => null);
	let next = 0;
	const worker = async () => {
		for (let i = next++; i < named.length; i = next++) {
			const { id, byPersonId } = named[i] as { id: string; byPersonId: boolean };
			const personId = byPersonId ? id : ((await people.byDistinctId(id))?.id ?? null);
			outcomes[i] = personId === null ? null : await change(personId, cohort.id, member);
		}
	};
	await Promise.all(Array.from({ length: Math.min(MEMBERS_AT_ONCE, named.length) }, worker));

	const changed = new Set<string>();
	const recorded = new Set<string>();
	const notFound: string[] = [];
	for (const [i, outcome] of outcomes.entries()) {
		const { id, byPersonId } = named[i] as { id: string; byPersonId: boolean };
		if (outcome === null) {
			notFound.push(id);
			continue;
		}
		changed.add(outcome);
		recorded.add(outcome);
		// Taken out, the id they were added under goes too, where a merge has moved them since.
		if (!member && byPersonId) recorded.add(id);
	}
	const count = await flagsOf(a).recordMembers(
		cohort.id,
		[...recorded],
		member,
		a.now(),
		recordedAs(a),
	);
	if (!count) throw noCohort(a.id);
	return json({ count: count.count, persons: [...changed], not_found: notFound });
}

function groupTypesJson(types: Record<string, string>) {
	return {
		group_types: Object.entries(types).map(([index, type]) => ({
			group_type_index: Number(index),
			group_type: type,
		})),
	};
}

/** Where flags stand on each of a project's cohorts, from one listing (FLAGS.md §5). */
type Realtime = (cohort: StoredCohort) => { ready: boolean; since: string } | null;

async function realtimeOf(a: Asked, listed?: Listed): Promise<Realtime> {
	const { cohorts, actions, tallies, tallyZone } = listed ?? (await flagsOf(a).list());
	// As evaluation reads them: each with the actions it names filled in.
	const named = new Map(actions.map((action) => [action.id, action]));
	const byId = new Map(cohorts.map((cohort) => [cohort.id, withActions(cohort, named)]));
	// While a tally is made again, the one answering is what flags stand on; and
	// while the zone changes, the tallies of the zone they answer in.
	const kept = currentTallies(tallies);
	const clock = clockOf(a);
	const zone = knownZone(tallyZone) ? Zone.of(tallyZone) : (clock.zone ?? UTC);
	return (cohort) => {
		const keys = cohortTallyKeys(cohort.id, byId, zone, { ...clock, zone });
		const found = keys.flatMap((key) => kept.get(key) ?? []);
		if (found.length === 0) return null;
		return {
			ready: found.length === keys.length && found.every((tally) => tally.ready),
			since: iso(Math.max(...found.map((tally) => tally.since))),
		};
	};
}

function cohortJson(cohort: StoredCohort, realtime: Realtime) {
	return {
		id: cohort.id,
		name: cohort.name,
		description: cohort.description,
		is_static: cohort.is_static,
		filters: cohort.filters,
		count: cohort.count,
		version: cohort.version,
		created_at: iso(cohort.created_at),
		updated_at: iso(cohort.updated_at),
		created_by: cohort.created_by,
		realtime: realtime(cohort),
	};
}

function issued(store: TokenStore | undefined): TokenStore {
	if (!store)
		throw notConfigured(
			"issued tokens need the TOKENS Durable Object; only ADMIN_TOKEN works here",
		);
	return store;
}

async function issue(a: Asked, store: TokenStore): Promise<Response> {
	const { caller } = a;
	const now = a.now();
	const parsed = v.safeParse(TokenRequest, await readBody(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, "a token");
	const { label, expires_at } = parsed.output;
	// The `agent` template unless the scopes are named: limited, the safe choice.
	const named = parsed.output.scopes ?? ["agent"];
	// A proxy secret (§5.46): `capture:proxy` alone, for one project, lasting until revoked by its own id.
	const proxy = named.includes(PROXY_SCOPE);
	// The app's person managing proxy secrets issues those and nothing else (§8).
	if (caller.proxySecretsOnly && !proxy) throw proxySecretsOnly();
	if (proxy) proxySecretAsked(caller, named, parsed.output.full_access);
	const access = proxy
		? { template: "proxy", limited: true }
		: accessOf(named, parsed.output.full_access);
	if (typeof access === "string") throw invalid("contradictory", access, "full_access");
	const scopes = expandScopes(named) as Grant[];
	// Nobody issues more than they have: a limited `*` holds nothing that is held by name (§3.2).
	const refused = beyond(caller.scopes, scopes, isLimited(caller));
	if (refused) {
		throw new ApiError(403, {
			type: "permission_denied",
			code: "missing_scope",
			detail: `this token cannot grant \`${refused}\`, which it does not have`,
			attr: "scopes",
			extra: { scope: refused },
		});
	}
	// A limited credential issues only limited ones: never more than it has.
	if (isLimited(caller) && !access.limited) {
		throw new ApiError(403, {
			type: "permission_denied",
			code: "limited_issuer",
			detail: `this credential, on the \`${caller.template ?? "custom"}\` template, is limited, so issues only limited tokens: drop \`full_access\`, or a template that gives it`,
			attr: "full_access",
			extra: { template: caller.template ?? "custom", limited: true },
		});
	}
	// 90 days unless it says (`DEFAULT_TOKEN_LIFETIME_MS`), a proxy secret never; `null` for never.
	// A proxy secret, set once on a proxy's host, outlives its issuer (§8): no ceiling for it.
	const ceiling = proxy ? null : (caller.expires_at ?? null);
	const lifetime = proxy ? Number.POSITIVE_INFINITY : now + DEFAULT_TOKEN_LIFETIME_MS;
	const lasting = Math.min(lifetime, ceiling ?? Number.POSITIVE_INFINITY);
	const expires =
		expires_at === undefined
			? Number.isFinite(lasting)
				? lasting
				: null
			: expires_at === null
				? null
				: instantOf(expires_at, "to", { now, weekStart: "sunday" }, "expires_at");
	if (expires !== null && expires <= now)
		throw invalid("invalid_value", "`expires_at` must be in the future", "expires_at");
	// Nor does a token outlive its issuer: what it hands out goes when it does.
	if (ceiling !== null && (expires === null || expires > ceiling)) {
		throw new ApiError(403, {
			type: "permission_denied",
			code: "outlives_issuer",
			detail: `this token expires at ${iso(ceiling)}, so cannot issue one that lasts longer: name an \`expires_at\` no later, or leave it out`,
			attr: "expires_at",
			extra: { expires_at: iso(ceiling) },
		});
	}
	const projects = tokenProjects(a, parsed.output.projects);
	if (proxy && (projects.length !== 1 || projects[0] === EVERY_PROJECT))
		throw invalid(
			"invalid_value",
			"a proxy secret is for one project: name it alone in `projects`, or leave `projects` out for the request's",
			"projects",
		);

	const secret = newSecret(proxy ? PROXY_SECRET_PREFIX : undefined);
	const record = await store.issue(
		{
			id: newTokenId(),
			hash: await hashOf(secret),
			label,
			scopes,
			mask: maskOf(secret),
			created_by: caller.id,
			expires_at: expires,
			projects,
			template: access.template,
			limited: access.limited,
		},
		now,
	);
	// Its own token revoked or expired since this location last asked the token object (§8): the
	// copy kept here still answered, and the object, asked with the write, issues nothing for it.
	if (!record) {
		throw unauthorized(
			"this token is not one this deployment issued, or it was revoked or has expired",
		);
	}
	if (proxy) await recordProxySecret(a, record, "created");
	return json(
		{
			...tokenOf(record, defaultProjectsOf(a)),
			token: secret,
			// Said plainly where it is so: nothing holds what it changes but its scopes.
			...(access.limited
				? {}
				: {
						warning:
							"This token has full access: what it changes of flags and experiments skips the project's rollout limits and automatic guardrail rollback, and it may approve change requests. Issue an agent its own token on the `agent` template instead.",
					}),
		},
		201,
	);
}

/**
 * A proxy secret issued or revoked (§8), in its own project's activity record
 * (§5.45), as `ProjectSecretAPIKey`: whoever did it, an API token, an agent or
 * the app's person, as any change is. Never the secret or its hash: its id,
 * label, project and times. Not an agent write: no limit of the policy's
 * counts it. Recorded nowhere where the project has no flags object.
 */
async function recordProxySecret(
	a: Asked,
	record: TokenRecord,
	activity: "created" | "deleted",
): Promise<void> {
	const project = record.projects?.[0] ?? projectOf(a.env);
	const own = a.options.projects?.list().find((candidate) => candidate.id === project);
	const at: Asked =
		own && project !== projectOf(a.env) ? { ...a, ...forProject(a.env, a.options, own) } : a;
	if (!at.options.flags?.recordActivity) return;
	const kept = {
		id: record.id,
		label: record.label,
		project,
		created_at: iso(record.created_at),
		expires_at: record.expires_at === null ? null : iso(record.expires_at),
	};
	await at.options.flags.recordActivity({
		at: a.now(),
		scope: "ProjectSecretAPIKey",
		item_id: record.id,
		item_key: record.label,
		activity,
		note: agentWrites.noteOf(writesAsked(at)),
		before: activity === "created" ? null : kept,
		after: activity === "created" ? kept : null,
		before_version: null,
		after_version: null,
		experiment_id: null,
	});
}

/** What the app's person managing a project's proxy secrets may ask (§8): listing, issuing, revoking. */
const PROXY_SECRET_OPERATIONS: ReadonlySet<string> = new Set([
	"listTokens",
	"issueToken",
	"revokeToken",
]);

/** The app's person managing proxy secrets, asking anything else of the API (§8). */
function proxySecretsOnly(): ApiError {
	return new ApiError(403, {
		type: "permission_denied",
		code: "proxy_secrets_only",
		detail:
			"this credential is the app's, for the project's proxy secrets alone: it lists, issues and revokes those, `capture:proxy` alone, and nothing else",
	});
}

/**
 * Refuses a proxy secret asked for wrongly (§8): `capture:proxy` with any
 * other scope, which it would carry onto a host outside Cloudflare; with
 * `full_access`, which it has no API access to give; or by a caller without
 * `project:write`, as the secret decides whose address and country the
 * project's capture counts by.
 */
function proxySecretAsked(caller: Caller, named: readonly string[], fullAccess?: boolean): void {
	if (named.length !== 1)
		throw invalid(
			"invalid_value",
			"`capture:proxy` is a proxy secret's, and stands alone: it authorizes no API call, so issue API scopes as a token of their own",
			"scopes",
		);
	if (fullAccess === true)
		throw invalid(
			"contradictory",
			"a proxy secret authorizes no API call, so has no full access to give",
			"full_access",
		);
	if (!grants(caller.scopes, PROXY_ISSUER_SCOPE))
		throw new ApiError(403, {
			type: "permission_denied",
			code: "missing_scope",
			detail: `issuing a proxy secret needs \`${PROXY_ISSUER_SCOPE}\`: whoever holds one chooses the addresses and countries the project's capture counts its visitors by`,
			attr: "scopes",
			extra: { scope: PROXY_ISSUER_SCOPE },
		});
}

function tokenOf(record: TokenRecord, defaultProjects: string[]) {
	return {
		id: record.id,
		label: record.label,
		scopes: record.scopes,
		mask: record.mask,
		created_at: iso(record.created_at),
		created_by: record.created_by,
		last_used_at: record.last_used_at === null ? null : iso(record.last_used_at),
		expires_at: record.expires_at === null ? null : iso(record.expires_at),
		projects: record.projects ?? defaultProjects,
		template: record.template,
		limited: record.limited,
	};
}

/**
 * What an issue's diagnosis reads through the API's own answers (§5.22):
 * the issue's latest stored exception, as `error_issues` serves it,
 * translated where its stack was stored pending; and a session's recording's
 * timeline, as `GET /v0/recordings/{id}/timeline` answers it, masked as the
 * project's settings say. Each null where it cannot be read.
 */
export function diagnosisReads(
	env: ApiEnv,
	options: ApiOptions,
): {
	latestException: (issueId: string) => Promise<Record<string, unknown> | null>;
	timeline: (sessionId: string) => Promise<unknown>;
} {
	const now = options.now ?? Date.now;
	return {
		latestException: async (issueId) => {
			try {
				const answer = (await askSaved(env, options, {
					kind: "error_issues",
					search: issueId,
					last_event: true,
					aggregations: false,
					limit: 1,
				})) as {
					results?: {
						issues?: Array<{ id?: string; last_event?: { properties?: unknown } | null }>;
					};
				};
				const found = answer.results?.issues?.find((one) => one.id === issueId);
				const raw = found?.last_event?.properties;
				const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
				return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
					? (parsed as Record<string, unknown>)
					: null;
			} catch (error) {
				console.error("a diagnosis read no latest exception", error);
				return null;
			}
		},
		timeline: async (sessionId) => {
			if (!options.recordings) return null;
			try {
				const settings = options.flags ? settingsOf(await options.flags.projectSettings()) : null;
				const answer = await recordingTimeline(
					sessionId,
					new URL("https://plovent.invalid/?limit=200"),
					options.recordings,
					answering(env, options, now),
					settings?.session_recording_masking_config ?? null,
				);
				return Array.isArray(answer.entries) && answer.entries.length === 0 ? null : answer;
			} catch (error) {
				console.error("a diagnosis read no timeline", error);
				return null;
			}
		},
	};
}
