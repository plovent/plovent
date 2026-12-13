/**
 * Google Ads reads (API v26, read 2026-11-18): a service account's token by
 * OAuth 2.0's JWT bearer grant (`https://www.googleapis.com/auth/adwords`,
 * no developer token: Google stopped reading them on 2026-09-09), and
 * GAQL through `googleAds:searchStream`, one operation a query whatever its
 * rows ([quotas](https://developers.google.com/google-ads/api/docs/best-practices/quotas)).
 * A daily read is eleven queries: the customer, four of objects, keywords,
 * two of search terms and three of metrics.
 *
 * Errors are told as what to do: a Cloud project still at Test access
 * (`CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION`, `ACTION_NOT_PERMITTED`
 * before v25) is "apply for Explorer access"; a service account not added
 * to the account (`USER_PERMISSION_DENIED`) is "add it as a user", naming
 * its email; the API not enabled in the project, a disabled customer, a
 * key Google refuses each their own. `RESOURCE_EXHAUSTED` is the day's
 * quota; `RESOURCE_TEMPORARILY_EXHAUSTED` a minute's.
 */

import { AdReadError, type GoogleServiceAccount, plainText, type SetupProblem } from "./types.ts";

export const GOOGLE_ADS_VERSION = "v26";
export const GOOGLE_ADS_BASE = "https://googleads.googleapis.com";
export const ADWORDS_SCOPE = "https://www.googleapis.com/auth/adwords";
/** Always Google's own token endpoint, never a key file's `token_uri`, so a signed assertion goes nowhere else. */
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A key file as given: the JSON text or the object. Why not, where it is no key. */
export function serviceAccountOf(value: unknown): GoogleServiceAccount | string {
	let key: unknown = value;
	if (typeof value === "string") {
		try {
			key = JSON.parse(value);
		} catch {
			return "`service_account` is the JSON key file Google gives for a service account";
		}
	}
	if (
		key === null ||
		typeof key !== "object" ||
		typeof (key as Record<string, unknown>).client_email !== "string" ||
		typeof (key as Record<string, unknown>).private_key !== "string" ||
		!String((key as Record<string, unknown>).private_key).includes("PRIVATE KEY")
	) {
		return "`service_account` holds `client_email` and `private_key`: the JSON key file Google gives";
	}
	const record = key as Record<string, unknown>;
	return {
		client_email: String(record.client_email),
		private_key: String(record.private_key),
		...(typeof record.project_id === "string" ? { project_id: record.project_id } : {}),
	};
}

const base64Url = (bytes: Uint8Array) => {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};
const encoded = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)));

function pemBytes(pem: string): Uint8Array {
	const body = pem
		.replace(/-----BEGIN [^-]+-----/, "")
		.replace(/-----END [^-]+-----/, "")
		.replace(/\\n/g, "")
		.replace(/\s+/g, "");
	return Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
}

/**
 * The JWT the token endpoint takes, signed RS256 with the key's private key,
 * for a scope: Google Ads' unless another is named (Search Console's
 * `webmasters.readonly`, API.md §5.72).
 */
export async function signedAssertion(
	key: GoogleServiceAccount,
	nowMs: number,
	scope: string = ADWORDS_SCOPE,
): Promise<string> {
	const iat = Math.floor(nowMs / 1000);
	const unsigned = `${encoded({ alg: "RS256", typ: "JWT" })}.${encoded({
		iss: key.client_email,
		scope,
		aud: GOOGLE_TOKEN_URL,
		iat,
		exp: iat + 3600,
	})}`;
	const signing = await crypto.subtle.importKey(
		"pkcs8",
		pemBytes(key.private_key),
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"RSASSA-PKCS1-v1_5",
		signing,
		new TextEncoder().encode(unsigned),
	);
	return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}

const keyProblem = (key: GoogleServiceAccount, said: string): SetupProblem => ({
	code: "credential_invalid",
	message: `Google refused the service account ${key.client_email}: ${said}`,
	fix: "Make a new JSON key for the service account in the Cloud console (IAM & Admin → Service accounts → Keys → Add key), then replace the account's credential with it.",
});

