/**
 * A trend as the URL holds it, the question it asks (API.md §5.3), and the
 * lines its answer draws: each series of an event, or every event, counted
 * by a math, broken down by a property, against the period before. So a
 * trend is a link, and a saved insight opens back into one.
 */

import * as v from "valibot";

import type { AnswerTo, Question } from "../../lib/api.ts";
import type { Interval } from "../../lib/format.ts";
import { DEFAULT_RANGE, rangeOf } from "../../lib/search.ts";
import { rangeFrom } from "./window.ts";

export type TrendQuestion = Question<"trend">;

/** The maths the page offers, PostHog's, in its words: those after `sum` need a property. */
export const MATHS = {
	total: "Total count",
	dau: "Unique users",
	weekly_active: "Weekly active users",
	monthly_active: "Monthly active users",
	unique_session: "Unique sessions",
	first_time_for_user: "First-time users",
	sum: "Sum of",
	avg: "Average of",
	min: "Minimum of",
	max: "Maximum of",
	median: "Median of",
	p90: "90th percentile of",
	p95: "95th percentile of",
	p99: "99th percentile of",
} as const;
export type Math = keyof typeof MATHS;

/** The maths of a property's values, which need one. */
const OF_PROPERTY: ReadonlySet<Math> = new Set<Math>([
	"sum",
	"avg",
	"min",
	"max",
	"median",
	"p90",
	"p95",
	"p99",
]);
export const needsProperty = (math: Math) => OF_PROPERTY.has(math);

/** At most, as the API takes them. */
export const MOST_SERIES = 10;

/** A breakdown's values a trend keeps, ranked: the rest are one "other" line. */
export const BREAKDOWN_LIMIT = 10;

/** As many as the API keeps where a question says none: what a saved trend without a limit asks. */
const API_BREAKDOWN_LIMIT = 25;

/** How a trend is drawn: PostHog's three commonest, and its display names, so other clients agree. */
export const DISPLAYS = {
	line: { label: "Line", chart: "ActionsLineGraph" },
	bar: { label: "Bar", chart: "ActionsBar" },
	number: { label: "Number", chart: "BoldNumber" },
} as const;
export type Display = keyof typeof DISPLAYS;

export const displayOf = (chart: unknown): Display =>
	(Object.keys(DISPLAYS) as Display[]).find((display) => DISPLAYS[display].chart === chart) ??
	"line";

export const INTERVALS = ["hour", "day", "week", "month"] as const;

const Name = v.pipe(v.string(), v.minLength(1), v.maxLength(400));

const SeriesSearch = v.object({
	/** An event's name; null for every event. */
	event: v.nullable(Name),
	math: v.picklist(Object.keys(MATHS) as Math[]),
	property: v.optional(Name),
});
export type SeriesSearch = v.InferOutput<typeof SeriesSearch>;

const BreakdownSearch = v.object({ type: v.picklist(["event", "person"]), property: Name });
export type BreakdownSearch = v.InferOutput<typeof BreakdownSearch>;

/**
 * The search the trends page keeps. What doesn't parse is dropped, so a
 * shared link always opens; page views counted, by default.
 */
export const TrendSearch = v.object({
	series: v.fallback(
		v.optional(v.pipe(v.array(SeriesSearch), v.minLength(1), v.maxLength(MOST_SERIES))),
		undefined,
	),
	breakdown: v.fallback(v.optional(BreakdownSearch), undefined),
	/** A saved trend's own `breakdown_limit`, kept where it isn't the page's. */
	limit: v.fallback(
		v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000))),
		undefined,
	),
	compare: v.fallback(v.optional(v.boolean()), undefined),
	display: v.fallback(v.optional(v.picklist(Object.keys(DISPLAYS) as Display[])), undefined),
	interval: v.fallback(v.optional(v.picklist(INTERVALS)), undefined),
	insight: v.fallback(v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))), undefined),
});
export type TrendSearch = v.InferOutput<typeof TrendSearch>;

export const DEFAULT_SERIES: readonly SeriesSearch[] = [{ event: "$pageview", math: "total" }];

/** The question a trend asks: a number asks the window's total, and lines its periods. */
export function trendQuestion(
	search: TrendSearch,
	from: string,
	interval: Interval,
): TrendQuestion {
	const series = search.series ?? DEFAULT_SERIES;
	return {
		kind: "trend",
		window: { from },
		interval: search.display === "number" ? "total" : (search.interval ?? interval),
		series: series.map((one) => ({
			event: one.event,
			math: one.math,
			...(needsProperty(one.math) && one.property ? { math_property: one.property } : {}),
		})),
		...(search.breakdown
			? {
					breakdowns: [{ type: search.breakdown.type, property: search.breakdown.property }],
					// As many lines as a chart keeps legible, the rest one "other"; a saved trend's own, kept.
					breakdown_limit: search.limit ?? BREAKDOWN_LIMIT,
				}
			: {}),
		...(search.compare ? { compare: true } : {}),
	};
}

/** Whether every series can be asked: a property's math with its property. */
export const askable = (series: readonly SeriesSearch[]) =>
	series.every((one) => !needsProperty(one.math) || Boolean(one.property));

/** How a name says its events: as sent, or on a screen by their labels (`eventLabel`). */
export type Say = (event: string) => string;
const asSent: Say = (event) => event;

/** A series as a person reads it: "Unique users of $pageview", "Sum of revenue in purchase". */
export function seriesName(series: SeriesSearch, say = asSent) {
	const event = series.event === null ? "any event" : say(series.event);
	if (needsProperty(series.math))
		return `${MATHS[series.math]} ${series.property ?? "…"} in ${event}`;
	if (series.math === "total") return series.event === null ? "All events" : event;
	return `${MATHS[series.math]} of ${event}`;
}

