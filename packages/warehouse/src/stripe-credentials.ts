/**
 * Whether a Stripe key works, as PostHog checks it
 * (`products/warehouse_sources/backend/temporal/data_imports/sources/stripe/stripe.py`,
 * `validate_credentials` and `check_endpoint_permissions`, and `source.py`,
 * `StripeSource.validate_credentials` and `get_endpoint_permissions`, at
 * `6e7cc9f`, MIT): one `limit=1` list request an endpoint, a nested
 * endpoint's against its parent's list, whose read scope gates it. A 401
 * stops everything; a 403 is a missing scope, named per endpoint; Stripe
 * failing or unreachable is no verdict on the key.
 *
 * The probes go out as PostHog's do: for no Connect account, and at the API
 * version of the SDK PostHog pins rather than the one syncs pin, as its
 * validation client sets neither.
 */

import {
	cleanStripeErrorMessage,
	isNestedStripeResource,
	requestStripe,
	STRIPE_RESOURCES,
	StripeApiError,
	type StripeClient,
	type StripeCredentials,
	type StripeDeps,
	type StripeListResource,
	type StripeResourceName,
	stripeClient,
} from "./stripe-read.ts";
import { STRIPE_NON_RETRYABLE_ERRORS, STRIPE_WEBHOOK_ONLY } from "./stripe.ts";

/** The version the probes send: Stripe's SDK 12.2.0's own (`_ApiVersion.CURRENT`). */
export const STRIPE_PROBE_API_VERSION = "2025-05-28.basil";

export type StripeAuthMethod = "api_key" | "oauth";

/** The key is valid but can't read these, each named with Stripe's reason (a 403). */
export class StripePermissionError extends Error {
	override name = "StripePermissionError";
	readonly missingPermissions: Readonly<Record<string, string>>;

	constructor(missingPermissions: Record<string, string>) {
		super(`Stripe API key lacks permissions for: ${Object.keys(missingPermissions).join(", ")}`);
		this.missingPermissions = missingPermissions;
	}
}

/** The key itself was refused (a 401), unlike a scope it lacks. */
export class StripeAuthenticationError extends Error {
	override name = "StripeAuthenticationError";
	readonly stripeMessage: string;

	constructor(stripeMessage: string, options?: { cause?: unknown }) {
		super(stripeMessage, options);
		this.stripeMessage = stripeMessage;
	}
}

/** Stripe failed, was unreachable or rate limited the probe: the key may well be fine. */
export class StripeTransientError extends Error {
	override name = "StripeTransientError";
	readonly stripeMessage: string;

	constructor(stripeMessage: string, options?: { cause?: unknown }) {
		super(stripeMessage, options);
		this.stripeMessage = stripeMessage;
	}
}

/**
 * A probe failed some other way, its detail per endpoint; the 403s found
 * before it ride along, so both can be reported at once.
 */
export class StripeValidationError extends Error {
	override name = "StripeValidationError";
	readonly errors: Readonly<Record<string, string>>;
	readonly missingPermissions: Readonly<Record<string, string>>;

	constructor(errors: Record<string, string>, missingPermissions: Record<string, string> = {}) {
		super(`Stripe validation failed for: ${Object.keys(errors).join(", ")}`);
		this.errors = errors;
		this.missingPermissions = missingPermissions;
	}
}

/** The endpoint the key-only check probes: in every restricted key's default scopes, and OAuth's. */
const BASIC_AUTH_PROBE_ENDPOINT = "Customer";

const isWebhookOnly = (name: string) => (STRIPE_WEBHOOK_ONLY as readonly string[]).includes(name);
const isKnown = (name: string): name is StripeResourceName => Object.hasOwn(STRIPE_RESOURCES, name);

/** What a probe lists, and the name it reports under: a nested endpoint as `Nested (Parent)` (`_resolve_to_flat`). */
function resolveToFlat(name: StripeResourceName): {
	display: string;
	resource: StripeListResource;
} {
	const entry = STRIPE_RESOURCES[name];
	if (entry === undefined) throw new Error(`${name} is not a known Stripe resource`);
	if (!isNestedStripeResource(entry)) return { display: name, resource: entry };
	const parent = STRIPE_RESOURCES[entry.parent];
	if (parent === undefined || isNestedStripeResource(parent)) {
		throw new Error(`${name} declares an unregistered parent ${entry.parent}`);
	}
	return { display: `${name} (${entry.parent})`, resource: parent };
}

function probeClient(apiKey: string, deps: StripeDeps): StripeClient {
	return stripeClient({ apiKey, version: STRIPE_PROBE_API_VERSION, maxNetworkRetries: 0 }, deps);
}

