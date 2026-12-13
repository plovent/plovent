// The daily site audit's questions (API.md §5.72), through the API:
// `site_audit` and `site_audit_page` asked with `POST /v0/query` of the
// audit's tables, read by DuckDB; the project's own hosts read as every
// check that fetches the site reads them, and a project naming none told
// what to set; a page's latest fetch of the seven days kept; the findings
// worked out as asked, Google's index status from URL Inspection beside
// them, and Bing's own crawl issues where Bing Webmaster Tools reads the
// site; never saved; and the tables in SQL's schema. The audit's state is
// the real one over `node:sqlite`.

import { MemoryFlagStore } from "@plovent/flags";
import type { QueryEngine, QueryPlan } from "@plovent/query";
import {
	type AuditConfig,
	type AuditTableKind,
	auditTableName,
	SiteAudits,
} from "@plovent/warehouse/audit";
import { bingTableName } from "@plovent/warehouse/bing";
import { describe, expect, it } from "vitest";
import type { BingDeps } from "./bingwebmaster.ts";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { duckRows, hasDuckDb } from "../../query/src/engines.fixture.ts";
import { type ApiEnv, handleApi } from "./api.ts";
import type { SiteAuditDeps } from "./siteaudit.ts";
import { MemoryTokenStore } from "./tokens.ts";

type Json = Record<string, unknown>;
type Rows = Array<Record<string, unknown>>;

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-12-13T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "shop", PROJECT_TOKEN: "phc_shop" };

const page = (over: Json): Json => ({
	date: "2026-12-13",
	host: "example.com",
	url: "https://example.com/",
	sitemap: "https://example.com/sitemap.xml",
	lastmod: null,
	fetched_at: "2026-12-13T04:20:00Z",
	status: 200,
	final_url: null,
	hops: 0,
	hop_statuses: null,
	error: null,
	content_type: "text/html",
	robots_blocked: false,
	noindex: false,
	noindex_source: null,
	canonical: null,
	title: "Home",
	description: "The home page",
	h1: "Home",
	h1_count: 1,
	jsonld_types: "[]",
	jsonld: "[]",
	jsonld_errors: "[]",
	hreflang: "[]",
	bytes: 1000,
	truncated: false,
	run: "aud_x_20261213_d1",
	page_key: "k",
	...over,
});

const PAGES: Rows = [
	page({}),
	// Fixed since: its latest fetch is what counts.
	page({
		url: "https://example.com/pricing",
		date: "2026-12-12",
		fetched_at: "2026-12-12T04:20:00Z",
		status: 404,
		title: "Pricing",
		description: "d1",
	}),
	page({
		url: "https://example.com/pricing",
		title: "Pricing",
		description: "d2",
	}),
	page({
		url: "https://example.com/old",
		status: 200,
		final_url: "https://example.com/pricing",
		hops: 1,
		hop_statuses: "301",
		title: "Pricing",
		description: "d3",
	}),
	page({
		url: "https://example.com/shoe",
		title: "Home",
		description: "d4",
		jsonld_types: '["Product"]',
		jsonld: '[{"@type":"Product","name":true}]',
	}),
	// Outside the seven days: not read.
	page({
		url: "https://example.com/ancient",
		date: "2026-12-01",
		fetched_at: "2026-12-01T04:20:00Z",
		status: 500,
	}),
];

const SITEMAPS: Rows = [
	{
		date: "2026-12-13",
		host: "example.com",
		url: "https://example.com/sitemap.xml",
		parent: null,
		fetched_at: "2026-12-13T04:15:00Z",
		status: 200,
		kind: "urlset",
		url_count: 4,
		bytes: 500,
		truncated: false,
		parse_error: null,
		in_robots: true,
		run: "aud_x_20261213_d1",
		day_key: "k",
	},
];

