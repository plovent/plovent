/**
 * Each source a sync can read, as `workflow.ts` takes it: its reader over
 * the source's settings, how its errors are classified, and whether its
 * reads resume where they stopped. Stripe only, for now.
 */

import { classifySourceError } from "./source-errors.ts";
import {
	getStripeEndpointPermissions,
	type StripeAuthMethod,
	validateStripeSourceCredentials,
} from "./stripe-credentials.ts";
import {
	readStripe,
	retrieveStripeObjects,
	type StripeCredentials,
	type StripeReadState,
} from "./stripe-read.ts";
import type { StripeEndpointName } from "./stripe.ts";
import type { SourceKit } from "./workflow.ts";

/** The pages a sync's step reads from Stripe: about 2,000 rows, a few seconds of a Worker's time. */
export const STRIPE_PAGES_PER_STEP = 20;

/**
 * A Stripe source's settings as the reader takes them: the key where
 * PostHog keeps it, under `auth_method`, or at the top where a config was
 * written flat; and the Connect account, blank meaning none.
 */
export function stripeCredentialsOf(settings: Record<string, unknown>): StripeCredentials {
	const auth = settings.auth_method;
	const nested =
		auth !== null && typeof auth === "object"
			? (auth as Record<string, unknown>).stripe_secret_key
			: undefined;
	const key = nested ?? settings.stripe_secret_key;
	const account = settings.stripe_account_id;
	return {
		stripe_secret_key: typeof key === "string" ? key : "",
		stripe_account_id: typeof account === "string" && account.trim() !== "" ? account.trim() : null,
	};
}

export function stripeKit(deps: { fetch: typeof fetch }): SourceKit {
	return {
		reader: () => async (request) => {
			const syncType = request.schema.sync_type;
			const result = await readStripe(
				{
					credentials: stripeCredentialsOf(request.credentials),
					endpoint: request.schema.name as StripeEndpointName,
					syncType: syncType === "append" || syncType === "incremental" ? syncType : "full_refresh",
					cursor: request.cursor,
					state: request.state as StripeReadState | null,
					pages: STRIPE_PAGES_PER_STEP,
				},
				{ fetch: deps.fetch },
			);
			return { rows: result.rows, state: result.state, seen: result.seen, promote: result.promote };
		},
		// Classified by the error's whole text: Stripe's catch-all matches its class's name.
		classify: (_source, error) => {
			const classified = classifySourceError("Stripe", String(error));
			return { retryable: classified.retryable, userMessage: classified.userMessage };
		},
		resumable: () => true,
		// A webhook table's pending objects, read back by id (`drain.ts`).
		retrieve: () => async (request) =>
			retrieveStripeObjects(
				{
					credentials: stripeCredentialsOf(request.credentials),
					endpoint: request.schema.name as StripeEndpointName,
					ids: request.ids,
				},
				{ fetch: deps.fetch },
			),
	};
}

/** The sources a deployment's syncs read. */
export function sourceKits(deps: { fetch: typeof fetch }): Record<string, SourceKit> {
	return { Stripe: stripeKit(deps) };
}

/** How a Stripe source's settings sign in: an API key unless they say OAuth. */
function stripeAuthOf(settings: Record<string, unknown>): StripeAuthMethod {
	const auth = settings.auth_method;
	const selection =
		auth !== null && typeof auth === "object" ? (auth as Record<string, unknown>).selection : auth;
	return selection === "oauth" ? "oauth" : "api_key";
}

/**
 * What the API asks of a source's settings before it keeps them: whether
 * they reach the source (`validate_credentials`), and that table too where
 * one is named; and why each table cannot be read (`get_endpoint_permissions`).
 * Stripe only, for now; another source is refused by name.
 */
export function sourceChecks(deps: { fetch: typeof fetch }) {
	return {
		validate: async (
			sourceType: string,
			settings: Record<string, unknown>,
			schemaName?: string,
		): Promise<{ ok: true } | { ok: false; message: string }> => {
			if (sourceType !== "Stripe")
				return { ok: false, message: `${sourceType} is not a source this deployment imports` };
			const checked = await validateStripeSourceCredentials(
				{
					credentials: stripeCredentialsOf(settings),
					schemaName: schemaName ?? null,
					authMethod: stripeAuthOf(settings),
				},
				{ fetch: deps.fetch },
			);
			return checked.valid ? { ok: true } : { ok: false, message: checked.message ?? "" };
		},
		permissions: async (
			sourceType: string,
			settings: Record<string, unknown>,
			names: readonly string[],
		): Promise<Record<string, string | null>> =>
			sourceType === "Stripe"
				? getStripeEndpointPermissions(
						{
							credentials: stripeCredentialsOf(settings),
							endpoints: names,
							authMethod: stripeAuthOf(settings),
						},
						{ fetch: deps.fetch },
					)
				: Object.fromEntries(names.map((name) => [name, null])),
	};
}
