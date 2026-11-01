/**
 * What an alert reads of the Plovent question its insight saves (API.md
 * §5.29): whether it can carry an alert at all, PostHog's `alertable_query_kind`
 * (`products/product_analytics/backend/models/insight.py` at `6e7cc9f`); the
 * facts PostHog's alert rules read off a query, read off the question; and
 * the question a check asks, PostHog's date range override written as a
 * `window`.
 *
 * Of the kinds an insight saves, trends, funnels, SQL and metrics can carry
 * an alert, as PostHog's `TrendsQuery`, `FunnelsQuery`, `HogQLQuery` and
 * `MetricsQuery` can (at `019dfc5109`). A trend drawn as a box plot, a
 * calendar heatmap or a slope answers something other than lines, and
 * cannot. A trend over `interval: "total"` is PostHog's non-time-series
 * trend: one value a series.
 */

import { lookbackIntervalsFor, trailingWindow } from "./contract.ts";
import type { InsightFacts } from "./insight.ts";
import type { AlertCondition, IntervalType } from "./types.ts";

/** The question kinds an alert can watch. */
export const ALERTABLE_KINDS = ["trend", "funnel", "sql", "metrics"] as const;

/** PostHog's refusal of an insight whose query cannot carry an alert. */
export const ALERTS_NOT_SUPPORTED = "Alerts are not supported for this insight.";

/** A trend's displays that answer otherwise than lines. */
const NOT_LINES = new Set(["box_plot", "calendar_heatmap", "slope"]);

/** A display PostHog draws as one value a series: what a total trend is, as PostHog's rules read it. */
const ONE_VALUE_DISPLAY = "BoldNumber";

const TREND_INTERVALS = new Set<string>(["hour", "day", "week", "month"]);

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const countOf = (value: unknown): number => (Array.isArray(value) ? value.length : 0);

/**
 * The facts PostHog's alert rules read off an insight's query, read off a
 * saved question; null for a question that cannot carry an alert. The
 * question is one the API has read: its shape is not checked again here.
 */
export function insightFacts(question: Record<string, unknown>): InsightFacts | null {
	if (question.kind === "trend") {
		if (typeof question.display === "string" && NOT_LINES.has(question.display)) return null;
		const interval = typeof question.interval === "string" ? question.interval : "day";
		const total = interval === "total";
		// PostHog's days are 0 Sunday to 6, these ISO's, 1 Monday to 7: only how many is read.
		const days = Array.isArray(question.days_of_week)
			? question.days_of_week.map((day) => Number(day) % 7)
			: null;
		return {
			kind: "TrendsQuery",
			interval: total || !TREND_INTERVALS.has(interval) ? null : (interval as IntervalType),
			display: total ? ONE_VALUE_DISPLAY : null,
			hasBreakdown: countOf(question.breakdowns) > 0,
			compare: question.compare === true || typeof question.compare_to === "string",
			daysOfWeek: days,
			seriesCount: countOf(question.series),
			formulaCount: countOf(question.formulas),
		};
	}
	if (question.kind === "funnel") {
		return {
			kind: "FunnelsQuery",
			interval:
				typeof question.interval === "string" && TREND_INTERVALS.has(question.interval)
					? (question.interval as IntervalType)
					: "day",
			funnelVizType: typeof question.view === "string" ? question.view : "steps",
			stepCount: countOf(question.steps),
		};
	}
	if (question.kind === "sql") return { kind: "HogQLQuery" };
	if (question.kind === "metrics") return { kind: "MetricsQuery" };
	return null;
}

/** Whether a saved question can carry an alert. */
export const isAlertable = (question: unknown): boolean =>
	isObject(question) && insightFacts(question) !== null;

/**
 * The window a threshold check asks for, PostHog's override of its date
 * range, or null to ask the insight's own: a time-series trend's last
 * intervals (two, three for a relative condition, and the delay's), a
 * relative funnel trend's last three so it always has a period before to
 * compare with; a total trend and any other funnel read their own.
 */
export function thresholdWindow(
	facts: InsightFacts,
	condition: AlertCondition,
	delay: number,
): { from: string } | null {
	if (facts.kind === "TrendsQuery") {
		if (facts.display === ONE_VALUE_DISPLAY) return null;
		return trailingWindow(facts.interval ?? "day", lookbackIntervalsFor(condition) + delay);
	}
	// SQL owns its window; a metrics check asks its buckets (`metrics.ts`).
	if (facts.kind !== "FunnelsQuery" || condition.type === "absolute_value") return null;
	return trailingWindow(facts.interval ?? "day", lookbackIntervalsFor(condition));
}

/**
 * The question a check asks: the saved one, its `window` replaced where a
 * window is given, and never compared with the period before — a check
 * reads the window's own lines, as PostHog's funnel alerts keep only the
 * current period's rows. A trend reads each event once (`dedupe`): a check
 * reads the last periods, today's among them, whose copies of an event
 * stored twice the daily job has yet to drop, and a copy must not breach a
 * threshold. It pays for reading `event_id` over those periods.
 */
export function checkQuestion(
	question: Record<string, unknown>,
	window: { from: string } | null,
): Record<string, unknown> {
	const { compare: _compare, compare_to: _compareTo, ...asked } = question;
	const once = question.kind === "trend" ? { ...asked, dedupe: true } : asked;
	return window ? { ...once, window } : once;
}