/**
 * One `limit=1` list request (`_probe_endpoint`): a missing scope's reason, or
 * another failure's, at most one of them; a 401 and a transient failure are
 * thrown.
 */
async function probe(
	client: StripeClient,
	resource: StripeListResource,
): Promise<{ permission: string | null; error: string | null }> {
	try {
		await requestStripe(client, resource.path, { limit: 1 }, { list: true });
		return { permission: null, error: null };
	} catch (error) {
		if (error instanceof StripeApiError) {
			if (error.kind === "AuthenticationError") {
				throw new StripeAuthenticationError(cleanStripeErrorMessage(error.message), {
					cause: error,
				});
			}
			if (error.kind === "PermissionError") {
				return {
					permission: cleanStripeErrorMessage(error.userMessage || error.message),
					error: null,
				};
			}
			if (
				error.kind === "APIError" ||
				error.kind === "APIConnectionError" ||
				error.kind === "RateLimitError"
			) {
				throw new StripeTransientError(cleanStripeErrorMessage(error.message), { cause: error });
			}
		}
		const text = error instanceof Error ? error.message : String(error);
		return { permission: null, error: cleanStripeErrorMessage(text) };
	}
}

export interface StripeValidateRequest {
	apiKey: string;
	/** The endpoints to probe, or null for one cheap check of the key alone. */
	endpoints?: readonly string[] | null;
	authMethod?: StripeAuthMethod;
}

/**
 * Whether a key works (`validate_credentials`). With no endpoints, one probe
 * of the customers list, where a 403 still passes: the key is valid, and
 * scopes are for choosing tables. With endpoints, each is probed: a 403
 * becomes a `StripePermissionError` naming each one; any other failure a
 * `StripeValidationError`, which wins and carries the 403s. A 401 throws
 * `StripeAuthenticationError` at once, and Stripe failing a
 * `StripeTransientError`. Discount has no list to probe; Account isn't
 * listable with an OAuth token, so it is skipped.
 */
export async function validateStripeCredentials(
	request: StripeValidateRequest,
	deps: StripeDeps,
): Promise<true> {
	const client = probeClient(request.apiKey, deps);
	if (request.endpoints == null) {
		const { display, resource } = resolveToFlat(BASIC_AUTH_PROBE_ENDPOINT);
		const { error } = await probe(client, resource);
		if (error !== null) throw new StripeValidationError({ [display]: error });
		return true;
	}
	const toCheck: { display: string; resource: StripeListResource }[] = [];
	for (const name of request.endpoints) {
		if (request.authMethod === "oauth" && name === "Account") continue;
		if (isWebhookOnly(name)) continue;
		if (!isKnown(name)) throw new StripePermissionError({ [name]: `${name} does not exist` });
		toCheck.push(resolveToFlat(name));
	}
	const missingPermissions: Record<string, string> = {};
	const errors: Record<string, string> = {};
	for (const { display, resource } of toCheck) {
		const { permission, error } = await probe(client, resource);
		if (permission !== null) missingPermissions[display] = permission;
		else if (error !== null) errors[display] = error;
	}
	if (Object.keys(errors).length > 0) throw new StripeValidationError(errors, missingPermissions);
	if (Object.keys(missingPermissions).length > 0) {
		throw new StripePermissionError(missingPermissions);
	}
	return true;
}

export interface StripePermissionsRequest {
	apiKey: string;
	endpoints: readonly string[];
	authMethod?: StripeAuthMethod;
}

/**
 * Each endpoint's read scope (`check_endpoint_permissions`): null where the
 * key reaches it, else why not. Choosing tables needs the whole picture, so
 * nothing is thrown but a 401, which every probe would answer the same.
 */
export async function checkStripeEndpointPermissions(
	request: StripePermissionsRequest,
	deps: StripeDeps,
): Promise<Record<string, string | null>> {
	const client = probeClient(request.apiKey, deps);
	const results: Record<string, string | null> = {};
	for (const name of request.endpoints) {
		if (request.authMethod === "oauth" && name === "Account") {
			results[name] = "Account is not available for OAuth-connected Stripe sources";
			continue;
		}
		if (isWebhookOnly(name)) {
			results[name] = null;
			continue;
		}
		if (!isKnown(name)) {
			results[name] = `${name} is not a known Stripe resource`;
			continue;
		}
		try {
			const { permission, error } = await probe(client, resolveToFlat(name).resource);
			results[name] = permission ?? error;
		} catch (error) {
			// An outage is no verdict on this endpoint, but it is its reason for now.
			if (!(error instanceof StripeTransientError)) throw error;
			results[name] = error.stripeMessage;
		}
	}
	return results;
}

/**
 * A configuration error's friendly message, from the source's own errors
 * (`StripeSource.validate_credentials`'s `ValueError` branch): its first
 * pattern found in the text, matched as written, else the text.
 */
