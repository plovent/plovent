/**
 * PostHog's tests of the threshold comparator
 * (`products/alerts/backend/evaluation/test/test_comparator.py` at
 * `6e7cc9f`): absolute breaches and the unit; relative changes, in absolute
 * terms and as fractions, a zero base infinite; the value reported when
 * nothing breaches; no threshold or no bounds; breakdowns; the empty
 * result's sentinel; a missing compared point; and the messages, framed and
 * unframed, through a formatter and past it.
 */

import { describe, expect, it } from "vitest";
import { evaluateThreshold } from "./comparator.ts";
import {
	type ComparableSeries,
	type ExtractionResult,
	extractionResult,
	zeroSentinelSeries,
} from "./contract.ts";
import type { AlertCondition, InsightThreshold, InsightThresholdType } from "./types.ts";

const ABSOLUTE: AlertCondition = { type: "absolute_value" };
const INCREASE: AlertCondition = { type: "relative_increase" };
const DECREASE: AlertCondition = { type: "relative_decrease" };

const threshold = (
	type: InsightThresholdType = "absolute",
	lower: number | null = null,
	upper: number | null = null,
): InsightThreshold => ({ type, bounds: { lower, upper } });

const single = (value: number | null, label = "A"): ExtractionResult =>
	extractionResult([{ label, points: [{ date: null, value }], currentIndex: 0 }]);

const points = (...values: (number | null)[]) => values.map((value) => ({ date: null, value }));

