/**
 * The tables Bing Webmaster Tools reads write (API.md §5.72): one Iceberg
 * table of each kind a project, in the deployment's `warehouse` namespace,
 * every connected site's rows in it with their `site_url`, read by SQL as
 * `bing_query_stats`, `bing_page_stats`, `bing_crawl_stats` and
 * `bing_crawl_issues`.
 *
 * - **Bing takes no date range**: each call answers about six months.
 *   A read replaces the days it was answered (an equality delete on
 *   `day_key`, `https://example.com/|2026-12-01`, committed with the new
 *   rows), so a day read twice holds what one read leaves, and the days
 *   Bing no longer answers are kept: the tables reach back further than
 *   Bing does.
 * - **Crawl issues are now's**, replaced whole for the site each read
 *   (`site_key`): an issue fixed drops out as Bing drops it.
 * - **Positions are Bing's own averages**, as it sends them.
 * - **Disconnecting keeps them**: the rows are the project's to drop by SQL.
 * - **Rows are of pages and queries**, never of a visitor.
 */

import { type ColumnType, projectTableName } from "../ads/tables.ts";

export interface BingTableSpec {
	/** What SQL reads it as. */
	name: string;
	/** Raised where a column's type changes: a new table. */
	version: number;
	/** Bing's method that answers it. */
	method: "GetQueryStats" | "GetPageStats" | "GetCrawlStats" | "GetCrawlIssues";
	/** `days`: replaced by the days answered. `site`: replaced whole for the site. */
	replace: "days" | "site";
	columns: ReadonlyArray<readonly [string, ColumnType]>;
	description: string;
}

const SITE = ["site_url", "string"] as const;
const DATE = ["date", "string"] as const;
const STATS = [
	["impressions", "long"],
	["clicks", "long"],
	["avg_click_position", "double"],
	["avg_impression_position", "double"],
] as const;
const DAY_KEY = ["day_key", "string"] as const;
const SITE_KEY = ["site_key", "string"] as const;
const READ_AT = ["read_at", "timestamptz"] as const;

export const BING_TABLES = {
	query_stats: {
		name: "bing_query_stats",
		version: 1,
		method: "GetQueryStats",
		replace: "days",
		columns: [SITE, DATE, ["query", "string"], ...STATS, DAY_KEY, READ_AT],
		description:
			"Bing's top search queries by day: impressions, clicks, and Bing's own average positions (of an impression and of a click). Bing updates them weekly and answers about six months; older days are kept",
	},
	page_stats: {
		name: "bing_page_stats",
		version: 1,
		method: "GetPageStats",
		replace: "days",
		columns: [SITE, DATE, ["page", "string"], ...STATS, DAY_KEY, READ_AT],
		description:
			"Bing's top pages by day (Bing names the page in its `Query` field): impressions, clicks and Bing's own average positions, updated weekly",
	},
	crawl_stats: {
		name: "bing_crawl_stats",
		version: 1,
		method: "GetCrawlStats",
		replace: "days",
		columns: [
			SITE,
			DATE,
			["crawled_pages", "long"],
			["crawl_errors", "long"],
			["in_index", "long"],
			["in_links", "long"],
			["code_2xx", "long"],
			["code_301", "long"],
			["code_302", "long"],
			["code_4xx", "long"],
			["code_5xx", "long"],
			["all_other_codes", "long"],
			["blocked_by_robots_txt", "long"],
			["contains_malware", "long"],
			["dns_failures", "long"],
			["connection_timeout", "long"],
			DAY_KEY,
			READ_AT,
		],
		description:
			"Bingbot's crawl of the site by day: pages crawled, crawl errors, pages in Bing's index, inbound links, and answers by status",
	},
	crawl_issues: {
		name: "bing_crawl_issues",
		version: 1,
		method: "GetCrawlIssues",
		replace: "site",
		columns: [
			SITE,
			["url", "string"],
			["http_code", "long"],
			["in_links", "long"],
			["is_4xx", "boolean"],
			["is_5xx", "boolean"],
			["robots_blocked", "boolean"],
			["malware", "boolean"],
			["important_url_blocked", "boolean"],
			["dns_error", "boolean"],
			["timeout", "boolean"],
			SITE_KEY,
			READ_AT,
		],
		description:
			"The site's URLs Bingbot has a crawl issue with now, its issues as flags (4xx, 5xx, blocked by robots.txt, malware, an important URL blocked, DNS, timeout); redirects left out. A fixed issue drops out within days, as Bing drops it",
	},
} as const satisfies Record<string, BingTableSpec>;

export type BingTableKind = keyof typeof BING_TABLES;
/** The tables a read writes, in the order it writes them for each site. */
export const BING_TABLE_KINDS = Object.keys(BING_TABLES) as BingTableKind[];

/** A site's day, as `day_key` holds it. */
export const bingDayKey = (site: string, date: string) => `${site}|${date}`;

/** A project's table of a kind: `bing_query_stats_v1_<project>_<tag>`, as the ad tables are named. */
export function bingTableName(project: string, kind: BingTableKind): string {
	return projectTableName("bing", kind, BING_TABLES[kind].version, project);
}

/** A table SQL may read, as `@plovent/sql` takes one (`WarehouseTableRef`). */
export interface BingTableRef {
	name: string;
	keys: readonly string[];
	location: string;
	columns: readonly string[];
}

/** The project's Bing tables SQL may read: those made, each by its name. */
export function bingTableRefs(
	namespace: string,
	project: string,
	made: ReadonlySet<BingTableKind>,
): BingTableRef[] {
	return BING_TABLE_KINDS.filter((kind) => made.has(kind)).map((kind) => ({
		name: BING_TABLES[kind].name,
		keys: [],
		location: `${namespace}.${bingTableName(project, kind)}`,
		columns: BING_TABLES[kind].columns.map(([column]) => column),
	}));
}
