/**
 * Plovent's own tests of how a trend's answer becomes series: the lines a
 * check reads, their labels, the point compared, the guards a check refuses
 * on, and a detector's series. PostHog's own tests of its trends extractor
 * run an insight against events (`posthog/tasks/alerts/test/
 * test_trends_absolute_alerts.py`, `test_trends_relative_alerts.py`); they
 * are ported through the API, against DuckDB, with the question the check
 * asks. These hold the reading of `POST /v0/query`'s answer, which PostHog
 * has no counterpart of, to PostHog's extractor
 * (`products/alerts/backend/evaluation/trends.py` at `6e7cc9f`).
 */

import { describe, expect, it } from "vitest";
import { evaluateThreshold } from "./comparator.ts";
import { describeDelayedEvaluation } from "./delay.ts";
import { AlertExtractionError } from "./errors.ts";
import type { TrendsInsightFacts } from "./insight.ts";
import {
	trendLineLabel,
	trendsDetectorExtraction,
	type TrendsExtractionInput,
	trendsExtraction,
} from "./trends.ts";
import type { AlertConditionType, InsightThreshold } from "./types.ts";

type Json = Record<string, unknown>;

const DAYS = ["2024-06-01T00:00:00Z", "2024-06-02T00:00:00Z", "2024-06-03T00:00:00Z"];

const line = (label: string, values: number[], fields: Json = {}): Json => ({
	series: 0,
	label,
	event: label,
	math: "total",
	values,
	total: values.reduce((a, b) => a + b, 0),
	...fields,
});

const answer = (lines: Json[], extra: Json = {}): Json => ({
	periods: DAYS,
	series: lines,
	...extra,
});

const daily: TrendsInsightFacts = { kind: "TrendsQuery", interval: "day", seriesCount: 2 };

const upper = (value: number): InsightThreshold => ({ type: "absolute", bounds: { upper: value } });

const input = (fields: Partial<TrendsExtractionInput> = {}): TrendsExtractionInput => ({
	alertId: "a1",
	condition: { type: "absolute_value" },
	config: { type: "TrendsAlertConfig", series_index: 0 },
	threshold: upper(1),
	insight: daily,
	delay: 0,
	timezone: "UTC",
	...fields,
});

const checked = (results: unknown, fields: Partial<TrendsExtractionInput> = {}) => {
	const given = input(fields);
	return evaluateThreshold(trendsExtraction(results, given), given.condition, given.threshold);
};

