/**
 * A Stripe source's webhook (API.md §5.27): the route Stripe delivers to,
 * and PostHog's four actions on it — `create_webhook`, `webhook_info`,
 * `update_webhook_inputs` and `delete_webhook`
 * (`products/warehouse_sources/backend/presentation/views/external_data_source/webhook_setup.py`
 * at `938cae8f0d`, MIT) — with the setup a new source gets
 * (`_auto_register_webhook`) and what a table switched to webhook asks
 * (`_maybe_create_webhook`).
 *
 * PostHog keeps a webhook as a hog function, its signing secret among its
 * inputs, its route a CDP service that hands each delivery to Kafka. Here
 * it is kept on the source (`WarehouseSource.webhook`), the secret sealed
 * with `ENCRYPTION_KEY`, and a delivery, checked, is only noted in the
 * imports object, which answers once the note is durable; the table's next
 * drain reads the object back (`@plovent/warehouse`'s `drain.ts`).
 */

import {
	createStripeWebhookEndpoint,
	deleteStripeWebhookEndpoint,
	type DeliveryCounts,
	isHttpsUrl,
	liveWebhookSecrets,
	mergeSettings,
	missingStripeWebhookEvents,
	openWebhookSecrets,
	readStripeWebhookEndpoint,
	reconcileStripeWebhookEvents,
	sealedFor,
	sealWebhookSecrets,
	sourceTooLarge,
	type SourceWebhook,
	STRIPE_WEBHOOK_MAX_BODY_BYTES,
	stripeCredentialsOf,
	stripeDelivery,
	stripeKeyLivemode,
	stripeSchemaMappingKey,
	stripeWebhookUrl,
	verifyStripeSignature,
	type WarehouseSource,
	type WebhookCredentials,
	webhookClient,
	webhookCreationBlockedReason,
	webhookIdempotencyKey,
	type WebhookRead,
	type WebhookSecret,
	webhookState,
	WEBHOOK_TEXTS,
	withWebhookSecret,
} from "@plovent/warehouse";
import { rowOverflowDetail } from "@plovent/schema";
import { ApiError, invalid, json, notFound } from "./errors.ts";
import type { WarehouseCaller, WarehouseDeps } from "./warehouse.ts";

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

// ---- PostHog's words -----------------------------------------------------------------

const NO_CONFIGURATION = "Source has no configuration";
const NO_INPUTS = "No inputs provided";
const NO_WEBHOOK = "No webhook function found for this source. Create a webhook first.";
const CONFIG_UNREADABLE = "Failed to load source configuration or schemas";
const CONFIG_UNPARSED = "Failed to parse source configuration";
const READ_FAILED =
	"PostHog couldn't read this source's webhook to check its status. Check the source's credentials, then reload.";
const SWITCH_FAILED =
	"Failed to create webhook. You can set up the webhook manually from the Webhook tab.";
const registerFailed = (error: string | null) =>
	`Failed to register webhook on your source: ${error || "Unknown error"}. You can set up the webhook manually from the Webhook tab.`;
const deleteRefused = (names: readonly string[]) =>
	`Cannot delete webhook while tables are using webhook sync: ${names.join(", ")}. Switch them to full refresh, incremental, or disable syncing first.`;

/** The fields a webhook's setup takes (Stripe's `webhookFields`): the signing secret, required. */
const WEBHOOK_FIELDS = ["signing_secret"] as const;

const notSetUp = () =>
	new ApiError(501, {
		type: "server_error",
		code: "not_configured",
		detail:
			"a source's webhook needs PUBLIC_URL, this deployment's HTTPS address, which Stripe delivers to, and the ENCRYPTION_KEY secret its signing secret is sealed with",
	});

// ---- The source, as a webhook needs it --------------------------------------------------

/** What a webhook action is asked with: where the deployment is reached, from `PUBLIC_URL`, and the project's id where it has several. */
export interface WebhookSettings {
	publicUrl: string | null | undefined;
	project?: string | null;
}

