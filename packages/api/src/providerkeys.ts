/**
 * LLM provider keys (API.md §5.43): kept sealed, answered masked; the
 * project's active key; and the judge models each provider offers. PostHog's
 * provider key API (products/ai_observability/backend/api/provider_keys.py at
 * 019dfc5109: `LLMProviderKeySerializer`, `LLMProviderKeyViewSet`,
 * `LLMProviderKeyValidationViewSet`), its evaluation config
 * (`evaluation_config.py`) and its model list (`models.py`), with the
 * serializer's checks in its fields' order and its messages.
 *
 * A key is checked with its provider by a live call before it is kept, as
 * PostHog's `validate_provider_key` checks it: through the provider's adapter
 * (`@plovent/evaluations`), over the deployment's transport. Its config —
 * the API key, and Azure's endpoint and API version or an OpenAI-compatible
 * base URL — is sealed with `ENCRYPTION_KEY`, bound to the key's id, where
 * PostHog encrypts it with Fernet; what reads show of it (the key masked, the
 * endpoint and base URL) is kept beside it in clear.
 *
 * Keys, the active key and the evaluations that use them travel in the
 * definitions copy ingest and the queue read, so every change here drops it
 * (`route.forget()`), where PostHog signals its workers to reload.
 */

import {
	AI_GATEWAY_JUDGE_MODELS,
	AZURE_DEFAULT_API_VERSION,
	DEFAULT_WORKERS_AI_MODEL,
	DISALLOWED_BASE_URL_MESSAGE,
	DISALLOWED_ENDPOINT_MESSAGE,
	EvaluationValidationError,
	isAllowedAzureEndpoint,
	isAllowedCustomBaseUrl,
	isClefModel,
	KEY_PROVIDERS,
	type KeyCheck,
	keyBinding,
	keyErrorMessage,
	keyPrefixError,
	type KeyProvider,
	listProviderModels,
	maskKeyValue,
	type ModelTransport,
	PROVIDERS,
	type ProviderKeyConfig,
	recommendedProviderModels,
	setEvaluationStatus,
	type StoredEvaluation,
	type StoredEvaluationConfig,
	type StoredProviderKey,
	validateProviderKey,
	validationErrorField,
	WORKERS_AI_JUDGE_MODELS,
} from "@plovent/evaluations";
import type { EvaluationDoc, EvaluationDocKind } from "@plovent/flags";
import type { SecretBox } from "@plovent/secrets";
import { booleanField, charField, choiceField, DRF, objectBody, onlyFields } from "./drf.ts";
import { invalid, json, missingScope, notConfigured, notFound } from "./errors.ts";
import { docRefused, type EvaluationRoute } from "./evaluationroutes.ts";
import { filterContextOf } from "./hogfunctions.ts";
import { iso } from "./time.ts";

/** The project's one evaluation settings document, as the definitions copy reads it. */
const CONFIG_ID = "config";

const NO_BOX =
	"provider keys are kept sealed with ENCRYPTION_KEY, which this deployment has not set";

const NOT_SET_UP = "AI evaluations are not set up on this deployment";

/** What PostHog answers where a key's check throws, as its `validate_provider_key` catches it. */
const CHECK_FAILED = "Validation failed, please try again";

const noKey = (id: string) => notFound(`there is no provider key with the id ${id}`);

type ConfigDoc = StoredEvaluationConfig & { id: string };

// ---- Reading and keeping documents ---------------------------------------

async function keyAt(route: EvaluationRoute, id: string): Promise<StoredProviderKey | null> {
	return (await route.store.evaluationDoc("llm_provider_key", id)) as StoredProviderKey | null;
}

async function keyOf(route: EvaluationRoute): Promise<StoredProviderKey> {
	const key = await keyAt(route, route.id);
	if (!key) throw noKey(route.id);
	return key;
}

/** A document kept, or a 409 where it changed since it was read; a 400 where it would not fit its row. */
async function keep(
	route: EvaluationRoute,
	kind: EvaluationDocKind,
	doc: EvaluationDoc,
	ifUpdatedAt?: number,
): Promise<void> {
	const written = await route.store.putEvaluationDoc(
		kind,
		doc,
		ifUpdatedAt === undefined ? {} : { ifUpdatedAt },
	);
	if ("refused" in written) throw docRefused(written.refused);
}

