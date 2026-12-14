/**
 * The Worker's Workflows, each loaded when an instance runs (index.ts's
 * `lazyWorkflow`): what each needs of the deployment, as the API's own
 * routes have it (app.ts).
 */

import {
	type ApiOptions,
	readWorkerLogs,
	readWorkerTraces,
	diagnosisReads,
	findingsAskedFor,
	askSaved,
	askSavedSql,
	askSubscribed,
	modelPlanner,
} from "@plovent/api";
import { evaluationBackfillReads, evaluationUnitReadsOf } from "@plovent/api";
import { objectCookielessStore } from "@plovent/cookieless";
import { BatchExportRunWorkflow as BatchExportRunWorkflowBase } from "@plovent/batch-exports";
import { alertCheckWorkflow, objectLibrary, subscriptionDeliveryWorkflow } from "@plovent/library";
import {
	modelRunWorkflow,
	r2Files,
	sourceChecks,
	sourceKits,
	warehouseSyncWorkflow,
} from "@plovent/warehouse";
import { adReadWorkflow } from "@plovent/warehouse/ads";
import { listeningDestinations } from "@plovent/destinations";
import {
	type AggregateDeps,
	callLlmJudge,
	evaluationBackfillsWorkflow,
	evaluationUnitsWorkflow,
	markKeysUsed,
	completeChat,
	type StoredEvaluation,
	type StoredProviderKey,
	unitEmitter,
	unitExecutors,
	utcDay,
} from "@plovent/evaluations";
import { type QueryPlan, R2SqlEngine, textStreamOf } from "@plovent/query";
import {
	type AlertState,
	definitionsOf,
	experimentDailyBytes,
	experimentPointsWorkflow,
	objectFlagStore,
	type PointsKit,
} from "@plovent/flags";
import { forgetDefinitions } from "@plovent/flags";
import { objectIssueStore } from "@plovent/error-tracking";
import { cacheOf } from "./cache.ts";
import { issueDiagnosisWorkflow } from "./issue-diagnoses.ts";
import { findingsDigestWorkflow } from "./findings-digests.ts";
import { placed } from "./jurisdiction.ts";
import { slotGatesOf, slotRenderWorkflow } from "./slot-browser.ts";
import type { Env } from "./env.ts";
import { internalEventsOf, projectZone, projectsOf, varsOf } from "./capture.ts";
import {
	boxOf,
	botFactsOf,
	dailyRunsOf,
	evaluationCapture,
	modelTransportOf,
	projectWarehouse,
	questionOptions,
	replayOf,
	warehouseTables,
} from "./app.ts";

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
