/**
 * Self-deploy entrypoint: the customer's own Cloudflare account, serving one
 * site or several, each a project (`PROJECTS`, API.md §3.2).
 *
 * Everything here is dependency construction. The routing lives in
 * `@plovent/edge` and the pipeline in `@plovent/ingest`, both of
 * which are identical to what the hosted build runs — this file only decides
 * where the projects come from (vars), where events go (the customer's
 * streams, which every project shares; PersonDO sends overrides and persons to
 * the other two itself), and that nothing is metered (there is nobody to
 * bill).
 */

import { WorkerEntrypoint } from "cloudflare:workers";
import {
	BOT_DAYS_KEPT,
	budgetOf,
	budgetUse,
	CacheApiQueryCache,
	type ConsoleLogRecord,
	countOrOff,
	DailyQuotas,
	DEFAULT_SOURCE_MAP_BYTES,
	DEFAULT_SOURCE_MAP_FETCHES,
	type EventRecord,
	NoopMeter,
	objectUsage,
	PipelinesConsoleLogSink,
	PipelinesHeatmapSink,
	PipelinesRecordingSink,
	PipelinesRollupSink,
	R2RecordingStore,
	type HeatmapRecord,
	type RecordingRecord,
	type RollupRecord,
	PipelinesSink,
	QUOTA_BYTES_PER_EVENT,
	sourceMapBudget,
	StaticProjectRegistry,
	UsageDO,
} from "@plovent/adapters";
import {
	type ApiOptions,
	type ApiProject,
	CLOUDFLARE_POLL_S,
	type CloudflareReadJob,
	isCloudflareReadJob,
	runCloudflareRead,
	readWorkerLogs,
	readWorkerTraces,
	diagnosisReads,
	type DiagnosisParams,
	findingsAskedFor,
	type FindingsParams,
	type SlotRenderParams,
	reconcileIssueHour,
	settledHour,
	type Caller,
	type BotFacts,
	type IngestLimitsFacts,
	type PrivacyFacts,
	FULL_ACCESS,
	SCOPES,
	askSaved,
	askSavedSql,
	askSubscribed,
	budgetSetOf,
	cacheApiEndpointCache,
	handleApi,
	modelPlanner,
	objectTokenStore,
	offeredScopes,
	projectEnv,
	OAUTH_SCOPES,
	type Recordings,
	recordingPageOf,
	revenueEventNames,
	siteAuditConfigOf,
	aiVisibilityConfigOf,
	surveyTasks,
	sweepExports,
	TokenDO,
	verifyProxySecret,
	alertDiagnosis,
} from "@plovent/api";
import type { ConversionsDeps } from "@plovent/api";
import {
	FORM_INTAKE_PATH,
	formEmailKeyer,
	FormsDO as FormsObject,
	type FormsDeps,
	objectForms,
} from "@plovent/api";
import {
	DEFAULT_EVALUATION_DAILY_RUNS,
	evaluationBackfillReads,
	type EvaluationsDeps,
	evaluationUnitReadsOf,
} from "@plovent/api";
import type { JSONWebKeySet } from "jose";
import {
	handleMcp,
	looksLikeJwt,
	metadataPath,
	type OAuthResource,
	protectedResourceMetadata,
	verifyAccessToken,
} from "@plovent/mcp";
import {
	CookielessDO,
	DEFAULT_COOKIELESS_MODE,
	DEFAULT_COOKIELESS_POLICY,
	networkOf,
	objectCookielessStore,
	visitorCountry,
} from "@plovent/cookieless";
import {
	ConversionsDO,
	DedupeDO,
	dedupeObjectsOf,
	emailIndexer,
	emailMatchKeyer,
	type MatchingOn,
	objectConversions,
	objectDeduplicator,
} from "@plovent/dedupe";
import {
	type AgentRequest,
	type CapturedBatch,
	cloudflareVerdictOf,
	type CookielessOptions,
	cookielessPolicyOf,
	DEFAULT_BOT_FILTER,
	DEFAULT_CLIENT_RATE_LIMIT,
	DEFAULT_RATE_LIMIT,
	type EdgeOptions,
	handleRequest,
	ingestCaptured,
	type IngestLimits,
	clientAddress,
	MAX_BATCH_EVENTS,
	type MissingPage,
	rateLimits,
	type RateLimitBinding,
	type ServedPage,
	shareLimiter,
	userAgentReason,
} from "@plovent/edge";
import { LINK_INTAKE_PATH } from "@plovent/edge/sitesigned";
import { GroupDO, GroupLayer, type GroupStream, groupCell, groupProperties } from "@plovent/group";
import { r2ObjectStore, RestCatalog, tableFiles } from "@plovent/iceberg";
import { type IngestDeps, type IngestResult, ingest, systemClock } from "@plovent/ingest";
import {
	BatchExportRunWorkflow as BatchExportRunWorkflowBase,
	BatchExportsDO as BatchExportsObject,
	objectBatchExports,
} from "@plovent/batch-exports";
import {
	type AlertCheckParams,
	alertCheckWorkflow,
	LibraryDO as LibraryObject,
	objectLibrary,
	type SubscriptionDeliveryParams,
	subscriptionDeliveryWorkflow,
} from "@plovent/library";
import {
	type ModelRunParams,
	modelRunWorkflow,
	objectWarehouse,
	r2Files,
	type SyncParams,
	sourceChecks,
	sourceKits,
	WAREHOUSE_NAMESPACE,
	WarehouseDO as WarehouseObject,
	warehouseSyncWorkflow,
} from "@plovent/warehouse";
import {
	type AdReadParams,
	AdsDO as AdsObject,
	adReadWorkflow,
	objectAds,
} from "@plovent/warehouse/ads";
import { objectSiteAudit } from "@plovent/warehouse/audit";
import { objectBingWebmaster } from "@plovent/warehouse/bing";
import { objectAiVisibility } from "@plovent/warehouse/visibility";
import { objectSearchConsole } from "@plovent/warehouse/search";
import {
	type CapturedEvent,
	consume,
	type DestinationMessage,
	destinationDispatcher,
	DestinationsDO,
	type InternalEvent,
	internalEvents,
	listeningDestinations,
	objectDestinations,
	type SecretBox,
	secretBox,
	type StoredHogFunction,
} from "@plovent/destinations";
import {
	type AggregateDeps,
	type AiBinding,
	backfillInstanceId,
	callLlmJudge,
	consumeEvaluations,
	DailyCapReached,
	type EvaluationBackfillParams,
	evaluationBackfillsWorkflow,
	type EvaluationConsumerDeps,
	type EvaluationEvent,
	evaluationDispatcher,
	type EvaluationRunMessage,
	evaluationRunners,
	evaluationUnitsWorkflow,
	markKeysUsed,
	completeChat,
	type ModelTransport,
	runGeneration,
	type StoredEvaluation,
	type StoredProviderKey,
	type UnitParams,
	unitEmitter,
	unitExecutors,
	utcDay,
} from "@plovent/evaluations";
import {
	Allowance,
	type Calls,
	CALLS_KEPT,
	DOPersonResolver,
	ErasedGate,
	ERASURE_QUEUE_NAME,
	ErasureDO,
	type ErasureOptions,
	eraseRecordings,
	erasureEpoch,
	erasureStatus,
	handleErasure,
	type HideDeps,
	hideFromTables,
	hideSession,
	type IngestionWarningSink,
	type OverrideStream,
	PersonDO as PersonObject,
	type DistinctIdStream,
	type PersonStream,
	observeTallies,
	personByDistinctId,
	personById,
	rehideTick,
	requestErasure,
	tombstoneDays,
	seedTally,
	setCohortMembership,
	SUBREQUESTS,
} from "@plovent/person";
import {
	arrivalHours,
	type Catalog,
	isSynced,
	type QueryPlan,
	R2SqlEngine,
	type Scan,
	type TableFiles,
	textStreamOf,
} from "@plovent/query";
import {
	CONSOLE_LOGS_TABLE,
	COUNTS_TABLE,
	EVENTS_NAMESPACE,
	EVENTS_TABLE,
	FIRSTS_TABLE,
	GROUPS_TABLE,
	REVENUE_EVENTS_TABLE,
	PERSON_DISTINCT_IDS_TABLE,
	PERSON_OVERRIDES_TABLE,
	PERSONS_TABLE,
	HEATMAPS_TABLE,
	MAX_BACKUP_RETENTION_DAYS,
	RECORDINGS_TABLE,
	ROLLUP_TABLE,
	backupRetentionDays,
	ingestionWarning,
} from "@plovent/schema";
import {
	type CountsStream,
	countsTick,
	type FirstsStream,
	firstsTick,
	handleCopies,
	handleRollupAdmin,
	type RevenueStream,
	revenueTick,
	reconcileStore,
	reconcileTick,
	rememberedCoverage,
	rememberedLate,
	RollupDO as RollupObject,
	tick,
} from "@plovent/rollup";
import { useWorkerParser } from "@plovent/sql/worker";
import {
	type AlertState,
	backfillInstance,
	definitionsOf,
	experimentDailyBytes,
	type ExperimentPointsHook,
	experimentPointsWorkflow,
	type ActivityArchive,
	FlagsDO as FlagStoreDO,
	type FlagsPort,
	geoipProperties,
	groupTypeRegistry,
	objectFlagStore,
	type PointParams,
	r2ActivityArchive,
	type PointsKit,
	renewEveryOf,
	type Seeding,
	siteHostRegistry,
	tallyCounter,
} from "@plovent/flags";
import { forgetDefinitions } from "@plovent/flags";
import { DEFAULT_CATALOG, DIALECTS, knownZone, RAW_LAG_MS } from "@plovent/query";
import { offers } from "@plovent/schema";
import {
	type BatchContext,
	type CloudflareEvent,
	exceptionProcessor,
	type FetchGuard,
	isIssueNoticeMessage,
	type IssueNoticeMessage,
	IssuesDO,
	type LifecycleInternalEvent,
	NOTICE_LATE_MS,
	objectIssueStore,
	type OutboxState,
	r2Symbols,
	sourceMapHosts,
} from "@plovent/error-tracking";

import { cacheOf } from "./cache.ts";
import { agentCallsOf, restCallsOf, throughBinding } from "./agentcalls.ts";
import {
	fromTheInternet,
	passedOn,
	placeOf,
	proxiedProject,
	proxiedVisitor,
	SITE_CALLER,
	siteFeed,
	takesTestCountry,
	testPlaced,
	type ProxySecrets,
} from "./proxied.ts";
import { DAILY_JOB_NAME, DailyJob } from "./daily-job.ts";
import { type EmailEnv, emailSenderOf } from "./email.ts";
import {
	type BudgetSource,
	checkHealth,
	CronRun,
	DAILY_ALLOWANCE_MS,
	expectDailyStart,
	healthBinding,
	HealthDO,
	healthNow,
	movedAlarm,
	versionAnswer,
	watchedAlarm,
	CRON_ALLOWANCE_MS,
} from "./health.ts";
import { keepHeartbeat, moveHeartbeat } from "./heartbeat.ts";
import {
	issueDiagnosisWorkflow,
	startAlertDiagnoses,
	startAskedDiagnosis,
} from "./issue-diagnoses.ts";
import {
	findingsDigestWorkflow,
	isDigestHour,
	nextDigestHour,
	startWeeklyDigests,
} from "./findings-digests.ts";
import { sendIssueNotices } from "./issue-notices.ts";
import { placed, placedEnv } from "./jurisdiction.ts";
import { offeredEnv, productsFor, publishedDefinitions } from "./products.ts";
import { bucketAssets } from "./slot-assets.ts";
import { slotGatesOf, slotRenderWorkflow, workflowRenders } from "./slot-browser.ts";
import type { BrowserWorker } from "@cloudflare/puppeteer";
import {
	appChangerOf,
	appViewerOf,
	forApp,
	forAppChange,
	forAuthWorker,
	forProxySecrets,
	personTemplate,
	proxySecretKeeperOf,
	signedInAsOf,
} from "./app-page.ts";
import { forRecordingsPage, recordingsViewerOf } from "./recordings-page.ts";
import { labIngestOptions, labOf } from "./lab.ts";
import {
	type CaptureMessage,
	consumeIngest,
	enqueue,
	handoffOf,
	ingestQueuesOf,
	isCaptureBatch,
	spillsOf,
} from "./ingest-queue.ts";
import { countedExceptions } from "./error-counts.ts";
import {
	type Burial,
	consumeDeadLetters,
	DEAD_LETTER_SUFFIX,
	deadStoreOf,
	deadLetterDays,
	deadLetterDaysAtLeast,
	inQueueMs,
	keeperOf,
	replayDeadLetters,
	scrubDeadLetters,
} from "./dead-letters.ts";
import {
	consumeDestinationDeadLetters,
	type DestinationBurial,
	DESTINATIONS_DEAD_LETTER_SUFFIX,
	destinationDeadStoreOf,
	keepDestinationMessages,
	replayDestinationDeadLetters,
	scrubDestinationDeadLetters,
} from "./destination-dead-letters.ts";
import { formIntake } from "./form-intake.ts";
import { type LinkDeps, linkIntake, linkPathOf, linkRedirect } from "./link-redirect.ts";
import { LabBufferObject, labSocket, type Owner } from "./lab-buffer.ts";
import { handleLabK2, type K2Producer, LabK2Consumer } from "./lab-k2.ts";
import { stateSecretOf } from "./secrets.ts";
import { tokenCheck } from "./tokens.ts";

/**
 * A project's issues object or shard, its outbox watched by the health check
 * (§4.8): a shard whose notices wait undelivered has a heartbeat, `notices:`
 * and its name, due a day after the oldest was made; gone well once all are
 * sent. A shard that never had to send one itself keeps none.
 */
class WatchedIssuesDO extends IssuesDO<Env> {
	protected override async noticesWaiting(left: OutboxState, now: number): Promise<void> {
		await super.noticesWaiting(left, now);
		const name = `notices:${this.ctx.id.name ?? this.ctx.id.toString()}`;
		const watched = this.ctx.storage.kv.get<boolean>(NOTICES_WATCHED) === true;
		if (left) {
			if (now - left.oldest_at < NOTICE_LATE_MS / 24 && !watched) return;
			this.ctx.storage.kv.put(NOTICES_WATCHED, true);
			await moveHeartbeat(this.env.HEALTH, name, left.oldest_at + NOTICE_LATE_MS);
		} else if (watched) {
			this.ctx.storage.kv.delete(NOTICES_WATCHED);
			await keepHeartbeat(this.env.HEALTH, name, { ok: true, due_at: null });
		}
	}
}

/** Kept by a shard whose outbox the health check watches. */
const NOTICES_WATCHED = "notices_watched";

/** The message an erasure sends itself, delayed, for its second hiding (`rehideNow`). */
const REHIDE_MESSAGE = { kind: "erasure_rehide" } as const;
const isRehideMessage = (body: unknown): boolean =>
	(body as { kind?: unknown } | null)?.kind === REHIDE_MESSAGE.kind;

/**
 * The second hiding of every erasure due one (`rehideTick`), with what the
 * cron and the queue give it alike; null where nothing here can hide.
 */
function rehideNow(env: Env): Promise<number> | null {
	const hide = hider(env);
	if (!hide) return null;
	const replay = replayOf(env);
	// Its cache: each one's erasure epoch moves once it is hidden, and this location's copy with it.
	return rehideTick(env, hide, Date.now(), {
		...recounting(env),
		...(replay ? { recordings: replay.erase } : {}),
		cache: cacheOf(env),
	});
}

// Every object, Workflow and entrypoint is placed: its Durable Object
// bindings scoped to the deployment's JURISDICTION (jurisdiction.ts).
const PlacedCookielessDO = placed(CookielessDO);
const PlacedDailyJob = placed(DailyJob);
const PlacedDedupeDO = placed(DedupeDO);
const PlacedConversionsDO = placed(ConversionsDO);
const PlacedFormsDO = placed(FormsObject);
const PlacedDestinationsDO = placed(DestinationsDO);
const PlacedErasureDO = placed(ErasureDO);
const PlacedGroupDO = placed(GroupDO);
const PlacedHealthDO = placed(HealthDO);
const PlacedIssuesDO = placed(WatchedIssuesDO);
const PlacedTokenDO = placed(TokenDO);
const PlacedUsageDO = placed(UsageDO);

export {
	PlacedConversionsDO as ConversionsDO,
	PlacedFormsDO as FormsDO,
	PlacedCookielessDO as CookielessDO,
	PlacedDailyJob as DailyJob,
	PlacedDedupeDO as DedupeDO,
	PlacedDestinationsDO as DestinationsDO,
	PlacedErasureDO as ErasureDO,
	PlacedGroupDO as GroupDO,
	PlacedHealthDO as HealthDO,
	PlacedIssuesDO as IssuesDO,
	PlacedTokenDO as TokenDO,
	PlacedUsageDO as UsageDO,
};

/**
 * The rollup's object (`@plovent/rollup`): its late index's walk, every five
 * minutes on its alarm, watched by the deployment's health check (§4.8).
 */
export class RollupDO extends placed(RollupObject) {
	override async alarm(): Promise<void> {
		await watchedAlarm(healthBinding(this.env), this.ctx.storage, "alarm:late_index", () =>
			super.alarm(),
		);
	}
}

/**
 * The ingest lab's buffer (lab-buffer.ts, arms f, g and i): a visitor's
 * batches ingested by the real pipeline, f's and g's without a
 * deduplicator, the object being one, i's through arm c's pool.
 */
export class LabBufferDO extends placed(LabBufferObject) {
	protected override ingest(batch: CapturedBatch, owner: Owner): Promise<IngestResult> {
		const env = this.env as unknown as Env;
		const ctx = {
			waitUntil: (promise: Promise<unknown>) => this.ctx.waitUntil(promise),
			passThroughOnException: () => undefined,
			props: {},
		} as unknown as ExecutionContext;
		const options = ingestOptionsOf(env, ctx);
		if (owner === "worker") return ingestCaptured(batch, labIngestOptions(options, env));
		const { dedupe: _object, ...deps } = options.deps;
		return ingestCaptured(batch, { ...options, deps });
	}
}

/**
 * The ingest lab's K2 consumers (lab-k2.ts, arm e): batches pulled from the
 * lab's stream, ingested with arm c's pool deduplicator.
 */
export class LabK2ConsumerDO extends placed(LabK2Consumer) {
	protected override ingestOptions(): EdgeOptions {
		const env = this.env as unknown as Env;
		const ctx = {
			waitUntil: (promise: Promise<unknown>) => this.ctx.waitUntil(promise),
			passThroughOnException: () => undefined,
			props: {},
		} as unknown as ExecutionContext;
		return labIngestOptions(ingestOptionsOf(env, ctx), env);
	}
}

/**
 * A project's batch exports (`@plovent/batch-exports`): while the product is
 * parked, its alarm starts no run, its Workflow left out (API.md §3.12).
 */
export class BatchExportsDO extends placed(BatchExportsObject)<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, offeredEnv(env));
	}

	/** Its schedule's alarm, watched by the health check (§4.8). */
	override async alarm(): Promise<void> {
		await watchedAlarm(this.env.HEALTH, this.ctx.storage, alarmName(this.ctx), () => super.alarm());
	}
}

/**
 * A project's imports and views (`@plovent/warehouse`): while either is
 * parked, its alarm starts none of its Workflow's runs (API.md §3.12).
 */
export class WarehouseDO extends placed(WarehouseObject)<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, offeredEnv(env));
	}

	/** Its schedules' alarm, watched by the health check (§4.8). */
	override async alarm(): Promise<void> {
		await watchedAlarm(this.env.HEALTH, this.ctx.storage, alarmName(this.ctx), () => super.alarm());
	}
}

/** An object's alarm's heartbeat: `alarm:` and its name, `flags:shop` say. */
const alarmName = (ctx: DurableObjectState) => `alarm:${ctx.id.name ?? ctx.id.toString()}`;

/**
 * A project's ad accounts (`@plovent/warehouse/ads`, API.md §5.64): their
 * sealed credentials, runs and Google's operations a day; its alarm starts
 * each account's daily read. Its Search Console connections (§5.72) are
 * kept and read here too. The loop's, so never parked.
 */
export class AdsDO extends placed(AdsObject)<Env> {
	/** Its daily reads' alarm, watched by the health check (§4.8). */
	override async alarm(): Promise<void> {
		await watchedAlarm(this.env.HEALTH, this.ctx.storage, alarmName(this.ctx), () => super.alarm());
	}
}

/** A batch export's run (`@plovent/batch-exports`), as this Worker's Workflow. */
export class BatchExportRunWorkflow extends placed(BatchExportRunWorkflowBase)<Env> {}

/**
 * An import's sync (`@plovent/warehouse`), as this Worker's Workflow: Stripe
 * read into an Iceberg table of the deployment's own catalog, in the
 * `warehouse` namespace, which the Worker writes with `R2_CATALOG_TOKEN`.
 */
export const WarehouseSyncWorkflow = placed(
	warehouseSyncWorkflow<Env>(
		() => sourceKits({ fetch: (url, init) => fetch(url, init) }),
		(env) => {
			const tables = warehouseTables(env);
			if (!tables) {
				throw new Error(
					"imports write Iceberg tables: set TABLES, R2_CATALOG_TOKEN, R2_SQL_ACCOUNT_ID and R2_SQL_BUCKET",
				);
			}
			return tables;
		},
	),
);

/**
 * An ad account's read (API.md §5.64, `@plovent/warehouse/ads`), as this
 * Worker's Workflow: the account's campaigns, ad groups, ads, keywords,
 * search terms and daily metrics read from its platform into the `ad_*`
 * Iceberg tables of the `warehouse` namespace, which the Worker writes with
 * `R2_CATALOG_TOKEN`.
 */
export const AdReadWorkflow = placed(adReadWorkflow<Env>((env) => warehouseTables(env)));

/**
 * A run of views (API.md §5.37, `@plovent/warehouse`'s `model-run.ts`), as
 * this Worker's Workflow: each view's query planned as `/v0/sql` compiles it
 * and priced from the manifests, its rows read from R2 SQL as text and
 * written into a table of the `models` namespace of the deployment's own
 * catalog, which the Worker writes with `R2_CATALOG_TOKEN`.
 */
export const ModelRunWorkflow = placed(
	modelRunWorkflow<Env>((env, project) => {
		const tables = warehouseTables(env);
		const { WAREHOUSE, TABLES, R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_SQL_TOKEN } = env;
		if (!tables || !WAREHOUSE || !TABLES || !R2_SQL_ACCOUNT_ID || !R2_SQL_BUCKET || !R2_SQL_TOKEN) {
			throw new Error(
				"views' runs read R2 SQL and write Iceberg tables: set TABLES, R2_CATALOG_TOKEN, R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET and R2_SQL_TOKEN",
			);
		}
		const engine = new R2SqlEngine({
			account_id: R2_SQL_ACCOUNT_ID,
			bucket: R2_SQL_BUCKET,
			token: R2_SQL_TOKEN,
		});
		const options: ApiOptions = {
			...questionOptions(env, project),
			warehouse: {
				store: projectWarehouse(env, WAREHOUSE, project),
				box: null,
				...sourceChecks({ fetch: (url, init) => fetch(url, init) }),
			},
		};
		return {
			planner: modelPlanner(varsOf(env, project), options),
			query: (plan) => textStreamOf(engine, plan as QueryPlan),
			catalog: tables.catalog,
			store: tables.store,
			files: r2Files(TABLES, R2_SQL_BUCKET),
		};
	}),
);

/**
 * An insight alert's check (`@plovent/library`), as this Worker's Workflow:
 * its insight's question asked as `/v0/query` answers it — an SQL insight's
 * as `/v0/sql` does — through R2 SQL and the query cache, as the project, no
 * token's hour metered but the project's daily budget for alert checks held
 * to; its events handed to the project's internal destinations on the
 * destinations' queue.
 */
export const AlertCheckWorkflow = placed(
	alertCheckWorkflow<Env>((env, project) => ({
		ask: (question, options) =>
			askSaved(varsOf(env, project), questionOptions(env, project), question, options ?? {}),
		askSql: (question, options) =>
			askSavedSql(varsOf(env, project), questionOptions(env, project), question, options ?? {}),
		emit: async (event) => (await internalEventsOf(env)?.emit(project, event)) ?? [],
	})),
);

