/**
 * OpenAI Advertiser API reads (v1 at `https://api.ads.openai.com`, read
 * 2026-11-18): a bearer key made on Ads Manager's Settings page, scoped to
 * one ad account, which `GET /v1/ad_account` names. Campaigns, each
 * campaign's ad groups (their `context_hints`, the nearest thing to
 * keywords), each ad group's ads (`creative.title`, `body`, `target_url`),
 * and `GET /v1/ad_account/insights` at the ad level by day: spend in the
 * account's currency in major units, never micros. Lists page by `after`
 * the last id while `has_more`. Limits are 600 requests a minute an
 * endpoint and 1,200 in all; a read is paced `OPENAI_GAP_MS` apart and
 * waits on a 429.
 */

import { AdReadError, plainText } from "./types.ts";
import type { Fetch } from "./google.ts";

export const OPENAI_ADS_BASE = "https://api.ads.openai.com/v1";
/** Ten requests a second at most, a sixth of the per-endpoint limit. */
export const OPENAI_GAP_MS = 100;

type Row = Record<string, unknown>;

/** An OpenAI Advertiser API failure, told as what to do; null where retrying may mend it. */
export function openaiFailure(
	status: number,
	body: unknown,
	retryAfter: string | null,
): AdReadError | null {
	const error = ((body as Row | null)?.error ?? body ?? {}) as Row;
	const message = (plainText(error.message) ?? String(status)).slice(0, 300);
	if (status === 401) {
		return new AdReadError("setup", {
			code: "key_invalid",
			message,
			fix: "OpenAI refused the Advertiser API key. Make a new one on Ads Manager's Settings page (ads.openai.com/settings), then replace the account's credential with it.",
		});
	}
	if (status === 403) {
		return new AdReadError("setup", {
			code: "permission_denied",
			message,
			fix: "The key cannot read this ad account: make it on the Settings page of the ad account to read, as each key is scoped to one account.",
		});
	}
	if (status === 429) {
		const seconds = Number(retryAfter);
		return new AdReadError(
			"rate_limited",
			{ code: "rate_limited", message, fix: "Nothing: the read waits and tries again." },
			Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 60_000,
		);
	}
	if (status === 400 || status === 404 || status === 422) {
		return new AdReadError("invalid", {
			code: "query_refused",
			message,
			fix: "Plovent's request was refused: this is Plovent's to fix; say so with the message.",
		});
	}
	return null;
}

export class OpenAiAdsClient {
	private last: number | null = null;
	calls = 0;

	private readonly key: string;
	private readonly fetcher: Fetch;
	private readonly wait: (ms: number) => Promise<void>;
	private readonly now: () => number;

	constructor(key: string, fetcher: Fetch, wait: (ms: number) => Promise<void>, now: () => number) {
		this.key = key;
		this.fetcher = fetcher;
		this.wait = wait;
		this.now = now;
	}

	async get(path: string, query: Array<[string, string]> = []): Promise<Row> {
		const since = this.last === null ? Number.POSITIVE_INFINITY : this.now() - this.last;
		if (since < OPENAI_GAP_MS) await this.wait(OPENAI_GAP_MS - since);
		this.last = this.now();
		this.calls++;
		const url = new URL(`${OPENAI_ADS_BASE}${path}`);
		for (const [key, value] of query) url.searchParams.append(key, value);
		const response = await this.fetcher(url.toString(), {
			headers: { authorization: `Bearer ${this.key}`, accept: "application/json" },
		});
		const body = (await response.json().catch(() => null)) as Row | null;
		if (!response.ok) {
			const failure = openaiFailure(response.status, body, response.headers.get("retry-after"));
			if (failure) throw failure;
			throw new Error(`OpenAI's Advertiser API answered ${response.status}`);
		}
		return body ?? {};
	}

	/** Every page of a list, by `after` the last id while `has_more`. */
	async list(path: string, query: Array<[string, string]>, limit = 500): Promise<Row[]> {
		const rows: Row[] = [];
		let after: string | null = null;
		for (;;) {
			const page = await this.get(path, [
				...query,
				["limit", String(limit)],
				...(after ? [["after", after] as [string, string]] : []),
			]);
			const data = Array.isArray(page.data) ? (page.data as Row[]) : [];
			rows.push(...data);
			const last = typeof page.last_id === "string" ? page.last_id : null;
			if (page.has_more !== true || !last || last === after) return rows;
			after = last;
		}
	}
}

const text = plainText;

