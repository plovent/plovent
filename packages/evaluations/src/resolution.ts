/**
 * Which provider, model and key a judge runs with: PostHog's model
 * resolution (posthog/temporal/ai_observability/model_resolution.py at
 * 019dfc5109), for an evaluation that names its model (`ExplicitModelSpec`).
 * A pinned key must be one of the project's and in state `ok`; with no key
 * pinned, the project's active key runs the evaluation when it is of the
 * evaluation's provider; with neither, the evaluation needs a key
 * (`provider_key_required`). Workers AI and AI Gateway's catalogue are the
 * deployment's own, Plovent's providers `workers_ai` and `ai_gateway`, and
 * resolve with no key.
 *
 * PostHog reads keys from its database; here they come with the run
 * (`RunContext.keys`, from the definitions copy), each one's config sealed
 * with `ENCRYPTION_KEY` and opened here. A key that cannot be opened — the
 * secret not set, or one it was not sealed with — cannot be used, so it fails
 * as a key in another state does (`key_invalid`). Where PostHog writes a
 * key's `last_used_at`, the run says the key was used (`keyUsed`), which the
 * consumer records once a batch.
 *
 * A failure is PostHog's non-retryable `ApplicationError` with its details,
 * `ModelResolutionError`, which the judge turns into the user's error that
 * turns the evaluation off (`judge.ts`).
 *
 * Not built: an evaluation without a model (PostHog's `DefaultModelSpec`,
 * which runs the active key's provider's default model). The API refuses a
 * judge without one; one kept without one resolves to `no_default_model`,
 * PostHog's error for a configuration it cannot pick a model for.
 */

import type { SecretBox } from "@plovent/secrets";
import type { RunContext } from "./consumer.ts";
import type { ProviderCredentials } from "./models/types.ts";
import { NonRetryableRunError } from "./runerror.ts";
import {
	KEYLESS_PROVIDERS,
	keyBinding,
	type ModelConfiguration,
	type Provider,
	type StoredProviderKey,
} from "./types.ts";

/** What resolving a judge's model reads of its run: the project's keys and its active key. */
export type ResolutionContext = Pick<RunContext, "keys" | "activeKeyId" | "keyUsed">;

/** The details of PostHog's `ApplicationError`, which say what failed: the judge reads them. */
export interface RunErrorDetails {
	error_type: string;
	key_id?: string;
	key_state?: string;
	provider?: string;
	model?: string;
}

/**
 * PostHog's non-retryable `ApplicationError(message, details)`: a run that
 * cannot succeed as the evaluation stands. The judge makes a user's error of
 * one whose `error_type` names a user's spec (`errors.ts`); the consumer drops
 * any other at once, as PostHog's workflow fails.
 */
export class ModelResolutionError extends NonRetryableRunError {
	override name = "ModelResolutionError";
	readonly details: RunErrorDetails;
	constructor(message: string, details: RunErrorDetails, options?: { cause?: unknown }) {
		super(message, details.error_type);
		this.details = details;
		if (options && "cause" in options) this.cause = options.cause;
	}
}

/** PostHog's `ResolvedModel`: the provider and model a judge runs, and the key it runs with, opened. */
export interface ResolvedModel {
	provider: Provider;
	model: string;
	/** The project's key it runs with; null for Workers AI and AI Gateway's catalogue, which take none. */
	key: StoredProviderKey | null;
	/** The key's config, opened; null without a key, or for a key kept without a config. */
	credentials: ProviderCredentials | null;
}

/** PostHog's `is_byok`: whether the judge runs with a key of the project's. */
export const isByok = (resolved: Pick<ResolvedModel, "key">): boolean => resolved.key !== null;

/** Whether a provider is the deployment's own, which takes no key: `workers_ai` or `ai_gateway`. */
export const isKeylessProvider = (provider: string): boolean =>
	(KEYLESS_PROVIDERS as readonly string[]).includes(provider);

/**
 * Why a key that is not `ok` cannot be used (`_UNUSABLE_KEY_MESSAGES`): one
 * never checked, one the provider refused and one that failed are fixed in
 * different ways, so each says its own.
 */
const UNUSABLE_KEY_MESSAGES: Readonly<Record<string, string>> = {
	unknown:
		"This API key has not been validated yet. Validate it in AI observability settings, then re-enable this evaluation.",
	invalid:
		"This API key was rejected by the provider. Re-validate it, or replace it, then re-enable this evaluation.",
	error:
		"This API key last failed with a provider error. Check its status in AI observability settings, then re-validate it.",
};

/** A state added later still says something rather than nothing. */
const UNUSABLE_KEY_FALLBACK =
	"This API key cannot be used. Re-validate it, or replace it, then re-enable this evaluation.";

const UNSET_ENCRYPTION_KEY_MESSAGE =
	"This API key cannot be opened: the ENCRYPTION_KEY secret is not set. Set it, then re-enable this evaluation.";

const UNOPENED_KEY_MESSAGE =
	"This API key cannot be opened with this deployment's ENCRYPTION_KEY. Enter the key again, then re-enable this evaluation.";

/** PostHog's `_provider_key_required`. */
const providerKeyRequired = (): ModelResolutionError =>
	new ModelResolutionError("Add a provider API key to run this evaluation.", {
		error_type: "provider_key_required",
	});

