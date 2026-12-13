/**
 * An ad account's read as a Cloudflare Workflow (`AD_READS`): `read.ts`'s
 * steps, each kept once it succeeds. A step that throws — a platform's
 * 5xx, a network failure, the catalog's conflict — is retried five times
 * with an exponential backoff from 30 seconds; a platform's refusal never
 * throws (`read.ts`). Its sleeps are the Workflow's own, costing nothing
 * while they wait. A Search Console property's read (API.md §5.72,
 * `../search/read.ts`) runs in the same Workflow, its params' `source`
 * saying so, as does a project's daily site audit (§5.72,
 * `../audit/read.ts`) and a Bing Webmaster Tools connection's weekly read
 * (§5.72, `../bing/read.ts`).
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
import {
	type AdCredential,
	type AdReadParams,
	adSealedFor,
	type GoogleServiceAccount,
} from "./types.ts";
import { objectSiteAudit } from "../audit/client.ts";
import { runSiteAudit } from "../audit/read.ts";
import { objectBingWebmaster } from "../bing/client.ts";
import { runBingRead } from "../bing/read.ts";
import { type BingCredential, bingSealedFor } from "../bing/types.ts";
import { objectSearchConsole } from "../search/client.ts";
import { runSearchRead } from "../search/read.ts";
import { searchSealedFor } from "../search/types.ts";
import { objectAiVisibility } from "../visibility/client.ts";
import { runAiVisibility } from "../visibility/read.ts";
import { type AiCredential, aiSealedFor } from "../visibility/types.ts";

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
			const where = tables(this.env);
			const target = () => {
				if (!where)
					throw new Error(
						"ad reads write Iceberg tables: set TABLES, R2_CATALOG_TOKEN, R2_SQL_ACCOUNT_ID and R2_SQL_BUCKET",
					);
				return { ...where, project: params.project };
			};
			const opened = async <T>(sealed: string, owner: string): Promise<T> => {
				if (!ENCRYPTION_KEY)
					throw new Error(
						"the account's credential cannot be read: the ENCRYPTION_KEY secret is not set",
					);
				return (await secretBox(ENCRYPTION_KEY)).open<T>(sealed, owner);
			};
			if (params.source === "site_audit") {
				await runSiteAudit(
					workflowAdSteps(step),
					{
						object: objectSiteAudit(ADS, params.project),
						fetch: fetcher(this.env),
						now: Date.now,
						target,
						// URL Inspection asks Google with a Search Console connection's own key.
						...(ENCRYPTION_KEY
							? {
									inspection: {
										credential: (connection: { id: string; sealed: string }) =>
											opened<GoogleServiceAccount>(
												connection.sealed,
												searchSealedFor(params.project, connection.id),
											),
										fetch: fetcher(this.env),
										wait: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
									},
								}
							: {}),
					},
					{ ...params, source: "site_audit" },
				);
				return;
			}
			if (params.source === "bing_webmaster") {
				await runBingRead(
					workflowAdSteps(step),
					{
						object: objectBingWebmaster(ADS, params.project),
						credential: (context) =>
							opened<BingCredential>(
								context.sealed,
								bingSealedFor(params.project, context.connection.id),
							),
						fetch: fetcher(this.env),
						now: Date.now,
						wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
						target,
						warn: (message) => console.warn(message),
					},
					{ ...params, source: "bing_webmaster" },
				);
				return;
			}
			if (params.source === "ai_visibility") {
				await runAiVisibility(
					workflowAdSteps(step),
					{
						object: objectAiVisibility(ADS, params.project),
						credential: (provider, sealed) =>
							opened<AiCredential>(sealed, aiSealedFor(params.project, provider)),
						fetch: fetcher(this.env),
						now: Date.now,
						wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
						target,
					},
					{ ...params, account: "ai_visibility", source: "ai_visibility" },
				);
				return;
			}
			if (params.source === "search_console") {
				await runSearchRead(
					workflowAdSteps(step),
					{
						object: objectSearchConsole(ADS, params.project),
						credential: (context) =>
							opened<GoogleServiceAccount>(
								context.sealed,
								searchSealedFor(params.project, context.connection.id),
							),
						fetch: fetcher(this.env),
						now: Date.now,
						wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
						target,
					},
					{ ...params, source: "search_console" },
				);
				return;
			}
			const object = objectAds(ADS, params.project);
			const deps: AdReadDeps = {
				object,
				credential: (context) =>
					opened<AdCredential>(context.sealed, adSealedFor(params.project, context.account.id)),
				fetch: fetcher(this.env),
				now: Date.now,
				wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
				target,
			};
			await runAdRead(workflowAdSteps(step), deps, params);
		}
	};
}
