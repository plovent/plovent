/**
 * The daily site audit's answers (API.md §5.72): `site_audit`, its findings
 * over the pages it fetched these seven days and the sitemaps it read last,
 * and `site_audit_page`, one URL's record; both asked with `POST /v0/query`,
 * never saved. The audit itself runs from the deployment, once a day
 * (`@plovent/warehouse/audit`): this reads its runs from the project's ad
 * accounts object and its rows from `site_audit_pages` and
 * `site_audit_sitemaps`, the findings worked out as asked, never kept.
 *
 * - **Only the project's own hosts** are audited, those every check that
 *   fetches the site keeps to (`seocheck.ts`' `siteHostsOf`): a project
 *   that names none is said to, with what to set.
 * - **A page's latest row** within the seven days is read, so a page fixed
 *   and fetched again shows as it is now.
 * - **Google's own index status**, where the run asked Search Console's URL
 *   Inspection (`search_url_inspection`): each URL's latest inspection of
 *   the last 14 days, its findings beside the audit's.
 * - **Bing's own crawl issues**, where a Bing Webmaster Tools connection
 *   reads the site (`bing_crawl_issues`, now's): those on the project's
 *   hosts, as findings beside Google's.
 * - **Of pages, never of visitors**: nothing here names a person.
 */

import { countedSiteHosts, type FlagStore } from "@plovent/flags";
import { literal } from "@plovent/query";
import type { WarehouseTableRef } from "@plovent/sql";
import {
	AUDIT_FINDING_DAYS,
	AUDIT_HOUR_UTC,
	AUDIT_TABLES,
	type AuditConfig,
	auditFindings,
	type AuditPageRow,
	INSPECT_FINDING_DAYS,
	inspectionRowFrom,
	type InspectionRow,
	latestInspections,
	auditPageRowOf,
	type AuditRun,
	auditSitemapRowOf,
	type AuditTableKind,
	auditTableRefs,
	type BingIssueRow,
	bingIssueRowOf,
	RICH_RESULTS_READ,
	type SiteAuditClient,
} from "@plovent/warehouse/audit";
import { BING_TABLES } from "@plovent/warehouse/bing";
import { invalid } from "./errors.ts";
import type { Answering } from "./question.ts";
import type { SiteAuditPageQuestion, SiteAuditQuestion } from "./schema.ts";
import { siteHostsOf, type SiteHosts } from "./seocheck.ts";
import { settingsOf } from "./settings.ts";

/** What the deployment keeps of a project's audit: its runs and the tables made, in its ad accounts object. */
export interface SiteAuditDeps {
	store: Pick<SiteAuditClient, "runs" | "tables"> & Partial<Pick<SiteAuditClient, "indexNow">>;
	/** The catalog's namespace the tables are in. */
	namespace: string;
}

/** What the questions read a project's audit with. */
export interface AuditReader {
	/** The project's own hosts and what names them, and its pages a day. */
	setting(): Promise<AuditSetting>;
	runs(): Promise<readonly AuditRun[]>;
	tables(): Promise<readonly WarehouseTableRef[]>;
}

/**
 * The project's own hosts and what names them, its pages a day, its URLs
 * inspected a day, and its IndexNow key while it sets `indexnow`.
 */
export type AuditSetting = SiteHosts & {
	pages_per_day: number;
	inspect_per_day: number;
	indexnow_key?: string | null;
};

/**
 * The project's own hosts, the main one first, its pages a day and its URLs
 * inspected a day: its
 * `site_hosts`, else the deployment's `cloudflare_hosts`, else the hosts
 * its site's own server served a page on these 30 days, as every check
 * that fetches the site reads them.
 */
export async function siteAuditSetting(
	flags: Pick<FlagStore, "projectSettings" | "siteHostsSeen"> | undefined,
	cloudflareHosts: string | undefined,
	now: number,
): Promise<AuditSetting> {
	const settings = settingsOf(flags ? await flags.projectSettings() : {});
	const named = settings.site_hosts;
	const learned =
		flags && named.length === 0 && !cloudflareHosts?.trim()
			? countedSiteHosts(await flags.siteHostsSeen(), now).map((row) => row.host)
			: [];
	return {
		...siteHostsOf(named, cloudflareHosts, learned),
		pages_per_day: settings.audit_pages_per_day,
		inspect_per_day: settings.inspect_per_day,
		indexnow_key: settings.indexnow ? settings.indexnow_key : null,
	};
}

