/**
 * Bing Webmaster Tools' API as a read asks it (API.md §5.72), after
 * PostHog's Bing Webmaster Tools source's tests (MIT), ported by
 * behaviour: WCF dates with their offset, a bare host resolved to the
 * verified site, two spellings of one site read once, a throttle deferred
 * and never sent again at once, the key redacted from every error, crawl
 * issues without a URL skipped and their bits decoded, rows whose dates
 * don't parse dropped, an invalid key and an account with no verified site
 * said as what to do. Bing is a stand-in.
 */

import { describe, expect, it } from "vitest";
import { AdReadError } from "../ads/types.ts";
import { rowsOf, testBing } from "./read.ts";
import {
	BING_BASE,
	type BingSite,
	bingCall,
	chooseSites,
	crawlIssueFlags,
	crawlIssueRowOf,
	parseWcfDate,
	redactKey,
	siteListOf,
	sitesOf,
	statsRowOf,
} from "./webmaster.ts";

const KEY = "super-secret-key-0123";

/** What a call that must fail threw: an `AdReadError`, or an `Error` read only for its message. */
const failed = (call: Promise<unknown>) =>
	call.then(
		() => {
			throw new Error("the call did not fail");
		},
		(error: unknown) => error as AdReadError,
	);

/** `GetUserSites` as Bing's reference shows it, ownership codes and all. */
const SITES_ANSWER = [
	{
		__type: "Site:#Microsoft.Bing.Webmaster.Api",
		Url: "https://example.com/",
		IsVerified: true,
		AuthenticationCode: "258CAD36B9EEE22F1CFDEB4C239D26BB",
		DnsVerificationCode: "258cad36b9eee22f1cfdeb4c239d26bb.example.com",
	},
	{
		__type: "Site:#Microsoft.Bing.Webmaster.Api",
		Url: "http://unverified.example.org",
		IsVerified: false,
		AuthenticationCode: "AAAA",
		DnsVerificationCode: "aaaa.unverified.example.org",
	},
];
const SITES: BingSite[] = sitesOf(SITES_ANSWER);

const QUERY_STATS = {
	__type: "QueryStats:#Microsoft.Bing.Webmaster.Api",
	AvgClickPosition: 18,
	AvgImpressionPosition: 17,
	Clicks: 15,
	Date: "/Date(1316156400000-0700)/",
	Impressions: 100,
	Query: "query",
};

type Reply = { status?: number; body?: unknown; text?: string; type?: string };

/** A stand-in Bing, answering by the method in the URL, recording what it was asked. */
function fakeBing(replies: Record<string, Reply | Reply[] | (() => never)>) {
	const asked: string[] = [];
	const fetch = async (input: string) => {
		asked.push(input);
		const method = new URL(input).pathname.split("/").pop() as string;
		const reply = replies[method];
		if (typeof reply === "function") return reply();
		const one = Array.isArray(reply) ? (reply.shift() ?? reply[0]) : reply;
		if (!one) return new Response("", { status: 404 });
		return new Response(one.text ?? JSON.stringify(one.body), {
			status: one.status ?? 200,
			headers: { "content-type": one.type ?? "application/json; charset=utf-8" },
		});
	};
	return { fetch, asked, deps: { fetch, wait: async () => {} } };
}

describe("WCF dates", () => {
	it("parses each as the day Bing meant, its offset applied before the day is taken", () => {
		// Midnight Pacific, as UTC milliseconds and the offset: Bing's own sample.
		expect(parseWcfDate("/Date(1316156400000-0700)/")).toBe("2011-09-16");
		// No offset: the UTC day.
		expect(parseWcfDate("/Date(1316156400000)/")).toBe("2011-09-16");
		// East of UTC: past midnight there, where the UTC day would be the one before.
		expect(parseWcfDate("/Date(82800000+0200)/")).toBe("1970-01-02");
	});

	it("parses nothing else", () => {
		for (const value of ["2011-09-16", "", "/Date()/", "/Date(abc)/", null, 1316156400000, {}])
			expect(parseWcfDate(value)).toBeNull();
	});
});