/** An access token for the key and a scope (Google Ads' unless named): never kept past the read that asked for it. */
export async function googleToken(
	key: GoogleServiceAccount,
	deps: { fetch: Fetch; now: () => number },
	scope: string = ADWORDS_SCOPE,
): Promise<string> {
	let assertion: string;
	try {
		assertion = await signedAssertion(key, deps.now(), scope);
	} catch (error) {
		throw new AdReadError(
			"setup",
			keyProblem(
				key,
				`its private key cannot sign (${error instanceof Error ? error.name : "error"})`,
			),
		);
	}
	const response = await deps.fetch(GOOGLE_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
			assertion,
		}).toString(),
	});
	const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
	if (response.ok && typeof body?.access_token === "string") return body.access_token;
	if (response.status >= 500)
		throw new Error(`Google's token endpoint answered ${response.status}`);
	const said = plainText(body?.error_description ?? body?.error) ?? String(response.status);
	throw new AdReadError("setup", keyProblem(key, said));
}

/** Who a read is: the account, the manager it goes through, and the service account. */
export interface GoogleAccount {
	customer_id: string;
	login_customer_id: string | null;
	key: GoogleServiceAccount;
}

/** Ten digits, as Google's headers and paths take a customer id: `123-456-7890` taken too. */
export function customerIdOf(value: unknown): string | null {
	if (typeof value !== "string" && typeof value !== "number") return null;
	const digits = String(value).replaceAll("-", "").trim();
	return /^\d{10}$/.test(digits) ? digits : null;
}

/** The error codes a Google Ads failure carries, as `authorizationError.USER_PERMISSION_DENIED`. */
export function googleErrorCodes(body: unknown): string[] {
	const codes: string[] = [];
	const visit = (value: unknown) => {
		if (Array.isArray(value)) {
			for (const one of value) visit(one);
			return;
		}
		if (value === null || typeof value !== "object") return;
		const record = value as Record<string, unknown>;
		const code = record.errorCode;
		if (code && typeof code === "object") {
			for (const [kind, name] of Object.entries(code as Record<string, unknown>))
				codes.push(`${kind}.${String(name)}`);
		}
		const reason = record.reason;
		if (typeof reason === "string" && typeof record.domain === "string")
			codes.push(`reason.${reason}`);
		for (const [key, inner] of Object.entries(record)) if (key !== "errorCode") visit(inner);
	};
	visit(body);
	return [...new Set(codes)];
}

const MINUTE = 60_000;

/** What a failure's body says: `{error: {message}}`, a stream's `[{error: …}]`, or a bare status's `message`. */
function googleMessage(body: unknown): string | null {
	const first = Array.isArray(body) ? body[0] : body;
	if (!first || typeof first !== "object") return null;
	const record = first as Record<string, unknown>;
	const error = record.error as Record<string, unknown> | undefined;
	const message = error?.message ?? record.message;
	return typeof message === "string" ? message : null;
}

