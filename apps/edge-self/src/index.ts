/**
 * Self-deploy entrypoint: the customer's own Cloudflare account, serving one
 * site or several, each a project (`PROJECTS`, API.md §3.2).
 *
 * The Worker's main module, which is all a starting Worker compiles and runs
 * (scripts/build.mjs): PostHog's capture, flags, beacon and remote config,
 * and the capture queue's consumer (capture.ts), answered here; every other
 * route, queue and the cron in app.ts, the Workflows in workflows.ts and most
 * Durable Objects in objects.ts, each loaded by `import()` where it is first
 * used. Cloudflare refuses an upload whose startup takes too long, and each
 * feature the Worker gains would otherwise add to it.
 *
 * Everything here and in those modules is dependency construction. The
 * routing lives in `@plovent/edge` and the pipeline in `@plovent/ingest`,
 * both of which are identical to what the hosted build runs — this Worker
 * only decides where the projects come from (vars), where events go (the
 * customer's streams, which every project shares; PersonDO sends overrides
 * and persons to the other two itself), and that nothing is metered (there
 * is nobody to bill).
 */

import { WorkerEntrypoint } from "cloudflare:workers";
import { UsageDO } from "@plovent/adapters";
import { CookielessDO } from "@plovent/cookieless";
import { ConversionsDO, DedupeDO } from "@plovent/dedupe";
import { isEdgePath } from "@plovent/edge";
import { GroupDO } from "@plovent/group";
import { ErasureDO } from "@plovent/person";
import { opensPage } from "./navigation.ts";
import { throughBinding } from "./bound.ts";
import { capture, consumeCaptures, PersonDO, proxySecretsOf, SITE_REQUESTS } from "./capture.ts";
import { DEAD_LETTER_SUFFIX, DESTINATIONS_DEAD_LETTER_SUFFIX } from "./dead-letters.ts";
import type { Env } from "./env.ts";
import { versionAnswer } from "./version.ts";
import { isCaptureBatch } from "./ingest-queue.ts";
import { placed, placedEnv } from "./jurisdiction.ts";
import { lazyObject, lazyWorkflow } from "./lazy.ts";
import { offeredEnv, productsFor } from "./products.ts";
import { fromTheInternet, proxiedVisitor, takesTestCountry, testPlaced } from "./proxied.ts";

/** The rest of the Worker: the API, MCP, the app's calls, the other queues, the cron. */
const app = () => import("./app.ts");
/** The Durable Objects loaded when one is first used. */
const objects = () => import("./objects.ts");
/** The Workflows, loaded when an instance runs. */
const workflows = () => import("./workflows.ts");

/**
 * Whether the main module answers a request itself: one of PostHog's paths
 * `@plovent/edge` routes, which no other route of the Worker's takes
 * (`isEdgePath`), unless a browser opens it as a page, which may be the
 * app's, the auth Worker's (app-page.ts's `forAuthWorker`).
 */
function answeredAtOnce(request: Request): boolean {
	if (!isEdgePath(new URL(request.url).pathname)) return false;
	return !(request.method === "GET" && opensPage(request.headers));
}

const worker = {
	async fetch(request: Request, deployed: Env, ctx: ExecutionContext): Promise<Response> {
		// Which version answers, for a deploy's checks before one takes traffic (§4.8).
		const version = versionAnswer(request, deployed.CF_VERSION_METADATA);
		if (version) return version;
		if (answeredAtOnce(request)) {
			// A parked product's own bindings out, whatever is bound (API.md §3.12).
			const env = offeredEnv(placedEnv(deployed));
			return capture(request, env, ctx, productsFor(env));
		}
		return (await app()).worker.fetch(request, deployed, ctx);
	},

	async queue(batch: MessageBatch, deployed: Env, ctx: ExecutionContext): Promise<void> {
		// Capture's queue, its urgent lane among them; never a dead-letter queue, whose
		// batches are capture's too, kept to be sent again (app.ts).
		if (
			isCaptureBatch(batch) &&
			!batch.queue.endsWith(DEAD_LETTER_SUFFIX) &&
			!batch.queue.endsWith(DESTINATIONS_DEAD_LETTER_SUFFIX)
		) {
			await consumeCaptures(batch, offeredEnv(placedEnv(deployed)), ctx);
			return;
		}
		await (await app()).worker.queue(batch, deployed, ctx);
	},

	async scheduled(controller: ScheduledController, deployed: Env, ctx: ExecutionContext) {
		await (await app()).worker.scheduled(controller, deployed, ctx);
	},
} satisfies ExportedHandler<Env>;