/** When a change to a document read at `updatedAt` happened: now, and after it, so the order holds. */
const changedAt = (route: EvaluationRoute, updatedAt: number) => Math.max(route.now, updatedAt + 1);

/** The box keys are sealed with: a key cannot be kept, or opened, without it. */
function boxOf(route: EvaluationRoute): SecretBox {
	const box = route.deps?.box;
	if (!box) throw notConfigured(NO_BOX);
	return box;
}

function transportOf(route: EvaluationRoute): ModelTransport {
	if (!route.deps) throw notConfigured(NOT_SET_UP);
	return route.deps.transport;
}

/** A kept key's config, opened; null where it has none or it does not open, as PostHog reads an undecryptable one as empty. */
async function openConfig(
	box: SecretBox,
	key: StoredProviderKey,
): Promise<ProviderKeyConfig | null> {
	if (!key.encrypted_config) return null;
	try {
		return await box.open<ProviderKeyConfig>(key.encrypted_config, keyBinding(key.id));
	} catch {
		return null;
	}
}

// ---- Answers ---------------------------------------------------------------

/** A key as PostHog's serializer answers it: masked, with what of its config is shown. */
function keyOut(key: StoredProviderKey): Record<string, unknown> {
	const azure = key.provider === "azure_openai";
	return {
		id: key.id,
		provider: key.provider,
		name: key.name,
		state: key.state,
		error_message: key.error_message,
		api_key_masked: key.api_key_masked,
		azure_endpoint_display: azure ? key.azure_endpoint : null,
		api_version_display: azure ? key.api_version : null,
		base_url_display: key.provider === "openai_compatible" ? key.base_url : null,
		created_at: iso(key.created_at),
		created_by: key.created_by,
		last_used_at: key.last_used_at === null ? null : iso(key.last_used_at),
	};
}

/** Newest first (`order_by("-created_at")`), a key made in the same ms by its time-ordered id. */
const newestFirst = (a: StoredProviderKey, b: StoredProviderKey) =>
	b.created_at - a.created_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

async function keysOf(route: EvaluationRoute): Promise<StoredProviderKey[]> {
	const keys = (await route.store.evaluationDocs(
		"llm_provider_key",
	)) as unknown as StoredProviderKey[];
	return keys.sort(newestFirst);
}

// ---- The serializer's checks ---------------------------------------------------

/** What a key's write may carry, each field checked as its serializer field checks it. */
interface KeyWrite {
	provider?: KeyProvider;
	name?: string;
	api_key?: string;
	base_url?: string;
	azure_endpoint?: string;
	api_version?: string;
	set_as_active?: boolean;
}

const URL_SCHEMES = new Set(["http:", "https:", "ftp:", "ftps:"]);