/**
 * What the hourly cron gives the project's audit: its hosts and pages a
 * day, and its IndexNow key where it set `indexnow`; null where it names no
 * host.
 */
export async function siteAuditConfigOf(
	flags: Pick<FlagStore, "projectSettings" | "siteHostsSeen"> | undefined,
	cloudflareHosts: string | undefined,
	now: number,
): Promise<AuditConfig | null> {
	const setting = await siteAuditSetting(flags, cloudflareHosts, now);
	if (setting.source === null || setting.hosts.length === 0) return null;
	return {
		hosts: setting.hosts,
		source: setting.source,
		pages_per_day: setting.pages_per_day,
		inspect_per_day: setting.inspect_per_day,
		indexnow: setting.indexnow_key ? { key: setting.indexnow_key } : null,
	};
}

/** The questions' reader, over the project's object and its settings. */
export function auditReaderOf(
	deps: SiteAuditDeps,
	project: string,
	setting: () => Promise<AuditSetting>,
): AuditReader {
	return {
		setting,
		runs: () => deps.store.runs(10),
		tables: () => auditSqlTables(deps, project),
	};
}

/** The project's audit tables SQL may read: those made. */
export async function auditSqlTables(
	deps: SiteAuditDeps | undefined,
	project: string,
): Promise<WarehouseTableRef[]> {
	if (!deps) return [];
	const made = await deps.store.tables().catch(() => [] as AuditTableKind[]);
	return auditTableRefs(deps.namespace, project, new Set(made));
}

// ---- The reads ------------------------------------------------------------------------

const PAGE_COLUMNS = AUDIT_TABLES.pages.columns
	.map(([column]) => column)
	.filter((column) => column !== "page_key" && column !== "run");
const INSPECTION_COLUMNS = AUDIT_TABLES.inspection.columns
	.map(([column]) => column)
	.filter((column) => column !== "inspect_key" && column !== "run");
const SITEMAP_COLUMNS = AUDIT_TABLES.sitemaps.columns
	.map(([column]) => column)
	.filter((column) => column !== "day_key" && column !== "run");

/** The most page rows read for findings: a thousand a day for seven days, with room. */
const PAGE_ROWS_READ = 20_000;
/** The most sitemap rows read: fifty a run, with room. */
const SITEMAP_ROWS_READ = 1_000;

/** The pages' rows of the days, the latest fetch first; one URL's alone where named. */
export function auditPagesSql(
	location: string,
	days: { from: string; to: string },
	url?: string,
): string {
	const where = [`date >= ${literal(days.from)}`, `date <= ${literal(days.to)}`];
	if (url !== undefined) where.push(`url = ${literal(url)}`);
	return `SELECT ${PAGE_COLUMNS.join(", ")}
FROM ${location}
WHERE ${where.join(" AND ")}
ORDER BY fetched_at DESC
LIMIT ${PAGE_ROWS_READ}`;
}

/** The inspections' rows of the days, the latest first; one URL's alone where named. */
export function auditInspectionsSql(
	location: string,
	days: { from: string; to: string },
	url?: string,
): string {
	const where = [`date >= ${literal(days.from)}`, `date <= ${literal(days.to)}`];
	if (url !== undefined) where.push(`url = ${literal(url)}`);
	return `SELECT ${INSPECTION_COLUMNS.join(", ")}
FROM ${location}
WHERE ${where.join(" AND ")}
ORDER BY inspected_at DESC
LIMIT ${PAGE_ROWS_READ}`;
}

/** Bing's crawl issues now, every site's: replaced whole for a site each read. */
export function bingIssuesSql(location: string): string {
	return `SELECT site_url, url, http_code, in_links, is_4xx, is_5xx, robots_blocked, malware, important_url_blocked, dns_error, timeout
FROM ${location}
ORDER BY url
LIMIT ${PAGE_ROWS_READ}`;
}