/**
 * An issue's AI diagnosis (API.md §5.22), as this Worker's Workflow: the
 * project's issues object; the model through the `AI` binding and AI Gateway
 * where named; the latest stored exception and a session's timeline read as
 * the API answers them, through R2 SQL as the project; the Worker's logs by
 * Ray ID with the project's Cloudflare connection.
 */
export const IssueDiagnosisWorkflow = placed(
	issueDiagnosisWorkflow<Env>(async (env, project) => {
		const { ISSUES } = env;
		if (!ISSUES) throw new Error("a diagnosis needs the ISSUES object");
		const store = objectIssueStore(ISSUES, project);
		const transport = modelTransportOf(env);
		const replay = replayOf(env);
		const reads = diagnosisReads(varsOf(env, project), {
			...questionOptions(env, project),
			issues: store,
			...(env.SYMBOL_SETS ? { symbolSets: env.SYMBOL_SETS } : {}),
			...(replay ? { recordings: replay.api } : {}),
		});
		const box = await boxOf(env);
		return {
			store,
			complete: (request) => completeChat(request, null, transport),
			latestException: reads.latestException,
			timeline: reads.timeline,
			workerLogs: (rays, around) =>
				readWorkerLogs(
					project,
					store,
					{ box, fetch: (url, init) => fetch(url, init) },
					rays,
					around,
				),
			workerTraces: (traceIds, around) =>
				readWorkerTraces(
					project,
					store,
					{ box, fetch: (url, init) => fetch(url, init) },
					traceIds,
					around,
				),
			now: () => Date.now(),
		};
	}),
);

/**
 * A project's weekly findings digest (API.md §5.58), as this Worker's
 * Workflow: its question asked through R2 SQL as the project, every scope
 * held and no token's hour metered, as of the instance's instant; its
 * context from the flags object, the issues object and the bot audit; its
 * prose rephrased through the `AI` binding where the project lets a model;
 * and the digest told to its internal destinations.
 */
export const FindingsDigestWorkflow = placed(
	findingsDigestWorkflow<Env>(async (env, params) => {
		const project = params.project;
		const found = projectsOf(env).byId(project);
		const options: ApiOptions = {
			...questionOptions(env, project),
			...(env.ISSUES ? { issues: objectIssueStore(env.ISSUES, project) } : {}),
			...(env.USAGE && found ? { bots: (range) => botFactsOf(env, found, range) } : {}),
		};
		const transport = modelTransportOf(env);
		return {
			asked: findingsAskedFor(varsOf(env, project), options, () => params.at),
			...(env.AI ? { complete: (request) => completeChat(request, null, transport) } : {}),
			emit: async (event) => (await internalEventsOf(env)?.emit(project, event)) ?? [],
		};
	}),
);

/**
 * A proposed slot variant's render (API.md §5.52), as this Worker's
 * Workflow: Browser Run and the screenshots' bucket (`slotGatesOf`), the
 * project's flags object, where its checks are kept and settled, and the
 * deployment's preview key.
 */
export const SlotRenderWorkflow = placed(
	slotRenderWorkflow<Env>((env, project) => {
		const { FLAGS } = env;
		if (!FLAGS) throw new Error("a slot's render needs the FLAGS object");
		const carrying = env.COOKIELESS ? objectCookielessStore(env.COOKIELESS) : undefined;
		return {
			store: objectFlagStore(FLAGS, project),
			gates: slotGatesOf(env) ?? {},
			// The same deployment key the API's preview links are signed with, each project's derived apart.
			...(carrying?.carryKey
				? { previewKey: () => (carrying.carryKey as () => Promise<Uint8Array>)() }
				: {}),
			now: () => Date.now(),
		};
	}),
);

/**
 * A subscription's delivery (`@plovent/library`, API.md §5.40), as this
 * Worker's Workflow: each insight's question asked as `/v0/query` answers it
 * — a dashboard tile's with the dashboard's filters and its own laid over it
 * — through R2 SQL and the query cache, as the project, no token's hour
 * metered; who listens read from the project's destinations, as its internal
 * events are matched; its event handed to them on the destinations' queue.
 */
export const SubscriptionDeliveryWorkflow = placed(
	subscriptionDeliveryWorkflow<Env>((env, project) => ({
		ask: (asked, options) =>
			askSubscribed(varsOf(env, project), questionOptions(env, project), asked, options),
		listening: async (subscriptionId) => {
			const { FLAGS } = env;
			if (!FLAGS) return [];
			const { destinations } = await definitionsOf(
				objectFlagStore(FLAGS, project),
				project,
				Date.now(),
				cacheOf(env),
			);
			return listeningDestinations(destinations ?? [], subscriptionId);
		},
		emit: async (event) => (await internalEventsOf(env)?.emit(project, event)) ?? [],
	})),
);

/**
 * A saved experiment's day of points (`@plovent/flags`' `points.ts`, API.md
 * §5.39), as this Worker's Workflow: each metric's question priced dry and
 * held to EXPERIMENT_DAILY_BYTES, then asked as `/v0/query` asks it, through
 * R2 SQL and the query cache, as the project; a newly significant variant's
 * event handed to the project's internal destinations.
 */
export const ExperimentPointsWorkflow = placed(
	experimentPointsWorkflow<Env>((env, project) => ({
		// Each read told as Basin reports it, which the project's day is charged (§5.39).
		ask: (question, read) =>
			askSaved(varsOf(env, project), questionOptions(env, project), question, read ? { read } : {}),
		price: async (question) => {
			try {
				const dry = (await askSaved(varsOf(env, project), questionOptions(env, project), {
					...question,
					dry_run: true,
				})) as { meta?: { estimate?: { bytes?: number } } };
				return dry.meta?.estimate?.bytes ?? null;
			} catch {
				// Unpriced where the manifests cannot be read: admitted only while the day has room,
				// and charged what its asking reads.
				return null;
			}
		},
		emit: async (event) => (await internalEventsOf(env)?.emit(project, event)) ?? [],
		dailyBytes: experimentDailyBytes(env.EXPERIMENT_DAILY_BYTES),
		zone: projectZone(varsOf(env, project)),
		// A guardrail's rollback marked on the charts, and the alerts guardrails name (API.md §5.45).
		...(env.LIBRARY ? guardrailKitOf(env.LIBRARY, project) : {}),
	})),
);

/** What guardrail checks read and write of the project's library: annotations, and its alerts. */
function guardrailKitOf(
	namespace: NonNullable<Env["LIBRARY"]>,
	project: string,
): Pick<PointsKit, "annotate" | "alerts"> {
	const library = objectLibrary(namespace, project);
	return {
		annotate: async (content, at) => {
			const outcome = await library.createAnnotation({
				content,
				date_marker: at,
				scope: "project",
				insight_id: null,
				dashboard_id: null,
				emoji: null,
				creation_type: "USR",
				hidden_in_user_interface: null,
				by: "system",
				now: Date.now(),
			});
			return "annotation" in outcome ? String(outcome.annotation.id) : null;
		},
		alerts: async (ids) => {
			const states: Record<string, AlertState | null> = {};
			for (const id of ids) {
				const view = await library.alert(id);
				states[id] = view
					? {
							name: view.alert.name,
							state: view.alert.state,
							firing_started_at: view.alert.firing_started_at ?? null,
						}
					: null;
			}
			return states;
		},
	};
}

/**
 * How long an event takes, at most, to land in the events table once it
 * arrived: the streams' roll interval (`--roll-interval` in
 * `infra/provision.sh`). A unit's settle probe pads its quiet period by it,
 * so arrivals still on their way do not read as quiet.
 */
const PIPELINES_ROLL_MS = 300_000;

/**
 * A trace or session unit's run (`@plovent/evaluations`' `aggregate.ts`,
 * API.md §5.43), as this Worker's Workflow: settled by probes of its latest
 * arrival, then read and judged whole, through R2 SQL as the project, its
 * `$ai_evaluation` ingested as the queue's consumer ingests one; the daily
 * cap held to, and a user's error turning the evaluation off as a run's does.
 */
export const EvaluationUnitsWorkflow = placed(
	evaluationUnitsWorkflow<Env>((env, project) => {
		const { FLAGS } = env;
		if (!FLAGS) throw new Error("a unit's run needs the FLAGS object");
		const store = objectFlagStore(FLAGS, project);
		const reads = evaluationUnitReadsOf(varsOf(env, project), questionOptions(env, project));
		const transport = modelTransportOf(env);
		const deps: AggregateDeps = {
			evaluation: async (_project, id) =>
				(await store.evaluationDoc("evaluation", id)) as unknown as StoredEvaluation | null,
			latestArrival: (probe) => reads.latestArrival(probe),
			unitTimestamps: (params, from, to) => reads.unitTimestamps(params, from, to),
			execute: unitExecutors({
				reads,
				judge: async (call) => {
					const now = Date.now();
					const definitions = (await definitionsOf(store, project, now, cacheOf(env))).evaluations;
					const used = new Set<string>();
					const result = await callLlmJudge(
						call,
						{
							keys: (definitions?.keys ?? []) as unknown as StoredProviderKey[],
							activeKeyId:
								(definitions?.config?.active_provider_key_id as string | null | undefined) ?? null,
							keyUsed: (id) => used.add(id),
						},
						{ transport, box: await boxOf(env) },
					);
					if (used.size > 0) await markKeysUsed(store, used, now).catch(() => undefined);
					return result;
				},
				now: Date.now,
			}),
			emit: unitEmitter({
				capture: async (asked, events) => {
					// A step has no request to outlive: what ingest leaves running is awaited here.
					const pending: Promise<unknown>[] = [];
					const ctx = {
						waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
						passThroughOnException: () => undefined,
						props: {},
					} as unknown as ExecutionContext;
					await evaluationCapture(env, ctx)(asked, events);
					await Promise.allSettled(pending);
				},
				now: Date.now,
			}),
			admit: async (_project, wanted) =>
				(await store.admitEvaluationRuns(utcDay(Date.now()), wanted, dailyRunsOf(env))).admitted >=
				wanted,
			store,
			forget: (asked) => forgetDefinitions(asked, cacheOf(env)),
			internal: async (asked, event) => (await internalEventsOf(env)?.emit(asked, event)) ?? [],
			landingLagMs: PIPELINES_ROLL_MS,
			now: Date.now,
		};
		return deps;
	}),
);

/**
 * An evaluation's backfill (`@plovent/evaluations`' `backfill.ts`, API.md
 * §5.43), as this Worker's Workflow: a page of the window's units a minute,
 * read as questions are read, through R2 SQL and the query cache, as the
 * project; each generation queued for the consumer, each trace or session a
 * unit's Workflow instance, the daily cap held to.
 */
export const EvaluationBackfillsWorkflow = placed(
	evaluationBackfillsWorkflow<Env>((env, project) => {
		const { FLAGS, EVALUATIONS_QUEUE, EVALUATION_UNITS, TABLES } = env;
		if (!FLAGS) throw new Error("a backfill needs the FLAGS object");
		return {
			store: objectFlagStore(FLAGS, project),
			reads: evaluationBackfillReads(varsOf(env, project), questionOptions(env, project)),
			send: async (messages) => {
				if (!EVALUATIONS_QUEUE) throw new Error("a backfill needs EVALUATIONS_QUEUE");
				await EVALUATIONS_QUEUE.sendBatch(messages.map((body) => ({ body })));
			},
			...(TABLES
				? {
						spill: async (key: string, body: string) => {
							await TABLES.put(key, body);
						},
					}
				: {}),
			createUnits: async (batch) => {
				if (!EVALUATION_UNITS)
					throw new Error("a trace or session backfill needs EVALUATION_UNITS");
				// oxlint-disable-next-line typescript/no-deprecated -- the array form, which passes over an id already started; the object form answers it as an error, a change to make with a deployment to check it on
				return (await EVALUATION_UNITS.createBatch(batch)).map((instance) => instance.id);
			},
			dailyRuns: dailyRunsOf(env),
			now: Date.now,
		};
	}),
);

/**
 * A project's erasure epoch, as every answer a location keeps is keyed by it
 * (API.md §3.8): the location's copy, a minute old at most, else the erasure
 * queue's object's; the location's own mark where no queue is bound
 * (`erasureEpoch` in `@plovent/person`). An erasure moves it, and what was
 * kept before is not read again.
 */
function erasureEpochOf(env: Env, project: string): () => Promise<string | null> {
	const { ERASURE_QUEUE } = env;
	return erasureEpoch(project, {
		cache: cacheOf(env),
		...(ERASURE_QUEUE
			? { source: () => ERASURE_QUEUE.get(ERASURE_QUEUE.idFromName(ERASURE_QUEUE_NAME)) }
			: {}),
	});
}

/** What a project's question asked outside a request reads with: the query cache and the epoch its answers are keyed by, the rollup's and late index's reports, the manifests, its flags object. */
function questionOptions(env: Env, project: string): ApiOptions {
	const { ROLLUP_CURSOR, FLAGS } = env;
	const files = pricing(env);
	return {
		cache: new CacheApiQueryCache({ cache: cacheOf(env) }),
		erasureEpoch: erasureEpochOf(env, project),
		// A parked product's questions refused here as in a request (API.md §3.12).
		products: productsFor(env),
		...(ROLLUP_CURSOR
			? {
					rollup_covers: rememberedCoverage(reconcileStore({ ROLLUP_CURSOR }), {
						cache: cacheOf(env),
					}),
					late_index: rememberedLate(reconcileStore({ ROLLUP_CURSOR }), { cache: cacheOf(env) }),
				}
			: {}),
		...(files ? { tableFiles: files } : {}),
		...(FLAGS ? { flags: objectFlagStore(FLAGS, project), flagsCache: cacheOf(env) } : {}),
	};
}

/**
 * The project's internal events (`@plovent/destinations`): an alert's,
 * matched to its internal destinations and queued as ingest queues events'
 * matches. Undefined without destinations.
 */
function internalEventsOf(env: Env) {
	const { FLAGS, DESTINATIONS, DESTINATIONS_QUEUE, TABLES } = env;
	if (!FLAGS || !DESTINATIONS || !DESTINATIONS_QUEUE) return undefined;
	return internalEvents({
		functions: async (project, now) =>
			(await definitionsOf(objectFlagStore(FLAGS, project), project, now, cacheOf(env)))
				.destinations ?? [],
		send: async (messages) => {
			await DESTINATIONS_QUEUE.sendBatch(messages.map((body) => ({ body })));
		},
		...(TABLES
			? {
					spill: async (key: string, body: string) => {
						await TABLES.put(key, body);
					},
				}
			: {}),
		project: (project) => ({
			name: projectsOf(env).byId(project)?.name ?? project,
			siteUrl: (env.PUBLIC_URL ?? "").replace(/\/+$/, ""),
		}),
	});
}

/**
 * A failing tool told to the project's internal destinations (API.md §5.48),
 * where there are destinations.
 */
function toolFailuresOf(env: Env) {
	const events = internalEventsOf(env);
	return events
		? (project: string, event: InternalEvent) => events.emit(project, event)
		: undefined;
}

/**
 * How many failures of one tool in 30 minutes tell it failing (API.md
 * §5.48): the project's `agent_calls.failures_to_tell`, from the flags'
 * cached definitions; 1, the first, without the flags object.
 */
function failuresToTellOf(env: Env) {
	const { FLAGS } = env;
	if (!FLAGS) return undefined;
	return async (project: string) =>
		(await definitionsOf(objectFlagStore(FLAGS, project), project, Date.now(), cacheOf(env)))
			.agentCalls?.failures_to_tell ?? 1;
}

/** The API's way to the project's internal destinations, where there are destinations. */
function internalEventsOptionOf(env: Env): Pick<ApiOptions, "internalEvents"> {
	const events = internalEventsOf(env);
	return events ? { internalEvents: (project, event) => events.emit(project, event) } : {};
}

/**
 * Where error tracking's internal events go as ingest makes them (API.md
 * §5.22): each emitted to the project's internal destinations after the
 * response, its definitions read from the colo's cache. Nothing is read or
 * queued for a batch that set none off; none without destinations.
 */
function issueEventsOf(env: Env, ctx: ExecutionContext): Pick<IngestDeps, "issueEvents"> {
	const events = internalEventsOf(env);
	const { ISSUES, ISSUE_DIAGNOSES } = env;
	if (ISSUE_DIAGNOSES && !events) {
		// No destinations to tell: the alerts of the site's own code diagnosed, and nothing else.
		return {
			issueEvents: {
				dispatch: (project, sent) =>
					ctx.waitUntil(
						startAlertDiagnoses(
							ISSUE_DIAGNOSES,
							project,
							sent as LifecycleInternalEvent[],
							ISSUES ? objectIssueStore(ISSUES, project) : undefined,
						),
					),
				hold: () => {},
				letGo: () => {},
			},
		};
	}
	if (!events) return {};
	return {
		issueEvents: {
			dispatch: (project, sent) => {
				// The alerts of the site's own code diagnosed, each once (§5.22).
				if (ISSUE_DIAGNOSES) {
					ctx.waitUntil(
						startAlertDiagnoses(
							ISSUE_DIAGNOSES,
							project,
							sent as LifecycleInternalEvent[],
							ISSUES ? objectIssueStore(ISSUES, project) : undefined,
						),
					);
				}
				// Once: its shard's alarm, sending one whose word here was lost, makes the same
				// invocations, by their ids, and the consumer runs each once (§5.25).
				ctx.waitUntil(
					Promise.allSettled(sent.map((event) => events.emit(project, event, { once: true }))).then(
						async (results) => {
							const unsent = sent.filter((_, k) => results[k]?.status === "rejected");
							for (const result of results) {
								if (result.status === "rejected") {
									console.error("error tracking's internal event not sent", result.reason);
								}
							}
							// Said to their shards' outboxes, which send what was not sent, or what they never heard of.
							if (!ISSUES) return;
							const store = objectIssueStore(ISSUES, project);
							const done = sent.filter((_, k) => results[k]?.status === "fulfilled");
							await Promise.all([
								done.length > 0 ? store.noticesDone(done.map((event) => event.uuid)) : null,
								unsent.length > 0
									? // Error tracking's own events, as it made them.
										store.noticesUnsent(unsent as LifecycleInternalEvent[], Date.now())
									: null,
							]).catch((error: unknown) =>
								console.error("issue notices not said sent; their shards send them late", error),
							);
						},
					),
				);
			},
			// Held by their shards for the exceptions' retries, which are answered with them again.
			hold: (project, held) => {
				if (!ISSUES) return;
				ctx.waitUntil(
					objectIssueStore(ISSUES, project)
						.noticesHeld(
							held.flatMap(({ exception, events }) =>
								// Error tracking's own events, as it made them.
								(events as LifecycleInternalEvent[]).map((event) => ({ exception, event })),
							),
							Date.now(),
						)
						.catch((error: unknown) =>
							console.error("issue notices not held; their shards send them late", error),
						),
				);
			},
			// Their exceptions never stored: said of nothing in the events table.
			letGo: (project, events) => {
				if (!ISSUES) return;
				ctx.waitUntil(
					objectIssueStore(ISSUES, project)
						.noticesDone(events.map((event) => event.uuid))
						.catch((error: unknown) =>
							console.error("issue notices not let go; their shards send them late", error),
						),
				);
			},
		},
	};
}

/** Where the deployment's model calls go (§5.43): the network, the `AI` binding, and AI Gateway where named. */
function modelTransportOf(env: Env): ModelTransport {
	return {
		fetch: (url, init) => fetch(url, init),
		...(env.AI ? { ai: env.AI } : {}),
		...(env.AI_GATEWAY
			? {
					gateway: {
						id: env.AI_GATEWAY,
						...(env.AI_GATEWAY_TOKEN ? { token: env.AI_GATEWAY_TOKEN } : {}),
					},
				}
			: {}),
	};
}

/** The judged runs a project may make a UTC day: `EVALUATION_DAILY_RUNS`, 10,000 unless set to a whole number. */
function dailyRunsOf(env: Pick<Env, "EVALUATION_DAILY_RUNS">): number {
	const raw = env.EVALUATION_DAILY_RUNS;
	const set =
		typeof raw === "number"
			? raw
			: raw === undefined || raw.trim() === ""
				? Number.NaN
				: Number(raw);
	return Number.isFinite(set) && set >= 0 ? Math.floor(set) : DEFAULT_EVALUATION_DAILY_RUNS;
}

/**
 * `$ai_evaluation` events ingested into their project as its SDKs would send
 * them, each with its own uuid; thrown where any did not land, so the runs
 * are tried again and the uuids count each once.
 */
function evaluationCapture(env: Env, ctx: ExecutionContext) {
	return async (project: string, events: readonly EvaluationEvent[]): Promise<void> => {
		const target = projectsOf(env).byId(project);
		if (!target) return;
		const { FLAGS } = env;
		const definitions = FLAGS
			? (asked: string, now: number) =>
					definitionsOf(objectFlagStore(FLAGS, asked), asked, now, cacheOf(env))
			: undefined;
		const ingested = await ingest(
			{
				token: target.token,
				events: events.map((event) => ({
					event: event.event,
					uuid: event.uuid,
					distinct_id: event.distinct_id,
					properties: event.properties,
					timestamp: event.timestamp,
				})),
				sent_at: null,
				bytes: JSON.stringify(events).length,
			},
			ingestDepsOf(env, ctx, definitions, exceptionsOf(env), undefined),
		);
		// Not sent, or carrying more of their persons than one ingest stamps: the run comes again.
		if (ingested.unsent + ingested.too_many > 0)
			throw new Error(`${ingested.unsent + ingested.too_many} $ai_evaluation events did not land`);
		// What their model calls cost the deployment, toward the project's monthly budget
		// (API.md §3.10): none on the project's own key, which its provider bills.
		const usd = events.reduce((sum, event) => {
			const { $ai_evaluation_key_type: key, $ai_total_cost_usd: cost } = event.properties;
			return key !== "byok" && typeof cost === "number" && cost > 0 ? sum + cost : sum;
		}, 0);
		if (usd > 0) {
			quotasOf(env)
				?.meter((promise) => ctx.waitUntil(promise))
				.record(project, { events: 0, bytes_in: 0, do_touches: 0, ai_usd: usd });
		}
	};
}

/**
 * Cloudflare Workers Issues' events (§5.22) ingested into the project whose
 * connection read them, as its SDKs would send them, each with its own
 * uuid; thrown where any did not land, so the delivery is answered as not
 * recorded, Cloudflare sends it again, and the uuids count each once.
 */
/**
 * Queued reads of Cloudflare issues' occurrences (§5.22): each run with
 * its project's connection, the next sent a minute on where the issue goes
 * on, and one that threw tried again by the queue. A project gone, or a
 * deployment without the issues object, lets it go.
 */
async function runCloudflareReads(
	env: Env,
	ctx: ExecutionContext,
	messages: ReadonlyArray<Message<CloudflareReadJob>>,
): Promise<void> {
	const { ISSUES, DESTINATIONS_QUEUE } = env;
	const box = await boxOf(env);
	await Promise.all(
		messages.map(async (message) => {
			const job = message.body;
			const project = projectsOf(env).byId(job.project);
			if (!ISSUES || !project) {
				message.ack();
				return;
			}
			try {
				const { again } = await runCloudflareRead(
					job,
					objectIssueStore(ISSUES, job.project),
					{
						box,
						fetch: (url, init) => fetch(url, init),
						capture: cloudflareCapture(env, ctx, project as ApiProject),
					},
					Date.now(),
				);
				if (again && DESTINATIONS_QUEUE) {
					await (DESTINATIONS_QUEUE as Queue<CloudflareReadJob>).send(again, {
						delaySeconds: CLOUDFLARE_POLL_S,
					});
				}
				message.ack();
			} catch (error) {
				console.error("a Cloudflare issue's occurrences were not read", error);
				message.retry({ delaySeconds: CLOUDFLARE_POLL_S });
			}
		}),
	);
}