/** A Google Ads failure, told as what to do. */
export function googleFailure(
	status: number,
	body: unknown,
	account: GoogleAccount,
): AdReadError | null {
	const codes = googleErrorCodes(body);
	const has = (code: string) => codes.some((one) => one.endsWith(`.${code}`));
	const message = googleMessage(body) ?? codes[0] ?? String(status);
	const project = account.key.project_id;
	const consoleUrl = project
		? `https://console.cloud.google.com/apis/api/googleads.googleapis.com/overview?project=${encodeURIComponent(project)}`
		: "the Cloud console's Google Ads API Overview page";
	const short = message.slice(0, 300);
	if (has("CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION") || has("ACTION_NOT_PERMITTED")) {
		return new AdReadError("setup", {
			code: "cloud_project_not_approved",
			message: short,
			fix: `The service account's Cloud project${project ? ` (${project})` : ""} has Test access, which reaches test accounts only. Apply for Explorer access on ${consoleUrl}: it is reviewed automatically in most cases and allows 2,880 operations a day; a daily read uses 11. Then test the account again.`,
		});
	}
	if (has("SERVICE_DISABLED") || /has not been used in project|is disabled/i.test(message)) {
		return new AdReadError("setup", {
			code: "api_not_enabled",
			message: short,
			fix: `Enable the Google Ads API in the service account's Cloud project: ${consoleUrl}, Enable. Then apply for Explorer access on the same page.`,
		});
	}
	if (has("USER_PERMISSION_DENIED") || (status === 403 && has("PERMISSION_DENIED"))) {
		return new AdReadError("setup", {
			code: "permission_denied",
			message: short,
			fix: `In Google Ads (account ${account.customer_id}), Admin → Access and security → Users, add ${account.key.client_email} with Read only access (Standard if Read only is refused; never Email only, which service accounts cannot hold).${account.login_customer_id ? ` It is read through the manager account ${account.login_customer_id}: add it there, with the account linked under it.` : " Where the account is reached through a manager account, add it there and set `login_customer_id` to the manager's id."}`,
		});
	}
	if (has("CUSTOMER_NOT_ENABLED")) {
		return new AdReadError("setup", {
			code: "customer_not_enabled",
			message: short,
			fix: `The Google Ads account ${account.customer_id} is not enabled: finish its sign-up or reactivate it in Google Ads.`,
		});
	}
	if (has("CUSTOMER_NOT_FOUND") || has("INVALID_CUSTOMER_ID")) {
		return new AdReadError("setup", {
			code: "account_not_found",
			message: short,
			fix: `Check the customer id ${account.customer_id}: the ten digits at the top of Google Ads, without dashes. A new account can take a few minutes to be found.`,
		});
	}
	if (
		has("RESOURCE_TEMPORARILY_EXHAUSTED") ||
		has("EXCESSIVE_SHORT_TERM_QUERY_RESOURCE_CONSUMPTION")
	) {
		return new AdReadError(
			"rate_limited",
			{ code: "rate_limited", message: short, fix: "Nothing: the read waits and tries again." },
			MINUTE,
		);
	}
	if (
		has("RESOURCE_EXHAUSTED") ||
		has("EXCESSIVE_LONG_TERM_QUERY_RESOURCE_CONSUMPTION") ||
		status === 429
	) {
		return new AdReadError(
			"rate_limited",
			{
				code: "daily_quota_exhausted",
				message: short,
				fix: `The Cloud project's operations for the day are used up (Explorer allows 2,880 a day). The read tries again tomorrow; for more, apply for Basic access on ${consoleUrl}.`,
			},
			60 * MINUTE,
			true,
		);
	}
	if (
		status === 401 ||
		has("GOOGLE_ACCOUNT_COOKIE_INVALID") ||
		has("ACCESS_TOKEN_SCOPE_INSUFFICIENT")
	) {
		return new AdReadError("setup", keyProblem(account.key, short));
	}
	if (status === 400) {
		return new AdReadError("invalid", {
			code: "query_refused",
			message: short,
			fix: "Plovent's query was refused: this is Plovent's to fix; say so with the message.",
		});
	}
	return null;
}

/** One GAQL query through `searchStream`: every row, however many batches. */
export async function searchStream(
	account: GoogleAccount,
	token: string,
	query: string,
	fetcher: Fetch,
): Promise<Array<Record<string, unknown>>> {
	const response = await fetcher(
		`${GOOGLE_ADS_BASE}/${GOOGLE_ADS_VERSION}/customers/${account.customer_id}/googleAds:searchStream`,
		{
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				...(account.login_customer_id ? { "login-customer-id": account.login_customer_id } : {}),
			},
			body: JSON.stringify({ query }),
		},
	);
	const body = (await response.json().catch(() => null)) as unknown;
	if (
		!response.ok ||
		(Array.isArray(body) && body.some((one) => one && typeof one === "object" && "error" in one))
	) {
		const failure = googleFailure(response.status, body, account);
		if (failure) throw failure;
		throw new Error(`Google Ads answered ${response.status}`);
	}
	const batches = Array.isArray(body) ? body : body ? [body] : [];
	return batches.flatMap((batch) =>
		Array.isArray((batch as { results?: unknown }).results)
			? (batch as { results: Array<Record<string, unknown>> }).results
			: [],
	);
}

