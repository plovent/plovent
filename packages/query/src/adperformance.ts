/**
 * Ads against what their visits did (API.md §5.64, feeding
 * §5.66's match report and return on ad spend): each session begun in the
 * window that an ad sent, attributed by its first view's URL, and whether
 * it reached the goal and with what revenue; and each ad group's spend, as
 * the platforms reported it into `ad_metrics`; joined by platform,
 * campaign and ad group.
 *
 * **Attribution** reads the entry URL's own query, as the ad put it there:
 * Plovent's tracking suffix (`plv_c` the campaign, `plv_ag` Google's ad
 * group, `plv_asg` its Performance Max asset group, `plv_as` Meta's ad set,
 * `plv_ad` the ad) and the platforms' click ids, which say the platform
 * where no suffix does (`gclid`, `gbraid` and `wbraid` Google's, `fbclid`
 * Meta's, `oppref` OpenAI's). A session no ad sent is not read. A click id
 * masked to `<masked>` still says its platform. The platform where the
 * suffix says none: Google's for `plv_ag` or `plv_asg`, Meta's for
 * `plv_as`, OpenAI's for a bare `plv_ad`.
 *
 * **Conversions**: a session converted where it held the goal's event, each
 * event once however often it was stored, weighted by its sampling as every
 * question here is; revenue the goal's events' `revenue` property, summed.
 * Only `$pageview`, `$screen` and the goal's event are read, by name; a
 * session counts where a view of it does.
 *
 * **Spend** is `ad_metrics`' own rows, summed by the same keys over the
 * days of the window: a platform's day is its account's, so a window's
 * edges can differ from the sessions' by the account's offset from UTC.
 */

import { literal } from "./dialect.ts";
import { type Built, built, unique, weight, windowScanOf, windowSql } from "./common.ts";
import { quantizeWindow } from "./catalog.ts";
import { propertyNumber } from "./filters.ts";
import { sessionIdSql, sessionsCtes, sessionsWindow } from "./sessions.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

export interface AdSessionsQuery {
	window: TimeWindow;
	goal: { event: string } | null;
	/**
	 * A router's flag (API.md §5.66): each session's arm by the router's
	 * `$feature_flag_called` in it, an `arm` column grouped by. `holdout`
	 * where the router held the visitor (its control), `routed` where a route
	 * showed its variant, `url_expanded` where the ad landed off its pages,
	 * `none` where no route decided (not enrolled, a bot, cookieless).
	 */
	router?: { flag: string };
}

/** What `$feature_flag_reason` says of a router's routed or held call, and of one landed off its pages. */
export const ROUTER_REASONS = ["Routed by a router", "Held in the router's holdout"] as const;
export const URL_EXPANDED_REASON = "Tagged by an ad, landed off the router's pages";

/** Plovent's tracking suffix's parameters, by what they name. */
export const AD_PARAMS = {
	campaign: "plv_c",
	ad_group: "plv_ag",
	asset_group: "plv_asg",
	ad_set: "plv_as",
	ad: "plv_ad",
} as const;

/** The click ids that say a platform, by platform. */
export const AD_CLICK_IDS = {
	google: ["gclid", "gbraid", "wbraid"],
	meta: ["fbclid"],
	openai: ["oppref"],
} as const;

