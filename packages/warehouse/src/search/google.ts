/**
 * Search Console's API (API.md §5.72), read against Google's reference on
 * 2026-12-13: `sites.list`, `sitemaps.list` and `searchAnalytics.query`
 * under `https://searchconsole.googleapis.com/webmasters/v3`, a service
 * account's token for `webmasters.readonly` by the ad reads' JWT bearer
 * grant (`../ads/google.ts`).
 *
 * - **Queries** are one Pacific day each, `dataState: "final"`, 25,000
 *   rows a page (`rowLimit`'s most) and paged by `startRow` until a short
 *   page; the property percent-encoded as one path segment. Google keeps
 *   about 50,000 rows a day per set of dimensions, top by clicks, and
 *   withholds rare queries: neither is an error.
 * - **Pacing**: calls to one property at least 200 ms apart (five a
 *   second, inside the 1,200 a minute Google allows a site), as PostHog's
 *   reader paces them.
 * - **Quotas**: a 429, or a 403 whose error's `domain` is `usageLimits` or
 *   whose reason is `quotaExceeded`, `rateLimitExceeded` or
 *   `userRateLimitExceeded`, is waited out in place (`Retry-After`, else 2,
 *   4, 8, 16, 32 seconds) five times, then the read is deferred;
 *   `dailyLimitExceeded` defers it to tomorrow at once. A 5xx is tried
 *   again the same way, then thrown for the Workflow to retry.
 * - **Setup problems** (the key refused, the API not enabled, the service
 *   account not a user of the property) end the read, said as what to do.
 * - **Numbers** are forced to their type: Google sends an exact zero `ctr`
 *   or `position` as `0` and int64 counters as strings.
 * - **AI Overviews and AI Mode** are asked with `scope: "generativeAi"`
 *   (read 2026-12-13: `web`, `webMultimodal` and `discover`, from
 *   2026-05-18, no position returned, no query breakdown, and no rows at
 *   all for a property without such impressions).
 */

import { googleToken } from "../ads/google.ts";
import {
	AdReadError,
	type GoogleServiceAccount,
	plainText,
	type SetupProblem,
} from "../ads/types.ts";

export const SEARCH_CONSOLE_BASE = "https://searchconsole.googleapis.com/webmasters/v3";
export const WEBMASTERS_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
/** `rowLimit`'s most. */
export const ROW_LIMIT = 25_000;
/** Pages read of one query at most: Google keeps about 50,000 rows a day, so a third never comes. */
export const MAX_PAGES = 4;
/** Retries of a quota refusal or a 5xx in place, before the read gives up. */
export const QUOTA_MAX_RETRIES = 5;
export const QUOTA_BACKOFF_BASE_MS = 2_000;
/** The least time between two calls to one property. */
export const MIN_REQUEST_INTERVAL_MS = 200;

export const QUOTA_REASONS = new Set([
	"quotaExceeded",
	"rateLimitExceeded",
	"userRateLimitExceeded",
]);
export const DAILY_QUOTA_REASONS = new Set(["dailyLimitExceeded"]);

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** What a call needs: the network, the clock and a wait, so tests stand them in. */
export interface SearchCallDeps {
	fetch: Fetch;
	now: () => number;
	wait: (ms: number) => Promise<void>;
}

/** An answer read once: its status, headers and body (null where not JSON). */
export interface Answered {
	status: number;
	headers: Headers;
	body: unknown;
}

const errorsOf = (body: unknown): Array<Record<string, unknown>> => {
	if (!body || typeof body !== "object") return [];
	const error = (body as Record<string, unknown>).error;
	if (!error || typeof error !== "object") return [];
	const list = (error as Record<string, unknown>).errors;
	return Array.isArray(list)
		? list.filter((one): one is Record<string, unknown> => !!one && typeof one === "object")
		: [];
};

/**
 * Whether a refusal is a rate or quota limit worth waiting out: a 429, or a
 * 403 Google marks as usage. The API not enabled is marked `usageLimits`
 * too (`accessNotConfigured`), and no wait mends it: not one.
 */
export function isQuotaError(answer: Pick<Answered, "status" | "body">): boolean {
	if (answer.status === 429) return true;
	if (answer.status !== 403) return false;
	const errors = errorsOf(answer.body);
	if (errors.some((one) => one.reason === "accessNotConfigured")) return false;
	return errors.some(
		(one) => one.domain === "usageLimits" || QUOTA_REASONS.has(String(one.reason)),
	);
}