/** Bing's crawl issues on the project's hosts (one of them where named), where its tables are read. */
async function bingIssues(
	answering: Answering,
	hosts: readonly string[],
	host?: string,
): Promise<BingIssueRow[]> {
	if (!answering.bing) return [];
	const location = (await answering.bing.tables()).find(
		(table) => table.name === BING_TABLES.crawl_issues.name,
	)?.location;
	if (!location) return [];
	return (await runOf(answering)(bingIssuesSql(location)))
		.map(bingIssueRowOf)
		.filter((row) =>
			host === undefined ? hosts.includes(hostOf(row.url)) : hostOf(row.url) === host,
		);
}

/** A day's sitemaps' rows. */
export function auditSitemapsSql(location: string, day: string): string {
	return `SELECT ${SITEMAP_COLUMNS.join(", ")}
FROM ${location}
WHERE date = ${literal(day)}
ORDER BY url
LIMIT ${SITEMAP_ROWS_READ}`;
}

const shiftDay = (day: string, days: number) =>
	new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** A run as the answers say it. */
function runView(run: AuditRun) {
	return {
		id: run.id,
		day: run.day,
		status: run.status,
		started_at: iso(run.started_at) as string,
		finished_at: iso(run.finished_at),
		hosts: run.hosts,
		pages_per_day: run.pages_per_day,
		inspect_per_day: run.inspect_per_day ?? null,
		inspection: run.inspection
			? {
					planned: run.inspection.planned,
					inspected: run.inspection.inspected,
					requests: run.inspection.requests,
					problems: run.inspection.problems,
				}
			: null,
		read: run.read,
		off_host: run.off_host,
		planned: run.planned,
		fetched: run.fetched,
		requests: run.requests,
		error: run.error,
	};
}

type Status = "ok" | "no_site_hosts" | "not_run" | "not_configured";

/** What the questions read, or why they can't. */
type Resolved =
	| { ok: false; status: Exclude<Status, "ok">; detail: string; known: Known }
	| {
			ok: true;
			known: Known;
			last: AuditRun;
			days: { from: string; to: string };
			pages: string;
			sitemaps: string | undefined;
			inspections: string | undefined;
	  };

interface Known {
	hosts: string[];
	hosts_source: SiteHosts["source"];
	pages_per_day: number | null;
	inspect_per_day: number | null;
	last_run: ReturnType<typeof runView> | null;
}

const UNKNOWN: Known = {
	hosts: [],
	hosts_source: null,
	pages_per_day: null,
	inspect_per_day: null,
	last_run: null,
};

async function resolve(answering: Answering): Promise<Resolved> {
	const reader = answering.audit;
	if (!reader) {
		return {
			ok: false,
			status: "not_configured",
			detail:
				"The site audit needs the ADS Durable Object and the AD_READS Workflow, which this deployment has not bound",
			known: UNKNOWN,
		};
	}
	const [setting, runs, tables] = await Promise.all([
		reader.setting(),
		reader.runs(),
		reader.tables(),
	]);
	const last = runs[0] ?? null;
	const known: Known = {
		hosts: setting.hosts,
		hosts_source: setting.source,
		pages_per_day: setting.pages_per_day,
		inspect_per_day: setting.inspect_per_day,
		last_run: last ? runView(last) : null,
	};
	if (setting.hosts.length === 0) {
		return {
			ok: false,
			status: "no_site_hosts",
			detail:
				"The project names no host of its own, so its site is not audited: set `site_hosts` in its settings (`PATCH /v0/project/settings`) to the hosts its site is served on, or serve its pages through `@plovent/worker`, whose hosts are then learned",
			known,
		};
	}
	const located = new Map(tables.map((table) => [table.name, table.location]));
	const pages = located.get(AUDIT_TABLES.pages.name);
	// The latest run that wrote pages: its day ends the days read.
	const wrote = runs.find((run) => run.fetched > 0) ?? null;
	if (!pages || !wrote) {
		return {
			ok: false,
			status: "not_run",
			detail: last
				? last.status === "running"
					? "The site's first audit is running: its findings show once its pages are fetched"
					: `The site's last audit fetched no page${last.error ? `: ${last.error.message}. ${last.error.fix}` : ": its sitemaps listed none on the project's hosts"}`
				: `The site is audited once a day, from ${String(AUDIT_HOUR_UTC).padStart(2, "0")}:15 UTC: its first audit has not run yet`,
			known,
		};
	}
	const to = last && last.day > wrote.day ? last.day : wrote.day;
	return {
		ok: true,
		known,
		last: wrote,
		days: { from: shiftDay(to, -(AUDIT_FINDING_DAYS - 1)), to },
		pages,
		sitemaps: located.get(AUDIT_TABLES.sitemaps.name),
		inspections: located.get(AUDIT_TABLES.inspection.name),
	};
}

