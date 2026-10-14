/**
 * A batch export's run as a Cloudflare Workflow: `run.ts`'s steps, each
 * kept once it succeeds and retried where it throws, as PostHog's Temporal
 * activities are (`pipeline/entrypoint.py` at `6e7cc9f`, MIT): with its
 * timeout and backoff, until Workflows' limit of 10,000 tries, where
 * PostHog's never stop. What retrying cannot help, a step returns rather
 * than throws, and the run fails at once.
 */

import {
	type FilterNode,
	batchExportEvents,
	batchExportPersons,
	batchExportPersonsPage,
	DEFAULT_CATALOG,
	R2SqlEngine,
} from "@plovent/query";
import { secretBox } from "@plovent/secrets";
import {
	type WorkflowDelayFunction,
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
	type WorkflowStepConfig,
	type WorkflowTimeoutDuration,
} from "cloudflare:workers";
import { type KeyPair, sealedFor } from "./integrations.ts";
import type { BatchExportsDO } from "./object.ts";
import type { Interval } from "./interval.ts";
import {
	retryable,
	type RunDeps,
	type RunParams,
	runBatchExport,
	type StepKind,
	type Steps,
} from "./run.ts";
import type { BatchExport } from "./types.ts";

export interface BatchExportRunEnv {
	BATCH_EXPORTS?: DurableObjectNamespace<BatchExportsDO>;
	TABLES?: R2Bucket;
	R2_SQL_ACCOUNT_ID?: string;
	R2_SQL_BUCKET?: string;
	R2_SQL_TOKEN?: string;
	ENCRYPTION_KEY?: string;
}

/** PostHog's: an export whose integration is gone fails without retrying. */
export class MissingIntegrationError extends Error {
	override name = "MissingIntegrationError";
}

/** An export's filters, PostHog's list, as the filter tree questions read: all of them; `hogql` as SQL. */
export function filterTreeOf(filters: unknown[] | null): FilterNode | undefined {
	if (!filters?.length) return undefined;
	const all = filters.map((filter) => {
		const one = filter as Record<string, unknown>;
		return (one.type === "hogql" ? { ...one, type: "sql" } : one) as FilterNode;
	});
	return all.length === 1 ? (all[0] as FilterNode) : ({ all } as FilterNode);
}

/** Workflows' most retries of a step. */
const RETRIES = 10_000;

/** PostHog's backoff: from `initial` seconds, doubling, `most` at most. */
const backoff =
	(initial: number, most: number): WorkflowDelayFunction =>
	({ ctx }) =>
		`${Math.min(initial * 2 ** Math.max(ctx.attempt - 1, 0), most)} seconds`;

/** How long a slice's staging or the upload may take, by interval (`_get_config_for_interval`). */
function timeoutOf(kind: StepKind["kind"], interval: Interval): WorkflowTimeoutDuration {
	if (interval === "hour") return kind === "stage" ? "2 hours" : "6 hours";
	if (interval === "day") return kind === "stage" ? "6 hours" : "1 day";
	if (interval === "week") return kind === "stage" ? "1 day" : "3 days";
	return `${Math.max(20, Number(interval.split(" ")[1]))} minutes`;
}

/**
 * A step's timeout and retries, PostHog's: staging backs off to 10 minutes
 * between tries, the upload to an hour; the run's bookkeeping, as its start
 * and finish activities, from 10 seconds to a minute, 5 minutes each.
 */
export function stepConfig(kind?: StepKind): WorkflowStepConfig {
	if (!kind) return { retries: { limit: RETRIES, delay: backoff(10, 60) }, timeout: "5 minutes" };
	return {
		retries: { limit: RETRIES, delay: kind.kind === "stage" ? backoff(1, 600) : backoff(1, 3600) },
		timeout: timeoutOf(kind.kind, kind.interval),
	};
}

/** An error, as a step returns or rethrows it: its type and message, which is what a run keeps. */
interface Thrown {
	name: string;
	message: string;
}

const thrownOf = (error: unknown): Thrown =>
	error instanceof Error
		? { name: error.name, message: error.message }
		: { name: "Error", message: String(error) };

/** An error thrown again outside its step, of its type; marked where its retries ran out. */
const rebuilt = (thrown: Thrown, retriesRanOut: boolean): Error =>
	Object.assign(
		new Error(thrown.message),
		{ name: thrown.name },
		retriesRanOut ? { retriesRanOut } : {},
	);

/**
 * `run.ts`'s steps as Workflow steps. A step failing with what `retryable`
 * refuses returns it, kept like any result, and it is thrown again outside:
 * so the run fails at once, rather than the Workflow failing it.
 */
