/**
 * Anomaly detection over an insight's series, as PostHog runs it
 * (`products/alerts/backend/evaluation/detector.py` and
 * `posthog/tasks/alerts/detector.py` at `6e7cc9f`), from the series an
 * answer gives, as plain lines: how much history a detector needs; the
 * series it scores (the ongoing interval dropped, too-short lines passed
 * over, a breakdown's first 25 lines); a check, which scores each line's
 * latest point and fires on the first anomalous breakdown line; and a
 * simulation, which scores every point.
 */

import {
	type AlertEvaluationResult,
	type ComparableSeries,
	type ExtractionResult,
	extractionResult,
	trailingWindow,
} from "./contract.ts";
import { applyEvaluationDelay } from "./delay.ts";
import type { DetectionResult } from "./detectors/base.ts";
import {
	getDetector,
	isUnsupportedDetectorType,
	unsupportedDetectorMessage,
} from "./detectors/registry.ts";
import { AlertConfigError, DelayedEvaluationUnavailable } from "./errors.ts";
import { pyIndex, pythonFixed, pythonPercent } from "./python.ts";
import type { DetectorConfig, IntervalType, SingleDetectorConfig } from "./types.ts";

/** The fewest points each type scores at all: a statistical detector's window and one more. */
export const DETECTOR_MIN_SAMPLES: Record<string, number> = {
	zscore: 31,
	mad: 31,
	threshold: 1,
	iqr: 31,
};

/** The window when a config gives none. */
export const DETECTOR_DEFAULT_WINDOW = 30;

/** At most this many breakdown lines are scored: the query layer's default breakdown limit. */
export const MAX_DETECTOR_BREAKDOWN_VALUES = 25;

/**
 * The points a detector needs: its window, the held-out offset, the lags,
 * and one for differencing, never under its type's minimum; an ensemble's
 * greatest.
 */
export function computeMinSamplesForDetector(config: DetectorConfig): number {
	const type: string = config.type ?? "zscore";
	if (config.type === "ensemble") {
		const subs: readonly SingleDetectorConfig[] = config.detectors ?? [];
		return subs.length > 0 ? Math.max(...subs.map(computeMinSamplesForDetector)) : 31;
	}
	if (isUnsupportedDetectorType(type)) throw new AlertConfigError(unsupportedDetectorMessage(type));
	const guard = DETECTOR_MIN_SAMPLES[type];
	if (guard === undefined) throw new AlertConfigError(`'${type}' is not a valid DetectorType`);
	if (config.type === "threshold") return guard;
	const window = config.window || DETECTOR_DEFAULT_WINDOW;
	const offset = Math.max(config.training_offset_n || 1, 1);
	const preprocessing = config.preprocessing ?? {};
	const lags = preprocessing.lags_n || 0;
	const diffs = preprocessing.diffs_n ? 1 : 0;
	return Math.max(window + offset + lags + diffs, guard);
}

/** The fewest points a detector can score: for every type here, its minimum samples. */
export const minPointsToEvaluate = (config: DetectorConfig): number =>
	computeMinSamplesForDetector(config);

/**
 * The intervals a detector check asks for: its samples, the ongoing interval
 * (dropped before scoring), and the delay. A daily z-score with a window of
 * 90 and differencing asks for `-93d`.
 */
export const detectorLookbackIntervals = (config: DetectorConfig, delay = 0): number =>
	computeMinSamplesForDetector(config) + 1 + delay;

/** The window a detector check asks for. */
export const detectorWindow = (
	interval: IntervalType | null,
	config: DetectorConfig,
	delay = 0,
): { from: string } => trailingWindow(interval, detectorLookbackIntervals(config, delay));

/** One line of an answer, as a detector reads it. */
export interface PlainSeries {
	label?: string | null;
	/** One value per interval, oldest first, the ongoing interval last. */
	data?: readonly (number | null)[] | null;
	/** The intervals' dates, as `data`'s. */
	dates?: readonly string[] | null;
	/** A non-time-series line's one value. */
	aggregatedValue?: number | null;
}