export function openaiAccount(row: Row) {
	return {
		account_id: text(row.id),
		name: text(row.account_name ?? row.brand_name ?? row.name),
		currency: text(row.currency_code),
		time_zone: text(row.timezone),
	};
}

export function openaiCampaigns(rows: readonly Row[], currency: string | null): Row[] {
	return rows.map((row) => ({
		campaign_id: text(row.id),
		name: text(row.name),
		status: text(row.status),
		channel: null,
		bidding: text(row.bidding_type),
		currency,
	}));
}

export function openaiGroups(byCampaign: ReadonlyArray<[string, Row[]]>): {
	groups: Row[];
	keywords: Row[];
} {
	const groups: Row[] = [];
	const keywords: Row[] = [];
	for (const [campaign, rows] of byCampaign) {
		for (const row of rows) {
			groups.push({
				campaign_id: campaign,
				ad_group_id: text(row.id),
				kind: "ad_group",
				name: text(row.name),
				status: text(row.status),
				type: null,
			});
			(Array.isArray(row.context_hints) ? row.context_hints : []).forEach((hint, i) =>
				keywords.push({
					campaign_id: campaign,
					ad_group_id: text(row.id),
					keyword_id: `${String(row.id)}:${i}`,
					text: String(hint),
					match_type: "CONTEXT_HINT",
					status: text(row.status),
					quality_score: null,
					ad_relevance: null,
					landing_page_experience: null,
					expected_ctr: null,
				}),
			);
		}
	}
	return { groups, keywords };
}

export function openaiAds(byGroup: ReadonlyArray<[{ campaign: string; group: string }, Row[]]>): {
	ads: Row[];
	assets: Row[];
} {
	const ads: Row[] = [];
	const assets: Row[] = [];
	for (const [{ campaign, group }, rows] of byGroup) {
		for (const row of rows) {
			const creative = (row.creative ?? {}) as Row;
			const ids = { campaign_id: campaign, ad_group_id: group, ad_id: text(row.id) };
			ads.push({
				...ids,
				name: text(row.name),
				status: text(row.status),
				type: text(creative.type),
				final_url: text(creative.target_url),
			});
			for (const [field, value] of [
				["headline", creative.title],
				["description", creative.body],
				["final_url", creative.target_url],
			] as const) {
				if (typeof value === "string" && value !== "")
					assets.push({ ...ids, field, position: 0, text: value, pinned: null });
			}
		}
	}
	return { ads, assets };
}

/** A Unix time's day in the account's time zone, `YYYY-MM-DD`. */
export function dayIn(seconds: number, zone: string | null): string {
	try {
		return new Intl.DateTimeFormat("en-CA", {
			timeZone: zone ?? "UTC",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
		}).format(new Date(seconds * 1000));
	} catch {
		return new Date(seconds * 1000).toISOString().slice(0, 10);
	}
}

/** The insights' query: the ad level by day over the days, in the account's zone, these metrics. */
export function openaiInsightsQuery(
	from: string,
	to: string,
	zone: string | null,
): Array<[string, string]> {
	return [
		["aggregation_level", "ad"],
		["time_granularity", "daily"],
		[
			"time_ranges[]",
			JSON.stringify({ type: "date_range", since: from, until: to, timezone: zone ?? "UTC" }),
		],
		...[
			"campaign_id",
			"ad_id",
			"impressions",
			"clicks",
			"spend",
			"conversions",
			"order_created_attributed_sales",
		].map((field) => ["fields[]", field] as [string, string]),
	];
}

/** Insights rows: each ad's day, its ad group from the ads read, spend as given. */
export function openaiMetrics(
	rows: readonly Row[],
	groupOf: ReadonlyMap<string, string>,
	currency: string | null,
	zone: string | null,
): Row[] {
	return rows.map((row) => {
		const ad = text(row.ad_id ?? row.entity_id);
		const start = Number(row.start_time);
		return {
			date: Number.isFinite(start) ? dayIn(start, zone) : text(row.date),
			level: "ad",
			campaign_id: text(row.campaign_id),
			ad_group_id: ad ? (groupOf.get(ad) ?? null) : null,
			ad_id: ad,
			impressions: Number(row.impressions ?? 0),
			clicks: Number(row.clicks ?? 0),
			cost: Number(row.spend ?? 0),
			conversions: Number(row.conversions ?? 0),
			conversions_value: Number(row.order_created_attributed_sales ?? 0),
			currency,
		};
	});
}