/** Where Stripe delivers a source's events: its project named, where the deployment has several (API.md §3.2). */
function webhookUrlOf(publicUrl: string, sourceId: string, settings: WebhookSettings): string {
	const url = stripeWebhookUrl(publicUrl, sourceId);
	return settings.project ? `${url}?project=${encodeURIComponent(settings.project)}` : url;
}

async function sourceAt(deps: WarehouseDeps, id: string): Promise<WarehouseSource> {
	const source = await deps.store.source(id);
	if (!source || source.deleted)
		throw notFound(`there is no external data source with the id ${id}`);
	return source;
}

/** PostHog's `if not source.job_inputs`. */
const hasJobInputs = (source: WarehouseSource) =>
	Object.keys(source.job_inputs).length > 0 || source.sealed !== null;

/** The source's key, its Connect account and how it signs in, its secrets opened as a sync opens them; null where they cannot be. */
async function credentialsOf(
	deps: WarehouseDeps,
	source: WarehouseSource,
): Promise<WebhookCredentials | null> {
	let secrets: Json = {};
	if (source.sealed !== null) {
		if (!deps.box) return null;
		try {
			secrets = await deps.box.open<Json>(source.sealed, sealedFor(source.id));
		} catch {
			return null;
		}
	}
	const settings = mergeSettings(source.job_inputs, secrets);
	const credentials = stripeCredentialsOf(settings);
	const auth = settings.auth_method;
	const selection = isRecord(auth) ? auth.selection : auth;
	return { ...credentials, authMethod: selection === "oauth" ? "oauth" : "api_key" };
}

/**
 * A source kept: every write of one is through here, refused,
 * `limit_exceeded`, where its row would pass what one row of the imports
 * object holds, as Cloudflare would refuse the write.
 */
export async function keepSource(deps: WarehouseDeps, source: WarehouseSource): Promise<void> {
	const over = sourceTooLarge(source);
	if (over) throw invalid("limit_exceeded", rowOverflowDetail("A source", over), over.field);
	await deps.store.putSource(source);
}

/** A source's webhook kept, over the source as it is now. */
async function keepWebhook(
	deps: WarehouseDeps,
	source: WarehouseSource,
	webhook: SourceWebhook | null,
	now: number,
): Promise<void> {
	const fresh = (await deps.store.source(source.id)) ?? source;
	await keepSource(deps, { ...fresh, webhook, updated_at: now });
	forgetWebhookConfig(source.id);
}

async function secretsOf(deps: WarehouseDeps, source: WarehouseSource): Promise<WebhookSecret[]> {
	const sealed = source.webhook?.sealed_secrets ?? null;
	if (sealed === null || !deps.box) return [];
	try {
		return await openWebhookSecrets(deps.box, source.id, sealed);
	} catch {
		return [];
	}
}

/** A secret masked out of what Stripe said, as a source's errors are (`redact_error_message`). */
const masked = (text: string | null, credentials: WebhookCredentials | null) =>
	text && credentials?.stripe_secret_key
		? text.replaceAll(credentials.stripe_secret_key, "***")
		: text;

function clientFor(deps: WarehouseDeps, credentials: WebhookCredentials) {
	if (!deps.stripeFetch) throw notSetUp();
	return webhookClient(credentials, { fetch: deps.stripeFetch });
}

/** Where Stripe delivers a new webhook: the deployment's HTTPS address; 501 without it, or without the key secrets are sealed with. */
function newWebhookUrl(deps: WarehouseDeps, sourceId: string, settings: WebhookSettings): string {
	if (!isHttpsUrl(settings.publicUrl) || !deps.box || !deps.stripeFetch) throw notSetUp();
	return webhookUrlOf(settings.publicUrl, sourceId, settings);
}

const freshWebhook = (url: string, now: number): SourceWebhook => ({
	url,
	endpoint_id: null,
	sealed_secrets: null,
	attempts: 0,
	created_at: now,
	updated_at: now,
});