function cloudflareCapture(env: Env, ctx: ExecutionContext, project: ApiProject) {
	return async (events: readonly CloudflareEvent[]): Promise<void> => {
		const { FLAGS } = env;
		const definitions = FLAGS
			? (asked: string, now: number) =>
					definitionsOf(objectFlagStore(FLAGS, asked), asked, now, cacheOf(env))
			: undefined;
		const ingested = await ingest(
			{
				token: project.token,
				events: events.map((event) => ({
					event: event.event,
					uuid: event.uuid,
					distinct_id: event.distinct_id,
					properties: event.properties,
					timestamp: event.timestamp,
				})),
				sent_at: null,
				bytes: JSON.stringify(events).length,
			},
			ingestDepsOf(env, ctx, definitions, exceptionsOf(env), undefined),
		);
		if (ingested.unsent + ingested.too_many > 0)
			throw new Error(`${ingested.unsent + ingested.too_many} Cloudflare events did not land`);
	};
}

/** The email match's keyer, made once an `ENCRYPTION_KEY` (§5.61); null without one. */
let emailKeys: { key: string; of: ReturnType<typeof emailMatchKeyer> } | undefined;

function emailKeyOf(env: Pick<Env, "ENCRYPTION_KEY">): ReturnType<typeof emailMatchKeyer> | null {
	const key = env.ENCRYPTION_KEY;
	if (!key) return null;
	if (emailKeys?.key !== key) emailKeys = { key, of: emailMatchKeyer(key) };
	return emailKeys.of;
}

/** How long an isolate takes a project's email matching as it last read it. */
const MATCHING_READ_MS = 60_000;
const matchingRead = new Map<string, { at: number; on: Promise<boolean> }>();

/** Whether a project has conversions' email match on, read from its settings object a minute at a time. */
function matchingOnOf(namespace: NonNullable<Env["CONVERSIONS"]>): MatchingOn {
	return (project) => {
		const now = Date.now();
		const kept = matchingRead.get(project);
		if (kept && now - kept.at < MATCHING_READ_MS) return kept.on;
		const on = objectConversions(namespace)
			.readSettings(project)
			.then(
				(body) =>
					body !== null && (JSON.parse(body) as { email_match?: unknown }).email_match === true,
			)
			.catch(() => false);
		matchingRead.set(project, { at: now, on });
		return on;
	};
}

/**
 * Ingest's `matches` (§5.61): stored events setting an identified person's
 * email, kept against their distinct id where the project has matching on.
 * Nothing without the objects or an `ENCRYPTION_KEY` to key emails with.
 */
function matchesOf(env: Env, ctx: ExecutionContext): Pick<IngestDeps, "matches"> {
	const key = emailKeyOf(env);
	if (!env.CONVERSIONS || !key) return {};
	return {
		matches: emailIndexer({
			objects: objectConversions(env.CONVERSIONS),
			key,
			on: matchingOnOf(env.CONVERSIONS),
			waitUntil: (promise) => ctx.waitUntil(promise),
		}),
	};
}

/**
 * What `/v0/conversions` is answered with (§5.61): the project's objects, its
 * email match's key, the box its signing secrets are sealed in, and ingest,
 * inline, so each conversion is answered by what became of it; never the
 * request's place, which is the sending server's, not the person's.
 */
function conversionsOf(env: Env, ctx: ExecutionContext, box: SecretBox | null): ConversionsDeps {
	const namespace = env.CONVERSIONS as NonNullable<Env["CONVERSIONS"]>;
	const objects = objectConversions(namespace);
	const { FLAGS } = env;
	const definitions = FLAGS
		? (asked: string, now: number) =>
				definitionsOf(objectFlagStore(FLAGS, asked), asked, now, cacheOf(env))
		: undefined;
	return {
		claim: (project, keys) => objects.claim(project, keys),
		match: (project, keys) => objects.match(project, keys),
		emailKey: emailKeyOf(env),
		readSettings: (project) => objects.readSettings(project),
		writeSettings: async (project, body, expected) => {
			const kept = await objects.writeSettings(project, body, expected);
			// This isolate reads the change at once; others within the minute.
			if (kept) matchingRead.delete(project);
			return kept;
		},
		box,
		ingest: async (project, events) => {
			const ingested = await ingest(
				{
					token: project.token,
					events: events.map((event) => ({ ...event })),
					sent_at: null,
					bytes: JSON.stringify(events).length,
				},
				// The one caller whose events keep the conversions endpoint's marks, and only read their person.
				{
					...ingestDepsOf(env, ctx, definitions, exceptionsOf(env), undefined),
					serverConversions: true,
				},
			);
			return { over_limit: ingested.over_limit, outcomes: ingested.outcomes };
		},
	};
}

/**
 * What a followed link is answered with (API.md §5.71): the project its
 * address names, its links from the project's library object, the limit a
 * click is counted under, and ingest, inline behind the redirect, as the one
 * caller whose events keep a click's marks, placed by country alone.
 */
function linksOf(env: Env, ctx: ExecutionContext): LinkDeps {
	const { FLAGS, LIBRARY, INGEST_RATE } = env;
	const definitions = FLAGS
		? (asked: string, now: number) =>
				definitionsOf(objectFlagStore(FLAGS, asked), asked, now, cacheOf(env))
		: undefined;
	return {
		project: (id) => {
			const projects = projectsOf(env);
			const found = id === null ? projects.defaultProject : projects.byId(id);
			return found ? { id: found.id, token: found.token } : null;
		},
		...(LIBRARY ? { link: (project, key) => objectLibrary(LIBRARY, project).linkByKey(key) } : {}),
		...(INGEST_RATE ? { take: (key, limit) => shareLimiter(INGEST_RATE).take(key, limit) } : {}),
		store: (project, click, country) =>
			ingest(
				{
					token: project.token,
					events: [click],
					sent_at: null,
					bytes: JSON.stringify(click).length,
				},
				{
					...ingestDepsOf(env, ctx, definitions, exceptionsOf(env), undefined),
					serverLinks: true,
					// Where the click came from, as a country and no more: never its region, city or address.
					geo: { country, region: null, city: null },
				},
			),
		waitUntil: (promise) => ctx.waitUntil(promise),
	};
}

/**
 * What the forms routes and the intake are given (API.md §5.65): each
 * project's object, the box their values are sealed in, the key their
 * addresses are erased by, the destinations they are told to, and the Email
 * Service an address is confirmed through. Undefined without FORMS.
 */
function formsOf(env: Env, box: SecretBox | null): FormsDeps | undefined {
	const { FORMS } = env;
	if (!FORMS) return undefined;
	const events = internalEventsOf(env);
	const email = emailSenderOf(env);
	return {
		store: (project) => objectForms(FORMS, project),
		box,
		emailKey: formEmailKeyOf(env),
		...(events
			? { internal: (project, event) => events.emit(project, event, { once: true }) }
			: {}),
		...(email ? { email } : {}),
	};
}

let formEmailKeys: { key: string; of: ReturnType<typeof formEmailKeyer> } | undefined;

/** A form address's keyed hash in its project, from ENCRYPTION_KEY; null without it. */
function formEmailKeyOf(
	env: Pick<Env, "ENCRYPTION_KEY">,
): ReturnType<typeof formEmailKeyer> | null {
	const key = env.ENCRYPTION_KEY;
	if (!key) return null;
	if (formEmailKeys?.key !== key) formEmailKeys = { key, of: formEmailKeyer(key) };
	return formEmailKeys.of;
}

/** What the queue's consumer judges with, and where its results go (§5.43); undefined without FLAGS. */
/** What the queue's consumer judges with, and where its results go (§5.43); undefined without FLAGS. */
async function evaluationConsumerOf(
	env: Env,
	ctx: ExecutionContext,
): Promise<EvaluationConsumerDeps | undefined> {
	const { FLAGS, TABLES, EVALUATION_UNITS } = env;
	if (!FLAGS) return undefined;
	const box = await boxOf(env);
	return {
		definitions: async (project, now) =>
			(await definitionsOf(objectFlagStore(FLAGS, project), project, now, cacheOf(env)))
				.evaluations,
		store: (project) => objectFlagStore(FLAGS, project),
		forget: (project) => forgetDefinitions(project, cacheOf(env)),
		runners: evaluationRunners({ transport: modelTransportOf(env), box }),
		dailyRuns: dailyRunsOf(env),
		...(TABLES
			? {
					spilled: {
						get: async (key: string) => (await TABLES.get(key))?.text() ?? null,
						delete: (key: string) => TABLES.delete(key),
					},
				}
			: {}),
		capture: evaluationCapture(env, ctx),
		internal: async (project, event) => (await internalEventsOf(env)?.emit(project, event)) ?? [],
		...(EVALUATION_UNITS
			? // oxlint-disable-next-line typescript/no-deprecated -- the array form, which passes over an id already started; the object form answers it as an error, a change to make with a deployment to check it on
				{ units: { createBatch: (batch) => EVALUATION_UNITS.createBatch(batch) } }
			: {}),
	};
}

/**
 * What the API's evaluations need besides the flags object (§5.43): the
 * key provider keys are sealed with, where model calls go, and a one-off
 * run, judged here as the queue's consumer judges and held to the same
 * daily cap.
 */
function evaluationsOf(env: Env, box: SecretBox | null, ctx: ExecutionContext): EvaluationsDeps {
	return {
		box,
		transport: modelTransportOf(env),
		queued: env.EVALUATIONS_QUEUE !== undefined,
		dailyRuns: dailyRunsOf(env),
		runNow: async (project, evaluation, generation, runId) => {
			const consumer = await evaluationConsumerOf(env, ctx);
			if (!consumer) return null;
			const now = Date.now();
			if (evaluation.evaluation_type !== "hog") {
				const admitted = await consumer
					.store(project)
					.admitEvaluationRuns(utcDay(now), 1, consumer.dailyRuns);
				if (admitted.admitted === 0) throw new DailyCapReached(consumer.dailyRuns);
			}
			const definitions = await consumer.definitions(project, now);
			const used = new Set<string>();
			const outcome = await runGeneration(
				evaluation,
				generation,
				{ run_id: runId },
				{
					project,
					keys: (definitions?.keys ?? []) as unknown as StoredProviderKey[],
					activeKeyId:
						(definitions?.config?.active_provider_key_id as string | null | undefined) ?? null,
					now,
					keyUsed: (id) => used.add(id),
				},
				consumer,
			);
			if (used.size > 0)
				await markKeysUsed(consumer.store(project), used, now).catch(() => undefined);
			if (outcome.kind !== "emit") return null;
			await consumer.capture(project, [outcome.event]);
			return { uuid: outcome.event.uuid, properties: outcome.event.properties };
		},
		...(env.EVALUATION_BACKFILLS
			? { backfills: evaluationBackfillsOf(env.EVALUATION_BACKFILLS) }
			: {}),
	};
}

/** Starts and stops a backfill's Workflow instance, one a backfill (§5.43). */
function evaluationBackfillsOf(
	workflow: Workflow<EvaluationBackfillParams>,
): NonNullable<EvaluationsDeps["backfills"]> {
	return {
		start: async (project, evaluation, backfill) => {
			await workflow.create({
				id: backfillInstanceId(backfill),
				params: { project, evaluation, backfill },
			});
		},
		cancel: async (_project, backfill) => {
			try {
				await (await workflow.get(backfillInstanceId(backfill))).terminate();
			} catch (error) {
				// The walk stops at the cancelled document on its next tick anyway.
				console.error(
					"evaluation backfill not terminated",
					error instanceof Error ? error.message : "error",
				);
			}
		},
	};
}

/**
 * What the API's alerts need besides the library object: their test
 * deliveries sent, where there are destinations.
 */
function alertsOf(env: Env): NonNullable<ApiOptions["alerts"]> {
	const events = internalEventsOf(env);
	return events ? { emit: (project, event) => events.emit(project, event) } : {};
}

/**
 * A deployment's number of days from its setting: the default where unset,
 * or set to anything but a whole number of days, one at least.
 */
function daysOf(setting: string | number | undefined, fallback: number): number {
	if (setting === undefined || String(setting).trim() === "") return fallback;
	const n = Number(setting);
	return Number.isInteger(n) && n >= 1 ? n : fallback;
}

/** Where the API starts a saved experiment's backfill: an `EXPERIMENT_POINTS` instance of its own (§5.39). */
function experimentPointsOf(
	workflow: Workflow<PointParams>,
): NonNullable<ApiOptions["experimentPoints"]> {
	return {
		start: async (project, backfill, experimentId) => {
			await workflow.create({
				id: backfillInstance(project, backfill.id),
				params: { project, experimentId, day: backfill.from_day, as_of: 0, backfill: backfill.id },
			});
		},
	};
}

/** Where imports' tables are written: the `warehouse` namespace of `TABLES`' catalog; undefined without it. */
function warehouseTables(env: Env) {
	const { TABLES, R2_CATALOG_TOKEN, R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET } = env;
	if (!TABLES || !R2_CATALOG_TOKEN || !R2_SQL_ACCOUNT_ID || !R2_SQL_BUCKET) return undefined;
	return {
		catalog: new RestCatalog({
			endpoint: `https://catalog.cloudflarestorage.com/${R2_SQL_ACCOUNT_ID}/${R2_SQL_BUCKET}`,
			warehouse: `${R2_SQL_ACCOUNT_ID}_${R2_SQL_BUCKET}`,
			token: R2_CATALOG_TOKEN,
		}),
		store: r2ObjectStore(TABLES, R2_SQL_BUCKET),
		namespace: WAREHOUSE_NAMESPACE,
	};
}

/**
 * Imports in the API (§5.27): the project's object, the key sources'
 * secrets are sealed with, Stripe's checks of a key, and the catalog a
 * deleted table's data is dropped from, files and all, where the Worker
 * can write it.
 */
function warehouseApi(
	env: Env,
	namespace: DurableObjectNamespace<WarehouseDO>,
	project: string,
	box: SecretBox | null,
): NonNullable<ApiOptions["warehouse"]> {
	const tables = warehouseTables(env);
	return {
		store: projectWarehouse(env, namespace, project),
		box,
		...sourceChecks({ fetch: (url, init) => fetch(url, init) }),
		// A source's webhook endpoint at Stripe, made, read and deleted (§5.27).
		stripeFetch: (url, init) => fetch(url, init),
		...(tables
			? {
					dropTable: async (table) => {
						await tables.catalog.dropTable(table.namespace, table.table, true);
					},
				}
			: {}),
	};
}

/**
 * A project's imports object, with the deployment's exchange rates: kept by
 * its default project's object, which the hourly cron refreshes, and read by
 * every project's questions (API.md §3.2, §5.35).
 */
function projectWarehouse(
	env: Env,
	namespace: DurableObjectNamespace<WarehouseDO>,
	project: string,
): ReturnType<typeof objectWarehouse> {
	const store = objectWarehouse(namespace, project);
	const keeper = projectsOf(env).defaultProject.id;
	if (keeper === project) return store;
	const rates = objectWarehouse(namespace, keeper);
	return { ...store, ratesMeta: () => rates.ratesMeta() };
}

/**
 * Error tracking for this isolate: one, so each project's rules are read
 * once in 30 seconds whatever the requests (`@plovent/error-tracking`).
 */
let exceptions: ReturnType<typeof exceptionProcessor> | undefined;

function exceptionsOf(env: Env): ReturnType<typeof exceptionProcessor> | undefined {
	const { ISSUES, SYMBOL_SETS } = env;
	if (!ISSUES) return undefined;
	exceptions ??= countedExceptions(
		exceptionProcessor({
			issues: (project) => objectIssueStore(ISSUES, project),
			// Source maps as PostHog finds them: uploaded with posthog-cli, else fetched from the
			// script's URL, held to the project's own hosts and its hourly budget (API.md §5.22).
			symbols: {
				...(SYMBOL_SETS ? { bucket: () => r2Symbols(SYMBOL_SETS) } : {}),
				fetch: {},
				guard: (project, context) => fetchGuardOf(env, project, context),
			},
		}),
		env.ERROR_COUNTS,
	);
	return exceptions;
}

/**
 * A count a var sets, as its default holds otherwise: a positive whole
 * number, or false for none. One it cannot read is the default, so a typo
 * never stops ingest; the var's comment in `wrangler.jsonc` says which hold.
 */
function countOf(value: string | number | boolean | undefined, fallback: number): number | false {
	try {
		const set = countOrOff("", value);
		return set === undefined ? fallback : set;
	} catch {
		return fallback;
	}
}

/**
 * What a project's source map fetches are held to (API.md §5.22): the hosts
 * it names as its own, those its `source_map_hosts` setting lists and those
 * its site is served on (its `cloudflare_hosts`), none where it names none,
 * and none for a batch from a page on another host; and its hourly budget,
 * in its usage object, where `USAGE` is bound. None fetched where the
 * setting cannot be read. Never thrown: a throw would leave the batch's
 * exceptions unprocessed.
 */
async function fetchGuardOf(env: Env, project: string, context: BatchContext): Promise<FetchGuard> {
	const { FLAGS, USAGE } = env;
	const served = projectsOf(env).byId(project)?.cloudflare_hosts ?? [];
	let refuses = sourceMapHosts([], context.origin, served);
	if (FLAGS) {
		try {
			const definitions = await definitionsOf(
				objectFlagStore(FLAGS, project),
				project,
				Date.now(),
				cacheOf(env),
			);
			refuses = sourceMapHosts(definitions.sourceMapHosts, context.origin, served);
		} catch (error) {
			console.error("source map hosts unread", error instanceof Error ? error.message : "error");
			refuses = () => "the project's source_map_hosts setting could not be read";
		}
	}
	const fetches = countOf(env.SOURCE_MAP_FETCHES_PER_HOUR, DEFAULT_SOURCE_MAP_FETCHES);
	const bytes = countOf(env.SOURCE_MAP_BYTES_PER_HOUR, DEFAULT_SOURCE_MAP_BYTES);
	const budget =
		USAGE && fetches !== false && bytes !== false
			? sourceMapBudget(objectUsage(USAGE, project), project, { fetches, bytes })
			: null;
	return {
		refuses,
		take: async () => {
			if (!budget) return Number.POSITIVE_INFINITY;
			try {
				return await budget.take();
			} catch (error) {
				// Its hour unknown, nothing is fetched: tried again with the next exception.
				console.error("source map budget unread", error instanceof Error ? error.message : "error");
				return null;
			}
		},
		spent: async (bytes) => {
			await budget?.spent(bytes);
		},
	};
}

/**
 * A project's flags object, told the project's zone, which its tallies
 * count days in, and how to seed them: the events table through R2 SQL, and
 * each person's object (FLAGS.md §5). Without R2 SQL, a tally is never
 * ready, and a flag naming a cohort that asks what the person did fails.
 */
export class FlagsDO extends placed(FlagStoreDO)<Env> {
	/** The project it keeps the flags of: its name says, `flags:<project>`. */
	private project(): string {
		return projectNamed(this.env, this.ctx.id.name, "flags:");
	}

	protected override zone(): string {
		return projectZone(varsOf(this.env, this.project()));
	}

	protected override renewEvery(): number | null {
		return renewEveryOf(this.env.TALLY_RENEW_HOURS);
	}

	/** Its alarm, seeding tallies and starting experiments' points, watched by the health check (§4.8). */
	override async alarm(): Promise<void> {
		await watchedAlarm(this.env.HEALTH, this.ctx.storage, alarmName(this.ctx), () => super.alarm());
	}

	/**
	 * Where the activity record's oldest entries go past its budget (API.md
	 * §5.45): the `TABLES` bucket, under a prefix of the project's own, kept
	 * as long as the bucket is. Without it, they are dropped.
	 */
	protected override activityArchive(): ActivityArchive | null {
		const { TABLES } = this.env;
		return TABLES ? r2ActivityArchive(TABLES, `activity/${this.project()}/`) : null;
	}

	/** Saved experiments' points (API.md §5.39): each due experiment-day an `EXPERIMENT_POINTS` instance. */
	protected override experimentPoints(): ExperimentPointsHook | null {
		const { EXPERIMENT_POINTS } = this.env;
		return EXPERIMENT_POINTS ? { workflow: EXPERIMENT_POINTS, project: this.project() } : null;
	}

	protected override seeding(): Seeding | null {
		const { R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_SQL_TOKEN, PERSON } = this.env;
		if (!R2_SQL_ACCOUNT_ID || !R2_SQL_BUCKET || !R2_SQL_TOKEN) return null;
		return {
			engine: new R2SqlEngine({
				account_id: R2_SQL_ACCOUNT_ID,
				bucket: R2_SQL_BUCKET,
				token: R2_SQL_TOKEN,
			}),
			tables: {
				project: this.project(),
				catalog: DEFAULT_CATALOG,
				dialect: DIALECTS.r2sql,
				lag: RAW_LAG_MS,
			},
			fold: async (personId, key, since, counts) => {
				await seedTally(PERSON, this.project(), personId, key, since, counts);
			},
		};
	}
}

/**
 * A person's object, told where its ingestion warnings go: what it drops for
 * size goes to its project's flags object, which keeps and lists them
 * (API.md §4.7). Without `FLAGS`, nowhere.
 */
export class PersonDO extends placed(PersonObject)<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		// Parked batch exports' table is fed nothing (API.md §3.12).
		super(ctx, offeredEnv(env));
	}

	protected override warnings(): IngestionWarningSink | null {
		const { FLAGS } = this.env;
		if (!FLAGS) return null;
		return {
			record: async (project, warnings) => {
				await objectFlagStore(FLAGS, project).recordIngestionWarnings(warnings, Date.now());
			},
		};
	}
}

/**
 * A project's insights, dashboards and alerts (`@plovent/library`): its
 * alerts' schedules kept in its project's zone.
 */
export class LibraryDO extends placed(LibraryObject)<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		// A parked product's Workflows out: its alarm schedules none of them (API.md §3.12).
		super(ctx, offeredEnv(env));
	}

	protected override alertVars(): Env {
		return varsOf(this.env, projectNamed(this.env, this.ctx.id.name, "library:"));
	}

	/** Whether its alarm is running: its heartbeat is then kept once it has run. */
	private running = false;

	/** Its alarm, the schedule of alerts and subscriptions, watched by the health check (§4.8). */
	override async alarm(): Promise<void> {
		this.running = true;
		try {
			await watchedAlarm(this.env.HEALTH, this.ctx.storage, alarmName(this.ctx), () =>
				super.alarm(),
			);
		} finally {
			this.running = false;
		}
	}

	/**
	 * Its alarm set outside its run, as a check's Workflow reporting back sets
	 * it, from the check's hold to the next one due: the heartbeat due then.
	 */
	protected override async alarmSet(at: number): Promise<void> {
		if (!this.running) await movedAlarm(this.env.HEALTH, alarmName(this.ctx), at);
	}
}

/** The project's time zone, for flags; UTC when unset, or one the API reports unknown (§3.4). */
function projectZone(env: Pick<Env, "PROJECT_TIMEZONE">): string {
	const zone = env.PROJECT_TIMEZONE?.trim() || "UTC";
	return knownZone(zone) ? zone : "UTC";
}

/** The deployment's projects, read once an isolate: workerd hands every request the same `env`. */
const registries = new WeakMap<Env, StaticProjectRegistry>();

/**
 * The deployment's projects (API.md §3.2): `PROJECTS`, or the one
 * `PROJECT_TOKEN` and `PROJECT_ID` name. A mistake in them is thrown on the
 * first request, before anything is written under a wrong project.
 */
function projectsOf(env: Env): StaticProjectRegistry {
	let projects = registries.get(env);
	if (!projects) {
		projects = StaticProjectRegistry.fromVars(env);
		registries.set(env, projects);
	}
	return projects;
}

/** Each project's daily quota as this isolate holds it, where `USAGE` keeps their days (API.md §3.10). */
const quotasHeld = new WeakMap<Env, DailyQuotas>();

function quotasOf(env: Env): DailyQuotas | undefined {
	const { USAGE } = env;
	if (!USAGE) return undefined;
	let quotas = quotasHeld.get(env);
	if (!quotas) {
		quotas = new DailyQuotas({ store: (project) => objectUsage(USAGE, project) });
		quotasHeld.set(env, quotas);
	}
	return quotas;
}

const cents = (usd: number) => Math.round(usd * 100) / 100;

/** A project's monthly budget as configured: its entry's, `MONTHLY_BUDGET`, or the default. */
function configuredBudget(env: Env, project: string): number | null {
	const settings = projectsOf(env).byId(project)?.settings;
	return settings ? budgetOf(settings) : null;
}