function configurationMessage(raw: string): string {
	for (const [pattern, friendly] of Object.entries(STRIPE_NON_RETRYABLE_ERRORS)) {
		if (friendly && raw.includes(pattern)) return friendly;
	}
	return raw;
}

const MISSING_API_KEY = "Missing Stripe API key";

/** `dict.fromkeys(endpoints, reason)`. */
const everyEndpoint = (endpoints: readonly string[], reason: string) =>
	Object.fromEntries(endpoints.map((name) => [name, reason]));

export interface StripeSourceValidateRequest {
	credentials: Partial<StripeCredentials> | null;
	/** The table to probe, or null for the key alone. */
	schemaName?: string | null;
	authMethod?: StripeAuthMethod;
}

/**
 * Whether a source's key works, and what to tell the user if not
 * (`StripeSource.validate_credentials`). A refused key is never echoed back:
 * Stripe's 401 quotes it, and what a user pastes is sometimes a password.
 */
export async function validateStripeSourceCredentials(
	request: StripeSourceValidateRequest,
	deps: StripeDeps,
): Promise<{ valid: boolean; message: string | null }> {
	const apiKey = request.credentials?.stripe_secret_key;
	if (!apiKey) return { valid: false, message: configurationMessage(MISSING_API_KEY) };
	const endpoints = request.schemaName == null ? null : [request.schemaName];
	try {
		await validateStripeCredentials({ apiKey, endpoints, authMethod: request.authMethod }, deps);
		return { valid: true, message: null };
	} catch (error) {
		return { valid: false, message: validationMessage(error, request.authMethod ?? "api_key") };
	}
}

function validationMessage(error: unknown, authMethod: StripeAuthMethod): string {
	if (error instanceof StripeAuthenticationError) {
		return authMethod === "oauth"
			? "Your Stripe OAuth connection has expired or been revoked. Please reconnect your Stripe account."
			: "Stripe rejected the API key. Double-check that you pasted a restricted key (rk_live_...) for the same Stripe account, with no extra whitespace, and that it has not been revoked.";
	}
	// A 403 is plain from the table's name; Stripe's own text only bloats the toast.
	if (error instanceof StripePermissionError) {
		return `Stripe credentials lack permissions for ${Object.keys(error.missingPermissions).join(", ")}`;
	}
	if (error instanceof StripeTransientError) {
		return "Couldn't reach Stripe to validate your credentials. This is usually temporary. Please try again in a few minutes.";
	}
	// The cause isn't plain from the name, so Stripe's text is shown, a line of it an endpoint.
	if (error instanceof StripeValidationError) {
		const details = Object.entries(error.errors)
			.map(([name, message]) => `${name}: ${firstLine(message)}`)
			.join("; ");
		let message = `Stripe validation failed — ${details}`;
		const missing = Object.keys(error.missingPermissions);
		if (missing.length > 0) message += `. Additionally lacks permissions for ${missing.join(", ")}`;
		return message;
	}
	return error instanceof Error ? error.message : String(error);
}

// What Python's `splitlines()` breaks on.
const LINE_BREAKS = new Set([
	"\n",
	"\r",
	"\v",
	"\f",
	"\u001C",
	"\u001D",
	"\u001E",
	"\u0085",
	"\u2028",
	"\u2029",
]);

/** Python's `splitlines()[0][:200]`, or `(no detail)` for no line at all. */
function firstLine(message: string): string {
	if (message === "") return "(no detail)";
	let end = 0;
	while (end < message.length && !LINE_BREAKS.has(message.charAt(end))) end += 1;
	return Array.from(message.slice(0, end)).slice(0, 200).join("");
}

export interface StripeSourcePermissionsRequest {
	credentials: Partial<StripeCredentials> | null;
	endpoints: readonly string[];
	authMethod?: StripeAuthMethod;
}

/**
 * Each endpoint's reason, for choosing tables
 * (`StripeSource.get_endpoint_permissions`): a missing key, or a refused one,
 * is every endpoint's reason, so it shows once.
 */
export async function getStripeEndpointPermissions(
	request: StripeSourcePermissionsRequest,
	deps: StripeDeps,
): Promise<Record<string, string | null>> {
	const apiKey = request.credentials?.stripe_secret_key;
	if (!apiKey) return everyEndpoint(request.endpoints, MISSING_API_KEY);
	try {
		return await checkStripeEndpointPermissions(
			{ apiKey, endpoints: request.endpoints, authMethod: request.authMethod },
			deps,
		);
	} catch (error) {
		if (error instanceof StripeAuthenticationError) {
			return everyEndpoint(request.endpoints, error.stripeMessage);
		}
		throw error;
	}
}
