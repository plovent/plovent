/**
 * PostHog's tests of detector checks over breakdowns (`posthog/tasks/alerts/
 * test/test_detector_breakdowns.py` at `6e7cc9f`), the answer given as plain
 * lines where PostHog mocks it: a check fires on the one anomalous line,
 * not when all are normal, scores 25 lines at most, passes over a line too
 * short to score, works without a breakdown, and records its scores; an
 * empty answer is 0, lines all too short unknown; a simulation answers each
 * line under `breakdown_results`, 25 at most; and an SQL insight simulated
 * through the detector registry (`test_simulates_a_hogql_insight_through_the_registry`,
 * at `019dfc5109`), its rows answered as `/v0/sql` gives them.
 *
 * Left out: a detector on a kind without a detector extractor, which the
 * dispatcher refuses.
 */

import { Zone } from "@plovent/query";
import { describe, expect, it } from "vitest";
import {
	detectorSeries,
	evaluateWithDetector,
	MAX_DETECTOR_BREAKDOWN_VALUES,
	type PlainSeries,
	simulateDetector,
} from "./detection.ts";
import { simulateDetectorOnInsight } from "./simulate.ts";
import type { DetectorConfig } from "./types.ts";

/** A trends line: one value a day from 2024-06-01, the last the ongoing day. */
const trendResult = (label: string, data: number[]): PlainSeries => ({
	label,
	data,
	dates: data.map((_, i) => `2024-06-${String(i + 1).padStart(2, "0")}`),
});

// Values about 10, nothing anomalous.
const STABLE_DATA = [10, 11, 10, 9, 10, 11, 10, 9, 10, 11, 10, 9];
// A spike next to last, so it survives dropping the ongoing interval.
const ANOMALOUS_DATA = [10, 11, 10, 9, 10, 11, 10, 9, 10, 11, 100, 10];

const ZSCORE: DetectorConfig = { type: "zscore", threshold: 0.9, window: 10 };

/** A daily trends insight's detector check (`check_detector_alert`), with or without a breakdown. */
function checkDetectorAlert(
	lines: PlainSeries[],
	isBreakdown: boolean,
	insightId: number | null = null,
) {
	const extraction = detectorSeries(lines, {
		detectorConfig: ZSCORE,
		isBreakdown,
		intervalType: "day",
		timezone: "UTC",
	});
	return evaluateWithDetector(extraction, ZSCORE, { insightId });
}

const simulate = (lines: PlainSeries[], isBreakdown: boolean) =>
	simulateDetector(
		detectorSeries(lines, {
			detectorConfig: ZSCORE,
			isBreakdown,
			intervalType: "day",
			timezone: "UTC",
		}),
		ZSCORE,
		"day",
	);