/**
 * The budget a project is held to: its own, set by `PATCH /v0/project/budget`
 * and kept in its flags object, over what is configured (API.md §3.10).
 */
async function budgetHeld(env: Env, project: string): Promise<number | null> {
	const configured = configuredBudget(env, project);
	if (!env.FLAGS) return configured;
	return budgetSetOf(await objectFlagStore(env.FLAGS, project).projectSettings()) ?? configured;
}

/**
 * Each project's month against its budget (API.md §3.10), where `USAGE`
 * keeps their months: `MONTHLY_BUDGET` for a project whose entry in
 * `PROJECTS` says nothing, `DEFAULT_MONTHLY_BUDGET` where neither does. A
 * mark a month reached is told as the project's ingestion warning, where
 * `FLAGS` keeps them, once a month.
 */
function budgetsOf(env: Env): BudgetSource | undefined {
	const { USAGE, FLAGS } = env;
	if (!USAGE) return undefined;
	return {
		uses: async (now) => {
			const held = await Promise.all(
				projectsOf(env)
					.list()
					.map(async (project) => ({ id: project.id, budget: await budgetHeld(env, project.id) })),
			);
			return Promise.all(
				held.flatMap(({ id, budget }) =>
					budget === null ? [] : [budgetUse(objectUsage(USAGE, id), id, budget, now)],
				),
			);
		},
		sample: async (use, n) => {
			await objectUsage(USAGE, use.project).sample(utcDay(Date.now()), n, use.budget);
		},
		tell: async (use, mark) => {
			if (!(await objectUsage(USAGE, use.project).told(use.month, mark))) return false;
			if (!FLAGS) return true;
			const now = Date.now();
			const fields = {
				month: use.month,
				budget: use.budget,
				spent: cents(use.spent),
				projected: use.projected === null ? null : cents(use.projected),
				events: use.events,
				costs: {
					events: cents(use.costs.events),
					recordings: cents(use.costs.recordings),
					evaluations: cents(use.costs.evaluations),
				},
			};
			// Told even where the warning is not kept: the log still emails it.
			await objectFlagStore(FLAGS, use.project)
				.recordIngestionWarnings(
					[
						mark.startsWith("sample-")
							? ingestionWarning(
									"budget_sampling",
									{ sample: Number(mark.slice("sample-".length)), ...fields },
									"usage",
									"budget",
									now,
								)
							: mark === "projected"
								? ingestionWarning("budget_projected", fields, "usage", "budget", now)
								: ingestionWarning(
										"budget_reached",
										{ percent: Number(mark), ...fields },
										"usage",
										"budget",
										now,
									),
					],
					now,
				)
				.catch((error: unknown) => {
					console.error("budget warning not kept", error instanceof Error ? error.name : "error");
				});
			return true;
		},
	};
}

/**
 * The rate limits capture, flags and replay are held to (API.md §3.10),
 * where `INGEST_RATE` is bound: `INGEST_RATE_LIMIT` and
 * `INGEST_CLIENT_RATE_LIMIT` for a project whose entry in `PROJECTS` says
 * nothing. None for a site's own Worker through the `Site` entrypoint, the
 * account's own, which sends for all its visitors from one place.
 */
function limitsOf(env: Env, request: Request): { limits?: IngestLimits } {
	const { INGEST_RATE } = env;
	if (!INGEST_RATE || SITE_REQUESTS.has(request)) return {};
	return { limits: rateLimitsOf(env, INGEST_RATE) };
}

/** The deployment's rate limits, held on `binding`. */
function rateLimitsOf(env: Env, binding: RateLimitBinding): IngestLimits {
	return rateLimits(binding, {
		project: countOf(env.INGEST_RATE_LIMIT, DEFAULT_RATE_LIMIT),
		client: countOf(env.INGEST_CLIENT_RATE_LIMIT, DEFAULT_CLIENT_RATE_LIMIT),
	});
}

/**
 * A project's public ingest's limits as `GET /v0` reports them (API.md
 * §3.10, §4.1): its quota and its day so far, where `USAGE` keeps them; its
 * rate limits, where `INGEST_RATE` holds them.
 */
async function ingestFactsOf(env: Env, project: ApiProject): Promise<IngestLimitsFacts> {
	const tenant = await projectsOf(env).byToken(project.token);
	const quotas = quotasOf(env);
	const limit = (own: number | false | undefined, deployment: number | false) => {
		if (!env.INGEST_RATE) return null;
		const held = own ?? deployment;
		return held === false ? null : held;
	};
	const budget = env.USAGE && tenant ? await budgetHeld(env, project.id) : null;
	// Its quota as its own day is held to: taken from the budget held, where it sets none.
	const quota = quotas && tenant ? quotas.quotaOf(tenant, budget) : null;
	const month =
		env.USAGE && budget !== null
			? await budgetUse(objectUsage(env.USAGE, project.id), project.id, budget, Date.now())
			: null;
	return {
		daily_event_quota: quota,
		events_today: quotas && quota !== null ? await quotas.today(project.id) : null,
		daily_byte_quota: quota === null ? null : quota * QUOTA_BYTES_PER_EVENT,
		bytes_today: quotas && quota !== null ? await quotas.bytesToday(project.id) : null,
		monthly_budget: budget,
		sample: env.USAGE
			? (await objectUsage(env.USAGE, project.id).day(utcDay(Date.now()))).sample
			: null,
		month: month && {
			month: month.month,
			events: month.events,
			spent: cents(month.spent),
			costs: {
				events: cents(month.costs.events),
				recordings: cents(month.costs.recordings),
				evaluations: cents(month.costs.evaluations),
			},
			projected: month.projected === null ? null : cents(month.projected),
		},
		rate_limit: limit(tenant?.rate_limit, countOf(env.INGEST_RATE_LIMIT, DEFAULT_RATE_LIMIT)),
		client_rate_limit: limit(
			tenant?.client_rate_limit,
			countOf(env.INGEST_CLIENT_RATE_LIMIT, DEFAULT_CLIENT_RATE_LIMIT),
		),
		max_batch_events: MAX_BATCH_EVENTS,
	};
}

/**
 * A project's bot filter and the audit its usage object keeps of what
 * capture left out, marked or refused (API.md §4.9), of the UTC days asked
 * within the `BOT_DAYS_KEPT` it keeps; and its daily quota, as `GET /v0`
 * says it, which the audit's shares of the quota are of.
 */
async function botFactsOf(
	env: Env,
	project: ApiProject,
	range: { from?: string; to?: string },
): Promise<BotFacts> {
	const tenant = await projectsOf(env).byToken(project.token);
	const today = utcDay(Date.now());
	const since = utcDay(Date.now() - (BOT_DAYS_KEPT - 1) * 86_400_000);
	const from = range.from && range.from > since ? range.from : since;
	const to = range.to && range.to < today ? range.to : today;
	const quotas = quotasOf(env);
	const budget = env.USAGE && tenant ? await budgetHeld(env, project.id) : null;
	const audit = env.USAGE
		? await objectUsage(env.USAGE, project.id).bots(from, to)
		: { days: [], names: [], networks: [], taken: [], samples: [] };
	return {
		bot_filter: tenant?.bot_filter ?? DEFAULT_BOT_FILTER,
		since,
		from,
		to,
		daily_event_quota: quotas && tenant ? quotas.quotaOf(tenant, budget) : null,
		...audit,
	};
}

/** Whether the deployment lists its projects, rather than naming its one. */
const listsProjects = (env: Env) => env.PROJECTS !== undefined && env.PROJECTS !== "";

/** A project's vars: the deployment's, with the project's own over them. */
function varsOf(env: Env, project: string): Env {
	const found = projectsOf(env).byId(project);
	return found ? projectEnv(env, found) : { ...env, PROJECT_ID: project };
}

/** The project an object keeps: its name's, `<prefix><project>`; the default, for one named otherwise. */
function projectNamed(env: Env, name: string | undefined, prefix: string): string {
	return name?.startsWith(prefix) ? name.slice(prefix.length) : projectsOf(env).defaultProject.id;
}

// `POST /v0/sql`'s parser: handed its module now, instantiated on the first query.
useWorkerParser();

/** Where MCP clients connect: one endpoint, POST only. */
const MCP_PATH = "/v0/mcp";

/**
 * The auth Worker's published keys, kept a few minutes: they change only when
 * it rotates them, and a token signed by a new one waits at most that long.
 * The keys are kept, never the fetch: a promise kept across requests is the
 * I/O of the request that made it, and one still pending when that request
 * ended never settles, so every request after would wait on it.
 */
let keysCache: { at: number; keys: JSONWebKeySet } | undefined;
const KEYS_TTL_MS = 5 * 60_000;

/**
 * The approval page's own calls on change requests (API.md §5.45): the auth
 * Worker signs a person in and makes them a token for these routes alone,
 * minutes long, `purpose: "approval"`, its audience `/v0/approvals`, so it
 * opens nothing else and no access token opens these as theirs. The person
 * where it verifies, with full access only where their own role has it, which
 * an approval needs; null where it does not verify.
 */
async function approverOf(request: Request, oauth: OAuthResource): Promise<Caller | null> {
	const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
	if (!bearer || !looksLikeJwt(bearer)) return null;
	const claims = await verifyAccessToken(bearer, {
		...oauth,
		resource: new URL("/v0/approvals", oauth.resource).toString(),
	});
	if (!claims?.sub || claims.purpose !== "approval") return null;
	const granted = (typeof claims.scope === "string" ? claims.scope : "").split(" ");
	const full = granted.includes(FULL_ACCESS);
	const scopes = granted.filter((scope): scope is (typeof SCOPES)[number] =>
		(SCOPES as readonly string[]).includes(scope),
	);
	return {
		id: `oauth:${claims.sub}`,
		label: typeof claims.name === "string" && claims.name !== "" ? claims.name : "a person",
		scopes,
		// An approver deciding with `change_request:write`, or full access (§5.45).
		template: personTemplate(scopes, full),
		limited: !full,
		// Signed in as an API token, they decide nothing that token asked (`requesterHold`).
		...signedInAsOf(claims),
		...(Array.isArray(claims.projects)
			? {
					projects: claims.projects.filter(
						(project): project is string => typeof project === "string",
					),
				}
			: {}),
	};
}

/** OAuth at `/v0/mcp`, when the deployment has an authorization server. */
function oauthOf(env: Env): OAuthResource | null {
	const { AUTH, AUTH_ISSUER, MCP_RESOURCE } = env;
	if (!AUTH || !AUTH_ISSUER || !MCP_RESOURCE) return null;
	return {
		resource: MCP_RESOURCE,
		issuer: AUTH_ISSUER,
		// Every read, the writes OAuth offers an assistant, full access for a person whose own
		// role has it, and a refresh token (§9, §5.45); none only a parked product asks (§3.12).
		scopes: offeredScopes([...OAUTH_SCOPES, FULL_ACCESS, "offline_access"], productsFor(env)),
		keys: async () => {
			if (keysCache && Date.now() - keysCache.at <= KEYS_TTL_MS) return keysCache.keys;
			const response = await AUTH.fetch(`${AUTH_ISSUER}/jwks`);
			if (!response.ok) throw new Error(`the auth Worker answered ${response.status} for its keys`);
			const keys = (await response.json()) as JSONWebKeySet;
			keysCache = { at: Date.now(), keys };
			return keys;
		},
	};
}

