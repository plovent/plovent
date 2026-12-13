/**
 * The tables Search Console reads write (API.md §5.72): one Iceberg table
 * of each kind a project, in the deployment's `warehouse` namespace, every
 * connected property's rows in it with their `property` and `search_type`,
 * read by SQL under PostHog's names (`search_analytics_by_query`, …,
 * `search_sitemaps`) so its documented recipes read them too.
 *
 * - **Types are declared**, as the ad tables' are (`../ads/tables.ts`):
 *   `clicks` and `impressions` are longs, `ctr` and `position` doubles,
 *   whatever Google sent (it sends an exact zero as `0`).
 * - **Each read replaces the days it read**: a table's rows of a property's
 *   search type's day go with each read of that day (an equality delete on
 *   `day_key`, `sc-domain:example.com|web|2026-12-09`, committed with the
 *   new rows), so a day read twice holds what one read leaves. Sitemaps are
 *   replaced whole for the property (`property_key`).
 * - **Disconnecting keeps them**: the rows are the project's to drop by SQL.
 * - **Rows are of pages and queries**, never of a visitor.
 */

import { type ColumnType, projectTableName } from "../ads/tables.ts";

export interface SearchTableSpec {
	/** What SQL reads it as. */
	name: string;
	/** Raised where a column's type changes: a new table. */
	version: number;
	/** Search Analytics' dimensions, `date` first; none for sitemaps. */
	dimensions: readonly string[];
	/** Days written per Workflow step: one for the tables that can reach Google's daily row cap. */
	days_per_step: number;
	columns: ReadonlyArray<readonly [string, ColumnType]>;
	description: string;
}

const METRICS = [
	["clicks", "long"],
	["impressions", "long"],
	["ctr", "double"],
	["position", "double"],
] as const;
const KEY = [
	["property", "string"],
	["search_type", "string"],
	["date", "string"],
] as const;
const DAY_KEY = ["day_key", "string"] as const;
const READ_AT = ["read_at", "timestamptz"] as const;

const analytics = (
	name: string,
	dimensions: readonly string[],
	daysPerStep: number,
	description: string,
): SearchTableSpec => ({
	name,
	version: 1,
	dimensions: ["date", ...dimensions],
	days_per_step: daysPerStep,
	columns: [
		...KEY,
		...dimensions.map((dimension) => [dimension, "string"] as const),
		...METRICS,
		DAY_KEY,
		READ_AT,
	],
	description,
});

export const SEARCH_ANALYTICS_TABLES = {
	by_date: analytics(
		"search_analytics_by_date",
		[],
		30,
		"Each day's clicks, impressions, CTR and position: the only totals that count the queries Google withholds",
	),
	by_country: analytics(
		"search_analytics_by_country",
		["country"],
		30,
		"By day and country, ISO 3166-1 alpha-3 as Google sends it (`USA`, `GBR`)",
	),
	by_device: analytics(
		"search_analytics_by_device",
		["device"],
		30,
		"By day and device: `DESKTOP`, `MOBILE`, `TABLET`",
	),
	by_query: analytics(
		"search_analytics_by_query",
		["query"],
		1,
		"By day and query: rare queries withheld by Google, so the rows sum to less than the day's total",
	),
	by_page: analytics(
		"search_analytics_by_page",
		["page"],
		1,
		"By day and landing page, its full URL as Google reports it",
	),
	by_query_page: analytics(
		"search_analytics_by_query_page",
		["query", "page"],
		1,
		"By day, query and page: the first to reach Google's ~50,000 rows a day, its tail by clicks dropped",
	),
} as const satisfies Record<string, SearchTableSpec>;

export const SITEMAPS_TABLE: SearchTableSpec = {
	name: "search_sitemaps",
	version: 1,
	dimensions: [],
	days_per_step: 0,
	columns: [
		["property", "string"],
		["path", "string"],
		["type", "string"],
		["last_submitted", "timestamptz"],
		["last_downloaded", "timestamptz"],
		["errors", "long"],
		["warnings", "long"],
		["is_pending", "boolean"],
		["is_sitemaps_index", "boolean"],
		["submitted", "long"],
		["property_key", "string"],
		READ_AT,
	],
	description:
		"Each sitemap Search Console knows for the property, as last read: when submitted and downloaded, its errors and warnings, the URLs submitted",
};

export type SearchAnalyticsKind = keyof typeof SEARCH_ANALYTICS_TABLES;
export type SearchTableKind = SearchAnalyticsKind | "sitemaps";

/** The analytics tables a read writes, in the order it writes them. */
export const SEARCH_ANALYTICS_KINDS = Object.keys(SEARCH_ANALYTICS_TABLES) as SearchAnalyticsKind[];
export const SEARCH_TABLE_KINDS: SearchTableKind[] = [...SEARCH_ANALYTICS_KINDS, "sitemaps"];

export function searchTableSpec(kind: SearchTableKind): SearchTableSpec {
	return kind === "sitemaps" ? SITEMAPS_TABLE : SEARCH_ANALYTICS_TABLES[kind];
}

/** A property's search type's day, as `day_key` holds it. */
export const searchDayKey = (property: string, searchType: string, date: string) =>
	`${property}|${searchType}|${date}`;

/** A project's table of a kind: `search_by_query_v1_<project>_<tag>`, as the ad tables are named. */
export function searchTableName(project: string, kind: SearchTableKind): string {
	return projectTableName("search", kind, searchTableSpec(kind).version, project);
}

/** A table SQL may read, as `@plovent/sql` takes one (`WarehouseTableRef`). */
export interface SearchTableRef {
	name: string;
	keys: readonly string[];
	location: string;
	columns: readonly string[];
}

/** The project's Search Console tables SQL may read: those made, each by its name. */
export function searchTableRefs(
	namespace: string,
	project: string,
	made: ReadonlySet<SearchTableKind>,
): SearchTableRef[] {
	return SEARCH_TABLE_KINDS.filter((kind) => made.has(kind)).map((kind) => ({
		name: searchTableSpec(kind).name,
		keys: [],
		location: `${namespace}.${searchTableName(project, kind)}`,
		columns: searchTableSpec(kind).columns.map(([column]) => column),
	}));
}
