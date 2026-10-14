/**
 * A trends insight's answer as series the comparator and the detectors read,
 * as PostHog's trends extractors make them (`products/alerts/backend/evaluation/trends.py`
 * and the trends half of `evaluation/detector.py`, over
 * `posthog/tasks/alerts/trends.py`, at `6e7cc9f`).
 *
 * Read from the answer `POST /v0/query` gives a trend question: its
 * `periods`, oldest first, the ongoing one last, and its lines, each with a
 * value a period and a `total` over the window. A formula insight's lines
 * are its formulas, so `series_index` counts formulas there. Without a
 * breakdown, the line at `series_index` is read; with one, every line, the
 * alert firing if any breaches. A total trend (`interval: "total"`, PostHog's
 * non-time-series displays) is one point a line, its total, compared as the
 * current interval.
 *
 * A threshold check compares the last complete interval, or with
 * `check_ongoing_interval` the one under way; a relative decrease never the
 * one under way, which only under-counts. A detector check scores the
 * complete intervals (`detection.ts`). A breakdown with no values is
 * PostHog's empty result: the zero sentinel, so a lower bound can fire on
 * a dead metric.
 */

import {
	type ComparableSeries,
	type ExtractionResult,
	extractionResult,
	type SeriesPoint,
	zeroSentinelSeries,
} from "./contract.ts";
import { applyEvaluationDelay } from "./delay.ts";
import { detectorSeries, type PlainSeries } from "./detection.ts";
import { AlertExtractionError } from "./errors.ts";
import { trendsValueFormatter } from "./formatting.ts";
import { BREAKDOWN_NULL_DISPLAY, BREAKDOWN_OTHER_DISPLAY } from "./funnels.ts";
import { isNonTimeSeriesTrend, type TrendsInsightFacts } from "./insight.ts";
import { pythonTypeName, pythonValueStr } from "./python.ts";
import type {
	AlertCondition,
	DetectorConfig,
	InsightThreshold,
	IntervalType,
	TrendsAlertConfig,
} from "./types.ts";