interface Env {
	PERSON: DurableObjectNamespace<PersonDO>;
	/** Groups, many to an object in each project's pools, written by `$groupidentify`. */
	GROUP: DurableObjectNamespace<GroupDO>;
	STREAM: { send(records: EventRecord[]): Promise<void> };
	/**
	 * Where each merged distinct id's events belong: the `person_overrides`
	 * table. Read by PersonDO, which delivers overrides itself, from an alarm.
	 */
	OVERRIDES: OverrideStream;
	/** People's current properties: the `persons` table. Also PersonDO's. */
	PERSONS: PersonStream;
	/**
	 * Which person each distinct id belongs to: the `person_distinct_ids`
	 * table, which a persons batch export reads (API.md §5.26). Also
	 * PersonDO's; without it, each id's latest home waits in its object.
	 */
	PERSON_DISTINCT_IDS?: DistinctIdStream;
	/** Groups' current properties: the `groups` table. Read by GroupDO. */
	GROUPS: GroupStream;
	/** The project token you put in your SDK's `api_key`. Not a secret. */
	PROJECT_TOKEN?: string;
	/** The project's id: with `PROJECTS`, the one a request that names none acts on. */
	PROJECT_ID?: string;
	/**
	 * Several sites in one deployment (API.md §3.2): a JSON array, each entry
	 * `{"id", "token", "name"?, "timezone"?, "week_start"?}` and any of the
	 * person and recording switches below, by their lower-case names. Unset,
	 * the deployment has one project, `PROJECT_TOKEN`'s.
	 */
	PROJECTS?: string | readonly object[];
	/**
	 * The parked products this deployment offers (API.md §3.12): a
	 * comma-separated list of their names, or `all`. Unset, none: the loop
	 * alone — capture, persons and groups, product and web analytics, saved
	 * insights and dashboards, annotations, replay, error tracking, flags and
	 * experiments, insight alerts and destinations, MCP and Skills. A name that
	 * is no product is thrown on the first request.
	 */
	PRODUCTS?: string | readonly string[];
	/**
	 * The pre-aggregated table and the object that remembers how far the
	 * rollup job has got. Both optional: without them the deployment still
	 * ingests and still answers every dashboard, from raw events — the rollup
	 * makes a trend ~25x cheaper to read, it is not required to read one.
	 */
	ROLLUP?: { send(records: RollupRecord[]): Promise<void> };
	ROLLUP_CURSOR?: DurableObjectNamespace<RollupDO>;
	/**
	 * Session replay's summary rows (REPLAY.md §4). With `TABLES`, where the
	 * blocks go under `recordings/`, what hiding rows takes (`R2_CATALOG_TOKEN`
	 * and R2 SQL's settings), and `SESSION_RECORDING` set, the project
	 * records: only where a recording can be deleted and erased too. Without
	 * them, `/s/` tells SDKs to pause, and remote config says recording is off.
	 */
	RECORDINGS?: { send(records: RecordingRecord[]): Promise<void> };
	/**
	 * Recordings' console lines, which a recordings question searches
	 * (REPLAY.md §4). Without it, lines are counted and not kept.
	 */
	CONSOLE_LOGS?: { send(records: ConsoleLogRecord[]): Promise<void> };
	/** How long recordings are kept: 30d, 90d, 1y, 5y, true, or false for none. */
	SESSION_RECORDING?: string | boolean;
	/** Console lines in recordings: on unless false, as in PostHog. */
	SESSION_RECORDING_CONSOLE_LOGS?: string | boolean;
	/**
	 * Heatmaps' points (API.md §5.17). With `HEATMAPS_OPT_IN` set, posthog-js
	 * records heatmaps and the points are kept: only where they can be.
	 */
	HEATMAPS?: { send(records: HeatmapRecord[]): Promise<void> };
	/** PostHog's `heatmaps_opt_in`: off unless true. */
	HEATMAPS_OPT_IN?: string | boolean;
	/**
	 * Cookieless mode (API.md §5.46): the daily salts, and stateful mode's
	 * sessions and identifies. Without it, cookieless events are dropped and
	 * `/flags` evaluates the sentinel, as PostHog does with the mode off.
	 */
	COOKIELESS?: DurableObjectNamespace<CookielessDO>;
	/**
	 * Ingest's deduplicator (`@plovent/dedupe`): an event an earlier request
	 * already took is dropped before anything is made of it. Without it, a
	 * copy is stored, sent on and counted.
	 */
	DEDUPE?: DurableObjectNamespace<DedupeDO>;
	/** Which object a visitor's events are claimed in: a pool of `pool:<n>` a project (64 unset), or one each (`visitor`). */
	DEDUPE_OBJECTS?: string;
	/**
	 * Conversions from a server (`POST /v0/conversions`, API.md §5.61): each
	 * project's conversions taken in the last week, its email match and its
	 * settings and signing secrets, in objects of its own (`@plovent/dedupe`'s
	 * `ConversionsDO`). Without it, `/v0/conversions` says it is not set up.
	 */
	CONVERSIONS?: DurableObjectNamespace<ConversionsDO>;
	/**
	 * Forms (API.md §5.65): one object a project, `FormsDO`, its form
	 * definitions, their submissions sealed by ENCRYPTION_KEY, the counts that
	 * hold each sender to its rate, and the addresses confirmed for email.
	 * Without it, `/v0/forms` says it is not set up and no form takes any.
	 */
	FORMS?: DurableObjectNamespace<InstanceType<typeof PlacedFormsDO>>;
	/** `1`: each capture answer says where its time went, in `Server-Timing`. For measuring. */
	SERVER_TIMING?: string;
	/** `1`: a capture request sent with `X-Plovent-Dedupe: off` skips the deduplicator. For measuring only. */
	DEDUPE_BYPASS?: string;
	/**
	 * Capture's queue (ingest-queue.ts, ARCHITECTURE.md §2): each capture
	 * request's batch is sent here and answered once it is; this Worker
	 * consumes it and ingests them. Its shards, past 5,000 messages a second,
	 * are `INGEST_QUEUE_1`, `INGEST_QUEUE_2`…, each consumed as it is:
	 *
	 *   wrangler queues create <name>-ingest [--jurisdiction <JURISDICTION>]
	 *   wrangler queues create <name>-ingest-dlq [--jurisdiction <JURISDICTION>] \
	 *     --message-retention-period-secs 1209600
	 */
	INGEST_QUEUE: Queue<CaptureMessage>;
	/**
	 * Where a capture batch's exceptions go ahead of the rest (ingest-queue.ts,
	 * the urgent errors path's G4), consumed as the ingest queue is, in
	 * smaller batches waiting less. Unbound, they go with the rest:
	 *
	 *   wrangler queues create <name>-ingest-urgent [--jurisdiction <JURISDICTION>]
	 */
	INGEST_URGENT?: Queue<CaptureMessage>;
	/**
	 * Each project's exceptions counted into Workers Analytics Engine, for a
	 * Cloudflare Monitor to alert on should Plovent's own path stall (§5.22):
	 * optional, and unbound unless the deployment wants that backstop.
	 */
	ERROR_COUNTS?: AnalyticsEngineDataset;
	/**
	 * What each ingest queue batch stored, counted into Workers Analytics
	 * Engine by project, event, host, SDK, release, flag and variant
	 * (`@plovent/ingest`'s `product-metrics.ts`, API.md "Product metrics at
	 * Cloudflare"), for Cloudflare's Monitors and Custom Dashboards: optional.
	 */
	PRODUCT_METRICS?: AnalyticsEngineDataset;
	/**
	 * Where each page a site's own server served is counted (API.md §5.46):
	 * index the project, blobs its host, path and the visitor's country,
	 * double 1; agents' requests, search crawls and pages not found beside
	 * them, told apart by `blob4` (§5.49). Read back by
	 * `PAGE_TALLIES_DATASET`'s name, with `ACCOUNT_ANALYTICS_TOKEN`. Unbound,
	 * pages served are counted nowhere.
	 */
	PAGE_TALLIES?: AnalyticsEngineDataset;
	/** `PAGE_TALLIES`' dataset, by name, for the SQL API that reads it. */
	PAGE_TALLIES_DATASET?: string;
	/** `1`: the ingest lab's arms, named by `X-Plovent-Lab-Arm` (lab.ts). Never on a real deployment. */
	LAB_ARMS?: string;
	/** The ingest lab's buffer, for arms f and g (lab-buffer.ts). */
	LAB_BUFFER?: DurableObjectNamespace<LabBufferDO>;
	/** The ingest lab's K2 stream, for arm e (lab-k2.ts); its consumers; their subscription. */
	LAB_K2?: K2Producer;
	LAB_K2_CONSUMERS?: DurableObjectNamespace<LabK2ConsumerDO>;
	LAB_K2_ENDPOINT?: string;
	LAB_K2_SUBSCRIPTION?: string;
	LAB_K2_TOKEN?: string;
	/**
	 * Where the deployment's data is kept, in words, for the privacy notice
	 * (API.md §5.46): its bucket's location and its objects' jurisdiction,
	 * such as `the EU (R2 location hint eeur)`. Unset, the notice says it is
	 * not stated.
	 */
	DATA_LOCATION?: string;
	/**
	 * The jurisdiction every Durable Object is kept in, `eu`, `us` or
	 * `fedramp` (jurisdiction.ts): Cloudflare's guarantee that people, flags,
	 * tokens and saved things never leave it. Unset, none. Set it before the
	 * first deploy and never change it: changed, every object starts empty.
	 * Anything else fails every request.
	 */
	JURISDICTION?: string;
	/**
	 * Who runs the site, and how to reach them about their data, an email
	 * address or an http(s) URL, as the privacy notice names them (API.md
	 * §5.46): for every project whose entry in `PROJECTS` and whose settings
	 * (`privacy_controller`, `privacy_contact`) say nothing. Unset, the notice
	 * says `the site`, and its facts say what is missing.
	 */
	PRIVACY_CONTROLLER?: string;
	PRIVACY_CONTACT?: string;
	/** `off`: no agent writes flags or experiments anywhere here, whatever a project says (§5.45). */
	AGENT_WRITES?: string;
	/** How many days heatmaps' points are kept from the day they arrived: 90 unless set, PostHog's. */
	HEATMAPS_RETENTION_DAYS?: string | number;
	/**
	 * How many days each project's events, and what is made from them, are
	 * kept from the day they arrived, where its entry in `PROJECTS` says
	 * nothing (API.md §3.10): the daily job deletes them after. Unset, until
	 * they are deleted.
	 */
	EVENTS_RETENTION_DAYS?: string | number | boolean;
	/**
	 * The count table's stream: events per quarter hour, which reconciliation
	 * writes and mends (`packages/rollup/src/counts.ts`). Optional: without it,
	 * a count of events in a zone other than UTC, or by the hour, reads raw
	 * events.
	 */
	COUNTS?: CountsStream;
	/**
	 * The first-seen table's stream: each person's first event of each name,
	 * which reconciliation writes and mends (`packages/rollup/src/firsts.ts`).
	 * Optional: without it, a first-time question reads every event there is.
	 */
	FIRSTS?: FirstsStream;
	/**
	 * The revenue table's stream: each of the project's revenue events once,
	 * which reconciliation writes and mends (`packages/rollup/src/revenue.ts`).
	 * Optional: without it, a person's revenue reads every event there is
	 * (API.md §5.35).
	 */
	REVENUE_EVENTS?: RevenueStream;
	/** R2 SQL, where the rollup's aggregate runs. A read-only token is enough. */
	R2_SQL_ACCOUNT_ID?: string;
	R2_SQL_BUCKET?: string;
	R2_SQL_TOKEN?: string;
	/** How far back a first rollup run reaches. Default an hour; see `tick`. */
	ROLLUP_START_BEHIND_MS?: string | number;
	/**
	 * Enables the rollup admin paths. A secret of its own — never
	 * `PROJECT_TOKEN`, which ships in the page and grants only writing events.
	 * Unset, those paths 404.
	 *
	 *   wrangler secret put ROLLUP_ADMIN_TOKEN
	 */
	ROLLUP_ADMIN_TOKEN?: string;
	/**
	 * Runs the backfill job on the cron as well as reconciliation. Off by
	 * default: the rollup is built at ingest, and the job is only for events
	 * ingested before it existed. See `scheduled` below.
	 */
	ROLLUP_BACKFILL?: boolean | string;
	/** Fraction of settled cache hits to check against R2 SQL. Default 0. */
	QUERY_CACHE_VERIFY_FRACTION?: string | number;
	/**
	 * Switches on the API (`/v0`, see API.md): every scope, and the token
	 * that issues the rest. A secret of its own. Unset, `/v0` says it is off.
	 * Break-glass only (API.md §3.2): it issues scoped tokens, and the auth
	 * Worker refuses it.
	 *
	 *   wrangler secret put ADMIN_TOKEN
	 */
	ADMIN_TOKEN?: string;
	/**
	 * What signs a change request's request state at `/v0/mcp` (API.md
	 * §5.45), a secret of its own: `ADMIN_TOKEN` until it is set.
	 *
	 *   openssl rand -base64 32 | wrangler secret put MCP_STATE_SECRET
	 */
	MCP_STATE_SECRET?: string;
	/**
	 * Tool calls to `/v0/mcp`, counted per token: the MCP spec asks a server to
	 * rate limit them. Without it, the API's hourly budget still limits what
	 * they read.
	 */
	MCP_RATE?: RateLimit;
	/**
	 * Capture, flags and replay's rate limits (API.md §3.10), per project in
	 * each location and per client address, counted in the binding's own
	 * limit, a unit of 100 requests a minute (`@plovent/edge`'s `limits.ts`).
	 * Without it, none.
	 */
	INGEST_RATE?: RateLimitBinding;
	/** Requests a minute a project takes in one location, where its entry says nothing: 12,000 unless set; false for none. */
	INGEST_RATE_LIMIT?: string | number | boolean;
	/** Requests a minute one client address may send a project in one location: 1,200 unless set; false for none. */
	INGEST_CLIENT_RATE_LIMIT?: string | number | boolean;
	/**
	 * What capture does with a bot's events where a project's entry says
	 * nothing (API.md §4.9): `drop` unless set, `mark`, or `off` (false).
	 */
	BOT_FILTER?: string | boolean;
	/**
	 * Share links' rates (API.md §5.47), counted on `INGEST_RATE` under keys
	 * of their own: views a minute of one link in each location, 1,200 unless
	 * set, and from one client address, 120; false for none. Without the
	 * binding, none is held, and the links' hourly budget alone holds what
	 * they read.
	 */
	SHARE_RATE_LIMIT?: string | number | boolean;
	SHARE_CLIENT_RATE_LIMIT?: string | number | boolean;
	/** What one share link's questions may read an hour, in bytes: a token's hour unless set (§5.47). */
	SHARE_HOURLY_BYTES?: string | number;
	/**
	 * Each project's usage (API.md §3.10, §5.22): its days' stored events,
	 * which its daily quota is held to, and its hours' source map fetches.
	 * Without it, no quota is held and fetches have no budget.
	 */
	USAGE?: DurableObjectNamespace<UsageDO>;
	/** Events a project takes a UTC day, where its entry says nothing: else three times its budget's daily share; false for none. */
	DAILY_EVENT_QUOTA?: string | number | boolean;
	/** What a project's events may cost a month in US dollars, where its entry says nothing: 100 unless set; false for none. */
	MONTHLY_BUDGET?: string | number | boolean;
	/** Source map fetches a project may make an hour: 100 unless set; false for no budget. */
	SOURCE_MAP_FETCHES_PER_HOUR?: string | number | boolean;
	/** Bytes they may read an hour: 250 MB unless set; false for no budget. */
	SOURCE_MAP_BYTES_PER_HOUR?: string | number | boolean;
	/**
	 * Origins a browser-based MCP client may call `/v0/mcp` from, besides this
	 * Worker's own: comma-separated. Clients that are not pages send none.
	 */
	MCP_ORIGINS?: string;
	/**
	 * OAuth at `/v0/mcp`, beside API tokens: the auth Worker (`apps/auth`), its
	 * issuer, and this endpoint's canonical URL, which every token it issues
	 * names as its audience. All three, or OAuth is off.
	 */
	AUTH?: Fetcher;
	AUTH_ISSUER?: string;
	MCP_RESOURCE?: string;
	/** The tokens `ADMIN_TOKEN` issues, hashed. Without it, only `ADMIN_TOKEN` works. */
	TOKENS?: DurableObjectNamespace<TokenDO>;
	/**
	 * Feature flags (FLAGS.md): one object per project. Without it, `/flags`
	 * answers that there are none and `/v0/flags` says flags are not set up.
	 */
	FLAGS?: DurableObjectNamespace<FlagsDO>;
	/**
	 * Error tracking (API.md §5.22): one object per project, its issues and
	 * rules. Without it, exceptions are stored as sent.
	 */
	ISSUES?: DurableObjectNamespace<IssuesDO>;
	/**
	 * Issues' AI diagnoses (API.md §5.22): one instance an alert of the site's
	 * own code, or a person's ask, through the `AI` binding (and AI Gateway
	 * where the project asks it). Without it, none is written.
	 */
	ISSUE_DIAGNOSES?: Workflow<DiagnosisParams>;
	/**
	 * The weekly findings digest (API.md §5.58): one instance a project and
	 * week, started Monday at `FINDINGS_HOUR` UTC. Without it, digests are
	 * only computed when asked (`POST /v0/findings`).
	 */
	FINDINGS_DIGESTS?: Workflow<FindingsParams>;
	/**
	 * Symbol sets' files (API.md §5.22): source maps posthog-cli uploads, and
	 * those fetched from scripts' URLs, under `symbolsets/`. Without it, maps
	 * are still fetched, but not kept, and nothing can be uploaded.
	 */
	SYMBOL_SETS?: R2Bucket;
	/**
	 * Browser Run (API.md §5.52): a proposed slot variant's page rendered
	 * against its control, for its gates. Without it, they warn.
	 */
	BROWSER?: BrowserWorker;
	/** A proposed slot variant's screenshots, under `slots/<project>/` (§5.52). */
	SCREENSHOTS?: R2Bucket;
	/** A slot variant's images, under `assets/<project>/` (§5.52): immutable, by their hash. */
	SLOT_ASSETS?: R2Bucket;
	/**
	 * A proposed slot variant's render, apart from its request (§5.52): one
	 * instance a proposal. Without it, the render warns and none is made.
	 */
	SLOT_RENDERS?: Workflow<SlotRenderParams>;
	/** The project's time zone, for flags' dates without an offset; UTC when unset. */
	PROJECT_TIMEZONE?: string;
	/** How often, in hours, flags' tallies are made again; 24 unless set, 0 never. */
	TALLY_RENEW_HOURS?: string | number;
	/** The day weeks start on: `sunday`, PostHog's default, or `monday`. */
	WEEK_START?: string;
	/**
	 * The daily job's secret, for taking erasures and reporting them back on
	 * `/_plovent/erase/claim`, `/ids` and `/done`, and for reporting the hours
	 * its copy repair rewrote on `/_plovent/copies`. Erasing is the API's, with
	 * `person:write` (API.md §7.4). Unset, those paths are 404.
	 *
	 *   wrangler secret put ERASURE_TOKEN
	 */
	ERASURE_TOKEN?: string;
	/**
	 * The erasures owed to the tables, which `scripts/erase.py --queue` drains
	 * in a daily batch. Without it an erasure still wipes the person's objects,
	 * and the tables are left to whoever runs the script by hand.
	 */
	ERASURE_QUEUE?: DurableObjectNamespace<ErasureDO>;
	/**
	 * The daily job, as a Container: the queued erasures, then the rollup's
	 * settled days compacted — see `daily-job.ts`. Started every day at
	 * `DAILY_JOB_HOUR` UTC, or now with `POST /v0/erasures/run`. It
	 * needs a catalog token that can write, and this Worker's own address to
	 * report erasures back through:
	 *
	 *   wrangler secret put R2_CATALOG_TOKEN
	 */
	DAILY_JOB?: DurableObjectNamespace<DailyJob>;
	R2_CATALOG_TOKEN?: string;
	/**
	 * The bucket the tables live in — `R2_SQL_BUCKET`'s. With it and
	 * `R2_CATALOG_TOKEN`, an erasure also hides the person from every query at
	 * once, with an equality delete in each table, rather than when the daily
	 * job rewrites the files; see `hide.ts` in `@plovent/person`.
	 */
	TABLES?: R2Bucket;
	/**
	 * The daily backup's bucket (docs/recovery.md §6), a second bucket, never
	 * `TABLES`': after the daily job, every object of the tables and of the
	 * activity record's archive is copied there under its own key, a copy made
	 * again once it is six days old (`backup.ts`). Its lifecycle rule
	 * deletes each `BACKUP_RETENTION_DAYS` after it was written, which keeps an
	 * erased person's rows out of it within the month.
	 * Made with its rule by `pnpm provision --backup`. Without it, no backup.
	 */
	BACKUP?: R2Bucket;
	/** How many days a copy lasts, as the backup bucket's lifecycle rule says: 21 unless set, and at most 21. */
	BACKUP_RETENTION_DAYS?: string | number;
	/**
	 * How many days a batch the ingest queue gave up on is kept in `TABLES`
	 * to be sent again (dead-letters.ts): 28 unless set, a whole number from
	 * 1 to 90. It holds visitors' events, IP addresses and user agents.
	 */
	DEAD_LETTER_DAYS?: string | number;
	/**
	 * A test deployment's switch, never a live one's: "1" takes the country a
	 * request names in `x-plovent-test-country` as where Cloudflare placed it
	 * (`testPlaced`, API.md §5.46), to see consent and counting as a visitor
	 * elsewhere would. Unset, the header is ignored.
	 */
	PLOVENT_TEST_COUNTRY_HEADER?: string | number;
	/**
	 * Where `POST /v0/exports` writes each query's rows, under `exports/`, a
	 * day each: the hourly cron deletes them after. Without it, 404.
	 */
	EXPORTS?: R2Bucket;
	PUBLIC_URL?: string;
	/**
	 * Destinations (API.md §5.25): one object per project, their health,
	 * masking, logs and metrics; the queue ingest puts each matched event on,
	 * which this Worker consumes; and the key their secret inputs are sealed
	 * with, 32 random bytes in base64. All three, or hog functions are off:
	 *
	 *   wrangler queues create <the queue wrangler.jsonc names>
	 *   openssl rand -base64 32 | wrangler secret put ENCRYPTION_KEY
	 */
	DESTINATIONS?: DurableObjectNamespace<DestinationsDO>;
	/**
	 * Also a shard's notices its alarm sends (`IssueNoticeMessage`), handed on
	 * by its consumer. What the consumer gives up on, Queues moves to its
	 * dead-letter queue, which this Worker consumes too and keeps in `TABLES`
	 * to be queued again (destination-dead-letters.ts):
	 *
	 *   wrangler queues create <name>-destinations-dlq [--jurisdiction <JURISDICTION>] \
	 *     --message-retention-period-secs 1209600
	 */
	DESTINATIONS_QUEUE?: Queue<
		DestinationMessage | IssueNoticeMessage | CloudflareReadJob | typeof REHIDE_MESSAGE
	>;
	ENCRYPTION_KEY?: string;
	/**
	 * Email destinations (API.md §5.25), through Cloudflare's Email Service:
	 * `EMAIL`, a `send_email` binding, and `EMAIL_FROM`, the address they
	 * send from, on a domain onboarded to Email Sending (`wrangler email
	 * sending enable <domain>`). Both, or email is off. See `email.ts`.
	 */
	EMAIL?: EmailEnv["EMAIL"];
	EMAIL_FROM?: string;
	/**
	 * Batch exports (API.md §5.26): one object per project, its exports, runs,
	 * backfills, logs and integrations, its alarm the schedule; and the
	 * Workflow that runs each run, staging its rows in `TABLES`, reading them
	 * through R2 SQL's settings above. Their credentials are sealed with
	 * `ENCRYPTION_KEY`.
	 */
	BATCH_EXPORTS?: DurableObjectNamespace<BatchExportsDO>;
	BATCH_EXPORT_RUNS?: Workflow<{ project: string; exportId: string; runId: string }>;
	/**
	 * Imports (API.md §5.27): one object per project, its sources, the
	 * tables it syncs, their jobs and logs, its alarm the schedules; and the
	 * Workflow that runs each sync, writing Iceberg tables in the `warehouse`
	 * namespace of `TABLES`' catalog with `R2_CATALOG_TOKEN`. Sources'
	 * secrets are sealed with `ENCRYPTION_KEY`.
	 */
	WAREHOUSE?: DurableObjectNamespace<WarehouseDO>;
	WAREHOUSE_SYNCS?: Workflow<SyncParams>;
	/**
	 * Ad accounts (API.md §5.64): one object a project, its accounts, their
	 * sealed credentials and runs, its alarm their daily reads, each a
	 * Workflow instance of AD_READS. Without them, `/v0/ad_accounts` says
	 * it is not set up. The loop's: never parked.
	 */
	ADS?: DurableObjectNamespace<AdsDO>;
	AD_READS?: Workflow<AdReadParams>;
	/**
	 * Views (API.md §5.37) live in the imports object above. Materializing
	 * one needs this Workflow, which runs each run of views, reading R2 SQL
	 * and writing Iceberg tables in the `models` namespace of `TABLES`'
	 * catalog with `R2_CATALOG_TOKEN`; and holds the project's scheduled runs
	 * to MODELING_DAILY_BYTES a UTC day, 100 GB unless set.
	 */
	MODEL_RUNS?: Workflow<ModelRunParams>;
	MODELING_DAILY_BYTES?: string;
	/**
	 * Revenue analytics' exchange rates (API.md §5.35) come from Open
	 * Exchange Rates with this key, PostHog's source, and from the European
	 * Central Bank without it. Kept fresh by the imports object, in the
	 * catalog's `warehouse` namespace:
	 *
	 *   wrangler secret put OPEN_EXCHANGE_RATES_APP_ID
	 */
	OPEN_EXCHANGE_RATES_APP_ID?: string;
	/**
	 * Saved insights and dashboards (API.md §5.28): one object per project,
	 * its insights, dashboards, tiles and texts, written together, as
	 * PostHog's are, and its alerts (`ALERT_CHECKS`, below), annotations,
	 * notebooks and recording playlists (§5.30 to §5.32). Their answers are
	 * asked as `/v0/query`'s, through R2 SQL and the query cache above.
	 * Without it, each of them says it is not configured.
	 */
	LIBRARY?: DurableObjectNamespace<LibraryDO>;
	/**
	 * Insight alerts (API.md §5.29), kept in `LIBRARY`, whose alarm is their
	 * schedule: each check a Workflow instance, asking its insight's question
	 * through R2 SQL as the project, and telling the project's internal
	 * destinations through `DESTINATIONS_QUEUE`. Without it, alerts are kept
	 * and never checked, and `GET /v0` says `alerts: false`.
	 */
	ALERT_CHECKS?: Workflow<AlertCheckParams>;
	/** The most alerts a project keeps: 200 unless set. */
	ALERTS_MAX?: string | number;
	/** The most enabled real-time alerts a project keeps, each checked every 2 minutes: 10 unless set. */
	REAL_TIME_ALERTS_MAX?: string | number;
	/**
	 * The most a project's alert checks read a UTC day, every kind's, in
	 * bytes: 100 GB unless set. A check over what is left errs, and is due
	 * again as scheduled (API.md §5.29).
	 */
	ALERTS_DAILY_BYTES?: string | number;
	/**
	 * Insight and dashboard subscriptions (API.md §5.40), kept in `LIBRARY`,
	 * whose alarm is their schedule too: each delivery a Workflow instance,
	 * asking its insights' questions through R2 SQL as the project and
	 * handing the answers to the project's internal destinations as
	 * `$subscription_delivered`. Without it, subscriptions are kept and never
	 * sent, and `GET /v0` says `subscriptions: false`.
	 */
	SUBSCRIPTION_DELIVERIES?: Workflow<SubscriptionDeliveryParams>;
	/** The most subscriptions a project keeps, paused ones among them: 200 unless set. */
	SUBSCRIPTIONS_MAX?: string | number;
	/**
	 * Saved experiments' day-by-day points (API.md §5.39), kept in `FLAGS`,
	 * whose alarm starts each due experiment-day as a Workflow instance; and
	 * each backfill. Without it, no point is asked, and `GET /v0` says
	 * `experiment_points: false`.
	 */
	EXPERIMENT_POINTS?: Workflow<PointParams>;
	/** The most a project's points read in a UTC day, in bytes: 100 GB unless set. */
	EXPERIMENT_DAILY_BYTES?: string | number;
	/** The UTC hour the daily job runs. Default 3. */
	DAILY_JOB_HOUR?: string | number;
	/**
	 * The deployment's heartbeats, for its health check (API.md §4.8): one
	 * object. Without it, the check still reads the daily job, erasures and
	 * Pipelines' drops, and nothing says a cron or an alarm has stopped.
	 */
	HEALTH?: DurableObjectNamespace<HealthDO>;
	/**
	 * A Cloudflare API token holding Account Analytics Read on the account
	 * `R2_SQL_ACCOUNT_ID` names: the health check reads the rows Pipelines
	 * dropped with it (API.md §4.8). Without it, they go unread. With
	 * Analytics Read on the zones projects name in `cloudflare_zones` too,
	 * `web_ai_bots` reads AI bots' requests of them (§5.49).
	 *
	 *   wrangler secret put ACCOUNT_ANALYTICS_TOKEN
	 */
	ACCOUNT_ANALYTICS_TOKEN?: string;
	/** Which version of the Worker this is: `GET /v0/health` says, and the deploy script checks. */
	CF_VERSION_METADATA?: WorkerVersionMetadata;
	/** Person reads in flight per batch. Default 32; see `IngestDeps`. */
	LOOKUP_CONCURRENCY?: string | number;
	/** PostHog's per-project person switches; see `wrangler.jsonc`. */
	FLAG_CALLED_PERSONLESS?: boolean | string;
	PERSON_PROCESSING_OPT_OUT?: boolean | string;
	PERSON_LAST_SEEN_AT_ENABLED?: boolean | string;
	/** PostHog's `capture_dead_clicks`: posthog-js's `$dead_click` events, where a site has not said. */
	CAPTURE_DEAD_CLICKS?: boolean | string;
	/**
	 * AI evaluations (API.md §5.43), kept in `FLAGS`: each generation an
	 * evaluation samples at ingest is queued here and judged by this Worker's
	 * consumer, its `$ai_evaluation` ingested as an SDK's event would be. With
	 * `AI` or `ENCRYPTION_KEY`, or evaluations are off. Made once:
	 *
	 *   wrangler queues create <the queue wrangler.jsonc names>
	 */
	EVALUATIONS_QUEUE?: Queue<EvaluationRunMessage>;
	/**
	 * Workers AI: the judges that need no key, the default
	 * `@cf/google/gemma-4-26b-a4b-it` among them, and Clef for sentiment,
	 * billed to this account. Provider keys are sealed with `ENCRYPTION_KEY`.
	 */
	AI?: AiBinding;
	/**
	 * Cloudflare AI Gateway's name: every judge's call goes through it, for
	 * its logs, rate limits, retries and spend limits, payloads not logged.
	 * An authenticated gateway's token is a secret of its own:
	 *
	 *   wrangler secret put AI_GATEWAY_TOKEN
	 */
	AI_GATEWAY?: string;
	AI_GATEWAY_TOKEN?: string;
	/** The judged runs a project may make a UTC day: 10,000 unless set. */
	EVALUATION_DAILY_RUNS?: string | number;
	/**
	 * Trace and session targets (§5.43): each unit a Workflow instance that
	 * waits for it to settle, then judges it whole. Without it, those
	 * evaluations match and are dropped.
	 */
	EVALUATION_UNITS?: Workflow<UnitParams>;
	/**
	 * Evaluations' backfills (§5.43): each a Workflow instance walking its
	 * window a page a minute. Without it, a backfill can be estimated but not
	 * started.
	 */
	EVALUATION_BACKFILLS?: Workflow<EvaluationBackfillParams>;
}

/** The key destinations' secret inputs are sealed with, read once an isolate; null without it. */
let box: { key: string; box: Promise<SecretBox> } | undefined;

async function boxOf(env: Pick<Env, "ENCRYPTION_KEY">): Promise<SecretBox | null> {
	const key = env.ENCRYPTION_KEY;
	if (!key) return null;
	if (box?.key !== key) box = { key, box: secretBox(key) };
	return box.box;
}

/** Events a destination captured, as a batch an SDK would send them in. */
function capturedPayload(token: string, events: readonly CapturedEvent[]) {
	return {
		token,
		events: events.map((event) => ({
			event: event.event,
			distinct_id: event.distinct_id,
			properties: event.properties,
			timestamp: event.timestamp,
		})),
		sent_at: null,
		bytes: JSON.stringify(events).length,
	};
}

type Definitions = (project: string, now: number) => ReturnType<typeof definitionsOf>;

/**
 * What ingest needs outside a request: the ingest queue's consumer, an
 * object's alarm (lab.ts). As a request has it, less what only a request
 * says: its location (a handed-off batch brings its own) and its limits.
 */
export function ingestOptionsOf(env: Env, ctx: ExecutionContext, calls?: Calls): EdgeOptions {
	const { FLAGS } = env;
	// Read once a project for the whole invocation: a consumer batch's
	// messages, ingested at once, each read them twice (cookieless mode,
	// source map hosts), which overloaded the project's object at scale.
	const read = new Map<string, ReturnType<typeof definitionsOf>>();
	const definitions = FLAGS
		? (project: string, now: number) => {
				let one = read.get(project);
				if (!one) {
					one = definitionsOf(objectFlagStore(FLAGS, project), project, now, cacheOf(env));
					read.set(project, one);
					one.catch(() => read.delete(project));
				}
				return one;
			}
		: undefined;
	return {
		deps: ingestDepsOf(env, ctx, definitions, exceptionsOf(env), undefined, calls),
		...cookielessOf(env, ctx, definitions),
	};
}

/**
 * What the ingest queue's consumer ingests with: ingest's outside a request,
 * its deduplicator answering `held` for an event another message is still
 * storing, so this one is tried again rather than stored twice.
 */
function consumerOptionsOf(env: Env, ctx: ExecutionContext): EdgeOptions {
	// A batch's messages share one invocation's subrequests: its persons, its
	// deduplicator and its groups stop asking with `CALLS_KEPT` of them left.
	const options = ingestOptionsOf(env, ctx, {
		allowance: new Allowance(SUBREQUESTS),
		keep: CALLS_KEPT,
	});
	const { DEDUPE, ERASURE_QUEUE, INGEST_RATE } = env;
	return {
		...options,
		// What an address's events carry of their persons is counted where it is known, here.
		...(INGEST_RATE ? { limits: rateLimitsOf(env, INGEST_RATE) } : {}),
		deps: {
			...options.deps,
			...(DEDUPE
				? {
						dedupe: objectDeduplicator(DEDUPE, {
							objects: dedupeObjectsOf(env.DEDUPE_OBJECTS),
							late: "held",
						}),
					}
				: {}),
			// A person erased while their batch waited here: its events of theirs dropped. Asked
			// as this invocation's own: the marks are the isolate's, a read of them under way is not.
			...(ERASURE_QUEUE ? { erased: erasedGateOf(ERASURE_QUEUE).forInvocation() } : {}),
		},
	};
}

/** The erased ids' marks an isolate holds (`ErasedGate`), read from the erasure queue's object. */
const erasedGates = new WeakMap<DurableObjectNamespace<ErasureDO>, ErasedGate>();

function erasedGateOf(namespace: DurableObjectNamespace<ErasureDO>): ErasedGate {
	let gate = erasedGates.get(namespace);
	if (!gate) {
		gate = new ErasedGate(() => namespace.get(namespace.idFromName(ERASURE_QUEUE_NAME)));
		erasedGates.set(namespace, gate);
	}
	return gate;
}

/**
 * Where a dead batch is kept and said (dead-letters.ts): the bucket, its
 * project by its token, the project's flags object for the warning. Null
 * without the bucket.
 */
function burialOf(env: Env, options: EdgeOptions): Burial | null {
	if (!env.TABLES) return null;
	const { FLAGS, ERASURE_QUEUE } = env;
	return {
		store: deadStoreOf(env.TABLES),
		projectOf: async (token) => (await options.deps.tenants.byToken(token))?.project_id ?? null,
		// One sent again that comes, or dies again, past its days is neither stored nor kept (§4.8).
		days: deadLetterDaysAtLeast(env.DEAD_LETTER_DAYS),
		// A batch that dies after its person's erasure is kept without their events (§7.4).
		...(ERASURE_QUEUE
			? {
					erased: (project, distinctIds) =>
						erasedGateOf(ERASURE_QUEUE).erasedAt(
							{ project_id: project } as Parameters<ErasedGate["erasedAt"]>[0],
							distinctIds,
						),
				}
			: {}),
		...(FLAGS
			? {
					warn: async (project, warnings) => {
						await objectFlagStore(FLAGS, project).recordIngestionWarnings(warnings, Date.now());
					},
				}
			: {}),
	};
}

