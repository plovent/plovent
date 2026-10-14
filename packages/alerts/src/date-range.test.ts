/**
 * PostHog's tests of the windows a check asks for, and of the ongoing
 * interval (`products/alerts/backend/evaluation/test/
 * test_date_range_overrides.py` at `6e7cc9f`): each interval's unit, as a
 * relative `from` with no `to` (PostHog's `date_from` over the insight's
 * date range: one function here for its threshold, detector and funnel
 * three); the ongoing interval dropped before a detector scores; and a delay
 * reading back past the empty completed buckets of the last two hours.
 *
 * Left out: the cases of an insight that excludes incomplete periods
 * (`dateRange.excludeIncompletePeriods`), which a question here cannot.
 */

import { describe, expect, it } from "vitest";
import { extractionResult, trailingWindow } from "./contract.ts";
import { applyEvaluationDelay } from "./delay.ts";
import { detectorSeries } from "./detection.ts";
import { pyIndex } from "./python.ts";

describe("TestDateRangeOverrides", () => {
	it.each([
		["day", "-2d"],
		["week", "-2w"],
		["month", "-2m"],
		["quarter", "-2q"],
		["year", "-2y"],
		["hour", "-2h"],
	] as const)("test_interval_maps_to_matching_date_from_unit %s", (interval, expected) => {
		expect(trailingWindow(interval, 2)).toEqual({ from: expected });
	});
});

describe("TestIncompletePeriodInteraction", () => {
	it("test_drop_current_polarity drops_ongoing_interval_by_default", () => {
		const extraction = detectorSeries(
			[{ label: "series", data: [1, 2, 3], dates: ["d1", "d2", "d3"] }],
			{
				detectorConfig: { type: "zscore" },
				isBreakdown: false,
				intervalType: "day",
				timezone: "UTC",
			},
		);
		const [series] = extraction.series;
		expect(series?.points.map((point) => point.value)).toEqual([1, 2]);
		expect(series?.points.map((point) => point.date)).toEqual(["d1", "d2"]);
	});
});

describe("TestTrendsExtractorIncompletePeriods", () => {
	it("test_evaluation_delay_skips_empty_completed_buckets", () => {
		// An hourly absolute alert delayed two intervals: the trends extractor compares the
		// interval before the ongoing one, and the delay moves two back from it.
		const data = [40, 42, 0, 0, 0];
		const dates = [6, 7, 8, 9, 10].map(
			(hour) => `2026-01-15T${String(hour).padStart(2, "0")}:00:00Z`,
		);
		const result = applyEvaluationDelay(
			extractionResult(
				[
					{
						label: "Orders",
						points: data.map((value, i) => ({ date: dates[i] ?? null, value })),
						currentIndex: data.length - 2,
					},
				],
				{ intervalType: "hour" },
			),
			{ delay: 2, minimumPoints: 1, timezone: "UTC" },
		);
		const [series] = result.series;
		const selected = series && pyIndex(series.points, series.currentIndex);
		expect(selected?.value).toBe(42);
		expect(selected?.date).toBe("2026-01-15T07:00:00Z");
	});
});
