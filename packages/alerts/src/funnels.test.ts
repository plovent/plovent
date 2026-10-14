/**
 * PostHog's tests of how a funnel's answer becomes series
 * (`products/alerts/backend/evaluation/test/test_funnels_extractor.py` at
 * `6e7cc9f`), test by test, a parameterized row as pytest names it.
 * PostHog mocks its funnel runner's result; here each is the answer
 * `POST /v0/query` gives the funnel question it maps to: a steps funnel's
 * `steps`, one line's after another, each step's `persons`; a trends
 * funnel's `periods` and each line's `conversion_rate`. A compared answer
 * keeps the period before under `previous`. Where PostHog asserts the date
 * range its runner was asked for, the window the check asks for is asserted
 * (`thresholdWindow`, `checkQuestion`).
 *
 * Left out: the rows and the test of an insight that excludes incomplete
 * periods (`dateRange.excludeIncompletePeriods`), which a question here
 * cannot: `test_trends_funnel_anchor_selection`'s two clipped rows and
 * `test_check_ongoing_interval_conflicts_with_clipped_query`.
 */

import { describe, expect, it } from "vitest";
import { AlertConfigError, AlertExtractionError } from "./errors.ts";
import { funnelsExtraction } from "./funnels.ts";
import type { FunnelsInsightFacts } from "./insight.ts";
import { checkQuestion, thresholdWindow } from "./question.ts";
import type { AlertConditionType, FunnelsAlertConfig } from "./types.ts";

type Json = Record<string, unknown>;

/** A steps funnel's answer: each step's people, one line. */
const steps = (...counts: number[]): Json => ({
	steps: counts.map((persons, i) => ({ step: i + 1, persons })),
});

/** A two-step funnel's facts, of the view given: steps when none is. */
const facts = (viz: string | null = null, stepCount = 2): FunnelsInsightFacts => ({
	kind: "FunnelsQuery",
	interval: "day",
	funnelVizType: viz ?? "steps",
	stepCount,
});

const config = (
	metric: FunnelsAlertConfig["metric"] = "conversion_from_start",
	funnelStep: number | null = null,
	checkOngoingInterval: boolean | null = null,
): FunnelsAlertConfig => ({
	type: "FunnelsAlertConfig",
	metric,
	funnel_step: funnelStep,
	...(checkOngoingInterval === null ? {} : { check_ongoing_interval: checkOngoingInterval }),
});

const extract = (
	results: unknown,
	options: {
		config?: FunnelsAlertConfig;
		viz?: string | null;
		conditionType?: AlertConditionType;
		stepCount?: number;
	} = {},
) =>
	funnelsExtraction(results, {
		alertId: "alert-1",
		condition: { type: options.conditionType ?? "absolute_value" },
		config: options.config ?? config(),
		insight: facts(options.viz ?? null, options.stepCount ?? 2),
	});

/** A trends funnel's line: a rate a day from 2024-01-01. */
const trendsLine = (data: number[], breakdown?: string[]): Json => ({
	...(breakdown ? { breakdown } : {}),
	entered: data.map(() => 100),
	converted: data,
	conversion_rate: data,
});

const days = (count: number) =>
	Array.from({ length: count }, (_, i) => `2024-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`);

const trendsAnswer = (...lines: Json[]): Json => ({
	periods: days(((lines[0]?.conversion_rate as number[] | undefined) ?? []).length),
	series: lines,
});