/** SQL run as it is, over the audit's tables: its rows. */
const runOf = (answering: Answering) => async (sql: string) =>
	(await answering.engine.run({ sql, reads: [], tables: [], source: "raw" } as never)).rows;

/** The days of inspections read: the 14 to the last day the audit's pages were read to. */
const inspectionDays = (to: string) => ({ from: shiftDay(to, -(INSPECT_FINDING_DAYS - 1)), to });

const hostOf = (url: string) => {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return "";
	}
};

/** Each URL's latest row of the days, the latest sitemaps, and each URL's latest inspection: what findings are read from. */
async function readRows(
	answering: Answering,
	found: Extract<Resolved, { ok: true }>,
	host?: string,
) {
	const run = runOf(answering);
	const sitemapDay = found.known.last_run?.read.length ? found.known.last_run.day : found.last.day;
	const [pageRows, sitemapRows, inspectionRows, bing] = await Promise.all([
		run(auditPagesSql(found.pages, found.days)),
		found.sitemaps ? run(auditSitemapsSql(found.sitemaps, sitemapDay)) : Promise.resolve([]),
		found.inspections
			? run(auditInspectionsSql(found.inspections, inspectionDays(found.days.to)))
			: Promise.resolve([]),
		bingIssues(answering, found.known.hosts, host),
	]);
	const latest = new Map<string, AuditPageRow>();
	for (const raw of pageRows) {
		const row = auditPageRowOf(raw);
		if (host !== undefined && row.host !== host) continue;
		const kept = latest.get(row.url);
		if (!kept || row.fetched_at > kept.fetched_at) latest.set(row.url, row);
	}
	const sitemaps = sitemapRows
		.map(auditSitemapRowOf)
		.filter((row) => host === undefined || row.host === host);
	const inspections = latestInspections(inspectionRows.map(inspectionRowFrom)).filter(
		(row) => host === undefined || hostOf(row.url) === host,
	);
	return { pages: [...latest.values()], sitemaps, inspections, bing };
}

