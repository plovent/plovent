/**
 * Bing Webmaster Tools' API (API.md §5.72), read against Bing's reference
 * on 2026-12-13: its JSON protocol at
 * `https://ssl.bing.com/webmaster/api.svc/json/<Method>?apikey=…` (SOAP and
 * POX were retired on 2026-08-31), each answer wrapped in WCF's `d`, a
 * refusal a 400 with an `ApiFault` (`{"ErrorCode":3,"Message":"InvalidApiKey"}`).
 * After PostHog's Bing Webmaster Tools source (MIT), whose behaviours its
 * tests are ported from.
 *
 * - **The key rides the query string**, so every error and message is
 *   redacted (`redactKey`) before it leaves here: a refusal, a network
 *   failure, a body quoted.
 * - **Dates** are WCF's `/Date(ms±hhmm)/`: the instant of local midnight,
 *   its offset applied before the day is taken (`parseWcfDate`), so a day
 *   east of UTC is not the one before. A row whose date doesn't parse is
 *   dropped.
 * - **Throttling** (`ThrottleUser`, `ThrottleHost`; `ThrottleIP` as
 *   PostHog saw it) says no reset time, and sending again only spends the
 *   same quota: the read is deferred an hour, the call never sent again.
 * - **A body that is not JSON** (Bing sends one now and then for a call
 *   that passes next time) is asked again twice in place.
 * - **Sites** are as Bing lists them, with a scheme and usually a trailing
 *   slash; one asked for as a bare host is the verified site on that host
 *   where there is just one, and two spellings of one site are read once.
 * - **Crawl issues** are bits (`UrlWithCrawlIssues.CrawlIssues`): 4xx, 5xx,
 *   robots.txt blocked, malware, an important URL blocked, DNS, a timeout
 *   are kept as flags; 301 and 302 are left out, as no fault.
 */

import { AdReadError, type SetupProblem } from "../ads/types.ts";

export const BING_BASE = "https://ssl.bing.com/webmaster/api.svc/json";

/** Faults that say the quota is spent: Bing's `ApiErrorCode` 4 and 5, and the name PostHog met. */
export const THROTTLE_FAULTS = ["ThrottleUser", "ThrottleHost", "ThrottleIP"] as const;
const THROTTLE_CODES = new Set([4, 5]);
/** Faults that say the key is no good: `InvalidApiKey` (3), `UserBlocked` (6), `UserNotFound` (10). */
const KEY_FAULTS = ["InvalidApiKey", "UserBlocked", "UserNotFound"] as const;
const KEY_CODES = new Set([3, 6, 10]);
/** Faults about the site asked: `InvalidUrl` (7), `NotFound` (11), `NotAuthorized` (14). */
const SITE_FAULTS = ["InvalidUrl", "NotFound", "NotAuthorized"] as const;
const SITE_CODES = new Set([7, 11, 14]);
/** Times a body that is not JSON is asked again in place. */
export const NON_JSON_RETRIES = 2;
/** Times a call the network dropped is tried again in place. */
export const NETWORK_RETRIES = 2;
const RETRY_WAIT_MS = 2_000;
/** What of a body that is not JSON an error quotes. */
const EXCERPT = 200;
/** Near misses one message names, at most. */
const MAX_SUGGESTED = 3;

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** What a call needs: the network and a wait, so tests stand them in. */
export interface BingCallDeps {
	fetch: Fetch;
	wait: (ms: number) => Promise<void>;
}

