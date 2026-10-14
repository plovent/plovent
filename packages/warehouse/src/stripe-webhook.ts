/**
 * Stripe's webhooks for imports (API.md §5.27): how a delivery is checked,
 * what it names, and the endpoint Stripe sends them to, as PostHog keeps
 * one (`products/warehouse_sources/backend/temporal/data_imports/sources/
 * stripe/` at `938cae8f0d`, MIT: `webhook_template.py`, and `stripe.py`'s
 * `create_webhook`, `update_webhook_events`, `delete_webhook` and
 * `get_external_webhook_info`; `common/webhook_s3.py`'s `webhook_enabled`),
 * and as Stripe signs one (stripe-python 12.2.0's `WebhookSignature`, MIT).
 *
 * A delivery here is a notice to read its object again, never a row: it only
 * marks `(table, object id)` pending in the imports object, and the table's
 * next drain reads each pending object back from Stripe (`drain.ts`). So
 * nothing of an event — its `created`, its id, its `data.object` — orders or
 * writes anything, as Stripe advises ("Don't use `created` to determine event
 * order… You can also use the API to retrieve any missing objects"), and a
 * duplicate, a replay or a late retry costs one read and cannot restore an
 * older state.
 *
 * Its signature is checked as Stripe specifies, where PostHog's template
 * checks less: every `v1` against every secret still live (a rolled secret
 * stays valid 24 hours), in constant time, the timestamp no more than five
 * minutes old.
 */

import type { SecretBox } from "@plovent/secrets";
import { webhookSealedFor } from "./records.ts";
import {
	callStripe,
	StripeApiError,
	type StripeClient,
	type StripeCredentials,
	type StripeDeps,
	stripeClient,
	STRIPE_MAX_NETWORK_RETRIES,
} from "./stripe-read.ts";
import {
	STRIPE_API_VERSION,
	STRIPE_ENDPOINTS,
	STRIPE_OBJECT_TYPES,
	STRIPE_WEBHOOK_ENDPOINT_EVENTS,
	STRIPE_WEBHOOK_TABLES,
	type StripeEndpointName,
	stripeTableEvents,
} from "./stripe.ts";

/** How old a delivery's timestamp may be, in seconds: the libraries' default (`DEFAULT_TOLERANCE`). */
export const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;
/** How long a rolled signing secret stays valid beside its successor: Stripe's longest overlap. */
export const STRIPE_SECRET_OVERLAP_MS = 24 * 60 * 60 * 1000;
/** The largest body taken, in bytes, as PostHog's webhook route takes (`cdp-api.ts`). */
export const STRIPE_WEBHOOK_MAX_BODY_BYTES = 512_000;
/** Objects a drain claims, reads and commits at a time. */
export const STRIPE_DRAIN_BATCH = 500;
/** How often a webhook table drains unless told: hourly (decision 4). */
export const WEBHOOK_SYNC_FREQUENCY_SECONDS = 60 * 60;
/** What the endpoint is called at Stripe, as PostHog calls its own. */
export const STRIPE_WEBHOOK_DESCRIPTION = "plovent data warehouse webhook";

/** PostHog's template's answers, word for word, and this route's own beside them. */
export const WEBHOOK_TEXTS = {
	noSecret: "Signing secret not configured, delivery dropped",
	missingSignature: "Missing signature",
	unparseable: "Could not parse signature",
	badSignature: "Bad signature",
	tolerance: "Timestamp outside the tolerance zone",
	invalidPayload: "Invalid payload",
	noObjectType: "No object type found, skipping",
	unmapped: (objectType: string) => `No schema mapping for object type: ${objectType}, skipping`,
	otherAccount: "Event for another Stripe account, skipping",
	otherMode: "Event from the other of Stripe's modes, skipping",
	noObjectId: "No object id found, skipping",
} as const;

// ---- Signatures (stripe-python's `WebhookSignature`) ------------------------------

