/**
 * A project's daily site audit end to end, as its Workflow runs it: the
 * audit's state over `node:sqlite`, a site stood in for, the tables written
 * to an in-memory Iceberg catalog and read back by DuckDB with their
 * deletes applied, and the findings worked out from what was read. Started
 * once a UTC day from `AUDIT_HOUR_UTC`, never without a host; robots.txt's
 * sitemaps and indexes walked; only the project's own hosts fetched, as
 * `PloventAudit`, one page at a time; robots.txt kept to; pages never
 * fetched first, then the longest since; each day's row a URL kept;
 * gzipped sitemaps decompressed within the size read. And Google's index
 * status of the pages asked of URL Inspection, where a Search Console
 * connection covers them: the pages with the most impressions first, then
 * those with findings, none asked again within seven days unless found
 * something new of, a property refused asked no more.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RestCatalog } from "@plovent/iceberg";
import { MemoryCatalog, MemoryStore } from "../../../iceberg/src/testing.ts";
import { nodeSql } from "../../../destinations/src/sql.fixture.ts";
import { duckRows, hasIceberg, scanSql, tablesOnDisk } from "../iceberg.fixture.ts";
import { type Answer, fakeFetch, serviceAccount } from "../ads/fakes.fixture.ts";
import type { AdSteps } from "../ads/read.ts";
import { SearchConsoles } from "../search/object.ts";
import {
	auditFindings,
	auditPageRowOf,
	auditSitemapRowOf,
	inspectionRowFrom,
	latestInspections,
	latestRows,
} from "./findings.ts";
import { SiteAudits } from "./object.ts";
import { type AuditReadDeps, runSiteAudit } from "./read.ts";
import { type AuditTableKind, auditTableName } from "./tables.ts";
import { AUDIT_AGENT, type AuditConfig, type AuditReadParams } from "./types.ts";

const work = mkdtempSync(join(tmpdir(), "site-audit-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-13T06:15:00Z");
const CONFIG: AuditConfig = { hosts: ["example.com"], source: "site_hosts", pages_per_day: 200 };

function steps(): AdSteps {
	const kept = new Map<string, unknown>();
	return {
		do: async <T>(name: string, run: () => Promise<T>) => {
			if (kept.has(name)) return kept.get(name) as T;
			const value = await run();
			kept.set(name, value);
			return value;
		},
		sleep: async () => {},
	};
}

const html = (head: string, body = "<h1>Page</h1>") =>
	`<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const page = (path: string, more = "") =>
	html(
		`<title>Page ${path}</title><meta name="description" content="About ${path}"><link rel="canonical" href="https://example.com${path}">${more}`,
	);

const ROBOTS = `User-agent: *
Disallow: /private

User-agent: PloventAudit
Disallow: /private
Disallow: /drafts

Sitemap: https://example.com/sitemap_index.xml
Sitemap: https://elsewhere.example.net/sitemap.xml
`;

const urlset = (paths: string[]) =>
	`<urlset>${paths.map((path) => `<url><loc>${path.startsWith("http") ? path : `https://example.com${path}`}</loc><lastmod>2026-12-01</lastmod></url>`).join("")}</urlset>`;

/** The site: what each URL answers. */
const SITE: Record<string, () => Response> = {
	"https://example.com/robots.txt": () =>
		new Response(ROBOTS, { headers: { "content-type": "text/plain" } }),
	"https://example.com/sitemap_index.xml": () =>
		new Response(
			"<sitemapindex><sitemap><loc>https://example.com/sitemap-pages.xml</loc></sitemap><sitemap><loc>https://example.com/missing.xml</loc></sitemap><sitemap><loc>https://other.example.org/s.xml</loc></sitemap></sitemapindex>",
			{ headers: { "content-type": "application/xml" } },
		),
	"https://example.com/sitemap-pages.xml": () =>
		new Response(
			urlset([
				"/",
				"/a",
				"/old",
				"/chain",
				"/gone",
				"/hidden",
				"/header-hidden",
				"/copy",
				"/private/x",
				"/drafts/y",
				"/fr",
				"/product",
				"https://other.example.org/z",
			]),
			{ headers: { "content-type": "application/xml" } },
		),
	"https://example.com/": () =>
		new Response(page("/", '<link rel="alternate" hreflang="en" href="https://example.com/">'), {
			headers: { "content-type": "text/html" },
		}),
	"https://example.com/a": () =>
		new Response(html("<title>Same</title>"), { headers: { "content-type": "text/html" } }),
	"https://example.com/copy": () =>
		new Response(html('<title>Same</title><meta name="description" content="d">'), {
			headers: { "content-type": "text/html" },
		}),
	"https://example.com/old": () => new Response(null, { status: 301, headers: { location: "/a" } }),
	"https://example.com/chain": () =>
		new Response(null, { status: 301, headers: { location: "/chain2" } }),
	"https://example.com/chain2": () =>
		new Response(null, { status: 302, headers: { location: "https://example.com/a" } }),
	"https://example.com/hidden": () =>
		new Response(page("/hidden", '<meta name="robots" content="noindex">'), {
			headers: { "content-type": "text/html" },
		}),
	"https://example.com/header-hidden": () =>
		new Response(page("/header-hidden"), {
			headers: { "content-type": "text/html", "x-robots-tag": "noindex" },
		}),
	"https://example.com/fr": () =>
		new Response(page("/fr", '<link rel="alternate" hreflang="en" href="https://example.com/">'), {
			headers: { "content-type": "text/html" },
		}),
	"https://example.com/product": () =>
		new Response(
			html(
				'<title>A product</title><meta name="description" content="d2"><link rel="canonical" href="https://example.com/a"><script type="application/ld+json">{"@type":"Product","offers":{"@type":"Offer"}}</script>',
			),
			{ headers: { "content-type": "text/html" } },
		),
};

