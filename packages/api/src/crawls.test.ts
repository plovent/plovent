/**
 * What search crawlers were answered, and the pages not found people asked
 * for (API.md §5.49), read from the deployment's Analytics Engine dataset
 * beside the pages served: by crawler, by path and by day, the project's
 * crawls alone; the `crawls` question over it, its findings joined with
 * the URLs the daily site audit fetched; and said where it cannot be read.
 */

import { describe, expect, it } from "vitest";
import { type CrawlPath, crawlsQueries, crawlsReaderOf } from "./account-analytics.ts";
import { askCrawls, crawlFindings } from "./crawls.ts";
import type { Answering } from "./question.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ENV = {
	ACCOUNT_ANALYTICS_TOKEN: "t0ken",
	R2_SQL_ACCOUNT_ID: ACCOUNT,
	PAGE_TALLIES_DATASET: "plovent_test_page_tallies",
};
const WINDOW = { from: new Date("2026-12-06T00:00:00Z"), to: new Date("2026-12-13T00:00:00Z") };
const NOW = () => Date.parse("2026-12-13T00:00:00Z");

const crawlRow = (row: Partial<CrawlPath> & { path: string; agent: string | null }) => ({
	host: "shop.example.com",
	category: null,
	requests: 10,
	non_2xx: 0,
	errors: 0,
	redirects: 0,
	noindex: 0,
	canonical_elsewhere: 0,
	last_status: 200,
	last_at: "2026-12-12 10:00:00",
	redirect: "",
	canonical: "self",
	...row,
});

/** Analytics Engine's SQL API, answering each of the six questions; what it was asked. */
function engine() {
	const asked: string[] = [];
	const fetch = async (url: string, init: RequestInit) => {
		expect(url).toBe(
			`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/analytics_engine/sql`,
		);
		const sql = String(init.body);
		asked.push(sql);
		const data = sql.includes("AS day")
			? [
					{ day: "2026-12-11 00:00:00", requests: "30", errors: 2 },
					{ day: "2026-12-12 00:00:00", requests: 70, errors: "35" },
				]
			: sql.includes("AS identity")
				? [
						{
							agent: "Googlebot",
							category: "Search Engine Crawler",
							identity: "verified",
							requests: 80,
							non_2xx: 40,
							errors: 37,
							redirects: 3,
							noindex: 4,
							canonical_elsewhere: 1,
						},
						{
							agent: "AhrefsBot",
							category: "Search Engine Optimization",
							identity: "verified",
							requests: 20,
							non_2xx: 0,
							errors: 0,
							redirects: 0,
							noindex: 0,
							canonical_elsewhere: 0,
						},
					]
				: sql.includes("blob12 AS referrer")
					? [
							{ host: "shop.example.com", path: "/old", referrer: "/blog", requests: 6 },
							{ host: "shop.example.com", path: "/old", referrer: "news.example.org", requests: 2 },
							{ host: "shop.example.com", path: "/typo", referrer: "", requests: 1 },
						]
					: sql.includes("blob4 = 'missing'")
						? [
								{ host: "shop.example.com", path: "/old", requests: 8, last_status: 404 },
								{ host: "shop.example.com", path: "/typo", requests: 1, last_status: 404 },
							]
						: sql.includes("blob10 = '1' OR")
							? [
									crawlRow({ path: "/gone", agent: "Googlebot", errors: 37, last_status: 404 }),
									crawlRow({ path: "/hidden", agent: "Googlebot", noindex: 4 }),
									crawlRow({
										path: "/seo",
										agent: "AhrefsBot",
										category: "Search Engine Optimization",
										errors: 9,
										last_status: 404,
									}),
								]
							: [
									crawlRow({ path: "/", agent: "Googlebot", requests: 40 }),
									crawlRow({ path: "/gone", agent: "Googlebot", errors: 37, last_status: 404 }),
								];
		return Response.json({ meta: [], data, rows: data.length });
	};
	return { asked, fetch };
}

