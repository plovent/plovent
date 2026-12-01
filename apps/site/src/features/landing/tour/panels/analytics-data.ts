/**
 * The analytics panel's numbers: the dashboard demo's seeded week, counted
 * three ways and broken down two, with the visitor's own landed events added
 * to today. Same seed, same week, so the two demos agree.
 */

import type { LiveEntry } from "../../../../lib/live/live.ts";
import {
	type Day,
	FUNNEL_BASE,
	sampleWeek,
} from "../../../../components/dashboard-demo/sample-data.ts";

export type Metric = "pageviews" | "visitors" | "tour_tab";
export type Breakdown = "none" | "browser" | "source";

export const METRICS: ReadonlyArray<{ value: Metric; label: string }> = [
	{ value: "pageviews", label: "Pageviews" },
	{ value: "visitors", label: "Unique visitors" },
	{ value: "tour_tab", label: "tour_tab" },
];

export const BREAKDOWNS: ReadonlyArray<{ value: Breakdown; label: string }> = [
	{ value: "none", label: "Total" },
	{ value: "browser", label: "Browser" },
	{ value: "source", label: "Source" },
];

/** Each breakdown's property, its three largest values and their usual shares; the rest is Other. */
const SPLITS = {
	browser: {
		property: "$browser",
		column: "browser",
		values: ["Chrome", "Safari", "Firefox"],
		shares: [0.55, 0.25, 0.08],
	},
	source: {
		property: "$referring_domain",
		column: "source",
		values: ["$direct", "google.com", "github.com"],
		shares: [0.42, 0.26, 0.11],
	},
} as const;

export interface Series {
	readonly key: string;
	readonly label: string;
	/** Which of the chart's four fills it takes. */
	readonly tone: 1 | 2 | 3 | 4;
}

export interface ChartDay {
	readonly date: Date;
	readonly partial: boolean;
	/** One value a series, in the series' order. */
	readonly values: readonly number[];
	/** The visitor's own landed events in it, and the series they fall in. */
	readonly yours: number;
	readonly yourSeries: number | null;
}

/** A day's count of the metric, before any breakdown. */
const countOf = (metric: Metric, day: Day, i: number) => {
	// The same small wobble every visit, so visitors aren't a fixed share of views.
	const wobble = 1 + Math.sin(i * 2.1 + 0.4) * 0.04;
	if (metric === "pageviews") return day.views;
	if (metric === "visitors") return Math.round(day.views * 0.31 * wobble);
	return Math.round(day.custom * 0.17 * wobble);
};

const isMetric = (metric: Metric, entry: LiveEntry) =>
	metric === "tour_tab" ? entry.event === "tour_tab" : entry.event === "$pageview";

export const week = () => sampleWeek();

/** The chart's series and days for a metric and breakdown, with the visitor's landed events in today. */
export function chartData(
	days: readonly Day[],
	metric: Metric,
	breakdown: Breakdown,
	landed: readonly LiveEntry[],
): { series: Series[]; days: ChartDay[] } {
	const mine =
		metric === "visitors" ? landed.slice(0, 1) : landed.filter((e) => isMetric(metric, e));
	// A visitor counts once however many events they sent: any landed event makes them one.
	const yours = metric === "visitors" ? (landed.length ? 1 : 0) : mine.length;
	const split = breakdown === "none" ? null : SPLITS[breakdown];
	const series: Series[] = split
		? [
				...split.values.map((value, i) => ({
					key: value,
					label: value,
					tone: (i + 1) as Series["tone"],
				})),
				{ key: "other", label: "Other", tone: 4 },
			]
		: [{ key: "all", label: METRICS.find((m) => m.value === metric)?.label ?? metric, tone: 1 }];
	const own = mine[0]?.properties[split?.property ?? ""];
	const ownIndex = split
		? (() => {
				const at = split.values.findIndex((value) => value === own);
				return at === -1 ? 3 : at;
			})()
		: 0;
	return {
		series,
		days: days.map((day, i) => {
			const total = countOf(metric, day, i);
			const extra = day.partial ? yours : 0;
			if (!split) {
				return {
					date: day.date,
					partial: day.partial,
					values: [total + extra],
					yours: extra,
					yourSeries: extra ? 0 : null,
				};
			}
			const parts = split.shares.map((share, s) =>
				Math.round(total * share * (1 + Math.sin(i * 1.7 + s * 2.3) * 0.06)),
			);
			const values = [...parts, Math.max(0, total - parts.reduce((a, b) => a + b, 0))];
			if (extra) values[ownIndex] = (values[ownIndex] ?? 0) + extra;
			return {
				date: day.date,
				partial: day.partial,
				values,
				yours: extra,
				yourSeries: extra ? ownIndex : null,
			};
		}),
	};
}

/** The same question in Basin SQL, over the events table, as the SQL screen would run it. */
export function sqlFor(metric: Metric, breakdown: Breakdown): string {
	const split = breakdown === "none" ? null : SPLITS[breakdown];
	const event = metric === "tour_tab" ? "tour_tab" : "$pageview";
	const count =
		metric === "visitors"
			? "count(DISTINCT person_id) AS visitors"
			: `count(*) AS ${metric === "tour_tab" ? "events" : "pageviews"}`;
	const lines = ["-- Range: the last 7 days", "SELECT", "  date_trunc('day', timestamp) AS day,"];
	if (split) {
		const list = split.values.map((v) => `'${v}'`).join(", ");
		lines.push(
			`  CASE WHEN properties.${split.property} IN (${list})`,
			`    THEN properties.${split.property} ELSE 'Other' END AS ${split.column},`,
		);
	}
	lines.push(
		`  ${count}`,
		"FROM events",
		`WHERE event = '${event}'`,
		split ? `GROUP BY day, ${split.column}` : "GROUP BY day",
		"ORDER BY day",
	);
	return lines.join("\n");
}

/** The landing funnel, as the visitor's own events place them on it. */
export const FUNNEL = [
	{ key: "viewed", label: "Viewed the landing page", share: 1 },
	{ key: "tour", label: "Reached the feature tour", share: 0.41 },
	{ key: "tried", label: "Tried one of its panels", share: 0.19 },
	{ key: "acted", label: "Clicked Sign in or the docs", share: 0.068 },
] as const;

export { FUNNEL_BASE };

/** Which funnel steps the visitor has done, in order: a step counts only after the one before it. */
export function reachedSteps(entries: readonly LiveEntry[]): Set<(typeof FUNNEL)[number]["key"]> {
	const did = {
		viewed: entries.some((e) => e.event === "$pageview"),
		tour: entries.some(
			(e) =>
				e.event === "tour_tab" ||
				(e.event === "section_viewed" && e.properties.section === "features"),
		),
		tried: entries.some((e) => e.event.startsWith("tour_") && e.event !== "tour_tab"),
		acted: entries.some((e) => e.event === "cta_clicked" && e.properties.cta !== "hero_tour"),
	};
	const out = new Set<(typeof FUNNEL)[number]["key"]>();
	for (const step of FUNNEL) {
		if (!did[step.key]) break;
		out.add(step.key);
	}
	return out;
}