/** What an insight of the trend is called where no one named it. */
export const trendName = (search: TrendSearch, say = asSent) =>
	(search.series ?? DEFAULT_SERIES).map((one) => seriesName(one, say)).join(" and ") +
	(search.breakdown ? ` by ${search.breakdown.property}` : "");

/** A line drawn: a series, or one of its breakdown's values, with the period before's beside it. */
export interface TrendLine {
	key: string;
	label: string;
	/** Its series, by place, and its breakdown's value, as the actors question names a line. */
	series: number;
	breakdown?: (string | null)[] | null | undefined;
	other?: boolean | undefined;
	values: readonly number[];
	total: number;
	previous?: readonly number[];
	previousTotal?: number;
}

type TrendResults = NonNullable<AnswerTo<TrendQuestion>["results"]>;
type AnsweredSeries = TrendResults["series"][number];

/**
 * A breakdown's value as a line is named by it, a trend's, a funnel's or a
 * retention's: "Other" for the rest, "(none)" for events without the
 * property; null where the answer has no breakdown.
 */
export const breakdownLabel = (one: {
	breakdown?: readonly (string | null)[] | null | undefined;
	other?: boolean | undefined;
}) =>
	one.other
		? "Other"
		: one.breakdown == null
			? null
			: one.breakdown
					.map((value) => (value === null || value === "" ? "(none)" : value))
					.join(", ");

const keyOf = (one: Pick<AnsweredSeries, "series" | "breakdown" | "other">) =>
	`${one.series}:${one.other ? "other" : JSON.stringify(one.breakdown ?? null)}`;

/**
 * Each line of an answer, in its order: a series' label, or its value of
 * the breakdown; with the series' own name where there are several.
 */
export function linesOf(
	results: TrendResults | null | undefined,
	names: readonly string[],
): TrendLine[] {
	if (!results) return [];
	const before = new Map((results.previous?.series ?? []).map((one) => [keyOf(one), one]));
	const several = new Set(results.series.map((one) => one.series)).size > 1;
	return results.series.map((one) => {
		const value = breakdownLabel(one);
		const name = names[one.series] ?? one.label;
		const previous = before.get(keyOf(one));
		return {
			key: keyOf(one),
			label: value === null ? name : several ? `${name}: ${value}` : value,
			series: one.series,
			breakdown: one.breakdown,
			other: one.other,
			values: one.values,
			total: one.total,
			...(previous ? { previous: previous.values, previousTotal: previous.total } : {}),
		};
	});
}

/** Percent change from the period before; null where it had none. */
export const changeOf = (now: number, before: number | undefined) =>
	before === undefined || before === 0 ? null : Math.round(((now - before) / before) * 100);

/** The math's figures as a person reads them: a count whole, an average to two places. */
export const isCount = (math: Math) => !needsProperty(math);

/**
 * The search that reopens a saved trend in the page, where the page can say
 * all of it: one breakdown by an event's or a person's property, the maths
 * it offers, no filters or formulas. Null otherwise: it is shown, not edited.
 */
export function trendSearchOf(
	question: Record<string, unknown>,
	chart?: unknown,
): (TrendSearch & { range: string | undefined }) | null {
	const parsed = v.safeParse(
		v.object({
			kind: v.literal("trend"),
			window: v.optional(v.object({ from: v.optional(v.string()), to: v.optional(v.string()) })),
			interval: v.optional(v.picklist([...INTERVALS, "total"])),
			series: v.array(
				v.strictObject({
					event: v.optional(v.nullable(v.string())),
					math: v.optional(v.string()),
					math_property: v.optional(v.string()),
				}),
			),
			breakdowns: v.optional(
				v.array(v.strictObject({ type: v.string(), property: v.optional(v.string()) })),
			),
			breakdown_limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000))),
			compare: v.optional(v.boolean()),
		}),
		question,
	);
	if (!parsed.success) return null;
	const known = new Set([
		"v",
		"kind",
		"window",
		"interval",
		"series",
		"breakdowns",
		"breakdown_limit",
		"compare",
	]);
	if (Object.keys(question).some((key) => !known.has(key))) return null;
	const asked = parsed.output;
	const range = rangeFrom(asked.window);
	if (range === null) return null;
	const series: SeriesSearch[] = [];
	for (const one of asked.series) {
		const math = (one.math ?? "total") as Math;
		if (!(math in MATHS) || one.event === undefined) return null;
		if (needsProperty(math) !== (one.math_property !== undefined)) return null;
		series.push({
			event: one.event,
			math,
			...(one.math_property ? { property: one.math_property } : {}),
		});
	}
	if (!series.length || series.length > MOST_SERIES) return null;
	const [breakdown, ...more] = asked.breakdowns ?? [];
	if (more.length) return null;
	if (breakdown && !(["event", "person"].includes(breakdown.type) && breakdown.property))
		return null;
	const display = displayOf(chart);
	const total = asked.interval === "total";
	const interval = asked.interval ?? "day";
	// Its own limit, the API's where it says none: kept, so saving it back keeps as many lines.
	const limit = asked.breakdown_limit ?? API_BREAKDOWN_LIMIT;
	return {
		series,
		...(breakdown
			? {
					breakdown: {
						type: breakdown.type as "event" | "person",
						property: breakdown.property as string,
					},
					...(limit === BREAKDOWN_LIMIT ? {} : { limit }),
				}
			: {}),
		...(asked.compare ? { compare: true } : {}),
		...(total ? { display: "number" } : display === "line" ? {} : { display }),
		...(interval !== "total" && interval !== rangeOf(range ?? DEFAULT_RANGE).interval
			? { interval }
			: {}),
		range,
	};
}