export interface DetectorSeriesOptions {
	detectorConfig: DetectorConfig;
	/** Whether the lines are a breakdown's: then each is scored, else the one at `seriesIndex`. */
	isBreakdown: boolean;
	seriesIndex?: number;
	/** Whether each line is one value rather than a time series. */
	nonTimeSeries?: boolean;
	intervalType: IntervalType | null;
	/** The evaluation delay, in intervals. */
	delay?: number;
	/** The project's time zone, for a delayed day's end. */
	timezone: string;
}

/**
 * The series a detector scores, from an answer's lines (`extract_detector_series`):
 * the ongoing interval dropped from each, a line under two points passed
 * over, a breakdown's first 25 lines, the delay applied. No lines at all is
 * an empty result (the value is 0); lines all too short leave no series (the
 * value is unknown). Under a delay, both are a skipped check instead.
 */
export function detectorSeries(
	lines: readonly PlainSeries[],
	options: DetectorSeriesOptions,
): ExtractionResult {
	const delay = options.delay ?? 0;
	const { isBreakdown, intervalType } = options;
	if (lines.length === 0) {
		if (delay) {
			throw new DelayedEvaluationUnavailable(
				"No series is available to score. Wait for more data or check the insight.",
			);
		}
		return extractionResult([], { isBreakdown, intervalType, emptyQueryResult: true });
	}

	const scored = isBreakdown
		? lines.slice(0, MAX_DETECTOR_BREAKDOWN_VALUES)
		: [pyIndex(lines, options.seriesIndex ?? 0)];
	const series: ComparableSeries[] = [];
	for (const line of scored) {
		const prepared = prepareSeries(line, options.nonTimeSeries ?? false);
		if (prepared === null) {
			if (delay) {
				throw new DelayedEvaluationUnavailable(
					"A series has too few completed intervals. Wait for more data or reduce the delay.",
				);
			}
			continue;
		}
		const dates = delay ? (line.dates ?? []).slice(0, prepared.data.length) : prepared.dates;
		const points = prepared.data.map((value, i) => {
			if (value === null && !delay) {
				// Python's `float(None)`, which PostHog's extraction calls on a missing value.
				throw new TypeError("float() argument must be a string or a real number, not 'NoneType'");
			}
			return { date: dates[i] ?? null, value };
		});
		series.push({ label: prepared.label, points, currentIndex: points.length - 1 });
	}

	const delayed = applyEvaluationDelay(extractionResult(series, { isBreakdown, intervalType }), {
		delay,
		minimumPoints: minPointsToEvaluate(options.detectorConfig),
		timezone: options.timezone,
	});
	// The detector scores every point kept, not only those the delay checked.
	if (delayed.series.some((line) => line.points.some((point) => point.value === null))) {
		throw new DelayedEvaluationUnavailable(
			"The eligible intervals contain missing values. Wait for more data or check the insight.",
		);
	}
	return delayed;
}

/** A line's values and dates without the ongoing interval, or null when it is too short to score (`_prepare_series`). */
function prepareSeries(
	line: PlainSeries,
	nonTimeSeries: boolean,
): { data: (number | null)[]; dates: string[]; label: string } | null {
	const data = nonTimeSeries ? [line.aggregatedValue ?? 0] : [...(line.data ?? [])];
	if (data.length === 0 || (!nonTimeSeries && data.length < 2)) return null;
	let dates = [...(line.dates ?? [])];
	if (!nonTimeSeries && data.length > 1) {
		data.pop();
		if (dates.length > 0) dates = dates.slice(0, -1);
	}
	return { data, dates, label: line.label ?? "Series" };
}

const valuesOf = (series: ComparableSeries): number[] =>
	series.points.map((point) => point.value as number);