/** What making an endpoint answers, PostHog's `{success, webhook_url, error, pending_inputs}`, and the webhook to keep. */
interface Made {
	answer: {
		success: boolean;
		webhook_url: string | null;
		error: string | null;
		pending_inputs: string[];
	};
	webhook: SourceWebhook;
}

/**
 * The source's endpoint made at Stripe, its secret sealed with whatever the
 * webhook held: the idempotency key moved on once Stripe answered, so only
 * an answer lost is asked again under the same one.
 */
async function makeEndpoint(
	deps: WarehouseDeps,
	source: WarehouseSource,
	credentials: WebhookCredentials,
	webhook: SourceWebhook,
	now: number,
): Promise<Made> {
	const key = webhookIdempotencyKey(source.id, webhook.attempts + 1);
	const made = await createStripeWebhookEndpoint(
		clientFor(deps, credentials),
		webhook.url,
		key,
		credentials.authMethod,
	);
	if (!made.ok) {
		return {
			answer: {
				success: false,
				webhook_url: webhook.url,
				error: masked(made.error, credentials),
				pending_inputs: [],
			},
			webhook: {
				...webhook,
				attempts: made.answered ? webhook.attempts + 1 : webhook.attempts,
				updated_at: now,
			},
		};
	}
	let sealed = webhook.sealed_secrets;
	if (made.endpoint.secret && deps.box) {
		const secrets = withWebhookSecret(await secretsOf(deps, source), made.endpoint.secret, now);
		sealed = await sealWebhookSecrets(deps.box, source.id, secrets);
	}
	return {
		answer: {
			success: true,
			webhook_url: webhook.url,
			error: null,
			pending_inputs: made.endpoint.secret ? [] : ["signing_secret"],
		},
		webhook: {
			...webhook,
			endpoint_id: made.endpoint.id,
			sealed_secrets: sealed,
			attempts: webhook.attempts + 1,
			updated_at: now,
		},
	};
}

// ---- The actions ----------------------------------------------------------------------

/**
 * `POST /v0/external_data_sources/{id}/create_webhook`: the source's webhook,
 * made where it is not and kept where it is (PostHog's makes another endpoint
 * every time). Its endpoint at Stripe read by id: there, its events
 * reconciled; gone, another made. A connection that can never make one —
 * a Connect account's, an OAuth one's — keeps the webhook's URL, for setting
 * it up by hand, and says why.
 */
export async function createWebhook(
	deps: WarehouseDeps,
	id: string,
	settings: WebhookSettings,
	caller: WarehouseCaller,
) {
	const source = await sourceAt(deps, id);
	if (!hasJobInputs(source)) throw invalid("invalid_input", NO_CONFIGURATION);
	const current =
		source.webhook ?? freshWebhook(newWebhookUrl(deps, source.id, settings), caller.now);
	const credentials = await credentialsOf(deps, source);
	if (!credentials) throw invalid("invalid_input", CONFIG_UNREADABLE);
	const blocked = webhookCreationBlockedReason(credentials);
	if (blocked !== null) {
		if (!source.webhook) await keepWebhook(deps, source, current, caller.now);
		return { success: false, webhook_url: current.url, error: blocked, pending_inputs: [] };
	}
	let webhook = current;
	if (webhook.endpoint_id !== null) {
		const client = clientFor(deps, credentials);
		const read = await readStripeWebhookEndpoint(client, webhook.endpoint_id);
		if (read.exists) {
			// There: its events reconciled, never dropped. A refusal does not undo it.
			await reconcileStripeWebhookEvents(client, read.endpoint);
			const live = liveWebhookSecrets(await secretsOf(deps, source), caller.now);
			return {
				success: true,
				webhook_url: webhook.url,
				error: null,
				pending_inputs: live.length > 0 ? [] : ["signing_secret"],
			};
		}
		if (read.error !== null)
			return {
				success: false,
				webhook_url: webhook.url,
				error: masked(read.error, credentials),
				pending_inputs: [],
			};
		// Deleted at Stripe: another, at the deployment's address now.
		webhook = {
			...webhook,
			url: newWebhookUrl(deps, source.id, settings),
			endpoint_id: null,
			updated_at: caller.now,
		};
	}
	const made = await makeEndpoint(deps, source, credentials, webhook, caller.now);
	await keepWebhook(deps, source, made.webhook, caller.now);
	return made.answer;
}