describe("the sites a connection reads", () => {
	it("reads every verified site where none is asked for", () => {
		expect(chooseSites(SITES, [])).toEqual({ ok: true, sites: ["https://example.com/"] });
	});

	it.each(["example.com", "example.com/", "EXAMPLE.COM"])(
		"resolves a bare host, %s, to the verified site on it",
		(entry) => {
			expect(chooseSites(SITES, [entry])).toEqual({ ok: true, sites: ["https://example.com/"] });
		},
	);

	it("reads two spellings of one site once", () => {
		expect(chooseSites(SITES, ["example.com", "https://example.com/"])).toEqual({
			ok: true,
			sites: ["https://example.com/"],
		});
	});

	it("takes a list one a line, blanks skipped, the same site once", () => {
		expect(siteListOf("https://a.com/\n\n  https://A.com  \nhttps://b.com")).toEqual([
			"https://a.com/",
			"https://b.com",
		]);
		expect(siteListOf(undefined)).toEqual([]);
	});

	it("refuses a site the account has not verified, saying what it lists", () => {
		const unverified = chooseSites(SITES, ["http://unverified.example.org/"]);
		expect(unverified.ok).toBe(false);
		if (unverified.ok) return;
		expect(unverified.problem.message).toContain("not verified sites");
		expect(unverified.problem.message).toContain("Bing hasn't verified");
		const near = chooseSites(SITES, ["https://www.example.com"]);
		expect(near.ok ? "" : near.problem.message).toContain(
			"For 'https://www.example.com', the account has 'https://example.com/'.",
		);
	});

	it("never guesses between two schemes of one host verified apart", () => {
		const both = sitesOf([
			{ Url: "https://example.com/", IsVerified: true },
			{ Url: "http://example.com/", IsVerified: true },
		]);
		const chosen = chooseSites(both, ["example.com"]);
		expect(chosen.ok).toBe(false);
		expect(chosen.ok ? "" : chosen.problem.message).toContain(
			"'https://example.com/' and 'http://example.com/'",
		);
	});

	it("keeps no ownership code of a site", () => {
		expect(SITES).toEqual([
			{ url: "https://example.com/", verified: true },
			{ url: "http://unverified.example.org", verified: false },
		]);
	});
});

describe("a call to Bing", () => {
	it("asks the JSON API with the key and the site, and answers WCF's `d`", async () => {
		const bing = fakeBing({ GetQueryStats: { body: { d: [QUERY_STATS] } } });
		const rows = await bingCall(
			"GetQueryStats",
			{ siteUrl: "https://example.com/" },
			KEY,
			bing.deps,
		);
		expect(rows).toEqual([QUERY_STATS]);
		const url = new URL(bing.asked[0] as string);
		expect(`${url.origin}${url.pathname}`).toBe(`${BING_BASE}/GetQueryStats`);
		expect(url.searchParams.get("siteUrl")).toBe("https://example.com/");
		expect(url.searchParams.get("apikey")).toBe(KEY);
	});

	it.each(["ThrottleUser", "ThrottleHost", "ThrottleIP"])(
		"defers a read Bing throttles (%s) an hour, the call not sent again",
		async (fault) => {
			const bing = fakeBing({
				GetQueryStats: { status: 400, body: { ErrorCode: 4, Message: `ERROR!!! ${fault}` } },
			});
			const error = await failed(bingCall("GetQueryStats", {}, KEY, bing.deps));
			expect(error).toBeInstanceOf(AdReadError);
			expect(error.kind).toBe("rate_limited");
			expect(error.retryAfterMs).toBe(3_600_000);
			expect(error.problem.message).toBe(
				`Bing Webmaster Tools GetQueryStats failed with status 400: ERROR!!! ${fault}`,
			);
			expect(bing.asked).toHaveLength(1);
		},
	);

	it("redacts the key from a refusal Bing says no fault of", async () => {
		const bing = fakeBing({
			GetUserSites: { status: 400, text: "<html>error</html>", type: "text/html" },
		});
		const error = await failed(bingCall("GetUserSites", {}, KEY, bing.deps));
		expect(error).toBeInstanceOf(AdReadError);
		expect(JSON.stringify(error.problem)).not.toContain(KEY);
		expect(error.message).not.toContain(KEY);
		expect(error.problem.message).toContain("apikey=REDACTED");
		expect(error.problem.fix).toContain("API access");
	});

	it("redacts the key from a call the network dropped, after trying it again", async () => {
		const bing = fakeBing({
			GetUserSites: () => {
				throw new TypeError(
					`fetch failed: ${BING_BASE}/GetUserSites?apikey=${KEY} (connect ETIMEDOUT)`,
				);
			},
		});
		const error = await failed(bingCall("GetUserSites", {}, KEY, bing.deps));
		expect(error.message).not.toContain(KEY);
		expect(error.message).toContain("apikey=REDACTED");
		expect(bing.asked).toHaveLength(3);
	});

	it("asks again a body that is not JSON, then says what Bing sent, the key redacted", async () => {
		const bing = fakeBing({ GetCrawlStats: [{ text: "" }, { body: { d: [] } }] });
		expect(await bingCall("GetCrawlStats", {}, KEY, bing.deps)).toEqual([]);
		const never = fakeBing({ GetCrawlStats: { text: `oops ${KEY}` } });
		const error = await failed(bingCall("GetCrawlStats", {}, KEY, never.deps));
		expect(never.asked).toHaveLength(3);
		expect(error.message).toContain("returned a non-JSON response");
		expect(error.message).not.toContain(KEY);
	});

	it("refuses an answer of an unexpected shape", async () => {
		for (const body of [{ unexpected: true }, { d: "not-a-list" }, [1, 2], null]) {
			const bing = fakeBing({ GetUserSites: { body } });
			const error = await failed(bingCall("GetUserSites", {}, KEY, bing.deps));
			expect(error.problem.code).toBe("unexpected_answer");
		}
	});

	it("says where a site asked for is not the key's to read", async () => {
		const bing = fakeBing({
			GetCrawlIssues: { status: 400, body: { ErrorCode: 14, Message: "NotAuthorized" } },
		});
		const error = await failed(
			bingCall("GetCrawlIssues", { siteUrl: "https://example.com/" }, KEY, bing.deps),
		);
		expect(error.kind).toBe("setup");
		expect(error.problem.code).toBe("site_not_verified");
	});

	it("redacts a key wherever it is written", () => {
		expect(redactKey(`x?apikey=${KEY}&siteUrl=a`)).toBe("x?apikey=REDACTED&siteUrl=a");
		expect(redactKey(`the key ${KEY}`, KEY)).toBe("the key REDACTED");
	});
});