export interface StripeSignatureHeader {
	timestamp: number;
	/** Every `v1`: one per live secret after a roll. `v0` and other schemes are not read. */
	signatures: string[];
}

/**
 * The header's timestamp and every `v1` signature
 * (`_get_timestamp_and_signatures`), parts trimmed as PostHog's template
 * trims them; null where it has no whole-number `t` or no `v1`.
 */
export function parseStripeSignature(header: string): StripeSignatureHeader | null {
	let timestamp: number | null = null;
	const signatures: string[] = [];
	for (const part of header.split(",")) {
		const trimmed = part.trim();
		const at = trimmed.indexOf("=");
		if (at <= 0) continue;
		const key = trimmed.slice(0, at);
		const value = trimmed.slice(at + 1);
		if (key === "t" && timestamp === null) {
			if (!/^\d{1,15}$/.test(value)) return null;
			timestamp = Number(value);
		} else if (key === "v1" && value !== "") signatures.push(value);
	}
	return timestamp === null || signatures.length === 0 ? null : { timestamp, signatures };
}

const encoder = new TextEncoder();

const hex = (bytes: ArrayBuffer) =>
	[...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** `t.` and the raw body, the bytes Stripe signs. */
function signedPayload(timestamp: number, payload: string | Uint8Array): Uint8Array {
	const head = encoder.encode(`${timestamp}.`);
	const body = typeof payload === "string" ? encoder.encode(payload) : payload;
	const out = new Uint8Array(head.length + body.length);
	out.set(head);
	out.set(body, head.length);
	return out;
}

/** The `v1` signature of a payload at a time, hex (`_compute_signature` of `"%d.%s" % (t, payload)`). */
export async function stripeSignature(
	secret: string,
	timestamp: number,
	payload: string | Uint8Array,
): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	return hex(await crypto.subtle.sign("HMAC", key, signedPayload(timestamp, payload)));
}

/** Workers' `crypto.subtle.timingSafeEqual`, which Node's crypto lacks. */
type TimingSafeSubtle = SubtleCrypto & {
	timingSafeEqual?: (a: Uint8Array, b: Uint8Array) => boolean;
};

/**
 * Whether two signatures are the same, in time that does not depend on where
 * they differ: Workers' `timingSafeEqual`, or, where tests run in Node, a
 * comparison that visits every byte. Lengths are not secret, and a signature
 * of another length is refused before comparing, without throwing.
 */
export function sameSignature(given: string, expected: string): boolean {
	const a = encoder.encode(given);
	const b = encoder.encode(expected);
	if (a.length !== b.length) return false;
	const subtle = crypto.subtle as TimingSafeSubtle;
	if (typeof subtle.timingSafeEqual === "function") return subtle.timingSafeEqual(a, b);
	let difference = 0;
	for (let i = 0; i < a.length; i++) difference |= (a[i] as number) ^ (b[i] as number);
	return difference === 0;
}

/** How a delivery's signature was found: good, or which of PostHog's 400s, or too old. */
export type StripeSignatureOutcome = "ok" | "missing" | "unparseable" | "mismatch" | "expired";

/**
 * A delivery's `Stripe-Signature` checked over its raw bytes
 * (`verify_header`): every `v1` against every live secret, in constant time;
 * then its timestamp, no more than `tolerance` seconds before now, a later
 * one taken, as stripe-python takes it. A tolerance of 0 checks no time.
 */
export async function verifyStripeSignature(
	rawBody: Uint8Array,
	header: string | null,
	secrets: readonly string[],
	nowSeconds: number,
	tolerance: number = STRIPE_SIGNATURE_TOLERANCE_SECONDS,
): Promise<StripeSignatureOutcome> {
	if (header === null || header.trim() === "") return "missing";
	const parsed = parseStripeSignature(header);
	if (parsed === null) return "unparseable";
	let matched = false;
	for (const secret of secrets) {
		const expected = await stripeSignature(secret, parsed.timestamp, rawBody);
		// Every signature compared, a match or not, so the time taken tells nothing.
		for (const signature of parsed.signatures) {
			if (sameSignature(signature, expected)) matched = true;
		}
	}
	if (!matched) return "mismatch";
	if (tolerance > 0 && parsed.timestamp < nowSeconds - tolerance) return "expired";
	return "ok";
}