/**
 * `GET /v0/external_data_sources/{id}/webhook_info`: PostHog's answer, but
 * its hog function: whether there is a webhook, where Stripe sends it, the
 * tables it feeds by object type, its inputs masked, its endpoint as Stripe
 * reports it, the events its tables need that the endpoint is not sent, and
 * the inputs it still needs; and here, its state, its deliveries over the
 * last 24 hours, and the objects each table has waiting to be read.
 */
export async function webhookInfo(deps: WarehouseDeps, id: string, caller: WarehouseCaller) {
	const source = await sourceAt(deps, id);
	const credentials = hasJobInputs(source) ? await credentialsOf(deps, source) : null;
	const blocked = credentials ? webhookCreationBlockedReason(credentials) : null;
	const schemas = await deps.store.schemas(source.id);
	const status = await deps.store.webhookStatus(source.id, caller.now - DAY_MS);
	const names = new Map(schemas.map((schema) => [schema.id, schema.name]));
	const pending = Object.fromEntries(
		Object.entries(status.pending).map(([schemaId, n]) => [names.get(schemaId) ?? schemaId, n]),
	);
	const deliveries = {
		...status.deliveries,
		last_received_at:
			status.deliveries.last_received_at === null
				? null
				: new Date(status.deliveries.last_received_at).toISOString(),
	};
	const webhook = source.webhook;
	if (!webhook) {
		return {
			supports_webhooks: true,
			exists: false,
			auto_creation_blocked_reason: blocked,
			state: null,
			webhook_url: null,
			schema_mapping: {},
			inputs: {},
			external_status: null,
			missing_events: [],
			missing_inputs: [],
			deliveries,
			pending,
		};
	}
	const tables = schemas.filter((schema) => schema.sync_type === "webhook" && schema.should_sync);
	const live = liveWebhookSecrets(await secretsOf(deps, source), caller.now);
	let external: WebhookRead | null = null;
	if (webhook.endpoint_id !== null && hasJobInputs(source)) {
		external =
			credentials === null || !deps.stripeFetch
				? { exists: false, error: READ_FAILED }
				: await readStripeWebhookEndpoint(clientFor(deps, credentials), webhook.endpoint_id);
	}
	const externalStatus =
		external === null
			? null
			: external.exists
				? {
						exists: true,
						url: external.endpoint.url,
						enabled_events: external.endpoint.enabled_events,
						status: external.endpoint.status,
						description: external.endpoint.description,
						created_at:
							external.endpoint.created === null ? null : String(external.endpoint.created),
						api_version: external.endpoint.api_version,
						error: null,
					}
				: {
						exists: false,
						url: null,
						enabled_events: null,
						status: null,
						description: null,
						created_at: null,
						api_version: null,
						error: masked(external.error, credentials),
					};
	return {
		supports_webhooks: true,
		exists: true,
		auto_creation_blocked_reason: blocked,
		state: webhookState(
			live.length > 0,
			external === null
				? null
				: external.exists
					? { exists: true, status: external.endpoint.status, error: null }
					: { exists: false, status: null, error: external.error },
		),
		webhook_url: webhook.url,
		schema_mapping: Object.fromEntries(
			tables.flatMap((schema) => {
				const key = stripeSchemaMappingKey(schema.name);
				return key === null ? [] : [[key, schema.id]];
			}),
		),
		inputs: live.length > 0 ? { signing_secret: { secret: true } } : {},
		external_status: externalStatus,
		missing_events:
			external?.exists === true
				? missingStripeWebhookEvents(
						external.endpoint.enabled_events,
						tables.map((schema) => schema.name),
					)
				: [],
		missing_inputs: live.length > 0 ? [] : ["signing_secret"],
		deliveries,
		pending,
	};
}