describe("a trend's answer, read", () => {
	it("compares the last complete interval of the line at series_index", () => {
		const result = trendsExtraction(
			answer([line("signed_up", [1, 2, 5]), line("logged_in", [9, 9, 9])]),
			input(),
		);
		expect(result.series).toHaveLength(1);
		const [series] = result.series;
		expect(series?.label).toBe("signed_up");
		expect(series?.currentIndex).toBe(1);
		expect(series?.isCurrentInterval).toBe(false);
		expect(series?.points.map((point) => point.date)).toEqual(DAYS);
		expect(checked(answer([line("signed_up", [1, 2, 5])]))).toEqual({
			value: 2,
			breaches: [
				"The insight value (signed_up) for previous day (2) is more than upper threshold (1)",
			],
		});
	});

	it("counts series_index among the formulas where there are any", () => {
		const formulas = [
			{ formula: 0, label: "Formula (A)", values: [1, 1, 1], total: 3 },
			{ formula: 1, label: "Double Pageviews", values: [2, 2, 2], total: 6 },
		];
		const results = answer([line("$pageview", [1, 1, 1])], { formulas });
		const result = checked(results, {
			config: { type: "TrendsAlertConfig", series_index: 1 },
			insight: { ...daily, formulaCount: 2 },
		});
		expect(result.breaches).toEqual([
			"The insight value (Double Pageviews) for previous day (2) is more than upper threshold (1)",
		]);
	});

	it("reads every line of a breakdown, named by its values", () => {
		const results = answer([
			line("signed_up", [0, 0, 0], { breakdown: ["Chrome", "Mac"] }),
			line("signed_up", [0, 3, 0], { breakdown: [null, "Mac"] }),
			line("signed_up", [0, 0, 0], { breakdown: null, other: true }),
		]);
		const result = trendsExtraction(results, input({ insight: { ...daily, hasBreakdown: true } }));
		expect(result.isBreakdown).toBe(true);
		expect(result.series.map((series) => series.label)).toEqual([
			"signed_up - Chrome::Mac",
			"signed_up - None (i.e. no value)::Mac",
			"signed_up - Other (i.e. all remaining values)",
		]);
		expect(evaluateThreshold(result, { type: "absolute_value" }, upper(1)).breaches).toEqual([
			"The insight value (signed_up - None (i.e. no value)::Mac) for previous day (3) is more than upper threshold (1)",
		]);
	});

	it("labels a line without a breakdown as it is named", () => {
		expect(trendLineLabel({ label: "signed_up" })).toBe("signed_up");
		expect(trendLineLabel({ label: "signed_up", breakdown: ["Chrome"] })).toBe(
			"signed_up - Chrome",
		);
	});

	it("compares a total trend's total, as the current interval", () => {
		const total: TrendsInsightFacts = { ...daily, interval: null, display: "BoldNumber" };
		const results = { periods: ["2024-06-01T00:00:00Z"], series: [line("signed_up", [3])] };
		const extraction = trendsExtraction(results, input({ insight: total }));
		expect(extraction.intervalType).toBeNull();
		expect(extraction.series[0]?.points).toEqual([{ date: null, value: 3 }]);
		expect(checked(results, { insight: total }).breaches).toEqual([
			"The insight value (signed_up) for current interval (3) is more than upper threshold (1)",
		]);
	});

	it("reads a breakdown with no values as the empty result, which a lower bound breaches", () => {
		const breakdown = { ...daily, hasBreakdown: true };
		const extraction = trendsExtraction(answer([]), input({ insight: breakdown }));
		expect(extraction.emptyQueryResult).toBe(true);
		expect(extraction.series[0]?.label).toBe("empty result");
		const result = checked(answer([]), {
			insight: breakdown,
			threshold: { type: "absolute", bounds: { lower: 1 } },
		});
		expect(result.value).toBe(0);
		expect(result.breaches).toEqual([
			"The insight value (empty result) for previous day (0) is less than lower threshold (1)",
		]);
	});

	it("compares the interval under way with check_ongoing_interval, never for a decrease", () => {
		const results = answer([line("signed_up", [1, 2, 5])]);
		const ongoing = trendsExtraction(
			results,
			input({
				config: { type: "TrendsAlertConfig", series_index: 0, check_ongoing_interval: true },
			}),
		);
		expect(ongoing.series[0]?.currentIndex).toBe(2);
		expect(ongoing.series[0]?.isCurrentInterval).toBe(true);
		const decrease = trendsExtraction(
			results,
			input({
				condition: { type: "relative_decrease" },
				config: { type: "TrendsAlertConfig", series_index: 0, check_ongoing_interval: true },
			}),
		);
		expect(decrease.series[0]?.currentIndex).toBe(1);
		expect(decrease.series[0]?.isCurrentInterval).toBe(false);
	});

	it("moves the compared interval back by the delay, naming the line", () => {
		// As a check composes them: the extraction compared, then described with its interval.
		const given = input({ delay: 1 });
		const extraction = trendsExtraction(answer([line("signed_up", [4, 2, 5])]), given);
		const result = describeDelayedEvaluation(
			evaluateThreshold(extraction, given.condition, given.threshold),
			extraction,
		);
		expect(result.value).toBe(4);
		expect(result.breaches).toEqual([
			"Evaluated 2024-06-01T00:00:00Z to 2024-06-02T00:00:00Z (UTC; delay: 1 intervals). The insight value (signed_up) (4) is more than upper threshold (1)",
		]);
	});

	it.each([
		[
			"a series_index past the lines",
			{ config: { type: "TrendsAlertConfig", series_index: 3 } },
			"series_index 3 is out of range (query has 1 series)",
		],
		[
			"a relative condition on a total trend",
			{
				condition: { type: "relative_increase" as AlertConditionType },
				insight: { ...daily, interval: null, display: "BoldNumber" },
			},
			"Relative alerts not supported for non time series trends",
		],
		[
			"an ongoing interval checked against a lower bound",
			{
				config: { type: "TrendsAlertConfig", series_index: 0, check_ongoing_interval: true },
				threshold: { type: "absolute", bounds: { lower: 1 } },
			},
			"check_ongoing_interval is only supported for alert condition ABSOLUTE_VALUE when upper threshold is specified",
		],
		[
			"an absolute value against a percentage threshold",
			{ threshold: { type: "percentage", bounds: { upper: 0.2 } } },
			"Absolute threshold not configured for alert condition ABSOLUTE_VALUE",
		],
	] as [string, Partial<TrendsExtractionInput>, string][])(
		"refuses %s at a check, which disables the alert",
		(_name, fields, message) => {
			const run = () => trendsExtraction(answer([line("signed_up", [1, 2, 5])]), input(fields));
			expect(run).toThrow(AlertExtractionError);
			expect(run).toThrow(message);
		},
	);

	it("takes no answer as an error, and an answer not a trend's as an extraction error", () => {
		const none = () => trendsExtraction(null, input());
		expect(none).toThrow("No results found for insight with alert id = a1");
		expect(none).not.toThrow(AlertExtractionError);
		expect(() => trendsExtraction({ steps: [] }, input())).toThrow(AlertExtractionError);
		expect(() => trendsExtraction(answer(["broken"] as unknown as Json[]), input())).toThrow(
			"Trends alert series is malformed (expected an object, got str).",
		);
	});
});