describe("rows", () => {
	it("keeps a query's figures, its date parsed, Bing's positions as sent", () => {
		expect(statsRowOf(QUERY_STATS, "https://example.com/", "query")).toEqual({
			site_url: "https://example.com/",
			date: "2011-09-16",
			query: "query",
			impressions: 100,
			clicks: 15,
			avg_click_position: 18,
			avg_impression_position: 17,
		});
		// `GetPageStats` names the page in `Query`.
		expect(
			statsRowOf(
				{ ...QUERY_STATS, Query: "https://example.com/a" },
				"https://example.com/",
				"page",
			),
		).toMatchObject({ page: "https://example.com/a" });
	});

	it("drops the rows whose dates don't parse", () => {
		const { rows, dropped } = rowsOf(
			"query_stats",
			[QUERY_STATS, { ...QUERY_STATS, Date: "garbage", Query: "other" }],
			"https://example.com/",
		);
		expect(rows.map((row) => row.query)).toEqual(["query"]);
		expect(dropped).toBe(1);
	});

	it("skips a crawl issue that names no URL", () => {
		const { rows } = rowsOf(
			"crawl_issues",
			[
				{
					__type: "UrlWithCrawlIssues:#Microsoft.Bing.Webmaster.Api",
					HttpCode: 200,
					Issues: 32,
					Url: "https://example.com/a",
					InLinks: 10,
				},
				{ HttpCode: 404, Issues: 4, Url: null, InLinks: 0 },
			],
			"https://example.com/",
		);
		expect(rows).toEqual([
			{
				site_url: "https://example.com/",
				url: "https://example.com/a",
				http_code: 200,
				in_links: 10,
				is_4xx: false,
				is_5xx: false,
				robots_blocked: false,
				malware: true,
				important_url_blocked: false,
				dns_error: false,
				timeout: false,
			},
		]);
	});

	it("decodes each issue bit to its flag, and leaves redirects out", () => {
		expect(crawlIssueFlags(4 | 8 | 16 | 64 | 128 | 256)).toEqual({
			is_4xx: true,
			is_5xx: true,
			robots_blocked: true,
			malware: false,
			important_url_blocked: true,
			dns_error: true,
			timeout: true,
		});
		// 301 and 302 alone are no fault: no row.
		expect(crawlIssueRowOf({ Url: "https://example.com/r", Issues: 1 | 2 }, "s")).toBeNull();
		const row = crawlIssueRowOf(
			{ Url: "https://example.com/x", Issues: 1 | 4, HttpCode: 404 },
			"s",
		);
		expect(row).toMatchObject({ is_4xx: true, http_code: 404 });
		expect(Object.keys(row ?? {})).not.toContain("code_301");
	});
});

describe("a connection's test", () => {
	it("passes a key with a verified site, naming the sites it reads", async () => {
		const bing = fakeBing({ GetUserSites: { body: { d: SITES_ANSWER } } });
		expect(await testBing(KEY, [], bing.deps)).toEqual({
			ok: true,
			sites: ["https://example.com/"],
			requests: 1,
		});
	});

	it("refuses a key Bing calls invalid, saying where to make one", async () => {
		const bing = fakeBing({
			GetUserSites: { status: 400, body: { ErrorCode: 3, Message: "InvalidApiKey" } },
		});
		const test = await testBing(KEY, [], bing.deps);
		expect(test).toMatchObject({ ok: false, refuse: true, problem: { code: "api_key_invalid" } });
		expect(test.ok ? "" : test.problem.fix).toContain("API access");
		expect(JSON.stringify(test)).not.toContain(KEY);
	});

	it("says an account with no verified site needs one verified", async () => {
		const bing = fakeBing({ GetUserSites: { body: { d: [SITES_ANSWER[1]] } } });
		const test = await testBing(KEY, [], bing.deps);
		expect(test).toMatchObject({
			ok: false,
			kind: "setup",
			problem: { code: "no_verified_sites" },
		});
		expect(test.ok ? "" : test.problem.message).toContain("no verified sites");
	});

	it("refuses a site asked for that the account has not verified", async () => {
		const bing = fakeBing({ GetUserSites: { body: { d: SITES_ANSWER } } });
		const test = await testBing(KEY, ["https://other.example.net"], bing.deps);
		expect(test).toMatchObject({ ok: false, refuse: true });
		expect(test.ok ? "" : test.problem.message).toContain("not verified sites");
	});
});
