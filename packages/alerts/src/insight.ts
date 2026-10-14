/**
 * What the alert rules read of the insight an alert watches. PostHog reads
 * these off its query (`TrendsQuery`, `FunnelsQuery`, unwrapped from their
 * node wrappers, at `6e7cc9f`); whatever holds the question here reads them
 * off it, so these rules need no question shape of their own.
 */

import type { IntervalType } from "./types.ts";

export interface TrendsInsightFacts {
	kind: "TrendsQuery";
	/** The grouping interval: a day when unset, PostHog's default. */
	interval?: IntervalType | null;
	/** PostHog's `trendsFilter.display`, a `ChartDisplayType` (`ActionsLineGraph`, `BoldNumber`, …). */
	display?: string | null;
	/** Whether it breaks down by anything. */
	hasBreakdown?: boolean;
	/** Whether it compares to a previous period (`compareFilter.compare`). */
	compare?: boolean;
	/** The days of the week it keeps (`dateRange.daysOfWeek`, 0 Sunday), when it keeps only some. */
	daysOfWeek?: readonly number[] | null;
	/** How many series it asks: what `series_index` counts where it has no formulas. */
	seriesCount?: number;
	/** How many formulas it has (`trendsFilter.formulaNodes`): where any, what `series_index` counts. */
	formulaCount?: number;
}

export interface FunnelsInsightFacts {
	kind: "FunnelsQuery";
	/** The grouping interval of a historical-trend funnel: a day when unset. */
	interval?: IntervalType | null;
	/** `funnelsFilter.funnelVizType`: `steps` when unset, `trends`, `time_to_convert` or `flow`. */
	funnelVizType?: string | null;
	/** How many steps it has: its series, exclusions apart. */
	stepCount?: number;
}

export type InsightFacts =
	| TrendsInsightFacts
	| FunnelsInsightFacts
	| { kind: "HogQLQuery" }
	| { kind: "MetricsQuery" };

/** The displays whose answer is one number per series rather than a line (`NON_TIME_SERIES_DISPLAY_TYPES`). */
export const NON_TIME_SERIES_DISPLAY_TYPES: ReadonlySet<string> = new Set([
	"BoldNumber",
	"ActionsPie",
	"ActionsDonut",
	"ActionsBarValue",
	"ActionsTable",
	"WorldMap",
]);

/** Whether a trend's answer is a value per series rather than a time series (`is_non_time_series_trend`). */
export const isNonTimeSeriesTrend = (insight: TrendsInsightFacts): boolean =>
	insight.display != null && NON_TIME_SERIES_DISPLAY_TYPES.has(insight.display);
