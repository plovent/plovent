/**
 * The `crawls` question (API.md §5.49): what search engines' crawlers were
 * answered in a window, and the pages not found people asked for, as the
 * site's own Worker counted them into the deployment's `PAGE_TALLIES`
 * (`crawlsReaderOf`), by crawler, by path and by day; and what of it is
 * worth acting on (`crawlFindings`), joined, where the daily site audit has
 * run, with the URLs the site's sitemaps list (`auditedUrls`). Asked, never
 * saved. Of pages and crawlers: a page not found is counted with where the
 * link to it was, never who followed it.
 */

import type { CrawlPath, CrawlsRead, MissingPath } from "./account-analytics.ts";
import { type Answering, fromTheStart, settingOf } from "./question.ts";
import type { CrawlsQuestion } from "./schema.ts";
import { auditedUrls } from "./siteaudit.ts";
import { windowOf } from "./time.ts";

/** What is read where the deployment hands no reader: a test's, or an engine alone. */
const UNREAD: CrawlsRead = {
	status: "not_configured",
	detail: "this deployment does not count what crawlers were served",
	requests: 0,
	days: [],
	crawlers: [],
	paths: [],
	missing: { requests: 0, paths: [] },
	truncated: false,
};

/** Cloudflare's category for tools that crawl for search rankings, not a search engine's own. */
const SEO_TOOLS = "Search Engine Optimization";

/** The most findings an answer names. */
const FINDINGS = 20;

export type CrawlFindingKind = "crawl_error" | "noindex_in_sitemap" | "broken_link";

/** Something in a window's crawls or pages not found worth acting on, naming its path. */
export interface CrawlFinding {
	kind: CrawlFindingKind;
	severity: "error" | "warning" | "info";
	title: string;
	fix: string;
	agent: string | null;
	host: string;
	path: string;
	count: number;
	detail: string | null;
}

const times = (count: number) => (count === 1 ? "once" : `${count} times`);

/**
 * The findings of a window's crawls and pages not found, at most 20, errors
 * first, then by count: a search engine's crawler answered 4xx or 5xx
 * (`crawl_error`, an error where it was a 5xx or the page is in the
 * sitemaps, else a warning); a page the sitemaps list served it noindex
 * (`noindex_in_sitemap`, only where `sitemap` is known); and a page not
 * found linked from one of the site's own (`broken_link`). SEO tools'
 * crawls (`Search Engine Optimization`) are counted, never found of.
 */
export function crawlFindings(
	paths: readonly CrawlPath[],
	missing: readonly MissingPath[],
	sitemap: ReadonlySet<string> | null,
): CrawlFinding[] {
	const listed = (host: string, path: string) =>
		sitemap?.has(`${host.replace(/:\d+$/u, "")} ${path}`) ?? false;
	const found: CrawlFinding[] = [];
	for (const row of paths) {
		if (row.category === SEO_TOOLS) continue;
		const crawler = row.agent ?? "A search crawler";
		const inSitemap = listed(row.host, row.path);
		if (row.errors > 0) {
			const status = row.last_status;
			const server = status !== null && status >= 500;
			found.push({
				kind: "crawl_error",
				severity: server || inSitemap ? "error" : "warning",
				title: `${crawler} got ${status !== null && status >= 400 ? status : "an error"} on ${row.path} ${times(row.errors)}`,
				fix: server
					? "Find why the server fails this page for the crawler, as a 5xx a few days running makes Google crawl the site less and drop the page"
					: inSitemap
						? "The sitemaps list this page: serve it again, or redirect it to its new address and take it out of the sitemaps"
						: "Where the page moved, redirect it (301) to its new address; where it is gone, keep the 404 or 410 and take out the links to it",
				agent: row.agent,
				host: row.host,
				path: row.path,
				count: row.errors,
				detail: inSitemap ? "in the sitemap" : null,
			});
		}
		if (row.noindex > 0 && inSitemap) {
			found.push({
				kind: "noindex_in_sitemap",
				severity: "error",
				title: `noindex served to ${crawler} on ${row.path}, a page in the sitemap`,
				fix: "Take the noindex off a page that should be found (its robots meta tag or `X-Robots-Tag`), or take the page out of the sitemaps",
				agent: row.agent,
				host: row.host,
				path: row.path,
				count: row.noindex,
				detail: null,
			});
		}
	}
	for (const page of missing) {
		const internal = page.referrers.filter((one) => one.internal && one.referrer !== null);
		const count = internal.reduce((all, one) => all + one.requests, 0);
		if (count === 0) continue;
		const from = internal[0]?.referrer ?? "";
		found.push({
			kind: "broken_link",
			severity: "warning",
			title: `${page.path} was not found ${times(count)}, linked from ${from}${internal.length > 1 ? ` and ${internal.length - 1} more of the site's pages` : ""}`,
			fix: "Fix the link on the site's own pages, or redirect the missing address (301) to the page it meant",
			agent: null,
			host: page.host,
			path: page.path,
			count,
			detail: internal.map((one) => one.referrer).join(", "),
		});
	}
	const rank = { error: 0, warning: 1, info: 2 } as const;
	return found
		.sort((a, b) => rank[a.severity] - rank[b.severity] || b.count - a.count)
		.slice(0, FINDINGS);
}

export async function askCrawls(question: CrawlsQuestion, answering: Answering): Promise<unknown> {
	const setting = settingOf(question, answering);
	const window = windowOf(
		await fromTheStart(question.window, answering, setting.clock, "day"),
		"-7d",
		setting.clock,
	);
	const meta = {
		window: { from: window.from.toISOString(), to: window.to.toISOString() },
		timezone: setting.zone.name,
	};
	if (question.dry_run) return { kind: "crawls", results: null, meta };
	const filter = {
		...(question.host ? { host: question.host.toLowerCase() } : {}),
		...(question.crawler ? { crawler: question.crawler } : {}),
	};
	const [read, sitemap] = await Promise.all([
		answering.crawls
			? answering.crawls(window, setting.zone.name, filter).catch((error: unknown): CrawlsRead => ({
					...UNREAD,
					status: "unavailable",
					detail: `crawls were not read (${error instanceof Error ? error.name : "error"})`,
				}))
			: UNREAD,
		// The sitemaps' URLs, where the audit has run: findings join with them, never fail on them.
		auditedUrls(answering).catch(() => null),
	]);
	const listed = (row: CrawlPath) =>
		sitemap === null ? null : sitemap.has(`${row.host.replace(/:\d+$/u, "")} ${row.path}`);
	return {
		kind: "crawls",
		results: {
			...read,
			paths: read.paths.map((row) => ({ ...row, in_sitemap: listed(row) })),
			findings: crawlFindings(read.paths, read.missing.paths, sitemap),
			sitemap: sitemap === null ? null : { urls: sitemap.size },
		},
		meta,
	};
}