describe("crawls, read from Analytics Engine", () => {
	it("are read by crawler, by path and by day, the project's crawls and pages not found alone", async () => {
		const { asked, fetch } = engine();
		const read = await crawlsReaderOf(ENV, { fetch }, NOW, "shop")(WINDOW, "Europe/Berlin");
		expect(read.status).toBe("ok");
		expect(read.requests).toBe(100);
		expect(read.days).toEqual([
			{ day: "2026-12-11", requests: 30, errors: 2 },
			{ day: "2026-12-12", requests: 70, errors: 35 },
		]);
		expect(read.crawlers[0]).toEqual({
			agent: "Googlebot",
			category: "Search Engine Crawler",
			identity: "verified",
			requests: 80,
			non_2xx: 40,
			errors: 37,
			redirects: 3,
			noindex: 4,
			canonical_elsewhere: 1,
		});
		// A path both busy and a problem is named once; problems first.
		expect(read.paths.map((row) => [row.path, row.agent])).toEqual([
			["/gone", "Googlebot"],
			["/seo", "AhrefsBot"],
			["/hidden", "Googlebot"],
			["/", "Googlebot"],
		]);
		expect(read.paths[0]).toMatchObject({
			last_status: 404,
			last_at: "2026-12-12T10:00:00Z",
			redirect: null,
			canonical: "self",
		});
		expect(read.missing).toEqual({
			requests: 9,
			paths: [
				{
					host: "shop.example.com",
					path: "/old",
					requests: 8,
					last_status: 404,
					referrers: [
						{ referrer: "/blog", internal: true, requests: 6 },
						{ referrer: "news.example.org", internal: false, requests: 2 },
					],
				},
				{
					host: "shop.example.com",
					path: "/typo",
					requests: 1,
					last_status: 404,
					referrers: [{ referrer: null, internal: false, requests: 1 }],
				},
			],
		});
		expect(asked).toHaveLength(6);
		for (const sql of asked) {
			expect(sql).toContain("FROM plovent_test_page_tallies WHERE index1 = 'shop'");
			expect(sql).toContain(
				"timestamp >= toDateTime('2026-12-06 00:00:00') AND timestamp < toDateTime('2026-12-13 00:00:00')",
			);
			expect(sql).toMatch(/blob4 = '(crawl|missing)'/u);
		}
		expect(asked.find((sql) => sql.includes("AS day"))).toContain(
			"INTERVAL '1' DAY, 'Europe/Berlin'",
		);
	});

	it("keeps to a host and a crawler where named, and reads nothing for a name that could close a string", async () => {
		const queries = crawlsQueries("ds", "shop", WINDOW, "UTC", {
			host: "shop.example.com",
			crawler: "Googlebot",
		});
		expect(queries.paths).toContain(
			"AND blob1 = 'shop.example.com' AND blob4 = 'crawl' AND blob5 = 'Googlebot'",
		);
		// Pages not found are every visitor's, whichever crawler is named.
		expect(queries.missing).not.toContain("blob5");
		const { asked, fetch } = engine();
		const read = await crawlsReaderOf(
			ENV,
			{ fetch },
			NOW,
			"shop",
		)(WINDOW, "UTC", {
			crawler: "x' OR 1=1 --",
		});
		expect(read).toMatchObject({ status: "ok", requests: 0 });
		expect(asked).toHaveLength(0);
	});

	it("says what to set where the deployment reads none, and why where Analytics Engine refused", async () => {
		expect(await crawlsReaderOf({}, {}, NOW, "shop")(WINDOW, "UTC")).toMatchObject({
			status: "not_configured",
		});
		const refused = crawlsReaderOf(
			ENV,
			{ fetch: async () => new Response("no", { status: 403 }) },
			NOW,
			"shop",
		);
		expect(await refused(WINDOW, "UTC")).toMatchObject({
			status: "unavailable",
			detail: "Analytics Engine was not read (Analytics Engine answered 403)",
		});
	});
});