/**
 * Where a message the destinations queue gave up on is kept
 * (destination-dead-letters.ts): the bucket, which holds a big invocation's
 * event too. Null without the bucket.
 */
function destinationBurialOf(env: Env): DestinationBurial | null {
	const { TABLES, ERASURE_QUEUE } = env;
	if (!TABLES) return null;
	return {
		store: destinationDeadStoreOf(TABLES),
		spills: spillsOf(TABLES),
		days: deadLetterDaysAtLeast(env.DEAD_LETTER_DAYS),
		// One that dies after its person's erasure is not kept (§7.4).
		...(ERASURE_QUEUE
			? {
					erased: (project, distinctIds) =>
						erasedGateOf(ERASURE_QUEUE).erasedAt(
							{ project_id: project } as Parameters<ErasedGate["erasedAt"]>[0],
							distinctIds,
						),
				}
			: {}),
	};
}

/**
 * What ingesting a batch takes: the tenant from vars, people's and groups'
 * objects, flags' group types and realtime cohorts, destinations, and the
 * streams events and what is derived from them go to.
 */
function ingestDepsOf(
	env: Env,
	ctx: ExecutionContext,
	definitions: Definitions | undefined,
	errorTracking: ReturnType<typeof exceptionsOf>,
	cf: IncomingRequestCfProperties | undefined,
	calls?: Calls,
): IngestDeps {
	const { FLAGS, DESTINATIONS_QUEUE, DESTINATIONS, TABLES } = env;
	const quotas = quotasOf(env);
	return {
		// Each project with what is left of its day's quota, where its usage is kept (API.md §3.10).
		tenants: quotas ? quotas.tenants(projectsOf(env), (p) => ctx.waitUntil(p)) : projectsOf(env),
		people: new DOPersonResolver({
			namespace: env.PERSON,
			waitUntil: (promise) => ctx.waitUntil(promise),
			...(env.LOOKUP_CONCURRENCY === undefined
				? {}
				: { lookup_concurrency: Number(env.LOOKUP_CONCURRENCY) }),
			// Colo-local, free, and survives isolate churn. The layer that
			// keeps most events off the Durable Object entirely.
			cache: cacheOf(env),
			...(calls ? { calls } : {}),
		}),
		// The invocation's subrequests, where it counts them: the queue's consumer (§3.10).
		...(calls ? { calls } : {}),
		...(env.DEDUPE
			? {
					dedupe: objectDeduplicator(env.DEDUPE, {
						objects: dedupeObjectsOf(env.DEDUPE_OBJECTS),
					}),
				}
			: {}),
		// A cell per group in its project's pools, and no cache: a group is
		// written by `$groupidentify` and never read on the hot path.
		groups: new GroupLayer({ objects: (project, id) => groupCell(env.GROUP, project, id) }),
		// Each group type events name gets its index there, for group flags; and
		// what is stored is counted for the realtime cohorts flags name.
		...(FLAGS && definitions
			? {
					groupTypes: groupTypeRegistry(
						(project) => objectFlagStore(FLAGS, project),
						(promise) => ctx.waitUntil(promise),
					),
					tallies: tallyCounter(
						definitions,
						(project, personId, deltas) => observeTallies(env.PERSON, project, personId, deltas),
						(promise) => ctx.waitUntil(promise),
					),
				}
			: {}),
		// And matched to the project's destinations, each match queued.
		...(definitions && DESTINATIONS_QUEUE && DESTINATIONS
			? {
					destinations: destinationDispatcher({
						definitions,
						send: async (messages) => {
							await DESTINATIONS_QUEUE.sendBatch(messages.map((body) => ({ body })));
						},
						...(TABLES
							? {
									spill: async (key: string, body: string) => {
										await TABLES.put(key, body);
									},
								}
							: {}),
						waitUntil: (promise) => ctx.waitUntil(promise),
						project: (project) => ({
							name: projectsOf(env).byId(project)?.name ?? project,
							siteUrl: (env.PUBLIC_URL ?? "").replace(/\/+$/, ""),
						}),
					}),
				}
			: {}),
		// And the emails identified people set, kept for conversions' email match where a project has it on (§5.61).
		...matchesOf(env, ctx),
		// And sampled for the project's AI evaluations, each match queued (§5.43).
		...(definitions && env.EVALUATIONS_QUEUE
			? {
					evaluations: evaluationDispatcher({
						definitions,
						send: async (messages) => {
							await env.EVALUATIONS_QUEUE?.sendBatch(messages.map((body) => ({ body })));
						},
						...(TABLES
							? {
									spill: async (key: string, body: string) => {
										await TABLES.put(key, body);
									},
								}
							: {}),
						waitUntil: (promise) => ctx.waitUntil(promise),
					}),
				}
			: {}),
		sink: new PipelinesSink({ stream: env.STREAM }),
		// Built from the batch this request is already holding and sent
		// beside the events, not after them. Absent binding, absent rollup:
		// dashboards then read raw events, which is slower and correct.
		...(env.ROLLUP ? { rollup: new PipelinesRollupSink({ stream: env.ROLLUP }) } : {}),
		...(env.HEATMAPS ? { heatmaps: new PipelinesHeatmapSink(env.HEATMAPS) } : {}),
		// Ingest's own ingestion warnings (a heatmap's points left out, §5.17), kept in the
		// project's flags object as a person's are (§4.7), off the response path.
		...(FLAGS
			? {
					warn: (project, warnings) =>
						ctx.waitUntil(
							objectFlagStore(FLAGS, project)
								.recordIngestionWarnings(warnings, Date.now())
								.catch((error: unknown) =>
									console.error(
										"ingest warnings unrecorded",
										error instanceof Error ? error.message : "error",
									),
								),
						),
				}
			: {}),
		...(errorTracking ? { exceptions: errorTracking } : {}),
		// An issue made, reopened or spiking, told to the project's internal
		// destinations as it happens (API.md §5.22), off the response path.
		...issueEventsOf(env, ctx),
		// The rollup send runs here rather than before the response: it is
		// derived data, and paying for it twice on every ingest was measured
		// at 0.4–1.4 s.
		waitUntil: (promise) => ctx.waitUntil(promise),
		...(env.LOOKUP_CONCURRENCY === undefined
			? {}
			: { lookup_concurrency: Number(env.LOOKUP_CONCURRENCY) }),
		// What each batch stored, counted toward its project's day; nothing where nothing is kept.
		meter: quotas ? quotas.meter((p) => ctx.waitUntil(p)) : new NoopMeter(),
		clock: systemClock,
		// Geo comes from the request Cloudflare already resolved. No
		// third-party enrichment, no extra hop, nothing leaves the account.
		geo: {
			country: (cf?.country as string | undefined) ?? null,
			region: (cf?.region as string | undefined) ?? null,
			city: (cf?.city as string | undefined) ?? null,
		},
	};
}

/** Days heatmaps' points are kept from the day they arrived, unless `HEATMAPS_RETENTION_DAYS` says: PostHog's. */
const HEATMAPS_RETENTION_DAYS = 90;

/**
 * What a project's privacy notice says of the deployment (API.md §5.46):
 * its replay, where recordings can be erased; its heatmaps, where their
 * table is bound, and their days; its dead clicks; cookieless counting,
 * where its object is bound; log records' days; its events' days, as the
 * daily job deletes them (§3.10); `DATA_LOCATION`; and who runs the site and
 * how to reach them, from its entry in `PROJECTS` or `PRIVACY_CONTROLLER` and
 * `PRIVACY_CONTACT`.
 */
function privacyFactsOf(env: Env, project: string, records: boolean): PrivacyFacts {
	const entry = projectsOf(env).byId(project);
	const settings = entry?.settings ?? {};
	return {
		controller: entry?.privacy?.controller ?? null,
		contact: entry?.privacy?.contact ?? null,
		recordings: records && settings.session_recording ? settings.session_recording : null,
		heatmaps: settings.heatmaps_opt_in === true && env.HEATMAPS !== undefined,
		dead_clicks: settings.capture_dead_clicks === true,
		cookieless: env.COOKIELESS !== undefined,
		// Counted by the site's Worker into PAGE_TALLIES, or read of Cloudflare for the hosts named.
		pages_served:
			env.PAGE_TALLIES !== undefined ||
			(Boolean(env.ACCOUNT_ANALYTICS_TOKEN) && (entry?.cloudflare_hosts ?? []).length > 0),
		events_retention_days: entry?.events_retention_days ?? null,
		heatmaps_retention_days: daysOf(env.HEATMAPS_RETENTION_DAYS, HEATMAPS_RETENTION_DAYS),
		// What stretches an erasure past the tables' eight days: the daily backup's copies, where
		// it keeps one, and what the ingest queue holds of an event not stored yet (§7.4, §4.8).
		backup_retention_days: env.BACKUP ? backupDaysFor(env.BACKUP_RETENTION_DAYS) : null,
		// And how long a salted hash of an erased person's ids is kept, to undo a restore by.
		tombstone_days: env.ERASURE_QUEUE ? tombstoneDaysOf(env) : null,
		unstored_days: env.INGEST_QUEUE
			? inQueueMs(deadLetterDaysAtLeast(env.DEAD_LETTER_DAYS)) / 86_400_000
			: null,
		// And what the destinations queue holds of an event not sent on yet: as long, its
		// queues made as the ingest queue's are (destination-dead-letters.ts).
		undelivered_days: env.DESTINATIONS_QUEUE
			? inQueueMs(deadLetterDaysAtLeast(env.DEAD_LETTER_DAYS)) / 86_400_000
			: null,
		location: env.DATA_LOCATION?.trim() || null,
	};
}

/**
 * Days a done erasure's tombstones are kept (`tombstoneDays`): the tables'
 * week of snapshots and a day, and where the deployment keeps the daily
 * backup, its copies' days and R2's day besides. 8, or 30 with a backup of 21.
 */
function tombstoneDaysOf(env: Pick<Env, "BACKUP" | "BACKUP_RETENTION_DAYS">): number {
	return tombstoneDays(env.BACKUP ? backupDaysFor(env.BACKUP_RETENTION_DAYS) : null);
}

/** `BACKUP_RETENTION_DAYS` for the notice: the most it may be where it is refused, as its bucket's rule may be. */
function backupDaysFor(value: unknown): number {
	try {
		return backupRetentionDays(value);
	} catch {
		return MAX_BACKUP_RETENTION_DAYS;
	}
}

/**
 * Cookieless mode (API.md §5.46), where `COOKIELESS` is bound: its salts and
 * state in that object, each project's mode from its settings — stateful
 * where it has none, or no flags object to keep them in — its time zone,
 * and its ingestion warnings to its flags object, off the response path.
 */
function cookielessOf(
	env: Env,
	ctx: ExecutionContext,
	definitions: Definitions | undefined,
): { cookieless?: CookielessOptions } {
	const { COOKIELESS, FLAGS } = env;
	if (!COOKIELESS) return {};
	return {
		cookieless: {
			store: objectCookielessStore(COOKIELESS),
			mode: async (project) =>
				definitions
					? ((await definitions(project, Date.now())).cookielessMode ?? DEFAULT_COOKIELESS_MODE)
					: DEFAULT_COOKIELESS_MODE,
			timezone: (project) => projectZone(varsOf(env, project)),
			// Where its visitors are asked, and how each is counted before an answer, as the project
			// set them (§5.46).
			policy: async (project) =>
				definitions
					? cookielessPolicyOf(await definitions(project, Date.now()))
					: DEFAULT_COOKIELESS_POLICY,
			...(FLAGS
				? {
						warn: (project, warnings) =>
							ctx.waitUntil(
								objectFlagStore(FLAGS, project)
									.recordIngestionWarnings(warnings, Date.now())
									.catch((error: unknown) =>
										console.error(
											"cookieless warnings unrecorded",
											error instanceof Error ? error.message : "error",
										),
									),
							),
					}
				: {}),
		},
	};
}

