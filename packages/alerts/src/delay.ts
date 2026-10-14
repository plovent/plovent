/**
 * An evaluation delay, as PostHog applies one (`products/alerts/backend/
 * evaluation/delay.py` at `6e7cc9f`): skip this many completed intervals
 * after leaving out the ongoing one, so late data can arrive. Time-series
 * trends only. A check without enough completed intervals is skipped with
 * the reason, its state kept; a breach says which interval it read.
 */

import type {
	AlertEvaluationResult,
	ComparableSeries,
	EvaluatedInterval,
	ExtractionResult,
} from "./contract.ts";
import { AlertConfigError, DelayedEvaluationUnavailable } from "./errors.ts";
import { type InsightFacts, isNonTimeSeriesTrend } from "./insight.ts";
import { pyIndex } from "./python.ts";
import { Zone } from "@plovent/query";

/** The most intervals a check may be delayed by. */
export const MAX_EVALUATION_DELAY_INTERVALS = 100;

const TIME_SERIES_ONLY = "Evaluation delay is only supported for time-series Trends insights.";

/**
 * Refuse a delay the insight or the alert's config cannot take, at save and
 * before every check: a calendar heatmap answers one value, compare mode
 * dates its previous-period breakdown rows apart from the check's, and a
 * days-of-week filter leaves a daily lookback short of intervals.
 */
export function validateEvaluationDelay(
	insight: InsightFacts,
	config: unknown,
	delay: unknown,
): void {
	if (
		typeof delay !== "number" ||
		!Number.isInteger(delay) ||
		delay < 0 ||
		delay > MAX_EVALUATION_DELAY_INTERVALS
	) {
		throw new AlertConfigError(
			"Evaluation delay must be a whole number between 0 and 100 intervals.",
		);
	}
	if (delay === 0) return;
	if (insight.kind !== "TrendsQuery") throw new AlertConfigError(TIME_SERIES_ONLY);
	if (isNonTimeSeriesTrend(insight) || insight.display === "CalendarHeatmap") {
		throw new AlertConfigError(TIME_SERIES_ONLY);
	}
	if (insight.hasBreakdown && insight.compare) {
		throw new AlertConfigError(
			"Evaluation delay is not supported for breakdown insights that compare to a previous period. " +
				"Turn off the comparison or set the delay to 0.",
		);
	}
	const daysOfWeek = insight.daysOfWeek;
	if ((insight.interval ?? "day") === "day" && daysOfWeek?.length && new Set(daysOfWeek).size < 7) {
		throw new AlertConfigError(
			"Evaluation delay is not supported for daily insights that filter days of the week. " +
				"Include every day or set the delay to 0.",
		);
	}
	if (config != null && (typeof config !== "object" || Array.isArray(config))) {
		throw new AlertConfigError("Alert config must be a JSON object.");
	}
	if ((config as { check_ongoing_interval?: unknown } | null)?.check_ongoing_interval) {
		throw new AlertConfigError("Turn off Check ongoing period to use an evaluation delay.");
	}
}

/**
 * Move each series' compared point back `delay` points. It needs at least
 * `minimumPoints` of them up to it (one for an absolute condition, two for
 * a relative one, a detector's minimum) and no missing value among those.
 * The interval evaluated runs from that point's date to the next point's;
 * the series is cut there, and the breach names the series instead of
 * framing it ("for previous hour" would be wrong).
 */
export function applyEvaluationDelay(
	result: ExtractionResult,
	options: { delay: number; minimumPoints: number; timezone: string },
): ExtractionResult {
	const { delay, minimumPoints, timezone } = options;
	if (delay === 0) return result;
	const selected: ComparableSeries[] = [];
	let evaluated: EvaluatedInterval | null = null;
	for (const series of result.series) {
		const index = series.currentIndex - delay;
		if (index + 1 < minimumPoints) {
			throw new DelayedEvaluationUnavailable(
				`Not enough completed intervals after the evaluation delay. At least ${minimumPoints} eligible ` +
					"intervals are required. Wait for more data or reduce the evaluation delay.",
			);
		}
		if (
			series.points
				.slice(index + 1 - minimumPoints, index + 1)
				.some((point) => point.value === null)
		) {
			throw new DelayedEvaluationUnavailable(
				"The eligible intervals contain missing values. Wait for more data or check the insight.",
			);
		}
		const start = pyIndex(series.points, index).date;
		let end = pyIndex(series.points, index + 1).date;
		if (start === null || end === null) {
			throw new DelayedEvaluationUnavailable(
				"The delayed interval has no dates. Check the insight and try again.",
			);
		}
		if (result.intervalType === "day") end = dayBucketEnd(start, end, timezone);
		evaluated = { start, end, timezone, delay };
		selected.push({ ...series, points: series.points.slice(0, index + 1), currentIndex: index });
	}
	if (selected.length === 0) {
		throw new DelayedEvaluationUnavailable(
			"No completed intervals are available after the evaluation delay. Wait for more data or reduce the delay.",
		);
	}
	return {
		...result,
		series: selected,
		evaluatedInterval: evaluated,
		framed: false,
		includeSeriesLabel: true,
	};
}

