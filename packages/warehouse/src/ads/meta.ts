/**
 * Meta Marketing API reads (Graph API v27.0, read 2026-11-18) with the
 * customer's own system user's token (`ads_read`). A new app's Marketing API
 * tier, *Limited access*, is "heavily rate-limited per ad account. For
 * development only": a score of 60 an ad account, a read costing 1 and the
 * score decaying over 300 seconds, a block of 300 seconds past it. So a
 * daily read is a handful of calls an account: the account, its campaigns,
 * ad sets and ads (a page of up to 200 each), one asynchronous insights job
 * at the ad level by day, its polls and its pages; paced at least
 * `META_MIN_GAP_MS` apart, slowed where Meta's usage headers say an account
 * is half used, and stopped for as long as they say where it is nearly used
 * up or a throttling error comes back (codes 4, 17, 613, 80000, 80004).
 */

import { AdReadError, plainText } from "./types.ts";
import type { Fetch } from "./google.ts";

export const META_VERSION = "v27.0";
export const META_BASE = "https://graph.facebook.com";
/** The least time between two calls of one read. */
export const META_MIN_GAP_MS = 3_000;
/** The time between calls while an account's usage is over half. */
export const META_SLOW_GAP_MS = 15_000;
/** What Limited access blocks an account for past its score: 300 seconds. */
export const META_BLOCK_MS = 300_000;

type Row = Record<string, unknown>;

/** The ad account's id as Graph's paths take it: `act_` and its digits. */
export function metaAccountIdOf(value: unknown): string | null {
	if (typeof value !== "string" && typeof value !== "number") return null;
	const digits = String(value).trim().replace(/^act_/, "");
	return /^\d{5,20}$/.test(digits) ? digits : null;
}

/** The most an account's usage headers say is used, as a share of 100, and how long until it is regained. */
export function metaUsage(headers: Headers): { pct: number; regainMs: number } {
	let pct = 0;
	let regainMs = 0;
	const parse = (name: string): unknown => {
		const value = headers.get(name);
		if (!value) return null;
		try {
			return JSON.parse(value);
		} catch {
			return null;
		}
	};
	const business = parse("x-business-use-case-usage");
	if (business && typeof business === "object") {
		for (const list of Object.values(business as Record<string, unknown>)) {
			for (const one of Array.isArray(list) ? list : []) {
				const record = one as Row;
				for (const key of ["call_count", "total_cputime", "total_time"]) {
					const n = Number(record[key]);
					if (Number.isFinite(n)) pct = Math.max(pct, n);
				}
				const minutes = Number(record.estimated_time_to_regain_access);
				if (Number.isFinite(minutes)) regainMs = Math.max(regainMs, minutes * 60_000);
			}
		}
	}
	const account = parse("x-ad-account-usage") as Row | null;
	if (account) {
		const n = Number(account.acc_id_util_pct);
		if (Number.isFinite(n)) pct = Math.max(pct, n);
		const reset = Number(account.reset_time_duration);
		if (Number.isFinite(reset) && n >= 100) regainMs = Math.max(regainMs, reset * 1000);
	}
	const insights = parse("x-fb-ads-insights-throttle") as Row | null;
	if (insights) {
		for (const key of ["acc_id_util_pct", "app_id_util_pct"]) {
			const n = Number(insights[key]);
			if (Number.isFinite(n)) pct = Math.max(pct, n);
		}
	}
	return { pct, regainMs };
}

const LIMITED_FIX =
	"Nothing now: the read waits and tries again. Meta's Limited Marketing API tier is heavily rate-limited per ad account; if reads keep stopping here, request Full access for the app (App Review, after 500 calls in 15 days).";