/** The project's active key (`_active_key`): null where it has none, or the one it names is gone. */
function activeKey(
	context: Pick<ResolutionContext, "keys" | "activeKeyId">,
): StoredProviderKey | null {
	if (context.activeKeyId === null) return null;
	return context.keys.find((key) => key.id === context.activeKeyId) ?? null;
}

/**
 * The key a configuration with no pinned key runs with
 * (`active_key_fallback`): the project's active key where it is of the
 * evaluation's provider, else none. Usable or not: the caller checks.
 */
export function activeKeyFallback(
	context: Pick<ResolutionContext, "keys" | "activeKeyId">,
	provider: string,
): StoredProviderKey | null {
	const key = activeKey(context);
	return key !== null && key.provider === provider ? key : null;
}

/** A pinned key, which must still be the project's (`_resolve_key_by_id`). */
function keyById(context: Pick<ResolutionContext, "keys">, keyId: string): StoredProviderKey {
	const key = context.keys.find((candidate) => candidate.id === keyId);
	if (!key)
		throw new ModelResolutionError("Provider key not found.", {
			error_type: "key_not_found",
			key_id: keyId,
		});
	return key;
}

/** A key's config opened with the deployment's box, bound to the key it was sealed for. */
async function openConfig(
	key: StoredProviderKey,
	box: SecretBox | null,
): Promise<ProviderCredentials | null> {
	if (key.encrypted_config === null) return null;
	const unopened = (message: string, cause?: unknown) =>
		new ModelResolutionError(
			message,
			{ error_type: "key_invalid", key_id: key.id },
			cause === undefined ? undefined : { cause },
		);
	if (!box) throw unopened(UNSET_ENCRYPTION_KEY_MESSAGE);
	let opened: unknown;
	try {
		opened = await box.open<unknown>(key.encrypted_config, keyBinding(key.id));
	} catch (error) {
		throw unopened(UNOPENED_KEY_MESSAGE, error);
	}
	if (typeof opened !== "object" || opened === null || Array.isArray(opened))
		throw unopened(UNOPENED_KEY_MESSAGE);
	const config = opened as Record<string, unknown>;
	if (typeof config.api_key !== "string") throw unopened(UNOPENED_KEY_MESSAGE);
	const credentials: ProviderCredentials = { api_key: config.api_key };
	for (const field of ["azure_endpoint", "api_version", "base_url"] as const) {
		const value = config[field];
		if (typeof value === "string") credentials[field] = value;
	}
	return credentials;
}

/**
 * A key made ready to run with (`_ensure_usable`): one that is not `ok` is
 * refused with a message for its state; then its config is opened, and the
 * run says the key was used, as PostHog writes `last_used_at` before the call.
 */
async function usableKey(
	key: StoredProviderKey,
	context: Pick<ResolutionContext, "keyUsed">,
	box: SecretBox | null,
): Promise<{ key: StoredProviderKey; credentials: ProviderCredentials | null }> {
	if (key.state !== "ok")
		throw new ModelResolutionError(
			(Object.hasOwn(UNUSABLE_KEY_MESSAGES, key.state) ? UNUSABLE_KEY_MESSAGES[key.state] : null) ??
				UNUSABLE_KEY_FALLBACK,
			{ error_type: "key_invalid", key_id: key.id, key_state: key.state },
		);
	const credentials = await openConfig(key, box);
	context.keyUsed(key.id);
	return { key, credentials };
}

/**
 * PostHog's `ExplicitModelSpec`: the evaluation pinned its provider and
 * model, and maybe a key; the stored pairing is trusted. A provider the
 * deployment serves itself takes no key, so none is looked for.
 */
export class ExplicitModelSpec {
	readonly provider: Provider;
	readonly model: string;
	readonly providerKeyId: string | null;

	constructor(provider: Provider, model: string, providerKeyId: string | null) {
		this.provider = provider;
		this.model = model;
		this.providerKeyId = providerKeyId;
	}

	async resolve(context: ResolutionContext, box: SecretBox | null): Promise<ResolvedModel> {
		const { provider, model } = this;
		if (isKeylessProvider(provider)) return { provider, model, key: null, credentials: null };
		if (this.providerKeyId)
			return {
				provider,
				model,
				...(await usableKey(keyById(context, this.providerKeyId), context, box)),
			};
		const fallback = activeKeyFallback(context, provider);
		if (fallback === null) throw providerKeyRequired();
		return { provider, model, ...(await usableKey(fallback, context, box)) };
	}
}

/**
 * The spec of an evaluation's model configuration (`model_spec`); null for an
 * evaluation that names no model, which PostHog's `DefaultModelSpec` would
 * run and Plovent does not.
 */
export function modelSpec(configuration: ModelConfiguration | null): ExplicitModelSpec | null {
	if (!configuration) return null;
	return new ExplicitModelSpec(
		configuration.provider,
		configuration.model,
		configuration.provider_key_id ?? null,
	);
}

/**
 * The provider, model and key a judge runs with, its key's config opened;
 * a `ModelResolutionError` where there is none to run with.
 */
export async function resolveModel(
	configuration: ModelConfiguration | null,
	context: ResolutionContext,
	box: SecretBox | null,
): Promise<ResolvedModel> {
	const spec = modelSpec(configuration);
	if (spec === null)
		throw new ModelResolutionError(
			"No default model is available. Set a model on the evaluation.",
			{ error_type: "no_default_model" },
		);
	return spec.resolve(context, box);
}
