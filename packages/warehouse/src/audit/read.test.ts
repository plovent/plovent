/**
 * A project's daily site audit end to end, as its Workflow runs it: the
 * audit's state over `node:sqlite`, a site stood in for, the tables written
 * to an in-memory Iceberg catalog and read back by DuckDB with their
 * deletes applied, and the findings worked out from what was read. Started
 * once a UTC day from `AUDIT_HOUR_UTC`, never without a host; robots.txt's
 * sitemaps and indexes walked; only the project's own hosts fetched, as
 * `PloventAudit`, one page at a time; robots.txt kept to; pages never
 * fetched first, then the longest since; each day's row a URL kept.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RestCatalog } from "@plovent/iceberg";
import { MemoryCatalog, MemoryStore } from "../../../iceberg/src/testing.ts";
import { nodeSql } from "../../../destinations/src/sql.fixture.ts";
import { duckRows, hasIceberg, scanSql, tablesOnDisk } from "../iceberg.fixture.ts";
import type { AdSteps } from "../ads/read.ts";
import { auditFindings, auditPageRowOf, auditSitemapRowOf, latestRows } from "./findings.ts";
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

function site() {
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
		const answer = SITE[url];
		return answer
			? answer()
			: new Response("Not found", { status: 404, headers: { "content-type": "text/html" } });
	};
	return { fetch, asked, most: () => most };
}

function setup() {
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
	const audits = new SiteAudits(
		nodeSql(),
		"proj-1",
		{ start: async (params) => void started.push(params) },
		() => now,
	);
	const fake = site();
	const deps: AuditReadDeps = {
		object: {
			startRun: async (run) => audits.startRun(run),
			active: async (run) => audits.active(run),
			listed: async (run, listed) => audits.listed(run, listed),
			fetched: async (run, step, urls, requests) => audits.fetched(run, step, urls, requests),
			finishRun: async (run, outcome) => audits.finishRun(run, outcome),
			tablesMade: async (kinds) => audits.tablesMade(kinds),
		},
		fetch: fake.fetch,
		now: () => now,
		target: () => ({ catalog, store, namespace: "warehouse", project: "proj-1" }),
	};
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
	return { audits, started, deps, table, fake, runDay, setNow: (ms: number) => (now = ms) };
}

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