/** Prefix each breach with the interval evaluated, and record it on the check. */
export function describeDelayedEvaluation(
	result: AlertEvaluationResult,
	extraction: ExtractionResult,
): AlertEvaluationResult {
	const interval = extraction.evaluatedInterval;
	if (interval === null) return result;
	const context = `Evaluated ${interval.start} to ${interval.end} (${interval.timezone}; delay: ${interval.delay} intervals).`;
	return {
		...result,
		breaches: result.breaches?.length
			? result.breaches.map((breach) => `${context} ${breach}`)
			: result.breaches,
		triggeredMetadata: {
			...result.triggeredMetadata,
			evaluation_delay_intervals: interval.delay,
			evaluated_interval_start: interval.start,
			evaluated_interval_end: interval.end,
			evaluated_interval_timezone: interval.timezone,
		},
	};
}

/** The result of a check a delay left nothing to evaluate: no value, no breach, the reason kept. */
export function skippedEvaluation(delay: number, reason: string): AlertEvaluationResult {
	return {
		value: null,
		breaches: [],
		skippedReason: reason,
		triggeredMetadata: { evaluation_delay_intervals: delay, skipped_reason: reason },
	};
}

/**
 * Where a day's bucket ends: the next bucket's start, unless a days-of-week
 * filter dropped days between them, when it is the next calendar day,
 * written as the start is (a date, or a date-time at the zone's offset).
 * A date that does not parse keeps the next start, as PostHog's does.
 */
function dayBucketEnd(start: string, nextStart: string, timezone: string): string {
	const startDate = isoDate(start.slice(0, 10));
	const nextDate = isoDate(nextStart.slice(0, 10));
	if (startDate === null || nextDate === null) return nextStart;
	if (nextDate - startDate <= DAY_MS) return nextStart;
	if (start.length === 10) return new Date(startDate + DAY_MS).toISOString().slice(0, 10);
	const moment = isoDateTime(start);
	if (moment === null) return nextStart;
	if (moment.offset === null) {
		// Naive: a day on the wall clock as written.
		return formatIso({ ...moment.wall, day: moment.wall.day + 1 }, null);
	}
	const at = Date.UTC(
		moment.wall.year,
		moment.wall.month - 1,
		moment.wall.day,
		moment.wall.hour,
		moment.wall.minute,
		moment.wall.second,
		moment.wall.ms,
	);
	const zone = Zone.of(timezone);
	const local = zone.wall(at - moment.offset * MINUTE_MS);
	const next = { ...local, day: local.day + 1 };
	const instant = zone.at(
		next.year,
		next.month,
		next.day,
		next.hour,
		next.minute,
		next.second,
		next.ms,
	);
	// Python writes the wall time with the offset its `fold=0` gives it: the
	// one before a transition, for a time that happens twice or not at all.
	const wall = Date.UTC(
		next.year,
		next.month - 1,
		next.day,
		next.hour,
		next.minute,
		next.second,
		next.ms,
	);
	return formatIso(next, (wall - instant) / MINUTE_MS);
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

interface Wall {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
	ms: number;
}

/** A `YYYY-MM-DD` as UTC midnight, or null where Python's `date.fromisoformat` would raise. */
function isoDate(text: string): number | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
	if (!match) return null;
	const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const at = Date.UTC(year, month - 1, day);
	const back = new Date(at);
	if (back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null;
	return at;
}

/** A date-time as Python's `datetime.fromisoformat` reads the usual ones: its wall time, and its offset in minutes if it has one. */
function isoDateTime(text: string): { wall: Wall; offset: number | null } | null {
	const match =
		/^(\d{4}-\d{2}-\d{2})[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:[.,](\d{1,6}))?)?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(
			text,
		);
	const date = match ? isoDate(match[1] ?? "") : null;
	if (!match || date === null) return null;
	const day = new Date(date);
	const wall: Wall = {
		year: day.getUTCFullYear(),
		month: day.getUTCMonth() + 1,
		day: day.getUTCDate(),
		hour: Number(match[2]),
		minute: Number(match[3] ?? 0),
		second: Number(match[4] ?? 0),
		ms: Math.floor(Number((match[5] ?? "0").padEnd(6, "0")) / 1000),
	};
	if (wall.hour > 23 || wall.minute > 59 || wall.second > 59) return null;
	const zone = match[6];
	if (zone === undefined) return { wall, offset: null };
	if (zone === "Z") return { wall, offset: 0 };
	const sign = zone.startsWith("-") ? -1 : 1;
	const digits = zone.slice(1).replace(":", "");
	return { wall, offset: sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2) || 0)) };
}

/** A wall time as Python's `isoformat()` writes it, with an offset in minutes when it has one. */
function formatIso(wall: Wall, offset: number | null): string {
	const at = new Date(
		Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second, wall.ms),
	);
	const text = at.toISOString();
	const fraction = wall.ms === 0 ? "" : `.${text.slice(20, 23)}000`;
	const local = `${text.slice(0, 19)}${fraction}`;
	if (offset === null) return local;
	const sign = offset < 0 ? "-" : "+";
	const minutes = Math.abs(offset);
	const hh = String(Math.floor(minutes / 60)).padStart(2, "0");
	const mm = String(minutes % 60).padStart(2, "0");
	return `${local}${sign}${hh}:${mm}`;
}