const inspection = (over: Json): Json => ({
	date: "2026-12-13",
	url: "https://example.com/",
	property: "sc-domain:example.com",
	inspected_at: "2026-12-13T04:30:00Z",
	reason: "impressions",
	audit_sitemap: "https://example.com/sitemap.xml",
	verdict: "PASS",
	coverage_state: "Submitted and indexed",
	indexing_state: "INDEXING_ALLOWED",
	robots_txt_state: "ALLOWED",
	page_fetch_state: "SUCCESSFUL",
	google_canonical: "https://example.com/",
	user_canonical: "https://example.com/",
	last_crawl_time: "2026-12-11T09:00:00Z",
	crawled_as: "MOBILE",
	google_sitemaps: '["https://example.com/sitemap.xml"]',
	rich_results_verdict: null,
	rich_results: null,
	inspection_link: null,
	error: null,
	run: "aud_x_20261213_d1",
	inspect_key: "k",
	...over,
});

const INSPECTIONS: Rows = [
	inspection({}),
	// Indexed once, then dropped: its latest inspection is what counts.
	inspection({
		url: "https://example.com/pricing",
		date: "2026-12-05",
		inspected_at: "2026-12-05T04:30:00Z",
	}),
	inspection({
		url: "https://example.com/pricing",
		verdict: "NEUTRAL",
		coverage_state: "Crawled - currently not indexed",
		google_canonical: null,
	}),
	inspection({
		url: "https://example.com/shoe",
		google_canonical: "https://example.com/",
		user_canonical: null,
		rich_results_verdict: "FAIL",
		rich_results:
			'[{"type":"Product snippets","items":[{"name":"Shoe","issues":[{"message":"Missing field \\"offers\\"","severity":"ERROR"}]}]}]',
	}),
	inspection({
		url: "https://example.com/new",
		reason: "sitemap",
		verdict: "NEUTRAL",
		coverage_state: "URL is unknown to Google",
		google_canonical: null,
		user_canonical: null,
		last_crawl_time: null,
	}),
	// Another host's page Search Console reported: found, and kept to its host when asked by one.
	inspection({
		url: "https://blog.example.com/post",
		audit_sitemap: null,
		verdict: "FAIL",
		coverage_state: "Server error (5xx)",
		google_canonical: null,
	}),
	// More than 14 days before: not read.
	inspection({
		url: "https://example.com/old",
		date: "2026-11-20",
		inspected_at: "2026-11-20T04:30:00Z",
		verdict: "FAIL",
		coverage_state: "Not found (404)",
	}),
];

const sqlValue = (value: unknown) =>
	value === null || value === undefined
		? "NULL"
		: typeof value === "number" || typeof value === "boolean"
			? String(value)
			: `'${String(value).replaceAll("'", "''")}'`;

const valuesOf = (rows: Rows) => {
	const columns = Object.keys(rows[0] ?? {});
	return `(SELECT * FROM (VALUES ${rows.map((row) => `(${columns.map((c) => sqlValue(row[c])).join(", ")})`).join(", ")}) AS t(${columns.join(", ")}))`;
};

function duckEngine(tables: Partial<Record<AuditTableKind, Rows>>, bing?: Rows) {
	const asked: string[] = [];
	const engine: QueryEngine = {
		run: async (plan: QueryPlan) => {
			asked.push(plan.sql);
			let sql = plan.sql;
			for (const [kind, rows] of Object.entries(tables)) {
				sql = sql.replaceAll(
					`warehouse.${auditTableName("shop", kind as AuditTableKind)}`,
					valuesOf(rows as Rows),
				);
			}
			if (bing)
				sql = sql.replaceAll(`warehouse.${bingTableName("shop", "crawl_issues")}`, valuesOf(bing));
			return { rows: duckRows(sql) };
		},
	};
	return { engine, asked };
}

const CONFIG: AuditConfig = { hosts: ["example.com"], source: "site_hosts", pages_per_day: 200 };

