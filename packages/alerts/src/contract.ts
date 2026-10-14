/**
 * What every insight kind's extractor hands the comparator and the
 * detectors, as PostHog's contract has it (`products/alerts/backend/
 * evaluation/contract.py` at `6e7cc9f`): series of dated points with the
 * point to compare, how a breach reads, and the result a check records
 * (`AlertEvaluationResult`, `posthog/tasks/alerts/utils.py`). And how far
 * back a check asks: its window, as a relative `from` with no `to`, so the
 * ongoing interval is always in the answer.
 */

import { AlertExtractionError } from "./errors.ts";
import type { AlertCondition, IntervalType } from "./types.ts";

export interface SeriesPoint {
	/** Null for a value that is not a time series. */
	date: string | null;
	/** Null for an interval with no data. */
	value: number | null;
}

export interface ComparableSeries {
	/** The series or breakdown label a breach names. */
	label: string;
	/** Oldest first. */
	points: SeriesPoint[];
	/** The point compared, the one before it the previous. Negative counts from the end, as Python's index does. */
	currentIndex: number;
	/** Whether that point is the ongoing interval: a breach then says "current" rather than "previous". */
	isCurrentInterval?: boolean;
}

/** The interval a delayed check evaluated, as the series dated it. */
export interface EvaluatedInterval {
	start: string;
	end: string;
	timezone: string;
	delay: number;
}

/** Everything the comparator needs from an extractor, so evaluation stays the same for every kind. */
export interface ExtractionResult {
	series: ComparableSeries[];
	/** A breakdown reports no single value when nothing breaches. */
	isBreakdown: boolean;
	/** The insight's interval, for a framed breach ("for previous day"); null words it "interval". */
	intervalType: IntervalType | null;
	/** How a breach begins: "The insight value", "The funnel conversion rate", "The SQL insight value". */
	subject: string;
	/** Whether a breach names the series and its interval: "(label) for previous day". */
	framed: boolean;
	/** Written after a value with no formatter: "%" for a funnel's conversion rate. */
	unit: string;
	/** The query answered no rows, so the value is 0 (a detector's; the threshold path has its sentinel). */
	emptyQueryResult: boolean;
	/** Report every breaching series, not only the first: any-row SQL alerts. */
	aggregateBreaches: boolean;
	/** Name the one series even when it is not a breakdown. */
	includeSeriesLabel: boolean;
	/** Writes a value as the insight's axis does; a percentage threshold writes its own. */
	valueFormatter: ((value: number) => string) | null;
	evaluatedInterval: EvaluatedInterval | null;
}

/** An extraction with PostHog's defaults for what is not given: framed trends wording, no unit, no formatter. */
export function extractionResult(
	series: ComparableSeries[],
	fields: Partial<Omit<ExtractionResult, "series">> = {},
): ExtractionResult {
	return {
		series,
		isBreakdown: false,
		intervalType: null,
		subject: "The insight value",
		framed: true,
		unit: "",
		emptyQueryResult: false,
		aggregateBreaches: false,
		includeSeriesLabel: false,
		valueFormatter: null,
		evaluatedInterval: null,
		...fields,
	};
}

/**
 * The empty result's stand-in: two zero points, so an absolute condition
 * reads 0, a relative one 0 − 0 = 0, and a lower bound can fire on it.
 */
export function zeroSentinelSeries(): ComparableSeries {
	return {
		label: "empty result",
		points: [
			{ date: null, value: 0 },
			{ date: null, value: 0 },
		],
		currentIndex: 1,
	};
}

/** What one evaluation found, as a check records it (`AlertEvaluationResult`). */
export interface AlertEvaluationResult {
	/** The value compared: null when there was none to report. */
	value: number | null;
	/** One message per breach; empty or null when nothing breached. */
	breaches: string[] | null;
	anomalyScores?: (number | null)[] | null;
	triggeredPoints?: number[] | null;
	triggeredDates?: string[] | null;
	interval?: string | null;
	triggeredMetadata?: Record<string, unknown> | null;
	/** Set when a delay left nothing to evaluate: the check is recorded, the state kept. */
	skippedReason?: string | null;
}

/**
 * The trailing intervals a threshold check needs: the current and the
 * previous for an absolute condition; three for a relative one, which, while
 * the current interval is still accumulating, compares the previous interval
 * with the one before it.
 */
export function lookbackIntervalsFor(condition: AlertCondition): number {
	switch (condition.type) {
		case "absolute_value":
			return 2;
		case "relative_increase":
		case "relative_decrease":
			return 3;
		default:
			throw new AlertExtractionError(
				`Unsupported alert condition type: ${String((condition as { type: unknown }).type)}`,
			);
	}
}

const WINDOW_UNITS: Partial<Record<IntervalType, string>> = {
	day: "d",
	week: "w",
	month: "m",
	quarter: "q",
	year: "y",
};

/**
 * The window that holds the last `intervals` intervals, the ongoing one
 * among them: `-{n}{unit}` by the insight's interval, hours for an hour or
 * anything finer, and no end. PostHog writes it as `date_from` over the
 * insight's date range (`_date_range_override_for_intervals`,
 * `_date_range_override_for_detector`, `_trailing_date_range_override`).
 */
export function trailingWindow(interval: IntervalType | null, intervals: number): { from: string } {
	const unit = (interval && WINDOW_UNITS[interval]) ?? "h";
	return { from: `-${intervals}${unit}` };
}