/** The dates of the points flagged, those that have one. */
const triggeredDates = (series: ComparableSeries, indices: readonly number[]): string[] =>
	indices.flatMap((i) => {
		const date = i < series.points.length ? (series.points[i]?.date ?? null) : null;
		return date === null ? [] : [date];
	});

/** An ensemble's breach adds each sub-detector's score: `zscore: 98% [fired], mad: 40%`. */
function ensembleSuffix(detection: DetectionResult): string {
	const subResults = (detection.metadata.sub_results ?? []) as {
		type?: string;
		score?: number | null;
		is_anomaly?: boolean;
	}[];
	if (subResults.length === 0) return "";
	const parts = subResults.map((sub) => {
		const score = sub.score == null ? "n/a" : pythonPercent(sub.score, 0);
		return `${sub.type ?? "unknown"}: ${score}${sub.is_anomaly ? " [fired]" : ""}`;
	});
	return ` | sub-detectors: ${parts.join(", ")}`;
}

/** `Anomaly detected in {label}: value {v:.2f} (anomaly probability: {score:.0%}) using {type} detector`. */
function anomalyBreach(
	label: string,
	data: readonly number[],
	detection: DetectionResult,
	type: string,
): string {
	const value = data[data.length - 1] as number;
	const score =
		detection.score === null ? "" : ` (anomaly probability: ${pythonPercent(detection.score, 0)})`;
	const suffix = type === "ensemble" ? ensembleSuffix(detection) : "";
	return `Anomaly detected in ${label}: value ${pythonFixed(value, 2)}${score} using ${type} detector${suffix}`;
}

/**
 * A detector check (`evaluate_with_detector`): each series' latest point
 * scored; a breakdown fires on its first anomalous line, the value that
 * line's last; anything else on its one series. The check records the
 * scores, the points and dates flagged, and what produced it — the
 * detector, the series (a breakdown's line), the insight — never the fit.
 * No series is 0 after an empty query, else unknown.
 */
export function evaluateWithDetector(
	result: ExtractionResult,
	detectorConfig: DetectorConfig,
	options: { seriesIndex?: number; insightId?: string | number | null } = {},
): AlertEvaluationResult {
	const type: string = detectorConfig.type ?? "zscore";
	const interval = result.intervalType;
	if (result.series.length === 0) {
		return { value: result.emptyQueryResult ? 0 : null, breaches: [], interval };
	}
	const provenance = (seriesIndex: number): Record<string, unknown> => ({
		detector_type: type,
		series_index: seriesIndex,
		...(options.insightId == null ? {} : { insight_id: options.insightId }),
	});
	const scored = (series: ComparableSeries) => {
		const data = valuesOf(series);
		return { data, detection: getDetector(detectorConfig).detect(data) };
	};
	const recorded = (series: ComparableSeries, detection: DetectionResult) => ({
		anomalyScores: detection.allScores.length > 0 ? detection.allScores : null,
		triggeredPoints: detection.triggeredIndices.length > 0 ? detection.triggeredIndices : null,
		triggeredDates: nonEmpty(triggeredDates(series, detection.triggeredIndices)),
		interval,
	});

	if (result.isBreakdown) {
		for (const [index, series] of result.series.entries()) {
			const { data, detection } = scored(series);
			if (!detection.isAnomaly) continue;
			return {
				value: data[data.length - 1] ?? null,
				breaches: [anomalyBreach(series.label, data, detection, type)],
				...recorded(series, detection),
				triggeredMetadata: provenance(index),
			};
		}
		return { value: null, breaches: [], interval };
	}

	const series = result.series[0] as ComparableSeries;
	const { data, detection } = scored(series);
	return {
		value: data.length > 0 ? (data[data.length - 1] ?? null) : null,
		breaches: detection.isAnomaly ? [anomalyBreach(series.label, data, detection, type)] : [],
		...recorded(series, detection),
		triggeredMetadata: provenance(options.seriesIndex ?? 0),
	};
}

