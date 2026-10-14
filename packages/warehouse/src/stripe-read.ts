/**
 * Stripe's rows, read as PostHog reads them
 * (`products/warehouse_sources/backend/temporal/data_imports/sources/stripe/stripe.py`,
 * `get_rows` and `_build_resources`, and `custom.py`, at `6e7cc9f`, MIT),
 * with the behaviour of the Stripe SDK PostHog leans on (`stripe` 12.2.0:
 * list paging, the retry loop and its error classes), over `fetch` alone.
 *
 * A sync runs as a Workflow, so a read is bounded: a call reads at most
 * `pages` pages and returns a small JSON state to carry on from, and keeps
 * nothing itself. Every endpoint lists newest first. A full refresh, a first
 * append and every nested endpoint list everything; a later append back-fills
 * below the earliest value the table holds (`created[lt]`), then reads above
 * the last (`created[gt]`), stopping at the first row at or below it. Nested
 * endpoints are listed per parent, the parents paged from Stripe: PostHog's
 * shortcut of reading `CustomerBalanceTransaction`'s parents from its own
 * synced table is left out.
 */

import type { StoredCursor } from "./cursor.ts";
import {
	STRIPE_API_VERSION,
	STRIPE_APPEND_FIELDS,
	STRIPE_WEBHOOK_ONLY,
	type StripeEndpointName,
} from "./stripe.ts";

/** Where requests go (`DEFAULT_API_BASE`). */
export const STRIPE_API_BASE = "https://api.stripe.com";
/** A list page's size (`DEFAULT_LIMIT`). */
export const STRIPE_DEFAULT_LIMIT = 100;
/**
 * Subscriptions' page size (`SUBSCRIPTION_PAGE_LIMIT`): they expand discounts
 * at two levels, and a full page of them grew past what transfers intact.
 */
export const STRIPE_SUBSCRIPTION_PAGE_LIMIT = 20;
/** Retries after the first try (`max_network_retries=2`); a rate limit has its own budget. */
export const STRIPE_MAX_NETWORK_RETRIES = 2;
/** Retries a 429 gets (`RATE_LIMIT_RETRIES`), so a rate limit is waited out rather than failing the read. */
export const STRIPE_RATE_LIMIT_RETRIES = 5;
/** Invoice line fetches in flight at once, and their starts a second (`LINE_FETCH_CONCURRENCY`, `LINE_REQUESTS_PER_SECOND`). */
export const STRIPE_LINE_FETCH_CONCURRENCY = 5;
export const STRIPE_LINE_REQUESTS_PER_SECOND = 20;

// The SDK's backoff (`HTTPClient`) and its requests timeout.
const INITIAL_DELAY = 0.5;
const MAX_DELAY = 5;
const MAX_RETRY_AFTER = 60;
const REQUEST_TIMEOUT_MS = 80_000;
// The line fetches' hold after a 429 that names no Retry-After (`RATE_LIMIT_HOLD_SECONDS`).
const RATE_LIMIT_HOLD_SECONDS = 30;
// An unreadable body is echoed in its error; a truncated page runs to megabytes, so only its start.
const ECHOED_BODY_LIMIT = 1000;

const CONNECTION_ERROR_TEXT =
	"Unexpected error communicating with Stripe.  If this problem persists,\nlet us know at support@stripe.com.";

/** The SDK's error classes (`stripe/_error.py`), by the name each goes by. */
export type StripeErrorKind =
	| "APIError"
	| "APIConnectionError"
	| "AuthenticationError"
	| "CardError"
	| "IdempotencyError"
	| "InvalidRequestError"
	| "PermissionError"
	| "RateLimitError";

export interface StripeErrorDetails {
	httpStatus?: number | null;
	httpBody?: string | null;
	/** The parsed body, whose `error` holds Stripe's whole answer. */
	json?: unknown;
	/** Only an invalid request and a card error carry these, as the SDK sets them. */
	code?: string | null;
	param?: string | null;
	requestId?: string | null;
	/** A connection failure the SDK itself retries: a timeout, a refused or dropped connect. */
	shouldRetry?: boolean;
	/** A connection dropped mid-response, which only PostHog's client retries. */
	reset?: boolean;
	cause?: unknown;
}

/**
 * A failed Stripe request, classed as the SDK classes it
 * (`specific_v1_api_error`). Its message is the SDK's `str()`, Stripe's
 * text after the request id, with a restricted key's redacted run collapsed;
 * its `name` the SDK's class, so `String(error)` reads as PostHog's failures
 * do (`PermissionError: Request req_…: …`) and is what to classify.
 */
export class StripeApiError extends Error {
	override name: StripeErrorKind;
	readonly kind: StripeErrorKind;
	/** Stripe's own message, without the request id (`user_message`). */
	readonly userMessage: string | null;
	readonly httpStatus: number | null;
	readonly httpBody: string | null;
	readonly json: unknown;
	readonly code: string | null;
	readonly param: string | null;
	readonly requestId: string | null;
	readonly shouldRetry: boolean;
	readonly reset: boolean;

	constructor(kind: StripeErrorKind, message: string | null, details: StripeErrorDetails = {}) {
		const cleaned = message === null ? null : cleanStripeErrorMessage(message);
		const text = cleaned || "<empty message>";
		super(
			details.requestId ? `Request ${details.requestId}: ${text}` : text,
			details.cause === undefined ? undefined : { cause: details.cause },
		);
		this.name = kind;
		this.kind = kind;
		this.userMessage = cleaned;
		this.httpStatus = details.httpStatus ?? null;
		this.httpBody = details.httpBody ?? null;
		this.json = details.json;
		this.code = details.code ?? null;
		this.param = details.param ?? null;
		this.requestId = details.requestId ?? null;
		this.shouldRetry = details.shouldRetry ?? false;
		this.reset = details.reset ?? false;
	}
}

/**
 * A restricted key's redacted middle (`rk_live_****…****gbeftZ`) collapsed to
 * `***`, so the message stays toast-sized and keeps what identifies the key
 * (`_clean_stripe_error_message`).
 */
export function cleanStripeErrorMessage(message: string): string {
	return message.replace(/\*{5,}/g, "***");
}

/** A request parameter as Stripe's form encoding takes it. */
export type StripeParam =
	| string
	| number
	| boolean
	| null
	| undefined
	| StripeParam[]
	| { [key: string]: StripeParam };
/** Parameters in order, as a Python dict keeps them. */
export type StripeParams = Record<string, StripeParam>;

/** Python's `quote_plus`: everything but letters, digits and `_.-~` escaped, a space as `+`. */
export function quotePlus(text: string): string {
	return encodeURIComponent(text)
		.replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
		.replaceAll("%20", "+");
}

/**
 * A query as the SDK encodes one (`_api_encode`, then `urlencode`): a list as
 * `key[0]=…`, an object as `key[field]=…`, booleans as `true`/`false`, nulls
 * left out, and brackets unescaped.
 */
export function encodeStripeParams(params: StripeParams): string {
	const pairs: string[] = [];
	const add = (key: string, value: StripeParam): void => {
		if (value === null || value === undefined) return;
		if (Array.isArray(value)) {
			for (const [index, item] of value.entries()) add(`${key}[${index}]`, item);
		} else if (typeof value === "object") {
			for (const [field, item] of Object.entries(value)) add(`${key}[${field}]`, item);
		} else {
			pairs.push(`${quotePlus(key)}=${quotePlus(String(value))}`);
		}
	};
	for (const [key, value] of Object.entries(params)) add(key, value);
	return pairs.join("&").replaceAll("%5B", "[").replaceAll("%5D", "]");
}