function site(answers: Record<string, () => Response> = SITE) {
	const asked: Array<{ url: string; agent: string | null; at: number }> = [];
	let inFlight = 0;
	let most = 0;
	const fetch: AuditReadDeps["fetch"] = async (url, init) => {
		inFlight += 1;
		most = Math.max(most, inFlight);
		await new Promise((resolve) => setTimeout(resolve, 1));
		inFlight -= 1;
		const headers = new Headers(init.headers);
		asked.push({ url, agent: headers.get("user-agent"), at: asked.length });
		const answer = answers[url];
		return answer
			? answer()
			: new Response("Not found", { status: 404, headers: { "content-type": "text/html" } });
	};
	return { fetch, asked, most: () => most };
}

function setup(
	options: { site?: Record<string, () => Response>; google?: ReturnType<typeof fakeFetch> } = {},
) {
	const store = new MemoryStore();
	const memory = new MemoryCatalog({}, store);
	const catalog = new RestCatalog({
		endpoint: "https://catalog.example/a/b",
		warehouse: "a_b",
		token: "t",
		fetch: memory.fetch,
	});
	let now = NOW;
	const started: AuditReadParams[] = [];
	const sql = nodeSql();
	const audits = new SiteAudits(
		sql,
		"proj-1",
		{ start: async (params) => void started.push(params) },
		() => now,
	);
	const fake = site(options.site);
	const opened: string[] = [];
	const deps: AuditReadDeps = {
		object: {
			startRun: async (run) => audits.startRun(run),
			active: async (run) => audits.active(run),
			listed: async (run, listed) => audits.listed(run, listed),
			fetched: async (run, step, urls, requests, findings) =>
				audits.fetched(run, step, urls, requests, findings),
			inspectPlan: async (run) => audits.inspectPlan(run),
			inspected: async (run, step, urls, requests, problems) =>
				audits.inspected(run, step, urls, requests, problems),
			finishRun: async (run, outcome) => audits.finishRun(run, outcome),
			tablesMade: async (kinds) => audits.tablesMade(kinds),
			indexNowPlan: async (run) => audits.indexNowPlan(run),
			indexNowPosted: async (run, post) => audits.indexNowPosted(run, post),
		},
		fetch: fake.fetch,
		now: () => now,
		target: () => ({ catalog, store, namespace: "warehouse", project: "proj-1" }),
		...(options.google
			? {
					inspection: {
						credential: async (connection) => {
							opened.push(connection.sealed);
							return (await keyPair).key;
						},
						fetch: options.google.fetch,
						wait: async () => {},
					},
				}
			: {}),
	};
	const consoles = new SearchConsoles(sql, "proj-1", { start: async () => {} }, () => now);
	const table = (kind: AuditTableKind, order: string) => {
		const root = tablesOnDisk(memory, store, join(work, crypto.randomUUID())).get(
			auditTableName("proj-1", kind),
		);
		return root ? duckRows(`SELECT * FROM ${scanSql(root)} ORDER BY ${order}`) : [];
	};
	const runDay = async (config: AuditConfig = CONFIG) => {
		const ticked = await audits.tick(config);
		if (!ticked.started) throw new Error(`not started: ${ticked.reason}`);
		await runSiteAudit(steps(), deps, started.at(-1) as AuditReadParams);
		return audits.state.run(ticked.started.id);
	};
	return {
		audits,
		consoles,
		opened,
		started,
		deps,
		table,
		fake,
		runDay,
		setNow: (ms: number) => (now = ms),
	};
}