/**
 * The Worker, as the internet reaches it: a trusted proxy's request taken
 * as its visitor's, and the headers that would claim so dropped from any
 * other (`fromTheInternet`). The entrypoints call `worker.fetch` directly:
 * what comes through them is the account's own.
 */
export default {
	...worker,
	async fetch(request: Request, deployed: Env, ctx: ExecutionContext): Promise<Response> {
		const env = placedEnv(deployed);
		const taken = await fromTheInternet(
			testPlaced(request, takesTestCountry(env)),
			proxySecretsOf(env),
		);
		if (taken instanceof Response) return taken;
		return worker.fetch(taken, deployed, ctx);
	},
} satisfies ExportedHandler<Env>;

/**
 * What the auth Worker binds to with `"entrypoint": "Tokens"`: whether the
 * API token a person signed in with is still live, by its id (`tokens.ts`,
 * API.md §9). Only a Worker on this account can hold such a binding.
 */
export class Tokens extends placed(WorkerEntrypoint)<Env> {
	override async fetch(request: Request): Promise<Response> {
		return (await app()).tokenAnswer(request, this.env);
	}
}

/**
 * The entrypoint a site's own Worker binds to (`"entrypoint": "Site"` in its
 * service binding): everything the deployment answers, as over the internet,
 * and its local feeds, flags and landing pages, without a token. Only a Worker on this account can
 * hold such a binding, so what comes through it is the account's own.
 */
export class Site extends placed(WorkerEntrypoint)<Env> {
	override async fetch(request: Request): Promise<Response> {
		// A visitor's capture the site serves first-party (`@plovent/worker`'s
		// `proxyCapture`): theirs, not the site's, so held as from the internet.
		const proxied = proxiedVisitor(request);
		if (proxied === "refused") return new Response(null, { status: 404 });
		if (proxied) return worker.fetch(proxied, this.env, this.ctx);
		SITE_REQUESTS.add(request);
		return worker.fetch(throughBinding(request), this.env, this.ctx);
	}
}

/**
 * The entrypoint the auth Worker's `API` binding names (`"entrypoint":
 * "AuthPages"`): everything the deployment answers, as over the internet,
 * for its pages — a person signing in with a token, approving a change
 * request, watching a recording. A person's calls, not an agent's, so none
 * is recorded as an agent's call (API.md §5.48). Only a Worker on this
 * account can hold such a binding, so no caller from outside can pass as it.
 */
export class AuthPages extends WorkerEntrypoint<Env> {
	override async fetch(request: Request): Promise<Response> {
		return worker.fetch(throughBinding(request), this.env, this.ctx);
	}
}

// Capture's objects, which ingest reaches on every batch: in the main module, and
// placed, as every object, Workflow and entrypoint is: its Durable Object bindings
// scoped to the deployment's JURISDICTION (jurisdiction.ts).
const PlacedCookielessDO = placed(CookielessDO);
const PlacedDedupeDO = placed(DedupeDO);
const PlacedConversionsDO = placed(ConversionsDO);
const PlacedErasureDO = placed(ErasureDO);
const PlacedGroupDO = placed(GroupDO);
const PlacedUsageDO = placed(UsageDO);

export {
	PersonDO,
	PlacedConversionsDO as ConversionsDO,
	PlacedCookielessDO as CookielessDO,
	PlacedDedupeDO as DedupeDO,
	PlacedErasureDO as ErasureDO,
	PlacedGroupDO as GroupDO,
	PlacedUsageDO as UsageDO,
};

