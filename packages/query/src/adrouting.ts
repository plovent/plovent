/**
 * Ad-to-page routing's reads (the internal plan's F5, API.md §5.66):
 * what the match report reads of F4's ad tables, the router's visits that an
 * ad sent off its pages (`url_expanded`), and a router's arms joined to the
 * spend that bought them.
 *
 * - **The ad tables' text** (`adGroupsSql`, `adCampaignsSql`, `adTextSql`,
 *   `adKeywordsSql`, `adSearchTermsSql`): one table each, no JSON and no
 *   join, as Basin SQL reads the warehouse's tables; what an ad says is a
 *   row each in `ad_assets`, so no document meets the 2 KB cap.
 * - **Landed off the pages** (`urlExpandedQuery`): each router's
 *   `$feature_flag_called` that says its visit was tagged by an ad and
 *   landed on a page none of its routes target (reason `url_expanded`,
 *   reported once a visitor, flag and day by `@plovent/browser`), by the ad
 *   its page's `plv_*` names and the path it landed on: Google's final URL
 *   expansion picking another page, or a mistyped final URL.
 * - **Arms and spend** (`joinArmSpend`): the sessions an ad sent by the
 *   router's arm (`adSessionsQuery` with `router`), and the spend of the ad
 *   groups a route names, each arm given the spend its share of the
 *   route's sessions bought. A randomized split shares the clicks as it
 *   shares the visitors, and the platform cannot tell the arms apart, so
 *   that share is the arm's cost; Plovent's conversions and revenue are the
 *   arm's own.
 */

import { AD_CLICK_IDS, AD_PARAMS, carries, param, URL_EXPANDED_REASON } from "./adperformance.ts";
import { quantizeWindow } from "./catalog.ts";
import { type Built, built, unique, weight, windowScanOf, windowSql } from "./common.ts";
import { literal } from "./dialect.ts";
import { pathSql } from "./sessions.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

/** The most rows one of the ad tables' reads answers: far more than a report shows. */
export const AD_ROWS_READ = 5_000;

/** Which of a project's ads a read keeps to; none of a kind is all of it. */
export interface AdScope {
	platform?: string | null;
	campaign_ids?: readonly string[];
	ad_group_ids?: readonly string[];
}

const inList = (column: string, values: readonly string[]) =>
	`${column} IN (${values.map(literal).join(", ")})`;

/** The scope's predicates; `groups` false where a table's rows are a campaign's (search terms). */
function scopeWhere(scope: AdScope, groups = true): string[] {
	return [
		...(scope.platform ? [`platform = ${literal(scope.platform)}`] : []),
		...(scope.campaign_ids && scope.campaign_ids.length > 0
			? [inList("campaign_id", scope.campaign_ids)]
			: []),
		...(groups && scope.ad_group_ids && scope.ad_group_ids.length > 0
			? [inList("ad_group_id", scope.ad_group_ids)]
			: []),
	];
}

const where = (parts: readonly string[]) =>
	parts.length === 0 ? "" : `\nWHERE ${parts.join("\n  AND ")}`;

/** `ad_groups`: each ad group, asset group or ad set, its kind and name. */
export function adGroupsSql(location: string, scope: AdScope): string {
	return `SELECT platform, account_id, campaign_id, ad_group_id, kind, name, status
FROM ${location}${where(scopeWhere(scope))}
ORDER BY platform, campaign_id, ad_group_id
LIMIT ${AD_ROWS_READ}`;
}

/** `ad_campaigns`: each campaign's channel (`SEARCH`, `PERFORMANCE_MAX`) and name. */
export function adCampaignsSql(location: string, scope: AdScope): string {
	return `SELECT platform, campaign_id, name, channel, status
FROM ${location}${where(scopeWhere(scope, false))}
ORDER BY platform, campaign_id
LIMIT ${AD_ROWS_READ}`;
}

/** `ad_assets`: each distinct text a group's ads say, by field, and in how many ads. */
export function adTextSql(location: string, scope: AdScope): string {
	return `SELECT platform, campaign_id, ad_group_id, field, text, CAST(count(*) AS DOUBLE) AS ads
FROM ${location}${where([
		...scopeWhere(scope),
		"field IN ('headline', 'description', 'primary_text', 'final_url')",
		"text IS NOT NULL",
	])}
GROUP BY platform, campaign_id, ad_group_id, field, text
ORDER BY platform, campaign_id, ad_group_id, field, ads DESC, text
LIMIT ${AD_ROWS_READ}`;
}

