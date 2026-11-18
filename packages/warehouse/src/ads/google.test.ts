/**
 * Google Ads reads against the shapes v26 documents (read 2026-11-18): the
 * JWT bearer grant a service account's token comes from, `searchStream`'s
 * request and its batches, each query's resource and fields, the rows as
 * the tables take them, and each failure told as what to do.
 */

import { describe, expect, it } from "vitest";
import { fakeGoogle, googleAccountRows, googleError, serviceAccount } from "./fakes.fixture.ts";
import {
	ADWORDS_SCOPE,
	customerIdOf,
	GOOGLE_QUERIES,
	type GoogleAccount,
	googleAds,
	googleCustomer,
	googleFailure,
	googleKeywords,
	googleMetrics,
	googleSearchTerms,
	googleToken,
	searchStream,
	serviceAccountOf,
	signedAssertion,
} from "./google.ts";
import { AdReadError } from "./types.ts";

const decode = (part: string) =>
	JSON.parse(atob(part.replaceAll("-", "+").replaceAll("_", "/"))) as Record<string, unknown>;

async function account(login: string | null = null): Promise<GoogleAccount> {
	const { key } = await serviceAccount();
	return { customer_id: "1234567890", login_customer_id: login, key };
}

describe("a service account's token", () => {
	it("is asked of Google's own endpoint with an RS256 assertion for the adwords scope, which verifies", async () => {
		const { key, publicKey } = await serviceAccount();
		const now = Date.parse("2026-11-18T06:00:00Z");
		const assertion = await signedAssertion(key, now);
		const [header, claims, signature] = assertion.split(".") as [string, string, string];
		expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT" });
		expect(decode(claims)).toEqual({
			iss: key.client_email,
			scope: ADWORDS_SCOPE,
			aud: "https://oauth2.googleapis.com/token",
			iat: now / 1000,
			exp: now / 1000 + 3600,
		});
		const bytes = Uint8Array.from(atob(signature.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
			c.charCodeAt(0),
		);
		expect(
			await crypto.subtle.verify(
				"RSASSA-PKCS1-v1_5",
				publicKey,
				bytes,
				new TextEncoder().encode(`${header}.${claims}`),
			),
		).toBe(true);

		const google = fakeGoogle({});
		// A key file naming another token endpoint is never sent there.
		const token = await googleToken(
			{ ...key, token_uri: "https://evil.example/token" } as typeof key,
			{
				fetch: google.fetch,
				now: () => now,
			},
		);
		expect(token).toBe("ya29.token");
		expect(google.requests[0]?.url).toBe("https://oauth2.googleapis.com/token");
		const form = new URLSearchParams(google.requests[0]?.body);
		expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
		expect(form.get("assertion")?.split(".")).toHaveLength(3);
	});

	it("a key Google refuses is a setup problem: make a new key", async () => {
		const { key } = await serviceAccount();
		const refusing = async () =>
			new Response(
				JSON.stringify({ error: "invalid_grant", error_description: "Invalid JWT Signature." }),
				{
					status: 400,
				},
			);
		const error = await googleToken(key, { fetch: refusing, now: Date.now }).catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(AdReadError);
		expect((error as AdReadError).kind).toBe("setup");
		expect((error as AdReadError).problem).toMatchObject({ code: "credential_invalid" });
		expect((error as AdReadError).problem.fix).toMatch(/new JSON key/);
	});

	it("takes the key file as given, and says what one holds where it is none", () => {
		expect(
			serviceAccountOf('{"client_email":"a@b","private_key":"-----BEGIN PRIVATE KEY-----x"}'),
		).toMatchObject({
			client_email: "a@b",
		});
		expect(serviceAccountOf("not json")).toMatch(/JSON key file/);
		expect(serviceAccountOf({ client_email: "a@b" })).toMatch(/private_key/);
		expect(customerIdOf("123-456-7890")).toBe("1234567890");
		expect(customerIdOf("12345")).toBeNull();
	});
});

describe("searchStream", () => {
	it("posts the query to v26 with the token and the manager's id, no developer token, every batch's rows", async () => {
		const google = fakeGoogle(googleAccountRows());
		const rows = await searchStream(
			await account("9876543210"),
			"tok",
			GOOGLE_QUERIES.campaigns,
			google.fetch,
		);
		expect(rows).toHaveLength(2);
		const [request] = google.requests;
		expect(request?.url).toBe(
			"https://googleads.googleapis.com/v26/customers/1234567890/googleAds:searchStream",
		);
		expect(request?.method).toBe("POST");
		expect(request?.headers.authorization).toBe("Bearer tok");
		expect(request?.headers["login-customer-id"]).toBe("9876543210");
		expect(request?.headers["developer-token"]).toBeUndefined();
		expect(JSON.parse(request?.body ?? "{}")).toEqual({ query: GOOGLE_QUERIES.campaigns });
	});

	it("sends no manager's id where the account is reached directly", async () => {
		const google = fakeGoogle(googleAccountRows());
		await searchStream(await account(), "tok", GOOGLE_QUERIES.customer, google.fetch);
		expect(google.requests[0]?.headers["login-customer-id"]).toBeUndefined();
	});

	it("reads each resource it is documented to, the dates inclusive, Performance Max's search terms apart", () => {
		const from = (query: string) => /FROM (\w+)/.exec(query)?.[1];
		expect(from(GOOGLE_QUERIES.keywords)).toBe("ad_group_criterion");
		expect(GOOGLE_QUERIES.keywords).toContain(
			"ad_group_criterion.quality_info.post_click_quality_score",
		);
		expect(from(GOOGLE_QUERIES.ads)).toBe("ad_group_ad");
		expect(GOOGLE_QUERIES.ads).toContain("ad_group_ad.ad.responsive_search_ad.headlines");
		expect(GOOGLE_QUERIES.searchTerms("2026-11-11", "2026-11-17")).toContain(
			"FROM search_term_view WHERE segments.date BETWEEN '2026-11-11' AND '2026-11-17'",
		);
		const pmax = GOOGLE_QUERIES.pmaxSearchTerms("2026-11-11", "2026-11-17");
		expect(from(pmax)).toBe("campaign_search_term_view");
		expect(pmax).toContain("campaign.advertising_channel_type = 'PERFORMANCE_MAX'");
		// Keyword segments would leave Performance Max out (the view's own note).
		expect(pmax).not.toContain("segments.keyword");
		for (const query of [
			GOOGLE_QUERIES.campaignMetrics("a", "b"),
			GOOGLE_QUERIES.adGroupMetrics("a", "b"),
			GOOGLE_QUERIES.assetGroupMetrics("a", "b"),
		]) {
			expect(query).toContain("metrics.cost_micros");
			expect(query).toContain("segments.date");
		}
	});
});

describe("rows as the tables take them", () => {
	const rows = googleAccountRows();

	it("an ad's headlines, descriptions and final URLs a row each; an asset group's final URLs too", () => {
		const { ads, assets } = googleAds(rows.ad_group_ad ?? [], rows.asset_group ?? []);
		expect(ads).toEqual([
			{
				campaign_id: "11",
				ad_group_id: "111",
				ad_id: "1111",
				name: null,
				status: "ENABLED",
				type: "RESPONSIVE_SEARCH_AD",
				final_url: "https://shop.example/brand",
			},
		]);
		expect(assets.map((a) => [a.field, a.position, a.text, a.pinned])).toEqual([
			["headline", 0, "Headline 1", "HEADLINE_1"],
			["headline", 1, "Headline 2", null],
			["headline", 2, "Headline 3", null],
			["description", 0, "Free shipping on every order.", null],
			["final_url", 0, "https://shop.example/brand", null],
			["final_url", 0, "https://shop.example/", null],
		]);
		expect(assets.at(-1)).toMatchObject({ ad_group_id: "121", ad_id: null });
	});

	it("keywords with their quality score's three parts", () => {
		expect(googleKeywords(rows.ad_group_criterion ?? [])).toEqual([
			{
				campaign_id: "11",
				ad_group_id: "111",
				keyword_id: "9001",
				text: "acme shoes",
				match_type: "EXACT",
				status: "ENABLED",
				quality_score: 7,
				ad_relevance: "ABOVE_AVERAGE",
				landing_page_experience: "BELOW_AVERAGE",
				expected_ctr: "AVERAGE",
			},
		]);
	});

	it("search terms with cost in the account's currency, not micros; Performance Max's by campaign", () => {
		const terms = googleSearchTerms(
			rows.search_term_view ?? [],
			rows.campaign_search_term_view ?? [],
			"USD",
		);
		expect(terms[0]).toMatchObject({
			date: "2026-11-17",
			search_term: "acme running shoes",
			keyword_text: "acme shoes",
			cost: 9,
			clicks: 20,
			currency: "USD",
		});
		expect(terms[1]).toMatchObject({
			campaign_id: "12",
			ad_group_id: null,
			search_term: "cheap shoes",
			cost: 2,
		});
	});

	it("metrics a disjoint slice each: ad groups, asset groups, and only what a campaign spent beyond them", () => {
		const metrics = googleMetrics(
			rows.campaign ?? [],
			rows.ad_group ?? [],
			rows.asset_group ?? [],
			"USD",
		);
		expect(
			metrics.map((m) => [m.level, m.campaign_id, m.ad_group_id, m.impressions, m.cost]),
		).toEqual([
			["ad_group", "11", "111", 1000, 25],
			["asset_group", "12", "121", 400, 10],
			// Search's whole was its ad group's: no campaign row. Performance Max's rest is its own.
			["campaign", "12", null, 100, 2.5],
		]);
		const sum = (key: string) => metrics.reduce((n, m) => n + Number(m[key]), 0);
		expect(sum("cost")).toBe(37.5);
		expect(sum("impressions")).toBe(1500);
		expect(googleCustomer(rows.customer ?? [])).toEqual({
			name: "Acme",
			currency: "USD",
			time_zone: "America/New_York",
		});
	});
});

describe("a failure, told as what to do", () => {
	const fail = async (status: number, kind: string, code: string, login: string | null = null) =>
		googleFailure(status, googleError(status, kind, code).body, await account(login));

	it("a Cloud project at Test: apply for Explorer, on its own Overview page", async () => {
		for (const code of ["CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION", "ACTION_NOT_PERMITTED"]) {
			const error = await fail(403, "authorizationError", code);
			expect(error?.kind).toBe("setup");
			expect(error?.problem.code).toBe("cloud_project_not_approved");
			expect(error?.problem.fix).toMatch(/Apply for Explorer access/);
			expect(error?.problem.fix).toContain(
				"https://console.cloud.google.com/apis/api/googleads.googleapis.com/overview?project=acme-ads",
			);
		}
	});

	it("the service account not a user: add it, by its email, through the manager where there is one", async () => {
		const direct = await fail(403, "authorizationError", "USER_PERMISSION_DENIED");
		expect(direct?.problem.code).toBe("permission_denied");
		expect(direct?.problem.fix).toContain("reader@acme-ads.iam.gserviceaccount.com");
		expect(direct?.problem.fix).toMatch(/Read only/);
		expect(direct?.problem.fix).toMatch(/login_customer_id/);
		const managed = await fail(403, "authorizationError", "USER_PERMISSION_DENIED", "9876543210");
		expect(managed?.problem.fix).toContain("manager account 9876543210");
	});

	it("the rest of the setup problems, and the quotas", async () => {
		expect((await fail(403, "authorizationError", "CUSTOMER_NOT_ENABLED"))?.problem.code).toBe(
			"customer_not_enabled",
		);
		const disabled = googleFailure(
			403,
			{
				error: {
					code: 403,
					message: "Google Ads API has not been used in project 1 before or it is disabled.",
					details: [{ reason: "SERVICE_DISABLED", domain: "googleapis.com" }],
				},
			},
			await account(),
		);
		expect(disabled?.problem.code).toBe("api_not_enabled");
		const daily = await fail(429, "quotaError", "RESOURCE_EXHAUSTED");
		expect(daily).toMatchObject({ kind: "rate_limited", daily: true });
		expect(daily?.problem.fix).toMatch(/Basic access/);
		const minute = await fail(429, "quotaError", "RESOURCE_TEMPORARILY_EXHAUSTED");
		expect(minute).toMatchObject({ kind: "rate_limited", daily: false, retryAfterMs: 60_000 });
		expect((await fail(400, "queryError", "UNRECOGNIZED_FIELD"))?.kind).toBe("invalid");
		// A server's failure is no refusal: retried.
		expect(
			googleFailure(503, { error: { code: 503, message: "unavailable" } }, await account()),
		).toBeNull();
	});

	it("a failed stream throws the refusal, its body an array as streams send one", async () => {
		const google = fakeGoogle({}, () => ({
			status: 403,
			body: [
				googleError(403, "authorizationError", "CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION").body,
			],
		}));
		const error = await searchStream(
			await account(),
			"t",
			GOOGLE_QUERIES.customer,
			google.fetch,
		).catch((e: unknown) => e);
		expect((error as AdReadError).problem.code).toBe("cloud_project_not_approved");
	});
});