/**
 * `POST /v0/external_data_sources/{id}/update_webhook_inputs`: a signing
 * secret set, as Stripe rolls one: the one before it stays taken 24 hours
 * more. Checked as PostHog checks the inputs, in its words.
 */
export async function updateWebhookInputs(
	deps: WarehouseDeps,
	id: string,
	body: unknown,
	caller: WarehouseCaller,
) {
	const source = await sourceAt(deps, id);
	if (!hasJobInputs(source)) throw invalid("invalid_input", NO_CONFIGURATION);
	const inputs = isRecord(body) ? body.inputs : undefined;
	if (!isRecord(inputs) || Object.keys(inputs).length === 0)
		throw invalid("invalid_input", NO_INPUTS);
	const unknown = Object.keys(inputs).filter(
		(key) => !(WEBHOOK_FIELDS as readonly string[]).includes(key),
	);
	if (unknown.length > 0)
		throw invalid("invalid_input", `Invalid input keys: ${unknown.join(", ")}`);
	const blanked = WEBHOOK_FIELDS.filter((name) => name in inputs && !inputs[name]);
	if (blanked.length > 0)
		throw invalid("invalid_input", `Missing required fields: ${blanked.join(", ")}`);
	const webhook = source.webhook;
	if (!webhook) throw invalid("invalid_input", NO_WEBHOOK);
	if (!deps.box) throw notSetUp();
	const secret = inputs.signing_secret;
	if (typeof secret !== "string")
		throw invalid("invalid", "Not a valid string.", "inputs.signing_secret");
	const secrets = withWebhookSecret(await secretsOf(deps, source), secret.trim(), caller.now);
	await keepWebhook(
		deps,
		source,
		{
			...webhook,
			sealed_secrets: await sealWebhookSecrets(deps.box, source.id, secrets),
			updated_at: caller.now,
		},
		caller.now,
	);
	return { success: true };
}

/**
 * `POST /v0/external_data_sources/{id}/delete_webhook`: refused while a
 * table syncs by it, in PostHog's words; else its endpoint deleted at
 * Stripe, as far as Stripe lets it be, and the webhook forgotten whatever
 * Stripe said.
 */
export async function deleteWebhook(deps: WarehouseDeps, id: string, caller: WarehouseCaller) {
	const source = await sourceAt(deps, id);
	const using = (await deps.store.schemas(source.id))
		.filter((schema) => schema.sync_type === "webhook" && schema.should_sync)
		.map((schema) => schema.name);
	if (using.length > 0) throw invalid("invalid_input", deleteRefused(using));
	const webhook = source.webhook;
	if (!webhook) return { success: true, external_deleted: false, error: null };
	if (!hasJobInputs(source) || webhook.endpoint_id === null) {
		await keepWebhook(deps, source, null, caller.now);
		return { success: true, external_deleted: false, error: null };
	}
	const credentials = await credentialsOf(deps, source);
	if (!credentials) throw invalid("invalid_input", CONFIG_UNPARSED);
	const deleted = await deleteStripeWebhookEndpoint(
		clientFor(deps, credentials),
		webhook.endpoint_id,
	);
	await keepWebhook(deps, source, null, caller.now);
	return {
		success: true,
		external_deleted: deleted.success,
		error: deleted.success ? null : masked(deleted.error, credentials),
	};
}

// ---- What other actions ask of a webhook -------------------------------------------------

/**
 * A new source's webhook, made where it can be (decision 2; PostHog's
 * `_auto_register_webhook`): not asked out of it (`"webhook": false`), the
 * deployment reached over HTTPS, and a table that syncs that webhooks can
 * keep. A connection that can never make one says why, and keeps nothing;
 * so does one Stripe refuses. Null where nothing was tried.
 */