// ---- Signing secrets ---------------------------------------------------------------

/** A signing secret and when it stops being taken: never, until another is set. */
export interface WebhookSecret {
	secret: string;
	added_at: number;
	expires_at: number | null;
}

/** The secrets a delivery may be signed with at `now`. */
export function liveWebhookSecrets(secrets: readonly WebhookSecret[], now: number): string[] {
	return secrets
		.filter((one) => one.expires_at === null || one.expires_at > now)
		.map((one) => one.secret);
}

/**
 * A secret set, as Stripe rolls one: those before it stay valid 24 hours
 * more, at most, and those past their time are dropped. The same secret set
 * again changes nothing.
 */
export function withWebhookSecret(
	secrets: readonly WebhookSecret[],
	secret: string,
	now: number,
): WebhookSecret[] {
	const live = secrets.filter((one) => one.expires_at === null || one.expires_at > now);
	if (live.some((one) => one.secret === secret && one.expires_at === null)) return [...live];
	const until = now + STRIPE_SECRET_OVERLAP_MS;
	return [
		...live
			.filter((one) => one.secret !== secret)
			.map((one) => ({
				...one,
				expires_at: one.expires_at === null ? until : Math.min(one.expires_at, until),
			})),
		{ secret, added_at: now, expires_at: null },
	];
}

/** A source's signing secrets, sealed to it with `ENCRYPTION_KEY`. */
export function sealWebhookSecrets(
	box: SecretBox,
	sourceId: string,
	secrets: readonly WebhookSecret[],
): Promise<string> {
	return box.seal(secrets, webhookSealedFor(sourceId));
}

/** A source's signing secrets, opened; none where nothing is sealed. */
export async function openWebhookSecrets(
	box: SecretBox,
	sourceId: string,
	sealed: string | null,
): Promise<WebhookSecret[]> {
	if (sealed === null) return [];
	return box.open<WebhookSecret[]>(sealed, webhookSealedFor(sourceId));
}

// ---- What a delivery names ------------------------------------------------------------

/** Whose events a source takes: its Connect account's, or the account's own; and its key's mode, where it says. */
export interface DeliveryFilters {
	account: string | null;
	livemode: boolean | null;
}