// ---- The queries ------------------------------------------------------------

/** GAQL's dates, inclusive. */
const during = (from: string, to: string) => `segments.date BETWEEN '${from}' AND '${to}'`;

export const GOOGLE_QUERIES = {
	customer:
		"SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone FROM customer LIMIT 1",
	campaigns:
		"SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.bidding_strategy_type FROM campaign WHERE campaign.status != 'REMOVED'",
	adGroups:
		"SELECT campaign.id, ad_group.id, ad_group.name, ad_group.status, ad_group.type FROM ad_group WHERE ad_group.status != 'REMOVED'",
	assetGroups:
		"SELECT campaign.id, asset_group.id, asset_group.name, asset_group.status, asset_group.final_urls FROM asset_group WHERE asset_group.status != 'REMOVED'",
	ads: "SELECT campaign.id, ad_group.id, ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.ad.type, ad_group_ad.status, ad_group_ad.ad.final_urls, ad_group_ad.ad.responsive_search_ad.headlines, ad_group_ad.ad.responsive_search_ad.descriptions FROM ad_group_ad WHERE ad_group_ad.status != 'REMOVED'",
	keywords:
		"SELECT campaign.id, ad_group.id, ad_group_criterion.criterion_id, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.status, ad_group_criterion.quality_info.quality_score, ad_group_criterion.quality_info.creative_quality_score, ad_group_criterion.quality_info.post_click_quality_score, ad_group_criterion.quality_info.search_predicted_ctr FROM ad_group_criterion WHERE ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.negative = FALSE AND ad_group_criterion.status != 'REMOVED'",
	searchTerms: (from: string, to: string) =>
		`SELECT campaign.id, ad_group.id, search_term_view.search_term, search_term_view.status, segments.keyword.info.text, segments.keyword.info.match_type, segments.date, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value FROM search_term_view WHERE ${during(from, to)}`,
	// Performance Max's own, by campaign: `search_term_view` leaves it out, and keyword segments would too.
	pmaxSearchTerms: (from: string, to: string) =>
		`SELECT campaign.id, campaign_search_term_view.search_term, segments.date, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value FROM campaign_search_term_view WHERE ${during(from, to)} AND campaign.advertising_channel_type = 'PERFORMANCE_MAX'`,
	campaignMetrics: (from: string, to: string) =>
		`SELECT campaign.id, segments.date, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value FROM campaign WHERE ${during(from, to)}`,
	adGroupMetrics: (from: string, to: string) =>
		`SELECT campaign.id, ad_group.id, segments.date, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value FROM ad_group WHERE ${during(from, to)}`,
	assetGroupMetrics: (from: string, to: string) =>
		`SELECT campaign.id, asset_group.id, segments.date, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value FROM asset_group WHERE ${during(from, to)}`,
} as const;

// ---- Rows as the tables take them ----------------------------------------------

type Row = Record<string, unknown>;
const at = (row: Row, path: string): unknown =>
	path
		.split(".")
		.reduce<unknown>(
			(value, key) => (value && typeof value === "object" ? (value as Row)[key] : undefined),
			row,
		);
const text = (row: Row, path: string): string | null => {
	return plainText(at(row, path));
};
const number = (row: Row, path: string): number => {
	const value = Number(at(row, path) ?? 0);
	return Number.isFinite(value) ? value : 0;
};

/** The account's own: its name, currency and time zone. */
export function googleCustomer(rows: readonly Row[]) {
	const row = rows[0] ?? {};
	return {
		name: text(row, "customer.descriptiveName"),
		currency: text(row, "customer.currencyCode"),
		time_zone: text(row, "customer.timeZone"),
	};
}

