/**
 * Bing performance (API.md §5.72): Bing Webmaster Tools' impressions,
 * clicks, CTR and average position, read from `bing_query_stats` and
 * `bing_page_stats`, which its weekly read writes, by query, page or day,
 * for one site over a run of days. The rows are of pages and queries, never
 * of a visitor: nothing here joins one to a person, a session or an event.
 *
 * - **Position is Bing's own average** of an impression's position
 *   (`avg_impression_position`), as Bing sends it; over several days it is
 *   weighted by each day's impressions, never a plain average, a row with
 *   no position left out of the weighing.
 * - **Bing lists its top queries and pages** only, updated weekly: totals
 *   are the sum of the rows Bing gives, not the site's whole.
 */

import { literal } from "./dialect.ts";

/** What a Bing performance answer is broken down by. */
export const BING_DIMENSIONS = ["query", "page", "date"] as const;
export type BingDimension = (typeof BING_DIMENSIONS)[number];

/** One site over a run of days, inclusive, `YYYY-MM-DD`. */
export interface BingScope {
	site: string;
	from: string;
	to: string;
}

/** A breakdown's rows: a query's or a page's, kept to a term. */
export interface BingRowsAsk extends BingScope {
	/** `query` in `bing_query_stats`, `page` in `bing_page_stats`. */
	column: "query" | "page";
	/** Only the rows whose value holds this, any case. */
	search?: string;
	/** The most rows, by clicks then impressions. */
	limit: number;
}

const scopeSql = (scope: BingScope) =>
	`site_url = ${literal(scope.site)} AND date >= ${literal(scope.from)} AND date <= ${literal(scope.to)}`;

/** Clicks, impressions, and position times impressions over the impressions that have a position. */
const SUMS = `CAST(sum(clicks) AS DOUBLE) AS clicks, CAST(sum(impressions) AS DOUBLE) AS impressions,
    CAST(sum(CASE WHEN avg_impression_position IS NULL THEN 0 ELSE avg_impression_position * impressions END) AS DOUBLE) AS position_weight,
    CAST(sum(CASE WHEN avg_impression_position IS NULL THEN 0 ELSE impressions END) AS DOUBLE) AS positioned`;

/** Each day's sums of a table's rows. */
export function bingDaysSql(location: string, scope: BingScope): string {
	return `SELECT date, ${SUMS}
FROM ${location}
WHERE ${scopeSql(scope)}
GROUP BY date
ORDER BY date`;
}

/** A breakdown's rows: each query's or page's sums, most clicks first, at most `limit`. */
export function bingRowsSql(location: string, ask: BingRowsAsk): string {
	const where = [scopeSql(ask)];
	if (ask.search !== undefined && ask.search !== "")
		where.push(`strpos(lower(${ask.column}), ${literal(ask.search.toLowerCase())}) > 0`);
	return `SELECT ${ask.column} AS key, ${SUMS}
FROM ${location}
WHERE ${where.join("\n  AND ")}
GROUP BY ${ask.column}
ORDER BY clicks DESC, impressions DESC, key
LIMIT ${Math.max(1, Math.floor(ask.limit))}`;
}

/** What a read's row sums, before CTR and position are said. */
export interface BingSums {
	clicks: number;
	impressions: number;
	position_weight: number;
	/** The impressions of the rows that had a position. */
	positioned: number;
}

/** Impressions, clicks, CTR and Bing's average position, as every row and total says them. */
export interface BingMetrics {
	clicks: number;
	impressions: number;
	/** Clicks over impressions, 0 to 1; null with no impression. */
	ctr: number | null;
	/** Bing's average position, weighted by impressions over days; null where Bing gave none. */
	position: number | null;
}

const num = (value: unknown) => {
	const n = typeof value === "number" ? value : Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
};

/** A row's sums, read as numbers whatever type the engine answered them in. */
export const bingSumsOf = (row: Record<string, unknown>): BingSums => ({
	clicks: num(row.clicks),
	impressions: num(row.impressions),
	position_weight: num(row.position_weight),
	positioned: num(row.positioned),
});

/** Sums added: what a run of days or of rows totals to. */
export const addBingSums = (rows: readonly BingSums[]): BingSums =>
	rows.reduce(
		(sum, row) => ({
			clicks: sum.clicks + row.clicks,
			impressions: sum.impressions + row.impressions,
			position_weight: sum.position_weight + row.position_weight,
			positioned: sum.positioned + row.positioned,
		}),
		{ clicks: 0, impressions: 0, position_weight: 0, positioned: 0 },
	);

/** Sums said as metrics: CTR clicks over impressions, position weighted by impressions. */
export function bingMetricsOf(sums: BingSums): BingMetrics {
	return {
		clicks: sums.clicks,
		impressions: sums.impressions,
		ctr: sums.impressions > 0 ? sums.clicks / sums.impressions : null,
		position: sums.positioned > 0 ? sums.position_weight / sums.positioned : null,
	};
}