const worker = {
	async fetch(request: Request, deployed: Env, ctx: ExecutionContext): Promise<Response> {
		// Which version answers, for a deploy's checks before one takes traffic (§4.8).
		const version = versionAnswer(request, deployed.CF_VERSION_METADATA);
		if (version) return version;
		// A parked product's own bindings out, whatever is bound (API.md §3.12).
		const env = offeredEnv(placedEnv(deployed));
		const products = productsFor(env);
		// The ingest lab's arm g: a visitor's WebSocket (lab-buffer.ts).
		const socket = env.LAB_ARMS === "1" ? labSocket(request, env.LAB_BUFFER) : null;
		if (socket) return socket;
		// The ingest lab's arm e: its K2 consumers started and stopped (lab-k2.ts).
		const { LAB_K2_CONSUMERS } = env;
		const k2 = LAB_K2_CONSUMERS
			? await handleLabK2(request, env, (name) => LAB_K2_CONSUMERS.getByName(name))
			: null;
		if (k2) return k2;
		// Before the SDK surface: an operator's control, with its own token, and
		// no business sharing the router's CORS or its project token.
		const admin = await handleRollupAdmin(request, env);
		if (admin) return admin;
		const { DAILY_JOB } = env;
		const hide = hider(env);
		const replay = replayOf(env);
		const { ISSUES } = env;
		const { DESTINATIONS_QUEUE: REHIDE_QUEUE } = env;
		const erasing: ErasureOptions = {
			cache: cacheOf(env),
			...(hide ? { hide } : {}),
			// Its second hiding, ten minutes on, by a message on the destinations queue, whose consumer
			// is this Worker's: what was in flight is hidden once it lands, not at the next hour.
			...(hide && REHIDE_QUEUE
				? {
						scheduleRehide: async (afterMs: number) => {
							await REHIDE_QUEUE.send(REHIDE_MESSAGE, {
								delaySeconds: Math.ceil(afterMs / 1000),
							});
						},
					}
				: {}),
			...(replay ? { recordings: replay.erase } : {}),
			// The project's error tracking forgets them too: the links between their ids and
			// sessions and the Worker's errors at Cloudflare.
			...(ISSUES
				? {
						issues: async (projectId: string, distinctIds: string[]) => ({
							...(await objectIssueStore(ISSUES, projectId).eraseVisitors(distinctIds)),
						}),
					}
				: {}),
			// A batch from before still in the ingest queue would make them again: their
			// ids marked erased as long as one could arrive, for its consumer to drop. As
			// long for the destinations queue, whose dead messages are not kept once erased.
			...((env.INGEST_QUEUE || env.DESTINATIONS_QUEUE) && env.ERASURE_QUEUE
				? { erasedFor: inQueueMs(deadLetterDaysAtLeast(env.DEAD_LETTER_DAYS)) }
				: {}),
			// A done erasure's tombstones, hashes alone, kept as long as a restore could bring
			// its rows back: `scripts/erase.py --reapply` undoes one by them (§7.4).
			tombstoneFor: tombstoneDaysOf(env) * 86_400_000,
			// And the batches the ingest queue gave up on, kept to be sent again (dead-letters.ts),
			// and the destinations queue's, kept to be queued again (destination-dead-letters.ts).
			...(env.TABLES && (env.INGEST_QUEUE || env.DESTINATIONS_QUEUE)
				? {
						deadLetters: async (projectId: string, distinctIds: string[]) => ({
							...(env.INGEST_QUEUE
								? await scrubDeadLetters(
										deadStoreOf(env.TABLES as R2Bucket),
										projectId,
										distinctIds,
									)
								: {}),
							...(env.DESTINATIONS_QUEUE
								? await scrubDestinationDeadLetters(
										destinationDeadStoreOf(env.TABLES as R2Bucket),
										projectId,
										distinctIds,
									)
								: {}),
						}),
					}
				: {}),
			// And static cohorts' lists of members, which the project's flags object keeps by person id.
			...(env.FLAGS
				? {
						cohorts: async (projectId: string, personIds: string[]) =>
							(await objectFlagStore(
								env.FLAGS as NonNullable<Env["FLAGS"]>,
								projectId,
							).forgetMembers?.(personIds)) ?? 0,
					}
				: {}),
			// And what they wrote in the site's forms, by their distinct ids (§5.65).
			...(env.FORMS
				? {
						forms: (projectId: string, distinctIds: string[]) =>
							objectForms(env.FORMS as NonNullable<Env["FORMS"]>, projectId).eraseDistinctIds(
								distinctIds,
							),
					}
				: {}),
			// And the emails they set for conversions' email match, keyed by email in the project's objects (§5.61).
			...(env.CONVERSIONS
				? {
						matches: (projectId: string, distinctIds: string[]) =>
							objectConversions(env.CONVERSIONS as NonNullable<Env["CONVERSIONS"]>).forget(
								projectId,
								distinctIds,
							),
					}
				: {}),
			...recounting(env),
		};
		// The daily job's report-back paths, under ERASURE_TOKEN. Erasing is /v0's.
		const erasure = await handleErasure(request, env, erasing);
		if (erasure) return erasure;
		const { ROLLUP_CURSOR } = env;
		// And the hours its copy repair took copies from, for the rollup and counts to check again.
		const copies = await handleCopies(request, {
			...(env.ERASURE_TOKEN ? { token: env.ERASURE_TOKEN } : {}),
			...(ROLLUP_CURSOR ? { store: reconcileStore({ ROLLUP_CURSOR }) } : {}),
		});
		if (copies) return copies;
		// The rollup answers only what reconciliation checked and found to agree
		// with the events table. Without the object, it never answers.
		const rollup_covers = ROLLUP_CURSOR
			? rememberedCoverage(reconcileStore({ ROLLUP_CURSOR }), { cache: cacheOf(env) })
			: undefined;
		// Where windows' events arrived after their lag, which questions read
		// too. Without the object, only what arrived within it.
		const late_index = ROLLUP_CURSOR
			? rememberedLate(reconcileStore({ ROLLUP_CURSOR }), { cache: cacheOf(env) })
			: undefined;
		const files = pricing(env);
		const projects = projectsOf(env);
		const sealed = await boxOf(env);
		// The whole job for a token on every project; else its projects' erasures alone (API.md §7.5).
		const runErasures = DAILY_JOB
			? (owned: readonly string[] | null) =>
					DAILY_JOB.getByName(DAILY_JOB_NAME).run(
						owned === null ? {} : { erasures: { projects: owned } },
					)
			: undefined;
		// What one project's requests are answered with: its own objects, and its own people.
		const projectOptions = (project: ApiProject): ApiOptions => {
			const vars = projectEnv(env, project);
			return {
				// What its privacy notice says the deployment does (§5.46).
				privacy: privacyFactsOf(env, project.id, replay !== null && replay !== undefined),
				// Its public ingest's limits, and its day so far, for `GET /v0` (§3.10).
				ingest: () => ingestFactsOf(env, project),
				// Its bot filter and what it left out, for `GET /v0/bots` (§4.9).
				...(env.USAGE ? { bots: (range) => botFactsOf(env, project, range) } : {}),
				// Its monthly budget as configured, which `PATCH /v0/project/budget`'s replaces (§3.10).
				...(env.USAGE && env.FLAGS ? { monthlyBudget: configuredBudget(env, project.id) } : {}),
				...(env.FLAGS
					? { flags: objectFlagStore(env.FLAGS, project.id), flagsCache: cacheOf(env) }
					: {}),
				...(env.ISSUES ? { issues: objectIssueStore(env.ISSUES, project.id) } : {}),
				// An issue's AI diagnosis asked for by a person, run as a Workflow instance (§5.22).
				...(env.ISSUES && env.ISSUE_DIAGNOSES
					? {
							diagnose: (asked: string, issueId: string) =>
								startAskedDiagnosis(
									env.ISSUE_DIAGNOSES as Workflow<DiagnosisParams>,
									asked,
									issueId,
								),
						}
					: {}),
				// Its Workers' errors as Cloudflare's Issues deliver them, read back with its connection (§5.22).
				...(env.ISSUES
					? {
							cloudflare: {
								box: sealed,
								fetch: (url, init) => fetch(url, init),
								capture: cloudflareCapture(env, ctx, project),
								// Read as a job, and followed while it goes on (§5.22): its own queue's, the destinations'.
								...(env.DESTINATIONS_QUEUE
									? {
											queue: async (job: CloudflareReadJob, delaySeconds: number) => {
												await (env.DESTINATIONS_QUEUE as Queue<CloudflareReadJob>).send(job, {
													delaySeconds,
												});
											},
										}
									: {}),
							},
						}
					: {}),
				...(env.BATCH_EXPORTS
					? {
							batchExports: {
								store: objectBatchExports(env.BATCH_EXPORTS, project.id),
								box: sealed,
								fetch: (url, init) => fetch(url, init),
							},
						}
					: {}),
				...(env.WAREHOUSE
					? { warehouse: warehouseApi(env, env.WAREHOUSE, project.id, sealed) }
					: {}),
				// Ad accounts (§5.64): the project's object, its credentials sealed, the platforms fetched;
				// its Search Console connections (§5.72) kept in the same object.
				...(env.ADS
					? {
							ads: {
								store: objectAds(env.ADS, project.id),
								box: sealed,
								fetch: (url: string, init?: RequestInit) => fetch(url, init),
								namespace: WAREHOUSE_NAMESPACE,
							},
							searchConsole: {
								store: objectSearchConsole(env.ADS, project.id),
								box: sealed,
								fetch: (url: string, init?: RequestInit) => fetch(url, init),
								namespace: WAREHOUSE_NAMESPACE,
							},
							// Bing Webmaster Tools (§5.72): its keys in the same object, read by the same Workflow.
							bingWebmaster: {
								store: objectBingWebmaster(env.ADS, project.id),
								box: sealed,
								fetch: (url: string, init?: RequestInit) => fetch(url, init),
								namespace: WAREHOUSE_NAMESPACE,
							},
							// The daily site audit (§5.72): its runs in the same object, its rows in the catalog.
							siteAudit: {
								store: objectSiteAudit(env.ADS, project.id),
								namespace: WAREHOUSE_NAMESPACE,
							},
							// AI visibility (§5.72): engines' keys and runs in the same object, by the same Workflow.
							aiVisibility: {
								store: objectAiVisibility(env.ADS, project.id),
								box: sealed,
								namespace: WAREHOUSE_NAMESPACE,
							},
						}
					: {}),
				...(env.LIBRARY ? { library: objectLibrary(env.LIBRARY, project.id) } : {}),
				...(env.FLAGS && offers(products, "evaluations")
					? { evaluations: evaluationsOf(env, sealed, ctx) }
					: {}),
				...(env.DESTINATIONS
					? {
							destinations: {
								object: objectDestinations(env.DESTINATIONS, project.id),
								box: sealed,
								fetch: (url, init) => fetch(url, init),
								email: emailSenderOf(env),
							},
						}
					: {}),
				people: {
					byDistinctId: (distinctId) => personByDistinctId(env.PERSON, project.id, distinctId),
					// Another project's person is none of this one's.
					byId: (id) => personById(env.PERSON, id, project.id),
					erase: (distinctId) => requestErasure(vars, distinctId, erasing),
					// The caller's projects' requests alone, every one's where it reaches every project.
					erasures: (owned) => erasureStatus(env, Date.now(), owned),
					...(runErasures ? { runErasures } : {}),
					cohortMembership: (personId, cohortId, member) =>
						setCohortMembership(env.PERSON, personId, cohortId, member, project.id),
				},
				// What its kept answers are keyed by, so none outlives an erasure (§3.8).
				erasureEpoch: erasureEpochOf(env, project.id),
				// Conversions from its server, its email match and its signing secrets (§5.61).
				...(env.CONVERSIONS ? { conversions: conversionsOf(env, ctx, sealed) } : {}),
				// Forms: their definitions, submissions sealed, destinations and addresses (§5.65).
				...(env.FORMS ? { forms: formsOf(env, sealed) } : {}),
			};
		};
		const carrying = env.COOKIELESS ? objectCookielessStore(env.COOKIELESS) : undefined;
		const slotGates = slotGatesOf(env);
		const recordingPage = recordingPageOf(env.AUTH_ISSUER);
		const apiOptions: ApiOptions = {
			// The parked products offered: any other refused (API.md §3.12).
			products,
			// Each project's carry key, for the local flags feed (§5.46).
			...(carrying?.carryKey
				? { carryKey: () => (carrying.carryKey as () => Promise<Uint8Array>)() }
				: {}),
			// The same deployment key, each project's preview key derived from it apart (§5.46).
			...(carrying?.carryKey
				? { previewKey: () => (carrying.carryKey as () => Promise<Uint8Array>)() }
				: {}),
			// The daily salts each project's own are derived from, for the same feed (§5.46).
			...(carrying ? { cookielessSalts: carrying } : {}),
			// Colo-local and free: a reload is served from the colo that ran it. Each answer
			// keyed by its project's erasure epoch too (`projectOptions`' `erasureEpoch`).
			cache: new CacheApiQueryCache({ cache: cacheOf(env) }),
			tokenCache: cacheOf(env),
			// Endpoints' definitions a minute, and their answers their freshness (API.md §5.36).
			endpointCache: cacheApiEndpointCache(cacheOf(env)),
			// What was written about events and properties, a minute (API.md §4.6).
			definitionCache: cacheApiEndpointCache(cacheOf(env)),
			// What PostHog's SDKs fetch prompts by, a minute (API.md §5.42).
			promptCache: cacheApiEndpointCache(cacheOf(env)),
			// What Cloudflare said of AI bots' requests, as long as an answer keeps (API.md §5.49);
			// and the bots' user agents, as the bot filter reads them, left out of the pages it
			// counted served (§5.46): a browser always names itself.
			crawlers: {
				cache: cacheApiEndpointCache(cacheOf(env)),
				isBotAgent: (agent) => agent.trim() === "" || userAgentReason(agent) !== null,
			},
			// What a share link shows, a minute; its views held to their rates (§5.47).
			shareCache: cacheApiEndpointCache(cacheOf(env)),
			...(env.INGEST_RATE ? { shareLimiter: shareLimiter(env.INGEST_RATE) } : {}),
			waitUntil: (promise) => ctx.waitUntil(promise),
			...(rollup_covers ? { rollup_covers } : {}),
			...(late_index ? { late_index } : {}),
			...(files ? { tableFiles: files } : {}),
			...(env.EXPORTS ? { exports: env.EXPORTS } : {}),
			...(env.SYMBOL_SETS ? { symbolSets: env.SYMBOL_SETS } : {}),
			// A proposed slot variant's gates: Browser Run, and where its screenshots are kept (§5.52).
			...(slotGates ? { slotGates } : {}),
			// …and where a slot variant's images are kept, by their hash (§5.52).
			...(env.SLOT_ASSETS ? { slotAssets: bucketAssets(env.SLOT_ASSETS) } : {}),
			// …and where its render runs, apart from the request: a Workflow instance each.
			...(env.SLOT_RENDERS ? { slotRenders: workflowRenders(env.SLOT_RENDERS) } : {}),
			...(replay ? { recordings: replay.api } : {}),
			// Views are materialized where their runs can read R2 SQL and write the catalog (§5.37).
			models: {
				materializes: Boolean(
					env.WAREHOUSE && env.MODEL_RUNS && env.R2_SQL_TOKEN && warehouseTables(env),
				),
			},
			// Alerts are checked where checks can run; a test delivery needs the destinations too.
			...(env.LIBRARY && env.ALERT_CHECKS ? { alerts: alertsOf(env) } : {}),
			// An issue a person reopens, told to the project's internal destinations (§5.22).
			...internalEventsOptionOf(env),
			// Subscriptions are sent where their deliveries can run (§5.40).
			...(env.LIBRARY && env.SUBSCRIPTION_DELIVERIES
				? { subscriptions: { deliveries: env.SUBSCRIPTION_DELIVERIES } }
				: {}),
			// Saved experiments' backfills run where their points do (§5.39).
			...(env.EXPERIMENT_POINTS
				? { experimentPoints: experimentPointsOf(env.EXPERIMENT_POINTS) }
				: {}),
			// Where a person approves a change request: the auth Worker's page (§5.45).
			...(env.AUTH && env.AUTH_ISSUER
				? {
						approvalPage: (id: number, project: string) =>
							`${new URL(env.AUTH_ISSUER as string).origin}/approve?request=${id}&project=${encodeURIComponent(project)}`,
						// The app's origin, which alone frames the site's page in the props editor (§5.67).
						editorOrigin: new URL(env.AUTH_ISSUER as string).origin,
					}
				: {}),
			// The deployment's health, asked now (§4.8).
			health: () => healthNow(env, Date.now(), budgetsOf(env)),
			// Where a person watches a recording: the auth Worker's player, each recording's `player_url` (§5.8).
			...(recordingPage ? { recordingPage } : {}),
			...projectOptions(projects.defaultProject),
			// Several sites: each request acts on the one it names (API.md §3.2).
			...(listsProjects(env)
				? {
						projects: {
							list: () => projects.list(),
							defaultProject: projects.defaultProject,
							optionsFor: projectOptions,
						},
					}
				: {}),
		};
		const apiEnv = projectEnv(env, projects.defaultProject);
		// The MCP server: the API's questions as tools, each answered by the API
		// itself, here, as the caller (API.md §9).
		const pathname = new URL(request.url).pathname;
		const oauth = oauthOf(env);
		// A campaign link followed (§5.71): before the app's routes, which a browser's
		// navigation to a path of plain names would otherwise be taken for.
		const linked = linkPathOf(pathname);
		if (linked !== undefined) {
			return linkRedirect(request, linked, linksOf(env, ctx), {
				country: visitorCountry(request),
				address: clientAddress(request),
			});
		}
		// A person's side of the deployment: the app, signing in, their account, the auth Worker's.
		if (env.AUTH && forAuthWorker(request, pathname)) return env.AUTH.fetch(request);
		if (
			oauth &&
			(pathname === metadataPath(oauth.resource) ||
				pathname === "/.well-known/oauth-protected-resource")
		) {
			return Response.json(protectedResourceMetadata(oauth), {
				headers: { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" },
			});
		}
		if (pathname === MCP_PATH) {
			const { MCP_RATE } = env;
			const agentCalls = agentCallsOf(env, toolFailuresOf(env), failuresToTellOf(env));
			return handleMcp(request, {
				// The caller where OAuth named it, and how the call came: its tool and client (§5.45).
				api: async (asked, caller, via) =>
					(await handleApi(asked, apiEnv, {
						...apiOptions,
						...(caller ? { caller } : {}),
						...(via ? { via } : {}),
					})) ?? new Response(null, { status: 404 }),
				...(oauth ? { oauth } : {}),
				origins: (env.MCP_ORIGINS ?? "")
					.split(",")
					.map((origin) => origin.trim())
					.filter(Boolean),
				...(MCP_RATE ? { allowCall: async (key) => (await MCP_RATE.limit({ key })).success } : {}),
				// What signs a change request's request state: a secret of its own, else ADMIN_TOKEN (§5.45).
				...stateSecretOf(env),
				// Each tool call's record, in the project's library object, never an event (§5.48).
				...(agentCalls
					? { record: (call) => agentCalls(call, (promise) => ctx.waitUntil(promise)) }
					: {}),
			});
		}
		// The approval page's calls: a person the auth Worker signed in (§5.45).
		if (oauth && pathname.startsWith("/v0/approvals")) {
			const person = await approverOf(request, oauth);
			if (person) {
				return (
					(await handleApi(request, apiEnv, { ...apiOptions, caller: person })) ??
					new Response(null, { status: 404 })
				);
			}
		}
		// The recordings pages' calls: a person the auth Worker signed in, reading recordings (§9).
		if (oauth && forRecordingsPage(pathname)) {
			const person = await recordingsViewerOf(request, oauth);
			if (person) {
				return (
					(await handleApi(request, apiEnv, { ...apiOptions, caller: person })) ??
					new Response(null, { status: 404 })
				);
			}
		}
		// The app's proxy secrets: a person the auth Worker signed in, managing those alone (§8).
		if (oauth && forProxySecrets(request.method, pathname)) {
			const person = await proxySecretKeeperOf(request, oauth);
			if (person) {
				return (
					(await handleApi(request, apiEnv, { ...apiOptions, caller: person })) ??
					new Response(null, { status: 404 })
				);
			}
		}
		// The app's changes: a person the auth Worker signed in, changing an issue or a flag.
		if (oauth && forAppChange(request.method, pathname)) {
			const person = await appChangerOf(request, oauth);
			if (person) {
				return (
					(await handleApi(request, apiEnv, { ...apiOptions, caller: person })) ??
					new Response(null, { status: 404 })
				);
			}
		}
		// The app's calls: a person the auth Worker signed in, reading.
		if (oauth && forApp(request.method, pathname)) {
			const person = await appViewerOf(request, oauth);
			if (person) {
				return (
					(await handleApi(request, apiEnv, { ...apiOptions, caller: person })) ??
					new Response(null, { status: 404 })
				);
			}
		}
		// A site's own server through the `Site` entrypoint: its project's local feeds, its flags
		// (§5.46) and its landing pages (§5.68), with no token.
		if (SITE_REQUESTS.has(request) && siteFeed(pathname)) {
			return (
				(await handleApi(request, apiEnv, { ...apiOptions, caller: SITE_CALLER })) ??
				new Response(null, { status: 404 })
			);
		}
		// A REST request from the internet, recorded as a tool call is where a
		// limited credential made it, or a full-access token where the project asks;
		// never one through an entrypoint (§5.48). Which paths is the recorder's to
		// say, by the API's own list of them, PostHog's among them: a test of `/v0`
		// here left posthog-cli's calls unrecorded. Ingest's requests are handed none.
		const restCalls = restCallsOf(
			env,
			request,
			(promise) => ctx.waitUntil(promise),
			toolFailuresOf(env),
			failuresToTellOf(env),
		);
		const api = await handleApi(request, apiEnv, { ...apiOptions, ...restCalls });
		if (api) return api;
		// A submission a site's Worker took (`@plovent/worker`'s forms, §5.65): believed through the
		// `Site` entrypoint or from a trusted proxy, never from a visitor on the internet.
		if (pathname === FORM_INTAKE_PATH)
			return formIntake(request, formsOf(env, sealed), {
				bound: SITE_REQUESTS.has(request),
				project: async (token) => (await projectsOf(env).byToken(token))?.project_id ?? null,
			});
		// A link followed on a site's own address, asked by its Worker (`@plovent/worker`'s links,
		// §5.71): believed as a form's submission is, never from a visitor on the internet.
		if (pathname === LINK_INTAKE_PATH)
			return linkIntake(request, linksOf(env, ctx), {
				bound: SITE_REQUESTS.has(request),
				project: async (token) => {
					const id = (await projectsOf(env).byToken(token))?.project_id;
					return id === undefined ? null : { id, token };
				},
			});

		const cf = placeOf(request);
		const { FLAGS } = env;
		const definitions = FLAGS
			? (project: string, now: number) =>
					definitionsOf(objectFlagStore(FLAGS, project), project, now, cacheOf(env))
			: undefined;
		const flags =
			definitions && FLAGS
				? (project: string): FlagsPort => {
						const vars = varsOf(env, project);
						return {
							// What it tells the SDKs, less a parked product's surveys and features (§3.12).
							definitions: async (now) =>
								publishedDefinitions(await definitions(project, now), products),
							person: (distinctId) => personByDistinctId(env.PERSON, project, distinctId),
							group: (type, key) => groupProperties(env.GROUP, project, type, key),
							timezone: projectZone(vars),
							weekStart: vars.WEEK_START?.toLowerCase() === "monday" ? "monday" : "sunday",
							geoip: geoipProperties(cf),
						};
					}
				: undefined;

		const errorTracking = exceptionsOf(env);
		return handleRequest(request, {
			waitUntil: (promise) => ctx.waitUntil(promise),
			...(flags ? { flags } : {}),
			...(errorTracking ? { exceptionRules: (project) => errorTracking.clientRules(project) } : {}),
			// Recorded only where recordings can be deleted and erased too.
			...(replay
				? {
						recordings: {
							store: replay.api.store,
							rows: replay.api.rows,
							...(env.CONSOLE_LOGS
								? { console: new PipelinesConsoleLogSink(env.CONSOLE_LOGS) }
								: {}),
						},
					}
				: {}),
			deps: ingestDepsOf(env, ctx, definitions, errorTracking, cf),
			// Each batch to the ingest queue, the request answered once it is there.
			handoff: handoffOf(env),
			// Both for measuring only, and off unless set (API.md §3.2).
			serverTiming: env.SERVER_TIMING === "1",
			dedupeBypass: env.DEDUPE_BYPASS === "1",
			...labOf(env, {
				waitUntil: (promise) => ctx.waitUntil(promise),
				ingestOptions: () => ingestOptionsOf(env, ctx),
			}),
			...cookielessOf(env, ctx, definitions),
			...limitsOf(env, request),
			// A visitor's capture their site passed on: their network, as the site's server said.
			...(cf !== request.cf ? { network: networkOf(cf) } : {}),
			// A trusted proxy's, held to its secret's project (§5.46).
			...(proxiedProject(request) !== undefined
				? { proxiedFor: proxiedProject(request) as string }
				: {}),
			// A visitor's request their site's own server passed on, which may count a page served.
			// Never one the test country header alone placed: that stands in for a country, no more.
			...(passedOn(request) ? { passedOn: true } : {}),
			// And the host of a page it says it served is one of its project's own (§5.16): kept by
			// the project's flags object, a call a day a host an isolate, after the answer. Only
			// here, where the site's server vouched for the request: no other request teaches one.
			...(passedOn(request) && FLAGS
				? {
						siteHosts: siteHostRegistry(
							(project) => objectFlagStore(FLAGS, project),
							(promise) => ctx.waitUntil(promise),
						),
					}
				: {}),
			...(env.PAGE_TALLIES
				? {
						served: {
							count: (page: ServedPage) =>
								(env.PAGE_TALLIES as AnalyticsEngineDataset).writeDataPoint({
									indexes: [page.project],
									blobs: [page.host, page.path, page.country ?? ""],
									doubles: [1],
								}),
							// An agent's request beside them, told apart by its kind, `blob4`, which a
							// page served leaves empty: then the agent, its category, how it is known, and
							// its Signature-Agent's host. A crawl's answer after them (§5.49): its
							// redirect, noindex (`1`, `0`, or empty where no HTML was read) and canonical,
							// its status the second double.
							agent: (asked: AgentRequest) =>
								(env.PAGE_TALLIES as AnalyticsEngineDataset).writeDataPoint({
									indexes: [asked.project],
									blobs: [
										asked.host,
										asked.path,
										asked.country ?? "",
										asked.kind,
										asked.agent ?? "",
										asked.category ?? "",
										asked.identity,
										asked.signatureAgent ?? "",
										...(asked.crawl
											? [
													asked.crawl.redirect ?? "",
													asked.crawl.noindex === null ? "" : asked.crawl.noindex ? "1" : "0",
													asked.crawl.canonical ?? "",
												]
											: []),
									],
									doubles: asked.crawl ? [1, asked.crawl.status] : [1],
								}),
							// A page not found a person asked for (§5.49): `missing` in `blob4`, nothing
							// of the person, its referrer in `blob12` and its status the second double.
							missing: (page: MissingPage) =>
								(env.PAGE_TALLIES as AnalyticsEngineDataset).writeDataPoint({
									indexes: [page.project],
									blobs: [
										page.host,
										page.path,
										"",
										"missing",
										"",
										"",
										"",
										"",
										"",
										"",
										"",
										page.referrer ?? "",
									],
									doubles: [1, page.status],
								}),
						},
					}
				: {}),
			// Bots, by each project's filter (API.md §4.9): a site's own server's request read
			// for its events alone; a visitor's their site passed on with their Cloudflare verdict.
			bots: {
				visitor: !SITE_REQUESTS.has(request),
				...(cf !== request.cf ? { cloudflare: cloudflareVerdictOf(cf) } : {}),
			},
		});
	},

	/**
	 * Destinations' queue: what ingest matched, run as PostHog's CDP worker
	 * runs it (`@plovent/destinations`' `consume`), a batch at a time; what a
	 * function captured with `postHogCapture` ingested as if sent.
	 */
	async queue(batch: MessageBatch, deployed: Env, ctx: ExecutionContext): Promise<void> {
		const env = offeredEnv(placedEnv(deployed));
		// The destinations queue's dead-letter queue (destination-dead-letters.ts): each
		// message it gave up on, whatever its kind, kept to be queued again.
		if (batch.queue.endsWith(DESTINATIONS_DEAD_LETTER_SUFFIX)) {
			const burial = destinationBurialOf(env);
			if (!burial) {
				// No bucket to keep them in: left in the queue, an hour a try, its consumer's 100.
				console.error("destination dead letters not kept: no TABLES bucket", batch.messages.length);
				batch.retryAll({ delaySeconds: 3_600 });
				return;
			}
			await consumeDestinationDeadLetters(batch, burial);
			return;
		}
		// Its dead-letter queue (dead-letters.ts): each batch it gave up on, kept to be sent again.
		if (batch.queue.endsWith(DEAD_LETTER_SUFFIX)) {
			const options = consumerOptionsOf(env, ctx);
			const burial = burialOf(env, options);
			if (!burial) {
				// No bucket to keep them in: left in the queue, which keeps them 14 days.
				console.error("dead letters not kept: no TABLES bucket", batch.messages.length);
				batch.retryAll({ delaySeconds: 3_600 });
				return;
			}
			await consumeDeadLetters(
				batch as MessageBatch<CaptureMessage>,
				burial,
				env.TABLES ? spillsOf(env.TABLES) : undefined,
			);
			return;
		}
		// Capture's queue (ingest-queue.ts): each request's batch, ingested.
		if (isCaptureBatch(batch)) {
			const options = consumerOptionsOf(env, ctx);
			const burial = burialOf(env, options);
			const spills = env.TABLES ? spillsOf(env.TABLES) : undefined;
			const queues = ingestQueuesOf(env);
			const { ROLLUP_CURSOR } = env;
			await consumeIngest(
				batch as MessageBatch<CaptureMessage>,
				options,
				spills,
				burial ? keeperOf(burial) : undefined,
				env.PRODUCT_METRICS,
				{
					// Events whose persons were more than one request carries or the batch
					// had room for: on the queue again, a batch of their own.
					...(queues.length > 0
						? {
								again: (again, replayed) =>
									enqueue(queues, again, spills, undefined, undefined, replayed),
							}
						: {}),
					// An hour stored for long after it arrived: counted again by the rollup's ledgers.
					...(ROLLUP_CURSOR
						? {
								late: (hour) =>
									reconcileStore({ ROLLUP_CURSOR }).markStoredLate([hour], Date.now()),
							}
						: {}),
				},
			);
			return;
		}
		// AI evaluations' queue (§5.43): every message of a batch is one queue's.
		if (
			batch.messages.some(
				(message) => (message.body as { kind?: unknown } | null)?.kind === "evaluation_run",
			)
		) {
			// Parked, nothing judges them: acknowledged and dropped, rather than retried to no end (§3.12).
			if (!offers(productsFor(env), "evaluations")) {
				console.log("evaluations are parked: runs dropped", batch.messages.length);
				batch.ackAll();
				return;
			}
			const consumer = await evaluationConsumerOf(env, ctx);
			if (!consumer) {
				batch.retryAll();
				return;
			}
			await consumeEvaluations(batch.messages, consumer);
			return;
		}
		// Cloudflare issues' occurrences, read as jobs and followed while they go on (§5.22).
		const reads = batch.messages.filter((message) => isCloudflareReadJob(message.body));
		if (reads.length > 0) {
			await runCloudflareReads(env, ctx, reads as Array<Message<CloudflareReadJob>>);
			if (reads.length === batch.messages.length) return;
		}
		// An erasure's second hiding, asked for by its request ten minutes on (person/erase.ts).
		const rehides = batch.messages.filter((message) => isRehideMessage(message.body));
		if (rehides.length > 0) {
			// Every due erasure at once, however many asked: one pass for all of them. Failed, the
			// messages come again, and the hourly pass is there besides.
			await (rehideNow(env) ?? Promise.resolve(0));
			for (const message of rehides) message.ack();
			if (rehides.length === batch.messages.length) return;
		}
		// A shard's notices its alarm sent (§5.22): handed to the project's internal destinations.
		const notices = batch.messages.filter((message) => isIssueNoticeMessage(message.body));
		if (notices.length > 0) {
			const sent = notices as Array<Message<IssueNoticeMessage>>;
			// A late alert of the site's own code diagnosed as the Worker's would have been: once (§5.22).
			if (env.ISSUE_DIAGNOSES) {
				const byProject = new Map<string, LifecycleInternalEvent[]>();
				for (const message of sent) {
					const list = byProject.get(message.body.project) ?? [];
					list.push(message.body.event);
					byProject.set(message.body.project, list);
				}
				await Promise.all(
					[...byProject].map(([project, events]) =>
						startAlertDiagnoses(
							env.ISSUE_DIAGNOSES as Workflow<DiagnosisParams>,
							project,
							events,
							env.ISSUES ? objectIssueStore(env.ISSUES, project) : undefined,
						),
					),
				);
			}
			await sendIssueNotices(internalEventsOf(env), sent);
			if (notices.length === batch.messages.length) return;
		}
		const invocations = batch.messages.filter(
			(message) =>
				!isIssueNoticeMessage(message.body) &&
				!isCloudflareReadJob(message.body) &&
				!isRehideMessage(message.body),
		);
		const { FLAGS, DESTINATIONS, TABLES } = env;
		if (!FLAGS || !DESTINATIONS) {
			// Nothing to run them with: the queue keeps them for when there is.
			for (const message of invocations) message.retry();
			return;
		}
		const definitions = (project: string, now: number) =>
			definitionsOf(objectFlagStore(FLAGS, project), project, now, cacheOf(env));
		const { ISSUES, DESTINATIONS_QUEUE } = env;
		await consume(invocations, {
			// A coding agent's alert waits for its diagnosis, a minute at most (§5.22).
			...(ISSUES && env.ISSUE_DIAGNOSES && DESTINATIONS_QUEUE
				? {
						diagnoses: {
							read: (project, issueId, alertAt) =>
								alertDiagnosis(objectIssueStore(ISSUES, project), issueId, alertAt, Date.now()),
							later: async (messages, delaySeconds) => {
								await DESTINATIONS_QUEUE.sendBatch(
									messages.map((body) => ({ body, delaySeconds })),
								);
							},
						},
					}
				: {}),
			functions: async (project) =>
				((await definitions(project, Date.now())).destinations ??
					[]) as unknown as StoredHogFunction[],
			// Where the project asks for consent, so a server's conversion with no
			// advertising answer is held there as the law's own countries are (API.md §5.63).
			consentRequired: async (project) =>
				(await definitions(project, Date.now())).consentRequired ?? null,
			box: await boxOf(env),
			destinations: (project) => objectDestinations(DESTINATIONS, project),
			fetch: (url, init) => fetch(url, init),
			email: emailSenderOf(env),
			...(TABLES
				? {
						spilled: {
							get: async (key) => (await TABLES.get(key))?.text() ?? null,
							delete: (key) => TABLES.delete(key),
						},
					}
				: {}),
			capture: async (project, events) => {
				// Into the project whose function captured them, as its SDKs would send them.
				const target = projectsOf(env).byId(project);
				if (!target) return;
				await ingest(
					capturedPayload(target.token, events),
					ingestDepsOf(env, ctx, definitions, exceptionsOf(env), undefined),
				);
			},
			// An ad platform's rejected conversions, kept with the dead letters to go again once fixed (§5.63).
			...(() => {
				const burial = destinationBurialOf(env);
				return burial
					? {
							deadLetter: (project: string, messages: readonly object[]) =>
								keepDestinationMessages(
									burial,
									project,
									messages as unknown as Record<string, unknown>[],
								),
						}
					: {};
			})(),
		});
	},

	/**
	 * The cron, hourly at a quarter past: reconciliation, the derived tables'
	 * ledgers, the backfill job when it is switched on, and the rest of the
	 * hourly work; and the late index's alarm set, should it have stopped.
	 *
	 * The late index walks itself every five minutes, on the rollup object's
	 * alarm, so a late event counts in questions minutes after it lands
	 * (`late.ts` in `@plovent/rollup`). Not on a cron every five
	 * minutes: changed to one, this Worker's trigger never fired
	 * (`RollupDO.armLate`).
	 *
	 * Reconciliation compares each settled hour of arrivals in the rollup with
	 * the events table and records where they disagree; the query route lets
	 * the rollup answer only where they agree. Hourly is enough — an hour is
	 * checked a quarter of an hour after it ends — and a run with nothing new
	 * to check costs one Durable Object call. A cron that fires more often
	 * than hourly does the hourly work only at a quarter past.
	 *
	 * The backfill job walks the events table and appends what it finds to the
	 * rollup. The rollup is built at ingest now, so the job is only for events
	 * ingested before it existed; it runs only with `ROLLUP_BACKFILL` set, since
	 * the cron now always runs and a backfill over hours ingest already rolled
	 * up would count them twice.
	 *
	 * Silent when R2 SQL is not configured, rather than throwing every hour: a
	 * deployment that has not set up the rollup is a working deployment.
	 */
	async scheduled(controller: ScheduledController, deployed: Env, ctx: ExecutionContext) {
		// A parked product's own bindings out: its hourly work is not done (API.md §3.12).
		const env = offeredEnv(placedEnv(deployed));
		const products = productsFor(env);
		const { ROLLUP, ROLLUP_CURSOR, R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_SQL_TOKEN } = env;
		const sql =
			ROLLUP_CURSOR && R2_SQL_ACCOUNT_ID && R2_SQL_BUCKET && R2_SQL_TOKEN
				? { R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_SQL_TOKEN }
				: null;
		// The late index's alarm, should it have stopped.
		if (ROLLUP_CURSOR && sql) {
			ctx.waitUntil(
				reconcileStore({ ROLLUP_CURSOR })
					.armLate()
					.catch((error: unknown) => {
						console.error("late index not armed", error);
					}),
			);
		}
		if (new Date(controller.scheduledTime).getUTCMinutes() !== HOURLY_MINUTE) return;

		// This run watched: the cron's heartbeat, each part's once all have settled (§4.8).
		const run = new CronRun(env.HEALTH, controller.scheduledTime);
		ctx.waitUntil(run.kept());
		// And the deployment's health checked, each problem an error in the log.
		ctx.waitUntil(
			checkHealth(env, controller.scheduledTime, budgetsOf(env)).catch((error: unknown) => {
				console.error("health not checked", error instanceof Error ? error.name : "error");
			}),
		);

		ctx.waitUntil(
			run.part("daily_job", runDaily(controller, env), (outcome) =>
				outcome === null
					? null
					: outcome.started
						? { ok: true, due_at: controller.scheduledTime + DAILY_ALLOWANCE_MS }
						: { ok: false, error: outcome.reason ?? "not started" },
			),
		);

		// Erasures hidden once more, for the events that were still in Pipelines
		// when the route hid them: a backstop to the pass each request asks for itself.
		const rehiding = rehideNow(env);
		if (rehiding) {
			ctx.waitUntil(
				run.part("rehide", rehiding).catch((error: unknown) => {
					console.error("erasures not hidden again", error instanceof Error ? error.name : "error");
				}),
			);
		}

		const projects = projectsOf(env).list();

		// Monday's findings digests, a Workflow instance each project (§5.58).
		const { FINDINGS_DIGESTS } = env;
		// Weekly, so due again an allowance after next Monday's run, and held there in the hours between.
		const digestsDue = nextDigestHour(controller.scheduledTime) + CRON_ALLOWANCE_MS;
		if (FINDINGS_DIGESTS && env.FLAGS && !isDigestHour(controller.scheduledTime)) {
			run.waits("findings_digests", digestsDue);
		}
		if (FINDINGS_DIGESTS && env.FLAGS && isDigestHour(controller.scheduledTime)) {
			ctx.waitUntil(
				run
					.part(
						"findings_digests",
						startWeeklyDigests(
							FINDINGS_DIGESTS,
							projects.map((project) => project.id),
							controller.scheduledTime,
						),
						() => ({ ok: true, due_at: digestsDue }),
					)
					.catch((error: unknown) => {
						console.error(
							"findings digests not started",
							error instanceof Error ? error.name : "error",
						);
					}),
			);
		}

		// PostHog's survey tasks, each project's: limits reached, iterations moved on, sampling kept.
		const { FLAGS } = env;
		if (
			FLAGS &&
			R2_SQL_ACCOUNT_ID &&
			R2_SQL_BUCKET &&
			R2_SQL_TOKEN &&
			offers(products, "surveys")
		) {
			for (const project of projects) {
				ctx.waitUntil(
					run
						.part(
							`surveys:${project.id}`,
							surveyTasks(varsOf(env, project.id), {
								flags: objectFlagStore(FLAGS, project.id),
								flagsCache: cacheOf(env),
							}),
						)
						.then(
							(report) => {
								if (report) console.log("surveys kept", project.id, JSON.stringify(report));
							},
							(error: unknown) => {
								console.error(
									"surveys not kept",
									project.id,
									error instanceof Error ? error.name : "error",
								);
							},
						),
				);
			}
		}

		// The daily site audit (§5.72): each project's own hosts and pages a day given to its ad
		// accounts object, which starts the day's run in the AD_READS Workflow from 04:00 UTC,
		// once; a project naming no host is given none, and nothing runs.
		const { ADS } = env;
		if (ADS && FLAGS) {
			ctx.waitUntil(
				run
					.part(
						"site_audits",
						Promise.all(
							projects.map(async (project) => {
								const config = await siteAuditConfigOf(
									objectFlagStore(FLAGS, project.id),
									(project.cloudflare_hosts ?? []).join(","),
									controller.scheduledTime,
								);
								const ticked = await objectSiteAudit(ADS, project.id).tick(config);
								if (ticked.started)
									console.log("site audit started", project.id, ticked.started.id);
							}),
						),
					)
					.catch((error: unknown) => {
						console.error("site audits not ticked", error instanceof Error ? error.name : "error");
					}),
			);
		}

		// AI visibility (§5.72): each project's active prompts, own hosts, brand, market and day's cap
		// given to its ad accounts object, which starts the day's run in the AD_READS Workflow from
		// 06:00 UTC, once, where a prompt is active and an engine's key is given.
		const { LIBRARY } = env;
		if (ADS && FLAGS && LIBRARY) {
			ctx.waitUntil(
				run
					.part(
						"ai_visibility",
						Promise.all(
							projects.map(async (project) => {
								const config = await aiVisibilityConfigOf(
									objectLibrary(LIBRARY, project.id),
									objectFlagStore(FLAGS, project.id),
									(project.cloudflare_hosts ?? []).join(","),
									controller.scheduledTime,
								);
								const ticked = await objectAiVisibility(ADS, project.id).tick(config);
								if (ticked.started)
									console.log("ai visibility started", project.id, ticked.started.id);
							}),
						),
					)
					.catch((error: unknown) => {
						console.error(
							"ai visibility not ticked",
							error instanceof Error ? error.name : "error",
						);
					}),
			);
		}

		// Revenue analytics' exchange rates: yesterday's, once a day, the deployment's, kept by
		// its default project's imports object, which every project's questions read.
		if (env.WAREHOUSE && offers(products, "revenue_analytics")) {
			ctx.waitUntil(
				run
					.part(
						"exchange_rates",
						objectWarehouse(env.WAREHOUSE, projectsOf(env).defaultProject.id).refreshRates(),
					)
					.then(
						(outcome) => {
							if (outcome.status !== "checked")
								console.log("exchange rates", JSON.stringify(outcome));
						},
						(error: unknown) => {
							console.error(
								"exchange rates not refreshed",
								error instanceof Error ? error.name : "error",
							);
						},
					),
			);
		}

		// Batches the ingest queue gave up on, sent back onto it (dead-letters.ts).
		if (env.TABLES && env.INGEST_QUEUE) {
			const spills = spillsOf(env.TABLES);
			ctx.waitUntil(
				run
					.part(
						"dead_letters",
						(async () =>
							replayDeadLetters(
								deadStoreOf(env.TABLES as R2Bucket),
								ingestQueuesOf(env),
								spills,
								deadLetterDays(env.DEAD_LETTER_DAYS),
							))(),
					)
					.then(
						(sent) => {
							if (sent.replayed + sent.failed + sent.deleted + sent.left > 0)
								console.log("dead letters", JSON.stringify(sent));
						},
						(error: unknown) => {
							// A setting refused says how to put it right; nothing else's message is logged.
							console.error(
								"dead letters not sent again",
								error instanceof RangeError
									? error.message
									: error instanceof Error
										? error.name
										: "error",
							);
						},
					),
			);
		}

		// Messages the destinations queue gave up on, queued again (destination-dead-letters.ts).
		const undelivered = destinationBurialOf(env);
		if (undelivered && env.DESTINATIONS_QUEUE) {
			const { DESTINATIONS_QUEUE } = env;
			ctx.waitUntil(
				run
					.part(
						"destination_dead_letters",
						(async () =>
							replayDestinationDeadLetters(
								undelivered,
								async (messages) => {
									await (DESTINATIONS_QUEUE as Queue).sendBatch(messages.map((body) => ({ body })));
								},
								deadLetterDays(env.DEAD_LETTER_DAYS),
							))(),
					)
					.then(
						(sent) => {
							if (sent.replayed + sent.failed + sent.deleted + sent.left > 0)
								console.log("destination dead letters", JSON.stringify(sent));
						},
						(error: unknown) => {
							// A setting refused says how to put it right; nothing else's message is logged.
							console.error(
								"destination dead letters not queued again",
								error instanceof RangeError
									? error.message
									: error instanceof Error
										? error.name
										: "error",
							);
						},
					),
			);
		}

		// Exports past their day: personal data, which erasure does not reach.
		if (env.EXPORTS) {
			ctx.waitUntil(
				run.part("exports", sweepExports(env.EXPORTS, Date.now())).then(
					(deleted) => {
						if (deleted > 0) console.log("exports deleted", deleted);
					},
					(error: unknown) => {
						console.error("exports not swept", error instanceof Error ? error.name : "error");
					},
				),
			);
		}

		// Each project's live issue counts held to the events table, an hour settled (§5.22).
		if (env.ISSUES && sql) {
			const { ISSUES } = env;
			const engine = new R2SqlEngine({
				account_id: sql.R2_SQL_ACCOUNT_ID,
				bucket: sql.R2_SQL_BUCKET,
				token: sql.R2_SQL_TOKEN,
			});
			const now = Date.now();
			const hour = settledHour(now);
			for (const project of projects) {
				ctx.waitUntil(
					run
						.part(
							`issue_drift:${project.id}`,
							reconcileIssueHour(
								objectIssueStore(ISSUES, project.id),
								engine,
								{ project: project.id, catalog: DEFAULT_CATALOG, dialect: "r2sql" },
								hour,
								now,
							),
						)
						.then(
							(reconciled) => {
								if (reconciled.drift.length > 0)
									console.log(
										"issue counts drifted from the table",
										project.id,
										new Date(reconciled.hour).toISOString(),
										reconciled.drift.length,
									);
							},
							(error: unknown) => {
								console.error(
									"issue counts not reconciled",
									project.id,
									error instanceof Error ? error.message : "error",
								);
							},
						),
				);
			}
		}

		// Symbol sets unused for 30 days, and their files: PostHog's cleanup, each project's.
		if (env.ISSUES && env.SYMBOL_SETS) {
			const { ISSUES, SYMBOL_SETS: bucket } = env;
			for (const project of projects) {
				ctx.waitUntil(
					run
						.part(
							`symbol_sets:${project.id}`,
							objectIssueStore(ISSUES, project.id)
								.sweepSymbolSets(Date.now(), 1000)
								.then(async (keys) => {
									if (keys.length === 0) return;
									await bucket.delete(keys);
									console.log("symbol sets deleted", project.id, keys.length);
								}),
						)
						.catch((error: unknown) => {
							console.error(
								"symbol sets not swept",
								project.id,
								error instanceof Error ? error.name : "error",
							);
						}),
				);
			}
		}

		if (!ROLLUP_CURSOR || !sql) return;

		ctx.waitUntil(
			run
				.part("reconcile", reconcileTick({ ROLLUP_CURSOR, ...sql, ...(ROLLUP ? { ROLLUP } : {}) }))
				.then(
					(report) => {
						// One line an operator can read. A rollup that has stopped
						// agreeing is invisible otherwise: the route quietly reads raw.
						console.log("rollup reconciled", JSON.stringify(report));
					},
					(error: unknown) => {
						console.error("rollup reconciliation failed", error);
					},
				),
		);
		const { COUNTS } = env;
		if (COUNTS) {
			ctx.waitUntil(
				run.part("counts", countsTick({ ROLLUP_CURSOR, COUNTS, ...sql })).then(
					(report) => {
						console.log("counts kept", JSON.stringify(report));
					},
					(error: unknown) => {
						console.error("counts not kept", error);
					},
				),
			);
		}
		const { FIRSTS } = env;
		if (FIRSTS) {
			ctx.waitUntil(
				run.part("firsts", firstsTick({ ROLLUP_CURSOR, FIRSTS, ...sql })).then(
					(report) => {
						console.log("firsts kept", JSON.stringify(report));
					},
					(error: unknown) => {
						console.error("firsts not kept", error);
					},
				),
			);
		}
		// The revenue table, for the revenue events any project's settings name (API.md §5.35):
		// each project's questions read their own names' rows.
		const { REVENUE_EVENTS } = env;
		if (REVENUE_EVENTS && FLAGS) {
			ctx.waitUntil(
				run
					.part(
						"revenue_events",
						Promise.all(
							projects.map((project) => revenueEventNames(objectFlagStore(FLAGS, project.id))),
						).then((names) =>
							revenueTick({ ROLLUP_CURSOR, REVENUE_EVENTS, ...sql }, [...new Set(names.flat())]),
						),
					)
					.then(
						(report) => {
							if (report.queries > 0) console.log("revenue events kept", JSON.stringify(report));
						},
						(error: unknown) => {
							console.error("revenue events not kept", error);
						},
					),
			);
		}

		if (!ROLLUP || !isOn(env.ROLLUP_BACKFILL)) return;
		ctx.waitUntil(
			run
				.part(
					"backfill",
					tick({
						ROLLUP,
						ROLLUP_CURSOR,
						...sql,
						...(env.ROLLUP_START_BEHIND_MS === undefined
							? {}
							: { ROLLUP_START_BEHIND_MS: env.ROLLUP_START_BEHIND_MS }),
					}),
				)
				.then(
					(result) => {
						console.log("rollup tick", JSON.stringify(result));
					},
					(error: unknown) => {
						// The watermark did not move, so the next tick repeats the
						// slice. Logged rather than swallowed so that repeating shows up.
						console.error("rollup tick failed", error);
					},
				),
		);
	},
} satisfies ExportedHandler<Env>;

/**
 * A proxy secret, asked of the token object through the location's cache,
 * a minute for a live one and a refused one alike (API.md §5.46).
 */
function proxySecretsOf(env: Env): ProxySecrets | undefined {
	const { TOKENS } = env;
	if (!TOKENS) return undefined;
	const store = objectTokenStore(TOKENS);
	return (secret) => verifyProxySecret(secret, { store, cache: cacheOf(env), now: Date.now() });
}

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

/** Requests that came through the `Site` entrypoint: a service binding, never the internet. */
const SITE_REQUESTS = new WeakSet<Request>();

/**
 * What the auth Worker binds to with `"entrypoint": "Tokens"`: whether the
 * API token a person signed in with is still live, by its id (`tokens.ts`,
 * API.md §9). Only a Worker on this account can hold such a binding.
 */
export class Tokens extends placed(WorkerEntrypoint)<Env> {
	override async fetch(request: Request): Promise<Response> {
		const { TOKENS } = this.env;
		return tokenCheck(
			request,
			TOKENS ? objectTokenStore(TOKENS) : undefined,
			projectsOf(this.env).defaultProject.id,
			Date.now(),
		);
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

/**
 * What an erasure needs to keep the count table exact: where the person's
 * events arrived, asked of R2 SQL while it still holds them, and the object
 * that has those hours counted again. Nothing, where either is missing.
 */
function recounting(env: Env): Pick<ErasureOptions, "arrivals" | "recount"> {
	const { ROLLUP_CURSOR, COUNTS, R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_SQL_TOKEN } = env;
	if (!ROLLUP_CURSOR || !COUNTS || !R2_SQL_ACCOUNT_ID || !R2_SQL_BUCKET || !R2_SQL_TOKEN) return {};
	const engine = new R2SqlEngine({
		account_id: R2_SQL_ACCOUNT_ID,
		bucket: R2_SQL_BUCKET,
		token: R2_SQL_TOKEN,
	});
	return {
		arrivals: async (keys) =>
			(await engine.run(arrivalHours(keys))).rows.map((row) => Date.parse(String(row.hour))),
		recount: (hours) => reconcileStore({ ROLLUP_CURSOR }).markCountsDirty(hours),
	};
}

/** Each of the catalog's tables, by the name Iceberg knows it by. */
const ICEBERG_TABLES: Record<keyof Catalog, string> = {
	events: EVENTS_TABLE,
	person_overrides: PERSON_OVERRIDES_TABLE,
	persons: PERSONS_TABLE,
	person_distinct_ids: PERSON_DISTINCT_IDS_TABLE,
	groups: GROUPS_TABLE,
	rollup: ROLLUP_TABLE,
	counts: COUNTS_TABLE,
	firsts: FIRSTS_TABLE,
	revenue_events: REVENUE_EVENTS_TABLE,
	recordings: RECORDINGS_TABLE,
	console_logs: CONSOLE_LOGS_TABLE,
	heatmaps: HEATMAPS_TABLE,
};

let priced: { key: string; files: (table: Scan["table"]) => Promise<TableFiles> } | null = null;

/**
 * What prices a question before it runs: each table's live files, from its
 * manifests, through the catalog and the bucket binding; a synced table's
 * from its own namespace. Kept for the isolate, so the manifests read for
 * one question serve the next; without the bucket or the catalog token,
 * questions run unpriced and dry runs say why.
 */
function pricing(env: Env): ((table: Scan["table"]) => Promise<TableFiles>) | undefined {
	const { TABLES, R2_CATALOG_TOKEN, R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET } = env;
	if (!TABLES || !R2_CATALOG_TOKEN || !R2_SQL_ACCOUNT_ID || !R2_SQL_BUCKET) return undefined;
	const key = `${R2_SQL_ACCOUNT_ID}/${R2_SQL_BUCKET}`;
	if (priced?.key !== key) {
		const catalog = new RestCatalog({
			endpoint: `https://catalog.cloudflarestorage.com/${R2_SQL_ACCOUNT_ID}/${R2_SQL_BUCKET}`,
			warehouse: `${R2_SQL_ACCOUNT_ID}_${R2_SQL_BUCKET}`,
			token: R2_CATALOG_TOKEN,
		});
		const store = r2ObjectStore(TABLES, R2_SQL_BUCKET);
		const readers = new Map<string, (table: string) => Promise<TableFiles>>();
		const read = (namespace: string, table: string) => {
			let reader = readers.get(namespace);
			if (!reader) {
				reader = tableFiles({ catalog, store, namespace, cache: cacheOf(env) });
				readers.set(namespace, reader);
			}
			return reader(table);
		};
		priced = {
			key,
			files: (table) => {
				if (!isSynced(table)) return read(EVENTS_NAMESPACE, ICEBERG_TABLES[table]);
				// `warehouse:<namespace>.<table>`, as the compiler names a synced table's scans.
				const location = table.slice("warehouse:".length);
				const dot = location.indexOf(".");
				return read(location.slice(0, dot), location.slice(dot + 1));
			},
		};
	}
	return priced.files;
}

/**
 * What hiding rows from every query at once takes: R2 SQL to find where they
 * are, the catalog to commit to, and the bucket for the files. Anything
 * missing, and erasures leave queries when the daily job runs instead.
 */
function hideDepsOf(env: Env): HideDeps | undefined {
	const { TABLES, R2_CATALOG_TOKEN, R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_SQL_TOKEN } = env;
	if (!TABLES || !R2_CATALOG_TOKEN || !R2_SQL_ACCOUNT_ID || !R2_SQL_BUCKET || !R2_SQL_TOKEN)
		return undefined;
	return {
		engine: new R2SqlEngine({
			account_id: R2_SQL_ACCOUNT_ID,
			bucket: R2_SQL_BUCKET,
			token: R2_SQL_TOKEN,
		}),
		catalog: new RestCatalog({
			endpoint: `https://catalog.cloudflarestorage.com/${R2_SQL_ACCOUNT_ID}/${R2_SQL_BUCKET}`,
			warehouse: `${R2_SQL_ACCOUNT_ID}_${R2_SQL_BUCKET}`,
			token: R2_CATALOG_TOKEN,
		}),
		store: r2ObjectStore(TABLES, R2_SQL_BUCKET),
	};
}

/**
 * How an erasure hides a person from every query at once, where it can: a
 * parked product's tables left out, which no question reads while it is
 * parked and the deployment may never have made (API.md §3.12, §7.4).
 */
function hider(env: Env): ErasureOptions["hide"] | undefined {
	const deps = hideDepsOf(env);
	if (!deps) return undefined;
	const products = productsFor(env);
	const absent = new Set([
		...(offers(products, "revenue_analytics") ? [] : [REVENUE_EVENTS_TABLE]),
		...(offers(products, "batch_exports") ? [] : [PERSON_DISTINCT_IDS_TABLE]),
	]);
	// With whose it is, their heatmap points too, which hold no person id (§5.17); and with
	// what the erasure reaches, at its second hiding, nothing that arrived after it (§7.4).
	return (personIds, allowance, visitor, arrivedBy) =>
		hideFromTables(personIds, { ...deps, absent }, allowance, visitor, arrivedBy);
}

/**
 * Session replay's part in the API and in erasure (REPLAY.md §5), where the
 * deployment records and can hide rows: recordings read, played back and
 * deleted, and an erased person's deleted with them.
 */
function replayOf(
	env: Env,
): { api: Recordings; erase: NonNullable<ErasureOptions["recordings"]> } | undefined {
	const deps = hideDepsOf(env);
	if (!deps || !env.RECORDINGS || !env.TABLES) return undefined;
	const store = new R2RecordingStore(env.TABLES);
	return {
		api: {
			store,
			rows: new PipelinesRecordingSink(env.RECORDINGS),
			// By its blocks' keys, its project's own: another site's session of the same id keeps its rows.
			hide: (session, arrivals) => hideSession(session, arrivals, deps),
		},
		erase: (personIds, allowance, arrivedBy) =>
			eraseRecordings(
				personIds,
				{ ...deps, deleteBlocks: (keys) => store.delete(keys) },
				allowance,
				arrivedBy,
			),
	};
}

/**
 * The minute past each hour the cron does the hourly work at: a quarter past,
 * so an hour of arrivals has landed in both tables before it is checked.
 */
const HOURLY_MINUTE = 15;

/**
 * The daily job, from the hourly cron at `DAILY_JOB_HOUR` UTC: queued erasures,
 * then the rollup compacted, and then, where `BACKUP` is bound, the tables
 * backed up. Every day, not only when erasures are waiting — there is a
 * settled day of rollup to compact every day. A deployment without the job
 * has nothing to do here.
 */
async function runDaily(
	controller: ScheduledController,
	env: Env,
): Promise<{ started: boolean; reason?: string } | null> {
	const { DAILY_JOB } = env;
	if (!DAILY_JOB) return null;
	// Its start expected from the cron's first run: one that never starts is late, not unsaid (§4.8).
	await expectDailyStart(env.HEALTH, controller.scheduledTime);
	const configured = Number(env.DAILY_JOB_HOUR ?? 3);
	const hour = Number.isInteger(configured) && configured >= 0 && configured < 24 ? configured : 3;
	if (new Date(controller.scheduledTime).getUTCHours() !== hour) return null;

	try {
		const outcome = await DAILY_JOB.getByName(DAILY_JOB_NAME).daily();
		// Not started is an error, so Workers Issues says so: a token or the container missing.
		if (outcome.started) console.log("daily job", JSON.stringify(outcome));
		else console.error("daily job not started", outcome.reason ?? "no reason given");
		return outcome;
	} catch (error) {
		// Tomorrow's run takes whatever is still queued, and compacts whatever
		// is still uncompacted; the month GDPR allows is thirty of these.
		console.error("daily job not started", error);
		return { started: false, reason: error instanceof Error ? error.name : "error" };
	}
}

function isOn(value: boolean | string | undefined): boolean {
	return value === true || value === "true";
}