// Every other object: its class loaded when one is first constructed (lazy.ts),
// each call handed to it. The method lists are held to each class's own.
export const FlagsDO = lazyObject(
	async () => (await objects()).FlagsDO,
	[
		"activity",
		"admitEvaluationRuns",
		"alarm",
		"archiveSurveyResponse",
		"archivedSurveyResponses",
		"brandPack",
		"brandVersions",
		"changeProjectSettings",
		"codeManifests",
		"create",
		"createAction",
		"createCohort",
		"createFeature",
		"createSurvey",
		"createWebExperiment",
		"delete",
		"deleteAction",
		"deleteCohort",
		"deleteEvaluationDoc",
		"deleteFeature",
		"deleteSurvey",
		"deleteWebExperiment",
		"digests",
		"evaluationDoc",
		"evaluationDocs",
		"evidence",
		"experiments",
		"flagGraduations",
		"forgetMembers",
		"get",
		"getAction",
		"getCohort",
		"getFeature",
		"getHogFunction",
		"getSurvey",
		"getWebExperiment",
		"guardrails",
		"ingestionWarnings",
		"list",
		"listActions",
		"listFeatures",
		"listGroupTypes",
		"listHogFunctions",
		"listSurveys",
		"listWebExperiments",
		"members",
		"ownerEffect",
		"pages",
		"projectSettings",
		"putBrandPack",
		"putCodeManifest",
		"putEvaluationDoc",
		"putFlagGraduation",
		"putHogFunction",
		"putLiveAlerts",
		"putSlotCatalogue",
		"recordActivity",
		"recordIngestionWarnings",
		"recordMembers",
		"requests",
		"seeGroupTypes",
		"seeSiteHosts",
		"setGroupTypes",
		"siteHostsSeen",
		"slotCatalogue",
		"slotChecks",
		"slotRequests",
		"surveyLifecycle",
		"update",
		"updateAction",
		"updateCohort",
		"updateFeature",
		"updateSurvey",
		"updateWebExperiment",
		"variantTriage",
		"webExperimentLifecycle",
	],
);
export const LibraryDO = lazyObject(
	async () => (await objects()).LibraryDO,
	[
		"abandonSubscriptionDelivery",
		"actionReferenceCounts",
		"addSharePassword",
		"admitAlertTestDelivery",
		"admitSubscriptionTest",
		"agentCallBreakdown",
		"agentCalls",
		"agentGaps",
		"alarm",
		"alert",
		"alertCheckContext",
		"alertIdsOnInsight",
		"alertNotification",
		"annotation",
		"archivePrompt",
		"archiveSkill",
		"beginSubscriptionDelivery",
		"changeShare",
		"copyTile",
		"createAlert",
		"createAnnotation",
		"createDashboard",
		"createEndpoint",
		"createInsight",
		"createInsightTile",
		"createLink",
		"createLiveAlert",
		"createNotebook",
		"createPlaylist",
		"createPrompt",
		"createSkill",
		"createSkillFile",
		"createSubscription",
		"createTextTile",
		"createVisibilityPrompt",
		"dashboard",
		"dashboardSearchRows",
		"dashboardsById",
		"deleteAlert",
		"deleteEndpoint",
		"deleteLiveAlert",
		"deleteSkillFile",
		"deleteTile",
		"duplicatePrompt",
		"duplicateSkill",
		"endpoint",
		"endpointFailures",
		"endpointUsage",
		"endpointVersions",
		"eventDefinitions",
		"fetchPrompt",
		"finishSubscriptionDelivery",
		"forgetEventDefinition",
		"forgetPropertyDefinition",
		"insight",
		"insightSearchRows",
		"insightsById",
		"insightsNamingAction",
		"keepSyntheticSessions",
		"link",
		"linkByKey",
		"listAlerts",
		"listAnnotations",
		"listDashboards",
		"listEndpoints",
		"listInsights",
		"listLinks",
		"listLiveAlerts",
		"listNotebooks",
		"listPlaylists",
		"listPrompts",
		"listSkills",
		"listSubscriptions",
		"listVisibilityPrompts",
		"liveAlert",
		"liveDrifted",
		"liveHourTargets",
		"liveNoticesSent",
		"liveSeedContext",
		"liveReading",
		"moveTile",
		"notePrincipal",
		"notebook",
		"notebookRevision",
		"notebookRevisions",
		"observeLive",
		"openShareSession",
		"pinRecordings",
		"playlist",
		"playlistPins",
		"principals",
		"promptVersions",
		"propertyDefinitions",
		"publishPrompt",
		"publishSkill",
		"recordAgentCalls",
		"recordAlertCheck",
		"recordAlertDelivery",
		"recordEndpointRun",
		"recordFailedAlertCheck",
		"recordLiveDrift",
		"recordLiveSeed",
		"releaseToolAlert",
		"releaseToolRecovery",
		"removePromptLabel",
		"removeSharePassword",
		"renameSkill",
		"renameSkillFile",
		"reorderTiles",
		"reportAgentGap",
		"rotateShare",
		"seedPrincipals",
		"setPromptLabel",
		"share",
		"sharePasswords",
		"shareUnlocked",
		"shared",
		"skill",
		"skillFile",
		"skillNames",
		"skillVersions",
		"skipSubscriptionDelivery",
		"startSubscriptionDelivery",
		"subscription",
		"subscriptionAsks",
		"subscriptionDeliveries",
		"subscriptionDelivery",
		"subscriptionDeliveryWanted",
		"subscriptionIdsOnInsight",
		"syntheticSessions",
		"unpinRecordings",
		"updateAlert",
		"updateAnnotation",
		"updateDashboard",
		"updateEndpoint",
		"updateInsight",
		"updateLink",
		"updateLiveAlert",
		"updateNotebook",
		"updatePlaylist",
		"updateSubscription",
		"updateTextTile",
		"updateVisibilityPrompt",
		"visibilityPrompt",
		"writeEventDefinition",
		"writePropertyDefinition",
	],
);
export const RollupDO = lazyObject(
	async () => (await objects()).RollupDO,
	[
		"advance",
		"alarm",
		"armLate",
		"claim",
		"countsCover",
		"countsDue",
		"countsState",
		"covers",
		"describe",
		"describeCounts",
		"describeFirsts",
		"describeLate",
		"describeReconciliation",
		"firstsCover",
		"firstsDue",
		"firstsState",
		"forgetMend",
		"lateRanges",
		"lateState",
		"markCountsDirty",
		"markStoredLate",
		"mends",
		"mismatchedHours",
		"reconciliation",
		"recordCountsChecked",
		"recordCountsWritten",
		"recordFirstsChecked",
		"recordFirstsWritten",
		"recordLate",
		"recordMend",
		"recordRecentLate",
		"recordReconciliation",
		"recordRevenueChecked",
		"recordRevenueWritten",
		"release",
		"reset",
		"resetRevenue",
		"revenueCover",
		"revenueDue",
		"revenueState",
		"rewindReconciliation",
	],
);
export const LabBufferDO = lazyObject(
	async () => (await objects()).LabBufferDO,
	["accept", "alarm", "done", "fetch", "left", "webSocketClose", "webSocketMessage"],
);
export const LabK2ConsumerDO = lazyObject(
	async () => (await objects()).LabK2ConsumerDO,
	["alarm", "pull", "start", "stop"],
);
export const BatchExportsDO = lazyObject(
	async () => (await objects()).BatchExportsDO,
	[
		"addIntegration",
		"alarm",
		"backfill",
		"backfills",
		"cancelBackfill",
		"cancelRun",
		"createBackfill",
		"delete",
		"deleteIntegration",
		"finishRun",
		"get",
		"integration",
		"integrationNameTaken",
		"integrations",
		"latestRuns",
		"list",
		"logRun",
		"logs",
		"put",
		"run",
		"runningBackfills",
		"runs",
		"startRun",
	],
);
export const WarehouseDO = lazyObject(
	async () => (await objects()).WarehouseDO,
	[
		"alarm",
		"beginModelRun",
		"cancel",
		"cancelView",
		"claimPending",
		"committed",
		"compactModelJob",
		"countDeliveries",
		"createView",
		"deleteView",
		"failModelJob",
		"finishJob",
		"finishModelJob",
		"jobs",
		"lastCompletedJob",
		"logJob",
		"logModelJob",
		"logs",
		"materializeView",
		"modelJob",
		"modelJobRunning",
		"modelJobs",
		"modelSliceCommitted",
		"modelTiers",
		"newId",
		"noteRevenueLineage",
		"openModelJob",
		"oweRebuilds",
		"owedRebuilds",
		"priceModelJob",
		"putSchema",
		"putSource",
		"putTable",
		"ratesMeta",
		"rebuildModelJob",
		"recentModelJobs",
		"recordDelivery",
		"refreshRates",
		"resumeView",
		"revertView",
		"runView",
		"runViewNodes",
		"runningJob",
		"runningModelJobs",
		"schema",
		"schemas",
		"setViewAnchor",
		"skipModelJobs",
		"source",
		"sources",
		"startJob",
		"startSync",
		"table",
		"tables",
		"updateView",
		"view",
		"viewCadences",
		"viewEdges",
		"viewFrequencyBounds",
		"viewLogs",
		"views",
		"webhookStatus",
	],
);
export const AdsDO = lazyObject(
	async () => (await objects()).AdsDO,
	[
		"aiConnect",
		"aiFinishRun",
		"aiGate",
		"aiPending",
		"aiRecord",
		"aiRemove",
		"aiRunNow",
		"aiSealed",
		"aiStartRun",
		"aiStatus",
		"aiTick",
		"aiUpdate",
		"aiWritten",
		"alarm",
		"auditActive",
		"auditFetched",
		"auditFinishRun",
		"auditIndexNow",
		"auditIndexNowPlan",
		"auditIndexNowPosted",
		"auditInspectPlan",
		"auditInspected",
		"auditListed",
		"auditRuns",
		"auditStartRun",
		"auditTables",
		"auditTablesMade",
		"auditTick",
		"bingActive",
		"bingConnect",
		"bingFinishRun",
		"bingGet",
		"bingList",
		"bingRecordTest",
		"bingRemove",
		"bingRuns",
		"bingSealed",
		"bingStartRun",
		"bingSyncNow",
		"bingTables",
		"bingTablesMade",
		"bingUpdate",
		"byPlatformId",
		"connectAccount",
		"finishRun",
		"get",
		"list",
		"operationsUsed",
		"recordTest",
		"remove",
		"runs",
		"sealed",
		"searchActive",
		"searchByProperty",
		"searchConnect",
		"searchFinishRun",
		"searchGet",
		"searchList",
		"searchPageImpressions",
		"searchRecordTest",
		"searchRemove",
		"searchRuns",
		"searchSealed",
		"searchStartRun",
		"searchSyncNow",
		"searchTables",
		"searchTablesMade",
		"searchUpdate",
		"startRun",
		"syncNow",
		"tables",
		"tablesMade",
		"update",
	],
);
export const DailyJob = lazyObject(
	async () => (await objects()).PlacedDailyJob,
	["alarm", "daily", "lastRun", "run"],
);
export const FormsDO = lazyObject(
	async () => (await objects()).PlacedFormsDO,
	[
		"alarm",
		"counts",
		"deleteForm",
		"deleteSubmissions",
		"eraseDistinctIds",
		"eraseEmailKeys",
		"getForm",
		"getSubmission",
		"listAddresses",
		"listForms",
		"listSubmissions",
		"markSpam",
		"purge",
		"putAddress",
		"putForm",
		"removeAddress",
		"take",
		"verifyAddress",
	],
);
export const DestinationsDO = lazyObject(
	async () => (await objects()).PlacedDestinationsDO,
	[
		"admit",
		"alarm",
		"logs",
		"markSent",
		"metrics",
		"registerSlack",
		"slackChannels",
		"report",
		"reserve",
		"sent",
		"setStatus",
		"statuses",
	],
);
export const HealthDO = lazyObject(
	async () => (await objects()).PlacedHealthDO,
	["alarm", "arm", "beat", "beats", "due", "expect", "forget", "heartbeats"],
);
export const IssuesDO = lazyObject(
	async () => (await objects()).PlacedIssuesDO,
	[
		"activitySessions",
		"adoptFingerprints",
		"alarm",
		"alertException",
		"batchGetFrames",
		"checkUploads",
		"claimCloudflareDelivery",
		"claimDiagnosis",
		"cloudflareConnection",
		"cloudflareOccurrences",
		"createRelease",
		"createRule",
		"deleteCloudflareConnection",
		"deleteRelease",
		"deleteRule",
		"deleteSymbolSet",
		"diagnosis",
		"diagnosisConfig",
		"diagnosisDay",
		"downloadTarget",
		"drift",
		"dropIssue",
		"endMoves",
		"eraseDiagnoses",
		"eraseOccurrences",
		"fingerprints",
		"finishDiagnosis",
		"finishUploads",
		"forgetActivity",
		"framesFor",
		"getIssue",
		"holdMoves",
		"incidents",
		"issueHour",
		"issueOfFingerprint",
		"judgeSpikes",
		"keepAlertExceptions",
		"keepCloudflareOccurrences",
		"link",
		"listIssues",
		"live",
		"lookupSymbolSets",
		"mintDownload",
		"noteCloudflareRead",
		"noticesDone",
		"noticesHeld",
		"noticesUnsent",
		"occurrenceSessions",
		"overrides",
		"prefetch",
		"projectBuckets",
		"putCloudflareConnection",
		"reconcileFrom",
		"recordDrift",
		"release",
		"releaseByHash",
		"releaseCloudflareDelivery",
		"releases",
		"reorderRules",
		"routeFingerprints",
		"rules",
		"saveFetchedSymbolSet",
		"saveFrames",
		"saveSymbolSetFailure",
		"setStatus",
		"settleNotices",
		"spikeConfig",
		"spikeEvents",
		"splitIssue",
		"startUploads",
		"sweepSymbolSets",
		"symbolSet",
		"symbolSets",
		"thresholdConfig",
		"unseenCloudflareOccurrences",
		"updateDiagnosisConfig",
		"updateIssue",
		"updateRelease",
		"updateRule",
		"updateSpikeConfig",
		"updateThresholdConfig",
		"uploadTarget",
		"useSettings",
	],
);
export const TokenDO = lazyObject(
	async () => (await objects()).PlacedTokenDO,
	["charge", "find", "issue", "list", "revoke", "used", "verify"],
);