/** A Graph failure, told as what to do; null where retrying may mend it. */
export function metaFailure(status: number, body: unknown, accountId: string): AdReadError | null {
	const error = ((body as Row | null)?.error ?? {}) as Row;
	const code = Number(error.code);
	const subcode = Number(error.error_subcode);
	const message = (plainText(error.error_user_msg ?? error.message) ?? String(status)).slice(
		0,
		300,
	);
	if ([4, 17, 32, 613, 80000, 80004].includes(code) || subcode === 2446079) {
		return new AdReadError(
			"rate_limited",
			{ code: "rate_limited", message, fix: LIMITED_FIX },
			META_BLOCK_MS,
		);
	}
	if (code === 190 || code === 102) {
		return new AdReadError("setup", {
			code: "token_invalid",
			message,
			fix: "The system user's token has expired or was revoked. In Business Settings → Users → System users, generate a new token for the system user with `ads_read`, then replace the account's credential with it.",
		});
	}
	if (code === 270) {
		return new AdReadError("setup", {
			code: "development_access",
			message,
			fix: `Meta refuses this call at the app's development access level: the token must be a system user's who is an admin of both the app and the ad account act_${accountId}.`,
		});
	}
	if (code === 10 || (code >= 200 && code <= 299) || subcode === 3191001 || code === 3) {
		return new AdReadError("setup", {
			code: "permission_denied",
			message,
			fix: `In Business Settings → Accounts → Ad accounts, assign act_${accountId} to the system user (View performance is enough), and generate its token with the \`ads_read\` permission.`,
		});
	}
	if (code === 100 && /does not exist|cannot be loaded|missing permissions/i.test(message)) {
		return new AdReadError("setup", {
			code: "account_not_found",
			message,
			fix: `Check the ad account id ${accountId}: the digits after \`act_\` in Ads Manager's URL, and that the system user is assigned to it.`,
		});
	}
	if (status === 400 || code === 100) {
		return new AdReadError("invalid", {
			code: "query_refused",
			message,
			fix: "Plovent's request was refused: this is Plovent's to fix; say so with the message.",
		});
	}
	return null;
}

/**
 * Calls of one read: paced, and stopped where Meta says the account is used
 * up. An answer that came with the account nearly used up is the caller's
 * all the same, as what it asked for was done (an insights job started, a
 * page read): the stop is the next call's, which is not made (`limited`),
 * and the caller's to wait out before anything further (`pauseMs`).
 */
export class MetaClient {
	private last: number | null = null;
	private gap = META_MIN_GAP_MS;
	/** What the next call is refused with, unmade: the last answer said the account is nearly used up. */
	private limited: AdReadError | null = null;
	/** The calls made, a refused one's among them, never one not made. */
	calls = 0;

	readonly accountId: string;
	private readonly token: string;
	private readonly fetcher: Fetch;
	private readonly wait: (ms: number) => Promise<void>;
	private readonly now: () => number;

	constructor(
		accountId: string,
		token: string,
		fetcher: Fetch,
		wait: (ms: number) => Promise<void>,
		now: () => number,
	) {
		this.accountId = accountId;
		this.token = token;
		this.fetcher = fetcher;
		this.wait = wait;
		this.now = now;
	}

	/** How long to stop for before another call, as the last answer said; 0 where it said nothing. */
	get pauseMs(): number {
		return this.limited?.retryAfterMs ?? 0;
	}

	/** A GET or POST of a Graph path, its answer's JSON. */
	async call(
		path: string,
		params: Record<string, string>,
		method: "GET" | "POST" = "GET",
	): Promise<Row> {
		// The answer before this said the next would be refused: not asked.
		if (this.limited) throw this.limited;
		const since = this.last === null ? Number.POSITIVE_INFINITY : this.now() - this.last;
		if (since < this.gap) await this.wait(this.gap - since);
		this.last = this.now();
		this.calls++;
		const url = path.startsWith("https://")
			? new URL(path)
			: new URL(`${META_BASE}/${META_VERSION}/${path}`);
		const form = new URLSearchParams(params);
		if (method === "GET") for (const [k, v] of form) url.searchParams.set(k, v);
		const response = await this.fetcher(url.toString(), {
			method,
			headers: {
				authorization: `Bearer ${this.token}`,
				...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}),
			},
			...(method === "POST" ? { body: form.toString() } : {}),
		});
		const usage = metaUsage(response.headers);
		this.gap = usage.pct >= 50 ? META_SLOW_GAP_MS : META_MIN_GAP_MS;
		const body = (await response.json().catch(() => null)) as Row | null;
		if (!response.ok || body?.error) {
			const failure = metaFailure(response.status, body, this.accountId);
			if (failure) throw failure;
			throw new Error(`Meta answered ${response.status}`);
		}
		if (usage.pct >= 90 || usage.regainMs > 0) {
			// This answer counts, and is returned: thrown away, a job it started would be started
			// again and the first left running. The next call would be refused: it is the one stopped,
			// for as long as Meta says.
			this.limited = new AdReadError(
				"rate_limited",
				{
					code: "rate_limited",
					message: `the ad account's usage is at ${usage.pct}%`,
					fix: LIMITED_FIX,
				},
				Math.max(usage.regainMs, META_BLOCK_MS),
			);
		}
		return body ?? {};
	}

	/** Every page of an edge, following `paging.next`. */
	async all(path: string, params: Record<string, string>): Promise<Row[]> {
		const rows: Row[] = [];
		let next: string | null = path;
		let first = true;
		while (next) {
			const page: Row = await this.call(next, first ? params : {});
			first = false;
			if (Array.isArray(page.data)) rows.push(...(page.data as Row[]));
			const paging = page.paging as Row | undefined;
			next = typeof paging?.next === "string" ? paging.next : null;
		}
		return rows;
	}
}

