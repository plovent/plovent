/**
 * PostHog's tests of the evaluation delay (`products/alerts/backend/
 * evaluation/test/test_evaluation_delay.py` at `6e7cc9f`): a threshold
 * reads the eligible interval and compares it; a detector check and its
 * simulation read the same history; too short a history, or a missing value
 * in it, skips the check; an empty breakdown breaches as 0; a delayed day
 * ends at the next calendar day across a days-of-week gap, as a month and an
 * hour end at the next bucket; a bad delay, and the nine configurations that
 * cannot take one, are refused before anything is asked.
 *
 * PostHog's tests mock the trends answer, one line labelled "Orders"; here
 * that line is given as the series PostHog's extractors make of it (the
 * trends extractor compares the last complete interval; the detector's drops
 * the ongoing one), and a check composes the pieces as `check_alert_for_insight`
 * does. Left out: the AI detector's cases, and upgrading a stored query
 * (PostHog's query storage).
 */

import { describe, expect, it } from "vitest";
import { evaluateThreshold } from "./comparator.ts";
import {
	type AlertEvaluationResult,
	type ComparableSeries,
	extractionResult,
	zeroSentinelSeries,
} from "./contract.ts";
import {
	applyEvaluationDelay,
	describeDelayedEvaluation,
	skippedEvaluation,
	validateEvaluationDelay,
} from "./delay.ts";
import {
	detectorSeries,
	detectorWindow,
	evaluateWithDetector,
	simulateDetector,
} from "./detection.ts";
import { DelayedEvaluationUnavailable } from "./errors.ts";
import type { InsightFacts } from "./insight.ts";
import { pythonIsoformat } from "./python.ts";
import type { AlertCondition, DetectorConfig, InsightThreshold, IntervalType } from "./types.ts";

const HOUR_MS = 3_600_000;

interface Alert {
	condition: AlertCondition;
	threshold: InsightThreshold;
	detectorConfig: DetectorConfig | null;
	delay: number;
	interval: IntervalType;
	isBreakdown: boolean;
	timezone: string;
}

const alert = (overrides: Partial<Alert> = {}): Alert => ({
	condition: { type: "absolute_value" },
	threshold: { type: "absolute", bounds: { lower: 10 } },
	detectorConfig: null,
	delay: 2,
	interval: "hour",
	isBreakdown: false,
	timezone: "UTC",
	...overrides,
});

/**
 * A trends check of the alert over an answer of one "Orders" line (none for
 * an empty answer), as `check_alert_for_insight` runs one: the extractor's
 * series, the delay, the comparison or the detector, the delay described; a
 * delay with too little data a skipped check.
 */
function check(
	given: Alert,
	data: readonly (number | null)[] | null,
	dates: readonly string[] = [],
): AlertEvaluationResult {
	try {
		if (given.detectorConfig) {
			const extraction = detectorSeries(data === null ? [] : [{ label: "Orders", data, dates }], {
				detectorConfig: given.detectorConfig,
				isBreakdown: given.isBreakdown,
				intervalType: given.interval,
				delay: given.delay,
				timezone: given.timezone,
			});
			return describeDelayedEvaluation(
				evaluateWithDetector(extraction, given.detectorConfig),
				extraction,
			);
		}
		// The trends extractor: an empty answer is the sentinel, unframed under a delay; otherwise
		// the last complete interval is compared, and the delay moves back from it.
		const extraction =
			data === null
				? extractionResult([zeroSentinelSeries()], {
						isBreakdown: given.isBreakdown,
						intervalType: given.interval,
						framed: !given.delay,
						emptyQueryResult: true,
					})
				: applyEvaluationDelay(
						extractionResult([trendsSeries(data, dates)], {
							isBreakdown: given.isBreakdown,
							intervalType: given.interval,
						}),
						{
							delay: given.delay,
							minimumPoints: given.condition.type === "absolute_value" ? 1 : 2,
							timezone: given.timezone,
						},
					);
		return describeDelayedEvaluation(
			evaluateThreshold(extraction, given.condition, given.threshold),
			extraction,
		);
	} catch (error) {
		if (error instanceof DelayedEvaluationUnavailable) {
			return skippedEvaluation(given.delay, error.message);
		}
		throw error;
	}
}

/** The line as the trends extractor makes it a series: the interval before the ongoing one compared. */
const trendsSeries = (
	data: readonly (number | null)[],
	dates: readonly string[],
): ComparableSeries => ({
	label: "Orders",
	points: data.map((value, i) => ({ date: dates[i] ?? null, value })),
	currentIndex: data.length - 2,
});

