/**
 * A trend: each series' math, per period, in any time zone, broken down by a
 * property or not. API.md §5.3 defines it; PostHog's
 * `products/product_analytics/backend/hogql_queries/trends/` is where the
 * definitions were read.
 *
 * One query answers the whole question, a branch per series joined by
 * `UNION ALL`, each row `(series, kind, bucket, idx, value)`:
 *
 * - `idx` is the period, counted from the first one: the zone's own
 *   periods, whatever their length in hours, cut by the engine and numbered
 *   there, so nothing downstream parses a timestamp to place a row. Null is the
 *   whole window: the series' `total`.
 * - `kind` is 0 for a breakdown value (or no breakdown), 1 for events without
 *   the property, 2 for the rest, "other".
 *
 * ## The maths, in three families
 *
 * - **Over events** (`total`, `dau`, `unique_session`, the property maths): one
 *   aggregate per period, and the same over the window for the total.
 * - **Per person** (`*_count_per_actor`): events per person first, then the
 *   math over people, per period and over the window.
 * - **Active** (`weekly_active`, `monthly_active`): a person counts in a
 *   period when active on any of the 7 or 30 days ending with its start day,
 *   or the hours in the 7 or 30 days ending with its start hour, as
 *   PostHog's `_actors_inner_select_query` joins them. Rather than join every
 *   period to every active day, each person's active days become runs — days
 *   whose windows overlap, merged — and a run from `s` to `e` counts in every
 *   period from `s` to `e`. The branch returns where runs start (`+n`) and
 *   end (`-n`); the answer is their running sum. A total is the people active
 *   in the last 7 or 30 days of the window, as PostHog's total value is. At a
 *   week's interval `weekly_active` is `dau`, and so is `monthly_active` at a
 *   month's, as PostHog makes them.
 *
 * ## Breakdowns
 *
 * Values are ranked by the series' total — the math over the whole window —
 * and the top `limit` kept; the null value is always kept, apart, and the
 * rest are one "other" whose value is the math over their events together.
 * PostHog instead adds up the other values' own results, which counts a
 * person under two of them twice, and adds medians together. Ranking needs
 * the events once to rank and again to count, so a breakdown reads its
 * events twice, and the plan's scans say so.
 *
 * ## The rollup
 *
 * Its rows are a person, a UTC day and an event name, so it answers a series
 * with no filters and no breakdown, counted in UTC by the day or longer:
 * `total`, `dau`, the active maths and the per-person ones. Anything finer, or
 * in another zone, reads events. (A table of counts per 15 minutes, API.md
 * §14, would let the rollup answer in any zone.)
 *
 * ## Weights
 *
 * An event stands for as many as its `sample_interval` (`weight` in
 * `common.ts`), so every row a branch makes carries `w`, and every math is
 * of the events and people the weighted ones stand for (`measureSql`): a
 * count of events their weights added up, of people or sessions each one's
 * least, a sum or an average of values each as many times as it stands for,
 * and a percentile the one of the values so repeated
 * (`weightedPercentileSql`). A person's own count, of the per-person maths,
 * is theirs, as a sampled person is kept whole; a group is one, as copies
 * of a person share it. The rollup's rows carry their person's least weight
 * and count their events weighted already; the count table's are weighted.
 * A `sql` math is the expression as written.
 */