export async function webhookForNewSource(
	deps: WarehouseDeps,
	source: WarehouseSource,
	credentials: WebhookCredentials,
	settings: WebhookSettings,
	now: number,
): Promise<Made | { answer: Made["answer"]; webhook: null } | null> {
	if (!isHttpsUrl(settings.publicUrl) || !deps.box || !deps.stripeFetch) return null;
	const blocked = webhookCreationBlockedReason(credentials);
	if (blocked !== null)
		return {
			answer: { success: false, webhook_url: null, error: blocked, pending_inputs: [] },
			webhook: null,
		};
	const made = await makeEndpoint(
		deps,
		source,
		credentials,
		freshWebhook(webhookUrlOf(settings.publicUrl, source.id, settings), now),
		now,
	);
	if (!made.answer.success) return { answer: { ...made.answer, webhook_url: null }, webhook: null };
	return made;
}

/** The credentials a source is being made with, as its webhook needs them. */
export function credentialsFromConfig(config: Json): WebhookCredentials {
	const auth = config.auth_method;
	const selection = isRecord(auth) ? auth.selection : auth;
	return {
		...stripeCredentialsOf(config),
		authMethod: selection === "oauth" ? "oauth" : "api_key",
	};
}

/**
 * Before a table is switched to webhook (PostHog's `_maybe_create_webhook`):
 * the source's webhook made where it has none — the switch refused, in
 * PostHog's words, where Stripe will not make it, a Connect account's kept
 * for setting up by hand — or, where it has one, its endpoint's events
 * reconciled, which never stops the switch.
 */
export async function webhookForSwitch(
	deps: WarehouseDeps,
	source: WarehouseSource,
	settings: WebhookSettings,
	now: number,
): Promise<void> {
	const webhook = source.webhook;
	const credentials = hasJobInputs(source) ? await credentialsOf(deps, source) : null;
	if (webhook) {
		if (webhook.endpoint_id === null || credentials === null || !deps.stripeFetch) return;
		try {
			const client = clientFor(deps, credentials);
			const read = await readStripeWebhookEndpoint(client, webhook.endpoint_id);
			if (read.exists) await reconcileStripeWebhookEvents(client, read.endpoint);
		} catch {
			// The table is switched all the same; data flows once the endpoint's events are put right.
		}
		return;
	}
	const url = newWebhookUrl(deps, source.id, settings);
	if (credentials === null) throw invalid("invalid_input", SWITCH_FAILED);
	const blocked = webhookCreationBlockedReason(credentials);
	if (blocked !== null) {
		await keepWebhook(deps, source, freshWebhook(url, now), now);
		throw invalid("invalid_input", registerFailed(blocked));
	}
	const made = await makeEndpoint(deps, source, credentials, freshWebhook(url, now), now);
	if (!made.answer.success) throw invalid("invalid_input", registerFailed(made.answer.error));
	await keepWebhook(deps, source, made.webhook, now);
}

/** A deleted source's endpoint deleted at Stripe, as far as it can be: nothing of it fails the delete. */
export async function webhookForDeletedSource(
	deps: WarehouseDeps,
	source: WarehouseSource,
): Promise<void> {
	const webhook = source.webhook;
	forgetWebhookConfig(source.id);
	if (!webhook?.endpoint_id || !hasJobInputs(source) || !deps.stripeFetch) return;
	try {
		const credentials = await credentialsOf(deps, source);
		if (credentials)
			await deleteStripeWebhookEndpoint(clientFor(deps, credentials), webhook.endpoint_id);
	} catch {
		// Best effort, as PostHog's: the source is deleted whatever Stripe says.
	}
}

// ---- The route Stripe delivers to ---------------------------------------------------------

/** What a delivery is checked against: the source's live secrets, whose events it takes, and when this copy is stale. */
interface WebhookConfig {
	/** The project it was read from: a copy serves no other's deliveries. */
	project: string | null;
	secrets: WebhookSecret[];
	account: string | null;
	livemode: boolean | null;
	expires: number;
}

