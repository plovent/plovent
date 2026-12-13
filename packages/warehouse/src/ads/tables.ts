/**
 * The tables ad reads write: one Iceberg table of each kind a project, in
 * the deployment's `warehouse` namespace, every platform's rows in it with
 * their `platform` and `account_id`, read by SQL under the names below
 * (`ad_campaigns`, `ad_metrics`, …) as a synced table is (§5.27).
 *
 * - **Types are declared**, not read from the first rows as a synced
 *   table's are, so a cost of `0` never makes `cost` a `long` that a later
 *   `1.5` cannot go in. A column is only ever added (optional, as Iceberg
 *   adds one); one whose type must change is a new table, its kind's
 *   `version` raised, the old one left to be dropped: a column's type never
 *   changes in place, as the warehouse's own tables never change one.
 * - **No JSON column.** Basin SQL's JSON functions refuse a document over
 *   2,000 bytes, so a responsive search ad's fifteen headlines are fifteen
 *   rows of `ad_assets`, never one list.
 * - **Each read replaces what it read.** An object table's rows of the
 *   account go with each read (an equality delete on `account_key`,
 *   `google:1234567890`, committed with the new rows, which it does not
 *   reach), so a removed campaign or a headline taken out is gone; a daily
 *   table's rows of the account's days read go (on `day_key`,
 *   `google:1234567890:2026-11-17`), every day of the window named, so a day
 *   that now has none is emptied. One column each, as an equality delete of
 *   one column is what Basin SQL was measured honouring.
 *   A read made twice leaves what one leaves.
 * - **Rows are disjoint in `ad_metrics`**: each platform's at the finest
 *   grain it reports (Google's ad groups and asset groups, Meta's and
 *   OpenAI's ads), and a `campaign` row only for what a campaign spent that
 *   none of its ad groups did, so a sum over any rows double counts nothing.
 */

import type { IcebergType } from "@plovent/iceberg";

export type ColumnType = IcebergType;

export interface AdTableSpec {
	/** What SQL reads it as. */
	name: string;
	/** Raised where a column's type changes: a new table. */
	version: number;
	/** `objects`: replaced whole for the account each read. `daily`: replaced by the days read. */
	replace: "objects" | "daily";
	columns: ReadonlyArray<readonly [string, ColumnType]>;
	description: string;
}

const KEY = [
	["platform", "string"],
	["account_id", "string"],
] as const;
/** What an object table's read replaces by: `google:1234567890`. */
const ACCOUNT_KEY = ["account_key", "string"] as const;
/** What a daily table's read replaces by: `google:1234567890:2026-11-17`. */
const DAY_KEY = ["day_key", "string"] as const;
const READ_AT = ["read_at", "timestamptz"] as const;
const METRICS = [
	["impressions", "long"],
	["clicks", "long"],
	["cost", "double"],
	["conversions", "double"],
	["conversions_value", "double"],
	["currency", "string"],
] as const;