export function workflowSteps(step: WorkflowStep): Steps {
	return {
		do: async <T>(name: string, run: () => Promise<T>, kind?: StepKind): Promise<T> => {
			let outcome: { value: T } | { failed: Thrown };
			try {
				outcome = (await step.do(name, stepConfig(kind), async () => {
					try {
						return { value: await run() } as never;
					} catch (error) {
						if (retryable(error)) throw error;
						return { failed: thrownOf(error) } as never;
					}
				})) as { value: T } | { failed: Thrown };
			} catch (error) {
				throw rebuilt(thrownOf(error), true);
			}
			if ("failed" in outcome) throw rebuilt(outcome.failed, false);
			return outcome.value;
		},
	};
}

export class BatchExportRunWorkflow<
	Env extends BatchExportRunEnv = BatchExportRunEnv,
> extends WorkflowEntrypoint<Env, RunParams> {
	override async run(event: WorkflowEvent<RunParams>, step: WorkflowStep): Promise<void> {
		const params = event.payload;
		const {
			BATCH_EXPORTS,
			TABLES,
			R2_SQL_ACCOUNT_ID,
			R2_SQL_BUCKET,
			R2_SQL_TOKEN,
			ENCRYPTION_KEY,
		} = this.env;
		if (!BATCH_EXPORTS || !TABLES)
			throw new Error("a batch export's run needs the BATCH_EXPORTS object and the TABLES bucket");
		const object = BATCH_EXPORTS.getByName(`batch-exports:${params.project}`);
		const engine =
			R2_SQL_ACCOUNT_ID && R2_SQL_BUCKET && R2_SQL_TOKEN
				? new R2SqlEngine({
						account_id: R2_SQL_ACCOUNT_ID,
						bucket: R2_SQL_BUCKET,
						token: R2_SQL_TOKEN,
					})
				: null;
		const steps = workflowSteps(step);
		const deps: RunDeps = {
			object: {
				start: async (runId) =>
					(await object.startRun(params.project, runId)) as {
						run: never;
						exported: BatchExport;
					} | null,
				finish: async (runId, change) => {
					await object.finishRun(params.project, runId, change);
				},
				log: async (exportId, runId, level, message) => {
					await object.logRun(params.project, exportId, runId, level, message);
				},
			},
			read: async (exported, start, end, page) => {
				if (!engine)
					throw new Error(
						"batch exports read Basin SQL: set R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET and R2_SQL_TOKEN",
					);
				const config = exported.destination.config;
				const filters = filterTreeOf(exported.filters);
				// The export's project's rows: the tables hold every project's.
				const given = {
					project: params.project,
					catalog: DEFAULT_CATALOG,
					dialect: "r2sql",
				} as const;
				const plan =
					exported.model === "persons"
						? batchExportPersons({ start, end, ...(page ? { page } : {}) }, given)
						: batchExportEvents(
								{
									start,
									end,
									...(config.include_events?.length ? { include: config.include_events } : {}),
									...(config.exclude_events?.length ? { exclude: config.exclude_events } : {}),
									...(filters ? { filters } : {}),
								},
								given,
							);
				const answer = await (engine.streamText as NonNullable<typeof engine.streamText>).call(
					engine,
					plan,
				);
				return answer.rows;
			},
			pageEnd: async (_exported, after, size) => {
				if (!engine)
					throw new Error(
						"batch exports read Basin SQL: set R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET and R2_SQL_TOKEN",
					);
				const plan = batchExportPersonsPage(
					{ after, size },
					{ project: params.project, catalog: DEFAULT_CATALOG, dialect: "r2sql" },
				);
				const [bound] = (await engine.run(plan)).rows;
				const last = bound?.last;
				return {
					last: typeof last === "string" && last !== "" ? last : null,
					ids: Number(bound?.ids ?? 0),
				};
			},
			stage: TABLES,
			credentials: async (exported) => {
				const id = exported.destination.integration;
				const integration = id === null ? null : await object.integration(params.project, id);
				if (!integration)
					throw new MissingIntegrationError("The batch export's integration is gone: give it one");
				if (!ENCRYPTION_KEY)
					throw new Error(
						"The integration's credentials cannot be read: the ENCRYPTION_KEY secret is not set",
					);
				const pair = await (
					await secretBox(ENCRYPTION_KEY)
				).open<KeyPair>(integration.sealed, sealedFor(integration.kind, integration.config.name));
				return {
					accessKeyId: pair.aws_access_key_id,
					secretAccessKey: pair.aws_secret_access_key,
					endpointUrl: integration.config.endpoint_url ?? null,
				};
			},
			fetch: (url, init) => fetch(url, init),
		};
		await runBatchExport(steps, deps, params);
	}
}