export function googleCampaigns(rows: readonly Row[], currency: string | null): Row[] {
	return rows.map((row) => ({
		campaign_id: text(row, "campaign.id"),
		name: text(row, "campaign.name"),
		status: text(row, "campaign.status"),
		channel: text(row, "campaign.advertisingChannelType"),
		bidding: text(row, "campaign.biddingStrategyType"),
		currency,
	}));
}

export function googleGroups(adGroups: readonly Row[], assetGroups: readonly Row[]): Row[] {
	return [
		...adGroups.map((row) => ({
			campaign_id: text(row, "campaign.id"),
			ad_group_id: text(row, "adGroup.id"),
			kind: "ad_group",
			name: text(row, "adGroup.name"),
			status: text(row, "adGroup.status"),
			type: text(row, "adGroup.type"),
		})),
		...assetGroups.map((row) => ({
			campaign_id: text(row, "campaign.id"),
			ad_group_id: text(row, "assetGroup.id"),
			kind: "asset_group",
			name: text(row, "assetGroup.name"),
			status: text(row, "assetGroup.status"),
			type: "PERFORMANCE_MAX",
		})),
	];
}

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Ads, and their text and final URLs a row each; asset groups' final URLs too. */
export function googleAds(
	ads: readonly Row[],
	assetGroups: readonly Row[],
): { ads: Row[]; assets: Row[] } {
	const out: Row[] = [];
	const assets: Row[] = [];
	for (const row of ads) {
		const ids = {
			campaign_id: text(row, "campaign.id"),
			ad_group_id: text(row, "adGroup.id"),
			ad_id: text(row, "adGroupAd.ad.id"),
		};
		const urls = listOf(at(row, "adGroupAd.ad.finalUrls")).map(String);
		out.push({
			...ids,
			name: text(row, "adGroupAd.ad.name"),
			status: text(row, "adGroupAd.status"),
			type: text(row, "adGroupAd.ad.type"),
			final_url: urls[0] ?? null,
		});
		const add = (field: string, items: unknown[]) =>
			items.forEach((item, position) => {
				const record = (item ?? {}) as Row;
				const value = typeof item === "string" ? item : record.text;
				if (typeof value !== "string") return;
				assets.push({
					...ids,
					field,
					position,
					text: value,
					pinned: typeof record.pinnedField === "string" ? record.pinnedField : null,
				});
			});
		add("headline", listOf(at(row, "adGroupAd.ad.responsiveSearchAd.headlines")));
		add("description", listOf(at(row, "adGroupAd.ad.responsiveSearchAd.descriptions")));
		add("final_url", urls);
	}
	for (const row of assetGroups) {
		listOf(at(row, "assetGroup.finalUrls")).forEach((url, position) =>
			assets.push({
				campaign_id: text(row, "campaign.id"),
				ad_group_id: text(row, "assetGroup.id"),
				ad_id: null,
				field: "final_url",
				position,
				text: String(url),
				pinned: null,
			}),
		);
	}
	return { ads: out, assets };
}

export function googleKeywords(rows: readonly Row[]): Row[] {
	return rows.map((row) => ({
		campaign_id: text(row, "campaign.id"),
		ad_group_id: text(row, "adGroup.id"),
		keyword_id: text(row, "adGroupCriterion.criterionId"),
		text: text(row, "adGroupCriterion.keyword.text"),
		match_type: text(row, "adGroupCriterion.keyword.matchType"),
		status: text(row, "adGroupCriterion.status"),
		quality_score: at(row, "adGroupCriterion.qualityInfo.qualityScore") ?? null,
		ad_relevance: text(row, "adGroupCriterion.qualityInfo.creativeQualityScore"),
		landing_page_experience: text(row, "adGroupCriterion.qualityInfo.postClickQualityScore"),
		expected_ctr: text(row, "adGroupCriterion.qualityInfo.searchPredictedCtr"),
	}));
}