/** Each source's webhook, kept a minute in this isolate: a delivery then costs one call of the imports object. */
const configs = new Map<string, WebhookConfig>();
const CONFIG_TTL_MS = MINUTE_MS;

/** This isolate's copy of a source's webhook dropped: it changed here. Others keep theirs a minute at most. */
export function forgetWebhookConfig(sourceId?: string): void {
	if (sourceId === undefined) configs.clear();
	else configs.delete(sourceId);
}

/** A source's webhook as a delivery is checked against it; null where it has none, or is gone. */
async function loadConfig(
	deps: WarehouseDeps,
	sourceId: string,
	now: number,
	project: string | null,
): Promise<WebhookConfig | null> {
	const source = await deps.store.source(sourceId);
	if (!source || source.deleted || !source.webhook) return null;
	const credentials = hasJobInputs(source) ? await credentialsOf(deps, source) : null;
	const config: WebhookConfig = {
		project,
		secrets: await secretsOf(deps, source),
		account: credentials?.stripe_account_id ?? null,
		livemode: stripeKeyLivemode(credentials?.stripe_secret_key),
		expires: now + CONFIG_TTL_MS,
	};
	// Kept only with a secret to check: a webhook being set up is read each time.
	if (liveWebhookSecrets(config.secrets, now).length > 0) configs.set(sourceId, config);
	else configs.delete(sourceId);
	return config;
}

/** Deliveries this isolate counted and has not yet told the object of, by source; and when it last told it. */
const tallies = new Map<string, { counts: Required<DeliveryCounts>; told: number }>();

function tally(sourceId: string, kind: keyof DeliveryCounts): void {
	const entry = tallies.get(sourceId) ?? {
		counts: { received: 0, dropped: 0, skipped: 0, rejected: 0 },
		told: 0,
	};
	entry.counts[kind] += 1;
	tallies.set(sourceId, entry);
}

/** The counts this isolate holds for a source, taken to tell the object; put back where it did not hear. */
function takeTally(sourceId: string): Partial<DeliveryCounts> {
	const entry = tallies.get(sourceId);
	if (!entry) return {};
	const counts = { ...entry.counts };
	entry.counts = { received: 0, dropped: 0, skipped: 0, rejected: 0 };
	return counts;
}

function putBack(sourceId: string, counts: Partial<DeliveryCounts>): void {
	for (const kind of ["received", "dropped", "skipped", "rejected"] as const)
		for (let n = 0; n < (counts[kind] ?? 0); n++) tally(sourceId, kind);
}

/** The object told what this isolate counted without it, at most once a minute a source. */
async function tellCounts(deps: WarehouseDeps, sourceId: string, now: number): Promise<void> {
	const entry = tallies.get(sourceId);
	if (!entry || now - entry.told < MINUTE_MS) return;
	entry.told = now;
	const counts = takeTally(sourceId);
	try {
		await deps.store.countDeliveries(sourceId, counts);
	} catch {
		putBack(sourceId, counts);
	}
}

/** When this isolate last logged a source's refusals: once a minute, never a body. */
const logged = new Map<string, number>();

function logRefusal(sourceId: string, reason: string, now: number): void {
	if (now - (logged.get(sourceId) ?? 0) < MINUTE_MS) return;
	logged.set(sourceId, now);
	console.warn("stripe webhook refused", sourceId, reason);
}

const text = (status: number, body: string) =>
	new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

/**
 * The raw body, no more than the limit; null where it is more. Read no
 * further than the limit, whatever its `Content-Length` says or does not say:
 * how a body is read before any credential is checked, here and elsewhere.
 */
export async function rawBody(request: Request, limit: number): Promise<Uint8Array | null> {
	const declared = Number(request.headers.get("content-length") ?? Number.NaN);
	if (Number.isFinite(declared) && declared > limit) return null;
	if (!request.body) return new Uint8Array();
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}
	const out = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return out;
}