/** Django's URL validator's host: an address, `localhost`, or a name under a top-level domain. */
function isUrlHost(hostname: string): boolean {
	if (hostname === "localhost") return true;
	if (hostname.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return true;
	const labels = hostname.replace(/\.$/, "").split(".");
	const top = labels.at(-1) ?? "";
	return labels.length > 1 && /^(?:[\p{L}-]{2,63}|xn--[a-z0-9]{1,59})$/u.test(top);
}

/** DRF's `URLField`: a string Django's URL validator takes, "Enter a valid URL." otherwise. */
function urlField(value: unknown, attr: string): string {
	const text = charField(value, attr) as string;
	let parsed: URL | null = null;
	try {
		parsed = new URL(text);
	} catch {
		// Refused below, as Django refuses it.
	}
	if (
		!parsed ||
		/\s/.test(text) ||
		!URL_SCHEMES.has(parsed.protocol) ||
		!parsed.hostname ||
		!isUrlHost(parsed.hostname)
	)
		throw invalid("invalid", "Enter a valid URL.", attr);
	return text;
}

/**
 * A URL without the `user:password@` its authority may carry
 * (`strip_userinfo`, posthog/security/url_validation.py): the base URL is
 * shown to anyone who may read the key, while the key itself stays masked,
 * so a credential typed into it must not be kept.
 */
export function stripUserinfo(url: string): string {
	return url.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/?#]*@/, "$1");
}

const KEY_FIELDS = [
	"provider",
	"name",
	"api_key",
	"azure_endpoint",
	"api_version",
	"base_url",
	"set_as_active",
];

/**
 * A key's fields read in its serializer's order — provider, name, API key,
 * base URL, Azure endpoint, API version — so the first refusal is the one
 * PostHog's answer names. `existing` is the key a change is made to.
 */
function readKeyFields(
	body: Record<string, unknown>,
	existing: StoredProviderKey | null,
): KeyWrite {
	const write: KeyWrite = {};
	if (body.provider !== undefined) {
		const provider = choiceField(body.provider, KEY_PROVIDERS, "provider");
		// The checks below follow the provider asked for and a change the one kept: one key, one provider.
		if (existing && provider !== existing.provider)
			throw invalid(
				"invalid",
				"A key's provider cannot be changed. Create a new key instead.",
				"provider",
			);
		write.provider = provider;
	} else if (!existing) throw invalid("required", DRF.required, "provider");
	if (body.name !== undefined) write.name = charField(body.name, "name", { max: 255 }) as string;
	else if (!existing) throw invalid("required", DRF.required, "name");
	const provider = write.provider ?? existing?.provider ?? "openai";
	if (body.api_key !== undefined) {
		const apiKey = charField(body.api_key, "api_key", { allowBlank: true }) as string;
		const baseUrl = typeof body.base_url === "string" ? body.base_url : existing?.base_url;
		const refused = keyPrefixError(provider, apiKey, baseUrl);
		if (refused) throw invalid("invalid", refused, "api_key");
		write.api_key = apiKey;
	}
	if (body.base_url !== undefined)
		write.base_url = stripUserinfo(urlField(body.base_url, "base_url"));
	if (body.azure_endpoint !== undefined)
		write.azure_endpoint = urlField(body.azure_endpoint, "azure_endpoint");
	if (body.api_version !== undefined)
		write.api_version = charField(body.api_version, "api_version", { max: 20 }) as string;
	if (body.set_as_active !== undefined)
		write.set_as_active = booleanField(body.set_as_active, "set_as_active") as boolean;
	return write;
}

/** The serializer's `validate`: what holds of the key as a whole, once each field holds. */
function checkKey(write: KeyWrite, existing: StoredProviderKey | null): void {
	if (!existing && write.api_key === undefined)
		throw invalid("invalid", "API key is required when creating a new provider key.", "api_key");
	if (write.api_key === "") throw invalid("invalid", "An API key is required.", "api_key");
	const provider = write.provider ?? existing?.provider;
	if (provider === "azure_openai") {
		const endpoint = write.azure_endpoint;
		if (!endpoint && !existing?.azure_endpoint)
			throw invalid("invalid", "Azure endpoint is required for Azure OpenAI.", "azure_endpoint");
		// The endpoint's own fault, on its field, not the key's.
		if (endpoint && !isAllowedAzureEndpoint(endpoint))
			throw invalid("invalid", `${DISALLOWED_ENDPOINT_MESSAGE}.`, "azure_endpoint");
	}
	if (provider === "openai_compatible") {
		const baseUrl = write.base_url;
		if (!baseUrl && !existing?.base_url)
			throw invalid("invalid", "Base URL is required for OpenAI-compatible providers.", "base_url");
		if (baseUrl && !isAllowedCustomBaseUrl(baseUrl))
			throw invalid("invalid", `${DISALLOWED_BASE_URL_MESSAGE}.`, "base_url");
		// A key moved to a new endpoint would be sent there on its next check: whoever moves it
		// must hold the key, as it is never shown.
		const moves = Boolean(baseUrl) && baseUrl !== (existing ? existing.base_url : null);
		if (existing && moves && !write.api_key)
			throw invalid("invalid", "Enter the API key again when you change the base URL.", "api_key");
	}
}

/**
 * The provider's own config fields of a write (`_pop_provider_config_kwargs`),
 * a stray one for another provider dropped, and Azure's API version set
 * where an endpoint comes without one (`_normalize_azure_config`), so a key
 * keeps saying which version it was made for.
 */
function configFields(provider: KeyProvider, write: KeyWrite): Omit<ProviderKeyConfig, "api_key"> {
	if (provider === "azure_openai") {
		const fields: Omit<ProviderKeyConfig, "api_key"> = {};
		if (write.azure_endpoint) fields.azure_endpoint = write.azure_endpoint;
		if (write.api_version) fields.api_version = write.api_version;
		if (fields.azure_endpoint && !fields.api_version)
			fields.api_version = AZURE_DEFAULT_API_VERSION;
		return fields;
	}
	if (provider === "openai_compatible" && write.base_url) return { base_url: write.base_url };
	return {};
}

/** What a kept key's check is given besides the key (`provider_extra_kwargs`). */
function extraOf(
	provider: KeyProvider,
	config: Omit<ProviderKeyConfig, "api_key">,
): Omit<ProviderKeyConfig, "api_key"> {
	if (provider === "azure_openai")
		return { azure_endpoint: config.azure_endpoint ?? "", api_version: config.api_version ?? "" };
	if (provider === "openai_compatible") return { base_url: config.base_url ?? "" };
	return {};
}

/** The key checked with its provider by a live call: what PostHog's `validate_provider_key` answers. */
async function liveCheck(
	route: EvaluationRoute,
	provider: string,
	apiKey: string,
	extra: Omit<ProviderKeyConfig, "api_key">,
): Promise<KeyCheck> {
	const transport = transportOf(route);
	try {
		return await validateProviderKey(provider, apiKey, extra, transport);
	} catch {
		return ["error", CHECK_FAILED];
	}
}

/** A failed check, on the form field it belongs to: the key's own unless it names another. */
function refusedCheck(provider: string, message: string | null) {
	return invalid(
		"invalid",
		message || "Key validation failed",
		validationErrorField(provider, message) ?? "api_key",
	);
}

/** A key's config sealed, and what reads show of it. */
async function sealed(
	box: SecretBox,
	id: string,
	provider: KeyProvider,
	config: ProviderKeyConfig,
): Promise<
	Pick<
		StoredProviderKey,
		"encrypted_config" | "api_key_masked" | "azure_endpoint" | "api_version" | "base_url"
	>
> {
	const azure = provider === "azure_openai";
	return {
		encrypted_config: await box.seal(config, keyBinding(id)),
		api_key_masked: maskKeyValue(config.api_key),
		azure_endpoint: azure ? (config.azure_endpoint ?? null) : null,
		api_version: azure ? (config.api_version ?? null) : null,
		base_url: provider === "openai_compatible" ? (config.base_url ?? null) : null,
	};
}

// ---- The evaluation config -------------------------------------------------------

/** The project's evaluation settings, made where there are none (`get_or_create`). */
async function configOf(route: EvaluationRoute): Promise<ConfigDoc> {
	const kept = (await route.store.evaluationDoc(
		"evaluation_config",
		CONFIG_ID,
	)) as ConfigDoc | null;
	if (kept) return kept;
	const made: ConfigDoc = {
		id: CONFIG_ID,
		active_provider_key_id: null,
		created_at: route.now,
		updated_at: route.now,
	};
	await keep(route, "evaluation_config", made as unknown as EvaluationDoc);
	return made;
}

/** The settings with their active key, answered as a key is answered (`EvaluationConfigSerializer`). */
async function configOut(route: EvaluationRoute, config: ConfigDoc) {
	const key = config.active_provider_key_id
		? await keyAt(route, config.active_provider_key_id)
		: null;
	return {
		active_provider_key: key ? keyOut(key) : null,
		created_at: iso(config.created_at),
		updated_at: iso(config.updated_at),
	};
}

/** The active key set to `id`, the settings made first where there are none. */
async function setActiveKey(route: EvaluationRoute, id: string | null): Promise<ConfigDoc> {
	const config = await configOf(route);
	const changed: ConfigDoc = {
		...config,
		active_provider_key_id: id,
		updated_at: changedAt(route, config.updated_at),
	};
	await keep(route, "evaluation_config", changed as unknown as EvaluationDoc, config.updated_at);
	return changed;
}

// ---- Keys ----------------------------------------------------------------------------

/** The project's keys, newest first, masked. */
export async function listLlmProviderKeys(route: EvaluationRoute): Promise<Response> {
	return json({ llm_provider_keys: (await keysOf(route)).map(keyOut) });
}

/**
 * Keeps a key, once its provider has taken it (`create`): sealed, `ok`, and
 * the project's active key where asked.
 */
export async function createLlmProviderKey(route: EvaluationRoute): Promise<Response> {
	const box = boxOf(route);
	const body = objectBody(await route.body());
	onlyFields(body, KEY_FIELDS, "A provider key");
	const write = readKeyFields(body, null);
	checkKey(write, null);
	// Making it the active key changes what evaluations run with: PostHog asks evaluation access.
	if (write.set_as_active && !route.holds("evaluation:write"))
		throw missingScope("evaluation:write");
	const provider = write.provider as KeyProvider;
	const apiKey = write.api_key as string;
	const fields = configFields(provider, write);
	const [state, message] = await liveCheck(route, provider, apiKey, fields);
	if (state !== "ok") throw refusedCheck(provider, message);
	const id = route.newId();
	const key: StoredProviderKey = {
		id,
		provider,
		name: write.name as string,
		state,
		error_message: null,
		...(await sealed(box, id, provider, { api_key: apiKey, ...fields })),
		created_at: route.now,
		created_by: route.by,
		last_used_at: null,
		updated_at: route.now,
	};
	await keep(route, "llm_provider_key", key as unknown as EvaluationDoc);
	if (write.set_as_active) await setActiveKey(route, id);
	await route.forget();
	return json(keyOut(key), 201);
}

/** A key, masked. */
export async function llmProviderKey(route: EvaluationRoute): Promise<Response> {
	return json(keyOut(await keyOf(route)));
}

/**
 * Changes a key (`update`): a new API key is checked with the provider,
 * with whatever of its config is not given kept, before it replaces the
 * old; a new Azure endpoint or version alone resets the key to `unknown`,
 * as it may no longer reach the same resource; a rename changes the name.
 */
export async function updateLlmProviderKey(route: EvaluationRoute): Promise<Response> {
	const kept = await keyOf(route);
	const body = objectBody(await route.body());
	onlyFields(
		body,
		KEY_FIELDS.filter((field) => field !== "set_as_active"),
		"A provider key's change",
		{
			set_as_active:
				"only a new key is made active by `set_as_active`; `PATCH /v0/evaluation_config` sets the active key",
		},
	);
	const write = readKeyFields(body, kept);
	checkKey(write, kept);
	const { provider } = kept;
	const fields = configFields(provider, write);
	let changed: StoredProviderKey = { ...kept };
	if (write.api_key) {
		const box = boxOf(route);
		const extra = { ...extraOf(provider, kept as Omit<ProviderKeyConfig, "api_key">), ...fields };
		const [state, message] = await liveCheck(route, provider, write.api_key, extra);
		if (state !== "ok") throw refusedCheck(provider, message);
		const config: ProviderKeyConfig = { api_key: write.api_key };
		if (provider === "azure_openai") {
			config.azure_endpoint = extra.azure_endpoint ?? "";
			config.api_version = extra.api_version ?? "";
		} else if (provider === "openai_compatible") config.base_url = extra.base_url ?? "";
		changed = {
			...changed,
			...(await sealed(box, kept.id, provider, config)),
			state,
			error_message: null,
		};
	} else if (Object.keys(fields).length > 0 && provider === "azure_openai") {
		// The key stays; the resource it reaches may not, so it is checked again before it counts.
		const box = boxOf(route);
		const opened = (await openConfig(box, kept)) ?? { api_key: "" };
		const config: ProviderKeyConfig = { ...opened, ...fields };
		changed = {
			...changed,
			...(await sealed(box, kept.id, provider, config)),
			state: "unknown",
			error_message: null,
		};
	}
	if (write.name !== undefined) changed.name = write.name;
	changed.updated_at = changedAt(route, kept.updated_at);
	await keep(route, "llm_provider_key", changed as unknown as EvaluationDoc, kept.updated_at);
	await route.forget();
	return json(keyOut(changed));
}

/** An evaluation document rewritten, if it has not changed since it was read. */
async function rewrite(route: EvaluationRoute, evaluation: StoredEvaluation): Promise<void> {
	await keep(
		route,
		"evaluation",
		{
			...evaluation,
			updated_at: changedAt(route, evaluation.updated_at),
		} as unknown as EvaluationDoc,
		evaluation.updated_at,
	);
}

/**
 * Deletes a key (`destroy`). With `?replacement_key_id=`, another key of the
 * same provider, whatever its state — the caller chose it — takes over its
 * evaluations, and the active key where it was that. Without one, its
 * evaluations lose their key, the active ones go to `error` with
 * `provider_key_deleted` (a paused one stays as its owner left it), and the
 * active key is cleared where it was this one.
 */
export async function deleteLlmProviderKey(route: EvaluationRoute): Promise<Response> {
	const key = await keyOf(route);
	const replacementId = route.url.searchParams.get("replacement_key_id");
	const evaluations = (await route.store.evaluationDocs(
		"evaluation",
	)) as unknown as StoredEvaluation[];
	const pinned = evaluations.filter(
		(evaluation) => evaluation.model_configuration?.provider_key_id === key.id,
	);
	const config = (await route.store.evaluationDoc(
		"evaluation_config",
		CONFIG_ID,
	)) as ConfigDoc | null;
	const wasActive = config?.active_provider_key_id === key.id;
	// Deleting the active key, or one evaluations run on, changes them: PostHog asks evaluation access.
	if ((wasActive || pinned.length > 0) && !route.holds("evaluation:write"))
		throw missingScope("evaluation:write");
	let moved: StoredEvaluation[];
	let activeKey: string | null = null;
	if (replacementId) {
		const replacement = await keyAt(route, replacementId);
		if (!replacement) throw invalid("invalid", "Replacement key not found", "replacement_key_id");
		if (replacement.id === key.id)
			throw invalid(
				"invalid",
				"Replacement key cannot be the key being deleted",
				"replacement_key_id",
			);
		if (replacement.provider !== key.provider)
			throw invalid(
				"invalid",
				"Replacement key must be from the same provider",
				"replacement_key_id",
			);
		activeKey = replacement.id;
		moved = pinned.map((evaluation) => ({
			...evaluation,
			model_configuration: {
				...(evaluation.model_configuration as NonNullable<StoredEvaluation["model_configuration"]>),
				provider_key_id: replacement.id,
			},
		}));
	} else {
		// Every change made before any is kept: one an evaluation refuses keeps nothing.
		const filters = await filterContextOf(route.store);
		moved = pinned.map((evaluation) => {
			let statused = evaluation;
			if (!evaluation.deleted && evaluation.status === "active") {
				try {
					statused = setEvaluationStatus(
						evaluation,
						{ status: "error", reason: "provider_key_deleted" },
						filters,
					);
				} catch (error) {
					// As PostHog's save refuses it: the delete is answered 400 and nothing changes.
					if (error instanceof EvaluationValidationError)
						throw invalid("invalid", error.message, error.attr ?? undefined);
					throw error;
				}
			}
			return {
				...statused,
				model_configuration: {
					...(evaluation.model_configuration as NonNullable<
						StoredEvaluation["model_configuration"]
					>),
					provider_key_id: null,
				},
			};
		});
	}
	for (const evaluation of moved) await rewrite(route, evaluation);
	if (wasActive) await setActiveKey(route, activeKey);
	await route.store.deleteEvaluationDoc("llm_provider_key", key.id);
	await route.forget();
	return new Response(null, { status: 204 });
}

/** Checks a kept key with its provider again, and keeps what the provider said (`validate`). */
export async function validateLlmProviderKey(route: EvaluationRoute): Promise<Response> {
	const key = await keyOf(route);
	const box = boxOf(route);
	const config = await openConfig(box, key);
	if (!config?.api_key) throw invalid("invalid", "No API key configured for this provider key.");
	const [state, message] = await liveCheck(
		route,
		key.provider,
		config.api_key,
		extraOf(key.provider, config),
	);
	const changed: StoredProviderKey = {
		...key,
		state,
		error_message: keyErrorMessage(message),
		updated_at: changedAt(route, key.updated_at),
	};
	await keep(route, "llm_provider_key", changed as unknown as EvaluationDoc, key.updated_at);
	await route.forget();
	return json(keyOut(changed));
}

/**
 * The evaluations a key runs, and the provider's other `ok` keys they could
 * move to before it is deleted (`dependent_configs`).
 */
export async function llmProviderKeyDependents(route: EvaluationRoute): Promise<Response> {
	const key = await keyOf(route);
	const evaluations = (await route.store.evaluationDocs(
		"evaluation",
	)) as unknown as StoredEvaluation[];
	return json({
		evaluations: evaluations
			.filter(
				(evaluation) =>
					!evaluation.deleted && evaluation.model_configuration?.provider_key_id === key.id,
			)
			.map((evaluation) => ({ id: evaluation.id, name: evaluation.name })),
		alternative_keys: (await keysOf(route))
			.filter(
				(other) => other.provider === key.provider && other.state === "ok" && other.id !== key.id,
			)
			.map((other) => ({ id: other.id, name: other.name, provider: other.provider })),
	});
}

/**
 * Checks a key with its provider without keeping it
 * (`LLMProviderKeyValidationViewSet.create`): the provider's own checks
 * only, as the serializer's do not run, and the form field a failure
 * belongs to.
 */
export async function checkLlmProviderKey(route: EvaluationRoute): Promise<Response> {
	transportOf(route);
	const body = objectBody(await route.body());
	onlyFields(
		body,
		["provider", "api_key", "azure_endpoint", "api_version", "base_url"],
		"A key check",
	);
	const apiKey = body.api_key;
	if (apiKey === undefined || apiKey === null || apiKey === "")
		throw invalid("required", "API key is required.", "api_key");
	if (typeof apiKey !== "string") throw invalid("invalid", DRF.string, "api_key");
	// Only a provider left out is OpenAI; one sent as null is not a provider.
	const provider = body.provider === undefined ? "openai" : body.provider;
	if (typeof provider !== "string" || !(KEY_PROVIDERS as readonly string[]).includes(provider))
		throw invalid(
			"invalid_choice",
			`Invalid provider. Must be one of: ${KEY_PROVIDERS.join(", ")}`,
			"provider",
		);
	const extra: Omit<ProviderKeyConfig, "api_key"> = {};
	const given = (field: string) =>
		typeof body[field] === "string" && body[field] ? body[field] : null;
	if (provider === "azure_openai") {
		const endpoint = given("azure_endpoint");
		const version = given("api_version");
		if (endpoint) extra.azure_endpoint = endpoint;
		if (version) extra.api_version = version;
	} else if (provider === "openai_compatible") {
		const baseUrl = given("base_url");
		if (baseUrl) extra.base_url = baseUrl;
	}
	const [state, message] = await liveCheck(route, provider, apiKey, extra);
	return json({
		state,
		error_message: message,
		error_field: validationErrorField(provider, message),
	});
}

// ---- The active key ------------------------------------------------------------------

/** The project's evaluation settings: its active key (`list`). */
export async function evaluationConfig(route: EvaluationRoute): Promise<Response> {
	return json(await configOut(route, await configOf(route)));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Sets the active key (`set_active_key`): a key of the project's the
 * provider has taken, `ok`, which judges with no key of their own run with.
 */
export async function updateEvaluationConfig(route: EvaluationRoute): Promise<Response> {
	const body = objectBody(await route.body());
	onlyFields(body, ["active_provider_key"], "The evaluation settings");
	const id = body.active_provider_key;
	if (id === undefined) throw invalid("required", DRF.required, "active_provider_key");
	if (id === null) throw invalid("null", DRF.null, "active_provider_key");
	if (typeof id !== "string" || !UUID.test(id))
		throw invalid("invalid", "Must be a valid UUID.", "active_provider_key");
	const key = await keyAt(route, id);
	if (!key) throw notFound("Key not found.");
	if (key.state !== "ok")
		throw invalid(
			"invalid",
			`Cannot activate key with state '${key.state}'. Please validate the key first.`,
			"active_provider_key",
		);
	const config = await setActiveKey(route, key.id);
	await route.forget();
	return json(await configOut(route, config));
}

// ---- The judge models -------------------------------------------------------------------

interface ModelOut {
	id: string;
	provider: string;
	name: string;
	description: string;
	is_recommended: boolean;
}

/** Clef answers a judge's questions with probabilities, and no reasoning. */
const CLEF_DESCRIPTION = "Answers carry no reasoning.";

/** The keyless providers this deployment can run: Workers AI on its `AI` binding, AI Gateway's catalogue through a named gateway. */
function keylessProviders(transport: ModelTransport | null): string[] {
	const providers: string[] = [];
	if (transport?.ai) providers.push("workers_ai");
	if (transport?.gateway && transport.ai) providers.push("ai_gateway");
	return providers;
}

/** A keyless provider's curated judges: Workers AI's (the default recommended, Clef described), AI Gateway's. */
function keylessModels(provider: string, transport: ModelTransport | null): ModelOut[] {
	if (!keylessProviders(transport).includes(provider)) return [];
	if (provider === "workers_ai")
		return WORKERS_AI_JUDGE_MODELS.map(({ model }) => ({
			id: model,
			provider,
			name: model,
			description: isClefModel(model) ? CLEF_DESCRIPTION : "",
			is_recommended: model === DEFAULT_WORKERS_AI_MODEL,
		}));
	return AI_GATEWAY_JUDGE_MODELS.map((model) => ({
		id: model,
		provider,
		name: model,
		description: "",
		is_recommended: true,
	}));
}

/**
 * The models a judge may use (`LLMModelsViewSet.list`): a provider's, or
 * every provider's this deployment offers, with how many each lists and
 * whether it lists any without a key of the project's. With `key_id`, the
 * models that key reaches, its own provider's.
 */
export async function listLlmModels(route: EvaluationRoute): Promise<Response> {
	const transport = route.deps?.transport ?? null;
	let provider = route.url.searchParams.get("provider") || null;
	const keyId = route.url.searchParams.get("key_id") || null;
	if (provider !== null && !(PROVIDERS as readonly string[]).includes(provider))
		throw invalid(
			"invalid_choice",
			`Invalid provider '${provider}'. Must be one of: ${PROVIDERS.join(", ")}. Omit the provider param to list every supported provider.`,
			"provider",
		);
	let key: StoredProviderKey | null = null;
	if (keyId !== null) {
		key = await keyAt(route, keyId);
		if (!key)
			throw notFound(
				`No provider key '${keyId}' in this project. List the team's provider keys first.`,
			);
		if (provider !== null && key.provider !== provider)
			throw invalid(
				"invalid",
				`Key '${keyId}' belongs to provider '${key.provider}', not '${provider}'. Omit the provider param to use the key's own provider.`,
				"key_id",
			);
		provider = key.provider;
	}
	const asked = provider !== null ? [provider] : [...KEY_PROVIDERS, ...keylessProviders(transport)];
	const models: ModelOut[] = [];
	const providers: { provider: string; model_count: number; requires_provider_key: boolean }[] = [];
	for (const candidate of asked) {
		let listed: ModelOut[];
		const keyed = (KEY_PROVIDERS as readonly string[]).includes(candidate);
		if (!keyed) listed = keylessModels(candidate, transport);
		else {
			const recommended = recommendedProviderModels(candidate);
			let ids: string[];
			if (key) {
				const opened = await openConfig(boxOf(route), key);
				ids = await listProviderModels(
					candidate,
					opened?.api_key || null,
					extraOf(key.provider, opened ?? {}),
					transportOf(route),
				);
			} else ids = [...recommended];
			listed = ids.map((id) => ({
				id,
				provider: candidate,
				name: id,
				description: "",
				is_recommended: recommended.has(id),
			}));
		}
		models.push(...listed);
		providers.push({
			provider: candidate,
			model_count: listed.length,
			requires_provider_key: keyed && recommendedProviderModels(candidate).size === 0,
		});
	}
	return json({ models, providers });
}
