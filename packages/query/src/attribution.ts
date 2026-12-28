/**
 * Conversions credited to the visits that led to them (`attribution`,
 * API.md §5.70): for a goal's events in the window, which channels, sources
 * or campaigns the same person arrived by in the days before, under five
 * models side by side.
 *
 * The rules are PostHog's marketing analytics' attribution table's
 * (`products/marketing_analytics/backend/hogql_queries/attribution_base.py`,
 * `attribution_weights.py` and `attribution_table_query_runner.py` at
 * 91bf421c, 2026-12-09), written for an engine without array lambdas:
 *
 * - **A touch is a session**, of any source: direct, organic and referral
 *   visits are touches as tagged ones are. A session is the page and screen
 *   views sharing one `$session_id`, and its time is its first view's. Its
 *   breakdown value is its entry's, read as `sessions.ts` reads one, and its
 *   channel type is the same definition (`channelStages`).
 * - **A touch earns credit for a conversion** of the same person, resolved
 *   through `person_overrides`, when it began no later than the conversion
 *   and no earlier than the lookback before it, both ends counted.
 * - **Exclusions come before credit**: a session left out (direct traffic,
 *   or one that names nothing) is no touch, so the touches that remain share
 *   the whole conversion.
 * - **Each model's weights sum to 1 a conversion**: all to the first touch,
 *   all to the last, an equal share each (`linear`), a share halving every
 *   quarter of the lookback before the conversion and never faster than
 *   daily (`time_decay`), or 40% to the first, 40% to the last and 20%
 *   among those between (`position_based`).
 * - **Nothing is dropped**: a conversion with no touch is counted as
 *   unattributed, and one of no one (an event kept on its own before
 *   consent) as unlinked.
 * - **A Google organic landing** (`google_organic_landing`, API.md §5.72's
 *   landing conversions) is the host and path a session entered on, its
 *   query string and fragment cut, where its channel type is `Organic
 *   Search`, its referrer one of Google's and it carries no Microsoft Ads
 *   click (`msclkid`), as PostHog's search report credits one
 *   (`search_conversion_query_runner.py` at 91bf421c). Every other session
 *   names nothing and is still a touch, so it keeps its share of credit: a
 *   landing page is credited what Google's organic visits to it earned, and
 *   never a search query, which no referrer carries.
 *
 * Where it differs from PostHog: a touch's time is its first page or screen
 * view, where PostHog's is its first event of any kind; touches that tie on
 * time are ordered by session id, so exactly one is first and one last,
 * where PostHog gives every tied touch the end's share and renormalizes; and
 * each conversion keeps its own most recent 500 touches, where PostHog keeps
 * a person's most recent 500 for all their conversions.
 *
 * One read of the views over the window and the lookback before it, and two
 * of the conversions over the window: R2 SQL evaluates a CTE once for every
 * reference to it, so the sessions are joined to the conversions once, and
 * every figure of a row is taken from that one join.
 */

import { carries, param } from "./adperformance.ts";
import { quantizeWindow } from "./catalog.ts";
import { channelStages } from "./channels.ts";
import {
	type Built,
	built,
	overridesCte,
	overridesSince,
	PERSON,
	personJoins,
	personsNowCte,
	sideScans,
	unique,
	weight,
	windowScanOf,
	windowSql,
} from "./common.ts";
import { literal } from "./dialect.ts";
import {
	CohortJoins,
	filterColumns,
	type FilterNode,
	filterProperties,
	filterSql,
	propertyColumns,
	propertyText,
	type RowContext,
} from "./filters.ts";
import { groupAliases, groupJoins, groupScans, groupTypesOf } from "./groups.ts";
import { domainSql, pathSql, sessionIdSql } from "./sessions.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";
import { firstWeight, type WebGoal } from "./web.ts";

/** The models answered, in PostHog's `MODEL_ORDER`. */
export const ATTRIBUTION_MODELS = [
	"first_touch",
	"last_touch",
	"linear",
	"time_decay",
	"position_based",
] as const;