async function setup(
	options: {
		hosts?: string[];
		ran?: boolean;
		bound?: boolean;
		perDay?: number;
		inspected?: boolean;
		bing?: Rows;
	} = {},
) {
	const tokens = new MemoryTokenStore();
	const flags = new MemoryFlagStore();
	await flags.changeProjectSettings(
		{
			site_hosts: options.hosts ?? ["example.com"],
			...(options.perDay ? { audit_pages_per_day: options.perDay } : {}),
		},
		NOW,
	);
	const audits = new SiteAudits(nodeSql(), "shop", { start: async () => {} }, () => NOW);
	if (options.ran !== false) {
		const ticked = await audits.tick(CONFIG);
		const id = ticked.started?.id ?? "";
		audits.startRun(id);
		audits.listed(id, {
			read: [{ host: "example.com", robots_status: 200, sitemaps: 1, listed: 5 }],
			urls: [],
			off_host: 0,
			requests: 2,
		});
		audits.fetched(id, 0, ["https://example.com/"], 4);
		audits.finishRun(id, { status: "completed", fetched: 4, requests: 6, error: null });
		audits.tablesMade(
			options.inspected ? ["pages", "sitemaps", "inspection"] : ["pages", "sitemaps"],
		);
	}
	const siteAudit: SiteAuditDeps = {
		store: {
			runs: async (limit) => audits.state.runs(limit),
			tables: async () => [...audits.state.tablesMade()],
		},
		namespace: "warehouse",
	};
	const { engine, asked } = duckEngine(
		{
			pages: PAGES,
			sitemaps: SITEMAPS,
			...(options.inspected ? { inspection: INSPECTIONS } : {}),
		},
		options.bing,
	);
	// Bing's crawl issues, where a connection's read made its table.
	const bingWebmaster = options.bing
		? ({
				store: { list: async () => [], tables: async () => ["crawl_issues"] },
				box: null,
				fetch: async () => new Response(null, { status: 404 }),
				namespace: "warehouse",
			} as unknown as BingDeps)
		: undefined;
	const call = async (method: string, path: string, token: string, body?: unknown) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{
				tokens,
				now: () => NOW,
				flags,
				engine,
				...(options.bound === false ? {} : { siteAudit }),
				...(bingWebmaster ? { bingWebmaster } : {}),
			},
		);
		if (!response) throw new Error("not an API path");
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
	};
	const reader = (await call("POST", "/v0/tokens", ADMIN, { label: "t", scopes: ["query:read"] }))
		.body.token as string;
	const ask = (question: Json) => call("POST", "/v0/query", reader, question);
	return { ask, call, asked, audits, reader };
}