/** `site_audit`: the findings of the pages fetched these seven days and the latest sitemaps. */
export async function askSiteAudit(
	question: SiteAuditQuestion,
	answering: Answering,
): Promise<unknown> {
	const said = (status: Status, detail: string | null, known: Known, more: object = {}) => ({
		kind: "site_audit",
		results: {
			status,
			detail,
			...known,
			days: null,
			pages: 0,
			sitemaps: 0,
			inspected: 0,
			bing_issues: 0,
			findings: [],
			rich_results_read: RICH_RESULTS_READ,
			...more,
		},
		meta: {},
	});
	if (question.dry_run) return { kind: "site_audit", results: null, meta: {} };
	const found = await resolve(answering);
	if (!found.ok) return said(found.status, found.detail, found.known);
	const host = question.host?.toLowerCase();
	if (host !== undefined && !found.known.hosts.includes(host)) {
		throw invalid(
			"invalid_value",
			`\`${host}\` is not one of the project's hosts: ${found.known.hosts.map((one) => `\`${one}\``).join(", ")}`,
			"host",
		);
	}
	const { pages, sitemaps, inspections, bing } = await readRows(answering, found, host);
	const findings = auditFindings(pages, sitemaps, inspections, bing).filter(
		(finding) => question.severity === undefined || finding.severity === question.severity,
	);
	return said("ok", null, found.known, {
		days: found.days,
		pages: pages.length,
		sitemaps: sitemaps.length,
		inspected: inspections.length,
		bing_issues: bing.length,
		findings,
	});
}

/** A page row as the answer says it. */
function recordView(row: AuditPageRow) {
	const { jsonld: _shapes, fetched_at, ...rest } = row;
	return { ...rest, fetched_at: iso(fetched_at) as string };
}

/** An inspection as the answer says it: its times as ISO text. */
function inspectionView(row: InspectionRow) {
	return {
		...row,
		inspected_at: iso(row.inspected_at) as string,
		last_crawl_time: iso(row.last_crawl_time),
	};
}

/** `site_audit_page`: one URL's latest row, its days fetched, its latest inspection, and what was found of it. */
export async function askSiteAuditPage(
	question: SiteAuditPageQuestion,
	answering: Answering,
): Promise<unknown> {
	const url = question.url;
	const said = (status: Status, detail: string | null, known: Known, more: object = {}) => ({
		kind: "site_audit_page",
		results: {
			status,
			detail,
			...known,
			url,
			record: null,
			inspection: null,
			history: [],
			findings: [],
			...more,
		},
		meta: {},
	});
	if (question.dry_run) return { kind: "site_audit_page", results: null, meta: {} };
	const found = await resolve(answering);
	if (!found.ok) return said(found.status, found.detail, found.known);
	const run = runOf(answering);
	const history = (
		await run(
			auditPagesSql(found.pages, { from: shiftDay(found.days.to, -29), to: found.days.to }, url),
		)
	)
		.map(auditPageRowOf)
		.sort((a, b) => b.fetched_at - a.fetched_at);
	const latest = history[0];
	const inspection = found.inspections
		? (latestInspections(
				(
					await run(
						auditInspectionsSql(
							found.inspections,
							{ from: shiftDay(found.days.to, -29), to: found.days.to },
							url,
						),
					)
				).map(inspectionRowFrom),
			)[0] ?? null)
		: null;
	const unfetched =
		"The audit has not fetched this URL in the last 30 days: it fetches the URLs the site's sitemaps list, those never fetched first";
	// Found as the whole audit finds it, so a title another page shares is said; Bing's crawl
	// issues of a URL the audit never fetched are said too.
	const { pages, sitemaps, inspections, bing } = await readRows(answering, found);
	const findings = auditFindings(
		[...pages.filter((one) => one.url !== url), ...(latest ? [latest] : [])],
		sitemaps,
		[...inspections.filter((one) => one.url !== url), ...(inspection ? [inspection] : [])],
		bing,
	).flatMap((finding) =>
		finding.urls
			.filter((one) => one.url === url)
			.map((one) => ({
				kind: finding.kind,
				severity: finding.severity,
				title: finding.title,
				fix: finding.fix,
				detail: one.detail,
			})),
	);
	if (!latest && !inspection) return said("ok", unfetched, found.known, { findings });
	if (!latest)
		return said("ok", unfetched, found.known, {
			inspection: inspection ? inspectionView(inspection) : null,
			findings,
		});
	return said("ok", null, found.known, {
		record: recordView(latest),
		inspection: inspection ? inspectionView(inspection) : null,
		history: history.map((one) => ({
			date: one.date,
			fetched_at: iso(one.fetched_at) as string,
			status: one.status,
			final_url: one.final_url,
			hops: one.hops,
			noindex: one.noindex,
			error: one.error,
		})),
		findings,
	});
}

/** The audit's page URLs of its seven days, as `auditedUrls` reads them. */
export function auditUrlsSql(location: string, days: { from: string; to: string }): string {
	return `SELECT url
FROM ${location}
WHERE date >= ${literal(days.from)} AND date <= ${literal(days.to)}
LIMIT ${PAGE_ROWS_READ}`;
}

/**
 * The URLs the site's sitemaps list, as the audit fetched them these seven
 * days, each as its host and path (`host path`), for what else is read of
 * the site's pages to say which are in its sitemaps (the `crawls`
 * question's findings, §5.49); null where the audit has not run or none is
 * kept.
 */
export async function auditedUrls(answering: Answering): Promise<ReadonlySet<string> | null> {
	if (!answering.audit) return null;
	const found = await resolve(answering);
	if (!found.ok) return null;
	const rows = await runOf(answering)(auditUrlsSql(found.pages, found.days));
	const urls = new Set<string>();
	for (const row of rows) {
		try {
			const url = new URL(String(row.url ?? ""));
			urls.add(`${url.hostname.toLowerCase()} ${url.pathname}`);
		} catch {
			// no URL, so no page of the sitemap's
		}
	}
	return urls;
}