const SIGNATURE_TEXTS = {
	missing: WEBHOOK_TEXTS.missingSignature,
	unparseable: WEBHOOK_TEXTS.unparseable,
	mismatch: WEBHOOK_TEXTS.badSignature,
	expired: WEBHOOK_TEXTS.tolerance,
} as const;

/**
 * `POST /v0/webhooks/stripe/{source_id}`: a delivery, checked and noted.
 * No token: Stripe's signature is the credential. In turn: 413 for a body
 * over 512,000 bytes; 404 for a source with no webhook; 200 and dropped
 * where the webhook has no secret yet, as PostHog's template drops it ("a
 * 4xx here makes the provider retry for hours"); PostHog's 400s for a
 * signature missing, unreadable or wrong, and for one older than five
 * minutes; 400 for a body that is no JSON; 200 and skipped for another
 * account's event, the other mode's, one with no object type or id, or one
 * no table of the source syncs by webhook; else the object noted pending
 * and 200 `{"status": "ok"}` once the note is durable — 503 where it is
 * not, so Stripe sends it again.
 */
export async function handleStripeWebhook(
	deps: WarehouseDeps | undefined,
	sourceId: string,
	request: Request,
	now: number,
	project: string | null = null,
): Promise<Response> {
	const raw = await rawBody(request, STRIPE_WEBHOOK_MAX_BODY_BYTES);
	if (raw === null) return json({ error: "Request entity too large" }, 413);
	if (!deps) return json({ error: "Not found" }, 404);
	const kept = configs.get(sourceId);
	const cached = kept && kept.project === project ? kept : undefined;
	let config =
		cached && cached.expires > now ? cached : await loadConfig(deps, sourceId, now, project);
	if (config === null) return json({ error: "Not found" }, 404);
	const header = request.headers.get("stripe-signature");
	const check = async (with_: WebhookConfig) => {
		const live = liveWebhookSecrets(with_.secrets, now);
		if (live.length === 0) return null;
		return verifyStripeSignature(raw, header, live, Math.floor(now / 1000));
	};
	let outcome = await check(config);
	// A copy a minute old may predate a secret just set: asked again before refusing.
	if (outcome === "mismatch" && config === cached) {
		config = (await loadConfig(deps, sourceId, now, project)) ?? config;
		outcome = await check(config);
	}
	if (outcome === null) {
		tally(sourceId, "dropped");
		await tellCounts(deps, sourceId, now);
		return text(200, WEBHOOK_TEXTS.noSecret);
	}
	if (outcome !== "ok") {
		tally(sourceId, "rejected");
		logRefusal(sourceId, outcome, now);
		await tellCounts(deps, sourceId, now);
		return text(400, SIGNATURE_TEXTS[outcome]);
	}
	let event: unknown;
	try {
		event = JSON.parse(new TextDecoder().decode(raw));
	} catch {
		tally(sourceId, "rejected");
		logRefusal(sourceId, "payload", now);
		await tellCounts(deps, sourceId, now);
		return text(400, WEBHOOK_TEXTS.invalidPayload);
	}
	const delivery = stripeDelivery(event, { account: config.account, livemode: config.livemode });
	if (delivery.kind === "skip") {
		tally(sourceId, "skipped");
		await tellCounts(deps, sourceId, now);
		return text(200, delivery.text);
	}
	const counts = takeTally(sourceId);
	let noted: { tables: number };
	try {
		noted = await deps.store.recordDelivery(
			sourceId,
			delivery.objectType,
			delivery.objectId,
			counts,
		);
	} catch {
		putBack(sourceId, counts);
		logRefusal(sourceId, "not kept", now);
		return text(503, "The delivery could not be kept; Stripe will send it again");
	}
	const entry = tallies.get(sourceId);
	if (entry) entry.told = now;
	if (noted.tables === 0) return text(200, WEBHOOK_TEXTS.unmapped(delivery.objectType));
	return json({ status: "ok" });
}