/** A response as the retry rules read it. */
export interface StripeResponse {
	body: string;
	status: number;
	headers: Headers;
}

const JSON_WHITESPACE = " \t\n\r\f\v";

/** The body's first and last non-whitespace positions, or null when it is blank. */
function trimmedBounds(body: string | null | undefined): [number, number] | null {
	if (typeof body !== "string") return null;
	let start = 0;
	let end = body.length - 1;
	while (start <= end && JSON_WHITESPACE.includes(body.charAt(start))) start += 1;
	while (end >= start && JSON_WHITESPACE.includes(body.charAt(end))) end -= 1;
	return start > end ? null : [start, end];
}

/**
 * Whether the object's first 64 bytes declare `"object": "list"`: the field
 * itself, not the words, which a single object can carry (`"type": "list.updated"`).
 */
function headMentionsListObject(body: string, start: number): boolean {
	const bytes = new TextEncoder().encode(body.slice(start, start + 64)).slice(0, 64);
	const head = new TextDecoder().decode(bytes);
	return head.includes('"object": "list"') || head.includes('"object":"list"');
}

/**
 * A list page cut off before its closing brace
 * (`_is_truncated_stripe_list_response`): a proxy or a dropped connection
 * that still answered 2xx, which the SDK only notices decoding it.
 */
export function isTruncatedStripeListResponse(body: string | null | undefined): boolean {
	const bounds = trimmedBounds(body);
	if (bounds === null || body == null) return false;
	const [start, end] = bounds;
	if (body.charAt(start) !== "{" || body.charAt(end) === "}") return false;
	return headMentionsListObject(body, start);
}

/**
 * A whole JSON object that isn't a list (`_is_non_list_stripe_response`): a
 * corrupt or misrouted answer to a list read, which paging would choke on.
 */
export function isNonListStripeResponse(body: string | null | undefined): boolean {
	const bounds = trimmedBounds(body);
	if (bounds === null || body == null) return false;
	const [start, end] = bounds;
	if (body.charAt(start) !== "{" || body.charAt(end) !== "}") return false;
	return !headMentionsListObject(body, start);
}

const INTEGER = /^\s*[+-]?\d+(?:_\d+)*\s*$/;
const DECIMAL =
	/^\s*[+-]?(?:\d+(?:_\d+)*(?:\.(?:\d+(?:_\d+)*)?)?|\.\d+(?:_\d+)*)(?:[eE][+-]?\d+)?\s*$/;

/** The header as Python's `int()` reads it, or null: the SDK's backoff takes whole seconds only. */
function retryAfterInteger(headers: Headers): number | null {
	const value = headers.get("retry-after");
	return value !== null && INTEGER.test(value) ? Number(value.replaceAll("_", "")) : null;
}

/** The header as Python's `float()` reads it, or null (`_retry_after_seconds`). */
function retryAfterSeconds(headers: Headers): number | null {
	const value = headers.get("retry-after");
	return value !== null && DECIMAL.test(value) ? Number(value.replaceAll("_", "")) : null;
}

export interface StripeRetryOptions {
	/** Whether the request is a list read, the one shape a non-list answer is wrong for. */
	list?: boolean;
	/** Told of each 429, with its Retry-After in seconds. */
	onRateLimited?: ((retryAfter: number | null) => void) | undefined;
}

/**
 * Whether to try a request again (`_RateLimitRetryingRequestsClient._should_retry`
 * over the SDK's): a 429 on its own budget unless Stripe says retrying is
 * pointless; within `maxNetworkRetries`, what Stripe advises
 * (`Stripe-Should-Retry`), a 409 and a 5xx, a connection the SDK would
 * retry, and the ones PostHog adds, all safe on idempotent reads: a
 * connection dropped mid-response, a truncated list page, and a list read
 * answered with something else. PostHog keys the last on the method, so its
 * credit-balance-summary retrieve, a GET of one object, is retried twice
 * for nothing; here it is keyed on the read.
 */
export function shouldRetryStripeRequest(
	response: StripeResponse | null,
	connectionError: StripeApiError | null,
	retries: number,
	maxNetworkRetries: number,
	options: StripeRetryOptions = {},
): boolean {
	if (response !== null && response.status === 429) {
		options.onRateLimited?.(retryAfterSeconds(response.headers));
		if ((response.headers.get("stripe-should-retry") ?? "").toLowerCase() === "false") return false;
		return retries < STRIPE_RATE_LIMIT_RETRIES;
	}
	if (retries >= maxNetworkRetries) return false;
	if (response === null)
		return connectionError?.shouldRetry === true || connectionError?.reset === true;
	if (sdkWouldRetry(response)) return true;
	if (response.status < 200 || response.status >= 300) return false;
	if (isTruncatedStripeListResponse(response.body)) return true;
	return options.list === true && isNonListStripeResponse(response.body);
}

/** The SDK's own rule for an answer (`HTTPClient._should_retry`): Stripe's advice first, then a 409 or 5xx. */
function sdkWouldRetry(response: StripeResponse): boolean {
	const advice = response.headers.get("stripe-should-retry");
	if (advice === "false") return false;
	if (advice === "true") return true;
	return response.status === 409 || response.status >= 500;
}

/**
 * Seconds to wait before retry `retries` (`_sleep_time_seconds`): half a
 * second doubling to five, jittered within its upper half but never under
 * half a second, and never sooner than a Retry-After of a minute or less.
 */
export function stripeRetryDelay(
	retries: number,
	response: StripeResponse | null,
	random: () => number = Math.random,
): number {
	const backoff = Math.min(INITIAL_DELAY * 2 ** (retries - 1), MAX_DELAY);
	let seconds = Math.max(INITIAL_DELAY, backoff * 0.5 * (1 + random()));
	const retryAfter = (response && retryAfterInteger(response.headers)) || 0;
	if (retryAfter <= MAX_RETRY_AFTER) seconds = Math.max(retryAfter, seconds);
	return seconds;
}

/** What reads Stripe needs from its host. */
export interface StripeDeps {
	fetch: typeof fetch;
	/** Waits between retries; `setTimeout` unless given. */
	sleep?: (ms: number) => Promise<void>;
	/** The clock, in milliseconds; `Date.now` unless given. */
	now?: () => number;
}