// The Workflows: each instance's run loads its class (lazy.ts).
export const BatchExportRunWorkflow = lazyWorkflow(
	async () => (await workflows()).BatchExportRunWorkflow,
);
export const WarehouseSyncWorkflow = lazyWorkflow(
	async () => (await workflows()).WarehouseSyncWorkflow,
);
export const AdReadWorkflow = lazyWorkflow(async () => (await workflows()).AdReadWorkflow);
export const ModelRunWorkflow = lazyWorkflow(async () => (await workflows()).ModelRunWorkflow);
export const AlertCheckWorkflow = lazyWorkflow(async () => (await workflows()).AlertCheckWorkflow);
export const IssueDiagnosisWorkflow = lazyWorkflow(
	async () => (await workflows()).IssueDiagnosisWorkflow,
);
export const FindingsDigestWorkflow = lazyWorkflow(
	async () => (await workflows()).FindingsDigestWorkflow,
);
export const SlotRenderWorkflow = lazyWorkflow(async () => (await workflows()).SlotRenderWorkflow);
export const SubscriptionDeliveryWorkflow = lazyWorkflow(
	async () => (await workflows()).SubscriptionDeliveryWorkflow,
);
export const ExperimentPointsWorkflow = lazyWorkflow(
	async () => (await workflows()).ExperimentPointsWorkflow,
);
export const EvaluationUnitsWorkflow = lazyWorkflow(
	async () => (await workflows()).EvaluationUnitsWorkflow,
);
export const EvaluationBackfillsWorkflow = lazyWorkflow(
	async () => (await workflows()).EvaluationBackfillsWorkflow,
);
