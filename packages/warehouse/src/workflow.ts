/**
 * A sync as a Cloudflare Workflow: `sync.ts`'s steps, each kept once it
 * succeeds and retried where it throws, as PostHog's import activity is
 * retried (`external_data_job.py` at `6e7cc9f`, MIT): three tries for a full
 * refresh, nine for an incremental or append sync, twenty for a source that
 * resumes where it stopped, as Stripe's reads do; the bookkeeping steps
 * without end, a minute apart at most.
 *
 * A failure PostHog calls non-retryable (`handle_non_retryable_error`) is
 * still let through three tries before it ends the sync — a vendor's
 * transient refusal can read like a permanent one — and the third returns
 * it, so the sync fails at once rather than the Workflow failing it.
 */

import { secretBox } from "@plovent/secrets";
import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
	type WorkflowStepConfig,
} from "cloudflare:workers";
import type { SyncParams, WarehouseDO } from "./object.ts";
import { objectWarehouse } from "./object.ts";
import { sealedFor, type WarehouseSchema, type WarehouseSource } from "./records.ts";
import type { SourceRetriever } from "./drain.ts";
import { runSync, type SourceReader, type SyncDeps, type SyncSteps } from "./sync.ts";
import type { ObjectStore, RestCatalog } from "@plovent/iceberg";

/** The tries PostHog's import activity gets, by what it syncs. */
export function attemptsFor(schema: WarehouseSchema, resumable: boolean): number {
	if (resumable) return 20;
	return schema.sync_type === "full_refresh" ? 3 : 9;
}

/** A source's settings with its opened secrets put back where they were, nested ones included (`auth_method.stripe_secret_key`). */
export function mergeSettings(
	settings: Record<string, unknown>,
	secrets: Record<string, unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = { ...settings };
	for (const [key, value] of Object.entries(secrets)) {
		const current = out[key];
		out[key] =
			value !== null &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			current !== null &&
			typeof current === "object" &&
			!Array.isArray(current)
				? mergeSettings(current as Record<string, unknown>, value as Record<string, unknown>)
				: value;
	}
	return out;
}

/** PostHog's tries of a failure it calls non-retryable before it stops trying. */
export const NON_RETRYABLE_ATTEMPTS = 3;

/** An error rebuilt outside its step, its type and message kept. */
const rebuilt = (failed: { name: string; message: string }) =>
	Object.assign(new Error(failed.message), { name: failed.name });

/** The source's reader and how its errors are classified, by source type. */
export interface SourceKit {
	reader: (source: WarehouseSource) => SourceReader;
	classify: SyncDeps["classify"];
	/** Whether the source's reads resume where they stopped. */
	resumable: (source: WarehouseSource) => boolean;
	/** What reads its objects back by id, for a webhook table's drain; none where it has no webhooks. */
	retrieve?: (source: WarehouseSource) => SourceRetriever;
}

/**
 * `sync.ts`'s steps as Workflow steps. A step failing with what `classify`
 * calls non-retryable is retried until its third try, then returns the
 * failure, which is thrown again outside it.
 */
export function workflowSyncSteps(
	step: WorkflowStep,
	attempts: number,
	classify: (error: unknown) => boolean,
): SyncSteps {
	const config = (name: string): WorkflowStepConfig =>
		name.startsWith("batch") || name === "commit" || name.startsWith("commit ")
			? {
					retries: { limit: attempts - 1, delay: "10 seconds", backoff: "exponential" },
					timeout: "30 minutes",
				}
			: {
					retries: { limit: 10_000, delay: "10 seconds", backoff: "linear" },
					timeout: "5 minutes",
				};
	return {
		do: async <T>(name: string, run: () => Promise<T>): Promise<T> => {
			const outcome = (await step.do(name, config(name), async (ctx) => {
				try {
					return { value: await run() } as never;
				} catch (error) {
					if (classify(error) && ctx.attempt >= NON_RETRYABLE_ATTEMPTS) {
						const failed =
							error instanceof Error
								? { name: error.name, message: error.message }
								: { name: "Error", message: String(error) };
						return { failed } as never;
					}
					throw error;
				}
			})) as { value: T } | { failed: { name: string; message: string } };
			if ("failed" in outcome) throw rebuilt(outcome.failed);
			return outcome.value;
		},
	};
}

export interface WarehouseSyncEnv {
	WAREHOUSE?: DurableObjectNamespace<WarehouseDO>;
	ENCRYPTION_KEY?: string;
}

/**
 * The Workflow class a Worker exports, given where tables live and each
 * source's kit; `catalog` and `store` from the Worker's bindings.
 */
export function warehouseSyncWorkflow<Env extends WarehouseSyncEnv>(
	kits: (env: Env) => Record<string, SourceKit>,
	tables: (env: Env) => { catalog: RestCatalog; store: ObjectStore; namespace: string },
) {
	return class WarehouseSyncWorkflow extends WorkflowEntrypoint<Env, SyncParams> {
		override async run(event: WorkflowEvent<SyncParams>, step: WorkflowStep): Promise<void> {
			const params = event.payload;
			const { WAREHOUSE, ENCRYPTION_KEY } = this.env;
			if (!WAREHOUSE) throw new Error("a sync needs the WAREHOUSE object");
			const object = objectWarehouse(WAREHOUSE, params.project);
			const kit = (source: WarehouseSource) => {
				const found = kits(this.env)[source.source_type];
				if (!found) throw new Error(`Source type ${source.source_type} cannot be synced here`);
				return found;
			};
			// The tries depend on the schema, which only the first step reads: look before running.
			const context = await object.startJob(params.jobId);
			if (!context) return;
			const attempts = attemptsFor(context.schema, kit(context.source).resumable(context.source));
			const steps = workflowSyncSteps(
				step,
				attempts,
				(error) => !kit(context.source).classify(context.source, error).retryable,
			);
			const deps: SyncDeps = {
				object,
				credentials: async (source) => {
					if (!source.sealed) return { ...source.job_inputs };
					if (!ENCRYPTION_KEY)
						throw new Error(
							"The source's secrets cannot be read: the ENCRYPTION_KEY secret is not set",
						);
					const secrets = await (
						await secretBox(ENCRYPTION_KEY)
					).open<Record<string, unknown>>(source.sealed, sealedFor(source.id));
					return mergeSettings(source.job_inputs, secrets);
				},
				reader: (source) => kit(source).reader(source),
				retriever: (source) => {
					const retrieve = kit(source).retrieve;
					if (!retrieve) throw new Error(`${source.source_type} tables cannot be read back by id`);
					return retrieve(source);
				},
				classify: (source, error) => kit(source).classify(source, error),
				target: () => tables(this.env),
			};
			await runSync(steps, deps, params);
		}
	};
}
