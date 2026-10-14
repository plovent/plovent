/**
 * PostHog's alert shapes and enums (`posthog/schema.py` and
 * `posthog/schema_enums.py` at `6e7cc9f`), with the field names PostHog's
 * API reads and writes.
 */

/** An alert's state: these exact strings are stored and answered. */
export const ALERT_STATES = ["Firing", "Not firing", "Errored", "Snoozed"] as const;
export type AlertState = (typeof ALERT_STATES)[number];

/** How often an alert is checked. */
export const ALERT_CALCULATION_INTERVALS = [
	"real_time",
	"every_15_minutes",
	"hourly",
	"daily",
	"weekly",
	"monthly",
] as const;
export type AlertCalculationInterval = (typeof ALERT_CALCULATION_INTERVALS)[number];

export const isAlertCalculationInterval = (value: unknown): value is AlertCalculationInterval =>
	typeof value === "string" && (ALERT_CALCULATION_INTERVALS as readonly string[]).includes(value);

export const ALERT_CONDITION_TYPES = [
	"absolute_value",
	"relative_increase",
	"relative_decrease",
] as const;
export type AlertConditionType = (typeof ALERT_CONDITION_TYPES)[number];

export const isAlertConditionType = (value: unknown): value is AlertConditionType =>
	typeof value === "string" && (ALERT_CONDITION_TYPES as readonly string[]).includes(value);

export interface AlertCondition {
	type: AlertConditionType;
}

/** Whether bounds are compared as absolute values or as a change from the interval before. */
export type InsightThresholdType = "absolute" | "percentage";

export interface InsightsThresholdBounds {
	/** The alert fires when the value drops below this number. */
	lower?: number | null;
	/** The alert fires when the value exceeds this number. */
	upper?: number | null;
}

export interface InsightThreshold {
	type: InsightThresholdType;
	/** A percentage threshold's bounds are fractions: 0.2 is 20%. */
	bounds?: InsightsThresholdBounds | null;
}

/** An insight's grouping interval (`IntervalType`). */
export type IntervalType =
	| "second"
	| "minute"
	| "hour"
	| "day"
	| "week"
	| "month"
	| "quarter"
	| "year";

export type FunnelConversionMetric = "conversion_from_start" | "conversion_from_previous";
export type HogQLAlertEvaluation = "last_row" | "first_row" | "any_row";

export interface TrendsAlertConfig {
	type: "TrendsAlertConfig";
	/** Zero-based index of the series in the insight's query to monitor. */
	series_index: number;
	check_ongoing_interval?: boolean | null;
}

export interface FunnelsAlertConfig {
	type: "FunnelsAlertConfig";
	metric: FunnelConversionMetric;
	/** Null is the last step: the overall conversion. */
	funnel_step?: number | null;
	check_ongoing_interval?: boolean | null;
}

export interface HogQLAlertConfig {
	type: "HogQLAlertConfig";
	evaluation: HogQLAlertEvaluation;
	column?: string | null;
	label_column?: string | null;
}

export interface MetricsAlertConfig {
	type: "MetricsAlertConfig";
	check_ongoing_interval?: boolean | null;
}

export type AlertConfig =
	| TrendsAlertConfig
	| FunnelsAlertConfig
	| HogQLAlertConfig
	| MetricsAlertConfig;

/** Transforms applied before detection, in this order: smoothing, then differencing; lags only lengthen the history fetched. */
export interface PreprocessingConfig {
	/** Any non-zero value runs one first-difference pass, whatever its number. */
	diffs_n?: number | null;
	/** A trailing moving average over this many points. */
	smooth_n?: number | null;
	/** Lag columns for PyOD's multivariate models. */
	lags_n?: number | null;
}

/**
 * What every statistical detector reads. A null reads as the default here:
 * PostHog's API stores the schema's dump, nulls included, and its
 * detectors' `config.get(key, default)` would then hand the null on.
 */
interface StatisticalDetectorFields {
	/** The anomaly probability a point must exceed; 0.95 by default (the schema's "0.9" is not the code's). */
	threshold?: number | null;
	/** The points before the scored one that it is measured against; 30 by default. */
	window?: number | null;
	preprocessing?: PreprocessingConfig | null;
	/** Points held out of the window, the scored one among them; 1, the only value PostHog's API lets through. */
	training_offset_n?: number | null;
}

export interface ZScoreDetectorConfig extends StatisticalDetectorFields {
	type: "zscore";
}

export interface MADDetectorConfig extends StatisticalDetectorFields {
	type: "mad";
}

export interface IQRDetectorConfig extends StatisticalDetectorFields {
	type: "iqr";
	/** The fences' distance from the quartiles, in interquartile ranges; 1.5 by default. */
	multiplier?: number | null;
}

export interface ThresholdDetectorConfig {
	type: "threshold";
	lower_bound?: number | null;
	upper_bound?: number | null;
	preprocessing?: PreprocessingConfig | null;
}

export type SingleDetectorConfig =
	| ZScoreDetectorConfig
	| MADDetectorConfig
	| IQRDetectorConfig
	| ThresholdDetectorConfig;

export type EnsembleOperator = "and" | "or";

export interface EnsembleDetectorConfig {
	type: "ensemble";
	operator: EnsembleOperator;
	/** At least two. */
	detectors: readonly SingleDetectorConfig[];
}

export type DetectorConfig = SingleDetectorConfig | EnsembleDetectorConfig;