export const META_FIELDS = {
	account: "name,currency,timezone_name,account_status",
	campaigns: "id,name,status,effective_status,objective",
	adsets: "id,name,status,effective_status,campaign_id",
	ads: "id,name,status,effective_status,adset_id,campaign_id,creative{id,title,body,object_url,url_tags,object_story_spec,asset_feed_spec}",
	insights:
		"campaign_id,adset_id,ad_id,spend,impressions,clicks,actions,action_values,account_currency,date_start",
} as const;

/** The async insights job's states that mean it has stopped without its rows. */
export const META_JOB_FAILED = new Set(["Job Failed", "Job Skipped"]);

const text = plainText;

export function metaAccount(row: Row) {
	return {
		name: text(row.name),
		currency: text(row.currency),
		time_zone: text(row.timezone_name),
		account_status: Number(row.account_status),
	};
}

export function metaCampaigns(rows: readonly Row[], currency: string | null): Row[] {
	return rows.map((row) => ({
		campaign_id: text(row.id),
		name: text(row.name),
		status: text(row.effective_status ?? row.status),
		channel: text(row.objective),
		bidding: null,
		currency,
	}));
}

export function metaGroups(rows: readonly Row[]): Row[] {
	return rows.map((row) => ({
		campaign_id: text(row.campaign_id),
		ad_group_id: text(row.id),
		kind: "ad_set",
		name: text(row.name),
		status: text(row.effective_status ?? row.status),
		type: null,
	}));
}

/** Ads, and each one's creative's text and link a row each: its own, its link ad's, its asset feed's. */
export function metaAds(rows: readonly Row[]): { ads: Row[]; assets: Row[] } {
	const ads: Row[] = [];
	const assets: Row[] = [];
	for (const row of rows) {
		const ids = {
			campaign_id: text(row.campaign_id),
			ad_group_id: text(row.adset_id),
			ad_id: text(row.id),
		};
		const creative = (row.creative ?? {}) as Row;
		const link = ((creative.object_story_spec as Row | undefined)?.link_data ?? {}) as Row;
		const feed = (creative.asset_feed_spec ?? {}) as Row;
		const texts = (list: unknown, key: string) =>
			(Array.isArray(list) ? list : [])
				.map((one) => (one as Row)?.[key])
				.filter((one): one is string => typeof one === "string" && one !== "");
		const fields: Array<[string, string[]]> = [
			[
				"headline",
				[...texts([creative], "title"), ...texts([link], "name"), ...texts(feed.titles, "text")],
			],
			[
				"primary_text",
				[...texts([creative], "body"), ...texts([link], "message"), ...texts(feed.bodies, "text")],
			],
			["description", [...texts([link], "description"), ...texts(feed.descriptions, "text")]],
			[
				"final_url",
				[
					...texts([link], "link"),
					...texts([creative], "object_url"),
					...texts(feed.link_urls, "website_url"),
				],
			],
		];
		const urls = [...new Set(fields[3]?.[1] ?? [])];
		ads.push({
			...ids,
			name: text(row.name),
			status: text(row.effective_status ?? row.status),
			type: feed.titles || feed.bodies ? "DYNAMIC_CREATIVE" : null,
			final_url: urls[0] ?? null,
		});
		for (const [field, values] of fields) {
			[...new Set(values)].forEach((value, position) =>
				assets.push({ ...ids, field, position, text: value, pinned: null }),
			);
		}
	}
	return { ads, assets };
}

/** The sum of an actions list's values for the types counted. */
function actionSum(list: unknown, types: ReadonlySet<string>): number {
	let sum = 0;
	for (const one of Array.isArray(list) ? list : []) {
		const record = one as Row;
		if (typeof record.action_type === "string" && types.has(record.action_type)) {
			const n = Number(record.value);
			if (Number.isFinite(n)) sum += n;
		}
	}
	return sum;
}

/** Insights rows at the ad level by day: spend in the account's currency, conversions the actions counted. */
export function metaMetrics(rows: readonly Row[], conversionActions: readonly string[]): Row[] {
	const types = new Set(conversionActions);
	return rows.map((row) => ({
		date: text(row.date_start),
		level: "ad",
		campaign_id: text(row.campaign_id),
		ad_group_id: text(row.adset_id),
		ad_id: text(row.ad_id),
		impressions: Number(row.impressions ?? 0),
		clicks: Number(row.clicks ?? 0),
		cost: Number(row.spend ?? 0),
		conversions: actionSum(row.actions, types),
		conversions_value: actionSum(row.action_values, types),
		currency: text(row.account_currency),
	}));
}
