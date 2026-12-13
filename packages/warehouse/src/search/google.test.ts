/**
 * Search Console's calls against a stand-in Google: a quota refusal told
 * from a permission one by its body, waited out in place (its
 * `Retry-After` first), the day's quota and a permission refusal never
 * tried again, calls to one property paced, the property one path
 * segment, a token asked for `webmasters.readonly` alone, and numbers and
 * sitemaps as the tables hold them. After PostHog's tests of its reader
 * (MIT), by behaviour.
 */

import { describe, expect, it } from "vitest";
import { AdReadError } from "../ads/types.ts";
import { fakeFetch, serviceAccount } from "../ads/fakes.fixture.ts";
import {
	analyticsRowOf,
	isDailyQuotaError,
	isQuotaError,
	listSitemaps,
	MIN_REQUEST_INTERVAL_MS,
	queryDay,
	QUOTA_MAX_RETRIES,
	quotaBackoffMs,
	ROW_LIMIT,
	searchCall,
	searchToken,
	sitemapRowOf,
	Throttle,
} from "./google.ts";

const QUOTA = {
	error: { code: 403, errors: [{ domain: "usageLimits", reason: "quotaExceeded" }] },
};
const PERMISSION = { error: { code: 403, errors: [{ domain: "global", reason: "forbidden" }] } };
const DAILY = {
	error: { code: 403, errors: [{ domain: "usageLimits", reason: "dailyLimitExceeded" }] },
};
const headers = (h: Record<string, string> = {}) => new Headers(h);
/** A call that should have been refused, answered. */
const answered = (): never => {
	throw new Error("answered where a refusal was expected");
};

/** A clock that moves only when waited on. */
function clock() {
	let t = 1_000_000;
	const waits: number[] = [];
	return {
		now: () => t,
		wait: async (ms: number) => {
			waits.push(ms);
			t += ms;
		},
		waits,
	};
}

async function who() {
	return { property: "sc-domain:example.com", key: (await serviceAccount()).key };
}

describe("a refusal told by its body", () => {
	it.each([
		[200, { rows: [] }, false],
		[429, null, true],
		[403, QUOTA, true],
		[403, { error: { errors: [{ reason: "rateLimitExceeded" }] } }, true],
		[403, PERMISSION, false],
		[403, {}, false],
		[403, { error: null }, false],
		[403, { error: "Forbidden" }, false],
		[401, null, false],
	])("a %i with %j is a quota refusal: %s", (status, body, expected) => {
		expect(isQuotaError({ status, body })).toBe(expected);
	});

	it.each([
		[403, DAILY, true],
		[403, QUOTA, false],
		[403, { error: null }, false],
		[403, { error: "Forbidden" }, false],
		[429, null, false],
		[200, { rows: [] }, false],
	])("a %i with %j is the day's quota spent: %s", (status, body, expected) => {
		expect(isDailyQuotaError({ status, body })).toBe(expected);
	});

	it("waits what `Retry-After` says, else 2 s doubling", () => {
		expect(quotaBackoffMs({ headers: headers({ "retry-after": "30" }) }, 0)).toBe(30_000);
		expect(quotaBackoffMs({ headers: headers() }, 0)).toBe(2_000);
		expect(quotaBackoffMs({ headers: headers() }, 2)).toBe(8_000);
	});
});