const hours = (from: number, count: number, start: number) =>
	Array.from({ length: count }, (_, i) => pythonIsoformat(start + (from + i) * HOUR_MS));

describe("TestEvaluationDelay", () => {
	it.each([
		["absolute_normal", "absolute_value", "absolute", 42, 42, false],
		["absolute_zero", "absolute_value", "absolute", 0, 0, true],
		["relative_increase", "relative_increase", "absolute", 60, 20, true],
		["relative_decrease", "relative_decrease", "absolute", 20, 20, true],
		["percentage_increase", "relative_increase", "percentage", 60, 0.5, true],
		["percentage_decrease", "relative_decrease", "percentage", 20, 0.5, true],
	] as const)(
		"test_threshold_uses_eligible_interval_and_comparison %s",
		(_name, condition, thresholdType, value, expected, fires) => {
			const given = alert({
				condition: { type: condition },
				...(condition === "absolute_value"
					? {}
					: {
							threshold: {
								type: thresholdType,
								bounds: { upper: thresholdType === "percentage" ? 0.1 : 10 },
							},
						}),
			});
			const dates = [6, 7, 8, 9, 10].map(
				(hour) => `2026-01-15T${String(hour).padStart(2, "0")}:00:00Z`,
			);
			const data = [40, value, 0, 0, 0];
			const result = check(given, data, dates);
			expect(result.value).toBe(expected);
			expect(Boolean(result.breaches?.length)).toBe(fires);
			expect(result.triggeredMetadata).toEqual({
				evaluation_delay_intervals: 2,
				evaluated_interval_start: dates[1],
				evaluated_interval_end: dates[2],
				evaluated_interval_timezone: "UTC",
			});
			if (fires) {
				expect(result.breaches?.[0]).toContain(`${dates[1]} to ${dates[2]}`);
				expect(result.breaches?.[0]).not.toContain("previous hour");
			}
			// What was asked is left as it was.
			expect(data).toEqual([40, value, 0, 0, 0]);
		},
	);

	// PostHog's other two rows are insights that exclude incomplete periods, which a question here cannot.
	it.each([
		[101, false],
		[0, true],
	] as const)("test_detector_and_simulation_share_eligible_history %#", (value, fires) => {
		const detectorConfig: DetectorConfig = { type: "zscore", window: 30, threshold: 0.9 };
		const given = alert({ detectorConfig });
		const data = [...Array.from({ length: 31 }, (_, i) => 100 + (i % 3)), value, 0, 0, 0];
		const dates = hours(-31, data.length, Date.UTC(2026, 0, 15, 7));
		expect(detectorWindow("hour", detectorConfig, 2)).toEqual({ from: "-34h" });
		const result = check(given, data, dates);
		const extraction = detectorSeries([{ label: "Orders", data, dates }], {
			detectorConfig,
			isBreakdown: false,
			intervalType: "hour",
			delay: 2,
			timezone: "UTC",
		});
		const simulation = simulateDetector(extraction, detectorConfig, "hour");
		expect(result.value).toBe(value);
		expect(Boolean(result.breaches?.length)).toBe(fires);
		expect(simulation.data).toEqual(data.slice(0, 32));
		expect(simulation.evaluated_interval_start).toBe(dates[31]);
		expect(simulation.evaluated_interval_end).toBe(dates[32]);
		expect(result.triggeredMetadata?.evaluated_interval_start).toBe(simulation.dates.at(-1));
	});

	it.each([[false], [true]])("test_short_history_is_skipped %s", (detector) => {
		const given = alert(detector ? { detectorConfig: { type: "zscore", window: 30 } } : {});
		const result = check(
			given,
			[0, 0, 0],
			["2026-01-15T08:00:00Z", "2026-01-15T09:00:00Z", "2026-01-15T10:00:00Z"],
		);
		expect(result.value).toBeNull();
		expect(result.breaches?.length ?? 0).toBe(0);
		expect(result.skippedReason).toContain("Not enough completed intervals");
	});

	it("test_empty_breakdown_result_breaches_as_zero", () => {
		const result = check(alert({ isBreakdown: true }), null);
		expect(result.skippedReason ?? null).toBeNull();
		expect(result.value).toBe(0);
		expect(result.breaches).toHaveLength(1);
		expect(result.breaches?.[0]).toContain("less than lower threshold");
		expect(result.breaches?.[0]).not.toContain("previous hour");
	});

	it("test_empty_detector_result_skips_without_a_baseline", () => {
		const given = alert({ detectorConfig: { type: "zscore", window: 30 }, isBreakdown: true });
		const result = check(given, null);
		const withoutDelay = check({ ...given, delay: 0 }, null);
		expect(result.value).toBeNull();
		expect(result.breaches).toEqual([]);
		expect(result.skippedReason).toContain("No series is available to score");
		expect(withoutDelay.value).toBe(0);
		expect(withoutDelay.skippedReason ?? null).toBeNull();
	});

	it.each([
		[false, 31],
		[true, 31],
		[true, 0],
	] as const)("test_missing_eligible_value_is_skipped %#", (detector, missing) => {
		const given = alert(detector ? { detectorConfig: { type: "zscore", window: 30 } } : {});
		const data: (number | null)[] = [...Array.from({ length: 31 }, () => 100), 0, 0, 0, 0];
		data[missing] = null;
		const result = check(given, data, hours(0, data.length, Date.UTC(2026, 0, 15)));
		expect(result.value).toBeNull();
		expect(result.skippedReason).toContain("missing values");
	});

	it.each([
		[
			"hour",
			"America/New_York",
			[
				"2026-11-01T00:00:00-04:00",
				"2026-11-01T01:00:00-04:00",
				"2026-11-01T01:00:00-05:00",
				"2026-11-01T02:00:00-05:00",
				"2026-11-01T03:00:00-05:00",
			],
			null,
		],
		[
			"day",
			"America/New_York",
			[
				"2026-03-07T00:00:00-05:00",
				"2026-03-08T00:00:00-05:00",
				"2026-03-09T00:00:00-04:00",
				"2026-03-10T00:00:00-04:00",
				"2026-03-11T00:00:00-04:00",
			],
			null,
		],
		["month", "UTC", ["2026-01-01", "2026-02-01", "2026-03-01", "2026-04-01", "2026-05-01"], null],
		[
			"day",
			"UTC",
			["2026-01-08", "2026-01-09", "2026-01-12", "2026-01-13", "2026-01-14"],
			"2026-01-10",
		],
		[
			"day",
			"America/New_York",
			[
				"2026-03-06T00:00:00-05:00",
				"2026-03-08T00:00:00-05:00",
				"2026-03-10T00:00:00-04:00",
				"2026-03-11T00:00:00-04:00",
				"2026-03-12T00:00:00-04:00",
			],
			"2026-03-09T00:00:00-04:00",
		],
	] as const)(
		"test_delay_uses_query_bucket_boundaries %s %s %#",
		(interval, timezone, dates, expectedEnd) => {
			const result = check(alert({ interval, timezone }), [40, 42, 0, 0, 0], dates);
			expect(result.triggeredMetadata?.evaluated_interval_start).toBe(dates[1]);
			expect(result.triggeredMetadata?.evaluated_interval_end).toBe(expectedEnd ?? dates[2]);
		},
	);

	it.each([[-1], [101], [1.5], [true], [null]])(
		"test_invalid_delay_rejected_before_query %s",
		(delay) => {
			expect(() => validateEvaluationDelay({ kind: "TrendsQuery" }, {}, delay)).toThrow(
				"Evaluation delay must be a whole number between 0 and 100 intervals.",
			);
		},
	);

	it.each([
		[{ kind: "HogQLQuery" }, {}, "time-series Trends"],
		[{ kind: "FunnelsQuery" }, {}, "time-series Trends"],
		[{ kind: "TrendsQuery", display: "BoldNumber" }, {}, "time-series Trends"],
		[{ kind: "TrendsQuery", display: "CalendarHeatmap" }, {}, "time-series Trends"],
		[
			{ kind: "TrendsQuery", hasBreakdown: true, compare: true },
			{},
			"compare to a previous period",
		],
		[{ kind: "TrendsQuery", daysOfWeek: [1, 2, 3, 4, 5] }, {}, "filter days of the week"],
		[{ kind: "TrendsQuery" }, { check_ongoing_interval: true }, "Turn off"],
		[{ kind: "TrendsQuery" }, '{"type": "TrendsAlertConfig"}', "JSON object"],
		[{ kind: "TrendsQuery" }, [1], "JSON object"],
	] as const)("test_unsupported_delay_configuration %#", (insight, config, message) => {
		const facts: InsightFacts = insight;
		validateEvaluationDelay(facts, config, 0);
		expect(() => validateEvaluationDelay(facts, config, 1)).toThrow(message);
	});
});