import {
	binBounds,
	binIndex,
	binLabel,
	binnedValueSql,
	binRangeSql,
	type BreakdownPart,
	breakdownProperties,
	breakdownSql,
	breakdownValue,
	breakdownValues,
	hasBins,
	isPartial,
	partColumns,
	partialSql,
	rawPartsSql,
} from "./breakdowns.ts";
import { quantizeWindow, startsOnDay } from "./catalog.ts";
import { type CohortPlan, membersSql } from "./cohorts.ts";
import { SESSION_PROPERTIES } from "./session-properties.ts";
import { sessionsCtes } from "./sessions.ts";
import {
	type Built,
	built,
	ONCE,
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
import { isUtc, literal, type PeriodUnit } from "./dialect.ts";
import { conversionSql, DECIMAL, RATES_CTE, rateDay, ratesView } from "./revenue.ts";
import {
	actionsApart,
	allOf,
	filterReadsPerson,
	expressionSql,
	type SqlExpression,
	filterColumns,
	type FilterNode,
	filterProperties,
	filterScans,
	filterSql,
	namedScan,
	type Property,
	propertyColumns,
	propertyNumber,
	propertyText,
	type RowContext,
} from "./filters.ts";
import { countedRows } from "./counts.ts";
import { firstRows } from "./firsts.ts";
import { type RolledColumn, rolledRows, spanning } from "./rollup.ts";
import type {
	BuildOptions,
	DerivedTable,
	QueryPlan,
	Scan,
	TimeWindow,
	WeekStart,
} from "./types.ts";
import { groupAliases, groupJoins, groupKeySql, groupScans, groupTypesOf } from "./groups.ts";
import { personRevenueJoin } from "./person-revenue.ts";
import type { ActorRows } from "./actors.ts";
import { Zone } from "./zone.ts";

export const TREND_MATHS = [
	"total",
	"dau",
	"weekly_active",
	"monthly_active",
	"unique_session",
	"first_time_for_user",
	"first_matching_event_for_user",
	"sum",
	"avg",
	"min",
	"max",
	"median",
	"p75",
	"p90",
	"p95",
	"p99",
	"avg_count_per_actor",
	"min_count_per_actor",
	"max_count_per_actor",
	"median_count_per_actor",
	"p75_count_per_actor",
	"p90_count_per_actor",
	"p95_count_per_actor",
	"p99_count_per_actor",
	"sql",
] as const;

export type TrendMath = (typeof TREND_MATHS)[number];

export type TrendInterval = PeriodUnit | "total";

export interface TrendSeriesSpec {
	/** An event name, or null for every event. */
	event: string | null;
	math: TrendMath;
	/** What a property math is of. */
	property?: Property;
	/** This series' own filters, on top of the question's. */
	filters?: FilterNode;
	/**
	 * A group type, by name, whose groups a math that counts actors counts in
	 * place of persons: PostHog's `math_group_type_index`. Events in no group
	 * of it are left out, as PostHog's `$group_N != ''`.
	 */
	group?: string;
	/**
	 * PostHog's `math_hogql`, with `math: "sql"`: the math, an aggregate over
	 * the series' events, in this API's SQL.
	 */
	expression?: SqlExpression;
	/**
	 * PostHog's `math_property_revenue_currency`: `property` is an amount in
	 * this currency, an event property's (upper-cased) or one for every event,
	 * converted to `TrendQuery.revenue`'s base currency on its day (API.md §5.35).
	 */
	currency?: { property: string } | { static: string };
}

/** One line of a cohort breakdown: a cohort's people now, or everyone. */
export interface CohortLine {
	/** Its value: the cohort's id, or `all`. */
	key: string;
	/** Who is in it; null for everyone. */
	plan: CohortPlan | null;
}

export interface TrendBreakdown {
	/**
	 * One to three, as PostHog's `breakdowns`: a value of several is one value
	 * (`breakdowns.ts`). None for a breakdown by cohorts.
	 */
	parts: BreakdownPart[];
	/**
	 * PostHog's breakdown by cohorts: a line for each, an event counted in each
	 * its person is in now. Every line is kept, whatever `limit` says.
	 */
	cohorts?: CohortLine[];
	/** How many values to keep, by total. */
	limit: number;
	/** Leave "other" out. */
	hide_other: boolean;
}

export interface TrendQuery {
	/** Events that happened in it count. Its start is a period's start. */
	window: TimeWindow;
	interval: TrendInterval;
	/** An IANA time zone: periods are cut in it. */
	zone: string;
	week_start: WeekStart;
	series: TrendSeriesSpec[];
	filters?: FilterNode;
	breakdown?: TrendBreakdown;
	/** Person properties as the event saw them, or as they are now. */
	person_properties?: "at_event" | "current";
	/**
	 * Read an event stored twice once: with `total`, counted once; with a
	 * math over its events' values or their count a person, read once
	 * (`ONCE`). A count of people or sessions, and a least or greatest
	 * value, are the same either way, and read no `event_id` for it.
	 */
	dedupe?: boolean;
	/**
	 * What a series' amounts are converted with (`TrendSeriesSpec.currency`):
	 * the project's base currency and zone, whose day an event's rate is of,
	 * and the exchange rates' tables and the last day they hold; none loaded,
	 * an amount in another currency is 0, as PostHog's empty rates make it.
	 */
	revenue?: {
		base: string;
		zone: string;
		rates: { locations: readonly string[]; through: string } | null;
	};
	/**
	 * PostHog's cumulative display: each period's value is the running total
	 * to it. `dau` counts each person, or group, once, in the first period
	 * they are in, as PostHog's does; every other math adds its periods up.
	 */
	cumulative?: boolean;
}

/** How each row of a series' branch is to be read. */
export type TrendFamily = "events" | "per_actor" | "active";

/** The math a series is counted with at an interval, after PostHog's conversions. */
export function effectiveMath(math: TrendMath, interval: TrendInterval): TrendMath {
	if (math === "weekly_active" && (interval === "week" || interval === "month")) return "dau";
	if (math === "monthly_active" && interval === "month") return "dau";
	return math;
}

export function familyOf(math: TrendMath): TrendFamily {
	if (math === "weekly_active" || math === "monthly_active") return "active";
	if (math.endsWith("_count_per_actor")) return "per_actor";
	return "events";
}

/** The session properties a trend's math can read: PostHog's `ALLOWED_SESSION_MATH_PROPERTIES`, less `$num_uniq_urls`. */
export const SESSION_MATHS = new Set([
	"$session_duration",
	"$pageview_count",
	"$screen_count",
	"$autocapture_count",
	"$is_bounce",
]);

const PERCENTILES: Record<string, number> = {
	median: 0.5,
	p75: 0.75,
	p90: 0.9,
	p95: 0.95,
	p99: 0.99,
};

const HOUR_S = 3600;
const DAY_S = 86_400;
const UNIT_SECONDS: Record<Exclude<PeriodUnit, "month">, number> = {
	hour: HOUR_S,
	day: DAY_S,
	week: 7 * DAY_S,
};

/** The days an active math looks back over. */
export function activeDays(math: TrendMath): number {
	return math === "monthly_active" ? 30 : 7;
}

/**
 * Where an active math's counting starts, and the grain its runs are cut in:
 * hours at an hour's interval, days otherwise. `lookback` is how far before
 * the first period events are read, `recent` where the total's days begin.
 */
export function activeWindow(
	query: Pick<TrendQuery, "window" | "interval" | "zone" | "week_start">,
	math: TrendMath,
): { grain: "hour" | "day"; span: number; from: number; recent: number } {
	const zone = Zone.of(query.zone);
	const days = activeDays(math);
	const grain = query.interval === "hour" ? "hour" : "day";
	const span = grain === "hour" ? days * 24 : days;
	const to = query.window.to.getTime();
	const recent = zone.add(to, "day", -days);
	if (query.interval === "total") return { grain, span, from: recent, recent };
	const first = zone.startOf(query.window.from.getTime(), query.interval, query.week_start);
	const lookback =
		grain === "hour" ? first - (span - 1) * HOUR_S * 1000 : zone.add(first, "day", -(span - 1));
	return { grain, span, from: Math.min(lookback, recent), recent };
}

/** The first period's start: index 0. */
export function baseOf(
	query: Pick<TrendQuery, "window" | "interval" | "zone" | "week_start">,
): number {
	if (query.interval === "total") return query.window.from.getTime();
	return Zone.of(query.zone).startOf(query.window.from.getTime(), query.interval, query.week_start);
}

interface Context extends Built {
	query: TrendQuery;
	given: BuildOptions;
	row: RowContext;
	base: number;
	current: boolean;
	/** Building the rows of who a number counts (`trendActorRows`): each row keeps its actor and time. */
	actors?: boolean;
}

/**
 * The period an events row falls in, as its index from the first: whole
 * periods of epoch seconds, rounded, so a day of 23 or 25 hours is still one;
 * and months as months.
 */
function indexSql(ctx: Context, unit: PeriodUnit, column: string, zone: string): string {
	const { dialect, base, query } = ctx;
	if (unit === "month") {
		const local = dialect.local(column, zone);
		const w = Zone.of(zone).wall(base);
		const first = w.year * 12 + w.month;
		return `CAST(date_part('year', ${local}) * 12 + date_part('month', ${local}) AS BIGINT) - ${first}`;
	}
	const start = dialect.periodStart(unit, column, zone, query.week_start);
	return `CAST(round((date_part('epoch', ${start}) - ${base / 1000}) / ${UNIT_SECONDS[unit]}) AS BIGINT)`;
}

/** The maths an event stored twice leaves as they are: counts of people or sessions, and least or greatest values. */
const SAME_WITH_COPIES: ReadonlySet<TrendMath> = new Set([
	"dau",
	"weekly_active",
	"monthly_active",
	"unique_session",
	"first_time_for_user",
	"first_matching_event_for_user",
	"min",
	"max",
]);

/** Whether an event stored twice changes a math's answer. */
const changedByCopies = (math: TrendMath): boolean => !SAME_WITH_COPIES.has(math);

/**
 * A weighted percentile of `x`, each value standing for `w` of them, within
 * each `partition` of `rows`: the percentile of the values each repeated as
 * many times as it is weighted, as DuckDB's `quantile_cont` interpolates it.
 * The `n` values sorted, the one at `fraction × (n − 1)` from the first, and
 * between two, as far between them as that falls. Each value covers the
 * places from its running weight less its own to its running weight, so the
 * value at a place is the least whose running weight is past it. A null
 * value weighs nothing, and a partition of none of any is null.
 *
 * Exact in both engines, where `approx_percentile_cont` is not in R2 SQL, and
 * no aggregate takes a weight in DuckDB: a running sum over the rows sorted,
 * which Basin SQL's windows take, as funnels' do. `rows` is a FROM item
 * whose columns include the partition's, `x` and `w`; the answer is a row a
 * partition, its columns and each fraction's by its name, and `also`,
 * aggregates of the partition's `x` and `w` beside them. Shared: any
 * question with a median of weighted events, people or sessions can take it.
 */
export function weightedPercentileSql(
	rows: string,
	partition: readonly string[],
	fractions: ReadonlyArray<readonly [string, number]>,
	also: readonly string[] = [],
): string {
	const by = partition.length ? `PARTITION BY ${partition.join(", ")}` : "";
	const kept = "CASE WHEN x IS NULL THEN 0 ELSE w END";
	// The place a fraction falls at, in doubles, as `quantile_cont` takes it: `(n − 1) × fraction`.
	const places = fractions.map(
		([, fraction], i) => `CAST(n - 1 AS DOUBLE) * CAST(${fraction} AS DOUBLE) AS r${i}`,
	);
	const at = (bound: "floor" | "ceil", i: number) =>
		`min(CASE WHEN cw > ${bound}(r${i}) THEN x END)`;
	const values = fractions.map(
		([name], i) =>
			`${at("floor", i)} + max(r${i} - floor(r${i})) * (${at("ceil", i)} - ${at("floor", i)}) AS ${name}`,
	);
	return `SELECT ${[...partition, ...values, ...also].join(", ")}
FROM (
    SELECT ${[...partition, "x", "w", "cw", ...places].join(", ")}
    FROM (
        SELECT q.*,
            sum(${kept}) OVER (${by}${by ? " " : ""}ORDER BY x ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cw,
            sum(${kept}) OVER (${by}) AS n
        FROM ${rows} q
    ) c
) r${partition.length ? `\nGROUP BY ${partition.join(", ")}` : ""}`;
}

/** What a series' rows are measured over: grouped by `keys` throughout, and by period with the window's total. */
interface Measured {
	/** A FROM item: the rows, each with `w`, how many events it stands for. */
	source: string;
	/** The columns every group keeps: a breakdown's kind and bucket, or a value being ranked. */
	keys: readonly string[];
	/** By period (`idx`), and over the window (`idx` null), or over the window alone. */
	periods: boolean;
	/** Rows of the rollup or the count table, whose `events` are weighted already. */
	rollup?: boolean;
	/** Rows to be taken a session at a time: a session property's math. */
	sessions?: boolean;
	/** The actor is a group, which copies of a person share: each counted once. */
	grouped?: boolean;
}

/**
 * A math over a series' rows, weighted (`weight` in `common.ts`): rows of
 * the keys, `idx` where by period, and `value`. A count of events is a sum
 * of their weights; of people, sessions or event ids, each one's least,
 * though a group, which copies share, is one; a sum is of each value times
 * its weight, an average the weighted one, a percentile the weighted one
 * (`weightedPercentileSql`), and a least or greatest value as it was. A
 * person's own count, of the per-actor maths, is theirs, as kept whole; a
 * group's is of every copy's events, weighted. A `sql` math is the
 * expression as written: an aggregate over rows, of which nothing can say
 * how a weight should enter it.
 */
function measureSql(ctx: Context, math: TrendMath, index: number, m: Measured): string {
	const { keys, periods, source } = m;
	const family = familyOf(math);
	const cols = (...extra: string[]) => [...keys, ...extra];
	const sets = (...extra: string[]) => `(${cols(...extra).join(", ")})`;
	// Units of the rows, one a period and one over the window each, marked `t` apart.
	const byUnit = (unit: string, select: string[], where = "") =>
		periods
			? `SELECT ${cols("idx", "grouping(idx) AS t", ...select).join(", ")}
    FROM ${source}${where}
    GROUP BY GROUPING SETS (${sets("idx", unit)}, ${sets(unit)})`
			: `SELECT ${cols(...select).join(", ")}
    FROM ${source}${where}
    GROUP BY ${cols(unit).join(", ")}`;
	const outer = periods ? cols("idx", "t") : [...keys];
	const over = (units: string, aggregate: string) =>
		`SELECT ${cols(...(periods ? ["idx"] : []), `${aggregate} AS value`).join(", ")}
FROM (${units}) u${outer.length ? `\nGROUP BY ${outer.join(", ")}` : ""}`;
	// Straight over the rows, a period's and the window's at once.
	const direct = (aggregate: string) =>
		periods
			? `SELECT ${cols("idx", `${aggregate} AS value`).join(", ")}
FROM ${source}
GROUP BY GROUPING SETS (${sets("idx")}, ${sets()})`
			: `SELECT ${cols(`${aggregate} AS value`).join(", ")}
FROM ${source}${keys.length ? `\nGROUP BY ${keys.join(", ")}` : ""}`;
	const percentile = (units: string, fraction: number) =>
		weightedPercentileSql(`(${units})`, outer, [["value", fraction]]);
	// Of units each with a value `x` and a weight `w`.
	const ofValues = (units: string, base: string): string => {
		if (base === "sum") return over(units, "sum(x * w)");
		if (base === "avg")
			return over(units, "CAST(sum(x * w) AS DOUBLE) / sum(CASE WHEN x IS NOT NULL THEN w END)");
		if (base === "min" || base === "max") return over(units, `${base}(x)`);
		const fraction = PERCENTILES[base];
		if (fraction === undefined) throw new Error(`no aggregate for ${math}`);
		return percentile(units, fraction);
	};
	// An actor's weight: a person's least, and a group's one.
	const actorWeight = m.grouped ? "1" : "min(w)";

	if (family === "active") {
		// Who was active since `recent`: a person once, weighted.
		return over(
			byUnit("person", ["person", "max(recent) AS recent", `${actorWeight} AS w`]),
			"coalesce(sum(CASE WHEN recent = 1 THEN w END), 0)",
		);
	}
	if (family === "per_actor") {
		// Each actor's own count: a person's, kept whole, as it is; a group's, every copy's.
		const count = m.rollup ? "sum(events / w)" : m.grouped ? "sum(w)" : "count(*)";
		return ofValues(
			byUnit("person", ["person", `${count} AS x`, `${actorWeight} AS w`]),
			math.replace("_count_per_actor", ""),
		);
	}
	if (math === "sql") {
		// Over the rows, which carry each column it reads by its own name.
		const expression = ctx.query.series[index]?.expression;
		if (!expression) throw new Error("A `sql` math is an expression");
		return direct(expressionSql(expression, "", ctx.dialect));
	}
	if (m.sessions) {
		// Each session's value once, weighted as its person; events in no session one, which copies share.
		const units = byUnit("sid", [
			"sid",
			"max(x) AS x",
			"CASE WHEN sid IS NULL THEN 1 ELSE min(w) END AS w",
		]);
		return math === "total" ? over(units, "sum(w)") : ofValues(units, math);
	}
	switch (math) {
		case "total":
			if (m.rollup) return direct("sum(events)");
			// Each event once, as many as it stands for.
			return ctx.query.dedupe
				? over(byUnit("id", ["id", "min(w) AS w"]), "sum(w)")
				: direct("sum(w)");
		case "dau":
			return over(
				byUnit("person", ["person", `${actorWeight} AS w`], "\n    WHERE person IS NOT NULL"),
				"sum(w)",
			);
		case "unique_session":
			return over(
				byUnit("session", ["session", "min(w) AS w"], "\n    WHERE session IS NOT NULL"),
				"sum(w)",
			);
		case "sum":
			return direct("sum(x * w)");
		case "avg":
			return direct("CAST(sum(x * w) AS DOUBLE) / sum(CASE WHEN x IS NOT NULL THEN w END)");
		case "min":
		case "max":
			return direct(`${math}(x)`);
		default:
			// Each value once per period and once over the window, weighed together.
			return ofValues(byUnit("x", ["x", "sum(w) AS w"]), math);
	}
}

/** Who a series counts: the person an event is, or its group of the series' type. */
function actorOf(ctx: Context, series: TrendSeriesSpec): string {
	return series.group ? groupKeySql(series.group, "e.", ctx.dialect) : PERSON;
}

/**
 * Whether the count table can answer a series exactly, and may: a count of
 * events, of every kind of interval and in every zone, from a window starting
 * on a quarter hour.
 */
function countable(ctx: Context, series: TrendSeriesSpec, math: TrendMath): boolean {
	const { query, given } = ctx;
	if (given.source === "raw" || given.derived?.counts === false) return false;
	if (math !== "total" || query.dedupe) return false;
	if (query.filters || series.filters || query.breakdown) return false;
	if (given.source === "rollup") return true;
	return quantizeWindow(query.window, given).from.getTime() % (15 * 60_000) === 0;
}

/** Whether the rollup can answer a series exactly, and is allowed to. */
function rollable(ctx: Context, series: TrendSeriesSpec, math: TrendMath): boolean {
	const { query, given } = ctx;
	if (given.source === "raw" || given.derived?.rollup === false) return false;
	if (query.interval === "hour") return false;
	// Its rows are a person's: a group's are not kept.
	if (series.group) return false;
	// A person's first period in the window needs every period of theirs.
	if (query.cumulative && math === "dau") return false;
	if (query.filters || series.filters || query.breakdown) return false;
	if (math === "total" && query.dedupe) return false;
	const family = familyOf(math);
	if (family === "events" && math !== "total" && math !== "dau") return false;
	// In another zone, only unique persons: a UTC day's events cannot be
	// divided between the two local days it touches, and its people can.
	if (!isUtc(query.zone)) return math === "dau" || family === "active";
	if (given.source === "rollup") return true;
	// Its rows are whole UTC days, so what it reads must start on one; a
	// window may end anywhere (`rolledRows`).
	const from = family === "active" ? activeWindow(query, math).from : query.window.from.getTime();
	return startsOnDay(quantizeWindow({ from: new Date(from), to: query.window.to }, given));
}

interface Branch {
	ctes: string[];
	select: string;
	scans: Scan[];
	/** Whether it reads `overrides`. */
	persons: boolean;
	/** Whether it reads `persons_now`. */
	current: boolean;
	/** How many times its rows are read, each reading those side tables again. */
	reads: number;
	/** How many times one read of its rows reads `overrides`, and `persons_now`: once, unless said. */
	sides?: { overrides: number; persons: number };
	/** The derived table it reads, if any, and the window of it. */
	derived?: { table: DerivedTable; window: TimeWindow };
	rollup: boolean;
	/** Whether its rows join `sessions`, which the plan then makes once. */
	sessions?: boolean;
	/** Its rows, a breakdown's kind and bucket given: what `trendActorRows` picks a cell's from. */
	source?: string;
}

/**
 * A series' amounts in the base currency (§5.35): its property read as a
 * decimal of ten places, null where it is no number, and converted from its
 * currency, upper-cased, on the event's day, as PostHog's `convertCurrency`
 * converts it; with the joins to the rates that reads, and their scans,
 * each rates table read twice.
 */
function revenueOf(ctx: Context, index: number, series: TrendSeriesSpec, row: RowContext) {
	const { query, dialect } = ctx;
	const property = series.property as Property;
	const given = series.currency as NonNullable<TrendSeriesSpec["currency"]>;
	const revenue = query.revenue ?? { base: "USD", zone: query.zone, rates: null };
	const rates = revenue.rates ? { cte: RATES_CTE, through: revenue.rates.through } : null;
	const source: Property | null =
		"property" in given ? { type: "event", key: given.property } : null;
	const converted = conversionSql(dialect, {
		amount: `try_cast(${propertyText(property, row)} AS ${DECIMAL})`,
		currency:
			"static" in given ? literal(given.static) : `upper(${propertyText(source as Property, row)})`,
		day: rateDay(dialect, "e.timestamp", revenue.zone, rates),
		base: revenue.base,
		rates,
		alias: `rv${index}`,
	});
	return {
		value: converted.value,
		joins: converted.joins ? `\n    ${converted.joins.replaceAll("\n", "\n    ")}` : "",
		columns: source ? propertyColumns(source, row) : [],
		scans: (revenue.rates?.locations ?? []).flatMap((location): Scan[] => {
			const scan: Scan = { table: `warehouse:${location}`, columns: ["currency", "date", "rate"] };
			return [scan, scan];
		}),
	};
}

/** One series, answered from events. */
function eventsBranch(
	ctx: Context,
	index: number,
	series: TrendSeriesSpec,
	math: TrendMath,
): Branch {
	const { query, catalog, lag } = ctx;
	// A person's revenue now, joined where a breakdown or the series' property reads it (§5.35).
	const revenueJoin = personRevenueJoin(
		ctx,
		[...breakdownProperties(query.breakdown?.parts), ...(series.property ? [series.property] : [])],
		PERSON,
	);
	const row = revenueJoin ? { ...ctx.row, revenue: revenueJoin.revenue } : ctx.row;
	const family = familyOf(math);
	const name = `s${index}`;
	const active = family === "active" ? activeWindow(query, math) : null;
	const window: TimeWindow = active
		? { from: new Date(active.from), to: query.window.to }
		: query.window;

	const needsPerson = math === "dau" || family !== "events" || ctx.actors === true;
	const columns = new Set<string>(["project_id", "__ingest_ts", "timestamp"]);
	const select: string[] = [];
	let converting: ReturnType<typeof revenueOf> | null = null;
	if (query.interval !== "total") {
		select.push(`${indexSql(ctx, query.interval, "e.timestamp", query.zone)} AS idx`);
	}
	if (ctx.actors) select.push("e.timestamp AS ts");
	// How many events each stands for: what every math but a least or greatest weighs.
	select.push(`${weight("e")} AS w`);
	columns.add("sample_interval");
	if (needsPerson) {
		select.push(`${actorOf(ctx, series)} AS person`);
		columns.add(series.group ? "groups" : "person_key");
	}
	if (math === "unique_session") {
		select.push(`nullif(e.session_id, '') AS session`);
		columns.add("session_id");
	}
	if (math === "total" && query.dedupe) {
		select.push("e.event_id AS id");
		columns.add("event_id");
	}
	// A math in SQL reads its columns from the rows, each by its own name.
	if (math === "sql" && series.expression) {
		for (const column of series.expression.columns) {
			select.push(`e.${column} AS ${column}`);
			columns.add(column);
		}
	}
	// A session property's math is over sessions: each session's value, from
	// `sessions`, once per period. Events in no session are one group, whose
	// counts and duration are 0, as PostHog's join leaves them.
	const session = series.property?.type === "session" ? series.property : null;
	if (session) {
		const field = SESSION_PROPERTIES[session.key];
		if (!field || !SESSION_MATHS.has(session.key))
			throw new Error(`${session.key} is not a session property a trend's math reads`);
		const value = `s.${field.column}`;
		select.push(`e.session_id AS sid`);
		select.push(`${field.kind === "flag" ? value : `coalesce(${value}, 0)`} AS x`);
		columns.add("session_id");
	} else if (
		series.property &&
		family === "events" &&
		!["total", "dau", "unique_session"].includes(math)
	) {
		// An amount converted to the base currency, where the series says what it is in.
		const revenue = series.currency ? revenueOf(ctx, index, series, row) : null;
		select.push(`${revenue ? revenue.value : propertyNumber(series.property, row)} AS x`);
		for (const column of propertyColumns(series.property, row)) columns.add(column);
		if (revenue) {
			converting = revenue;
			for (const column of revenue.columns) columns.add(column);
		}
	}
	if (active) {
		const grain = indexGrainSql(ctx, active.grain, "e.timestamp", query.zone);
		select.push(`${grain} AS g`);
		select.push(
			`CASE WHEN e.timestamp >= ${timestampOf(active.recent)} THEN 1 ELSE 0 END AS recent`,
		);
	}
	if (query.breakdown?.cohorts) {
		// The person each event is now, which a cohort holds or not.
		select.push(`${PERSON} AS ck`);
		columns.add("person_key");
	} else if (query.breakdown) {
		const { parts } = query.breakdown;
		if (hasBins(parts)) {
			for (const raw of rawPartsSql(parts, row)) select.push(`${raw.sql} AS ${raw.as}`);
		} else select.push(`${breakdownSql(parts, row)} AS v`);
		for (const part of parts) for (const column of partColumns(part, row)) columns.add(column);
	}

	const where = [windowSql(window, ctx, "e.")];
	if (series.event !== null) {
		where.push(`e.event = ${literal(series.event)}`);
		columns.add("event");
	}
	if (needsPerson && series.group) where.push(`${actorOf(ctx, series)} IS NOT NULL`);
	const filters = allOf(query.filters, series.filters);
	if (filters) {
		where.push(filterSql(filters, row));
		for (const column of filterColumns(filters, row)) columns.add(column);
	}

	// People as they are now, only where this series reads a person property.
	const read = [
		...filterProperties(filters),
		...breakdownProperties(query.breakdown?.parts),
		...(series.property ? [series.property] : []),
	];
	const current = ctx.current && read.some((property) => property.type === "person");
	// A cohort filter, or the event's `person_id`, tests the person each event is now.
	const tested = filterReadsPerson(filters);
	if (tested) columns.add("person_key");
	if (revenueJoin) columns.add("person_key");
	const persons =
		needsPerson || current || tested || Boolean(query.breakdown?.cohorts) || revenueJoin !== null;
	const joins = persons ? `${personJoins(catalog, current)}${revenueJoin?.join ?? ""}` : "";
	// Sessions, for a session property's math, or one its filters or breakdown read.
	const sessioned = Boolean(session) || read.some((property) => property.type === "session");
	if (sessioned) columns.add("session_id");
	const sessions = sessioned ? "\n    LEFT JOIN sessions s ON s.sid = lower(e.session_id)" : "";
	// Each event once, for a math a copy changes, but a count of events, which counts its ids.
	const once = query.dedupe === true && math !== "total" && !session && changedByCopies(math);
	if (once) columns.add("event_id");
	const grouped = groupTypesOf(read);
	const rows = `${name} AS (
    SELECT ${select.join(", ")}
    FROM ${catalog.events} e${joins}${groupJoins(ctx, grouped, row.groups ?? new Map(), "e.")}${sessions}${converting?.joins ?? ""}
    WHERE ${where.join("\n      AND ")}${once ? `\n    ${ONCE}` : ""}
)`;
	const scan: Scan = {
		table: "events",
		columns: unique(columns),
		...windowScanOf(window, lag, ctx.late),
		...namedScan(series.event, filters),
	};
	const are: RowsAre = { sessions: Boolean(session), grouped: Boolean(series.group) };
	const broken = brokenDown(
		ctx,
		name,
		math,
		[rows],
		[
			scan,
			...filterScans(filters, ctx),
			...groupScans(grouped, ctx),
			...(converting?.scans ?? []),
			...(revenueJoin?.scans ?? []),
		],
		are,
	);
	return {
		ctes: broken.ctes,
		select:
			selectOf(ctx, index, math, broken.source, Boolean(query.breakdown), are) +
			(broken.extra ?? ""),
		scans: broken.scans,
		persons,
		current,
		reads: broken.reads,
		rollup: false,
		...(sessioned ? { sessions: true } : {}),
		source: broken.source,
	};
}

/**
 * A series' rows, with the breakdown's values ranked and each row given its
 * kind and bucket: the rows are read once to rank, and again to count, and
 * so are the scans that make them.
 */
function brokenDown(
	ctx: Context,
	name: string,
	math: TrendMath,
	ctes: string[],
	scans: Scan[],
	are: RowsAre = {},
): { ctes: string[]; scans: Scan[]; source: string; reads: number; extra?: string } {
	if (!ctx.query.breakdown) return { ctes, scans, source: name, reads: 1 };
	if (ctx.query.breakdown.cohorts)
		return byCohorts(ctx, name, ctes, scans, ctx.query.breakdown.cohorts);
	const { limit, hide_other, parts } = ctx.query.breakdown;
	// Binned parts' rows carry their numbers: each is binned by its range over them, read first.
	const binned = hasBins(parts);
	const rows = binned ? `${name}_v` : name;
	const ranged = binned
		? [
				`${name}_mm AS (${binRangeSql(parts, name)})`,
				`${name}_v AS (
    SELECT r.*, ${binnedValueSql(parts)} AS v
    FROM ${name} r
    CROSS JOIN ${name}_mm m
)`,
			]
		: [];
	// R2 SQL evaluates a CTE at each reference: the rows are read twice, to
	// rank and to count; binned, twice for each, and once more for the ranges.
	const reads = binned ? 5 : 2;
	// A value with a part that has none ranks after those whose every part has one, as PostHog's.
	// That flag is a column before it is sorted by: R2 SQL refuses a sort whose key calls `strpos`.
	return {
		ctes: [
			...ctes,
			...ranged,
			`${name}_rank AS (
    SELECT v, row_number() OVER (ORDER BY partial, metric DESC NULLS LAST, v) AS rank
    FROM (SELECT m.*, ${partialSql(parts, "m.v")} AS partial
        FROM (${rankMetric(ctx, rows, math, Number(name.slice(1)), are)}) m) t
)`,
			`${name}_b AS (
    SELECT r.*,
        CASE WHEN r.v IS NULL THEN 1 WHEN k.rank <= ${limit} THEN 0 ELSE 2 END AS kind,
        CASE WHEN k.rank <= ${limit} THEN r.v END AS bucket
    FROM ${rows} r
    LEFT JOIN ${name}_rank k ON r.v = k.v
)`,
		],
		scans: Array.from({ length: reads }, () => scans).flat(),
		source: hide_other ? `(SELECT * FROM ${name}_b WHERE kind <> 2) b` : `${name}_b`,
		reads,
		...(binned ? { extra: rangeRows(ctx, name, parts) } : {}),
	};
}

/**
 * A series' rows by cohort, as PostHog's cohort breakdown has them: each row
 * once for each listed cohort its person is in now, and once for everyone;
 * each a line of its own, all kept. Each cohort reads the rows again.
 */
function byCohorts(
	ctx: Context,
	name: string,
	ctes: string[],
	scans: Scan[],
	cohorts: readonly CohortLine[],
): { ctes: string[]; scans: Scan[]; source: string; reads: number } {
	const each = cohorts.map((cohort) => {
		const where =
			cohort.plan === null
				? ""
				: `\n    WHERE r.ck IN (${membersSql(cohort.plan, ctx, filterSql)})`;
		return `SELECT r.*, ${literal(cohort.key)} AS v FROM ${name} r${where}`;
	});
	const reads = cohorts.length;
	return {
		ctes: [
			...ctes,
			`${name}_b AS (
    SELECT r.*, 0 AS kind, r.v AS bucket FROM (
    ${each.join("\n    UNION ALL\n    ")}
    ) r
)`,
		],
		scans: [
			...Array.from({ length: reads }, () => scans).flat(),
			...cohorts.flatMap((cohort) =>
				cohort.plan === null
					? []
					: filterScans({ type: "cohort", not_in: false, plan: cohort.plan }, ctx),
			),
		],
		source: `${name}_b`,
		reads,
	};
}

/**
 * Each binned part's range, as rows of the series' answer: kind 3, `mn{i}`
 * and `mx{i}`, which the answer names the bins by (`readTrend`).
 */
function rangeRows(ctx: Context, name: string, parts: readonly BreakdownPart[]): string {
	const index = Number(name.slice(1));
	return parts
		.flatMap((part, i) =>
			part.bins === undefined
				? []
				: ["mn", "mx"].map(
						(end) =>
							`SELECT ${index} AS series, 3 AS kind, '${end}${i}' AS bucket, CAST(NULL AS BIGINT) AS idx, CAST(${end}${i} AS DOUBLE) AS value FROM ${name}_mm`,
					),
		)
		.map((select) => `\nUNION ALL\n${select}`)
		.join("");
}

/**
 * One series of the first-time maths, as PostHog's
 * `FirstTimeForUserEventsQueryAlternator` has them. Each person counts once,
 * in the period of their first:
 *
 * - `first_time_for_user`: their first event of the name ever, where that
 *   event passes the filters — the earliest of all their events equal to the
 *   earliest in the window that passes. A person whose first event fails the
 *   filters is not counted at a later one that passes.
 * - `first_matching_event_for_user`: their first event of the name that
 *   passes the filters. The filters decide which events count at all, so
 *   only the events table can answer (`FirstsAsked.among`).
 *
 * Broken down by that event's value; where a person's first events share a
 * millisecond, by the least of theirs that pass. From every event there is,
 * or the first-seen table and the events since it was last checked
 * (`firsts.ts`).
 */
function firstBranch(
	ctx: Context,
	index: number,
	series: TrendSeriesSpec,
	math: "first_time_for_user" | "first_matching_event_for_user",
): Branch {
	const { query, given, row } = ctx;
	const name = `s${index}`;
	// An action is what the series' event is: the first is the first of it.
	const { actions, rest } = actionsApart(series.filters);
	const filters = allOf(query.filters, rest);
	const matchingOnly = math === "first_matching_event_for_user";
	const among = matchingOnly ? allOf(actions, filters) : actions;
	const matching = matchingOnly ? undefined : filters;
	const parts = query.breakdown?.cohorts ? undefined : query.breakdown?.parts;
	const read = [
		...filterProperties(among),
		...filterProperties(matching),
		...breakdownProperties(parts),
	];
	const current = ctx.current && read.some((property) => property.type === "person");
	const firsts = firstRows(
		{
			event: series.event,
			window: query.window,
			...(among ? { among } : {}),
			...(matching ? { matching } : {}),
			...(parts
				? {
						select: hasBins(parts)
							? rawPartsSql(parts, row)
							: [{ sql: breakdownSql(parts, row), as: "v" }],
						columns: parts.flatMap((part) => partColumns(part, row)),
						properties: breakdownProperties(parts),
					}
				: {}),
			row,
			current,
			...(series.group ? { actor: groupKeySql(series.group, "e.", ctx.dialect) } : {}),
			weighed: true,
		},
		given,
		`${name}_f`,
	);
	// The person, as many as their first stands for.
	const select = ["person", "min(w) AS w"];
	if (query.interval !== "total")
		select.unshift(`${indexSql(ctx, query.interval, "first_ts", query.zone)} AS idx`);
	if (ctx.actors) select.push("first_ts AS ts");
	// A cohort holds the person or not; the least value of theirs that pass; binned, the least of each part.
	if (query.breakdown?.cohorts) {
		if (series.group)
			throw new Error(
				"A cohort holds people: a first-time math of groups is not broken down by one",
			);
		select.push("person AS ck");
	} else if (parts) {
		if (hasBins(parts))
			select.push(...rawPartsSql(parts, row).map((raw) => `min(${raw.as}) AS ${raw.as}`));
		else select.push("min(v) AS v");
	}
	const rows = `${name} AS (
    SELECT ${select.join(", ")}
    FROM ${name}_f
    GROUP BY person, first_ts
)`;
	const are: RowsAre = { grouped: Boolean(series.group) };
	const broken = brokenDown(ctx, name, "dau", [...firsts.ctes, rows], firsts.scans, are);
	return {
		ctes: broken.ctes,
		select:
			selectOf(ctx, index, "dau", broken.source, Boolean(query.breakdown), are) +
			(broken.extra ?? ""),
		scans: broken.scans,
		persons: true,
		current: firsts.persons > 0,
		reads: broken.reads,
		sides: { overrides: firsts.overrides, persons: firsts.persons },
		...(firsts.derived ? { derived: firsts.derived } : {}),
		rollup: firsts.derived !== undefined,
		source: broken.source,
	};
}

/** One series, answered from the rollup: no filters, no breakdown, UTC days. */
function rollupBranch(
	ctx: Context,
	index: number,
	series: TrendSeriesSpec,
	math: TrendMath,
): Branch {
	const { query, given } = ctx;
	const family = familyOf(math);
	const name = `s${index}`;
	const active = family === "active" ? activeWindow(query, math) : null;
	const window: TimeWindow = active
		? { from: new Date(active.from), to: query.window.to }
		: query.window;
	if (!isUtc(query.zone)) return zonedRollupBranch(ctx, index, series, math, window, active);
	const needsPerson = math === "dau" || family !== "events";
	// Only what the series reads: R2 SQL reads no column the answer leaves
	// unused, and the estimate charges each one named.
	const counted = math === "total" || family === "per_actor";
	// A person counts as many as they stand for: their rows' least weight.
	const columns: RolledColumn[] = [
		"day",
		...(needsPerson ? (["person_key", "sample_interval"] as const) : []),
		...(counted ? (["events"] as const) : []),
		...(active ? (["last_ts"] as const) : []),
	];
	const rolled = rolledRows(
		window,
		columns,
		given,
		series.event === null ? undefined : [series.event],
		`${name}_rolled`,
	);
	const select: string[] = [];
	if (query.interval !== "total")
		select.push(`${indexSql(ctx, query.interval, "r.day", "UTC")} AS idx`);
	if (needsPerson) {
		select.push("coalesce(ov.person_key, r.person_key) AS person");
		select.push(`${weight("r")} AS w`);
	}
	if (counted) select.push("r.events");
	if (active) {
		select.push(`${indexGrainSql(ctx, "day", "r.day", "UTC")} AS g`);
		// Who was active since `recent`, which need not fall on a day: a row's
		// last event says whether its person was.
		select.push(`CASE WHEN r.last_ts >= ${timestampOf(active.recent)} THEN 1 ELSE 0 END AS recent`);
	}
	const join = needsPerson
		? "\n    LEFT JOIN overrides ov ON r.person_key = ov.from_person_key"
		: "";
	const rows = `${name} AS (
    SELECT ${select.join(", ")}
    FROM ${name}_rolled r${join}
)`;
	return {
		ctes: [rolled.cte, rows],
		select: selectOf(ctx, index, math, name, false, { rollup: true }),
		scans: rolled.scans,
		derived: { table: "rollup", window: rolled.window },
		persons: needsPerson,
		current: false,
		reads: 1,
		rollup: true,
	};
}

/**
 * One series of unique persons, from the rollup, cut in a zone other than
 * UTC. A row is a person's UTC day, and a UTC day touches at most two local
 * days — or weeks, or months — so its first and last events say every local
 * period its person was active in: the one of each. Three would take a local
 * day of 23 hours wholly inside a UTC day, which starts less than an hour
 * after UTC's midnight — an offset between −1 hour and none that no zone
 * has. Event counts cannot be split that way, so only the unique-person
 * maths come here (`rollable`).
 */
function zonedRollupBranch(
	ctx: Context,
	index: number,
	series: TrendSeriesSpec,
	math: TrendMath,
	window: TimeWindow,
	active: ReturnType<typeof activeWindow> | null,
): Branch {
	const { query, given } = ctx;
	const name = `s${index}`;
	// The UTC days the window's local days touch: from the one its start falls in.
	const from = new Date(Math.floor(window.from.getTime() / DAY_S / 1000) * DAY_S * 1000);
	const rolled = rolledRows(
		{ from, to: window.to },
		["day", "person_key", "sample_interval", "first_ts", "last_ts"],
		given,
		series.event === null ? undefined : [series.event],
		`${name}_rolled`,
	);
	const select = ["person", "w"];
	if (query.interval !== "total")
		select.push(`${indexSql(ctx, query.interval, "ts", query.zone)} AS idx`);
	if (active) {
		select.push(`${indexGrainSql(ctx, active.grain, "ts", query.zone)} AS g`);
		select.push(`CASE WHEN ts >= ${timestampOf(active.recent)} THEN 1 ELSE 0 END AS recent`);
	}
	const rows = `${name} AS (
    SELECT ${select.join(", ")}
    FROM (
        SELECT coalesce(ov.person_key, r.person_key) AS person, ${weight("r")} AS w,
            unnest(${ctx.dialect.array("r.first_ts", "r.last_ts")}) AS ts
        FROM ${name}_rolled r
        LEFT JOIN overrides ov ON r.person_key = ov.from_person_key
    ) t
    WHERE ts >= ${timestampOf(window.from.getTime())} AND ts < ${timestampOf(window.to.getTime())}
)`;
	return {
		ctes: [rolled.cte, rows],
		select: selectOf(ctx, index, math, name, false, { rollup: true }),
		scans: rolled.scans,
		derived: { table: "rollup", window: rolled.window },
		persons: true,
		current: false,
		reads: 1,
		rollup: true,
	};
}

/**
 * One series counting events, from the count table: its quarter hours, each
 * in the period its start falls in, in the question's zone. Exact in every
 * zone, since every zone's periods start on a UTC quarter hour.
 */
function countsBranch(ctx: Context, index: number, series: TrendSeriesSpec): Branch {
	const { query, given } = ctx;
	const name = `s${index}`;
	const counted = countedRows(
		query.window,
		given,
		series.event === null ? undefined : [series.event],
		`${name}_counted`,
	);
	const select = ["c.events"];
	if (query.interval !== "total") {
		select.unshift(`${indexSql(ctx, query.interval, "c.bucket", query.zone)} AS idx`);
	}
	const rows = `${name} AS (
    SELECT ${select.join(", ")}
    FROM ${name}_counted c
)`;
	return {
		ctes: [counted.cte, rows],
		select: selectOf(ctx, index, "total", name, false, { rollup: true }),
		scans: counted.scans,
		persons: false,
		current: false,
		reads: 1,
		derived: { table: "counts", window: counted.window },
		rollup: true,
	};
}

/** A grain's index, counted from the first period's start. */
function indexGrainSql(ctx: Context, grain: "hour" | "day", column: string, zone: string): string {
	const start = ctx.dialect.periodStart(grain, column, zone, ctx.query.week_start);
	return `CAST(round((date_part('epoch', ${start}) - ${ctx.base / 1000}) / ${grain === "hour" ? HOUR_S : DAY_S}) AS BIGINT)`;
}

function timestampOf(at: number): string {
	return `TIMESTAMP '${new Date(at).toISOString().replace("T", " ").replace("Z", "")}'`;
}

/** How a series' rows are read: of the rollup or the count table, a session at a time, of groups. */
interface RowsAre {
	rollup?: boolean;
	sessions?: boolean;
	grouped?: boolean;
}

/** What ranks a breakdown's values: the series' total, per value, weighted as the answer is. */
function rankMetric(
	ctx: Context,
	rows: string,
	math: TrendMath,
	index: number,
	are: RowsAre = {},
): string {
	const metric = measureSql(ctx, math, index, {
		...are,
		source: `(SELECT * FROM ${rows} WHERE v IS NOT NULL) r`,
		keys: ["v"],
		periods: false,
	});
	return `SELECT v, value AS metric FROM (${metric}) m`;
}

/**
 * A series' rows, in the shape every branch answers. `rollup` rows carry a
 * count of events each, `events`, where events rows are one event each; each
 * row, of any branch, how many events it stands for, `w`, or its person's
 * least where it is the rollup's (`measureSql`).
 */
function selectOf(
	ctx: Context,
	index: number,
	math: TrendMath,
	source: string,
	broken: boolean,
	are: RowsAre = {},
): string {
	const family = familyOf(math);
	const periods = ctx.query.interval !== "total";
	const kind = broken ? "kind" : "0";
	const bucket = broken ? "bucket" : "CAST(NULL AS VARCHAR)";
	const keys = broken ? ["kind", "bucket"] : [];
	const sets = (...extra: string[]) => `(${[...keys, ...extra].join(", ")})`;
	const head = `SELECT ${index} AS series, ${kind} AS kind, ${bucket} AS bucket`;
	const idx = periods ? "idx" : "CAST(NULL AS BIGINT)";
	// An actor's weight: a person's least, and a group's, which copies share, one.
	const actorWeight = are.grouped ? "1" : "min(w)";

	if (
		family === "events" &&
		math === "dau" &&
		ctx.query.cumulative &&
		periods &&
		!are.rollup &&
		!are.sessions
	) {
		// Each person once, in the first period they are in; over the window, each once.
		const first = [...keys, "person"].join(", ");
		return `${head}, idx, CAST(sum(w) AS DOUBLE) AS value
FROM (SELECT ${first}, min(idx) AS idx, ${actorWeight} AS w FROM ${source} WHERE person IS NOT NULL GROUP BY ${first}) f
GROUP BY GROUPING SETS (${sets("idx")}, ${sets()})`;
	}

	if (family !== "active" || !periods) {
		const measured = measureSql(ctx, math, index, { ...are, source, keys, periods });
		return `${head}, ${idx} AS idx, CAST(value AS DOUBLE) AS value
FROM (${measured}) m`;
	}

	// Active: where runs of activity start and end, and the recent people,
	// each run as many as its person stands for. A person active since
	// `recent` is so on their last day, which holds their latest event.
	const { span } = activeWindow(ctx.query, math);
	const partition = [...keys, "person"].join(", ");
	const name = `a${index}`;
	const lead = keys.map((key) => `${key}, `).join("");
	return `${head}, idx, CAST(value AS DOUBLE) AS value FROM (
    SELECT ${lead}
        CASE WHEN grouping(s) = 0 THEN s WHEN grouping(e) = 0 THEN e END AS idx,
        CASE WHEN grouping(s) = 0 THEN 0 WHEN grouping(e) = 0 THEN 1 ELSE 2 END AS part,
        CASE WHEN grouping(s) = 0 THEN sum(w) WHEN grouping(e) = 0 THEN -sum(w) ELSE coalesce(sum(CASE WHEN latest = 1 THEN w END), 0) END AS value
    FROM (
        SELECT ${lead}person, w,
            CASE WHEN next IS NULL THEN recent ELSE 0 END AS latest,
            CASE WHEN prev IS NULL OR g > prev + ${span} THEN g END AS s,
            CASE WHEN next IS NULL OR next > g + ${span} THEN g + ${span} END AS e
        FROM (
            SELECT ${lead}person, g, recent, min(dw) OVER (PARTITION BY ${partition}) AS w,
                lag(g) OVER (PARTITION BY ${partition} ORDER BY g) AS prev,
                lead(g) OVER (PARTITION BY ${partition} ORDER BY g) AS next
            FROM (
                SELECT ${lead}person, g, max(recent) AS recent, ${actorWeight} AS dw
                FROM ${source}
                GROUP BY ${[...keys, "person", "g"].join(", ")}
            ) days
        ) marked
    ) ${name}
    GROUP BY GROUPING SETS (${sets("s")}, ${sets("e")}, ${sets()})
) runs
WHERE part = 2 OR idx IS NOT NULL`;
}

/**
 * A trend's plan. Rows are `(series, kind, bucket, idx, value)`; see the
 * module's header for how each family's are read.
 */
export function trendQuery(input: TrendQuery, given: BuildOptions): QueryPlan {
	// The window as it is asked: rounded down to the roll interval, so the same
	// question asked twice is the same SQL, which is what the cache keys on.
	const query: TrendQuery = { ...input, window: quantizeWindow(input.window, given) };
	const b = built(given);
	const current = query.person_properties === "current";
	// Every group type a series reads, each with its alias; each branch joins its own.
	const groups = groupAliases(
		groupTypesOf([
			...filterProperties(query.filters),
			...query.series.flatMap((series) => [
				...filterProperties(series.filters),
				...(series.property ? [series.property] : []),
			]),
			...breakdownProperties(query.breakdown?.parts),
		]),
	);
	const ctx: Context = {
		...b,
		query,
		given,
		row: {
			dialect: b.dialect,
			events: "e.",
			...(current ? { current: "p.properties" } : {}),
			person: PERSON,
			tables: b,
			groups,
			session: "s.",
		},
		base: baseOf(query),
		current,
	};
	const branches = query.series.map((series, index) => {
		const math = effectiveMath(series.math, query.interval);
		if (math === "first_time_for_user" || math === "first_matching_event_for_user")
			return firstBranch(ctx, index, series, math);
		if (countable(ctx, series, math)) return countsBranch(ctx, index, series);
		return rollable(ctx, series, math)
			? rollupBranch(ctx, index, series, math)
			: eventsBranch(ctx, index, series, math);
	});
	const persons = branches.some((branch) => branch.persons);
	const anyCurrent = branches.some((branch) => branch.current);
	// One `overrides` for every series: from the first arrival any of them reads.
	const since = overridesSince(branches.flatMap((branch) => branch.scans));
	// The sessions a session property's math, filter or breakdown reads: once, for every series.
	const sessions = branches.some((branch) => branch.sessions)
		? sessionsCtes(query.window, b, sessionsAsked(query))
		: null;
	const ctes = [
		...(persons || anyCurrent ? [overridesCte(b, since)] : []),
		...(anyCurrent ? [personsNowCte(b)] : []),
		...(sessions?.ctes ?? []),
		// The exchange rates, once for every series converting its amounts.
		...(query.revenue?.rates && query.series.some((series) => series.currency)
			? [
					`${RATES_CTE} AS (\n    ${ratesView(query.revenue.rates.locations).sql[b.dialect.name]}\n)`,
				]
			: []),
		...branches.flatMap((branch) => branch.ctes),
	];
	const sql = `WITH ${ctes.join(",\n")}
${branches.map((branch) => branch.select).join("\nUNION ALL\n")}`;
	// Each read of a branch's rows reads `overrides` again, and `persons_now`
	// where the branch joins it: once, or twice with a breakdown's ranking.
	const evaluations = (per: (branch: Branch) => number) =>
		branches.reduce((n, branch) => n + per(branch) * branch.reads, 0);
	const scans = [
		...branches.flatMap((branch) => branch.scans),
		...(sessions ? [sessions.scan] : []),
		...sideScans(
			evaluations((branch) => (branch.persons ? (branch.sides?.overrides ?? 1) : 0)),
			evaluations((branch) => (branch.current ? (branch.sides?.persons ?? 1) : 0)),
			since,
		),
	];
	const rollup = branches.some((branch) => branch.rollup);
	// Each derived table read, over the span of what its branches read of it.
	const derived = (["rollup", "counts", "firsts"] as const).flatMap((table) => {
		const window = spanning(
			branches.flatMap((branch) =>
				branch.derived?.table === table ? [branch.derived.window] : [],
			),
		);
		return window ? [{ table, window }] : [];
	});
	const main = derived[0]?.table ?? "events";
	const events = scans.filter((scan) => scan.table === main);
	return {
		sql,
		reads: unique(events.flatMap((scan) => scan.columns)),
		tables: unique(scans.filter((scan) => !scan.ingest).map((scan) => scan.table)),
		source: rollup ? "rollup" : "raw",
		scans,
		...(derived.length ? { derived } : {}),
	};
}

/** What a trend's sessions are asked for: their channel type, where one is filtered or broken down by. */
function sessionsAsked(query: TrendQuery): { channel?: boolean } {
	const read = [
		...filterProperties(query.filters),
		...query.series.flatMap((series) => filterProperties(series.filters)),
		...breakdownProperties(query.breakdown?.parts),
	];
	const channel = read.some((p) => p.type === "session" && p.key === "$channel_type");
	return channel ? { channel: true } : {};
}

/** Which of a trend's numbers: a series, a period's, and a breakdown's line. */
export interface TrendCell {
	series: number;
	/** The period's index in `trendPeriods`; absent for `interval: "total"`. */
	period?: number;
	/** The line, with a breakdown: 0 a value, 1 events without the property, 2 "other". */
	kind?: 0 | 1 | 2;
	/** The value, for kind 0. */
	bucket?: string;
}

/**
 * Who a trend's number counts, as PostHog's `TrendsActorsQueryBuilder` has
 * them: each event the cell counts, with its person or group and time; the
 * people active in the days an active math looks back over; each person
 * counted by a first-time math, at their first. From the events always: the
 * derived tables keep no one.
 */
export function trendActorRows(input: TrendQuery, cell: TrendCell, given: BuildOptions): ActorRows {
	const query: TrendQuery = { ...input, window: quantizeWindow(input.window, given) };
	const series = query.series[cell.series];
	if (!series) throw new Error(`no series ${cell.series}`);
	const b = built(given);
	const current = query.person_properties === "current";
	const groups = groupAliases(
		groupTypesOf([
			...filterProperties(query.filters),
			...filterProperties(series.filters),
			...(series.property ? [series.property] : []),
			...breakdownProperties(query.breakdown?.parts),
		]),
	);
	const ctx: Context = {
		...b,
		query,
		given: { ...given, source: "raw" },
		row: {
			dialect: b.dialect,
			events: "e.",
			...(current ? { current: "p.properties" } : {}),
			person: PERSON,
			tables: b,
			groups,
			session: "s.",
		},
		base: baseOf(query),
		current,
		actors: true,
	};
	const math = effectiveMath(series.math, query.interval);
	const branch =
		math === "first_time_for_user" || math === "first_matching_event_for_user"
			? firstBranch(ctx, cell.series, series, math)
			: eventsBranch(ctx, cell.series, series, math);
	const where: string[] = [];
	if (familyOf(math) === "active") {
		if (cell.period === undefined) where.push("recent = 1");
		else {
			// The people its period counts: active in the grains up to its first, as `readTrend` adds them.
			const { grain, span } = activeWindow(query, math);
			const start = trendPeriods(query)[cell.period] as number;
			const zone = Zone.of(query.zone);
			const at =
				grain === "hour"
					? Math.round((start - ctx.base) / 3_600_000)
					: Math.round((zone.startOf(start, "day", query.week_start) - ctx.base) / 86_400_000);
			where.push(`g > ${at - span}`, `g <= ${at}`);
		}
	} else if (cell.period !== undefined) where.push(`idx = ${cell.period}`);
	if (query.breakdown && cell.kind !== undefined) {
		where.push(`kind = ${cell.kind}`);
		if (cell.kind === 0) {
			const { parts } = query.breakdown;
			// A binned part's value is its bounds, as PostHog picks a bin's actors.
			if (hasBins(parts)) where.push(...binnedCell(parts, cell.bucket ?? ""));
			else where.push(`bucket = ${literal(cell.bucket ?? "")}`);
		}
	}
	const since = overridesSince(branch.scans);
	return {
		ctes: [
			overridesCte(b, since),
			...(branch.current ? [personsNowCte(b)] : []),
			...(branch.sessions ? sessionsCtes(query.window, b, sessionsAsked(query)).ctes : []),
			...branch.ctes,
		],
		sql: `SELECT person AS actor, ts FROM ${branch.source}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`,
		scans: [
			...branch.scans,
			...(branch.sessions ? [sessionsCtes(query.window, b, sessionsAsked(query)).scan] : []),
			...sideScans(
				branch.reads * (branch.sides?.overrides ?? 1),
				branch.current ? branch.reads * (branch.sides?.persons ?? 1) : 0,
				since,
			),
		],
		...(series.group ? { group: series.group } : {}),
	};
}

/** A binned value's line, part by part: a bin by its bounds, the rest as they are. */
function binnedCell(parts: readonly BreakdownPart[], value: string): string[] {
	return breakdownValues(value, parts.length).map((part, i) => {
		const bins = (parts[i] as BreakdownPart).bins;
		if (bins === undefined) return part === null ? `b${i} IS NULL` : `b${i} = ${literal(part)}`;
		if (part === null) return `h${i} IS NULL`;
		const bounds = binBounds(part);
		if (!bounds) throw new Error(`\`${part}\` is not a bin`);
		return `h${i} >= ${sqlNumber(bounds[0])} AND h${i} < ${sqlNumber(bounds[1])}`;
	});
}

/** A number as SQL a double compares with: never exponent notation. */
function sqlNumber(value: number): string {
	return `CAST(${literal(String(value))} AS DOUBLE)`;
}

/** One line of a trend's answer: a series, or a series' breakdown value. */
export interface TrendLine {
	series: number;
	/** 0 a value (or no breakdown), 1 events without the property, 2 "other". */
	kind: 0 | 1 | 2;
	/** The breakdown value, for kind 0 with a breakdown. */
	bucket: string | null;
	/** One per period, in order: zero where nothing happened. */
	values: number[];
	/** The math over the whole window. */
	total: number;
}

export interface TrendAnswer {
	/** Each period's start, epoch ms. Empty for `total`. */
	periods: number[];
	lines: TrendLine[];
}

/**
 * The periods a trend lists: every one its window touches, cut in its zone.
 * The first may start before the window does, as its events are counted
 * only from the window's start.
 */
export function trendPeriods(
	query: Pick<TrendQuery, "window" | "interval" | "zone" | "week_start">,
): number[] {
	if (query.interval === "total") return [];
	// The window `trendQuery` asks, so no period is listed that it did not read.
	const asked = quantizeWindow(query.window);
	return Zone.of(query.zone).periods(
		{ from: asked.from.getTime(), to: asked.to.getTime() },
		query.interval,
		query.week_start,
	);
}

/**
 * A trend's rows, as its answer: per series, one line per breakdown value,
 * values ranked by total, then events without the property, then "other".
 */
export function readTrend(query: TrendQuery, rows: Array<Record<string, unknown>>): TrendAnswer {
	const periods = trendPeriods(query);
	const zone = Zone.of(query.zone);
	const base = baseOf(query);
	const lines: TrendLine[] = [];
	query.series.forEach((series, index) => {
		const math = effectiveMath(series.math, query.interval);
		const family = familyOf(math);
		const mine = rows.filter((row) => Number(row.series) === index);
		// Each binned part's range, which names its bins.
		const ranges = new Map<string, number>();
		const groups = new Map<string, { kind: 0 | 1 | 2; bucket: string | null; rows: typeof mine }>();
		for (const row of mine) {
			if (Number(row.kind) === 3) {
				ranges.set(String(row.bucket), Number(row.value));
				continue;
			}
			const kind = Number(row.kind) as 0 | 1 | 2;
			const bucket = row.bucket === null || row.bucket === undefined ? null : String(row.bucket);
			const key = `${kind}\u0000${bucket ?? ""}`;
			const group = groups.get(key) ?? { kind, bucket, rows: [] };
			group.rows.push(row);
			groups.set(key, group);
		}
		if (groups.size === 0 && !query.breakdown)
			groups.set("0\u0000", { kind: 0, bucket: null, rows: [] });
		for (const group of groups.values()) {
			const values = periods.map(() => 0);
			let total = 0;
			if (family === "active") {
				const { grain } = activeWindow(query, math);
				const deltas: Array<[number, number]> = [];
				for (const row of group.rows) {
					if (row.idx === null || row.idx === undefined) total = Number(row.value ?? 0);
					else deltas.push([Number(row.idx), Number(row.value ?? 0)]);
				}
				deltas.sort((a, b) => a[0] - b[0]);
				periods.forEach((start, i) => {
					const at =
						grain === "hour"
							? Math.round((start - base) / 3_600_000)
							: Math.round((zone.startOf(start, "day", query.week_start) - base) / 86_400_000);
					let sum = 0;
					for (const [idx, delta] of deltas) {
						if (idx > at) break;
						sum += delta;
					}
					values[i] = sum;
				});
			} else {
				for (const row of group.rows) {
					const value = row.value === null || row.value === undefined ? 0 : Number(row.value);
					if (row.idx === null || row.idx === undefined) total = value;
					else {
						const i = Number(row.idx);
						if (i >= 0 && i < values.length) values[i] = value;
					}
				}
			}
			if (query.cumulative) {
				for (let i = 1; i < values.length; i++) values[i] = (values[i] ?? 0) + (values[i - 1] ?? 0);
			}
			const bucket =
				group.kind === 0 &&
				group.bucket !== null &&
				query.breakdown &&
				hasBins(query.breakdown.parts)
					? binsNamed(query.breakdown.parts, group.bucket, ranges)
					: group.bucket;
			lines.push({ series: index, kind: group.kind, bucket, values, total });
		}
	});
	// A value with a part that has none after those whose every part has one, as ranked.
	const partial = (line: TrendLine) => (isPartial(line.bucket) ? 1 : 0);
	return {
		periods,
		lines: lines.sort(
			(a, b) =>
				a.series - b.series ||
				a.kind - b.kind ||
				partial(a) - partial(b) ||
				b.total - a.total ||
				compareText(a.bucket ?? "", b.bucket ?? ""),
		),
	};
}

/** A value's bins named by their bounds, from each binned part's range. */
function binsNamed(
	parts: readonly BreakdownPart[],
	value: string,
	ranges: ReadonlyMap<string, number>,
): string | null {
	const named = breakdownValues(value, parts.length).map((part, i) => {
		const bins = (parts[i] as BreakdownPart).bins;
		if (bins === undefined || part === null) return part;
		const min = ranges.get(`mn${i}`) ?? 0;
		const max = ranges.get(`mx${i}`) ?? 0;
		return binLabel(min, max, bins, binIndex(part));
	});
	return breakdownValue(named);
}

/** By code unit, as the engines order text: not by locale. */
function compareText(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}