describe.skipIf(!hasDuckDb())("the site audit, asked", () => {
	it("says what is missing: no audit bound, no host of the project's own, no run yet", async () => {
		const unbound = await setup({ bound: false });
		expect((await unbound.ask({ kind: "site_audit" })).body.results).toMatchObject({
			status: "not_configured",
			findings: [],
		});
		const hostless = await setup({ hosts: [] });
		const none = (await hostless.ask({ kind: "site_audit" })).body.results as Json;
		expect(none).toMatchObject({ status: "no_site_hosts", hosts: [], hosts_source: null });
		expect(String(none.detail)).toContain("site_hosts");
		const unrun = await setup({ ran: false, perDay: 50 });
		expect((await unrun.ask({ kind: "site_audit" })).body.results).toMatchObject({
			status: "not_run",
			hosts: ["example.com"],
			hosts_source: "site_hosts",
			pages_per_day: 50,
			last_run: null,
		});
	});

	it("finds what Google would trip on of each page's latest fetch these seven days", async () => {
		const { ask, asked } = await setup();
		const answer = await ask({ kind: "site_audit" });
		expect(answer.status).toBe(200);
		const results = answer.body.results as Json;
		expect(results).toMatchObject({
			status: "ok",
			days: { from: "2026-12-07", to: "2026-12-13" },
			pages: 4,
			sitemaps: 1,
			rich_results_read: "2026-12-13",
			last_run: { status: "completed", fetched: 1, requests: 6, day: "2026-12-13" },
		});
		const findings = results.findings as Array<{ kind: string; urls: Array<{ url: string }> }>;
		const urls = (kind: string) =>
			findings.find((one) => one.kind === kind)?.urls.map((one) => one.url) ?? [];
		// The pricing page's 404 was fixed; the ancient 500 is outside the days.
		expect(urls("not_ok")).toEqual([]);
		expect(urls("redirected")).toEqual(["https://example.com/old"]);
		// Among the pages that answered 200 themselves: the redirect's title is its target's.
		expect(urls("duplicate_title")).toEqual(["https://example.com/", "https://example.com/shoe"]);
		expect(urls("rich_result_missing")).toEqual(["https://example.com/shoe"]);
		// R2 SQL's subset: plain SELECTs, no window or join.
		expect(asked.join("\n")).not.toMatch(/\bOVER\b|\bJOIN\b/u);
		const errors = await ask({ kind: "site_audit", severity: "error" });
		expect(
			(errors.body.results as { findings: Array<{ severity: string }> }).findings.every(
				(one) => one.severity === "error",
			),
		).toBe(true);
	});

	it("says Bing's own crawl issues on the project's hosts beside the audit's", async () => {
		const issue = (url: string, more: Json): Json => ({
			site_url: "https://example.com/",
			url,
			http_code: 200,
			in_links: 0,
			is_4xx: false,
			is_5xx: false,
			robots_blocked: false,
			malware: false,
			important_url_blocked: false,
			dns_error: false,
			timeout: false,
			...more,
		});
		const { ask } = await setup({
			bing: [
				issue("https://example.com/gone", { http_code: 404, is_4xx: true, in_links: 2 }),
				issue("https://example.com/admin", { robots_blocked: true }),
				// Another host's: not the project's to fix.
				issue("https://other.example.org/x", { is_5xx: true, http_code: 500 }),
			],
		});
		const results = (await ask({ kind: "site_audit" })).body.results as Json;
		expect(results.bing_issues).toBe(2);
		const findings = results.findings as Array<{ kind: string; urls: Array<Json> }>;
		expect(findings.find((one) => one.kind === "bing_crawl_error")?.urls).toEqual([
			{ url: "https://example.com/gone", detail: "answered 404, 2 links in" },
		]);
		expect(findings.find((one) => one.kind === "bing_robots_blocked")?.urls).toHaveLength(1);
		const page = (await ask({ kind: "site_audit_page", url: "https://example.com/gone" })).body
			.results as { findings: Array<Json> };
		expect(page.findings.map((one) => one.kind)).toContain("bing_crawl_error");
		const none = (await (await setup()).ask({ kind: "site_audit" })).body.results as Json;
		expect(none.bing_issues).toBe(0);
	});

	it("refuses a host not the project's, and is never saved", async () => {
		const { ask, call, reader } = await setup();
		const other = await ask({ kind: "site_audit", host: "other.example.org" });
		expect(other.status).toBe(400);
		expect(JSON.stringify(other.body)).toContain("not one of the project's hosts");
		const saved = await call("POST", "/v0/insights", reader, {
			name: "x",
			query: { kind: "site_audit" },
		});
		expect(saved.status).not.toBe(200);
	});

	it("answers one page's latest fetch, its history and what was found of it", async () => {
		const { ask } = await setup();
		const answer = await ask({ kind: "site_audit_page", url: "https://example.com/shoe" });
		const results = answer.body.results as Json;
		expect(results).toMatchObject({
			status: "ok",
			url: "https://example.com/shoe",
			record: { status: 200, title: "Home", fetched_at: "2026-12-13T04:20:00.000Z" },
			history: [{ date: "2026-12-13", status: 200 }],
		});
		expect((results.record as Json).jsonld).toBeUndefined();
		expect((results.findings as Array<{ kind: string }>).map((one) => one.kind)).toEqual([
			"duplicate_title",
			"rich_result_missing",
		]);
		const fixed = await ask({ kind: "site_audit_page", url: "https://example.com/pricing" });
		expect(fixed.body.results).toMatchObject({
			record: { status: 200, title: "Pricing" },
			history: [
				{ date: "2026-12-13", status: 200 },
				{ date: "2026-12-12", status: 404 },
			],
			findings: [],
		});
		const unknown = await ask({ kind: "site_audit_page", url: "https://example.com/never" });
		expect(unknown.body.results).toMatchObject({ status: "ok", record: null, history: [] });
		expect(String((unknown.body.results as Json).detail)).toContain("not fetched");
	});

	it("puts its tables in SQL's schema once made", async () => {
		const { call } = await setup({ inspected: true });
		const schema = await call("GET", "/v0/schema", ADMIN);
		expect(JSON.stringify(schema.body)).toContain("site_audit_pages");
		expect(JSON.stringify(schema.body)).toContain("site_audit_sitemaps");
		expect(JSON.stringify(schema.body)).toContain("search_url_inspection");
		const without = await setup();
		const before = await without.call("GET", "/v0/schema", ADMIN);
		expect(JSON.stringify(before.body)).not.toContain("search_url_inspection");
	});

	it("finds what Google says of each URL's latest inspection these 14 days", async () => {
		const { ask, asked } = await setup({ inspected: true });
		const results = (await ask({ kind: "site_audit" })).body.results as Json;
		expect(results).toMatchObject({ status: "ok", inspected: 5 });
		const findings = results.findings as Array<{
			kind: string;
			urls: Array<{ url: string; detail: string | null }>;
		}>;
		const of = (kind: string) => findings.find((one) => one.kind === kind)?.urls ?? [];
		expect(of("not_indexed")).toEqual([
			{ url: "https://blog.example.com/post", detail: "Server error (5xx)" },
			{ url: "https://example.com/pricing", detail: "Crawled - currently not indexed" },
		]);
		expect(of("unknown_to_google")).toEqual([
			{ url: "https://example.com/new", detail: "URL is unknown to Google" },
		]);
		expect(of("google_canonical_elsewhere")).toEqual([
			{
				url: "https://example.com/shoe",
				detail: "Google chose https://example.com/; the page names none, so itself",
			},
		]);
		expect(of("rich_result_invalid")).toEqual([
			{
				url: "https://example.com/shoe",
				detail: 'Product snippets "Shoe": Missing field "offers"',
			},
		]);
		expect(asked.join("\n")).not.toMatch(/\bOVER\b|\bJOIN\b/u);
		// Kept to a host: the blog's page is not example.com's.
		const one = (await ask({ kind: "site_audit", host: "example.com" })).body.results as Json;
		expect(one.inspected).toBe(4);
	});

	it("answers a page's latest inspection, and one Google was asked about but the audit never fetched", async () => {
		const { ask } = await setup({ inspected: true });
		const pricing = (await ask({ kind: "site_audit_page", url: "https://example.com/pricing" }))
			.body.results as Json;
		expect(pricing).toMatchObject({
			inspection: {
				verdict: "NEUTRAL",
				coverage_state: "Crawled - currently not indexed",
				inspected_at: "2026-12-13T04:30:00.000Z",
				last_crawl_time: "2026-12-11T09:00:00.000Z",
				google_sitemaps: ["https://example.com/sitemap.xml"],
			},
		});
		expect((pricing.findings as Array<{ kind: string }>).map((one) => one.kind)).toEqual([
			"not_indexed",
		]);
		const blog = (await ask({ kind: "site_audit_page", url: "https://blog.example.com/post" })).body
			.results as Json;
		expect(blog).toMatchObject({ record: null, inspection: { verdict: "FAIL" } });
		expect(String(blog.detail)).toContain("not fetched");
		expect((blog.findings as Array<{ kind: string }>).map((one) => one.kind)).toEqual([
			"not_indexed",
		]);
	});
});