/** Whether a refusal is the day's quota spent: only tomorrow mends it. */
export function isDailyQuotaError(answer: Pick<Answered, "status" | "body">): boolean {
	if (answer.status !== 403) return false;
	return errorsOf(answer.body).some((one) => DAILY_QUOTA_REASONS.has(String(one.reason)));
}

/** The wait before trying a quota refusal again: its `Retry-After` in seconds, else 2 s doubling. */
export function quotaBackoffMs(answer: Pick<Answered, "headers">, attempt: number): number {
	const said = answer.headers.get("retry-after");
	if (said !== null) {
		const seconds = Number(said);
		if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
	}
	return QUOTA_BACKOFF_BASE_MS * 2 ** attempt;
}

/** Calls to one property spaced at least `MIN_REQUEST_INTERVAL_MS` apart, by the property. */
export class Throttle {
	private readonly next = new Map<string, number>();
	private readonly deps: Pick<SearchCallDeps, "now" | "wait">;
	private readonly interval: number;

	constructor(deps: Pick<SearchCallDeps, "now" | "wait">, interval = MIN_REQUEST_INTERVAL_MS) {
		this.deps = deps;
		this.interval = interval;
	}

	/** Waits for the property's next slot, and takes it. */
	async take(property: string): Promise<void> {
		const now = this.deps.now();
		const slot = Math.max(now, this.next.get(property) ?? 0);
		this.next.set(property, slot + this.interval);
		if (slot > now) await this.deps.wait(slot - now);
	}
}

const messageOf = (body: unknown, status: number): string => {
	if (body && typeof body === "object") {
		const error = (body as Record<string, unknown>).error;
		if (error && typeof error === "object") {
			const message = plainText((error as Record<string, unknown>).message);
			if (message) return message.slice(0, 300);
		}
		if (typeof error === "string") return error.slice(0, 300);
	}
	return String(status);
};

/** Who a call is for: the property and the service account. */
export interface SearchWho {
	property: string;
	key: GoogleServiceAccount;
}

const consoleLink = (key: GoogleServiceAccount) =>
	key.project_id
		? `https://console.cloud.google.com/apis/library/searchconsole.googleapis.com?project=${encodeURIComponent(key.project_id)}`
		: "the Cloud console's API Library, Google Search Console API";

/** How to add the service account to the property, exactly. */
export const addUserFix = (who: SearchWho) =>
	`In Search Console, open the property ${who.property}, Settings → Users and permissions → Add user: ${who.key.client_email}, permission Restricted. Then test the connection again.`;

/** A Search Console refusal that no wait mends, told as what to do; null for one to retry or throw. */
export function searchFailure(
	answer: Pick<Answered, "status" | "body">,
	who: SearchWho,
): AdReadError | null {
	const { status, body } = answer;
	const message = messageOf(body, status);
	const reasons = errorsOf(body).map((one) => String(one.reason));
	const text = JSON.stringify(body ?? "");
	if (
		reasons.includes("accessNotConfigured") ||
		/SERVICE_DISABLED/.test(text) ||
		/has not been used in project|is disabled/i.test(message)
	) {
		return new AdReadError("setup", {
			code: "api_not_enabled",
			message,
			fix: `Enable the Google Search Console API in the service account's Cloud project${who.key.project_id ? ` (${who.key.project_id})` : ""}: ${consoleLink(who.key)}, Enable. No billing is needed. Then test the connection again.`,
		});
	}
	if (status === 401 || /ACCESS_TOKEN_SCOPE_INSUFFICIENT|invalid_grant/.test(text)) {
		return new AdReadError("setup", {
			code: "credential_invalid",
			message,
			fix: "Make a new JSON key for the service account in the Cloud console (IAM & Admin → Service accounts → Keys → Add key), then replace the connection's key with it.",
		});
	}
	if (status === 403) {
		return new AdReadError("setup", { code: "permission_denied", message, fix: addUserFix(who) });
	}
	if (status === 404) {
		return new AdReadError("setup", {
			code: "property_not_found",
			message,
			fix: `Search Console has no property ${who.property} the service account can read: check the property's name as Search Console lists it, and ${addUserFix(who)}`,
		});
	}
	if (status === 400) {
		return new AdReadError("invalid", {
			code: "query_refused",
			message,
			fix: "Plovent's query was refused: this is Plovent's to fix; say so with the message.",
		});
	}
	return null;
}