const nonEmpty = <T>(items: T[]): T[] | null => (items.length > 0 ? items : null);

/** One series simulated, as the simulation answers it (`_sim_from_series`). */
export interface SimulatedSeries {
	label: string;
	data: (number | null)[];
	dates: string[];
	scores: (number | null)[];
	triggered_indices: number[];
	triggered_dates: string[];
	total_points: number;
	anomaly_count: number;
	/** An ensemble's sub-detectors' own scores. */
	sub_detector_scores?: { type: string; scores: (number | null)[] }[];
}

export type DetectorSimulation = Omit<SimulatedSeries, "label"> & {
	interval: string | null;
	breakdown_results?: SimulatedSeries[];
	evaluation_delay_intervals?: number;
	evaluated_interval_start?: string;
	evaluated_interval_end?: string;
	evaluated_interval_timezone?: string;
};

function simulateSeries(series: ComparableSeries, config: DetectorConfig): SimulatedSeries {
	const detection = getDetector(config).detectBatch(valuesOf(series));
	const triggered = detection.triggeredIndices;
	const simulated: SimulatedSeries = {
		label: series.label,
		data: series.points.map((point) => point.value),
		dates: series.points.flatMap((point) => (point.date === null ? [] : [point.date])),
		scores: detection.allScores.length > 0 ? detection.allScores : series.points.map(() => null),
		triggered_indices: triggered,
		triggered_dates: triggeredDates(series, triggered),
		total_points: series.points.length,
		anomaly_count: triggered.length,
	};
	if (config.type === "ensemble") {
		const subResults = (detection.metadata.sub_results ?? []) as {
			type?: string;
			all_scores?: (number | null)[];
		}[];
		const subScores = subResults
			.filter((sub) => (sub.all_scores ?? []).length > 0)
			.map((sub) => ({ type: sub.type ?? "unknown", scores: sub.all_scores ?? [] }));
		if (subScores.length > 0) simulated.sub_detector_scores = subScores;
	}
	return simulated;
}

/**
 * A detector over an insight's history, every point scored, nothing
 * recorded (`simulate_detector_on_insight`, after its query): a breakdown's
 * lines each under `breakdown_results` with the totals summed, anything else
 * at the top level; with a delay, the interval it evaluated.
 */
export function simulateDetector(
	result: ExtractionResult,
	detectorConfig: DetectorConfig,
	interval: string | null,
): DetectorSimulation {
	const evaluated = result.evaluatedInterval;
	const intervalFields =
		evaluated === null
			? {}
			: {
					evaluation_delay_intervals: evaluated.delay,
					evaluated_interval_start: evaluated.start,
					evaluated_interval_end: evaluated.end,
					evaluated_interval_timezone: evaluated.timezone,
				};
	if (result.series.length === 0) {
		if (result.emptyQueryResult) throw new AlertConfigError("No results found for insight.");
		if (result.isBreakdown) {
			throw new AlertConfigError("No breakdown values had enough data points for simulation.");
		}
		throw new AlertConfigError(
			"Not enough data points to score: the series is shorter than the detector's window size. " +
				"Return more rows or reduce the window size.",
		);
	}
	if (result.isBreakdown) {
		const simulations = result.series.map((series) => simulateSeries(series, detectorConfig));
		return {
			data: [],
			dates: [],
			scores: [],
			triggered_indices: [],
			triggered_dates: [],
			interval,
			total_points: simulations.reduce((sum, simulation) => sum + simulation.total_points, 0),
			anomaly_count: simulations.reduce((sum, simulation) => sum + simulation.anomaly_count, 0),
			breakdown_results: simulations,
			...intervalFields,
		};
	}
	const { label: _label, ...simulation } = simulateSeries(
		result.series[0] as ComparableSeries,
		detectorConfig,
	);
	return { ...simulation, interval, ...intervalFields };
}