describe("a call to Search Console", () => {
	it("waits a quota refusal out in place, then answers", async () => {
		let n = 0;
		const google = fakeFetch(() =>
			++n <= 2
				? { status: 403, body: QUOTA }
				: { body: { rows: [{ keys: ["2026-04-15"], clicks: 1 }] } },
		);
		const c = clock();
		const body = await searchCall(
			"https://x/q",
			{ method: "POST" },
			await who(),
			{ fetch: google.fetch, ...c },
			new Throttle(c),
		);
		expect(body).toEqual({ rows: [{ keys: ["2026-04-15"], clicks: 1 }] });
		expect(google.requests).toHaveLength(3);
		expect(c.waits.filter((ms) => ms >= 2_000)).toEqual([2_000, 4_000]);
	});

	it("gives up as rate limited after five waits, the read to be deferred", async () => {
		const google = fakeFetch(() => ({ status: 403, body: QUOTA }));
		const c = clock();
		const error = await searchCall(
			"https://x/q",
			{},
			await who(),
			{ fetch: google.fetch, ...c },
			new Throttle(c),
		).then(answered, (e: unknown) => e as AdReadError);
		expect(error).toBeInstanceOf(AdReadError);
		expect(error).toMatchObject({ kind: "rate_limited", daily: false });
		expect(google.requests).toHaveLength(QUOTA_MAX_RETRIES + 1);
	});

	it("stops at once on the day's quota, deferred to tomorrow", async () => {
		const google = fakeFetch(() => ({ status: 403, body: DAILY }));
		const c = clock();
		const error = await searchCall(
			"https://x/q",
			{},
			await who(),
			{ fetch: google.fetch, ...c },
			new Throttle(c),
		).then(answered, (e: unknown) => e as AdReadError);
		expect(error).toMatchObject({
			kind: "rate_limited",
			daily: true,
			problem: { code: "daily_quota_exhausted" },
		});
		expect(google.requests).toHaveLength(1);
	});

	it("never tries a permission refusal again: a setup problem naming the service account and the property", async () => {
		const google = fakeFetch(() => ({
			status: 403,
			body: {
				error: {
					...PERMISSION.error,
					message: "User does not have sufficient permission for site",
				},
			},
		}));
		const c = clock();
		const w = await who();
		const error = await searchCall(
			"https://x/q",
			{},
			w,
			{ fetch: google.fetch, ...c },
			new Throttle(c),
		).then(answered, (e: unknown) => e as AdReadError);
		expect(error).toMatchObject({ kind: "setup", problem: { code: "permission_denied" } });
		expect(error.problem.fix).toContain(w.key.client_email);
		expect(error.problem.fix).toContain("Restricted");
		expect(google.requests).toHaveLength(1);
	});

	it("says the API is not enabled in the key's Cloud project, with where to enable it", async () => {
		const google = fakeFetch(() => ({
			status: 403,
			body: {
				error: {
					code: 403,
					message:
						"Google Search Console API has not been used in project 123 before or it is disabled.",
					errors: [{ domain: "usageLimits", reason: "accessNotConfigured" }],
				},
			},
		}));
		const c = clock();
		const error = await searchCall(
			"https://x/q",
			{},
			await who(),
			{ fetch: google.fetch, ...c },
			new Throttle(c),
		).then(answered, (e: unknown) => e as AdReadError);
		// `usageLimits` is its domain, yet no wait mends it: a setup problem at once.
		expect(error).toMatchObject({ kind: "setup", problem: { code: "api_not_enabled" } });
		expect(error.problem.fix).toContain("project=acme-ads");
		expect(google.requests).toHaveLength(1);
	});

	it("tries a 5xx again in place, then throws it for the Workflow to retry", async () => {
		const google = fakeFetch(() => ({ status: 503, body: { error: { code: 503 } } }));
		const c = clock();
		const error = await searchCall(
			"https://x/q",
			{},
			await who(),
			{ fetch: google.fetch, ...c },
			new Throttle(c),
		).then(answered, (e: unknown) => e as AdReadError);
		expect(error).not.toBeInstanceOf(AdReadError);
		expect(google.requests).toHaveLength(QUOTA_MAX_RETRIES + 1);
	});
});

describe("pacing", () => {
	it("spaces calls to one property, not to two", async () => {
		const c = clock();
		const throttle = new Throttle(c);
		await throttle.take("sc-domain:example.com");
		await throttle.take("sc-domain:example.com");
		await throttle.take("https://other.example/");
		expect(c.waits).toEqual([MIN_REQUEST_INTERVAL_MS]);
	});
});