/** A URL query parameter's value, as SQL: null where the URL has none. */
export function param(b: Built, url: string, name: string): string {
	const has = b.dialect.regex(url, literal(`[?&]${name}=[^&#]`));
	return `CASE WHEN ${has} THEN regexp_replace(${url}, ${literal(`^.*?[?&]${name}=([^&#]*).*$`)}, '\\1') END`;
}

/** Whether the URL carries any of these parameters, as SQL. */
export function carries(b: Built, url: string, names: readonly string[]): string {
	return b.dialect.regex(url, literal(`[?&](${names.join("|")})=`));
}

/** Each session an ad sent, begun in the window, with its goal's conversions and revenue: one row a platform, campaign, ad group and ad. */
export function adSessionsQuery(input: AdSessionsQuery, given: BuildOptions): QueryPlan {
	const query: AdSessionsQuery = { ...input, window: quantizeWindow(input.window, given) };
	const b: Built = built(given);
	const { catalog, dialect, lag } = b;
	const read = sessionsWindow(query.window);
	const goal = query.goal?.event ?? null;
	const router = query.router?.flag ?? null;
	const names = unique([
		"$pageview",
		"$screen",
		...(goal ? [goal] : []),
		...(router ? ["$feature_flag_called"] : []),
	]);
	const columns = unique([
		"project_id",
		"timestamp",
		"event",
		"event_id",
		"session_id",
		"__ingest_ts",
		"sample_interval",
		"properties",
	]);
	const eventsScan: Scan = { table: "events", columns, ...windowScanOf(read, lag, b.late), names };
	const sessions = sessionsCtes(query.window, b, { weighted: true });
	const iso = (at: Date) => `TIMESTAMP '${at.toISOString().replace("T", " ").replace("Z", "")}'`;
	const url = "entry_url";
	const p = (name: string) => param(b, url, name);
	const revenue = goal
		? `CASE WHEN e.event = ${literal(goal)} THEN ${propertyNumber({ type: "event", key: "revenue" }, { dialect, events: "e." })} END`
		: "CAST(NULL AS DOUBLE)";
	const ctes = [
		...sessions.ctes,
		`aid AS (
    SELECT sid, ${p(AD_PARAMS.campaign)} AS c, ${p(AD_PARAMS.ad_group)} AS ag, ${p(AD_PARAMS.asset_group)} AS asg,
        ${p(AD_PARAMS.ad_set)} AS aset, ${p(AD_PARAMS.ad)} AS ad,
        CASE WHEN ${carries(b, url, AD_CLICK_IDS.google)} THEN 1 ELSE 0 END AS kg,
        CASE WHEN ${carries(b, url, AD_CLICK_IDS.meta)} THEN 1 ELSE 0 END AS km,
        CASE WHEN ${carries(b, url, AD_CLICK_IDS.openai)} THEN 1 ELSE 0 END AS ko
    FROM sessions
    WHERE start_ts >= ${iso(query.window.from)} AND start_ts < ${iso(query.window.to)} AND entry_url IS NOT NULL
)`,
		`aat AS (
    SELECT sid,
        CASE WHEN ag IS NOT NULL OR asg IS NOT NULL OR kg = 1 THEN 'google'
            WHEN aset IS NOT NULL OR km = 1 THEN 'meta'
            WHEN ko = 1 OR ad IS NOT NULL THEN 'openai' END AS platform,
        c AS campaign_id, coalesce(ag, asg, aset) AS ad_group_id, ad AS ad_id
    FROM aid
    WHERE c IS NOT NULL OR ag IS NOT NULL OR asg IS NOT NULL OR aset IS NOT NULL OR ad IS NOT NULL
        OR kg = 1 OR km = 1 OR ko = 1
)`,
		`aev AS (
    SELECT lower(e.session_id) AS sid, e.event_id AS id,
        CASE WHEN ${goal ? `e.event = ${literal(goal)}` : "FALSE"} THEN 1 ELSE 0 END AS goal,
        CASE WHEN e.event IN ('$pageview', '$screen') THEN 1 ELSE 0 END AS viewed,
        ${revenue} AS revenue,
        ${router ? armSql(b, router) : "0"} AS arm,
        ${weight("e")} AS w
    FROM ${catalog.events} e
    JOIN aat s ON s.sid = lower(e.session_id)
    WHERE ${windowSql(read, b, "e.")}
      AND ${sessionIdSql("e.session_id", b)}
      AND e.event IN (${names.map(literal).join(", ")})
)`,
		// Each event once, however often it was stored.
		`aon AS (
    SELECT sid, id, max(goal) AS goal, max(viewed) AS viewed, max(revenue) AS revenue, max(arm) AS arm, min(w) AS w
    FROM aev
    GROUP BY sid, id
)`,
		`asa AS (
    SELECT sid, min(w) AS w, max(goal) AS converted, max(arm) AS arm,
        sum(CASE WHEN goal = 1 THEN coalesce(revenue, 0) * w ELSE 0 END) AS revenue
    FROM aon
    GROUP BY sid
    HAVING max(viewed) = 1
)`,
	];
	const arm = router
		? `CASE a.arm WHEN 1 THEN 'holdout' WHEN 2 THEN 'routed' WHEN 3 THEN 'url_expanded' ELSE 'none' END`
		: null;
	const sql = `WITH ${ctes.join(",\n")}
SELECT s.platform AS platform, s.campaign_id AS campaign_id, s.ad_group_id AS ad_group_id, s.ad_id AS ad_id,${arm ? `\n    ${arm} AS arm,` : ""}
    CAST(sum(a.w) AS DOUBLE) AS sessions, CAST(sum(a.converted * a.w) AS DOUBLE) AS conversions,
    CAST(sum(a.revenue) AS DOUBLE) AS revenue
FROM aat s
JOIN asa a ON a.sid = s.sid
GROUP BY s.platform, s.campaign_id, s.ad_group_id, s.ad_id${arm ? `, ${arm}` : ""}
ORDER BY platform, campaign_id, ad_group_id, ad_id${arm ? ", arm" : ""}`;
	const all = [eventsScan, sessions.scan];
	return {
		sql,
		reads: unique([...eventsScan.columns, ...sessions.scan.columns]),
		tables: unique(all.map((scan) => scan.table)),
		source: "raw",
		scans: all,
	};
}

/**
 * A router's call's arm, as SQL over `e`: 3 landed off its pages, 1 held
 * (its control), 2 routed, 0 any other call or event; a session's the
 * largest of its events', so one landed off the pages is said so.
 */
function armSql(b: Built, flag: string): string {
	const prop = (key: string) => `coalesce(${b.dialect.jsonText("e.properties", literal(key))}, '')`;
	const code = prop("$feature_flag_reason_code");
	const reason = prop("$feature_flag_reason");
	const variant = `coalesce(nullif(${prop("$feature_flag_variant")}, ''), ${prop("$feature_flag_response")})`;
	const expanded = `(${code} = 'url_expanded' OR ${reason} = ${literal(URL_EXPANDED_REASON)})`;
	const decided = `(${code} = 'router' OR ${reason} IN (${ROUTER_REASONS.map(literal).join(", ")}))`;
	return `CASE WHEN e.event = '$feature_flag_called' AND ${prop("$feature_flag")} = ${literal(flag)} THEN
            CASE WHEN ${expanded} THEN 3 WHEN ${decided} AND ${variant} = 'control' THEN 1 WHEN ${decided} THEN 2 ELSE 0 END
        ELSE 0 END`;
}

/** `ad_metrics`' spend over the days, by platform, campaign and ad group: SQL over its location. */
export function adSpendSql(location: string, from: string, to: string): string {
	return `SELECT platform, campaign_id, ad_group_id, max(currency) AS currency,
    CAST(sum(impressions) AS DOUBLE) AS impressions, CAST(sum(clicks) AS DOUBLE) AS clicks,
    CAST(sum(cost) AS DOUBLE) AS cost, CAST(sum(conversions) AS DOUBLE) AS platform_conversions,
    CAST(sum(conversions_value) AS DOUBLE) AS platform_conversions_value
FROM ${location}
WHERE date >= ${literal(from)} AND date <= ${literal(to)}
GROUP BY platform, campaign_id, ad_group_id
ORDER BY platform, campaign_id, ad_group_id`;
}

/** What a level of the report keys its rows by. */
export type AdLevel = "campaign" | "ad_group";

export interface AdPerformanceRow {
	platform: string | null;
	campaign_id: string | null;
	ad_group_id: string | null;
	currency: string | null;
	impressions: number;
	clicks: number;
	cost: number;
	/** What the platform counted. */
	platform_conversions: number;
	platform_conversions_value: number;
	/** Sessions the ads sent, as Plovent saw them. */
	sessions: number;
	/** Of them, those that reached the goal. */
	conversions: number;
	revenue: number;
	/** Cost over Plovent's conversions; null with none. */
	cost_per_conversion: number | null;
	/** Plovent's revenue over cost; null with no cost. */
	roas: number | null;
	/** Plovent's sessions over the platform's clicks; null with no clicks. */
	sessions_per_click: number | null;
}

const num = (value: unknown) => {
	const n = typeof value === "number" ? value : Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
};
const str = (value: unknown) =>
	value === null || value === undefined || value === "" ? null : String(value);
const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

/**
 * Spend and sessions joined by platform, campaign and, at the ad group
 * level, ad group: every key either side has, so an ad group that spent and
 * sent no session shows, and sessions whose ad group no read knows show.
 */
export function joinAdPerformance(
	sessions: ReadonlyArray<Record<string, unknown>>,
	spend: ReadonlyArray<Record<string, unknown>>,
	level: AdLevel,
): AdPerformanceRow[] {
	const rows = new Map<string, AdPerformanceRow>();
	const keyOf = (row: Record<string, unknown>) => {
		const platform = str(row.platform);
		const campaign = str(row.campaign_id);
		const group = level === "ad_group" ? str(row.ad_group_id) : null;
		return { key: JSON.stringify([platform, campaign, group]), platform, campaign, group };
	};
	const rowOf = (row: Record<string, unknown>) => {
		const { key, platform, campaign, group } = keyOf(row);
		let out = rows.get(key);
		if (!out) {
			out = {
				platform,
				campaign_id: campaign,
				ad_group_id: group,
				currency: null,
				impressions: 0,
				clicks: 0,
				cost: 0,
				platform_conversions: 0,
				platform_conversions_value: 0,
				sessions: 0,
				conversions: 0,
				revenue: 0,
				cost_per_conversion: null,
				roas: null,
				sessions_per_click: null,
			};
			rows.set(key, out);
		}
		return out;
	};
	for (const row of spend) {
		const out = rowOf(row);
		out.currency = out.currency ?? str(row.currency);
		out.impressions += num(row.impressions);
		out.clicks += num(row.clicks);
		out.cost += num(row.cost);
		out.platform_conversions += num(row.platform_conversions);
		out.platform_conversions_value += num(row.platform_conversions_value);
	}
	for (const row of sessions) {
		const out = rowOf(row);
		out.sessions += num(row.sessions);
		out.conversions += num(row.conversions);
		out.revenue += num(row.revenue);
	}
	return [...rows.values()]
		.map((row) => ({
			...row,
			cost: round(row.cost, 6),
			revenue: round(row.revenue, 6),
			cost_per_conversion: row.conversions > 0 ? round(row.cost / row.conversions, 4) : null,
			roas: row.cost > 0 ? round(row.revenue / row.cost, 4) : null,
			sessions_per_click: row.clicks > 0 ? round(row.sessions / row.clicks, 4) : null,
		}))
		.sort(
			(a, b) =>
				b.cost - a.cost ||
				b.sessions - a.sessions ||
				JSON.stringify([a.platform, a.campaign_id, a.ad_group_id]).localeCompare(
					JSON.stringify([b.platform, b.campaign_id, b.ad_group_id]),
				),
		);
}