/** `f"${v:,.2f}"`: a currency formatter, as a trends insight's axis gives one. */
const dollars = (v: number) =>
	`$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

describe("test_comparator", () => {
	it.each([
		// Within bounds: no breach.
		[50, 10, 100, null],
		[5, 10, null, "less than lower threshold"],
		[150, null, 100, "more than upper threshold"],
	] as const)("test_absolute_breach_detection %#", (value, lower, upper, message) => {
		const result = evaluateThreshold(single(value), ABSOLUTE, threshold("absolute", lower, upper));
		expect(result.value).toBe(value);
		if (message === null) {
			expect(result.breaches).toEqual([]);
		} else {
			expect(result.breaches).toHaveLength(1);
			expect(result.breaches?.[0]).toContain(message);
		}
	});

	it("test_unit_suffix_renders_in_breach_message", () => {
		// A funnel's conversion rate is 0–100 with a "%" unit, as the alert's form shows it.
		const result = extractionResult(
			[{ label: "conversion", points: points(40), currentIndex: 0 }],
			{ subject: "The funnel conversion rate", framed: false, unit: "%" },
		);
		const out = evaluateThreshold(result, ABSOLUTE, threshold("absolute", 50));
		expect(out.breaches).toHaveLength(1);
		expect(out.breaches?.[0]).toContain("(40.0%)");
		expect(out.breaches?.[0]).toContain("lower threshold (50.0%)");
	});

	it.each([
		// Not the ongoing point (index 1, the previous): an increase of 20 − 10.
		[[10, 20, 35], 1, false, INCREASE, "absolute", 5, 10, "increased"],
		// Checking the ongoing interval, the last point: 35 − 20.
		[[10, 20, 35], 2, true, INCREASE, "absolute", 5, 15, "current"],
		// A decrease: 20 − 8.
		[[20, 8, 5], 1, false, DECREASE, "absolute", 5, 12, "decreased"],
		// As a fraction: (20 − 10) / 10.
		[[10, 20, 30], 1, false, INCREASE, "percentage", 0.5, 1, null],
		// (20 − 8) / 20 = 0.6, over the 0.5 upper bound.
		[[20, 8, 5], 1, false, DECREASE, "percentage", 0.5, 0.6, "decreased"],
		// From a zero base: infinite.
		[[0, 10, 20], 1, false, INCREASE, "percentage", 0.5, Infinity, null],
	] as const)(
		"test_relative_value_computation %#",
		(values, currentIndex, isCurrent, condition, type, upper, expectedValue, message) => {
			const series: ComparableSeries[] = [
				{ label: "A", points: points(...values), currentIndex, isCurrentInterval: isCurrent },
			];
			const result = evaluateThreshold(
				extractionResult(series),
				condition,
				threshold(type, null, upper),
			);
			expect(result.value).toBe(expectedValue);
			if (message !== null) expect(result.breaches?.[0]).toContain(message);
		},
	);

	it.each([
		// One series reports its value.
		[false, 1, 50],
		// A breakdown has no single value.
		[true, 2, null],
		// Nor has a breakdown of one: it is the breakdown that counts, not the number of lines.
		[true, 1, null],
	] as const)("test_no_breach_value_reporting %#", (isBreakdown, count, expected) => {
		const series = Array.from({ length: count }, (_, i) => ({
			label: `s${i}`,
			points: points(50),
			currentIndex: 0,
		}));
		const result = evaluateThreshold(
			extractionResult(series, { isBreakdown }),
			ABSOLUTE,
			threshold("absolute", 10),
		);
		expect(result.breaches).toEqual([]);
		expect(result.value).toBe(expected);
	});

	it.each([[null], [{ type: "absolute", bounds: null } satisfies InsightThreshold]])(
		"test_missing_threshold_or_bounds_returns_zero %#",
		(missing) => {
			// The check asks nothing when there is nothing to breach; the comparator agrees.
			const result = evaluateThreshold(single(50), ABSOLUTE, missing);
			expect(result.breaches).toEqual([]);
			expect(result.value).toBe(0);
		},
	);

	it("test_empty_bounds_evaluates_but_never_breaches", () => {
		// Bounds with neither end: evaluated, the value reported, nothing to breach.
		const result = evaluateThreshold(single(50), ABSOLUTE, threshold());
		expect(result.breaches).toEqual([]);
		expect(result.value).toBe(50);
	});

	it("test_breakdown_breaches_if_any_series_breaches", () => {
		const series = [
			{ label: "us", points: points(50), currentIndex: 0 },
			{ label: "de", points: points(5), currentIndex: 0 },
		];
		const result = evaluateThreshold(
			extractionResult(series, { isBreakdown: true }),
			ABSOLUTE,
			threshold("absolute", 10),
		);
		expect(result.breaches).toHaveLength(1);
		expect(result.breaches?.[0]).toContain("de");
		expect(result.value).toBe(5);
	});

	it("test_empty_query_result_reports_zero_even_for_breakdown", () => {
		// An empty answer's value is 0 even for a breakdown, which would otherwise report null.
		for (const isBreakdown of [false, true]) {
			const result = extractionResult([zeroSentinelSeries()], {
				isBreakdown,
				emptyQueryResult: true,
			});
			const noBreach = evaluateThreshold(result, ABSOLUTE, threshold("absolute", -5));
			expect(noBreach.breaches).toEqual([]);
			expect(noBreach.value).toBe(0);
		}
	});

	it.each([[ABSOLUTE], [INCREASE], [DECREASE]])(
		"test_empty_result_sentinel_evaluates_zero_and_can_breach %#",
		(condition) => {
			// The sentinel reads 0 absolute and 0 − 0 relative: a positive lower bound fires on it.
			const empty = extractionResult([zeroSentinelSeries()]);
			const breach = evaluateThreshold(empty, condition, threshold("absolute", 5));
			expect(breach.value).toBe(0);
			expect(breach.breaches).toHaveLength(1);
			const noBreach = evaluateThreshold(empty, condition, threshold("absolute", -5));
			expect(noBreach.value).toBe(0);
			expect(noBreach.breaches).toEqual([]);
		},
	);

	it("test_missing_current_point_skips_series", () => {
		const result = evaluateThreshold(single(null), ABSOLUTE, threshold("absolute", 10));
		expect(result.breaches).toEqual([]);
	});

	it("test_framed_message_includes_series_and_interval", () => {
		const result = evaluateThreshold(
			extractionResult([{ label: "US", points: points(5), currentIndex: 0 }], {
				intervalType: "day",
			}),
			ABSOLUTE,
			threshold("absolute", 10),
		);
		expect(result.breaches?.[0]).toBe(
			"The insight value (US) for previous day (5.0) is less than lower threshold (10.0)",
		);
	});

	it("test_unframed_message_uses_subject_without_interval_framing", () => {
		const result = evaluateThreshold(
			extractionResult([{ label: "result", points: points(5), currentIndex: 0 }], {
				subject: "The SQL insight value",
				framed: false,
			}),
			ABSOLUTE,
			threshold("absolute", 10),
		);
		expect(result.breaches?.[0]).toBe(
			"The SQL insight value (5.0) is less than lower threshold (10.0)",
		);
		expect(result.breaches?.[0]).not.toContain("interval");
	});

	it("test_value_formatter_formats_both_value_and_bounds", () => {
		const result = extractionResult([{ label: "A", points: points(5), currentIndex: 0 }], {
			valueFormatter: dollars,
		});
		const out = evaluateThreshold(result, ABSOLUTE, threshold("absolute", 10));
		expect(out.breaches?.[0]).toBe(
			"The insight value (A) for previous interval ($5.00) is less than lower threshold ($10.00)",
		);
	});

	it("test_percentage_threshold_ignores_value_formatter", () => {
		// A percentage change writes itself as a percentage, whatever the insight's axis says.
		const result = extractionResult([{ label: "A", points: points(10, 20), currentIndex: 1 }], {
			valueFormatter: dollars,
		});
		const out = evaluateThreshold(result, INCREASE, threshold("percentage", null, 0.5));
		expect(out.breaches?.[0]).toContain("100.00%");
		expect(out.breaches?.[0]).not.toContain("$");
	});
});