/** Whether a key is a live one (`sk_live_`, `rk_live_`), a test one, or says neither. */
export function stripeKeyLivemode(key: string | null | undefined): boolean | null {
	if (typeof key !== "string") return null;
	if (/^(sk|rk)_live_/.test(key)) return true;
	if (/^(sk|rk)_test_/.test(key)) return false;
	return null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** What a checked delivery comes to: a notice for an object, or a 200 that skips it, and why. */
export type StripeDelivery =
	| { kind: "skip"; text: string }
	| { kind: "notice"; objectType: string; objectId: string };

/**
 * A checked event's object, or why it is skipped: an event of another
 * Connect account than the source's (or of any, for a source of none), of the
 * other mode than its key's, or with no object type or id. PostHog's template
 * reads only `data.object.object`.
 */
export function stripeDelivery(event: unknown, filters: DeliveryFilters): StripeDelivery {
	const body = isRecord(event) ? event : {};
	const account = typeof body.account === "string" && body.account !== "" ? body.account : null;
	if (account !== filters.account) return { kind: "skip", text: WEBHOOK_TEXTS.otherAccount };
	if (
		filters.livemode !== null &&
		typeof body.livemode === "boolean" &&
		body.livemode !== filters.livemode
	)
		return { kind: "skip", text: WEBHOOK_TEXTS.otherMode };
	const object = isRecord(body.data) && isRecord(body.data.object) ? body.data.object : null;
	const objectType = typeof object?.object === "string" ? object.object : "";
	if (objectType === "") return { kind: "skip", text: WEBHOOK_TEXTS.noObjectType };
	const objectId = typeof object?.id === "string" ? object.id : "";
	if (objectId === "") return { kind: "skip", text: WEBHOOK_TEXTS.noObjectId };
	return { kind: "notice", objectType, objectId };
}

/** The webhook tables an object type is the rows of. */
export function stripeTablesOfObjectType(objectType: string): StripeEndpointName[] {
	return STRIPE_WEBHOOK_TABLES.filter((name) => STRIPE_OBJECT_TYPES[name] === objectType);
}

// ---- Which tables sync by webhook ---------------------------------------------------------

/** Whether a table can sync by webhook here. */
export function isStripeWebhookTable(name: string): boolean {
	return (STRIPE_WEBHOOK_TABLES as readonly string[]).includes(name);
}

/** Why a table cannot sync by webhook here, in the words a refusal uses; null where it can. */
export function stripeWebhookRefusal(name: string): string | null {
	if (isStripeWebhookTable(name)) return null;
	if (name === "TaxId")
		return `${name} can't sync by webhook: Stripe's tax id events are its customers', and this table lists the account's own`;
	if (name === "Discount" || name === "CustomerPaymentMethodHistory")
		return `${name} can't sync by webhook here: only an event's own copy fills it, and Stripe reads none back`;
	return `${name} can't sync by webhook: no Stripe event carries it`;
}

/**
 * Whether a webhook table's run drains what was delivered, rather than reads
 * the table whole (`webhook_enabled`, for a table that can also be polled):
 * only once it is a webhook table whose first read is done, with no reset
 * asked, and its source has a webhook.
 */
export function webhookDrainable(state: {
	webhookExists: boolean;
	isWebhook: boolean;
	initialSyncComplete: boolean;
	resetPipeline: boolean;
}): boolean {
	return (
		state.isWebhook && state.initialSyncComplete && !state.resetPipeline && state.webhookExists
	);
}

/**
 * The events the tables need that the endpoint is not sent: none where it is
 * sent every event (`*`). Each table's own, by the objects they carry, so a
 * Subscription table needs `customer.subscription.*`, where PostHog's daily
 * check looks for `subscription.*`, which Stripe has none of.
 */
export function missingStripeWebhookEvents(
	enabledEvents: readonly string[] | null,
	tables: readonly string[],
): string[] {
	const enabled = new Set(enabledEvents ?? []);
	if (enabled.has("*")) return [];
	const wanted = new Set(
		tables
			.filter((name): name is StripeEndpointName =>
				(STRIPE_ENDPOINTS as readonly string[]).includes(name),
			)
			.flatMap((name) => stripeTableEvents(name)),
	);
	return [...wanted].filter((event) => !enabled.has(event)).sort();
}

/** Where Stripe delivers a source's webhook. */
export function stripeWebhookUrl(publicUrl: string, sourceId: string): string {
	return `${publicUrl.replace(/\/+$/, "")}/v0/webhooks/stripe/${encodeURIComponent(sourceId)}`;
}

/** Whether a deployment's `PUBLIC_URL` can be a webhook's: Stripe sends only to HTTPS. */
export function isHttpsUrl(value: string | null | undefined): value is string {
	if (!value) return false;
	try {
		return new URL(value).protocol === "https:";
	} catch {
		return false;
	}
}

// ---- The endpoint at Stripe (`stripe.py`) -----------------------------------------------------

/** PostHog's messages for a webhook that could not be made, and for those that could not be changed. */
export const WEBHOOK_ERRORS = {
	accountAccess:
		"Stripe rejected the request because your API key isn't authorized for the configured Stripe account. The 'Account id' in your source settings only applies to Stripe Connect platform accounts — remove or correct it if your key belongs directly to the account, then retry. Otherwise, set up the webhook manually below.",
	connectedAccount:
		"Stripe doesn't allow creating a webhook endpoint on a connected account. Set up the webhook manually below, on your platform account in Stripe.",
	limit:
		"Your Stripe account has reached its webhook endpoint limit. Delete an unused endpoint in the Stripe dashboard (Developers → Webhooks) and retry, or set up the webhook manually below.",
	oauth: "The PostHog Stripe app cannot create webhooks. Set up the webhook manually below.",
	permission:
		"Your Stripe API key can't create webhooks. Give it Write access on Webhook endpoints in Stripe, then select Try again, or set up the webhook manually below.",
	other: (error: string) => `Failed to create webhook automatically: ${error}`,
	deletePermission:
		"Your Stripe API key doesn't have permission to delete webhooks. Please delete the webhook manually from your Stripe dashboard.",
	deleteOther: (error: string) => `Failed to delete webhook: ${error}`,
	updatePermission: (events: readonly string[]) =>
		`Your Stripe API key doesn't have permission to update webhooks. Add the 'Write' permission for 'Webhook endpoints' to your API key, or add these events manually: ${events.join(", ")}`,
	updateOther: (error: string) => `Failed to update webhook events automatically: ${error}`,
	readPermission:
		"Your Stripe API key doesn't have permission to read webhooks. Add the 'Read' permission for 'Webhook endpoints' to your API key.",
	readOther: (error: string) => `Failed to check webhook status: ${error}`,
} as const;

/** How a source signs in, for what it may ask of Stripe's webhooks. */
export interface WebhookCredentials extends StripeCredentials {
	authMethod: "api_key" | "oauth";
}

/**
 * Why a source can never make its endpoint, so only setting one up by hand is
 * left (`webhook_creation_blocked_reason`): a Connect account's, which Stripe
 * will not make an endpoint on, and whose events reach a Connect endpoint on
 * the platform; or an OAuth connection's, which Stripe never grants webhook
 * write. Null where nothing says so ahead of trying.
 */
export function webhookCreationBlockedReason(credentials: WebhookCredentials): string | null {
	if (credentials.authMethod === "oauth") return WEBHOOK_ERRORS.oauth;
	if (credentials.stripe_account_id) return WEBHOOK_ERRORS.connectedAccount;
	return null;
}

/** An endpoint as Stripe describes it, and what `webhook_info` shows of it. */
export interface StripeWebhookEndpoint {
	id: string;
	url: string | null;
	enabled_events: string[] | null;
	status: string | null;
	description: string | null;
	created: number | null;
	api_version: string | null;
	/** Only when it is made. */
	secret: string | null;
}

/** A client for the source's key, as PostHog's management calls make one: two retries, the pinned version. */
export function webhookClient(credentials: StripeCredentials, deps: StripeDeps): StripeClient {
	return stripeClient(
		{
			apiKey: credentials.stripe_secret_key,
			account: credentials.stripe_account_id ?? null,
			version: STRIPE_API_VERSION,
			maxNetworkRetries: STRIPE_MAX_NETWORK_RETRIES,
		},
		deps,
	);
}

function endpointOf(json: unknown): StripeWebhookEndpoint {
	const body = isRecord(json) ? json : {};
	const text = (value: unknown) => (typeof value === "string" ? value : null);
	return {
		id: text(body.id) ?? "",
		url: text(body.url),
		enabled_events: Array.isArray(body.enabled_events)
			? body.enabled_events.filter((event): event is string => typeof event === "string")
			: null,
		status: text(body.status),
		description: text(body.description),
		created: typeof body.created === "number" ? body.created : null,
		api_version: text(body.api_version),
		secret: text(body.secret),
	};
}

/** `str()` of the error, as PostHog's messages quote it, a restricted key's run collapsed. */
const errorText = (error: unknown) =>
	error instanceof Error ? error.message : typeof error === "string" ? error : "unknown error";

const isPermission = (error: unknown, text: string) =>
	(error instanceof StripeApiError && error.kind === "PermissionError") ||
	text.toLowerCase().includes("permission") ||
	text.includes("403") ||
	text.toLowerCase().includes("forbidden");

/** An account-access refusal (`_is_stripe_account_access_error`), checked before the permission branch. */
function isAccountAccess(error: unknown, text: string): boolean {
	const code =
		error instanceof StripeApiError
			? (error.code ??
				(isRecord(error.json) && isRecord(error.json.error) ? error.json.error.code : null))
			: isRecord(error)
				? error.code
				: null;
	if (code === "account_invalid") return true;
	const lowered = text.toLowerCase();
	return (
		lowered.includes("does not have access to account") ||
		lowered.includes("application access may have been revoked") ||
		lowered.includes("no such account")
	);
}

/** PostHog's message for an endpoint Stripe would not make (`create_webhook`'s branches, in order). */
export function webhookCreationError(error: unknown, authMethod: "api_key" | "oauth"): string {
	const text = errorText(error);
	if (isAccountAccess(error, text)) return WEBHOOK_ERRORS.accountAccess;
	const lowered = text.toLowerCase();
	if (lowered.includes("connected account") && lowered.includes("webhook endpoint"))
		return WEBHOOK_ERRORS.connectedAccount;
	if (lowered.includes("maximum of") && lowered.includes("webhook endpoint"))
		return WEBHOOK_ERRORS.limit;
	if (isPermission(error, text))
		return authMethod === "oauth" ? WEBHOOK_ERRORS.oauth : WEBHOOK_ERRORS.permission;
	return WEBHOOK_ERRORS.other(text);
}

/** The idempotency key of a source's `n`th endpoint: a lost answer asked again makes no second one. */
export const webhookIdempotencyKey = (sourceId: string, attempt: number) =>
	`plovent-webhook-${sourceId}-${attempt}`;

/** What making an endpoint came to: it, or PostHog's message, and whether Stripe answered at all. */
export type WebhookCreation =
	| { ok: true; endpoint: StripeWebhookEndpoint }
	| { ok: false; error: string; answered: boolean };

/**
 * An endpoint made (`POST /v1/webhook_endpoints`): the source's URL, every
 * event of the pinned list, plovent's description, and no `api_version` — a
 * delivery is read only for its type, account, mode and object's type and
 * id, which no version moves, and Stripe lets an account pin only three
 * endpoints. Its secret comes back with it, and only then.
 */
export async function createStripeWebhookEndpoint(
	client: StripeClient,
	url: string,
	idempotencyKey: string,
	authMethod: "api_key" | "oauth" = "api_key",
): Promise<WebhookCreation> {
	try {
		const made = await callStripe(
			client,
			"POST",
			"/v1/webhook_endpoints",
			{
				url,
				enabled_events: [...STRIPE_WEBHOOK_ENDPOINT_EVENTS],
				description: STRIPE_WEBHOOK_DESCRIPTION,
			},
			{ idempotencyKey },
		);
		return { ok: true, endpoint: endpointOf(made) };
	} catch (error) {
		return {
			ok: false,
			error: webhookCreationError(error, authMethod),
			// A connection lost before an answer may have made it: the same key asks again.
			answered: !(error instanceof StripeApiError && error.kind === "APIConnectionError"),
		};
	}
}

/** What reading an endpoint came to: it, gone (`exists: false`), or why it could not be read. */
export type WebhookRead =
	| { exists: true; endpoint: StripeWebhookEndpoint }
	| { exists: false; error: string | null };

/** An endpoint, by id (`GET /v1/webhook_endpoints/{id}`): gone where Stripe has no such one. */
export async function readStripeWebhookEndpoint(
	client: StripeClient,
	id: string,
): Promise<WebhookRead> {
	try {
		return {
			exists: true,
			endpoint: endpointOf(
				await callStripe(client, "GET", `/v1/webhook_endpoints/${encodeURIComponent(id)}`),
			),
		};
	} catch (error) {
		if (
			error instanceof StripeApiError &&
			error.kind === "InvalidRequestError" &&
			error.code === "resource_missing"
		)
			return { exists: false, error: null };
		const text = errorText(error);
		return {
			exists: false,
			error: isPermission(error, text)
				? WEBHOOK_ERRORS.readPermission
				: WEBHOOK_ERRORS.readOther(text),
		};
	}
}

/**
 * An endpoint's events brought up to what it should be sent
 * (`update_webhook_events`): those missing added, none the user added
 * dropped, and nothing written where it is sent every event or misses none.
 * A refusal is reported, never thrown, so whoever asked can carry on.
 */
export async function reconcileStripeWebhookEvents(
	client: StripeClient,
	endpoint: Pick<StripeWebhookEndpoint, "id" | "enabled_events">,
	desired: readonly string[] = STRIPE_WEBHOOK_ENDPOINT_EVENTS,
): Promise<{ success: boolean; error: string | null; written: boolean }> {
	if (desired.length === 0) return { success: true, error: null, written: false };
	const current = new Set(endpoint.enabled_events ?? []);
	if (current.has("*")) return { success: true, error: null, written: false };
	if (desired.every((event) => current.has(event)))
		return { success: true, error: null, written: false };
	const merged = [...new Set([...current, ...desired])].sort();
	try {
		await callStripe(client, "POST", `/v1/webhook_endpoints/${encodeURIComponent(endpoint.id)}`, {
			enabled_events: merged,
		});
		return { success: true, error: null, written: true };
	} catch (error) {
		const text = errorText(error);
		return {
			success: false,
			error:
				error instanceof StripeApiError && error.kind === "PermissionError"
					? WEBHOOK_ERRORS.updatePermission(desired)
					: WEBHOOK_ERRORS.updateOther(text),
			written: false,
		};
	}
}

/** An endpoint deleted (`DELETE /v1/webhook_endpoints/{id}`): one already gone is deleted too. */
export async function deleteStripeWebhookEndpoint(
	client: StripeClient,
	id: string,
): Promise<{ success: boolean; error: string | null }> {
	try {
		await callStripe(client, "DELETE", `/v1/webhook_endpoints/${encodeURIComponent(id)}`);
		return { success: true, error: null };
	} catch (error) {
		if (
			error instanceof StripeApiError &&
			error.kind === "InvalidRequestError" &&
			error.code === "resource_missing"
		)
			return { success: true, error: null };
		const text = errorText(error);
		return {
			success: false,
			error: isPermission(error, text)
				? WEBHOOK_ERRORS.deletePermission
				: WEBHOOK_ERRORS.deleteOther(text),
		};
	}
}

/**
 * A webhook's state, in PostHog's tab's terms: `needs_setup` while it has no
 * secret, so every delivery is dropped; else the endpoint as Stripe reports
 * it — `missing`, `disabled`, `healthy` — or `unknown` where it could not be
 * read, or was set up by hand.
 */
export function webhookState(
	hasSecret: boolean,
	external: { exists: boolean; status: string | null; error: string | null } | null,
): "needs_setup" | "missing" | "disabled" | "healthy" | "unknown" {
	if (!hasSecret) return "needs_setup";
	if (external === null || external.error) return "unknown";
	if (!external.exists) return "missing";
	if (external.status === "disabled") return "disabled";
	if (external.status === "enabled") return "healthy";
	return "unknown";
}

/** Each webhook table's object type, as `webhook_info`'s `schema_mapping` keys them. */
export function stripeSchemaMappingKey(name: string): string | null {
	return isStripeWebhookTable(name)
		? (STRIPE_OBJECT_TYPES[name as StripeEndpointName] ?? null)
		: null;
}