describe("the crawls question's findings", () => {
	const row = (more: Partial<CrawlPath> & { path: string }): CrawlPath => ({
		host: "shop.example.com",
		agent: "Googlebot",
		category: null,
		requests: 10,
		non_2xx: 0,
		errors: 0,
		redirects: 0,
		noindex: 0,
		canonical_elsewhere: 0,
		last_status: 200,
		last_at: null,
		redirect: null,
		canonical: "self",
		...more,
	});

	it("names a crawler's errors, noindex on a sitemap page and broken links on the site, errors first", () => {
		const sitemap = new Set(["shop.example.com /hidden", "shop.example.com /gone"]);
		const found = crawlFindings(
			[
				row({ path: "/gone", errors: 37, last_status: 404 }),
				row({ path: "/flaky", errors: 2, last_status: 503 }),
				row({ path: "/hidden", noindex: 4 }),
				row({ path: "/drafts", noindex: 9 }),
				row({ path: "/old-post", errors: 50, last_status: 410 }),
				row({
					path: "/x",
					agent: "AhrefsBot",
					category: "Search Engine Optimization",
					errors: 90,
					last_status: 404,
				}),
			],
			[
				{
					host: "shop.example.com",
					path: "/old",
					requests: 8,
					last_status: 404,
					referrers: [
						{ referrer: "/blog", internal: true, requests: 6 },
						{ referrer: "news.example.org", internal: false, requests: 2 },
					],
				},
				{
					host: "shop.example.com",
					path: "/elsewhere",
					requests: 3,
					last_status: 404,
					referrers: [{ referrer: "news.example.org", internal: false, requests: 3 }],
				},
			],
			sitemap,
		);
		expect(found.map((one) => [one.kind, one.severity, one.title])).toEqual([
			["crawl_error", "error", "Googlebot got 404 on /gone 37 times"],
			[
				"noindex_in_sitemap",
				"error",
				"noindex served to Googlebot on /hidden, a page in the sitemap",
			],
			["crawl_error", "error", "Googlebot got 503 on /flaky 2 times"],
			["crawl_error", "warning", "Googlebot got 410 on /old-post 50 times"],
			["broken_link", "warning", "/old was not found 6 times, linked from /blog"],
		]);
		// Without the audit, no page is known to be in the sitemap: no noindex is found of.
		expect(crawlFindings([row({ path: "/hidden", noindex: 4 })], [], null)).toEqual([]);
	});

	it("are asked, joined with the URLs the daily site audit fetched, and said where none are counted", async () => {
		const { fetch } = engine();
		const audit = {
			setting: async () => ({
				hosts: ["shop.example.com"],
				source: "site_hosts",
				pages_per_day: 200,
				inspect_per_day: 100,
			}),
			runs: async () => [
				{
					id: "r1",
					day: "2026-12-12",
					status: "done",
					started_at: 0,
					finished_at: 1,
					hosts: ["shop.example.com"],
					pages_per_day: 200,
					read: [],
					off_host: 0,
					planned: 2,
					fetched: 2,
					requests: 2,
					steps: [],
					error: null,
				},
			],
			tables: async () => [{ name: "site_audit_pages", location: "catalog.ns.audit_pages" }],
		};
		const sql: string[] = [];
		const answering = (more: Partial<Answering> = {}) =>
			({
				zone: "UTC",
				now: NOW,
				weekStart: 0,
				engine: {
					run: async (asked: { sql: string }) => {
						sql.push(asked.sql);
						return {
							rows: [
								{ url: "https://shop.example.com/gone" },
								{ url: "https://shop.example.com/hidden" },
							],
						};
					},
				},
				...more,
			}) as unknown as Answering;
		const answer = (await askCrawls(
			{ kind: "crawls", window: { from: "2026-12-06", to: "2026-12-13" } },
			answering({ crawls: crawlsReaderOf(ENV, { fetch }, NOW, "shop"), audit: audit as never }),
		)) as {
			results: {
				status: string;
				sitemap: { urls: number } | null;
				paths: Array<{ path: string; in_sitemap: boolean | null }>;
				findings: Array<{ kind: string; path: string }>;
			};
		};
		expect(answer.results.status).toBe("ok");
		expect(answer.results.sitemap).toEqual({ urls: 2 });
		expect(answer.results.paths.map((one) => [one.path, one.in_sitemap])).toEqual([
			["/gone", true],
			["/seo", false],
			["/hidden", true],
			["/", false],
		]);
		expect(answer.results.findings.map((one) => [one.kind, one.path])).toEqual([
			["crawl_error", "/gone"],
			["noindex_in_sitemap", "/hidden"],
			["broken_link", "/old"],
		]);
		expect(sql[0]).toContain("FROM catalog.ns.audit_pages");
		const none = (await askCrawls({ kind: "crawls" }, answering())) as {
			results: { status: string; sitemap: null; findings: unknown[] };
		};
		expect(none.results).toMatchObject({ status: "not_configured", sitemap: null, findings: [] });
	});
});
