/**
 * When an alert left without `check_ongoing_interval` gets it turned on, as
 * PostHog decides (`should_default_check_ongoing_interval`,
 * `products/alerts/backend/evaluation/validation.py` at `6e7cc9f`): when it
 * is checked more often than its insight groups, since a completed bucket
 * would otherwise be re-checked, frozen, until the next one closes; and only
 * where the toggle is valid — a time-series trend with an absolute or
 * increase condition and an upper bound (an ongoing bucket only
 * under-counts, so a lower bound would fire on every partial one), or a
 * historical-trend funnel.
 */

import { REAL_TIME_CADENCE_MINUTES } from "./schedule.ts";
import { type InsightFacts, isNonTimeSeriesTrend } from "./insight.ts";
import {
	type AlertCalculationInterval,
	type IntervalType,
	isAlertCalculationInterval,
	isAlertConditionType,
} from "./types.ts";

/** How long each cadence is, in minutes, a month being 30 days. */
export const CADENCE_DURATION_MINUTES: Record<AlertCalculationInterval, number> = {
	real_time: REAL_TIME_CADENCE_MINUTES,
	every_15_minutes: 15,
	hourly: 60,
	daily: 60 * 24,
	weekly: 60 * 24 * 7,
	monthly: 60 * 24 * 30,
};

/** How long each insight interval is, in minutes. */
export const INTERVAL_DURATION_MINUTES: Record<IntervalType, number> = {
	second: 1 / 60,
	minute: 1,
	hour: 60,
	day: 60 * 24,
	week: 60 * 24 * 7,
	month: 60 * 24 * 30,
	quarter: 60 * 24 * 30 * 3,
	year: 60 * 24 * 365,
};

const cadenceFinerThanInterval = (
	cadence: AlertCalculationInterval,
	interval: IntervalType | null | undefined,
) => CADENCE_DURATION_MINUTES[cadence] < INTERVAL_DURATION_MINUTES[interval ?? "day"];

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a threshold, as given, parses and has an upper bound. */
function hasUpperBound(threshold: unknown): boolean {
	if (!isObject(threshold) || (threshold.type !== "absolute" && threshold.type !== "percentage")) {
		return false;
	}
	const bounds = threshold.bounds;
	return isObject(bounds) && bounds.upper != null;
}

/** Whether a condition, as given, is PostHog's `AlertCondition`: a known type and nothing else. */
function conditionType(condition: unknown): string | null {
	if (!isObject(condition) || Object.keys(condition).some((key) => key !== "type")) return null;
	return isAlertConditionType(condition.type) ? condition.type : null;
}

export function shouldDefaultCheckOngoingInterval(args: {
	insight: InsightFacts;
	/** The alert's config as given: a `TrendsAlertConfig` or a `FunnelsAlertConfig` can default. */
	config: unknown;
	condition: unknown;
	/** The threshold's configuration as given (`InsightThreshold`). */
	threshold: unknown;
	calculationInterval: string | null;
}): boolean {
	const { insight, config, calculationInterval } = args;
	if (!isObject(config) || calculationInterval === null) return false;
	if (!isAlertCalculationInterval(calculationInterval)) return false;
	const cadence = calculationInterval;

	if (config.type === "TrendsAlertConfig") {
		if (insight.kind !== "TrendsQuery") return false;
		const type = conditionType(args.condition);
		if (type === null || isNonTimeSeriesTrend(insight)) return false;
		if (type !== "absolute_value" && type !== "relative_increase") return false;
		return cadenceFinerThanInterval(cadence, insight.interval) && hasUpperBound(args.threshold);
	}

	if (config.type === "FunnelsAlertConfig") {
		if (insight.kind !== "FunnelsQuery") return false;
		// Time-series funnels only: a steps funnel has no periods, and a
		// time-to-convert or flow funnel cannot carry an alert at all.
		if (insight.funnelVizType !== "trends") return false;
		return cadenceFinerThanInterval(cadence, insight.interval);
	}

	return false;
}