const keyPair = serviceAccount();

describe("when an audit starts", () => {
	it("starts once a UTC day from its hour, never without a host, in the ad reads' Workflow", async () => {
		const { audits, started, setNow } = setup();
		setNow(Date.parse("2026-12-13T02:15:00Z"));
		expect(await audits.tick(CONFIG)).toEqual({ started: null, reason: "not_yet" });
		setNow(NOW);
		expect(await audits.tick({ ...CONFIG, hosts: [] })).toEqual({
			started: null,
			reason: "no_hosts",
		});
		expect(audits.state.config()).toBeNull();
		const ticked = await audits.tick(CONFIG);
		expect(ticked.started).toMatchObject({
			status: "running",
			day: "2026-12-13",
			hosts: ["example.com"],
		});
		expect(started).toEqual([
			{
				project: "proj-1",
				account: "site_audit",
				run: ticked.started?.id,
				source: "site_audit",
			},
		]);
		expect(ticked.started?.id).not.toContain("proj-1");
		expect(await audits.tick(CONFIG)).toEqual({ started: null, reason: "running" });
		audits.finishRun(ticked.started?.id ?? "", {
			status: "completed",
			fetched: 0,
			requests: 0,
			error: null,
		});
		expect(await audits.tick(CONFIG)).toEqual({ started: null, reason: "ran_today" });
		setNow(NOW + DAY);
		expect((await audits.tick(CONFIG)).started).not.toBeNull();
	});

	it("fails a run silent six hours as lost", async () => {
		const { audits, setNow } = setup();
		const ticked = await audits.tick(CONFIG);
		setNow(NOW + 6 * 3_600_000);
		await audits.tick(CONFIG);
		expect(audits.state.run(ticked.started?.id ?? "")).toMatchObject({
			status: "failed",
			error: { code: "run_lost" },
		});
	});
});