const metricsOf = (row: Row, currency: string | null) => ({
	impressions: number(row, "metrics.impressions"),
	clicks: number(row, "metrics.clicks"),
	cost: number(row, "metrics.costMicros") / 1_000_000,
	conversions: number(row, "metrics.conversions"),
	conversions_value: number(row, "metrics.conversionsValue"),
	currency,
});

export function googleSearchTerms(
	search: readonly Row[],
	pmax: readonly Row[],
	currency: string | null,
): Row[] {
	return [
		...search.map((row) => ({
			date: text(row, "segments.date"),
			campaign_id: text(row, "campaign.id"),
			ad_group_id: text(row, "adGroup.id"),
			search_term: text(row, "searchTermView.searchTerm"),
			status: text(row, "searchTermView.status"),
			keyword_text: text(row, "segments.keyword.info.text"),
			match_type: text(row, "segments.keyword.info.matchType"),
			...metricsOf(row, currency),
		})),
		...pmax.map((row) => ({
			date: text(row, "segments.date"),
			campaign_id: text(row, "campaign.id"),
			ad_group_id: null,
			search_term: text(row, "campaignSearchTermView.searchTerm"),
			status: null,
			keyword_text: null,
			match_type: null,
			...metricsOf(row, currency),
		})),
	];
}

/**
 * Daily metrics, each row a disjoint slice: an ad group's, an asset
 * group's, and a campaign's only for what neither accounts for (Performance
 * Max's spend beyond its asset groups', a Smart campaign's whole), so the
 * rows sum to the account's.
 */
export function googleMetrics(
	campaigns: readonly Row[],
	adGroups: readonly Row[],
	assetGroups: readonly Row[],
	currency: string | null,
): Row[] {
	const out: Row[] = [];
	const covered = new Map<string, ReturnType<typeof metricsOf>>();
	const cover = (row: Row) => {
		const key = `${text(row, "campaign.id")}|${text(row, "segments.date")}`;
		const m = metricsOf(row, currency);
		const sum = covered.get(key) ?? { ...metricsOf({}, currency) };
		sum.impressions += m.impressions;
		sum.clicks += m.clicks;
		sum.cost += m.cost;
		sum.conversions += m.conversions;
		sum.conversions_value += m.conversions_value;
		covered.set(key, sum);
	};
	for (const row of adGroups) {
		cover(row);
		out.push({
			date: text(row, "segments.date"),
			level: "ad_group",
			campaign_id: text(row, "campaign.id"),
			ad_group_id: text(row, "adGroup.id"),
			ad_id: null,
			...metricsOf(row, currency),
		});
	}
	for (const row of assetGroups) {
		cover(row);
		out.push({
			date: text(row, "segments.date"),
			level: "asset_group",
			campaign_id: text(row, "campaign.id"),
			ad_group_id: text(row, "assetGroup.id"),
			ad_id: null,
			...metricsOf(row, currency),
		});
	}
	const round = (n: number) => Math.round(n * 1e6) / 1e6;
	for (const row of campaigns) {
		const whole = metricsOf(row, currency);
		const part = covered.get(`${text(row, "campaign.id")}|${text(row, "segments.date")}`);
		const rest = {
			impressions: whole.impressions - (part?.impressions ?? 0),
			clicks: whole.clicks - (part?.clicks ?? 0),
			cost: round(whole.cost - (part?.cost ?? 0)),
			conversions: round(whole.conversions - (part?.conversions ?? 0)),
			conversions_value: round(whole.conversions_value - (part?.conversions_value ?? 0)),
		};
		if (Object.values(rest).every((n) => Math.abs(n) < 1e-6)) continue;
		out.push({
			date: text(row, "segments.date"),
			level: "campaign",
			campaign_id: text(row, "campaign.id"),
			ad_group_id: null,
			ad_id: null,
			...rest,
			currency,
		});
	}
	return out;
}