describe("the calls' shapes", () => {
	it("asks a token for `webmasters.readonly` alone", async () => {
		const { key } = await serviceAccount();
		const google = fakeFetch(() => ({ body: { access_token: "ya29.t" } }));
		expect(await searchToken(key, { fetch: google.fetch, now: Date.now })).toBe("ya29.t");
		const assertion = new URLSearchParams(google.requests[0]?.body).get("assertion") ?? "";
		const claims = JSON.parse(
			atob((assertion.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/")),
		);
		expect(claims.scope).toBe("https://www.googleapis.com/auth/webmasters.readonly");
	});

	it("names the property as one path segment", async () => {
		const google = fakeFetch(() => ({
			body: { sitemap: [{ path: "https://example.com/sitemap.xml" }] },
		}));
		const c = clock();
		const sitemaps = await listSitemaps(
			"t",
			await who(),
			{ fetch: google.fetch, ...c },
			new Throttle(c),
		);
		expect(sitemaps).toEqual([{ path: "https://example.com/sitemap.xml" }]);
		expect(google.requests[0]?.url).toBe(
			"https://searchconsole.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com/sitemaps",
		);
	});

	it("asks one day's final data, 25,000 rows a page, paging until a short page", async () => {
		const full = Array.from({ length: ROW_LIMIT }, (_, i) => ({
			keys: ["2026-12-09", `q${i}`],
			clicks: 1,
		}));
		const google = fakeFetch((request) => {
			const body = JSON.parse(request.body) as { startRow: number };
			return {
				body: { rows: body.startRow === 0 ? full : [{ keys: ["2026-12-09", "last"], clicks: 0 }] },
			};
		});
		const c = clock();
		const rows = await queryDay(
			"t",
			{ property: "https://example.com/", key: (await serviceAccount()).key },
			{ day: "2026-12-09", dimensions: ["date", "query"], searchType: "image" },
			{ fetch: google.fetch, ...c },
			new Throttle(c),
		);
		expect(rows).toHaveLength(ROW_LIMIT + 1);
		expect(google.requests).toHaveLength(2);
		expect(google.requests[0]?.url).toBe(
			"https://searchconsole.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fexample.com%2F/searchAnalytics/query",
		);
		expect(JSON.parse(google.requests[1]?.body ?? "{}")).toEqual({
			startDate: "2026-12-09",
			endDate: "2026-12-09",
			dimensions: ["date", "query"],
			type: "image",
			dataState: "final",
			rowLimit: 25_000,
			startRow: 25_000,
		});
	});

	it("forces each metric to its type: an exact zero sent as `0`, counters as strings", () => {
		expect(
			analyticsRowOf(
				{ keys: ["2026-12-09", "DEU"], clicks: "3", impressions: 40, ctr: 0, position: 0 },
				["date", "country"],
				"2026-12-09",
			),
		).toEqual({
			date: "2026-12-09",
			country: "DEU",
			clicks: 3,
			impressions: 40,
			ctr: 0,
			position: 0,
		});
	});

	it("fills a sitemap's left-out counters and flags, and keeps no `indexed` count", () => {
		expect(
			sitemapRowOf({
				path: "https://example.com/sitemap.xml",
				type: "sitemap",
				lastSubmitted: "2026-04-15T10:30:00.000Z",
				contents: [
					{ type: "web", submitted: "12", indexed: "10" },
					{ type: "image", submitted: "3" },
				],
			}),
		).toEqual({
			path: "https://example.com/sitemap.xml",
			type: "sitemap",
			last_submitted: Date.parse("2026-04-15T10:30:00.000Z"),
			last_downloaded: null,
			errors: 0,
			warnings: 0,
			is_pending: false,
			is_sitemaps_index: false,
			submitted: 15,
		});
	});
});
