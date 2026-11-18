/**
 * An ad account's read as a Cloudflare Workflow (`AD_READS`): `read.ts`'s
 * steps, each kept once it succeeds. A step that throws — a platform's
 * 5xx, a network failure, the catalog's conflict — is retried five times
 * with an exponential backoff from 30 seconds; a platform's refusal never
 * throws (`read.ts`). Its sleeps are the Workflow's own, costing nothing
 * while they wait.
 */

import { secretBox } from "@plovent/secrets";
import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
	type WorkflowStepConfig,
} from "cloudflare:workers";
import type { ObjectStore, RestCatalog } from "@plovent/iceberg";
import { type AdsDO, objectAds } from "./object.ts";
import { type AdReadDeps, type AdSteps, runAdRead } from "./read.ts";
import { type AdCredential, type AdReadParams, adSealedFor } from "./types.ts";

export const AD_STEP_CONFIG: WorkflowStepConfig = {
	retries: { limit: 5, delay: "30 seconds", backoff: "exponential" },
	timeout: "15 minutes",
};

/** A Workflow's steps as `read.ts` takes them. */
export function workflowAdSteps(step: WorkflowStep): AdSteps {
	return {
		do: <T>(name: string, run: () => Promise<T>) =>
			step.do(name, AD_STEP_CONFIG, async () => (await run()) as never) as Promise<T>,
		sleep: (name, ms) => step.sleep(name, Math.max(1_000, Math.round(ms))),
	};
}

export interface AdReadEnv {
	ADS?: DurableObjectNamespace<AdsDO>;
	ENCRYPTION_KEY?: string;
}

/** The Workflow class a Worker exports, given where the tables live: `catalog` and `store` from its bindings. */
export function adReadWorkflow<Env extends AdReadEnv>(
	tables: (env: Env) => { catalog: RestCatalog; store: ObjectStore; namespace: string } | undefined,
	fetcher: (env: Env) => typeof fetch = () => (input, init) => fetch(input, init),
) {
	return class AdReadWorkflow extends WorkflowEntrypoint<Env, AdReadParams> {
		override async run(event: WorkflowEvent<AdReadParams>, step: WorkflowStep): Promise<void> {
			const params = event.payload;
			const { ADS, ENCRYPTION_KEY } = this.env;
			if (!ADS) throw new Error("an ad read needs the ADS object");
			const object = objectAds(ADS, params.project);
			const where = tables(this.env);
			const deps: AdReadDeps = {
				object,
				credential: async (context) => {
					if (!ENCRYPTION_KEY)
						throw new Error(
							"the account's credential cannot be read: the ENCRYPTION_KEY secret is not set",
						);
					return (await secretBox(ENCRYPTION_KEY)).open<AdCredential>(
						context.sealed,
						adSealedFor(params.project, context.account.id),
					);
				},
				fetch: fetcher(this.env),
				now: Date.now,
				wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
				target: () => {
					if (!where)
						throw new Error(
							"ad reads write Iceberg tables: set TABLES, R2_CATALOG_TOKEN, R2_SQL_ACCOUNT_ID and R2_SQL_BUCKET",
						);
					return { ...where, project: params.project };
				},
			};
			await runAdRead(workflowAdSteps(step), deps, params);
		}
	};
}