/** `ad_keywords`: each keyword (or OpenAI's context hint) with Google's ratings of it. */
export function adKeywordsSql(location: string, scope: AdScope): string {
	return `SELECT platform, campaign_id, ad_group_id, text, match_type, status, quality_score,
    ad_relevance, landing_page_experience, expected_ctr
FROM ${location}${where([...scopeWhere(scope), "text IS NOT NULL"])}
ORDER BY platform, campaign_id, ad_group_id, text
LIMIT ${AD_ROWS_READ}`;
}

/**
 * `ad_search_terms` over the days, by campaign, ad group and term, the most
 * clicked first: Performance Max's are its campaign's (no ad group), so the
 * scope keeps to campaigns alone.
 */
export function adSearchTermsSql(
	location: string,
	scope: AdScope,
	from: string,
	to: string,
): string {
	return `SELECT platform, campaign_id, ad_group_id, search_term,
    CAST(sum(impressions) AS DOUBLE) AS impressions, CAST(sum(clicks) AS DOUBLE) AS clicks,
    CAST(sum(cost) AS DOUBLE) AS cost, CAST(sum(conversions) AS DOUBLE) AS conversions
FROM ${location}${where([
		...scopeWhere(scope, false),
		`date >= ${literal(from)}`,
		`date <= ${literal(to)}`,
		"search_term IS NOT NULL",
	])}
GROUP BY platform, campaign_id, ad_group_id, search_term
ORDER BY clicks DESC, impressions DESC, platform, campaign_id, ad_group_id, search_term
LIMIT ${AD_ROWS_READ}`;
}

export interface UrlExpandedQuery {
	window: TimeWindow;
	/** The routers' flags whose calls to count; every flag's where none. */
	flags?: readonly string[];
}

/**
 * Each router call that says its ad-tagged visit landed off the router's
 * pages, by the flag, the ad its page names and the path it landed on:
 * `calls` weighted by sampling, each event once however often stored,
 * `visitors` distinct ids.
 */
export function urlExpandedQuery(input: UrlExpandedQuery, given: BuildOptions): QueryPlan {
	const window = quantizeWindow(input.window, given);
	const b: Built = built(given);
	const { catalog, lag, dialect } = b;
	const columns = unique([
		"project_id",
		"timestamp",
		"event",
		"event_id",
		"distinct_id",
		"__ingest_ts",
		"sample_interval",
		"properties",
	]);
	const scan: Scan = {
		table: "events",
		columns,
		...windowScanOf(window, lag, b.late),
		names: ["$feature_flag_called"],
	};
	const prop = (key: string) => dialect.jsonText("e.properties", literal(key));
	const code = `coalesce(${prop("$feature_flag_reason_code")}, '')`;
	const reason = `coalesce(${prop("$feature_flag_reason")}, '')`;
	const flags =
		input.flags && input.flags.length > 0
			? `\n      AND coalesce(${prop("$feature_flag")}, '') IN (${input.flags.map(literal).join(", ")})`
			: "";
	const p = (name: string) => param(b, "url", name);
	const sql = `WITH ux AS (
    SELECT e.event_id AS id, e.distinct_id AS who, ${prop("$feature_flag")} AS flag,
        ${prop("$current_url")} AS url, ${weight("e")} AS w
    FROM ${catalog.events} e
    WHERE ${windowSql(window, b, "e.")}
      AND e.event = '$feature_flag_called'
      AND (${code} = 'url_expanded' OR ${reason} = ${literal(URL_EXPANDED_REASON)})${flags}
),
uo AS (
    SELECT id, max(who) AS who, max(flag) AS flag, max(url) AS url, min(w) AS w
    FROM ux
    GROUP BY id
),
ua AS (
    SELECT who, flag, w, ${p(AD_PARAMS.campaign)} AS campaign_id,
        coalesce(${p(AD_PARAMS.ad_group)}, ${p(AD_PARAMS.asset_group)}, ${p(AD_PARAMS.ad_set)}) AS ad_group_id,
        CASE WHEN ${p(AD_PARAMS.ad_group)} IS NOT NULL OR ${p(AD_PARAMS.asset_group)} IS NOT NULL OR ${carries(b, "url", AD_CLICK_IDS.google)} THEN 'google'
            WHEN ${p(AD_PARAMS.ad_set)} IS NOT NULL OR ${carries(b, "url", AD_CLICK_IDS.meta)} THEN 'meta'
            WHEN ${p(AD_PARAMS.ad)} IS NOT NULL OR ${carries(b, "url", AD_CLICK_IDS.openai)} THEN 'openai' END AS platform,
        ${pathSql("url", b)} AS path
    FROM uo
)
SELECT flag, platform, campaign_id, ad_group_id, path,
    CAST(sum(w) AS DOUBLE) AS calls, CAST(count(DISTINCT who) AS DOUBLE) AS visitors
FROM ua
GROUP BY flag, platform, campaign_id, ad_group_id, path
ORDER BY calls DESC, flag, platform, campaign_id, ad_group_id, path`;
	return { sql, reads: scan.columns, tables: ["events"], source: "raw", scans: [scan] };
}

