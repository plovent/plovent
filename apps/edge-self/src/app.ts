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

import {
	BOT_DAYS_KEPT,
	budgetOf,
	budgetUse,
	CacheApiQueryCache,
	objectUsage,
	PipelinesRecordingSink,
	R2RecordingStore,
	QUOTA_BYTES_PER_EVENT,
} from "@plovent/adapters";
import {
	type ApiOptions,
	type ApiProject,
	CLOUDFLARE_POLL_S,
	type CloudflareReadJob,
	isCloudflareReadJob,
	runCloudflareRead,
	type DiagnosisParams,
	countLiveArrivals,
	reconcileIssueHour,
	reconcileLiveHour,
	settledHour,
	type Caller,
	type BotFacts,
	type IngestLimitsFacts,
	type PrivacyFacts,
	FULL_ACCESS,
	SCOPES,
	budgetSetOf,
	cacheApiEndpointCache,
	handleApi,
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
	alertDiagnosis,
} from "@plovent/api";
import type { ConversionsDeps } from "@plovent/api";
import { FORM_INTAKE_PATH, formEmailKeyer, type FormsDeps, objectForms } from "@plovent/api";
import { DEFAULT_EVALUATION_DAILY_RUNS, type EvaluationsDeps } from "@plovent/api";
import type { JSONWebKeySet } from "jose";
import {
	handleMcp,
	looksLikeJwt,
	metadataPath,
	type OAuthResource,
	protectedResourceMetadata,
	verifyAccessToken,
} from "@plovent/mcp";
import { objectCookielessStore, visitorCountry } from "@plovent/cookieless";
import { objectConversions } from "@plovent/dedupe";
import {
	DEFAULT_BOT_FILTER,
	DEFAULT_CLIENT_RATE_LIMIT,
	DEFAULT_RATE_LIMIT,
	clientAddress,
	MAX_BATCH_EVENTS,
	shareLimiter,
	userAgentReason,
} from "@plovent/edge";
import { LINK_INTAKE_PATH } from "@plovent/edge/sitesigned";
import { r2ObjectStore, RestCatalog, tableFiles } from "@plovent/iceberg";
import { ingest } from "@plovent/ingest";
import { objectBatchExports } from "@plovent/batch-exports";
import { isLiveNoticeMessage, type LiveNoticeMessage, objectLibrary } from "@plovent/library";
import { objectWarehouse, sourceChecks, WAREHOUSE_NAMESPACE } from "@plovent/warehouse";
import { objectAds } from "@plovent/warehouse/ads";
import { objectSiteAudit } from "@plovent/warehouse/audit";
import { objectBingWebmaster } from "@plovent/warehouse/bing";
import { objectAiVisibility } from "@plovent/warehouse/visibility";
import { objectSearchConsole } from "@plovent/warehouse/search";
import {
	type CapturedEvent,
	consume,
	type InternalEvent,
	objectDestinations,
	type SecretBox,
	secretBox,
	type StoredHogFunction,
} from "@plovent/destinations";
import {
	backfillInstanceId,
	consumeEvaluations,
	DailyCapReached,
	type EvaluationBackfillParams,
	type EvaluationConsumerDeps,
	type EvaluationEvent,
	evaluationRunners,
	markKeysUsed,
	type ModelTransport,
	runGeneration,
	type StoredProviderKey,
	utcDay,
} from "@plovent/evaluations";
import {
	ErasedGate,
	ERASURE_QUEUE_NAME,
	type ErasureOptions,
	eraseRecordings,
	erasureEpoch,
	erasureStatus,
	handleErasure,
	type HideDeps,
	hideFromTables,
	hideSession,
	personByDistinctId,
	personById,
	rehideTick,
	requestErasure,
	tombstoneDays,
	setCohortMembership,
} from "@plovent/person";
import {
	arrivalHours,
	type Catalog,
	isSynced,
	R2SqlEngine,
	type Scan,
	type TableFiles,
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
	countsTick,
	firstsTick,
	handleCopies,
	handleRollupAdmin,
	revenueTick,
	reconcileStore,
	reconcileTick,
	rememberedCoverage,
	rememberedLate,
	tick,
} from "@plovent/rollup";
import { useWorkerParser } from "@plovent/sql/worker";
import { backfillInstance, definitionsOf, objectFlagStore, type PointParams } from "@plovent/flags";
import { forgetDefinitions } from "@plovent/flags";
import { DEFAULT_CATALOG } from "@plovent/query";
import { offers } from "@plovent/schema";
import {
	type CloudflareEvent,
	isIssueNoticeMessage,
	type IssueNoticeMessage,
	type LifecycleInternalEvent,
	objectIssueStore,
} from "@plovent/error-tracking";
import { cacheOf } from "./cache.ts";
import { agentCallsOf, restCallsOf } from "./agentcalls.ts";
import { SITE_CALLER, siteFeed } from "./proxied.ts";
import { DAILY_JOB_NAME } from "./daily-job.ts";
import { emailSenderOf } from "./email.ts";
import {
	type BudgetSource,
	checkHealth,
	CronRun,
	DAILY_ALLOWANCE_MS,
	expectDailyStart,
	healthNow,
	type LiveDrift,
	versionAnswer,
	CRON_ALLOWANCE_MS,
} from "./health.ts";
import { startAlertDiagnoses, startAskedDiagnosis } from "./issue-diagnoses.ts";
import { isDigestHour, nextDigestHour, startWeeklyDigests } from "./findings-digests.ts";
import { sendIssueNotices } from "./issue-notices.ts";
import { placedEnv } from "./jurisdiction.ts";
import { offeredEnv, productsFor } from "./products.ts";
import { bucketAssets } from "./slot-assets.ts";
import { slotGatesOf, workflowRenders } from "./slot-browser.ts";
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
import { type CaptureMessage, ingestQueuesOf, isCaptureBatch, spillsOf } from "./ingest-queue.ts";
import {
	consumeDeadLetters,
	DEAD_LETTER_SUFFIX,
	deadStoreOf,
	deadLetterDays,
	deadLetterDaysAtLeast,
	inQueueMs,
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
import { labSocket } from "./lab-buffer.ts";
import { handleLabK2 } from "./lab-k2.ts";
import { stateSecretOf } from "./secrets.ts";
import { tokenCheck } from "./tokens.ts";
import type { Env } from "./env.ts";
import {
	burialOf,
	canHide,
	capture,
	consumeCaptures,
	consumerOptionsOf,
	countOf,
	emailKeyOf,
	erasedGateOf,
	exceptionsOf,
	forgetMatching,
	ingestDepsOf,
	internalEventsOf,
	projectsOf,
	quotasOf,
	SITE_REQUESTS,
	varsOf,
} from "./capture.ts";

/** The message an erasure sends itself, delayed, for its second hiding (`rehideNow`). */
export const REHIDE_MESSAGE = { kind: "erasure_rehide" } as const;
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
export function questionOptions(env: Env, project: string): ApiOptions {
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

/** Where the deployment's model calls go (§5.43): the network, the `AI` binding, and AI Gateway where named. */
export function modelTransportOf(env: Env): ModelTransport {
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
export function dailyRunsOf(env: Pick<Env, "EVALUATION_DAILY_RUNS">): number {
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
export function evaluationCapture(env: Env, ctx: ExecutionContext) {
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
			if (kept) forgetMatching(project);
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
export function warehouseTables(env: Env) {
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
	namespace: NonNullable<Env["WAREHOUSE"]>,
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
export function projectWarehouse(
	env: Env,
	namespace: NonNullable<Env["WAREHOUSE"]>,
	project: string,
): ReturnType<typeof objectWarehouse> {
	const store = objectWarehouse(namespace, project);
	const keeper = projectsOf(env).defaultProject.id;
	if (keeper === project) return store;
	const rates = objectWarehouse(namespace, keeper);
	return { ...store, ratesMeta: () => rates.ratesMeta() };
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
 * Each project's live alerts whose newest hour held to the committed table
 * was over 5% apart (API.md §5.29), for `/v0/health`; none without the
 * library object.
 */
function liveDriftOf(env: Env): (() => Promise<LiveDrift[]>) | undefined {
	const { LIBRARY } = env;
	if (!LIBRARY) return undefined;
	return async () =>
		(
			await Promise.all(
				projectsOf(env)
					.list()
					.map(async (project) =>
						(await objectLibrary(LIBRARY, project.id).liveDrifted()).map((drift) => ({
							...drift,
							project: project.id,
						})),
					),
			)
		).flat();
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
export async function botFactsOf(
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

/** The key destinations' secret inputs are sealed with, read once an isolate; null without it. */
let box: { key: string; box: Promise<SecretBox> } | undefined;

export async function boxOf(env: Pick<Env, "ENCRYPTION_KEY">): Promise<SecretBox | null> {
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
 * What the main module hands on (index.ts): every request but capture's and
 * flags', every queue's batch but capture's, and the cron.
 */
export const worker = {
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
								slack:
									env.SLACK_CLIENT_ID && env.SLACK_CLIENT_SECRET && env.AUTH_ISSUER
										? {
												clientId: env.SLACK_CLIENT_ID,
												clientSecret: env.SLACK_CLIENT_SECRET,
												redirect: new URL("/slack/callback", env.AUTH_ISSUER).href,
											}
										: undefined,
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
			health: () => healthNow(env, Date.now(), budgetsOf(env), liveDriftOf(env)),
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

		// Everything else is PostHog's capture and flags, as the main module answers them (capture.ts).
		return capture(request, env, ctx, products);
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
		// Capture's queue (ingest-queue.ts): each request's batch, ingested, as the main module does (capture.ts).
		if (isCaptureBatch(batch)) {
			await consumeCaptures(batch, env, ctx);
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
		// A live alert's notices its library object's alarm sent (§5.29): handed on the same way.
		const liveNotices = batch.messages.filter((message) => isLiveNoticeMessage(message.body));
		if (liveNotices.length > 0) {
			await sendIssueNotices(
				internalEventsOf(env),
				liveNotices as Array<Message<LiveNoticeMessage>>,
			);
			if (liveNotices.length + notices.length === batch.messages.length) return;
		}
		const invocations = batch.messages.filter(
			(message) =>
				!isIssueNoticeMessage(message.body) &&
				!isLiveNoticeMessage(message.body) &&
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

		// Each project's live alerts held to the events table, an hour settled (§5.29).
		if (env.LIBRARY && sql) {
			const { LIBRARY } = env;
			const now = Date.now();
			const hour = settledHour(now);
			for (const project of projects) {
				ctx.waitUntil(
					run
						.part(
							`live_drift:${project.id}`,
							reconcileLiveHour(
								objectLibrary(LIBRARY, project.id),
								(target) =>
									countLiveArrivals(
										varsOf(env, project.id),
										questionOptions(env, project.id),
										target,
										hour,
									),
								hour,
								now,
							),
						)
						.then(
							(reconciled) => {
								if (reconciled.drifted > 0 || reconciled.unread > 0)
									console.log(
										"live alert counts drifted from the table",
										project.id,
										new Date(reconciled.hour).toISOString(),
										reconciled.drifted,
										reconciled.unread,
									);
							},
							(error: unknown) => {
								console.error(
									"live alert counts not reconciled",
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
export function hideDepsOf(env: Env): HideDeps | undefined {
	const { TABLES, R2_CATALOG_TOKEN, R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_SQL_TOKEN } = env;
	if (
		!canHide(env) ||
		!TABLES ||
		!R2_CATALOG_TOKEN ||
		!R2_SQL_ACCOUNT_ID ||
		!R2_SQL_BUCKET ||
		!R2_SQL_TOKEN
	)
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
export function replayOf(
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

/** The `Tokens` entrypoint's answer (index.ts): whether a signed-in person's API token is still live (tokens.ts). */
export function tokenAnswer(request: Request, env: Env): Promise<Response> {
	const { TOKENS } = env;
	return tokenCheck(
		request,
		TOKENS ? objectTokenStore(TOKENS) : undefined,
		projectsOf(env).defaultProject.id,
		Date.now(),
	);
}