export type AttributionModel = (typeof ATTRIBUTION_MODELS)[number];

/** What a touch is broken down by: a session's entry, as `sessions.ts` names it. */
export const ATTRIBUTION_BREAKDOWNS = [
	"channel_type",
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"referring_domain",
	"entry_pathname",
	"link",
	"google_organic_landing",
] as const;

/**
 * The referring domains a Google organic session came from: Google's own,
 * any country's (`www.google.com`, `google.co.uk`), as PostHog's search
 * report tells one (`search_conversion_query_runner.py` at 91bf421c).
 */
export const GOOGLE_DOMAIN = "(^|\\.)google\\.[a-z.]+$";

/**
 * The landing page an address is, as `google_organic_landing` names one:
 * its host in lower case and its path, the scheme, any user and port, the
 * query string and fragment cut, the bare host's path `/`. What
 * `domainSql` and `pathSql` read of a session's entry, so Search Console's
 * page `https://Example.com/pricing?x=1` and a visit's
 * `https://example.com/pricing#plans` are both `example.com/pricing`.
 * Null where the address names no host with a dot.
 */
export function landingKeyOf(url: string): string | null {
	const host = url
		.replace(/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?(?:\/\/)?(?:[^@/?#]*@)?([^:/?#]*)[\s\S]*$/u, "$1")
		.toLowerCase();
	if (!host.includes(".")) return null;
	const path = /^[^/]*\/\//u.test(url)
		? url.replace(/^[^/]*\/\/[^/?#]*([^?#]*)[\s\S]*$/u, "$1")
		: "";
	return `${host}${path === "" ? "/" : path}`;
}

/** The landing address's parameter a campaign link names itself in (`@plovent/api`'s `LINK_PARAM`). */
const LINK_PARAM = "plv_l";

export type AttributionBreakdown = (typeof ATTRIBUTION_BREAKDOWNS)[number];

/** The days a touch may precede its conversion: PostHog's bounds, and its default. */
export const LOOKBACK_DAYS = { min: 1, max: 90, default: 90 } as const;

/** PostHog's `MAX_TOUCHPOINTS_PER_PERSON` and `MAX_CONVERSIONS_PER_PERSON`. */
export const ATTRIBUTION_CAPS = { touches: 500, conversions: 500 } as const;

const DAY_SECONDS = 86_400;

/** PostHog's `TIME_DECAY_HALF_LIFE_DIVISOR`: the half-life is a quarter of the lookback. */
const HALF_LIFE_DIVISOR = 4;

/** The seconds in which time decay's weight halves: a quarter of the lookback, a day at least. */
export function halfLifeSeconds(lookbackDays: number): number {
	return Math.max(Math.floor((lookbackDays * DAY_SECONDS) / HALF_LIFE_DIVISOR), DAY_SECONDS);
}

export interface AttributionQuery {
	/** When the conversions happened. Touches reach `lookback_days` before it. */
	window: TimeWindow;
	/** The conversion: an event, or an action among its filters. */
	goal: WebGoal;
	/** Event, person and cohort filters, of the conversions and of the views alike. */
	filters?: FilterNode;
	person_properties?: "at_event" | "current";
	breakdown: AttributionBreakdown;
	/** Limit the displayed rows, never the touches sharing each conversion. */
	link_keys?: readonly string[];
	/** Whole days, `LOOKBACK_DAYS.min` to `LOOKBACK_DAYS.max`. */
	lookback_days: number;
	/** Every conversion, or each person's earliest in the window alone. */
	conversions: "all" | "first";
	/** The event property summed as a conversion's value; null for none. */
	value_property: string | null;
	/** Sessions whose channel type is Direct are no touches. */
	exclude_direct?: boolean;
	/** Sessions that name nothing for the breakdown are no touches. */
	exclude_unattributed?: boolean;
	order_by: { model: AttributionModel; field: "conversions" | "value" };
	limit: number;
	offset: number;
	/** The most touches a conversion keeps and conversions a person keeps: `ATTRIBUTION_CAPS` unless given. */
	caps?: { touches?: number; conversions?: number };
}

/** Each model's column prefix in the plan's rows. */
const COLUMN: Record<AttributionModel, string> = {
	first_touch: "first",
	last_touch: "last",
	linear: "linear",
	time_decay: "decay",
	position_based: "position",
};

/** Where a breakdown's value is, among a session's columns. */
const DIMENSION: Record<AttributionBreakdown, string> = {
	channel_type: "channel_type",
	utm_source: "entry_utm_source",
	utm_medium: "entry_utm_medium",
	utm_campaign: "entry_utm_campaign",
	utm_term: "entry_utm_term",
	utm_content: "entry_utm_content",
	referring_domain: "entry_referring_domain",
	entry_pathname: "entry_pathname",
	link: "entry_link",
	google_organic_landing: "entry_google_organic",
};

/** The event property a UTM breakdown reads. */
const UTM: Partial<Record<AttributionBreakdown, string>> = {
	utm_source: "utm_source",
	utm_medium: "utm_medium",
	utm_campaign: "utm_campaign",
	utm_term: "utm_term",
	utm_content: "utm_content",
};

/** The plan: one row for the totals and one a breakdown value, `readAttribution` reads them. */
export function attributionQuery(input: AttributionQuery, given: BuildOptions): QueryPlan {
	const query: AttributionQuery = { ...input, window: quantizeWindow(input.window, given) };
	const b: Built = built(given);
	const { catalog, dialect, lag } = b;
	const days = Math.floor(query.lookback_days);
	if (!(days >= LOOKBACK_DAYS.min && days <= LOOKBACK_DAYS.max)) {
		throw new Error(
			`lookback_days is ${LOOKBACK_DAYS.min} to ${LOOKBACK_DAYS.max}: ${query.lookback_days}`,
		);
	}
	const lookback = days * DAY_SECONDS;
	const halfLife = halfLifeSeconds(days);
	const touches = Math.max(1, Math.floor(query.caps?.touches ?? ATTRIBUTION_CAPS.touches));
	const kept = Math.max(1, Math.floor(query.caps?.conversions ?? ATTRIBUTION_CAPS.conversions));
	const limit = Math.max(1, Math.floor(query.limit));
	const offset = Math.max(0, Math.floor(query.offset));
	const reach: TimeWindow = {
		from: new Date(query.window.from.getTime() - lookback * 1000),
		to: query.window.to,
	};

	const goal = query.goal;
	const properties = [...filterProperties(query.filters), ...filterProperties(goal.filters)];
	if (properties.some((property) => property.type === "session")) {
		throw new Error("attribution takes no session filters: a touch is a session of its own");
	}
	const current =
		query.person_properties === "current" &&
		properties.some((property) => property.type === "person");
	const joins = new CohortJoins(PERSON, b);
	const grouped = groupTypesOf(properties);
	const row: RowContext = {
		dialect,
		events: "e.",
		...(current ? { current: "p.properties" } : {}),
		person: PERSON,
		joins,
		groups: groupAliases(grouped),
	};
	const from = `${catalog.events} e${personJoins(catalog, current)}${joins.sql()}${groupJoins(b, grouped, row.groups ?? new Map(), "e.")}`;
	const base = ["project_id", "person_key", "timestamp", "event", "event_id", "__ingest_ts"];
	const filtered = filterColumns(query.filters, row);

	// The conversions: each event once, its person, its value and its currency.
	const converted = new Set([...base, "sample_interval", ...filtered]);
	if (goal.filters) for (const column of filterColumns(goal.filters, row)) converted.add(column);
	const read = (key: string, columns: Set<string>) => {
		const property = { type: "event" as const, key };
		for (const column of propertyColumns(property, row)) columns.add(column);
		return propertyText(property, row);
	};
	const valued = query.value_property !== null;
	const value = valued
		? `coalesce(try_cast(${read(query.value_property as string, converted)} AS DOUBLE), 0)`
		: "CAST(0 AS DOUBLE)";
	const currency = valued
		? `nullif(nullif(${read("currency", converted)}, ''), 'null')`
		: "CAST(NULL AS VARCHAR)";
	const conversionWhere = [
		windowSql(query.window, b, "e."),
		...(goal.event === null ? [] : [`e.event = ${literal(goal.event)}`]),
		...(goal.filters ? [filterSql(goal.filters, row)] : []),
		...(query.filters ? [filterSql(query.filters, row)] : []),
	];
	const ctes = [
		`ac_raw AS (
    SELECT e.event_id AS id, ${PERSON} AS pk, e.timestamp AS ts, ${value} AS val, ${currency} AS cur, ${weight("e")} AS w
    FROM ${from}
    WHERE ${conversionWhere.join("\n      AND ")}
)`,
		`ac_all AS (
    SELECT id, max(pk) AS pk, min(ts) AS ts, max(val) AS val, max(cur) AS cur, min(w) AS w
    FROM ac_raw
    GROUP BY id
)`,
		// A person's conversions in order, from the first and from the last.
		`ac_rank AS (
    SELECT *, date_part('epoch', ts) AS te,
        row_number() OVER (PARTITION BY pk ORDER BY ts, id) AS nth,
        row_number() OVER (PARTITION BY pk ORDER BY ts DESC, id DESC) AS recent
    FROM ac_all
)`,
		`ac_link AS (
    SELECT * FROM ac_rank${query.conversions === "first" ? "\n    WHERE pk IS NULL OR nth = 1" : ""}
)`,
	];

	// The sessions: the views of everyone, over the window and the lookback before it.
	const organic = query.breakdown === "google_organic_landing";
	const channelled = query.breakdown === "channel_type" || query.exclude_direct === true || organic;
	const ruled = channelled && b.channelRules !== undefined;
	const located = query.breakdown === "entry_pathname" || ruled || organic;
	const viewed = new Set([...base, "session_id", "sample_interval", ...filtered]);
	const text = (key: string) => `nullif(nullif(${read(key, viewed)}, ''), 'null')`;
	const fields: Record<string, string> = {};
	const utm = UTM[query.breakdown];
	if (channelled) {
		fields.utm_source = text("utm_source");
		fields.utm_medium = text("utm_medium");
		fields.utm_campaign = text("utm_campaign");
		fields.referrer = text("$referring_domain");
		fields.gclid = text("gclid");
		fields.fbclid = text("fbclid");
		fields.gad_source = text("gad_source");
	}
	if (utm !== undefined) fields[utm] = text(utm);
	if (query.breakdown === "referring_domain") fields.referrer = text("$referring_domain");
	if (located) fields.url = text("$current_url");
	// A campaign link's key, where the page's address names one (API.md §5.71).
	if (query.breakdown === "link") fields.link = param(b, text("$current_url"), LINK_PARAM);
	// A Microsoft Ads click, by its property or its landing address: no Google organic visit.
	if (organic) fields.msclkid = text("msclkid");
	const viewWhere = [
		windowSql(reach, b, "e."),
		sessionIdSql("e.session_id", b),
		"e.event IN ('$pageview', '$screen')",
		...(query.filters ? [filterSql(query.filters, row)] : []),
	];
	ctes.push(`av AS (
    SELECT lower(e.session_id) AS sid, ${PERSON} AS pk, e.timestamp AS ts, e.event_id AS id, ${weight("e")} AS w${Object.entries(
			fields,
		)
			.map(([name, sql]) => `,\n        ${sql} AS ${name}`)
			.join("")}
    FROM ${from}
    WHERE ${viewWhere.join("\n      AND ")}
)`);
	// A session's entry: each field of the first view that has it; the channel's inputs of the first view alone.
	const first = (x: string) => dialect.first(x, `CASE WHEN ${x} IS NULL THEN 1 ELSE 0 END, ts, id`);
	const own = (x: string) => dialect.first(x, "ts, id");
	const entries = [
		...(utm === undefined ? [] : [`${first(utm)} AS ${DIMENSION[query.breakdown]}`]),
		...(query.breakdown === "referring_domain"
			? [`${first("referrer")} AS entry_referring_domain`]
			: []),
		...(located ? [`${first("url")} AS entry_url`] : []),
		...(query.breakdown === "link" ? [`${first("link")} AS entry_link`] : []),
		...(channelled
			? [
					`${own("utm_source")} AS ch_s`,
					`${own("utm_medium")} AS ch_m`,
					`${own("utm_campaign")} AS ch_c`,
					`${own("referrer")} AS ch_r`,
					`${own("gad_source")} AS ch_a`,
					`${own("CASE WHEN gclid IS NULL THEN 0 ELSE 1 END")} AS ch_g`,
					`${own("CASE WHEN fbclid IS NULL THEN 0 ELSE 1 END")} AS ch_f`,
				]
			: []),
		...(organic
			? [
					`${own(`CASE WHEN msclkid IS NOT NULL OR ${carries(b, "coalesce(url, '')", ["msclkid"])} THEN 1 ELSE 0 END`)} AS ch_ms`,
				]
			: []),
	];
	ctes.push(`as_agg AS (
    SELECT sid, min(ts) AS start_ts, ${first("pk")} AS pk, min(w) AS w${entries.map((entry) => `,\n        ${entry}`).join("")}
    FROM av
    GROUP BY sid
)`);
	let sessions = "as_agg";
	if (located) {
		ctes.push(`as_base AS (
    SELECT *, ${pathSql("entry_url", b)} AS entry_pathname, ${domainSql("entry_url")} AS entry_hostname
    FROM as_agg
)`);
		sessions = "as_base";
	}
	if (channelled) {
		const [normal, kinds, channel] = channelStages(
			{
				source: "ch_s",
				medium: "ch_m",
				campaign: "ch_c",
				referring_domain: "ch_r",
				has_gclid: "ch_g = 1",
				has_fbclid: "ch_f = 1",
				gad_source: "ch_a",
			},
			dialect,
			// A project's own rules read the first view's UTM tags and referrer, as `sessionsCtes` gives them.
			b.channelRules
				? {
						rules: b.channelRules,
						fields: {
							utm_source: "ch_s",
							utm_medium: "ch_m",
							utm_campaign: "ch_c",
							referring_domain: "ch_r",
							url: "entry_url",
							hostname: "entry_hostname",
							pathname: "entry_pathname",
						},
					}
				: undefined,
		);
		ctes.push(`as_ch1 AS (SELECT *, ${(normal as string[]).join(", ")} FROM ${sessions})`);
		ctes.push(`as_ch2 AS (SELECT *, ${(kinds as string[]).join(", ")} FROM as_ch1)`);
		ctes.push(`as_ch3 AS (SELECT *, ${(channel as string[]).join(", ")} FROM as_ch2)`);
		sessions = "as_ch3";
	}
	if (organic) {
		// Google's organic results: the channel, a Google referrer, no Microsoft Ads click. Its
		// value is the page it entered on, host and path, the query string and fragment cut.
		const google = dialect.regex(`lower(coalesce(ch_r, ''))`, literal(GOOGLE_DOMAIN));
		ctes.push(`as_go AS (
    SELECT *, CASE WHEN channel_type = 'Organic Search' AND ch_ms = 0 AND ${google} AND entry_hostname <> ''
        THEN lower(entry_hostname) || CASE WHEN entry_pathname = '' THEN '/' ELSE entry_pathname END END AS entry_google_organic
    FROM ${sessions}
)`);
		sessions = "as_go";
	}
	// A touch names its value, or nothing: never null, which a join and a group would lose.
	const dimension = `coalesce(${DIMENSION[query.breakdown]}, '')`;
	const touching = [
		"pk IS NOT NULL",
		...(query.exclude_direct ? ["channel_type <> 'Direct'"] : []),
		...(query.exclude_unattributed
			? [
					`${dimension} <> ''`,
					...(query.breakdown === "channel_type" ? [`${dimension} <> 'Unknown'`] : []),
					...(query.breakdown === "referring_domain" ? [`${dimension} <> '$direct'`] : []),
				]
			: []),
	];
	ctes.push(`as_dim AS (
    SELECT sid, pk, date_part('epoch', start_ts) AS te, w, ${dimension} AS dim
    FROM ${sessions}
    WHERE ${touching.join(" AND ")}
)`);

	// Each session beside each conversion it can be credited for; a session that can be for none, alone.
	const credited = [
		"c.pk = s.pk",
		"s.te <= c.te",
		`s.te >= c.te - ${lookback}`,
		...(query.conversions === "all" ? [`c.recent <= ${kept}`] : []),
	];
	ctes.push(`aj AS (
    SELECT s.sid, s.pk AS spk, s.te AS ste, s.w AS sw, s.dim,
        c.id AS cid, c.te AS cte, c.val, c.w AS cw,
        coalesce('c' || c.id, 's' || s.sid) AS part
    FROM as_dim s
    LEFT JOIN ac_link c ON ${credited.join(" AND ")}
)`);
	// A conversion's touches from its last (`d`), how many (`n`), each one's decay, and a
	// session's first row (`sn`), to count it once however many conversions it may be credited for.
	ctes.push(`ak AS (
    SELECT *,
        row_number() OVER (PARTITION BY part ORDER BY ste DESC, sid DESC) AS d,
        row_number() OVER (PARTITION BY sid ORDER BY part) AS sn,
        count(*) OVER (PARTITION BY part) AS n,
        exp(-${Math.LN2} * (cte - ste) / ${halfLife}) AS r,
        ${firstWeight("spk", ["dim"], "sw")} AS visitor_w
    FROM aj
)`);
	ctes.push(`am AS (
    SELECT *,
        CASE WHEN n > ${touches} THEN ${touches} ELSE n END AS nl,
        sum(CASE WHEN d <= ${touches} THEN r END) OVER (PARTITION BY part) AS rsum,
        row_number() OVER (PARTITION BY part, dim ORDER BY d) AS dn
    FROM ak
)`);
	ctes.push(`acredit AS (
    SELECT dim, visitor_w, cw, val, d, dn, sn, ste, sw,
        CASE WHEN cid IS NOT NULL AND d <= ${touches} THEN 1 ELSE 0 END AS live,
        CASE WHEN d = nl THEN 1.0 ELSE 0.0 END AS k_first,
        CASE WHEN d = 1 THEN 1.0 ELSE 0.0 END AS k_last,
        1.0 / nl AS k_linear,
        CASE WHEN rsum > 0 THEN r / rsum ELSE 0.0 END AS k_decay,
        CASE WHEN nl = 1 THEN 1.0 WHEN nl = 2 THEN 0.5 WHEN d = 1 OR d = nl THEN 0.4 ELSE 0.2 / (nl - 2) END AS k_position
    FROM am
)`);
	const credit = (k: string, name: string) =>
		`sum(CASE WHEN live = 1 THEN ${k} * cw ELSE 0 END) AS ${name}_c, sum(CASE WHEN live = 1 THEN ${k} * cw * val ELSE 0 END) AS ${name}_v`;
	ctes.push(`ag AS (
    SELECT dim, sum(visitor_w) AS visitors,
        sum(CASE WHEN sn = 1 AND ste >= ${query.window.from.getTime() / 1000} THEN sw ELSE 0 END) AS sessions,
        sum(CASE WHEN live = 1 AND dn = 1 THEN cw ELSE 0 END) AS influenced,
        sum(CASE WHEN live = 1 AND dn = 1 THEN cw * val ELSE 0 END) AS influenced_value,
        ${ATTRIBUTION_MODELS.map((model) => credit(`k_${COLUMN[model]}`, COLUMN[model])).join(",\n        ")},
        sum(CASE WHEN live = 1 AND d = 1 THEN cw ELSE 0 END) AS attributed_here,
        sum(CASE WHEN live = 1 AND d = 1 THEN cw * val ELSE 0 END) AS attributed_value_here
    FROM acredit
    GROUP BY dim
)`);
	// Put requested links first *after* assigning credit and computing global totals.
	// If none match, still carry one row for totals with rank zero, outside every page.
	const selection = query.link_keys?.length
		? `, CASE WHEN dim IN (${query.link_keys.map((key) => literal(key)).join(", ")}) THEN 1 ELSE 0 END AS wanted`
		: "";
	ctes.push(`ag2 AS (
    SELECT *, sum(attributed_here) OVER () AS attributed, sum(attributed_value_here) OVER () AS attributed_value,
        CASE WHEN dim = '' THEN 1 ELSE 0 END AS blank${selection}
    FROM ag
)`);
	const ordered = `${COLUMN[query.order_by.model]}_${query.order_by.field === "value" ? "v" : "c"}`;
	ctes.push(
		`numbered AS (SELECT *, row_number() OVER (ORDER BY ${selection ? "wanted DESC, " : ""}${ordered} DESC, visitors DESC, blank ASC, dim ASC) AS rn FROM ag2)`,
	);

	const figures = [
		"visitors",
		"sessions",
		"influenced",
		"influenced_value",
		...ATTRIBUTION_MODELS.flatMap((model) => [`${COLUMN[model]}_c`, `${COLUMN[model]}_v`]),
		"attributed",
		"attributed_value",
	];
	const totals = ["conversions", "unlinked", "value", "currencies"];
	const number = (sql: string, name: string) => `CAST(${sql} AS DOUBLE) AS ${name}`;
	// The first row always, for what every row says of the whole: a page past the last still has its totals.
	const sql = `SELECT 'row' AS part, dim, ${number(selection ? "rn * wanted" : "rn", "rn")}, ${figures.map((name) => number(name, name)).join(", ")},
    ${totals.map((name) => number("NULL", name)).join(", ")}
FROM numbered
WHERE rn = 1 OR (${selection ? "wanted = 1 AND " : ""}rn > ${offset} AND rn <= ${offset + limit + 1})
UNION ALL
SELECT 'total' AS part, CAST(NULL AS VARCHAR) AS dim, ${number("0", "rn")}, ${figures.map((name) => number("NULL", name)).join(", ")},
    ${number("coalesce(sum(w), 0)", "conversions")}, ${number("coalesce(sum(CASE WHEN pk IS NULL THEN w ELSE 0 END), 0)", "unlinked")},
    ${number("coalesce(sum(w * val), 0)", "value")}, ${number("count(DISTINCT cur)", "currencies")}
FROM ac_link`;

	const conversionsScan: Scan = {
		table: "events",
		columns: unique([...converted]),
		...windowScanOf(query.window, lag, b.late),
		...(goal.event === null ? {} : { names: [goal.event] }),
	};
	const viewsScan: Scan = {
		table: "events",
		columns: unique([...viewed]),
		...windowScanOf(reach, lag, b.late),
		names: ["$pageview", "$screen"],
	};
	// The conversions are read for the join and for the totals; the views once.
	const events = [conversionsScan, conversionsScan, viewsScan];
	const since = overridesSince(events);
	const all = [
		...events,
		...sideScans(events.length, current ? events.length : 0, since),
		...events.flatMap(() => [...joins.scans(), ...groupScans(grouped)]),
	];
	return {
		sql: `WITH ${[overridesCte(b, since), ...(current ? [personsNowCte(b)] : []), ...ctes].join(",\n")}\n${sql}`,
		reads: unique([...conversionsScan.columns, ...viewsScan.columns]),
		tables: unique(all.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: "raw",
		scans: all,
	};
}

/** One model's credit for a breakdown value. */
export interface AttributionCredit {
	/** Conversions credited: each conversion's share, summed. */
	conversions: number;
	/** Their value, by the same shares; null where no value is read. */
	value: number | null;
	/** Conversions credited of its visitors; null with none. Past 1 where a person converts often. */
	conversion_rate: number | null;
}

/** A breakdown value: who arrived by it, what it had a part in, and each model's credit. */
export type AttributionRow = {
	/** Null where the touch names nothing. */
	breakdown_value: string | null;
	/** People with a session of this value in the window or the lookback before it. */
	visitors: number;
	/** Sessions of this value begun in the window. */
	sessions: number;
	/** Conversions with at least one credited touch of this value: rows overlap. */
	influenced_conversions: number;
	influenced_value: number | null;
} & Record<AttributionModel, AttributionCredit>;

export interface AttributionTotals {
	/** Every conversion counted. */
	conversions: number;
	/** Those with at least one credited touch. */
	attributed: number;
	/** Those of someone, with no touch in the lookback. */
	unattributed: number;
	/** Those of no one, which nothing can be credited for. */
	unlinked: number;
	value: number | null;
	attributed_value: number | null;
	/** How many currencies the conversions name: past 1, the value mixes them. */
	currencies: number;
}

export interface AttributionRead {
	breakdown: AttributionBreakdown;
	lookback_days: number;
	conversions: "all" | "first";
	value_property: string | null;
	models: readonly AttributionModel[];
	order_by: { model: AttributionModel; field: "conversions" | "value" };
	totals: AttributionTotals;
	rows: AttributionRow[];
	has_more: boolean;
}

const num = (value: unknown) => {
	const n = typeof value === "number" ? value : Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
};
const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** `attributionQuery`'s rows, read: the totals, at most `limit` rows from `offset`, and whether there are more. */
export function readAttribution(
	query: Pick<
		AttributionQuery,
		| "breakdown"
		| "lookback_days"
		| "conversions"
		| "value_property"
		| "order_by"
		| "limit"
		| "offset"
	>,
	rows: ReadonlyArray<Record<string, unknown>>,
): AttributionRead {
	const valued = query.value_property !== null;
	const limit = Math.max(1, Math.floor(query.limit));
	const offset = Math.max(0, Math.floor(query.offset));
	const total = rows.find((row) => row.part === "total");
	const listed = rows.filter((row) => row.part === "row").sort((a, b) => num(a.rn) - num(b.rn));
	// Every row says the same of the whole.
	const any = listed[0];
	const conversions = round(num(total?.conversions));
	const unlinked = round(num(total?.unlinked));
	const attributed = round(num(any?.attributed));
	const paged = listed.filter((row) => num(row.rn) > offset);
	return {
		breakdown: query.breakdown,
		lookback_days: Math.floor(query.lookback_days),
		conversions: query.conversions,
		value_property: query.value_property,
		models: ATTRIBUTION_MODELS,
		order_by: query.order_by,
		totals: {
			conversions,
			attributed,
			unattributed: round(Math.max(0, conversions - attributed - unlinked)),
			unlinked,
			value: valued ? round(num(total?.value)) : null,
			attributed_value: valued ? round(num(any?.attributed_value)) : null,
			currencies: num(total?.currencies),
		},
		rows: paged.slice(0, limit).map((row): AttributionRow => {
			const visitors = round(num(row.visitors));
			const dim = row.dim === null || row.dim === undefined ? "" : String(row.dim);
			const models = Object.fromEntries(
				ATTRIBUTION_MODELS.map((model): [AttributionModel, AttributionCredit] => {
					const credited = num(row[`${COLUMN[model]}_c`]);
					return [
						model,
						{
							conversions: round(credited),
							value: valued ? round(num(row[`${COLUMN[model]}_v`])) : null,
							conversion_rate: visitors > 0 ? round(credited / visitors) : null,
						},
					];
				}),
			) as Record<AttributionModel, AttributionCredit>;
			return {
				breakdown_value: dim === "" ? null : dim,
				visitors,
				sessions: round(num(row.sessions)),
				influenced_conversions: round(num(row.influenced)),
				influenced_value: valued ? round(num(row.influenced_value)) : null,
				...models,
			};
		}),
		has_more: paged.length > limit,
	};
}