/** A line of a trend's answer, as a check reads it. */
interface TrendLine {
	label: string;
	breakdown?: readonly (string | null)[] | null;
	other?: boolean;
	values: readonly (number | null)[];
	total: number | null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A line's label, as PostHog's `humanize_breakdown_label` leaves it: the
 * series' or formula's, then for a breakdown ` - ` and its values joined
 * with `::`, no value written "None (i.e. no value)", the line of every
 * other value "Other (i.e. all remaining values)".
 */
export function trendLineLabel(line: {
	label: string;
	breakdown?: readonly (string | null)[] | null;
	other?: boolean;
}): string {
	if (line.other === true) return `${line.label} - ${BREAKDOWN_OTHER_DISPLAY}`;
	if (!Array.isArray(line.breakdown)) return line.label;
	const values = line.breakdown.map((value) =>
		value === null ? BREAKDOWN_NULL_DISPLAY : String(value),
	);
	return `${line.label} - ${values.join("::")}`;
}

/** One line read off the answer, refused where it is not shaped as one. */
function lineOf(raw: unknown): TrendLine {
	if (!isObject(raw)) {
		throw new AlertExtractionError(
			`Trends alert series is malformed (expected an object, got ${pythonTypeName(raw)}).`,
		);
	}
	const values = raw.values;
	if (
		!Array.isArray(values) ||
		values.some((value) => value !== null && typeof value !== "number")
	) {
		throw new AlertExtractionError(
			`Trends alert series has non-numeric values: ${pythonValueStr(values ?? null)}.`,
		);
	}
	const total = typeof raw.total === "number" ? raw.total : null;
	const breakdown = Array.isArray(raw.breakdown)
		? raw.breakdown.map((value: unknown) =>
				value === null || value === undefined ? null : pythonValueStr(value),
			)
		: raw.breakdown === null
			? null
			: undefined;
	return {
		label: typeof raw.label === "string" ? raw.label : "",
		...(breakdown === undefined ? {} : { breakdown }),
		...(raw.other === true ? { other: true } : {}),
		values: values as (number | null)[],
		total,
	};
}

/**
 * The answer's lines — its formulas where it has any, else its series —
 * and its periods. No answer at all is an ordinary error, as PostHog's
 * `RuntimeError` for a result the query layer swallowed; an answer not
 * shaped as a trend's is an extraction error.
 */
function readAnswer(results: unknown, alertId: string): { lines: TrendLine[]; periods: string[] } {
	if (!isObject(results)) {
		throw new Error(`No results found for insight with alert id = ${alertId}`);
	}
	const raw = Array.isArray(results.formulas) ? results.formulas : results.series;
	if (!Array.isArray(raw)) {
		throw new AlertExtractionError(
			`Trends alert query returned an unexpected result shape (${pythonTypeName(raw)}).`,
		);
	}
	const periods = Array.isArray(results.periods)
		? results.periods.map((period: unknown) => (typeof period === "string" ? period : ""))
		: [];
	return { lines: raw.map(lineOf), periods };
}

/** The line at `series_index`, a negative one counting from the end, as Python indexes. */
function lineAt(lines: readonly TrendLine[], seriesIndex: number): TrendLine {
	const at = seriesIndex < 0 ? lines.length + seriesIndex : seriesIndex;
	const line = lines[at];
	if (at < 0 || line === undefined) {
		throw new AlertExtractionError(
			`series_index ${seriesIndex} is out of range (query has ${lines.length} series)`,
		);
	}
	return line;
}

/** A line's points: each period's value, as Python's `zip` pairs them, or its total for a total trend. */
function pointsOf(
	line: TrendLine,
	periods: readonly string[],
	nonTimeSeries: boolean,
): SeriesPoint[] {
	if (nonTimeSeries) return [{ date: null, value: line.total }];
	const count =
		periods.length > 0 ? Math.min(periods.length, line.values.length) : line.values.length;
	return line.values.slice(0, count).map((value, i) => ({ date: periods[i] ?? null, value }));
}

export interface TrendsExtractionInput {
	alertId: string;
	condition: AlertCondition;
	config: TrendsAlertConfig;
	/** With bounds: a check without them reports 0 before asking anything. */
	threshold: InsightThreshold;
	insight: TrendsInsightFacts;
	/** The evaluation delay, in intervals. */
	delay: number;
	/** The project's time zone, where a delayed day ends. */
	timezone: string;
}

/**
 * A trend's answer as the series a threshold check compares
 * (`TrendsExtractor.extract`): the configuration's guards first, as PostHog
 * raises them before its query; then the answer, an empty one the zero
 * sentinel; then the series, their compared points, and the delay applied.
 * A guard refused at a check auto-disables the alert, so each is an
 * `AlertExtractionError`.
 */
export function trendsExtraction(results: unknown, input: TrendsExtractionInput): ExtractionResult {
	const { alertId, condition, config, threshold, insight, delay, timezone } = input;
	if (!isObject(config) || config.type !== "TrendsAlertConfig") {
		throw new AlertExtractionError(`Unsupported alert config type: ${pythonValueStr(config)}`);
	}
	if (!threshold?.bounds) {
		throw new Error("The trends extractor needs threshold bounds: a check without them reports 0");
	}
	const nonTimeSeries = isNonTimeSeriesTrend(insight);
	const hasBreakdown = insight.hasBreakdown === true;
	const checkCurrent = config.check_ongoing_interval === true;
	const upperMissing = (threshold.bounds.upper ?? null) === null;
	const intervalType: IntervalType | null = nonTimeSeries ? null : (insight.interval ?? "day");

	/** The answer read, or the sentinel where it has no lines. */
	const read = () => {
		const answer = readAnswer(results, alertId);
		if (answer.lines.length > 0) return answer;
		// The window holds the delayed interval too, so no lines still means it is zero.
		return extractionResult([zeroSentinelSeries()], {
			isBreakdown: hasBreakdown,
			intervalType,
			framed: !delay,
			emptyQueryResult: true,
			valueFormatter: trendsValueFormatter,
		});
	};

	let answer: ReturnType<typeof read>;
	let anchorIsCurrent: boolean;
	switch (condition.type) {
		case "absolute_value":
			if (threshold.type !== "absolute") {
				throw new AlertExtractionError(
					"Absolute threshold not configured for alert condition ABSOLUTE_VALUE",
				);
			}
			answer = read();
			if (!("lines" in answer)) return answer;
			if (checkCurrent && upperMissing) {
				throw new AlertExtractionError(
					"check_ongoing_interval is only supported for alert condition ABSOLUTE_VALUE when upper threshold is specified",
				);
			}
			anchorIsCurrent = checkCurrent || nonTimeSeries;
			break;
		case "relative_increase":
			if (nonTimeSeries) {
				throw new AlertExtractionError("Relative alerts not supported for non time series trends");
			}
			answer = read();
			if (!("lines" in answer)) return answer;
			if (checkCurrent && upperMissing) {
				throw new AlertExtractionError(
					"check_ongoing_interval is only supported for alert condition RELATIVE_INCREASE when upper threshold is specified",
				);
			}
			anchorIsCurrent = checkCurrent;
			break;
		case "relative_decrease":
			if (nonTimeSeries) {
				throw new AlertExtractionError("Relative alerts not supported for non time series trends");
			}
			answer = read();
			if (!("lines" in answer)) return answer;
			anchorIsCurrent = false;
			break;
		default:
			throw new AlertExtractionError(
				`Unsupported alert condition type: ${pythonValueStr((condition as { type?: unknown }).type)}`,
			);
	}

	const lines = hasBreakdown ? answer.lines : [lineAt(answer.lines, config.series_index)];
	const series = lines.map((line): ComparableSeries => {
		const points = pointsOf(line, answer.periods, nonTimeSeries);
		// The last point (the ongoing interval, or a total's one), else the one before it. A
		// series shorter than expected can count from the end, which the comparator then reads
		// as having no point before: acceptable for a degenerate series.
		const currentIndex = anchorIsCurrent ? points.length - 1 : points.length - 2;
		return {
			label: trendLineLabel(line),
			points,
			currentIndex,
			isCurrentInterval: anchorIsCurrent,
		};
	});
	return applyEvaluationDelay(
		extractionResult(series, {
			isBreakdown: hasBreakdown,
			intervalType,
			valueFormatter: trendsValueFormatter,
		}),
		{
			delay,
			minimumPoints: condition.type === "absolute_value" ? 1 : 2,
			timezone,
		},
	);
}

export interface TrendsDetectorInput {
	alertId: string;
	/** Its `series_index` picks the line scored where there is no breakdown. */
	config: TrendsAlertConfig;
	detectorConfig: DetectorConfig;
	insight: TrendsInsightFacts;
	delay: number;
	timezone: string;
}

/**
 * A trend's answer as the series a detector scores (`extract_detector_series`):
 * each line as a plain series, its values a period, a total trend's its
 * total; `detectorSeries` then drops the ongoing interval, passes over lines
 * too short, keeps a breakdown's first 25 and applies the delay. A
 * `series_index` past the lines is an extraction error, as at a threshold
 * check.
 */
export function trendsDetectorExtraction(
	results: unknown,
	input: TrendsDetectorInput,
): ExtractionResult {
	const { alertId, config, detectorConfig, insight, delay, timezone } = input;
	const nonTimeSeries = isNonTimeSeriesTrend(insight);
	const hasBreakdown = insight.hasBreakdown === true;
	const seriesIndex =
		isObject(config) && typeof config.series_index === "number" ? config.series_index : 0;
	const answer = readAnswer(results, alertId);
	if (!hasBreakdown && answer.lines.length > 0) lineAt(answer.lines, seriesIndex);
	const lines = answer.lines.map((line): PlainSeries => ({
		label: trendLineLabel(line),
		data: line.values,
		dates: answer.periods,
		aggregatedValue: line.total,
	}));
	return detectorSeries(lines, {
		detectorConfig,
		isBreakdown: hasBreakdown,
		seriesIndex,
		nonTimeSeries,
		intervalType: nonTimeSeries ? null : (insight.interval ?? "day"),
		delay,
		timezone,
	});
}