/** How requests are sent: the key, the Connect account they act for, the version they pin, their retries. */
export interface StripeClient {
	apiKey: string;
	account: string | null;
	version: string;
	maxNetworkRetries: number;
	fetch: typeof fetch;
	sleep: (ms: number) => Promise<void>;
	onRateLimited?: (retryAfter: number | null) => void;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A client over `deps`, as `StripeClient(...)` is built. */
export function stripeClient(
	options: { apiKey: string; account?: string | null; version: string; maxNetworkRetries: number },
	deps: StripeDeps,
): StripeClient {
	return {
		apiKey: options.apiKey,
		// An empty account id sends no header, as the SDK skips a falsy one.
		account: options.account || null,
		version: options.version,
		maxNetworkRetries: options.maxNetworkRetries,
		fetch: deps.fetch,
		sleep: deps.sleep ?? wait,
	};
}

function errorText(error: unknown): string {
	if (error instanceof Error) return `${error.name}: ${error.message}`;
	return typeof error === "string" ? error : "a non-error was thrown";
}

function connectionError(
	error: unknown,
	flags: Pick<StripeErrorDetails, "shouldRetry" | "reset">,
): StripeApiError {
	return new StripeApiError(
		"APIConnectionError",
		`${CONNECTION_ERROR_TEXT}\n\n(Network error: ${errorText(error)})`,
		{ ...flags, cause: error },
	);
}

async function send(client: StripeClient, url: string): Promise<StripeResponse> {
	const headers: Record<string, string> = { Authorization: `Bearer ${client.apiKey}` };
	if (client.account) headers["Stripe-Account"] = client.account;
	headers["Stripe-Version"] = client.version;
	// Called unbound: Workers' fetch refuses to run as another object's method.
	const fetchStripe = client.fetch;
	let response: Response;
	try {
		response = await fetchStripe(url, {
			method: "GET",
			headers,
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch (error) {
		throw connectionError(error, { shouldRetry: true });
	}
	try {
		return { body: await response.text(), status: response.status, headers: response.headers };
	} catch (error) {
		throw connectionError(error, { reset: true });
	}
}

function capped(body: string): string {
	return body.length > ECHOED_BODY_LIMIT ? `${body.slice(0, ECHOED_BODY_LIMIT)}…` : body;
}

/** Python's `repr()` of a string, which the SDK's error for a body with no `error` quotes. */
function pythonRepr(text: string): string {
	const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
	let out = quote;
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if (char === "\\" || char === quote) out += `\\${char}`;
		else if (char === "\n") out += "\\n";
		else if (char === "\r") out += "\\r";
		else if (char === "\t") out += "\\t";
		else if (code < 0x20 || (code >= 0x7f && code < 0xa0)) {
			out += `\\x${code.toString(16).padStart(2, "0")}`;
		} else out += char;
	}
	return out + quote;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** A non-2xx answer as the error the SDK raises for it (`handle_error_response`). */
function errorFromResponse(response: StripeResponse, json: unknown): StripeApiError {
	const { status } = response;
	const error = isRecord(json) ? json.error : undefined;
	// An OAuth error's `error` is a string; no list or retrieve answers with one.
	if (!isRecord(error)) {
		return new StripeApiError(
			"APIError",
			`Invalid response object from API: ${pythonRepr(capped(response.body))} (HTTP response code was ${status})`,
			{ httpStatus: status, httpBody: response.body, json },
		);
	}
	const message = textOrNull(error.message);
	const code = textOrNull(error.code);
	const base: StripeErrorDetails = {
		httpStatus: status,
		httpBody: response.body,
		json,
		requestId: response.headers.get("request-id"),
	};
	// Rate limits were once 400s with the code `rate_limit`.
	if (status === 429 || (status === 400 && code === "rate_limit")) {
		return new StripeApiError("RateLimitError", message, base);
	}
	if (status === 400 || status === 404) {
		if (error.type === "idempotency_error") {
			return new StripeApiError("IdempotencyError", message, base);
		}
		return new StripeApiError("InvalidRequestError", message, {
			...base,
			code,
			param: textOrNull(error.param),
		});
	}
	if (status === 401) return new StripeApiError("AuthenticationError", message, base);
	if (status === 402) {
		return new StripeApiError("CardError", message, {
			...base,
			code,
			param: textOrNull(error.param),
		});
	}
	if (status === 403) return new StripeApiError("PermissionError", message, base);
	return new StripeApiError("APIError", message, base);
}

/** A final answer's JSON, or the error it is (`_interpret_response`). */
function interpret(response: StripeResponse): unknown {
	let json: unknown;
	try {
		json = JSON.parse(response.body);
	} catch {
		throw new StripeApiError(
			"APIError",
			`Invalid response body from API: ${capped(response.body)} (HTTP response code was ${response.status})`,
			{ httpStatus: response.status, httpBody: response.body },
		);
	}
	if (response.status >= 200 && response.status < 300) return json;
	throw errorFromResponse(response, json);
}

/**
 * A GET of `path`, tried again as the SDK and PostHog's client retry, and
 * its JSON once answered (`request_with_retries`).
 */
async function requestRaw(
	client: StripeClient,
	path: string,
	params: StripeParams,
	options: { list: boolean },
): Promise<{ json: unknown; response: StripeResponse }> {
	const query = encodeStripeParams(params);
	const url = `${STRIPE_API_BASE}${path}${query ? `?${query}` : ""}`;
	for (let retries = 0; ; retries += 1) {
		let outcome: { response: StripeResponse } | { error: StripeApiError };
		try {
			outcome = { response: await send(client, url) };
		} catch (error) {
			if (!(error instanceof StripeApiError)) throw error;
			outcome = { error };
		}
		const response = "response" in outcome ? outcome.response : null;
		const failure = "error" in outcome ? outcome.error : null;
		const again = shouldRetryStripeRequest(response, failure, retries, client.maxNetworkRetries, {
			list: options.list,
			onRateLimited: client.onRateLimited,
		});
		if (!again) {
			if ("error" in outcome) throw outcome.error;
			return { json: interpret(outcome.response), response: outcome.response };
		}
		const sleep = client.sleep;
		await sleep(stripeRetryDelay(retries + 1, response) * 1000);
	}
}

/** A GET of `path`, its JSON once Stripe answers, retried as the SDK and PostHog retry. */
export async function requestStripe(
	client: StripeClient,
	path: string,
	params: StripeParams,
	options: { list: boolean },
): Promise<unknown> {
	return (await requestRaw(client, path, params, options)).json;
}

interface StripeListPage {
	data: Record<string, unknown>[];
	hasMore: boolean;
}

/** One page of a list, refused when the answer is no list. */
async function fetchListPage(
	client: StripeClient,
	path: string,
	params: StripeParams,
): Promise<StripeListPage> {
	const { json, response } = await requestRaw(client, path, params, { list: true });
	if (!isRecord(json) || json.object !== "list" || !Array.isArray(json.data)) {
		// The SDK would fail paging it (`is_empty`), once its retries were spent.
		throw new StripeApiError(
			"APIError",
			`Invalid response object from API: ${pythonRepr(capped(response.body))} (HTTP response code was ${response.status})`,
			{ httpStatus: response.status, httpBody: response.body, json },
		);
	}
	return { data: json.data as Record<string, unknown>[], hasMore: Boolean(json.has_more) };
}

/** The cursor the next page starts after, or null at the end: an empty page ends a list too (`is_empty`). */
function nextCursor(page: StripeListPage): string | null {
	if (!page.hasMore || page.data.length === 0) return null;
	const id = page.data.at(-1)?.id;
	if (typeof id !== "string" || id === "") {
		throw new Error("Unexpected: element in .data of list object had no id");
	}
	return id;
}

/**
 * The value with every `client_secret` removed, at any depth
 * (`_scrub_client_secrets`): it lets whoever holds it confirm a payment or
 * setup flow, so it must never be stored; and events embed whole objects.
 */
export function scrubClientSecrets<T>(value: T): T {
	if (Array.isArray(value)) return value.map((item: unknown) => scrubClientSecrets(item)) as T;
	if (isRecord(value)) {
		return Object.fromEntries(
			Object.entries(value)
				.filter(([key]) => key !== "client_secret")
				.map(([key, item]) => [key, scrubClientSecrets(item)]),
		) as T;
	}
	return value;
}

/**
 * A watermark as the epoch seconds Stripe's `created` and `date` are, or
 * null when it reads as none (`_coerce_incremental_cursor`): a stored one
 * can come back from JSON as a numeric string.
 */
export function coerceIncrementalCursor(value: unknown): number | null {
	if (typeof value === "boolean") return null;
	if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : null;
	if (typeof value === "string" && INTEGER.test(value)) return Number(value.replaceAll("_", ""));
	return null;
}

/** Python's truthiness, which PostHog's predicates test parents by. */
function truthy(value: unknown): boolean {
	if (Array.isArray(value)) return value.length > 0;
	if (isRecord(value)) return Object.keys(value).length > 0;
	return Boolean(value);
}

/**
 * Whether a customer can have balance transactions
 * (`_customer_might_have_balance_transactions`): any customer that ever had
 * one and didn't net it back to zero has a balance, so a zero balance skips
 * the call. A missing one is fetched, never silently dropped.
 */
export function customerMightHaveBalanceTransactions(
	customer: Readonly<Record<string, unknown>>,
): boolean {
	const balance = customer.balance;
	return balance === null || balance === undefined || balance !== 0;
}

/** A grant made to an Account carries `customer_account`, and its summary can't be scoped (`_credit_grant_has_customer`). */
export function creditGrantHasCustomer(grant: Readonly<Record<string, unknown>>): boolean {
	return truthy(grant.customer);
}

function pythonStr(value: unknown): string {
	if (value === null || value === undefined) return "None";
	if (typeof value === "boolean") return value ? "True" : "False";
	if (typeof value === "string") return value;
	return typeof value === "number" ? String(value) : JSON.stringify(value);
}

/**
 * A history sweep's row as a `snapshot` observation
 * (`_payment_method_history_snapshot_row`), keyed by payment method and
 * customer, so a sweep run again refreshes its row rather than adding one.
 */
function paymentMethodHistorySnapshotRow(
	row: Record<string, unknown>,
	now: number,
): Record<string, unknown> {
	return {
		...row,
		history_event_id: `snapshot:${pythonStr(row.id)}:${pythonStr(row.customer)}`,
		history_event_type: "snapshot",
		history_captured_at: Math.trunc(now / 1000),
	};
}

/** A listed endpoint: its path, and parameters beyond `limit`, which they may override. */
export interface StripeListResource {
	path: string;
	params?: StripeParams;
}

/** The request for one parent's rows; `single` for a retrieve, one object per parent. */
export interface StripeChildRequest {
	path: string;
	params: StripeParams;
	single?: boolean;
}

/** An endpoint with no list of its own, read per parent row (`StripeNestedResource`). */
export interface StripeNestedResource {
	/** The endpoint whose rows are the parents (`parent_name`). */
	parent: StripeResourceName;
	/** How the sweep lists them. */
	parentList: StripeListResource;
	/** The parent's id under this name on every row (`nested_parent_param`). */
	parentParam: string;
	/** The parent fields the sweep reads beyond the id, kept with the parents a call hands on. */
	parentFields?: readonly string[];
	request: (parentId: string, params: StripeParams) => StripeChildRequest;
	/** False for a parent that can have no rows, which is skipped without a call. */
	parentHasNested?: (parent: Readonly<Record<string, unknown>>) => boolean;
	paramsFromParent?: (parent: Readonly<Record<string, unknown>>) => StripeParams;
	rowTransform?: (row: Record<string, unknown>, now: number) => Record<string, unknown>;
}

export type StripeResource = StripeListResource | StripeNestedResource;
/** The endpoints, and `Account`, which is no table but is probed for permissions. */
export type StripeResourceName = StripeEndpointName | "Account";

export function isNestedStripeResource(resource: StripeResource): resource is StripeNestedResource {
	return "parent" in resource;
}

const CUSTOMERS: StripeListResource = { path: "/v1/customers" };
const CREDIT_GRANTS: StripeListResource = { path: "/v1/billing/credit_grants" };
const inPath = (path: (id: string) => string) => (id: string, params: StripeParams) => ({
	path: path(quotePlus(id)),
	params,
});
// Flat services with a required filter take the parent in the query, after the rest.
const inQuery = (path: string, name: string) => (id: string, params: StripeParams) => ({
	path,
	params: { ...params, [name]: id },
});

/**
 * How each endpoint is read (`_build_resources`); Discount, with no list API,
 * has none.
 */
export const STRIPE_RESOURCES: Readonly<Partial<Record<StripeResourceName, StripeResource>>> = {
	Account: { path: "/v1/accounts" },
	BalanceTransaction: { path: "/v1/balance_transactions" },
	Charge: { path: "/v1/charges" },
	Customer: CUSTOMERS,
	Dispute: { path: "/v1/disputes" },
	InvoiceItem: { path: "/v1/invoiceitems" },
	// The listing embeds ten lines an invoice; the rest are fetched with it (`InvoiceListWithAllLines`).
	Invoice: { path: "/v1/invoices" },
	Payout: { path: "/v1/payouts" },
	// Tiers come back only when expanded; one value takes the `expand[]` key.
	Price: { path: "/v1/prices", params: { "expand[]": "data.tiers" } },
	Product: { path: "/v1/products" },
	Refund: { path: "/v1/refunds" },
	Subscription: {
		path: "/v1/subscriptions",
		// Every status; discounts inline at both levels, as revenue projection needs the coupons.
		// A list takes the `expand` key: `expand[]` would encode as `expand[][0]`, which Stripe refuses.
		params: {
			status: "all",
			limit: STRIPE_SUBSCRIPTION_PAGE_LIMIT,
			expand: ["data.discounts", "data.items.data.discounts"],
		},
	},
	CreditNote: { path: "/v1/credit_notes" },
	Coupon: { path: "/v1/coupons" },
	CustomerBalanceTransaction: {
		parent: "Customer",
		parentList: CUSTOMERS,
		parentParam: "customer",
		parentFields: ["balance"],
		request: inPath((id) => `/v1/customers/${id}/balance_transactions`),
		parentHasNested: customerMightHaveBalanceTransactions,
	},
	CustomerPaymentMethod: {
		parent: "Customer",
		parentList: CUSTOMERS,
		parentParam: "customer",
		request: inPath((id) => `/v1/customers/${id}/payment_methods`),
	},
	// The same sweep, seeding the history table before webhooks take over.
	CustomerPaymentMethodHistory: {
		parent: "Customer",
		parentList: CUSTOMERS,
		parentParam: "customer",
		request: inPath((id) => `/v1/customers/${id}/payment_methods`),
		rowTransform: paymentMethodHistorySnapshotRow,
	},
	PaymentIntent: { path: "/v1/payment_intents" },
	CheckoutSession: { path: "/v1/checkout/sessions" },
	SubscriptionSchedule: { path: "/v1/subscription_schedules" },
	PromotionCode: { path: "/v1/promotion_codes" },
	Plan: { path: "/v1/plans", params: { "expand[]": "data.tiers" } },
	TaxRate: { path: "/v1/tax_rates" },
	// With no `owner`, the account's own tax ids; a customer's aren't listed.
	TaxId: { path: "/v1/tax_ids" },
	Quote: { path: "/v1/quotes" },
	Event: { path: "/v1/events" },
	BillingMeter: { path: "/v1/billing/meters" },
	BillingCreditGrant: CREDIT_GRANTS,
	// Unlisted without a customer; scoped to the grant as well, or a customer's grants would repeat it.
	BillingCreditBalanceTransaction: {
		parent: "BillingCreditGrant",
		parentList: CREDIT_GRANTS,
		parentParam: "credit_grant",
		parentFields: ["customer"],
		request: inQuery("/v1/billing/credit_balance_transactions", "credit_grant"),
		parentHasNested: creditGrantHasCustomer,
		paramsFromParent: (grant) => ({ customer: grant.customer as StripeParam }),
	},
	EntitlementsFeature: { path: "/v1/entitlements/features" },
	InvoicePayment: { path: "/v1/invoice_payments" },
	SetupIntent: { path: "/v1/setup_intents" },
	PaymentLink: { path: "/v1/payment_links" },
	Transfer: { path: "/v1/transfers" },
	ApplicationFee: { path: "/v1/application_fees" },
	Topup: { path: "/v1/topups" },
	Review: { path: "/v1/reviews" },
	EarlyFraudWarning: { path: "/v1/radar/early_fraud_warnings" },
	ShippingRate: { path: "/v1/shipping_rates" },
	// The parents without the expansions the Subscription table asks for: only their ids are read.
	SubscriptionItem: {
		parent: "Subscription",
		parentList: { path: "/v1/subscriptions", params: { status: "all" } },
		parentParam: "subscription",
		request: inQuery("/v1/subscription_items", "subscription"),
	},
	EntitlementsActiveEntitlement: {
		parent: "Customer",
		parentList: CUSTOMERS,
		parentParam: "customer",
		request: inQuery("/v1/entitlements/active_entitlements", "customer"),
	},
	// A retrieve, not a list: one customer's balance, scoped to one grant.
	BillingCreditBalanceSummary: {
		parent: "BillingCreditGrant",
		parentList: CREDIT_GRANTS,
		parentParam: "credit_grant",
		parentFields: ["customer"],
		request: (id, params) => ({
			path: "/v1/billing/credit_balance_summary",
			params: { customer: params.customer, filter: { type: "credit_grant", credit_grant: id } },
			single: true,
		}),
		parentHasNested: creditGrantHasCustomer,
		paramsFromParent: (grant) => ({ customer: grant.customer as StripeParam }),
	},
	SetupAttempt: {
		parent: "SetupIntent",
		parentList: { path: "/v1/setup_intents" },
		parentParam: "setup_intent",
		request: inQuery("/v1/setup_attempts", "setup_intent"),
	},
};

/** The source's settings a read needs: a secret or restricted key, and a Connect account to act for. */
export interface StripeCredentials {
	stripe_secret_key: string;
	stripe_account_id?: string | null;
}

/** A parent a nested sweep has listed and not finished: its id, and the fields the sweep reads. */
export interface StripeParentRow {
	id: string;
	[field: string]: unknown;
}

/**
 * Where a read stopped (PostHog's `StripeResumeConfig`, and its nested
 * checkpoint): JSON, to hand back as it is.
 */
export interface StripeReadState {
	/** The listing: all of it, `below` the earliest watermark (`created[lt]`), or `above` the last (`created[gt]`). */
	phase: "all" | "below" | "above";
	/** The last row read (`starting_after`); for a nested endpoint, the last parent finished. */
	starting_after: string | null;
	/** The watermarks the run began with, which its listings keep to however the table's move. */
	earliest?: StoredCursor;
	last?: StoredCursor;
	/** The parent whose rows a call stopped part-way through, and the last of them read. */
	nested_parent_id?: string;
	nested_starting_after?: string;
	/** The rest of the parent page a sweep is in, the next first; absent when parents are listed next. */
	parents?: StripeParentRow[];
	/** Whether the parent listing has pages after `parents`. */
	parents_has_more?: boolean;
	/** The highest cursor value the read above `last` has met so far: what `last` becomes once it is done. */
	above_max?: StoredCursor;
}

export interface StripeReadRequest {
	credentials: StripeCredentials;
	endpoint: StripeEndpointName;
	syncType: "full_refresh" | "append" | "incremental";
	/**
	 * The table's watermarks on the endpoint's cursor, as PostHog keeps them
	 * (last and earliest), or null; read only when `state` is null. Each is
	 * sent as it is, and compared as epoch seconds: a stored one can come
	 * back from JSON as a numeric string.
	 */
	cursor: { last: StoredCursor; earliest: StoredCursor } | null;
	/** Where the last call stopped; null to begin. */
	state: StripeReadState | null;
	/** Pages to read in this call, at most. */
	pages: number;
}

export interface StripeReadResult {
	/** Stripe's objects as PostHog keeps them: client secrets removed, a nested row stamped with its parent. */
	rows: Record<string, unknown>[];
	/** Where to carry on; null once the endpoint is read through. */
	state: StripeReadState | null;
	/** The lowest and highest cursor values the rows carried. */
	seen: { min: number | null; max: number | null };
	/**
	 * The watermarks these rows, once committed, let move. Rows come newest
	 * first, so a listing of everything leaves no gap above its lowest row
	 * nor below its highest, and both may move; the back-fill below
	 * `earliest` moves only it; and the read above `last` leaves a gap below
	 * whatever it has read until it is done, so `last` moves only then — as
	 * PostHog moves a newest-first source's `last_value` only after the run.
	 */
	promote: { last?: number; earliest?: number };
}

/**
 * Spaces request starts and stands them down after a rate limit
 * (`RequestPacer`): no more than `perSecond` a second; a 429 halves the rate
 * and holds every start until its Retry-After, or 30 s, has passed; each
 * quiet window after doubles the rate back.
 */
class RequestPacer {
	readonly #baseInterval: number;
	#interval: number;
	#nextStart = 0;
	#holdUntil = 0;
	#recoverAt: number | null = null;
	readonly #clock: () => number;
	readonly #sleep: (seconds: number) => Promise<void>;

	constructor(perSecond: number, clock: () => number, sleep: (seconds: number) => Promise<void>) {
		this.#baseInterval = 1 / perSecond;
		this.#interval = this.#baseInterval;
		this.#clock = clock;
		this.#sleep = sleep;
	}

	async waitTurn(): Promise<void> {
		let start = this.#reserveSlot();
		for (;;) {
			const delay = start - this.#clock();
			if (delay > 0) await this.#sleep(delay);
			if (this.#holdUntil <= start) return;
			// A throttle landed while this waited, and its hold covers the slot: take a later one.
			start = this.#reserveSlot();
		}
	}

	#reserveSlot(): number {
		const now = this.#clock();
		if (this.#recoverAt !== null && now >= this.#recoverAt) {
			this.#interval = Math.max(this.#interval / 2, this.#baseInterval);
			this.#recoverAt =
				this.#interval === this.#baseInterval ? null : now + RATE_LIMIT_HOLD_SECONDS;
		}
		const start = Math.max(now, this.#nextStart);
		this.#nextStart = start + this.#interval;
		return start;
	}

	throttled(retryAfter: number | null): void {
		const now = this.#clock();
		if (now < this.#holdUntil) {
			// Requests in flight when the first 429 landed report it again; only a later deadline is news.
			if (retryAfter !== null && retryAfter > 0 && now + retryAfter > this.#holdUntil) {
				const deadline = now + retryAfter;
				this.#holdUntil = deadline;
				this.#nextStart = Math.max(this.#nextStart, deadline);
				this.#recoverAt = this.#recoverAt === null ? deadline : Math.max(this.#recoverAt, deadline);
			}
			return;
		}
		const hold = retryAfter !== null && retryAfter > 0 ? retryAfter : RATE_LIMIT_HOLD_SECONDS;
		this.#interval = Math.min(this.#interval * 2, this.#baseInterval * 16);
		this.#holdUntil = now + hold;
		this.#nextStart = Math.max(this.#nextStart, this.#holdUntil);
		this.#recoverAt = now + hold;
	}
}

/** `run` over `items`, `size` at a time, the results in order; the first failure stops new work and is thrown. */
async function inPool<T, R>(
	items: readonly T[],
	size: number,
	run: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = [];
	let next = 0;
	let failed = false;
	const worker = async (): Promise<void> => {
		while (!failed && next < items.length) {
			const index = next;
			next += 1;
			try {
				results[index] = await run(items[index] as T);
			} catch (error) {
				failed = true;
				throw error;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(size, items.length) }, () => worker()));
	return results;
}

const isResourceMissing = (error: unknown): boolean =>
	error instanceof StripeApiError &&
	error.kind === "InvalidRequestError" &&
	error.code === "resource_missing";

/** A read in progress: its client, its page budget, and the rows so far. */
interface Run {
	client: StripeClient;
	pagesLeft: number;
	rows: Record<string, unknown>[];
	now: () => number;
	endpoint: StripeEndpointName;
	/** The field the `above` listing stops on (`incremental_field_name`). */
	field: string;
	/** Invoices only: what spaces their line fetches. */
	pacer: RequestPacer | null;
}

async function listPage(run: Run, path: string, params: StripeParams): Promise<StripeListPage> {
	run.pagesLeft -= 1;
	return fetchListPage(run.client, path, params);
}

const linesHaveMore = (invoice: Readonly<Record<string, unknown>>): boolean =>
	isRecord(invoice.lines) && truthy(invoice.lines.has_more);

/** Every line of an invoice, or null when the invoice was deleted meanwhile (`_fetch_lines`). */
async function fetchInvoiceLines(
	client: StripeClient,
	id: string,
): Promise<Record<string, unknown>[] | null> {
	const lines: Record<string, unknown>[] = [];
	const params: StripeParams = { limit: STRIPE_DEFAULT_LIMIT };
	try {
		for (;;) {
			const page = await fetchListPage(client, `/v1/invoices/${quotePlus(id)}/lines`, params);
			lines.push(...page.data);
			const after = nextCursor(page);
			if (after === null) return lines;
			params.starting_after = after;
		}
	} catch (error) {
		if (isResourceMissing(error)) return null;
		throw error;
	}
}

/**
 * A page of invoices with every line in (`InvoiceListWithAllLines`), in list
 * order: an invoice with more lines than the listing embeds has the rest
 * fetched, a few at a time; one deleted meanwhile keeps what it came with;
 * one with more lines but no id to fetch them by is dropped, as PostHog drops it.
 */
async function expandInvoiceLines(
	run: Run,
	invoices: readonly Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
	const pacer = run.pacer;
	const fetched = await inPool(invoices, STRIPE_LINE_FETCH_CONCURRENCY, async (invoice) => {
		const id = invoice.id;
		if (!linesHaveMore(invoice) || typeof id !== "string" || id === "") return undefined;
		if (pacer) await pacer.waitTurn();
		return fetchInvoiceLines(run.client, id);
	});
	const expanded: Record<string, unknown>[] = [];
	for (const [index, invoice] of invoices.entries()) {
		const lines = fetched[index];
		if (lines === undefined && linesHaveMore(invoice)) continue;
		expanded.push(
			lines
				? {
						...invoice,
						lines: { ...(invoice.lines as object), data: lines, has_more: false, url: null },
					}
				: invoice,
		);
	}
	return expanded;
}

/** Where a run begins (`get_rows`): the whole listing, or the two either side of the table's watermarks. */
function initialState(request: StripeReadRequest, nested: boolean): StripeReadState {
	const last = request.cursor?.last ?? null;
	const earliest = request.cursor?.earliest ?? null;
	const incremental = request.syncType !== "full_refresh";
	if (!incremental || nested || (last === null && earliest === null)) {
		return { phase: "all", starting_after: null };
	}
	if (earliest !== null) return { phase: "below", starting_after: null, earliest, last };
	return { phase: "above", starting_after: null, last };
}

/** The listing after `state`'s is done: the back-fill is followed by the read above the last watermark, if any. */
function nextPhase(state: StripeReadState): StripeReadState | null {
	if (state.phase !== "below" || state.last === null || state.last === undefined) return null;
	return { phase: "above", starting_after: null, last: state.last };
}

/** A flat endpoint's listing, page by page (`auto_paging_iter`), until the budget or the listing ends. */
async function readListing(
	run: Run,
	resource: StripeListResource,
	start: StripeReadState,
): Promise<StripeReadState | null> {
	let state: StripeReadState | null = start;
	while (state !== null && run.pagesLeft > 0) {
		// PostHog filters on `created` whatever the cursor; invoice items' cursor is their `date`.
		const filter: StripeParams =
			state.phase === "below"
				? { "created[lt]": state.earliest as StripeParam }
				: state.phase === "above"
					? { "created[gt]": state.last as StripeParam }
					: {};
		const params: StripeParams = { limit: STRIPE_DEFAULT_LIMIT, ...resource.params, ...filter };
		if (state.starting_after !== null) params.starting_after = state.starting_after;
		const page = await listPage(run, resource.path, params);
		const objects =
			run.endpoint === "Invoice" ? await expandInvoiceLines(run, page.data) : page.data;
		// Newest first, so the first object at or below the last watermark ends the read above it.
		const stopAt = state.phase === "above" ? coerceIncrementalCursor(state.last) : null;
		for (const object of objects) {
			const value = object[run.field];
			if (stopAt !== null && typeof value === "number" && value <= stopAt) return null;
			run.rows.push(scrubClientSecrets(object));
		}
		const after = nextCursor(page);
		state = after === null ? nextPhase(state) : { ...state, starting_after: after };
	}
	return state;
}

/** A parent row as a sweep keeps it: the id, and the fields it reads. */
function parentRow(row: Record<string, unknown>, fields: readonly string[]): StripeParentRow {
	const id = row.id;
	if (typeof id !== "string" || id === "") {
		throw new Error("Unexpected: element in .data of list object had no id");
	}
	const parent: StripeParentRow = { id };
	for (const field of fields) if (field in row) parent[field] = row[field];
	return parent;
}

/**
 * A nested endpoint's sweep (`get_rows`' nested branch): the parents listed a
 * page at a time, each parent's rows listed in turn and stamped with its id;
 * a parent the predicate rules out skipped without a call, one deleted since
 * it was listed (`resource_missing`) skipped. A call stopping between pages of
 * a parent's rows leaves a checkpoint into them, so no row is lost or read twice.
 */
async function sweepParents(
	run: Run,
	resource: StripeNestedResource,
	start: StripeReadState,
): Promise<StripeReadState | null> {
	let finished = start.starting_after;
	let parents: StripeParentRow[] | null = start.parents ? [...start.parents] : null;
	let hasMore = start.parents_has_more ?? false;
	let resume =
		start.nested_parent_id !== undefined && start.nested_starting_after !== undefined
			? { parent: start.nested_parent_id, after: start.nested_starting_after }
			: null;
	const position = (inFlight: { parent: string; after: string } | null): StripeReadState => ({
		phase: "all",
		starting_after: finished,
		...(inFlight
			? { nested_parent_id: inFlight.parent, nested_starting_after: inFlight.after }
			: {}),
		...(parents && parents.length > 0 ? { parents, parents_has_more: hasMore } : {}),
	});
	for (;;) {
		if (parents === null || parents.length === 0) {
			if (parents !== null && !hasMore) return null;
			if (run.pagesLeft === 0) return position(null);
			const params: StripeParams = { limit: STRIPE_DEFAULT_LIMIT, ...resource.parentList.params };
			if (finished !== null) params.starting_after = finished;
			const page = await listPage(run, resource.parentList.path, params);
			parents = page.data.map((row) => parentRow(row, resource.parentFields ?? []));
			hasMore = nextCursor(page) !== null;
			if (parents.length === 0) return null;
		}
		const parent = parents[0] as StripeParentRow;
		let after: string | null = null;
		if (resume !== null && resume.parent === parent.id) {
			after = resume.after;
			resume = null;
		}
		if (!resource.parentHasNested || resource.parentHasNested(parent)) {
			const params: StripeParams = {
				limit: STRIPE_DEFAULT_LIMIT,
				...resource.paramsFromParent?.(parent),
			};
			if (after !== null) params.starting_after = after;
			const request = resource.request(parent.id, params);
			try {
				for (;;) {
					if (run.pagesLeft === 0) {
						return position(after === null ? null : { parent: parent.id, after });
					}
					if (request.single) {
						run.pagesLeft -= 1;
						const object = await requestStripe(run.client, request.path, request.params, {
							list: false,
						});
						run.rows.push(nestedRow(run, resource, isRecord(object) ? object : {}, parent.id));
						break;
					}
					const page = await listPage(run, request.path, request.params);
					for (const object of page.data)
						run.rows.push(nestedRow(run, resource, object, parent.id));
					const next = nextCursor(page);
					if (next === null) break;
					after = next;
					// The next page keeps the parameters, `starting_after` where it was (`next_page`).
					request.params.starting_after = next;
				}
			} catch (error) {
				// Deleted between being listed and having its rows read: nothing more to read.
				if (!isResourceMissing(error)) throw error;
			}
		}
		finished = parent.id;
		parents.shift();
	}
}

function nestedRow(
	run: Run,
	resource: StripeNestedResource,
	object: Record<string, unknown>,
	parentId: string,
): Record<string, unknown> {
	let row: Record<string, unknown> = { ...object, [resource.parentParam]: parentId };
	if (resource.rowTransform) row = resource.rowTransform(row, run.now());
	return scrubClientSecrets(row);
}

function seenRange(
	rows: readonly Record<string, unknown>[],
	field: string,
): StripeReadResult["seen"] {
	let min: number | null = null;
	let max: number | null = null;
	for (const row of rows) {
		const value = row[field];
		if (typeof value !== "number" || !Number.isFinite(value)) continue;
		if (min === null || value < min) min = value;
		if (max === null || value > max) max = value;
	}
	return { min, max };
}

/**
 * Up to `pages` pages of an endpoint's rows, from where `state` says the last
 * call stopped (`get_rows`). Requests pin `STRIPE_API_VERSION` and act for
 * the Connect account when one is set. A rate limit, a 409 or 5xx, a dropped
 * connection and a corrupt list page are retried here, a 429 honouring its
 * Retry-After; anything else is thrown, a `StripeApiError` when Stripe
 * answered it.
 */
export async function readStripe(
	request: StripeReadRequest,
	deps: StripeDeps,
): Promise<StripeReadResult> {
	if (!Number.isInteger(request.pages) || request.pages < 1) {
		throw new RangeError(`pages must be a positive integer, not ${request.pages}`);
	}
	const { endpoint } = request;
	const field = STRIPE_APPEND_FIELDS[endpoint]?.[0]?.field ?? "created";
	// No list API: the table is filled by webhooks alone, so its sync completes at once.
	if (STRIPE_WEBHOOK_ONLY.includes(endpoint)) {
		return { rows: [], state: null, seen: { min: null, max: null }, promote: {} };
	}
	const resource = STRIPE_RESOURCES[endpoint];
	if (resource === undefined) throw new Error(`Stripe endpoint does not exist: ${endpoint}`);
	const apiKey = request.credentials.stripe_secret_key;
	if (!apiKey) throw new Error("Missing Stripe API key");
	const now = deps.now ?? (() => Date.now());
	const client = stripeClient(
		{
			apiKey,
			account: request.credentials.stripe_account_id ?? null,
			version: STRIPE_API_VERSION,
			maxNetworkRetries: STRIPE_MAX_NETWORK_RETRIES,
		},
		deps,
	);
	let pacer: RequestPacer | null = null;
	if (endpoint === "Invoice") {
		const sleep = client.sleep;
		const pace = new RequestPacer(
			STRIPE_LINE_REQUESTS_PER_SECOND,
			() => now() / 1000,
			(seconds) => sleep(seconds * 1000),
		);
		// A 429 on the listing or on any line fetch slows every line fetch.
		client.onRateLimited = (retryAfter) => pace.throttled(retryAfter);
		pacer = pace;
	}
	const run: Run = { client, pagesLeft: request.pages, rows: [], now, endpoint, field, pacer };
	const nested = isNestedStripeResource(resource);
	const start = request.state ?? initialState(request, nested);
	const state = nested
		? await sweepParents(run, resource, start)
		: await readListing(run, resource, start);
	const seen = seenRange(run.rows, field);
	if (nested) return { rows: run.rows, state, seen, promote: {} };
	return { rows: run.rows, ...watermarks(start, state, run.rows, field), seen };
}

/** A call's rows split by the listing they came from, and what they let the watermarks become (`promote`). */
function watermarks(
	start: StripeReadState,
	state: StripeReadState | null,
	rows: readonly Record<string, unknown>[],
	field: string,
): { state: StripeReadState | null; promote: StripeReadResult["promote"] } {
	if (start.phase === "all") {
		const { min, max } = seenRange(rows, field);
		return {
			state,
			promote: {
				...(max === null ? {} : { last: max }),
				...(min === null ? {} : { earliest: min }),
			},
		};
	}
	// Below the earliest watermark and above the last are apart: a call that crossed from one into the other is told apart by value.
	const last = coerceIncrementalCursor(start.last ?? null);
	const above =
		last === null
			? start.phase === "above"
				? rows
				: []
			: rows.filter((row) => typeof row[field] === "number" && (row[field] as number) > last);
	const below = start.phase === "below" ? rows.filter((row) => !above.includes(row)) : [];
	const promote: StripeReadResult["promote"] = {};
	const { min } = seenRange(below, field);
	if (min !== null) promote.earliest = min;
	const aboveMax = [
		coerceIncrementalCursor(start.phase === "above" ? (start.above_max ?? null) : null),
		seenRange(above, field).max,
	]
		.filter((value): value is number => value !== null)
		.reduce<number | null>((a, b) => (a === null || b > a ? b : a), null);
	if (state === null) {
		if (aboveMax !== null) promote.last = aboveMax;
		return { state, promote };
	}
	if (state.phase === "above" && aboveMax !== null)
		return { state: { ...state, above_max: aboveMax }, promote };
	return { state, promote };
}

// ---- Objects read back one at a time: what a webhook's drain reads (`drain.ts`) ----

/** Where an object is read by id: its list's path and `/{id}`, but for the two Stripe retrieves elsewhere. */
const RETRIEVE_PATHS: Readonly<Partial<Record<StripeEndpointName, string>>> = {
	CustomerPaymentMethod: "/v1/payment_methods",
	BillingCreditBalanceTransaction: "/v1/billing/credit_balance_transactions",
};

/** What a retrieve asks beside the id: the list reader's expansions, for the one object. */
const RETRIEVE_PARAMS: Readonly<Partial<Record<StripeEndpointName, StripeParams>>> = {
	Price: { "expand[]": "tiers" },
	Plan: { "expand[]": "tiers" },
	Subscription: { expand: ["discounts", "items.data.discounts"] },
};

/**
 * Whether the table's list would return the object, where it does not list
 * every state: a payment method only while attached to a customer, a review
 * only while open ("Returns a list of `Review` objects that have `open` set to
 * `true`"). The rest list every state, a canceled subscription among them.
 */
const LISTED: Readonly<
	Partial<Record<StripeEndpointName, (row: Record<string, unknown>) => boolean>>
> = {
	CustomerPaymentMethod: (row) => truthy(row.customer),
	Review: (row) => row.open === true,
};

export interface StripeRetrieveRequest {
	credentials: StripeCredentials;
	endpoint: StripeEndpointName;
	ids: readonly string[];
}

/** One object read back: the row the table holds for it now, or why it holds none. */
export interface StripeRetrieved {
	id: string;
	/** As the list reader makes a row: client secrets removed, an invoice with every line. */
	row: Record<string, unknown> | null;
	/** Stripe has no such object (404 `resource_missing`), says it was `deleted`, or the list would not return it. */
	gone?: "missing" | "deleted" | "unlisted";
}

/** Where a table's objects are read by id; null for a table with no retrieve (Discount, a credit balance summary). */
export function stripeRetrievePath(endpoint: StripeEndpointName): string | null {
	const own = RETRIEVE_PATHS[endpoint];
	if (own) return own;
	const resource = STRIPE_RESOURCES[endpoint];
	if (!resource || isNestedStripeResource(resource)) return null;
	return resource.path;
}

/** Every line of an invoice, a page at a time, each page waiting its turn; null when the invoice is gone. */
async function pacedInvoiceLines(
	client: StripeClient,
	pacer: RequestPacer,
	id: string,
): Promise<Record<string, unknown>[] | null> {
	const lines: Record<string, unknown>[] = [];
	const params: StripeParams = { limit: STRIPE_DEFAULT_LIMIT };
	try {
		for (;;) {
			await pacer.waitTurn();
			const page = await fetchListPage(client, `/v1/invoices/${quotePlus(id)}/lines`, params);
			lines.push(...page.data);
			const after = nextCursor(page);
			if (after === null) return lines;
			params.starting_after = after;
		}
	} catch (error) {
		if (isResourceMissing(error)) return null;
		throw error;
	}
}

/**
 * The objects of a table, by id, as Stripe has them now (`GET <list path>/{id}`,
 * with the list reader's expansions): each the row the list would give, or
 * none where Stripe answers 404 `resource_missing`, says `deleted: true`, or
 * the table's list would not return it. No more than 20 requests start a
 * second, a few in flight, and a 429 slows them all, as invoices' line
 * fetches are paced (`RequestPacer`); an invoice with more lines than it
 * embeds has the rest read too. Anything else Stripe refuses is thrown.
 */
export async function retrieveStripeObjects(
	request: StripeRetrieveRequest,
	deps: StripeDeps,
): Promise<StripeRetrieved[]> {
	const { endpoint } = request;
	const path = stripeRetrievePath(endpoint);
	if (path === null) throw new Error(`Stripe cannot read a ${endpoint} back by its id`);
	const apiKey = request.credentials.stripe_secret_key;
	if (!apiKey) throw new Error("Missing Stripe API key");
	const now = deps.now ?? (() => Date.now());
	const client = stripeClient(
		{
			apiKey,
			account: request.credentials.stripe_account_id ?? null,
			version: STRIPE_API_VERSION,
			maxNetworkRetries: STRIPE_MAX_NETWORK_RETRIES,
		},
		deps,
	);
	const sleep = client.sleep;
	const pacer = new RequestPacer(
		STRIPE_LINE_REQUESTS_PER_SECOND,
		() => now() / 1000,
		(seconds) => sleep(seconds * 1000),
	);
	client.onRateLimited = (retryAfter) => pacer.throttled(retryAfter);
	const params = RETRIEVE_PARAMS[endpoint] ?? {};
	const listed = LISTED[endpoint];
	const read = await inPool(
		request.ids,
		STRIPE_LINE_FETCH_CONCURRENCY,
		async (id): Promise<StripeRetrieved> => {
			await pacer.waitTurn();
			let object: unknown;
			try {
				object = await requestStripe(client, `${path}/${quotePlus(id)}`, params, { list: false });
			} catch (error) {
				if (isResourceMissing(error)) return { id, row: null, gone: "missing" };
				throw error;
			}
			if (!isRecord(object)) {
				throw new StripeApiError("APIError", `Invalid response object from API for ${id}`);
			}
			if (object.deleted === true) return { id, row: null, gone: "deleted" };
			let row = object;
			if (endpoint === "Invoice" && linesHaveMore(row)) {
				const lines = await pacedInvoiceLines(client, pacer, id);
				if (lines === null) return { id, row: null, gone: "missing" };
				row = {
					...row,
					lines: { ...(row.lines as object), data: lines, has_more: false, url: null },
				};
			}
			if (listed && !listed(row)) return { id, row: null, gone: "unlisted" };
			return { id, row: scrubClientSecrets(row) };
		},
	);
	// The next call's first read waits its turn after this one's last, so batches keep the pace too.
	if (read.length > 0) await pacer.waitTurn();
	return read;
}

/** A request of any method, as `send` makes a GET: form-encoded, its key and account in the headers. */
async function sendWith(
	client: StripeClient,
	method: "GET" | "POST" | "DELETE",
	url: string,
	body: string | null,
	idempotencyKey: string | null,
): Promise<StripeResponse> {
	const headers: Record<string, string> = { Authorization: `Bearer ${client.apiKey}` };
	if (client.account) headers["Stripe-Account"] = client.account;
	headers["Stripe-Version"] = client.version;
	if (body !== null) headers["Content-Type"] = "application/x-www-form-urlencoded";
	if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
	const fetchStripe = client.fetch;
	let response: Response;
	try {
		response = await fetchStripe(url, {
			method,
			headers,
			...(body === null ? {} : { body }),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch (error) {
		throw connectionError(error, { shouldRetry: true });
	}
	try {
		return { body: await response.text(), status: response.status, headers: response.headers };
	} catch (error) {
		throw connectionError(error, { reset: true });
	}
}

/**
 * A request of any method — a webhook endpoint made, changed, read or deleted
 * — its parameters form-encoded as the SDK encodes them, in the query for a
 * GET or a DELETE and the body for a POST; tried again as the SDK tries one,
 * which is safe here: a POST that makes something carries an idempotency key.
 * Its JSON once answered; a `StripeApiError` where Stripe refused it.
 */
export async function callStripe(
	client: StripeClient,
	method: "GET" | "POST" | "DELETE",
	path: string,
	params: StripeParams = {},
	options: { idempotencyKey?: string } = {},
): Promise<unknown> {
	const encoded = encodeStripeParams(params);
	const inBody = method === "POST";
	const url = `${STRIPE_API_BASE}${path}${!inBody && encoded ? `?${encoded}` : ""}`;
	for (let retries = 0; ; retries += 1) {
		let outcome: { response: StripeResponse } | { error: StripeApiError };
		try {
			outcome = {
				response: await sendWith(
					client,
					method,
					url,
					inBody ? encoded : null,
					options.idempotencyKey ?? null,
				),
			};
		} catch (error) {
			if (!(error instanceof StripeApiError)) throw error;
			outcome = { error };
		}
		const response = "response" in outcome ? outcome.response : null;
		const failure = "error" in outcome ? outcome.error : null;
		const again = shouldRetryStripeRequest(response, failure, retries, client.maxNetworkRetries, {
			list: false,
			onRateLimited: client.onRateLimited,
		});
		if (!again) {
			if ("error" in outcome) throw outcome.error;
			return interpret(outcome.response);
		}
		const sleep = client.sleep;
		await sleep(stripeRetryDelay(retries + 1, response) * 1000);
	}
}
