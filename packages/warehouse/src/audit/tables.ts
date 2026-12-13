/**
 * The tables the daily site audit writes (API.md §5.72): one Iceberg table
 * of each kind a project, in the deployment's `warehouse` namespace, named
 * as the ad and Search Console tables are (`projectTableName`), read by SQL
 * as `site_audit_pages`, `site_audit_sitemaps` and `search_url_inspection`
 * (Google's index status of a page, asked of Search Console's URL
 * Inspection by the same run).
 *
 * - **A page's row is its day's**: each fetch replaces what the URL's row
 *   of that UTC day held (an equality delete on `page_key`,
 *   `2026-12-13|https://example.com/a`), so an audit run again the same day
 *   leaves one row a URL, and the days before stay as history.
 * - **A URL's inspection is its day's** too, replaced on `inspect_key`
 *   (`2026-12-13|https://example.com/a`).
 * - **A host's sitemaps are its day's**: replaced on `day_key`
 *   (`example.com|2026-12-13`) by each run that reads them.
 * - **Lists are JSON text** (hops, JSON-LD shapes, `hreflang`), read by the
 *   findings in code and never by SQL's JSON functions.
 * - **Rows are of pages**, never of a visitor.
 */

import { type ColumnType, projectTableName } from "../ads/tables.ts";

export interface AuditTableSpec {
	/** What SQL reads it as. */
	name: string;
	/** Raised where a column's type changes: a new table. */
	version: number;
	/** The column each write replaces rows by. */
	key: string;
	columns: ReadonlyArray<readonly [string, ColumnType]>;
	description: string;
}

export const AUDIT_TABLES = {
	pages: {
		name: "site_audit_pages",
		version: 1,
		key: "page_key",
		columns: [
			["date", "string"],
			["host", "string"],
			["url", "string"],
			["sitemap", "string"],
			["lastmod", "string"],
			["fetched_at", "timestamptz"],
			["status", "long"],
			["final_url", "string"],
			["hops", "long"],
			["hop_statuses", "string"],
			["error", "string"],
			["content_type", "string"],
			["robots_blocked", "boolean"],
			["noindex", "boolean"],
			["noindex_source", "string"],
			["canonical", "string"],
			["title", "string"],
			["description", "string"],
			["h1", "string"],
			["h1_count", "long"],
			["jsonld_types", "string"],
			["jsonld", "string"],
			["jsonld_errors", "string"],
			["hreflang", "string"],
			["bytes", "long"],
			["truncated", "boolean"],
			["run", "string"],
			["page_key", "string"],
		],
		description:
			"Each sitemap URL the daily audit fetched, a row a URL and UTC day: its status after redirects and each hop's, robots.txt's word for Googlebot, noindex, canonical, title, description, first h1, JSON-LD types, shapes and parse errors, hreflang links, and its sitemap's lastmod",
	},
	sitemaps: {
		name: "site_audit_sitemaps",
		version: 1,
		key: "day_key",
		columns: [
			["date", "string"],
			["host", "string"],
			["url", "string"],
			["parent", "string"],
			["fetched_at", "timestamptz"],
			["status", "long"],
			["kind", "string"],
			["url_count", "long"],
			["bytes", "long"],
			["truncated", "boolean"],
			["parse_error", "string"],
			["in_robots", "boolean"],
			["run", "string"],
			["day_key", "string"],
		],
		description:
			"Each sitemap the daily audit read, a row a sitemap and UTC day: its status, whether a urlset or an index and the index that named it, its URL count, bytes, parse errors, and whether robots.txt names it",
	},
	inspection: {
		name: "search_url_inspection",
		version: 1,
		key: "inspect_key",
		columns: [
			["date", "string"],
			["url", "string"],
			["property", "string"],
			["inspected_at", "timestamptz"],
			["reason", "string"],
			["audit_sitemap", "string"],
			["verdict", "string"],
			["coverage_state", "string"],
			["indexing_state", "string"],
			["robots_txt_state", "string"],
			["page_fetch_state", "string"],
			["google_canonical", "string"],
			["user_canonical", "string"],
			["last_crawl_time", "timestamptz"],
			["crawled_as", "string"],
			["google_sitemaps", "string"],
			["rich_results_verdict", "string"],
			["rich_results", "string"],
			["inspection_link", "string"],
			["error", "string"],
			["run", "string"],
			["inspect_key", "string"],
		],
		description:
			"Google's index status of each URL the daily audit asked Search Console's URL Inspection about, a row a URL and UTC day: its verdict, coverage, indexing, robots.txt and fetch states, Google's canonical and the page's, its last crawl, the sitemaps Google knows listing it, and its rich results' verdict and items with their issues",
	},
} as const satisfies Record<string, AuditTableSpec>;

export type AuditTableKind = keyof typeof AUDIT_TABLES;
export const AUDIT_TABLE_KINDS = Object.keys(AUDIT_TABLES) as AuditTableKind[];

/** A URL's day, as `page_key` holds it. */
export const auditPageKey = (date: string, url: string) => `${date}|${url}`;
/** A URL's day of inspection, as `inspect_key` holds it. */
export const auditInspectKey = (date: string, url: string) => `${date}|${url}`;
/** A host's day, as `day_key` holds it. */
export const auditDayKey = (host: string, date: string) => `${host}|${date}`;

/** A project's table of a kind: `audit_pages_v1_<project>_<tag>`, as the ad tables are named. */
export function auditTableName(project: string, kind: AuditTableKind): string {
	return projectTableName("audit", kind, AUDIT_TABLES[kind].version, project);
}

/** A table SQL may read, as `@plovent/sql` takes one (`WarehouseTableRef`). */
export interface AuditTableRef {
	name: string;
	keys: readonly string[];
	location: string;
	columns: readonly string[];
}

/** The project's audit tables SQL may read: those made, each by its name. */
export function auditTableRefs(
	namespace: string,
	project: string,
	made: ReadonlySet<AuditTableKind>,
): AuditTableRef[] {
	return AUDIT_TABLE_KINDS.filter((kind) => made.has(kind)).map((kind) => ({
		name: AUDIT_TABLES[kind].name,
		keys: [],
		location: `${namespace}.${auditTableName(project, kind)}`,
		columns: AUDIT_TABLES[kind].columns.map(([column]) => column),
	}));
}