// ---------------------------------------------------------------------------
// A router's arms, and the spend that bought them.

/** The router's arms an ad's session can be in. */
export const AD_ARMS = ["holdout", "routed", "url_expanded", "none"] as const;
export type AdArm = (typeof AD_ARMS)[number];

/** Which ads a route's conditions name: null where a condition names none of that kind. */
export interface RouteAds {
	key: string;
	campaign_ids: readonly string[] | null;
	/** Ad groups, asset groups or ad sets: `ad_group_id` in both reads. */
	group_ids: readonly string[] | null;
	ad_ids: readonly string[] | null;
}

export interface ArmSpend {
	arm: AdArm;
	sessions: number;
	conversions: number;
	revenue: number;
	/** The route's spend times this arm's share of its sessions; null where no spend was read. */
	cost: number | null;
	cost_per_conversion: number | null;
	roas: number | null;
}

export interface RouteSpend {
	key: string;
	/** The platform's own, over the days, for the ads the route names. */
	spend: { cost: number; clicks: number; impressions: number; currency: string | null } | null;
	arms: ArmSpend[];
	/** Why no spend is joined, where none is. */
	note?: string;
}

const num = (value: unknown) => {
	const n = typeof value === "number" ? value : Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
};
const str = (value: unknown) =>
	value === null || value === undefined || value === "" ? null : String(value);
const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

/** Whether a row is of the ads a route names: every kind it names holds. */
function ofRoute(route: RouteAds, row: Record<string, unknown>, withAds: boolean): boolean {
	const has = (values: readonly string[] | null, value: unknown) =>
		values === null || (str(value) !== null && values.includes(String(value)));
	return (
		has(route.campaign_ids, row.campaign_id) &&
		has(route.group_ids, row.ad_group_id) &&
		(!withAds || has(route.ad_ids, row.ad_id))
	);
}

function armsOf(
	sessions: ReadonlyArray<Record<string, unknown>>,
	spend: { cost: number } | null,
): ArmSpend[] {
	const by = new Map<AdArm, { sessions: number; conversions: number; revenue: number }>(
		AD_ARMS.map((arm) => [arm, { sessions: 0, conversions: 0, revenue: 0 }]),
	);
	for (const row of sessions) {
		const arm = (AD_ARMS as readonly string[]).includes(String(row.arm))
			? (row.arm as AdArm)
			: "none";
		const one = by.get(arm) as { sessions: number; conversions: number; revenue: number };
		one.sessions += num(row.sessions);
		one.conversions += num(row.conversions);
		one.revenue += num(row.revenue);
	}
	const all = [...by.values()].reduce((sum, one) => sum + one.sessions, 0);
	return AD_ARMS.map((arm) => {
		const one = by.get(arm) as { sessions: number; conversions: number; revenue: number };
		const cost = spend === null || all === 0 ? null : round((spend.cost * one.sessions) / all, 6);
		return {
			arm,
			sessions: one.sessions,
			conversions: one.conversions,
			revenue: round(one.revenue, 6),
			cost,
			cost_per_conversion:
				cost !== null && one.conversions > 0 ? round(cost / one.conversions, 4) : null,
			roas: cost !== null && cost > 0 ? round(one.revenue / cost, 4) : null,
		};
	});
}