describe.skipIf(!hasIceberg)("an audit's run", () => {
	it("walks robots.txt's sitemaps, fetches its own hosts' pages as PloventAudit one at a time, and writes a row each", async () => {
		const { runDay, table, fake } = setup();
		const run = await runDay();
		expect(run).toMatchObject({
			status: "completed",
			planned: 12,
			fetched: 12,
			off_host: 2,
			read: [{ host: "example.com", robots_status: 200, sitemaps: 3, listed: 12 }],
		});
		// Never another host's, never two at once, always under its own name.
		expect(fake.asked.every((one) => one.url.startsWith("https://example.com/"))).toBe(true);
		expect(new Set(fake.asked.map((one) => one.agent))).toEqual(new Set([AUDIT_AGENT]));
		expect(fake.most()).toBe(1);
		// robots.txt kept to: neither its private pages nor its drafts asked for.
		expect(fake.asked.some((one) => /\/(private|drafts)\//u.test(one.url))).toBe(false);

		const sitemaps = table("sitemaps", "url");
		expect(
			sitemaps.map((row) => [row.url, row.kind, Number(row.url_count ?? -1), row.in_robots]),
		).toEqual([
			["https://example.com/missing.xml", null, -1, false],
			["https://example.com/sitemap-pages.xml", "urlset", 13, false],
			["https://example.com/sitemap_index.xml", "sitemapindex", 3, true],
		]);
		const pages = table("pages", "url");
		expect(pages).toHaveLength(12);
		const at = (path: string) => pages.find((row) => row.url === `https://example.com${path}`);
		expect(at("/chain")).toMatchObject({
			hops: 2,
			hop_statuses: "301,302",
			final_url: "https://example.com/a",
		});
		expect(at("/header-hidden")).toMatchObject({ noindex: true, noindex_source: "header" });
		expect(at("/private/x")).toMatchObject({ robots_blocked: true, status: null });
		expect(at("/drafts/y")).toMatchObject({ robots_blocked: false });
		expect(String(at("/drafts/y")?.error)).toMatch(/^robots:/u);
		expect(at("/product")?.jsonld_types).toBe('["Product"]');
	});

	it("finds what Google would trip on, each finding naming its URLs", async () => {
		const { runDay, table } = setup();
		await runDay();
		const findings = auditFindings(
			latestRows(table("pages", "url").map(auditPageRowOf)),
			table("sitemaps", "url").map(auditSitemapRowOf),
		);
		const urls = (kind: string) =>
			findings
				.find((one) => one.kind === kind)
				?.urls.map((one) => one.url.replace("https://example.com", "")) ?? [];
		expect(findings.map((one) => one.kind)).toEqual([
			"not_ok",
			"redirected",
			"redirect_chain",
			"noindex",
			"canonical_elsewhere",
			"robots_blocked",
			"not_audited",
			"description_missing",
			"duplicate_title",
			"rich_result_missing",
			"hreflang_no_return",
			"sitemap_unreadable",
		]);
		expect(urls("not_ok")).toEqual(["/gone"]);
		expect(urls("redirected")).toEqual(["/chain", "/old"]);
		expect(urls("redirect_chain")).toEqual(["/chain"]);
		expect(urls("noindex")).toEqual(["/header-hidden", "/hidden"]);
		expect(urls("canonical_elsewhere")).toEqual(["/product"]);
		expect(urls("robots_blocked")).toEqual(["/private/x"]);
		expect(urls("not_audited")).toEqual(["/drafts/y"]);
		expect(urls("duplicate_title")).toEqual(["/a", "/copy"]);
		expect(findings.find((one) => one.kind === "rich_result_missing")?.urls[0]?.detail).toBe(
			"Product: name, offers.price",
		);
		expect(urls("hreflang_no_return")).toEqual(["/fr"]);
		expect(urls("sitemap_unreadable")).toEqual(["/missing.xml"]);
	});

	it("fetches the pages never fetched first, then the longest since, as many as a day allows", async () => {
		const { runDay, setNow, table } = setup();
		const days: string[][] = [];
		for (let day = 0; day < 3; day++) {
			setNow(NOW + day * DAY);
			const run = await runDay({ ...CONFIG, pages_per_day: 5 });
			days.push(
				table("pages", "url")
					.filter((row) => row.run === run?.id)
					.map((row) => String(row.url).replace("https://example.com", "")),
			);
		}
		const all = [
			"/",
			"/a",
			"/chain",
			"/copy",
			"/drafts/y",
			"/fr",
			"/gone",
			"/header-hidden",
			"/hidden",
			"/old",
			"/private/x",
			"/product",
		];
		expect(days[0]).toEqual(all.slice(0, 5));
		expect(days[1]).toEqual(all.slice(5, 10));
		// The two never fetched, then three of the first day's.
		expect(days[2]).toEqual(["/", "/a", "/chain", "/private/x", "/product"]);
		// Each day's rows kept as its own: a URL fetched twice has two.
		expect(table("pages", "url").filter((row) => row.url === "https://example.com/")).toHaveLength(
			2,
		);
	});
});

describe.skipIf(!hasIceberg)("a gzipped sitemap", () => {
	const urlsetOf = (paths: string[]) => urlset(paths);
	const gz = (text: string, headers: Record<string, string>) => () =>
		new Response(new Uint8Array(gzipSync(text)), { headers });
	const answers = (more: Record<string, () => Response>): Record<string, () => Response> => ({
		"https://example.com/robots.txt": () =>
			new Response(
				"User-agent: *\nAllow: /\n\nSitemap: https://example.com/sitemap.xml.gz\nSitemap: https://example.com/encoded.xml\nSitemap: https://example.com/broken.xml.gz\nSitemap: https://example.com/huge.xml.gz\n",
				{ headers: { "content-type": "text/plain" } },
			),
		"https://example.com/": SITE["https://example.com/"] as () => Response,
		"https://example.com/a": SITE["https://example.com/a"] as () => Response,
		...more,
	});

	it("is decompressed, a `.gz` or one sent with Content-Encoding the runtime left as it was, to 10 MiB", async () => {
		const huge = `<urlset><url><loc>https://example.com/</loc></url>${" ".repeat(11 * 1_048_576)}</urlset>`;
		const { runDay, table } = setup({
			site: answers({
				"https://example.com/sitemap.xml.gz": gz(urlsetOf(["/"]), {
					"content-type": "application/x-gzip",
				}),
				"https://example.com/encoded.xml": gz(urlsetOf(["/a"]), {
					"content-type": "application/xml",
					"content-encoding": "gzip",
				}),
				"https://example.com/broken.xml.gz": () =>
					new Response(new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), {
						headers: { "content-type": "application/gzip" },
					}),
				"https://example.com/huge.xml.gz": gz(huge, { "content-type": "application/gzip" }),
			}),
		});
		const run = await runDay();
		expect(run).toMatchObject({ status: "completed", planned: 2, fetched: 2 });
		const sitemaps = table("sitemaps", "url");
		const at = (url: string) => sitemaps.find((row) => row.url === `https://example.com/${url}`);
		expect(at("sitemap.xml.gz")).toMatchObject({ kind: "urlset", parse_error: null });
		expect(Number(at("sitemap.xml.gz")?.url_count)).toBe(1);
		expect(at("encoded.xml")).toMatchObject({ kind: "urlset", parse_error: null });
		expect(String(at("broken.xml.gz")?.parse_error)).toMatch(
			/^gzipped, but it does not decompress/u,
		);
		// Decompressed to 10 MiB and no further: read in part, its URLs before the cut kept.
		expect(at("huge.xml.gz")).toMatchObject({ truncated: true });
		expect(String(at("huge.xml.gz")?.parse_error)).toMatch(
			/^only its first 10 MiB were read decompressed/u,
		);
		expect(Number(at("huge.xml.gz")?.bytes)).toBe(10 * 1_048_576);
	});
});

/** A stand-in Search Console's URL Inspection: each URL's answer, else indexed. */
function inspector(
	answers: Record<string, Record<string, unknown>> = {},
	refuse?: (body: Record<string, unknown>) => Answer | null,
) {
	return fakeFetch((request) => {
		if (request.url === "https://oauth2.googleapis.com/token")
			return { body: { access_token: "ya29.token", expires_in: 3599 } };
		if (request.url === "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect") {
			const body = JSON.parse(request.body) as Record<string, unknown>;
			const refused = refuse?.(body);
			if (refused) return refused;
			const url = String(body.inspectionUrl);
			return {
				body: {
					inspectionResult: {
						inspectionResultLink: `https://search.google.com/search-console/inspect?resource_id=x&id=${encodeURIComponent(url)}`,
						indexStatusResult: {
							verdict: "PASS",
							coverageState: "Submitted and indexed",
							robotsTxtState: "ALLOWED",
							indexingState: "INDEXING_ALLOWED",
							pageFetchState: "SUCCESSFUL",
							lastCrawlTime: "2026-12-10T08:00:00Z",
							googleCanonical: url,
							userCanonical: url,
							sitemap: ["https://example.com/sitemap-pages.xml"],
							crawledAs: "MOBILE",
							...answers[url],
						},
						...(url.endsWith("/product")
							? {
									richResultsResult: {
										verdict: "FAIL",
										detectedItems: [
											{
												richResultType: "Product snippets",
												items: [
													{
														name: "A product",
														issues: [{ issueMessage: 'Missing field "name"', severity: "ERROR" }],
													},
												],
											},
										],
									},
								}
							: {}),
					},
				},
			};
		}
		return { status: 404, body: { error: { code: 404, message: "not found" } } };
	});
}

const inspectedUrls = (google: ReturnType<typeof fakeFetch>) =>
	google.requests
		.filter((one) => one.url.endsWith("index:inspect"))
		.map((one) => (JSON.parse(one.body) as { inspectionUrl: string }).inspectionUrl);

async function connected(p: ReturnType<typeof setup>) {
	const { key } = await keyPair;
	const connection = await p.consoles.connect(
		{
			property: "sc-domain:example.com",
			search_types: ["web"],
			credential: { kind: "service_account", hint: key.client_email, cloud_project: "acme" },
			by: "admin",
		},
		"v1.sealed-key",
		null,
	);
	p.consoles.state.putPageImpressions("sc-domain:example.com", "2026-12-08", [
		["https://blog.example.com/top", 900],
		["https://example.com/product", 500],
	]);
	// Not under the property: never asked.
	p.consoles.state.putPageImpressions("https://other.example.org/", "2026-12-08", [
		["https://other.example.org/x", 5_000],
	]);
	return connection;
}

describe.skipIf(!hasIceberg)("Google's index status, asked of URL Inspection", () => {
	it("asks about the pages with the most impressions, then those with findings, and finds what Google says", async () => {
		const google = inspector({
			"https://example.com/product": {
				googleCanonical: "https://example.com/other",
				userCanonical: "https://example.com/a",
			},
			"https://example.com/a": {
				verdict: "NEUTRAL",
				coverageState: "Crawled - currently not indexed",
				googleCanonical: undefined,
			},
			"https://example.com/chain": {
				verdict: "NEUTRAL",
				coverageState: "URL is unknown to Google",
				pageFetchState: "PAGE_FETCH_STATE_UNSPECIFIED",
				googleCanonical: undefined,
				userCanonical: undefined,
				lastCrawlTime: undefined,
				sitemap: undefined,
			},
		});
		const p = setup({ google });
		await connected(p);
		const run = await p.runDay({ ...CONFIG, inspect_per_day: 4 });
		expect(run).toMatchObject({
			status: "completed",
			inspect_per_day: 4,
			inspection: { planned: 4, inspected: 4, problems: [] },
		});
		expect(inspectedUrls(google)).toEqual([
			"https://blog.example.com/top",
			"https://example.com/product",
			"https://example.com/a",
			"https://example.com/chain",
		]);
		const asked = google.requests.find((one) => one.url.endsWith("index:inspect"));
		expect(JSON.parse(asked?.body ?? "{}")).toMatchObject({ siteUrl: "sc-domain:example.com" });
		expect(asked?.headers.authorization).toBe("Bearer ya29.token");
		expect(p.opened).toEqual(["v1.sealed-key"]);

		const rows = p.table("inspection", "url");
		expect(rows.map((row) => [row.url, row.reason, row.audit_sitemap ?? null])).toEqual([
			["https://blog.example.com/top", "impressions", null],
			["https://example.com/a", "findings", "https://example.com/sitemap-pages.xml"],
			["https://example.com/chain", "findings", "https://example.com/sitemap-pages.xml"],
			["https://example.com/product", "impressions", "https://example.com/sitemap-pages.xml"],
		]);
		expect(rows[0]).toMatchObject({
			verdict: "PASS",
			coverage_state: "Submitted and indexed",
			page_fetch_state: "SUCCESSFUL",
			crawled_as: "MOBILE",
			google_sitemaps: '["https://example.com/sitemap-pages.xml"]',
		});

		const findings = auditFindings(
			latestRows(p.table("pages", "url").map(auditPageRowOf)),
			p.table("sitemaps", "url").map(auditSitemapRowOf),
			latestInspections(rows.map(inspectionRowFrom)),
		);
		const of = (kind: string) => findings.find((one) => one.kind === kind)?.urls;
		expect(of("not_indexed")).toEqual([
			{ url: "https://example.com/a", detail: "Crawled - currently not indexed" },
		]);
		expect(of("unknown_to_google")).toEqual([
			{ url: "https://example.com/chain", detail: "URL is unknown to Google" },
		]);
		expect(of("google_canonical_elsewhere")).toEqual([
			{
				url: "https://example.com/product",
				detail: "Google chose https://example.com/other; the page names https://example.com/a",
			},
		]);
		expect(of("rich_result_invalid")).toEqual([
			{
				url: "https://example.com/product",
				detail: 'Product snippets "A product": Missing field "name"',
			},
		]);
	});

	it("asks no URL again within seven days unless it has a finding it didn't have, and none past the day's number", async () => {
		const google = inspector();
		const p = setup({ google });
		await connected(p);
		await p.runDay({ ...CONFIG, inspect_per_day: 4 });
		p.setNow(NOW + DAY);
		const before = inspectedUrls(google).length;
		const second = await p.runDay({ ...CONFIG, inspect_per_day: 4 });
		expect(second?.inspection).toMatchObject({ planned: 4, inspected: 4 });
		// Yesterday's four left alone; the next with findings asked.
		expect(inspectedUrls(google).slice(before)).toEqual([
			"https://example.com/gone",
			"https://example.com/header-hidden",
			"https://example.com/hidden",
			"https://example.com/old",
		]);
		// A finding /a did not have when asked: asked again the next day.
		p.setNow(NOW + 2 * DAY);
		p.audits.state.putFindings(
			"https://example.com/a",
			["description_missing", "noindex"],
			NOW + 2 * DAY,
		);
		const plan = await (async () => {
			const ticked = await p.audits.tick({ ...CONFIG, inspect_per_day: 1 });
			return p.audits.inspectPlan(ticked.started?.id ?? "");
		})();
		expect(plan.targets.map((one) => [one.url, one.reason])).toEqual([
			["https://example.com/a", "findings"],
		]);
		expect(plan.connections.map((one) => one.property)).toEqual(["sc-domain:example.com"]);
	});

	it("asks a property refused no more this run, and says why", async () => {
		const google = inspector({}, () => ({
			status: 403,
			body: {
				error: {
					code: 403,
					message: "User does not have sufficient permission for site 'sc-domain:example.com'.",
					errors: [{ domain: "global", reason: "forbidden" }],
				},
			},
		}));
		const p = setup({ google });
		await connected(p);
		const run = await p.runDay({ ...CONFIG, inspect_per_day: 10 });
		expect(run?.status).toBe("completed");
		expect(inspectedUrls(google)).toHaveLength(1);
		expect(run?.inspection).toMatchObject({
			planned: 10,
			inspected: 0,
			problems: [{ property: "sc-domain:example.com", problem: { code: "permission_denied" } }],
		});
		expect(p.table("inspection", "url")).toEqual([]);
	});

	it("asks nothing where no connection covers the site, or none is given", async () => {
		const google = inspector();
		const p = setup({ google });
		const run = await p.runDay({ ...CONFIG, inspect_per_day: 10 });
		expect(run?.inspection).toBeNull();
		expect(google.requests).toEqual([]);
		const off = setup({ google });
		await connected(off);
		expect((await off.runDay({ ...CONFIG, inspect_per_day: 0 }))?.inspection).toBeNull();
		expect(google.requests).toEqual([]);
	});
});