const quotaProblem = (who: SearchWho, message: string, daily: boolean): SetupProblem => ({
	code: daily ? "daily_quota_exhausted" : "rate_limited",
	message,
	fix: daily
		? `Search Console's quota for ${who.property} is spent for the day: the read goes on tomorrow.`
		: "Nothing: the read waits and goes on.",
});

async function answered(response: Response): Promise<Answered> {
	const text = await response.text();
	let body: unknown = null;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		body = null;
	}
	return { status: response.status, headers: response.headers, body };
}

/**
 * One call to Search Console, paced, a quota refusal or a 5xx waited out
 * in place up to five times: the answer's body where it succeeded, an
 * `AdReadError` where it was refused for good.
 */
export async function searchCall(
	url: string,
	init: RequestInit,
	who: SearchWho,
	deps: SearchCallDeps,
	throttle: Throttle,
	counted: () => void = () => {},
): Promise<unknown> {
	for (let attempt = 0; ; attempt++) {
		await throttle.take(who.property);
		let answer: Answered;
		try {
			counted();
			answer = await answered(await deps.fetch(url, init));
		} catch (error) {
			// The network dropped the call: tried again in place, then the step's to retry.
			if (attempt >= QUOTA_MAX_RETRIES) throw error;
			await deps.wait(QUOTA_BACKOFF_BASE_MS * 2 ** attempt);
			continue;
		}
		if (answer.status >= 200 && answer.status < 300) return answer.body;
		if (isDailyQuotaError(answer)) {
			throw new AdReadError(
				"rate_limited",
				quotaProblem(who, messageOf(answer.body, answer.status), true),
				3_600_000,
				true,
			);
		}
		const quota = isQuotaError(answer);
		if (!quota && answer.status < 500) {
			const failure = searchFailure(answer, who);
			if (failure) throw failure;
			throw new Error(`Search Console answered ${answer.status}`);
		}
		if (attempt >= QUOTA_MAX_RETRIES) {
			if (!quota)
				throw new Error(`Search Console answered ${answer.status} ${QUOTA_MAX_RETRIES + 1} times`);
			throw new AdReadError(
				"rate_limited",
				quotaProblem(who, messageOf(answer.body, answer.status), false),
				60_000,
			);
		}
		await deps.wait(quotaBackoffMs(answer, attempt));
	}
}

const authorized = (token: string): RequestInit["headers"] => ({
	authorization: `Bearer ${token}`,
	"content-type": "application/json",
});

/** A property as a path segment: `sc-domain:x` and a URL's slashes escaped. */
export const propertySegment = (property: string) => encodeURIComponent(property);

/** A token for the key and Search Console's read-only scope. */
export function searchToken(
	key: GoogleServiceAccount,
	deps: Pick<SearchCallDeps, "fetch" | "now">,
): Promise<string> {
	return googleToken(key, deps, WEBMASTERS_SCOPE);
}

/** A listed property: its name, and the service account's permission on it. */
export interface ListedSite {
	siteUrl: string;
	permissionLevel: string | null;
}

/** `GET /sites`: every property the service account is a user of. */
export async function listSites(
	token: string,
	who: SearchWho,
	deps: SearchCallDeps,
	throttle: Throttle,
	counted?: () => void,
): Promise<ListedSite[]> {
	const body = (await searchCall(
		`${SEARCH_CONSOLE_BASE}/sites`,
		{ method: "GET", headers: authorized(token) },
		who,
		deps,
		throttle,
		counted,
	)) as { siteEntry?: unknown } | null;
	const entries = Array.isArray(body?.siteEntry) ? body.siteEntry : [];
	return entries
		.filter((one): one is Record<string, unknown> => !!one && typeof one === "object")
		.filter((one) => typeof one.siteUrl === "string")
		.map((one) => ({
			siteUrl: String(one.siteUrl),
			permissionLevel: typeof one.permissionLevel === "string" ? one.permissionLevel : null,
		}));
}