/**
 * Each route's arms (and the routes' pooled, `key` `*`) beside the spend of
 * the ads it names: sessions, conversions and revenue as Plovent saw them,
 * and the spend each arm's share of the route's sessions bought. A route
 * naming ads alone (OpenAI's `plv_ad`) has no spend joined: `ad_metrics` is
 * read by ad group. The pooled are the routes with spend, where any has it,
 * those without left out and named, so its cost and its revenue are of the
 * same sessions. Spend in two currencies is never added: such a route, and
 * the pooled where its routes' ads are billed in more than one, has none
 * joined, and its `note` names them.
 */
export function joinArmSpend(
	sessions: ReadonlyArray<Record<string, unknown>>,
	spend: ReadonlyArray<Record<string, unknown>> | null,
	routes: readonly RouteAds[],
): RouteSpend[] {
	// A route's ads' spend, or the currencies it is billed in where they are two or more: amounts
	// of different currencies are never added, so such a route has no spend joined, and says so.
	const spendOf = (
		keep: (row: Record<string, unknown>) => boolean,
	): { spend: RouteSpend["spend"]; mixed: string | null } => {
		if (spend === null) return { spend: null, mixed: null };
		const rows = spend.filter(keep);
		// A row whose currency was never read is its account's, which the others of it say.
		const currencies = unique(
			rows.map((row) => str(row.currency)).filter((one) => one !== null),
		).sort();
		if (currencies.length > 1) {
			return {
				spend: null,
				mixed: `its ads are billed in more than one currency (${currencies.join(", ")}), which are not added: no spend is joined`,
			};
		}
		return {
			spend: {
				cost: round(
					rows.reduce((sum, row) => sum + num(row.cost), 0),
					6,
				),
				clicks: rows.reduce((sum, row) => sum + num(row.clicks), 0),
				impressions: rows.reduce((sum, row) => sum + num(row.impressions), 0),
				currency: currencies[0] ?? null,
			},
			mixed: null,
		};
	};
	const named = (route: RouteAds) => route.campaign_ids !== null || route.group_ids !== null;
	const out = routes.map((route): RouteSpend => {
		const own = sessions.filter((row) => ofRoute(route, row, true));
		const bought = named(route) ? spendOf((row) => ofRoute(route, row, false)) : null;
		return {
			key: route.key,
			spend: bought?.spend ?? null,
			arms: armsOf(own, bought?.spend ?? null),
			...(named(route)
				? spend === null
					? { note: "no spend read: `ad_metrics` is not made, or the account is not connected" }
					: bought?.mixed
						? { note: bought.mixed }
						: {}
				: { note: "the route names no campaign or ad group, which spend is read by" }),
		};
	});
	// Pooled over the routes whose spend is read, where any is: their sessions alone, so its
	// revenue and its cost are of the same visits; else every route's sessions, with no spend.
	const spent = routes.filter(named);
	const pooled = spent.length > 0 ? spent : routes;
	const pooledSpend =
		spent.length > 0 ? spendOf((row) => spent.some((route) => ofRoute(route, row, false))) : null;
	const left = routes.filter((route) => !pooled.includes(route)).map((route) => route.key);
	const notes = [
		...(pooledSpend?.mixed
			? [pooledSpend.mixed.replace("its ads are", "the routes' ads are")]
			: []),
		...(left.length > 0
			? [
					`the routes naming no campaign or ad group are left out, as their spend is not read: ${left.join(", ")}`,
				]
			: []),
	];
	return [
		{
			key: "*",
			spend: pooledSpend?.spend ?? null,
			arms: armsOf(
				sessions.filter((row) => pooled.some((route) => ofRoute(route, row, true))),
				pooledSpend?.spend ?? null,
			),
			...(notes.length > 0 ? { note: notes.join("; ") } : {}),
		},
		...out,
	];
}
