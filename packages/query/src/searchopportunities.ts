/**
 * Search findings (`search_opportunities`, API.md §5.72): what in a
 * property's Search Console figures is worth a page's owner acting on, read
 * from the `search_analytics_*` tables its daily read writes. Of pages and
 * queries, never of a visitor.
 *
 * - **Low CTR on page one**: a query and page seen often over the last seven
 *   days read, ranking well, and rarely clicked: its title and description
 *   may not answer the search. PostHog's search opportunity signal, its
 *   thresholds as they are, summed over seven days where PostHog takes one.
 * - **Striking distance**: a query and page ranking between 5 and 20 over
 *   the last 28 days, seen often enough to be worth the work: strengthening
 *   the page could move it up. PostHog's marketing recommendation's rule.
 * - **Falling page**: a page whose clicks over the last 28 days fell by a
 *   fifth or more against the 28 before, from enough clicks to mean it.
 *
 * Position is weighted by impressions throughout, as every search read
 * weighs it: a threshold on it is a threshold on `sum(position *
 * impressions)` against `sum(impressions)`.
 */

import { literal } from "./dialect.ts";
import type { SearchScope } from "./searchperformance.ts";

/**
 * Each rule's days and thresholds. Read in PostHog's source at 91bf421c
 * (2026-12-09, MIT) where it names one.
 */
export const SEARCH_OPPORTUNITY_RULES = {
	low_ctr: {
		/** Days read, ending on the last read: PostHog's `GSC_LOOKBACK_DAYS`. */
		days: 7,
		/** PostHog's `GSC_MIN_IMPRESSIONS` (`google_search_console_opportunities.py`), over the days rather than one. */
		minImpressions: 100,
		/** Clicks over impressions below this: PostHog's `GSC_MAX_CTR`. */
		maxCtr: 0.02,
		/** The first two pages of results: PostHog's `GSC_MAX_POSITION`. */
		maxPosition: 20,
	},
	striking_distance: {
		/** A month, as PostHog's rule counts impressions a month. */
		days: 28,
		/** PostHog's `STRIKING_MIN_MONTHLY_IMPRESSIONS` (`marketing_recommendations.py`). */
		minImpressions: 100,
		/** PostHog's `_in_striking_distance`: past the top four, within the first two pages. */
		minPosition: 5,
		maxPosition: 20,
	},
	falling_page: {
		/** Each period's days: the last 28 read against the 28 before. */
		days: 28,
		/** Clicks the page had before: fewer, and a fall of a fifth is a handful of clicks. Set here; PostHog has no such rule. */
		minClicksBefore: 100,
		/** The least fall said, a share of the clicks before. Set here. */
		minFall: 0.2,
	},
} as const;

export type SearchOpportunityType = keyof typeof SEARCH_OPPORTUNITY_RULES;

/** The most findings an answer holds: the busiest first. */
export const SEARCH_OPPORTUNITIES_MAX = 20;

const scopeSql = (scope: SearchScope) =>
	`property = ${literal(scope.property)} AND search_type = ${literal(scope.searchType)} AND date >= ${literal(scope.from)} AND date <= ${literal(scope.to)}`;

const SUMS = `CAST(sum(clicks) AS DOUBLE) AS clicks, CAST(sum(impressions) AS DOUBLE) AS impressions,
    CAST(sum(position * impressions) AS DOUBLE) AS position_weight`;

const limitOf = (limit: number) => Math.max(1, Math.floor(limit));

/**
 * Query and page pairs of `by_query_page` with low CTR on the first pages
 * over the scope (the last seven days read), most impressions first.
 */
export function lowCtrSql(location: string, scope: SearchScope, limit: number): string {
	const rule = SEARCH_OPPORTUNITY_RULES.low_ctr;
	return `SELECT query, page, ${SUMS}
FROM ${location}
WHERE ${scopeSql(scope)}
GROUP BY query, page
HAVING sum(impressions) >= ${rule.minImpressions}
  AND sum(clicks) < ${rule.maxCtr} * sum(impressions)
  AND sum(position * impressions) <= ${rule.maxPosition} * sum(impressions)
ORDER BY impressions DESC, clicks DESC, query, page
LIMIT ${limitOf(limit)}`;
}

/**
 * Query and page pairs of `by_query_page` in striking distance over the
 * scope (the last 28 days read), most impressions first.
 */
export function strikingDistanceSql(location: string, scope: SearchScope, limit: number): string {
	const rule = SEARCH_OPPORTUNITY_RULES.striking_distance;
	return `SELECT query, page, ${SUMS}
FROM ${location}
WHERE ${scopeSql(scope)}
GROUP BY query, page
HAVING sum(impressions) >= ${rule.minImpressions}
  AND sum(position * impressions) >= ${rule.minPosition} * sum(impressions)
  AND sum(position * impressions) <= ${rule.maxPosition} * sum(impressions)
ORDER BY impressions DESC, clicks DESC, query, page
LIMIT ${limitOf(limit)}`;
}

/**
 * Pages of `by_page` whose clicks over the scope fell against the days
 * before it (`previousFrom` to the day before the scope's first), most
 * impressions now first; each with both periods' sums.
 */
export function fallingPagesSql(
	location: string,
	scope: SearchScope,
	previousFrom: string,
	limit: number,
): string {
	const rule = SEARCH_OPPORTUNITY_RULES.falling_page;
	const now = `date >= ${literal(scope.from)}`;
	const sum = (column: string, when: string) =>
		`CAST(sum(CASE WHEN ${when} THEN ${column} ELSE 0 END) AS DOUBLE)`;
	return `SELECT page, ${sum("clicks", now)} AS clicks, ${sum("impressions", now)} AS impressions,
    ${sum("position * impressions", now)} AS position_weight,
    ${sum("clicks", `NOT (${now})`)} AS previous_clicks, ${sum("impressions", `NOT (${now})`)} AS previous_impressions,
    ${sum("position * impressions", `NOT (${now})`)} AS previous_position_weight
FROM ${location}
WHERE ${scopeSql({ ...scope, from: previousFrom })}
GROUP BY page
HAVING ${sum("clicks", `NOT (${now})`)} >= ${rule.minClicksBefore}
  AND ${sum("clicks", now)} <= ${1 - rule.minFall} * ${sum("clicks", `NOT (${now})`)}
ORDER BY impressions DESC, previous_clicks DESC, page
LIMIT ${limitOf(limit)}`;
}