describe("TestCheckTrendsAlertWithDetectorBreakdowns", () => {
	it("test_fires_when_one_breakdown_is_anomalous", () => {
		const result = checkDetectorAlert(
			[trendResult("swap", STABLE_DATA), trendResult("staking", ANOMALOUS_DATA)],
			true,
			7,
		);
		expect(result.breaches?.length).toBeGreaterThan(0);
		expect(result.breaches?.[0]).toContain("staking");
		expect(result.breaches?.[0]).toContain("Anomaly detected");
		// "staking" is the breakdown's second line.
		expect(result.triggeredMetadata).toEqual({
			detector_type: "zscore",
			series_index: 1,
			insight_id: 7,
		});
	});

	it("test_does_not_fire_when_all_breakdowns_are_normal", () => {
		const result = checkDetectorAlert(
			[
				trendResult("swap", STABLE_DATA),
				trendResult("staking", STABLE_DATA),
				trendResult("lending", STABLE_DATA),
			],
			true,
		);
		expect(result.breaches).toEqual([]);
		expect(result.value).toBeNull();
	});

	it("test_caps_at_max_breakdown_values", () => {
		// The one anomalous line is past the cap.
		const lines = Array.from({ length: MAX_DETECTOR_BREAKDOWN_VALUES + 2 }, (_, i) =>
			trendResult(
				`origin_${i}`,
				i === MAX_DETECTOR_BREAKDOWN_VALUES ? ANOMALOUS_DATA : STABLE_DATA,
			),
		);
		expect(checkDetectorAlert(lines, true).breaches).toEqual([]);
	});

	it("test_skips_breakdown_with_insufficient_data", () => {
		// One point: passed over, without an error.
		const result = checkDetectorAlert(
			[trendResult("swap", [5]), trendResult("staking", STABLE_DATA)],
			true,
		);
		expect(result.breaches).toEqual([]);
	});

	it("test_non_breakdown_still_works", () => {
		const result = checkDetectorAlert([trendResult("signed_up", ANOMALOUS_DATA)], false);
		expect(result.breaches?.length).toBeGreaterThan(0);
		expect(result.breaches?.[0]).toContain("Anomaly detected");
		// What produced the check, and nothing of the fit.
		expect(result.triggeredMetadata?.detector_type).toBe("zscore");
		expect(result.triggeredMetadata?.series_index).toBe(0);
	});

	it("test_breakdown_result_includes_anomaly_scores", () => {
		const result = checkDetectorAlert([trendResult("staking", ANOMALOUS_DATA)], true);
		expect(result.anomalyScores).not.toBeNull();
		expect(result.triggeredPoints).not.toBeNull();
		expect(result.interval).toBe("day");
	});

	it("test_empty_query_result_reports_zero", () => {
		// No rows at all: the metric is 0, which is not "could not compute".
		const extraction = detectorSeries([], {
			detectorConfig: ZSCORE,
			isBreakdown: false,
			intervalType: "day",
			timezone: "UTC",
		});
		expect(extraction.series).toEqual([]);
		expect(extraction.emptyQueryResult).toBe(true);
		const result = evaluateWithDetector(extraction, ZSCORE);
		expect(result.value).toBe(0);
		expect(result.breaches).toEqual([]);
	});

	it.each([
		["non_breakdown", false, [trendResult("signed_up", [5])]],
		["breakdown_all_short", true, [trendResult("a", [5]), trendResult("b", [3])]],
	] as const)("test_unscorable_series_report_uncomputed_value %s", (_name, isBreakdown, lines) => {
		// Rows, every one too short to score: the value is unknown, not 0.
		const extraction = detectorSeries(lines, {
			detectorConfig: ZSCORE,
			isBreakdown,
			intervalType: "day",
			timezone: "UTC",
		});
		expect(extraction.series).toEqual([]);
		expect(extraction.emptyQueryResult).toBe(false);
		const result = evaluateWithDetector(extraction, ZSCORE);
		expect(result.value).toBeNull();
		expect(result.breaches).toEqual([]);
	});
});

describe("TestSimulateDetectorBreakdowns", () => {
	it("test_returns_breakdown_results", () => {
		const result = simulate(
			[trendResult("swap", STABLE_DATA), trendResult("staking", ANOMALOUS_DATA)],
			true,
		);
		expect(result.breakdown_results).toHaveLength(2);
		expect(result.breakdown_results?.[0]?.label).toBe("swap");
		expect(result.breakdown_results?.[1]?.label).toBe("staking");
		// Each line less its ongoing interval.
		expect(result.total_points).toBe(STABLE_DATA.length - 1 + (ANOMALOUS_DATA.length - 1));
	});

	it("test_non_breakdown_has_no_breakdown_results", () => {
		expect(simulate([trendResult("signed_up", STABLE_DATA)], false)).not.toHaveProperty(
			"breakdown_results",
		);
	});

	it("test_caps_breakdown_simulations", () => {
		const lines = Array.from({ length: MAX_DETECTOR_BREAKDOWN_VALUES + 5 }, (_, i) =>
			trendResult(`origin_${i}`, STABLE_DATA),
		);
		expect(simulate(lines, true).breakdown_results).toHaveLength(MAX_DETECTOR_BREAKDOWN_VALUES);
	});

	it("test_simulates_a_hogql_insight_through_the_registry", async () => {
		// An SQL insight resolves to the SQL extractor and scores its own rows: 41 of one
		// column, the spike last.
		const rows = [...Array.from({ length: 10 }, () => [10.0, 11.0, 10.0, 9.0]).flat(), 500.0].map(
			(value) => [value],
		);
		const result = await simulateDetectorOnInsight(
			{
				insight: { id: 1, question: { v: 1, kind: "sql", query: "SELECT value FROM events" } },
				detectorConfig: { type: "zscore", threshold: 0.9, window: 10 },
				seriesIndex: 0,
				dateFrom: null,
				delay: 0,
				clock: {
					now: Date.parse("2026-10-04T12:00:00Z"),
					weekStart: "sunday",
					zone: Zone.of("UTC"),
				},
			},
			async () => {
				throw new Error("an SQL insight is not asked as `/v0/query`");
			},
			async () => ({
				kind: "sql",
				results: { columns: ["value"], types: ["float"], rows, has_more: false },
				meta: {},
			}),
		);
		// SQL rows are one series, not a breakdown, and have no chart interval.
		expect(result).not.toHaveProperty("breakdown_results");
		expect(result.interval).toBeNull();
		// The trailing spike is flagged: the whole path scored.
		expect(result.anomaly_count).toBeGreaterThanOrEqual(1);
		expect(result.scores).toHaveLength(result.total_points);
	});
});