describe("test_funnels_extractor", () => {
	it.each([
		// From the start, the last step: 40/100.
		[[100, 40], null, 40.0],
		// Step over step: 30/50.
		[[100, 50, 30], config("conversion_from_previous", 2), 60.0],
		// From the start at step 1: 50/200.
		[[200, 50, 10], config("conversion_from_start", 1), 25.0],
		// No one at the base: a rate of 0.
		[[0, 0], null, 0.0],
	] as [number[], FunnelsAlertConfig | null, number][])(
		"test_conversion_rate %j",
		(counts, given, expected) => {
			const result = extract(steps(...counts), {
				...(given ? { config: given } : {}),
				stepCount: counts.length,
			});
			expect(result.series[0]?.points[0]?.value).toBe(expected);
		},
	);

	it("test_result_is_unframed_single_series", () => {
		const result = extract(steps(100, 40));
		expect(result.subject).toBe("The funnel conversion rate");
		expect(result.framed).toBe(false);
		expect(result.isBreakdown).toBe(false);
	});

	it.each([
		[
			"step_out_of_range",
			steps(100, 40),
			config("conversion_from_start", 5),
			null,
			"absolute_value",
			/out of range/,
		],
		[
			"from_previous_at_step_zero",
			steps(100, 40),
			config("conversion_from_previous", 0),
			null,
			"absolute_value",
			/undefined at the first step/,
		],
		[
			"relative_increase",
			steps(100, 40),
			null,
			null,
			"relative_increase",
			/absolute value conditions/,
		],
		[
			"relative_decrease",
			steps(100, 40),
			null,
			null,
			"relative_decrease",
			/absolute value conditions/,
		],
		[
			"no_count",
			{ steps: [{ step: 1 }, { step: 2 }] },
			null,
			null,
			"absolute_value",
			/non-numeric count/,
		],
		[
			"malformed_step",
			{ steps: [{ step: 1, persons: 100 }, "broken"] },
			null,
			null,
			"absolute_value",
			/malformed/,
		],
		// An object where the list should be must be refused, not read as an empty funnel.
		["steps_object", { steps: {} }, null, null, "absolute_value", /unexpected result shape/],
		[
			"trends_object",
			{ periods: [], series: {} },
			null,
			"trends",
			"absolute_value",
			/unexpected result shape/,
		],
	] as [string, unknown, FunnelsAlertConfig | null, string | null, AlertConditionType, RegExp][])(
		"test_extract_raises_extraction_error %s",
		(_name, result, given, viz, conditionType, match) => {
			const run = () =>
				extract(result, { ...(given ? { config: given } : {}), viz, conditionType });
			expect(run).toThrow(AlertExtractionError);
			expect(run).toThrow(match);
		},
	);

	it("test_none_result_raises_runtime_error", () => {
		// No answer means the query layer swallowed an error: an ordinary error, not an
		// extraction error, so it takes the harder failure path, as the other extractors' do.
		const run = () => extract(null);
		expect(run).toThrow("No results found");
		expect(run).not.toThrow(AlertExtractionError);
	});

	it.each([
		// The latest period is under way, so the last complete one is compared.
		["absolute_value", false, 1, 20.0],
		// `check_ongoing_interval` compares the one under way instead.
		["absolute_value", true, 2, 40.0],
		// A relative condition compares the same period, with the one before it.
		["relative_increase", false, 1, 20.0],
		["relative_increase", true, 2, 40.0],
	] as [AlertConditionType, boolean, number, number][])(
		"test_trends_funnel_anchor_selection %s %s",
		(conditionType, checkOngoing, expectedIndex, expectedValue) => {
			const result = extract(trendsAnswer(trendsLine([10.0, 20.0, 40.0])), {
				viz: "trends",
				conditionType,
				config: config("conversion_from_start", null, checkOngoing),
			});
			expect(result.subject).toBe("The funnel conversion rate");
			expect(result.unit).toBe("%");
			expect(result.isBreakdown).toBe(false);
			const series = result.series[0];
			expect(series?.currentIndex).toBe(expectedIndex);
			expect(series?.points[series.currentIndex]?.value).toBe(expectedValue);
		},
	);

	it("test_trends_funnel_breakdown_yields_one_series_per_value", () => {
		// The ongoing period compared, the only one of interest for each value.
		const result = extract(
			trendsAnswer(trendsLine([10.0, 40.0], ["Chrome"]), trendsLine([5.0, 20.0], ["Safari"])),
			{ viz: "trends", config: config("conversion_from_start", null, true) },
		);
		expect(result.isBreakdown).toBe(true);
		expect(
			Object.fromEntries(
				result.series.map((series) => [series.label, series.points[series.currentIndex]?.value]),
			),
		).toEqual({ Chrome: 40.0, Safari: 20.0 });
	});

	it("test_trends_funnel_compare_evaluates_current_period_only", () => {
		const answer = {
			...trendsAnswer(trendsLine([10.0, 40.0])),
			previous: trendsAnswer(trendsLine([8.0, 30.0])),
		};
		const result = extract(answer, {
			viz: "trends",
			config: config("conversion_from_start", null, true),
		});
		expect(result.series).toHaveLength(1);
		const [series] = result.series;
		expect(series?.points[series.currentIndex]?.value).toBe(40.0);
	});

	it.each([[null], ["trends"]])("test_empty_result_is_benign_no_data %s", (viz) => {
		// No one in the window is no data this interval, not a misconfiguration: one missing
		// point, which the comparator passes over.
		const result = extract(viz === "trends" ? { periods: [], series: [] } : { steps: [] }, { viz });
		expect(result.series).toHaveLength(1);
		const [series] = result.series;
		expect(series?.points[series.currentIndex]?.value).toBeNull();
	});

	it("test_unsupported_viz_raises", () => {
		// A time-to-convert funnel has no conversion rate: refused as at save.
		const run = () => extract(steps(100, 40), { viz: "time_to_convert" });
		expect(run).toThrow(AlertConfigError);
		expect(run).toThrow(/aren't supported for the/);
	});

	it("test_breakdown_yields_one_series_per_value", () => {
		const result = extract({
			steps: [
				{ step: 1, breakdown: ["US"], persons: 100 },
				{ step: 2, breakdown: ["US"], persons: 40 },
				{ step: 1, breakdown: ["DE"], persons: 80 },
				{ step: 2, breakdown: ["DE"], persons: 20 },
			],
		});
		expect(result.isBreakdown).toBe(true);
		expect(result.series).toHaveLength(2);
		expect(result.series[0]?.label).toBe("US");
		expect(result.series[0]?.points[0]?.value).toBe(40.0);
		expect(result.series[1]?.label).toBe("DE");
		expect(result.series[1]?.points[0]?.value).toBe(25.0);
	});

	it("test_compared_funnel_evaluates_current_period_only", () => {
		// A compared funnel's period before is its own answer, beside: only the current is read.
		const result = extract({
			steps: [
				{ step: 1, persons: 1000 },
				{ step: 2, persons: 100 },
			],
			previous: {
				steps: [
					{ step: 1, persons: 800 },
					{ step: 2, persons: 120 },
				],
			},
		});
		expect(result.isBreakdown).toBe(false);
		expect(result.series).toHaveLength(1);
		// The current period: 100/1000.
		expect(result.series[0]?.points[0]?.value).toBe(10.0);
	});

	it("test_breakdown_compared_funnel_evaluates_current_breakdowns_only", () => {
		const line = (value: string, first: number, second: number) => [
			{ step: 1, breakdown: [value], persons: first },
			{ step: 2, breakdown: [value], persons: second },
		];
		const result = extract({
			steps: [...line("US", 100, 40), ...line("DE", 80, 20)],
			previous: { steps: [...line("US", 90, 30), ...line("DE", 70, 10)] },
		});
		expect(result.isBreakdown).toBe(true);
		expect(new Set(result.series.map((series) => series.label))).toEqual(new Set(["US", "DE"]));
		expect(
			Object.fromEntries(result.series.map((series) => [series.label, series.points[0]?.value])),
		).toEqual({ US: 40.0, DE: 25.0 });
	});

	it("test_trends_funnel_relative_widens_date_range_to_cover_lookback", () => {
		// A relative condition compares with a period before, which the insight's own window may
		// not hold: the check asks for the last three days.
		const insight = facts("trends");
		const condition = { type: "relative_increase" } as const;
		const window = thresholdWindow(insight, condition, 0);
		expect(window).toEqual({ from: "-3d" });
		const question = {
			kind: "funnel",
			steps: [{ event: "step_a" }, { event: "step_b" }],
			view: "trends",
			interval: "day",
		};
		expect(checkQuestion(question, window)).toEqual({ ...question, window: { from: "-3d" } });
		const result = funnelsExtraction(trendsAnswer(trendsLine([10.0, 20.0, 40.0])), {
			alertId: "alert-1",
			condition,
			config: config(),
			insight,
		});
		expect(result.series[0]?.points[1]?.value).toBe(20.0);
	});

	it("test_absolute_funnel_does_not_override_the_insight_date_range", () => {
		// An absolute condition reads the insight's window as saved: widening it would change
		// what a steps funnel's alert has always evaluated.
		const window = thresholdWindow(facts("steps"), { type: "absolute_value" }, 0);
		expect(window).toBeNull();
		const question = {
			kind: "funnel",
			steps: [{ event: "step_a" }, { event: "step_b" }],
			window: { from: "-30d" },
		};
		expect(checkQuestion(question, window)).toEqual(question);
	});
});

// plovent's own: what the answer's shape adds to PostHog's.
describe("a funnel's answer, read", () => {
	it("labels a line by its breakdown's values, no value and the rest by PostHog's words", () => {
		const result = extract({
			steps: [
				{ step: 1, breakdown: ["Chrome", "Mac"], persons: 10 },
				{ step: 2, breakdown: ["Chrome", "Mac"], persons: 5 },
				{ step: 1, breakdown: [null, "Mac"], persons: 4 },
				{ step: 2, breakdown: [null, "Mac"], persons: 1 },
				{ step: 1, breakdown: null, other: true, persons: 2 },
				{ step: 2, breakdown: null, other: true, persons: 2 },
			],
		});
		expect(result.series.map((series) => series.label)).toEqual([
			"Chrome, Mac",
			"None (i.e. no value), Mac",
			"Other (i.e. all remaining values)",
		]);
		expect(result.series.map((series) => series.points[0]?.value)).toEqual([50, 25, 100]);
	});

	it("cuts lines where the step numbers start again when the step count is not given", () => {
		const result = funnelsExtraction(
			{
				steps: [
					{ step: 1, breakdown: ["US"], persons: 100 },
					{ step: 2, breakdown: ["US"], persons: 40 },
					{ step: 3, breakdown: ["US"], persons: 10 },
					{ step: 1, breakdown: ["DE"], persons: 80 },
					{ step: 2, breakdown: ["DE"], persons: 20 },
					{ step: 3, breakdown: ["DE"], persons: 8 },
				],
			},
			{
				alertId: "alert-1",
				condition: { type: "absolute_value" },
				config: config("conversion_from_previous", 2),
				insight: { kind: "FunnelsQuery", funnelVizType: "steps" },
			},
		);
		expect(result.series.map((series) => [series.label, series.points[0]?.value])).toEqual([
			["US", 25],
			["DE", 40],
		]);
	});

	it("refuses steps that do not make whole lines of the funnel's steps", () => {
		expect(() => extract(steps(100, 40, 10), { stepCount: 2 })).toThrow(
			/unexpected result shape \(3 steps for a funnel of 2\)/,
		);
	});

	it("reads a trends funnel's period without a rate as missing, and dates its points", () => {
		const result = extract(
			{ periods: days(3), series: [{ conversion_rate: [10, "n/a", 30] }] },
			{ viz: "trends" },
		);
		const [series] = result.series;
		expect(series?.points).toEqual([
			{ date: "2024-01-01T00:00:00Z", value: 10 },
			{ date: "2024-01-02T00:00:00Z", value: null },
			{ date: "2024-01-03T00:00:00Z", value: 30 },
		]);
		expect(series?.currentIndex).toBe(1);
	});
});
