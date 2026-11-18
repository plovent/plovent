/**
 * Stand-ins for the ad platforms, answering as their documented shapes are
 * (Google Ads REST v26, Graph v27.0, OpenAI's Advertiser API v1): each a
 * `fetch` that records every request, for tests. Nothing here reaches a
 * platform.
 */

import type { GoogleServiceAccount } from "./types.ts";

export interface Recorded {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: string;
}

export type Answer = { status?: number; body: unknown; headers?: Record<string, string> };

/** A fetch answering by a handler, recording what it was asked. */
export function fakeFetch(handle: (request: Recorded) => Answer | Promise<Answer>) {
	const requests: Recorded[] = [];
	const fetcher = async (input: string, init: RequestInit = {}): Promise<Response> => {
		const headers: Record<string, string> = {};
		new Headers(init.headers).forEach((value, key) => {
			headers[key] = value;
		});
		const request: Recorded = {
			url: String(input),
			method: init.method ?? "GET",
			headers,
			body: typeof init.body === "string" ? init.body : "",
		};
		requests.push(request);
		const answer = await handle(request);
		return new Response(JSON.stringify(answer.body), {
			status: answer.status ?? 200,
			headers: { "content-type": "application/json", ...answer.headers },
		});
	};
	return { fetch: fetcher, requests };
}

/** A real RSA key pair's service account, so its assertions verify. */
export async function serviceAccount(): Promise<{
	key: GoogleServiceAccount;
	publicKey: CryptoKey;
}> {
	const pair = (await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const der = new Uint8Array(
		(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
	);
	let binary = "";
	for (const byte of der) binary += String.fromCharCode(byte);
	const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(binary).replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
	return {
		key: {
			client_email: "reader@acme-ads.iam.gserviceaccount.com",
			private_key: pem,
			project_id: "acme-ads",
		},
		publicKey: pair.publicKey,
	};
}

/** Google's GAQL rows by the resource a query reads, `FROM x`. */
export type GoogleRows = Record<string, Array<Record<string, unknown>>>;

/** A stand-in Google: its token endpoint and `searchStream`, answering by the query's resource, in two batches. */
export function fakeGoogle(
	rows: GoogleRows,
	fail?: (request: Recorded, query: string) => Answer | null,
) {
	return fakeFetch((request) => {
		if (request.url === "https://oauth2.googleapis.com/token") {
			return { body: { access_token: "ya29.token", expires_in: 3599, token_type: "Bearer" } };
		}
		const query = (JSON.parse(request.body || "{}") as { query?: string }).query ?? "";
		const failed = fail?.(request, query);
		if (failed) return failed;
		const resource = /FROM\s+(\w+)/.exec(query)?.[1] ?? "";
		const all = rows[resource] ?? [];
		const half = Math.ceil(all.length / 2);
		return {
			body: [
				{ results: all.slice(0, half), fieldMask: "x", requestId: "r1" },
				{
					results: all.slice(half),
					fieldMask: "x",
					requestId: "r1",
					queryResourceConsumption: "1",
				},
			],
		};
	});
}

/** A Google Ads failure as REST answers one. */
export function googleError(status: number, kind: string, code: string, message = code): Answer {
	return {
		status,
		body: {
			error: {
				code: status,
				message,
				status:
					status === 403
						? "PERMISSION_DENIED"
						: status === 429
							? "RESOURCE_EXHAUSTED"
							: "INVALID_ARGUMENT",
				details: [
					{
						"@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure",
						errors: [{ errorCode: { [kind]: code }, message }],
						requestId: "req-1",
					},
				],
			},
		},
	};
}

/** One account's Google objects and two days of metrics. */
export function googleAccountRows(options: { headlines?: number; day?: string } = {}): GoogleRows {
	const day = options.day ?? "2026-11-17";
	const headlines = Array.from({ length: options.headlines ?? 3 }, (_, i) => ({
		text: `Headline ${i + 1}`,
		...(i === 0 ? { pinnedField: "HEADLINE_1" } : {}),
	}));
	const metric = (
		impressions: number,
		clicks: number,
		costMicros: number,
		conversions: number,
	) => ({
		impressions: String(impressions),
		clicks: String(clicks),
		costMicros: String(costMicros),
		conversions,
		conversionsValue: conversions * 50,
	});
	return {
		customer: [
			{
				customer: {
					id: "1234567890",
					descriptiveName: "Acme",
					currencyCode: "USD",
					timeZone: "America/New_York",
				},
			},
		],
		campaign: [
			{
				campaign: {
					id: "11",
					name: "Search brand",
					status: "ENABLED",
					advertisingChannelType: "SEARCH",
					biddingStrategyType: "TARGET_CPA",
				},
				segments: { date: day },
				metrics: metric(1000, 50, 25_000_000, 4),
			},
			{
				campaign: {
					id: "12",
					name: "PMax",
					status: "ENABLED",
					advertisingChannelType: "PERFORMANCE_MAX",
				},
				segments: { date: day },
				metrics: metric(500, 20, 12_500_000, 2),
			},
		],
		ad_group: [
			{
				campaign: { id: "11" },
				adGroup: { id: "111", name: "Brand exact", status: "ENABLED", type: "SEARCH_STANDARD" },
				segments: { date: day },
				metrics: metric(1000, 50, 25_000_000, 4),
			},
		],
		asset_group: [
			{
				campaign: { id: "12" },
				assetGroup: {
					id: "121",
					name: "All products",
					status: "ENABLED",
					finalUrls: ["https://shop.example/"],
				},
				segments: { date: day },
				metrics: metric(400, 15, 10_000_000, 2),
			},
		],
		ad_group_ad: [
			{
				campaign: { id: "11" },
				adGroup: { id: "111" },
				adGroupAd: {
					status: "ENABLED",
					ad: {
						id: "1111",
						type: "RESPONSIVE_SEARCH_AD",
						finalUrls: ["https://shop.example/brand"],
						responsiveSearchAd: {
							headlines,
							descriptions: [{ text: "Free shipping on every order." }],
						},
					},
				},
			},
		],
		ad_group_criterion: [
			{
				campaign: { id: "11" },
				adGroup: { id: "111" },
				adGroupCriterion: {
					criterionId: "9001",
					status: "ENABLED",
					keyword: { text: "acme shoes", matchType: "EXACT" },
					qualityInfo: {
						qualityScore: 7,
						creativeQualityScore: "ABOVE_AVERAGE",
						postClickQualityScore: "BELOW_AVERAGE",
						searchPredictedCtr: "AVERAGE",
					},
				},
			},
		],
		search_term_view: [
			{
				campaign: { id: "11" },
				adGroup: { id: "111" },
				searchTermView: { searchTerm: "acme running shoes", status: "NONE" },
				segments: { date: day, keyword: { info: { text: "acme shoes", matchType: "EXACT" } } },
				metrics: metric(300, 20, 9_000_000, 1),
			},
		],
		campaign_search_term_view: [
			{
				campaign: { id: "12" },
				campaignSearchTermView: { searchTerm: "cheap shoes" },
				segments: { date: day },
				metrics: metric(80, 5, 2_000_000, 1),
			},
		],
	};
}