/** `GET /sites/{property}/sitemaps`: the sitemaps Search Console knows for the property. */
export async function listSitemaps(
	token: string,
	who: SearchWho,
	deps: SearchCallDeps,
	throttle: Throttle,
	counted?: () => void,
): Promise<Array<Record<string, unknown>>> {
	const body = (await searchCall(
		`${SEARCH_CONSOLE_BASE}/sites/${propertySegment(who.property)}/sitemaps`,
		{ method: "GET", headers: authorized(token) },
		who,
		deps,
		throttle,
		counted,
	)) as { sitemap?: unknown } | null;
	return Array.isArray(body?.sitemap)
		? body.sitemap.filter((one): one is Record<string, unknown> => !!one && typeof one === "object")
		: [];
}

/** What one Search Analytics query asks. */
export interface AnalyticsAsk {
	day: string;
	dimensions: readonly string[];
	searchType: string;
	/** `generativeAi`: AI Overviews and AI Mode alone; Google's `overall` unless said. */
	scope?: "generativeAi";
}

/** `POST /sites/{property}/searchAnalytics/query` for one day: every page of rows, `startRow` on until a short one. */
export async function queryDay(
	token: string,
	who: SearchWho,
	ask: AnalyticsAsk,
	deps: SearchCallDeps,
	throttle: Throttle,
	counted?: () => void,
): Promise<Array<Record<string, unknown>>> {
	const url = `${SEARCH_CONSOLE_BASE}/sites/${propertySegment(who.property)}/searchAnalytics/query`;
	const rows: Array<Record<string, unknown>> = [];
	for (let page = 0; page < MAX_PAGES; page++) {
		const body = (await searchCall(
			url,
			{
				method: "POST",
				headers: authorized(token),
				body: JSON.stringify({
					startDate: ask.day,
					endDate: ask.day,
					dimensions: ask.dimensions,
					type: ask.searchType,
					...(ask.scope ? { scope: ask.scope } : {}),
					dataState: "final",
					rowLimit: ROW_LIMIT,
					startRow: page * ROW_LIMIT,
				}),
			},
			who,
			deps,
			throttle,
			counted,
		)) as { rows?: unknown } | null;
		const got = Array.isArray(body?.rows)
			? body.rows.filter((one): one is Record<string, unknown> => !!one && typeof one === "object")
			: [];
		rows.push(...got);
		if (got.length < ROW_LIMIT) break;
	}
	return rows;
}

const counter = (value: unknown): number => {
	const n = typeof value === "number" ? value : Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
};

/** A Search Analytics row as the tables hold it: its dimensions by name, its metrics as their types. */
export function analyticsRowOf(
	row: Record<string, unknown>,
	dimensions: readonly string[],
	day: string,
): Record<string, unknown> {
	const keys = Array.isArray(row.keys) ? row.keys : [];
	const out: Record<string, unknown> = {};
	dimensions.forEach((dimension, i) => {
		out[dimension] = i < keys.length ? plainText(keys[i]) : null;
	});
	if (typeof out.date !== "string") out.date = day;
	out.clicks = Math.round(counter(row.clicks));
	out.impressions = Math.round(counter(row.impressions));
	out.ctr = counter(row.ctr);
	out.position = counter(row.position);
	return out;
}

const instant = (value: unknown): number | null => {
	if (typeof value !== "string" || !value) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
};

/**
 * A sitemap as `search_sitemaps` holds it: Google leaves out a zero counter
 * and a false flag, so each is filled in; the deprecated `indexed` count is
 * not kept; `submitted` sums its contents' URLs.
 */
export function sitemapRowOf(sitemap: Record<string, unknown>): Record<string, unknown> {
	const contents = Array.isArray(sitemap.contents) ? sitemap.contents : [];
	return {
		path: plainText(sitemap.path),
		type: plainText(sitemap.type),
		last_submitted: instant(sitemap.lastSubmitted),
		last_downloaded: instant(sitemap.lastDownloaded),
		errors: Math.round(counter(sitemap.errors)),
		warnings: Math.round(counter(sitemap.warnings)),
		is_pending: sitemap.isPending === true,
		is_sitemaps_index: sitemap.isSitemapsIndex === true,
		submitted: contents.reduce(
			(sum: number, one: unknown) =>
				sum +
				Math.round(
					counter(one && typeof one === "object" ? (one as Record<string, unknown>).submitted : 0),
				),
			0,
		),
	};
}