describe("a trend's answer, as a detector scores it", () => {
	it("drops the interval under way and dates each point", () => {
		const result = trendsDetectorExtraction(answer([line("signed_up", [1, 2, 5])]), {
			alertId: "a1",
			config: { type: "TrendsAlertConfig", series_index: 0 },
			detectorConfig: { type: "zscore" },
			insight: daily,
			delay: 0,
			timezone: "UTC",
		});
		expect(result.series[0]?.points).toEqual([
			{ date: DAYS[0], value: 1 },
			{ date: DAYS[1], value: 2 },
		]);
		expect(result.series[0]?.label).toBe("signed_up");
	});

	it("scores every line of a breakdown, named as a threshold check names them", () => {
		const result = trendsDetectorExtraction(
			answer([
				line("signed_up", [1, 2, 5], { breakdown: ["Chrome"] }),
				line("signed_up", [1, 2, 5], { breakdown: null, other: true }),
			]),
			{
				alertId: "a1",
				config: { type: "TrendsAlertConfig", series_index: 0 },
				detectorConfig: { type: "zscore" },
				insight: { ...daily, hasBreakdown: true },
				delay: 0,
				timezone: "UTC",
			},
		);
		expect(result.isBreakdown).toBe(true);
		expect(result.series.map((series) => series.label)).toEqual([
			"signed_up - Chrome",
			"signed_up - Other (i.e. all remaining values)",
		]);
	});

	it("refuses a series_index past the lines", () => {
		expect(() =>
			trendsDetectorExtraction(answer([line("signed_up", [1, 2, 5])]), {
				alertId: "a1",
				config: { type: "TrendsAlertConfig", series_index: 1 },
				detectorConfig: { type: "zscore" },
				insight: daily,
				delay: 0,
				timezone: "UTC",
			}),
		).toThrow("series_index 1 is out of range (query has 1 series)");
	});
});