export const AD_TABLES = {
	campaigns: {
		name: "ad_campaigns",
		version: 1,
		replace: "objects",
		columns: [
			...KEY,
			["campaign_id", "string"],
			["name", "string"],
			["status", "string"],
			["channel", "string"],
			["bidding", "string"],
			["currency", "string"],
			ACCOUNT_KEY,
			READ_AT,
		],
		description:
			"Each campaign as last read: Google's channel (`SEARCH`, `PERFORMANCE_MAX`) and bidding strategy, Meta's objective",
	},
	groups: {
		name: "ad_groups",
		version: 1,
		replace: "objects",
		columns: [
			...KEY,
			["campaign_id", "string"],
			["ad_group_id", "string"],
			["kind", "string"],
			["name", "string"],
			["status", "string"],
			["type", "string"],
			ACCOUNT_KEY,
			READ_AT,
		],
		description:
			"Google's ad groups and Performance Max asset groups, Meta's ad sets and OpenAI's ad groups (`kind`), as last read",
	},
	ads: {
		name: "ad_ads",
		version: 1,
		replace: "objects",
		columns: [
			...KEY,
			["campaign_id", "string"],
			["ad_group_id", "string"],
			["ad_id", "string"],
			["name", "string"],
			["status", "string"],
			["type", "string"],
			["final_url", "string"],
			ACCOUNT_KEY,
			READ_AT,
		],
		description: "Each ad as last read, its first final URL",
	},
	assets: {
		name: "ad_assets",
		version: 1,
		replace: "objects",
		columns: [
			...KEY,
			["campaign_id", "string"],
			["ad_group_id", "string"],
			["ad_id", "string"],
			["field", "string"],
			["position", "long"],
			["text", "string"],
			["pinned", "string"],
			ACCOUNT_KEY,
			READ_AT,
		],
		description:
			"An ad's text, a row each: `headline`, `description`, `primary_text` and `final_url`; an asset group's final URLs with no `ad_id`",
	},
	keywords: {
		name: "ad_keywords",
		version: 1,
		replace: "objects",
		columns: [
			...KEY,
			["campaign_id", "string"],
			["ad_group_id", "string"],
			["keyword_id", "string"],
			["text", "string"],
			["match_type", "string"],
			["status", "string"],
			["quality_score", "long"],
			["ad_relevance", "string"],
			["landing_page_experience", "string"],
			["expected_ctr", "string"],
			ACCOUNT_KEY,
			READ_AT,
		],
		description:
			"Google's keywords with their quality score and its three parts; OpenAI's ad groups' context hints (`match_type` `CONTEXT_HINT`)",
	},
	search_terms: {
		name: "ad_search_terms",
		version: 1,
		replace: "daily",
		columns: [
			...KEY,
			["date", "string"],
			["campaign_id", "string"],
			["ad_group_id", "string"],
			["search_term", "string"],
			["status", "string"],
			["keyword_text", "string"],
			["match_type", "string"],
			...METRICS,
			DAY_KEY,
			READ_AT,
		],
		description:
			"Google's search terms report by day: Search and AI Max by ad group and keyword, Performance Max by campaign",
	},
	metrics: {
		name: "ad_metrics",
		version: 1,
		replace: "daily",
		columns: [
			...KEY,
			["date", "string"],
			["level", "string"],
			["campaign_id", "string"],
			["ad_group_id", "string"],
			["ad_id", "string"],
			...METRICS,
			DAY_KEY,
			READ_AT,
		],
		description:
			"Spend, clicks, impressions and the platform's conversions by day, each row a disjoint slice (`level`): sum any rows",
	},
} as const satisfies Record<string, AdTableSpec>;

export type AdTableKind = keyof typeof AD_TABLES;
export const AD_TABLE_KINDS = Object.keys(AD_TABLES) as AdTableKind[];

/** The column a table's rows are replaced by: one column, as an equality delete of one reads. */
export function replaceKey(kind: AdTableKind): "account_key" | "day_key" {
	return AD_TABLES[kind].replace === "daily" ? "day_key" : "account_key";
}

/** An account's key, as `account_key` holds it. */
export const accountKey = (platform: string, accountId: string) => `${platform}:${accountId}`;

/** An account's day's key, as `day_key` holds it. */
export const dayKey = (platform: string, accountId: string, date: string) =>
	`${platform}:${accountId}:${date}`;

/** 32-bit FNV-1a, as hex: a short, stable tag of a project's id. */
function fnv(text: string): string {
	let hash = 0x811c9dc5;
	for (const byte of new TextEncoder().encode(text)) {
		hash ^= byte;
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * A project's table of a kind, in the namespace: `ads_metrics_v1_<project>_<tag>`,
 * the project's id lower-cased to what an identifier holds and tagged by its
 * hash, so `a-b` and `a_b` are two tables.
 */
export function adTableName(project: string, kind: AdTableKind): string {
	return projectTableName("ads", kind, AD_TABLES[kind].version, project);
}

/**
 * A project's table, `<prefix>_<kind>_v<version>_<project>_<tag>`: the
 * project's id lower-cased to what an identifier holds and tagged by its
 * hash. The ad tables' scheme, and Search Console's (`search_…`, §5.72).
 */
export function projectTableName(
	prefix: string,
	kind: string,
	version: number,
	project: string,
): string {
	const safe = project
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, 40);
	return `${prefix}_${kind}_v${version}_${safe || "project"}_${fnv(project)}`;
}

/** A table SQL may read, as `@plovent/sql` takes one (`WarehouseTableRef`). */
export interface AdTableRef {
	name: string;
	keys: readonly string[];
	location: string;
	columns: readonly string[];
}

/** The project's ad tables SQL may read: those made, each by its name. */
export function adTableRefs(
	namespace: string,
	project: string,
	made: ReadonlySet<AdTableKind>,
): AdTableRef[] {
	return AD_TABLE_KINDS.filter((kind) => made.has(kind)).map((kind) => ({
		name: AD_TABLES[kind].name,
		keys: [],
		location: `${namespace}.${adTableName(project, kind)}`,
		columns: AD_TABLES[kind].columns.map(([column]) => column),
	}));
}