/** The key cut out of text: from an `apikey=` parameter, and wherever it is written whole. */
export function redactKey(text: string, key?: string): string {
	let out = text.replace(/([?&]apikey=)[^&\s"'<>]+/giu, "$1REDACTED");
	if (key && key.length >= 4) out = out.replaceAll(key, "REDACTED");
	return out;
}

const WCF_DATE = /^\/Date\((-?\d+)(?:([+-])(\d{2})(\d{2}))?\)\/$/u;

/**
 * A WCF JSON date (`/Date(1316156400000-0700)/`) as the day Bing meant,
 * `YYYY-MM-DD`: the milliseconds are the UTC instant of local midnight, so
 * the offset is applied before the day is taken. Null for anything else.
 */
export function parseWcfDate(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const match = WCF_DATE.exec(value.trim());
	if (!match) return null;
	let ms = Number(match[1]);
	if (!Number.isSafeInteger(ms)) return null;
	if (match[2]) {
		const sign = match[2] === "+" ? 1 : -1;
		ms += sign * (Number(match[3]) * 60 + Number(match[4])) * 60_000;
	}
	const date = new Date(ms);
	return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

/** An `ApiFault` in a body: its code and message (`InvalidApiKey`, `ERROR!!! ThrottleUser`). */
function faultOf(body: unknown): { code: number | null; message: string } | null {
	if (!body || typeof body !== "object") return null;
	for (const candidate of [body, (body as Record<string, unknown>).d]) {
		if (!candidate || typeof candidate !== "object") continue;
		const one = candidate as Record<string, unknown>;
		if (typeof one.Message === "string" && one.Message) {
			return {
				code: typeof one.ErrorCode === "number" ? one.ErrorCode : null,
				message: one.Message.slice(0, 300),
			};
		}
	}
	return null;
}

const names = (message: string, list: readonly string[]) =>
	list.some((name) => message.trimEnd().endsWith(name) || message.trim() === name);

/** What to do where Bing refused the key. */
export const KEY_PROBLEM_FIX =
	"Make a new key in Bing Webmaster Tools: Settings → API access → API Key, Generate API Key (deleting the old one first if it was given out), then replace the connection's key with it.";

const keyProblem = (message: string): SetupProblem => ({
	code: "api_key_invalid",
	message,
	fix: KEY_PROBLEM_FIX,
});

/** A Bing refusal as what it is: a deferral, a setup problem, Plovent's mistake, or null to throw. */
export function bingFailure(
	method: string,
	status: number,
	body: unknown,
	site: string | undefined,
): AdReadError | null {
	const fault = faultOf(body);
	if (!fault) return null;
	const message = `Bing Webmaster Tools ${method} failed with status ${status}: ${fault.message}`;
	if (
		names(fault.message, THROTTLE_FAULTS) ||
		(fault.code !== null && THROTTLE_CODES.has(fault.code))
	)
		return new AdReadError(
			"rate_limited",
			{
				code: "throttled",
				message,
				fix: "Nothing: Bing's quota for the key is spent for now, and the read is tried again in an hour.",
			},
			3_600_000,
		);
	if (names(fault.message, KEY_FAULTS) || (fault.code !== null && KEY_CODES.has(fault.code)))
		return new AdReadError("setup", keyProblem(message));
	if (names(fault.message, SITE_FAULTS) || (fault.code !== null && SITE_CODES.has(fault.code)))
		return new AdReadError("setup", {
			code: "site_not_verified",
			message,
			fix: `Check that ${site ?? "the site"} is verified in Bing Webmaster Tools for the user whose key this is, or take it out of the connection's sites.`,
		});
	if (fault.code === 1 || fault.code === 2 || /InternalError|UnknownError/u.test(fault.message))
		return null;
	return new AdReadError("invalid", {
		code: "call_refused",
		message,
		fix: "Plovent's call was refused: this is Plovent's to fix; say so with the message.",
	});
}

async function bodyOf(
	response: Response,
): Promise<{ text: string; json: unknown; parsed: boolean }> {
	const text = await response.text();
	try {
		return { text, json: text ? JSON.parse(text) : null, parsed: text !== "" };
	} catch {
		return { text, json: null, parsed: false };
	}
}

/**
 * One call to Bing's JSON API: WCF's `d`, a list. A refusal is an
 * `AdReadError` where it is one of the kinds a read ends on, an `Error`
 * with the key redacted otherwise; a body that is not JSON is asked again
 * twice. Whatever is thrown names no key.
 */
export async function bingCall(
	method: string,
	params: Record<string, string>,
	key: string,
	deps: BingCallDeps,
	counted: () => void = () => {},
): Promise<Array<Record<string, unknown>>> {
	const url = `${BING_BASE}/${method}?${new URLSearchParams({ ...params, apikey: key }).toString()}`;
	let nonJson = 0;
	for (let network = 0; ;) {
		let response: Response;
		try {
			counted();
			response = await deps.fetch(url, {
				method: "GET",
				headers: { accept: "application/json" },
			});
		} catch (error) {
			if (network++ < NETWORK_RETRIES) {
				await deps.wait(RETRY_WAIT_MS * network);
				continue;
			}
			// oxlint-disable-next-line eslint/preserve-caught-error -- the cause's message holds the key.
			throw new Error(
				redactKey(
					`Bing Webmaster Tools ${method} was not reached: ${error instanceof Error ? error.message : String(error)}`,
					key,
				),
			);
		}
		const body = await bodyOf(response);
		if (!response.ok) {
			const failure = bingFailure(method, response.status, body.json, params.siteUrl);
			if (failure) throw failure;
			const said = redactKey(
				`Bing Webmaster Tools ${method} answered ${response.status} for ${url}`,
				key,
			);
			// No fault said: a key refused before Bing reads the call.
			if ([400, 401, 403].includes(response.status) && !faultOf(body.json))
				throw new AdReadError("setup", keyProblem(said));
			throw new Error(said);
		}
		if (!body.parsed) {
			if (nonJson++ < NON_JSON_RETRIES) {
				await deps.wait(RETRY_WAIT_MS * nonJson);
				continue;
			}
			throw new Error(
				redactKey(
					`Bing Webmaster Tools ${method} returned a non-JSON response (status ${response.status}, Content-Type ${response.headers.get("content-type") ?? "none"}, body ${JSON.stringify(body.text.slice(0, EXCERPT))})`,
					key,
				),
			);
		}
		const d = body.json && typeof body.json === "object" ? (body.json as { d?: unknown }).d : null;
		if (!Array.isArray(d))
			throw new AdReadError("invalid", {
				code: "unexpected_answer",
				message: `Bing Webmaster Tools ${method} returned an unexpected response shape`,
				fix: "Plovent reads Bing's JSON API as documented on 2026-12-13: this is Plovent's to fix; say so with the message.",
			});
		return d.filter((one): one is Record<string, unknown> => !!one && typeof one === "object");
	}
}

// ---- Sites ------------------------------------------------------------------------------

/** A site as `GetUserSites` lists it. */
export interface BingSite {
	url: string;
	verified: boolean;
}

/** Sites as `GetUserSites` answers them: the URL and whether verified; ownership codes never kept. */
export function sitesOf(items: ReadonlyArray<Record<string, unknown>>): BingSite[] {
	return items
		.filter((one) => typeof one.Url === "string" && one.Url !== "")
		.map((one) => ({ url: String(one.Url), verified: one.IsVerified === true }));
}

/** What sites are compared by: hosts are case-blind and Bing usually lists a trailing slash. */
export const siteKey = (url: string) => url.trim().replace(/\/+$/u, "").toLowerCase();

/** A site list as given: one a line or each of a list, blanks skipped, the same site once. */
export function siteListOf(given: string | readonly string[] | undefined | null): string[] {
	const lines = typeof given === "string" ? given.split(/\r?\n/u) : [...(given ?? [])];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const line of lines) {
		const kept = line.trim();
		if (!kept || seen.has(siteKey(kept))) continue;
		seen.add(siteKey(kept));
		out.push(kept);
	}
	return out;
}

const hostOf = (url: string): string => {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return "";
	}
};

/**
 * The verified sites a site asked for as a bare host (`example.com`) could
 * mean, in Bing's order: Bing lists each with its scheme. None for one
 * given with a scheme, which is matched as it is.
 */
export function verifiedSitesForHost(entry: string, verified: readonly string[]): string[] {
	const kept = entry.trim();
	if (!kept || kept.includes("://")) return [];
	const host = kept.replace(/^\/+|\/+$/gu, "").toLowerCase();
	if (!host) return [];
	return verified.filter((url) => hostOf(url) === host);
}

/** A host without scheme, port or a leading `www.`, so near misses compare equal. */
const looseHost = (url: string) =>
	hostOf(url.includes("://") ? url.trim() : `https://${url.trim()}`).replace(/^www\./u, "");

const quoted = (urls: readonly string[]) =>
	urls
		.slice(0, MAX_SUGGESTED)
		.map((url) => `'${url}'`)
		.join(" and ");

/** What the account lists that a site asked for may have meant: the same site unverified, or verified ones on its host. */
function missingSiteHint(entry: string, sites: readonly BingSite[], verified: readonly string[]) {
	const unverified = sites.filter((site) => !site.verified).map((site) => site.url);
	const host = looseHost(entry);
	let awaiting = unverified.filter((url) => siteKey(url) === siteKey(entry));
	if (awaiting.length === 0 && host) {
		const candidates = verifiedSitesForHost(entry, verified);
		const near =
			candidates.length > 0 ? candidates : verified.filter((url) => looseHost(url) === host);
		if (near.length > 0) return `For '${entry}', the account has ${quoted(near)}.`;
		awaiting = unverified.filter((url) => looseHost(url) === host);
	}
	if (awaiting.length > 0)
		return `Bing hasn't verified ${quoted(awaiting)} for the account yet: verify it in Bing Webmaster Tools first.`;
	return null;
}

/** The sites a connection reads, or the sites asked for that the account has not verified, said as what to do. */
export type SitesChosen =
	| { ok: true; sites: string[] }
	| { ok: false; missing: string[]; problem: SetupProblem };

/**
 * The verified sites to read: every one where none is asked for, else each
 * asked for as Bing lists it, a bare host resolved where it names one
 * verified site, two spellings of one site read once. A site asked for
 * that the account has not verified is refused, never skipped: skipped, it
 * would read as a site with no rows.
 */
export function chooseSites(sites: readonly BingSite[], asked: readonly string[]): SitesChosen {
	const verified = sites.filter((site) => site.verified).map((site) => site.url);
	if (asked.length === 0) return { ok: true, sites: verified };
	const byKey = new Map(verified.map((url) => [siteKey(url), url]));
	const chosen: string[] = [];
	const missing: string[] = [];
	for (const entry of asked) {
		let matched = byKey.get(siteKey(entry));
		if (matched === undefined) {
			const candidates = verifiedSitesForHost(entry, verified);
			matched = candidates.length === 1 ? candidates[0] : undefined;
		}
		if (matched === undefined) missing.push(entry);
		else if (!chosen.includes(matched)) chosen.push(matched);
	}
	if (missing.length === 0) return { ok: true, sites: chosen };
	const hints = missing
		.map((entry) => missingSiteHint(entry, sites, verified))
		.filter((hint): hint is string => hint !== null);
	return {
		ok: false,
		missing,
		problem: {
			code: "site_not_verified",
			message: `These sites are not verified sites of the key's Bing Webmaster Tools account: ${missing.join(", ")}.${hints.length > 0 ? ` ${hints.join(" ")}` : ""}`,
			fix: "Give each site exactly as Bing Webmaster Tools lists it, or give none to read every verified site.",
		},
	};
}

/** The problem said where the key's account has no verified site. */
export const NO_VERIFIED_SITES: SetupProblem = {
	code: "no_verified_sites",
	message: "The key's Bing Webmaster Tools account has no verified sites",
	fix: "Add and verify the site in Bing Webmaster Tools (it can import a site verified in Google Search Console), then test the connection again.",
};

// ---- Rows --------------------------------------------------------------------------------

const count = (value: unknown): number => {
	const n = typeof value === "number" ? value : Number(value ?? 0);
	return Number.isFinite(n) ? Math.round(n) : 0;
};
const real = (value: unknown): number | null => {
	if (value === null || value === undefined || value === "") return null;
	const n = typeof value === "number" ? value : Number(value);
	return Number.isFinite(n) ? n : null;
};

/**
 * A `QueryStats` row (`GetQueryStats`, `GetPageStats`) as the tables hold
 * it: its date parsed, Bing's own average positions as Bing sends them;
 * `GetPageStats` puts the page in `Query`, kept as `page`. Null where its
 * date doesn't parse.
 */
export function statsRowOf(
	item: Record<string, unknown>,
	site: string,
	key: "query" | "page",
): Record<string, unknown> | null {
	const date = parseWcfDate(item.Date);
	if (date === null) return null;
	const value = typeof item.Query === "string" ? item.Query : null;
	if (value === null || value === "") return null;
	return {
		site_url: site,
		date,
		[key]: value,
		impressions: count(item.Impressions),
		clicks: count(item.Clicks),
		avg_click_position: real(item.AvgClickPosition),
		avg_impression_position: real(item.AvgImpressionPosition),
	};
}

/** `CrawlStats`' counts, by their Bing names, as the table's columns. */
const CRAWL_COUNTS = [
	["CrawledPages", "crawled_pages"],
	["CrawlErrors", "crawl_errors"],
	["InIndex", "in_index"],
	["InLinks", "in_links"],
	["Code2xx", "code_2xx"],
	["Code301", "code_301"],
	["Code302", "code_302"],
	["Code4xx", "code_4xx"],
	["Code5xx", "code_5xx"],
	["AllOtherCodes", "all_other_codes"],
	["BlockedByRobotsTxt", "blocked_by_robots_txt"],
	["ContainsMalware", "contains_malware"],
	["DnsFailures", "dns_failures"],
	["ConnectionTimeout", "connection_timeout"],
] as const;

/** A `CrawlStats` row (`GetCrawlStats`) as `bing_crawl_stats` holds it; null where its date doesn't parse. */
export function crawlStatsRowOf(
	item: Record<string, unknown>,
	site: string,
): Record<string, unknown> | null {
	const date = parseWcfDate(item.Date);
	if (date === null) return null;
	const row: Record<string, unknown> = { site_url: site, date };
	for (const [from, to] of CRAWL_COUNTS) row[to] = count(item[from]);
	return row;
}

/** `UrlWithCrawlIssues.CrawlIssues`' bits (read 2026-12-13), each a fault kept as a flag. */
export const CRAWL_ISSUE_BITS = {
	is_4xx: 4,
	is_5xx: 8,
	robots_blocked: 16,
	malware: 32,
	important_url_blocked: 64,
	dns_error: 128,
	timeout: 256,
} as const;
/** `Code301` (1) and `Code302` (2): a redirect, no fault, left out. */
export const REDIRECT_BITS = 1 | 2;

export type CrawlIssueFlag = keyof typeof CRAWL_ISSUE_BITS;

/** Issue bits as flags; 301 and 302 left out. */
export function crawlIssueFlags(bits: number): Record<CrawlIssueFlag, boolean> {
	const out = {} as Record<CrawlIssueFlag, boolean>;
	for (const [flag, bit] of Object.entries(CRAWL_ISSUE_BITS))
		out[flag as CrawlIssueFlag] = (bits & bit) !== 0;
	return out;
}

/**
 * A `UrlWithCrawlIssues` row (`GetCrawlIssues`) as `bing_crawl_issues`
 * holds it: null where it names no URL, or where its only issues are
 * redirects.
 */
export function crawlIssueRowOf(
	item: Record<string, unknown>,
	site: string,
): Record<string, unknown> | null {
	if (typeof item.Url !== "string" || item.Url === "") return null;
	const bits = count(item.Issues);
	if ((bits & ~REDIRECT_BITS) === 0) return null;
	return {
		site_url: site,
		url: item.Url,
		http_code: real(item.HttpCode),
		in_links: count(item.InLinks),
		...crawlIssueFlags(bits),
	};
}
