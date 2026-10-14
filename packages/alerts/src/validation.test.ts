/**
 * PostHog's tests of an alert's configuration against its insight
 * (`posthog/tasks/alerts/test/test_validate_alert_config.py` at `6e7cc9f`,
 * its SQL rows and tests at `019dfc5109`), test by test, a parameterized row
 * as pytest names it. Each insight is given by what the rules read of
 * PostHog's query (`InsightFacts`): its kind, display, series and formula
 * counts, steps and funnel view.
 *
 * Left out: `wrapper_node_unwrapped`: facts are read off a question, which
 * has no wrapper node to unwrap.
 */

import { describe, expect, it } from "vitest";
import { AlertConfigError } from "./errors.ts";
import type { InsightFacts } from "./insight.ts";
import {
	insightThresholdHasBounds,
	THRESHOLD_BOUNDS_REQUIRED_MESSAGE,
	validateAlertConfig,
} from "./validation.ts";

type Json = Record<string, unknown>;

const baseCondition = (type = "absolute_value"): Json => ({ type });

const baseConfig = (seriesIndex = 0): Json => ({
	type: "TrendsAlertConfig",
	series_index: seriesIndex,
});

const baseQuery = (seriesCount = 1, display: string | null = null): InsightFacts => ({
	kind: "TrendsQuery",
	interval: "day",
	display,
	seriesCount,
	formulaCount: 0,
});

const funnelsConfig = (metric = "conversion_from_start"): Json => ({
	type: "FunnelsAlertConfig",
	metric,
	funnel_step: null,
});

const funnelsQuery = (viz: string | null = null, stepCount = 2): InsightFacts => ({
	kind: "FunnelsQuery",
	funnelVizType: viz,
	stepCount,
});

const hogqlConfig = (): Json => ({ type: "HogQLAlertConfig", evaluation: "last_row" });

const hogqlQuery = (): InsightFacts => ({ kind: "HogQLQuery" });

const ZSCORE = { type: "zscore", threshold: 0.95, window: 30 };

const baseThreshold = (type = "absolute", bounds: Json | null = null): Json => ({
	type,
	bounds: bounds ?? { upper: 1.0 },
});

/** A formula trend's facts: one series, the formulas `A` and `A*2`, a bold number. */
const FORMULAS: InsightFacts = {
	kind: "TrendsQuery",
	interval: "day",
	display: "BoldNumber",
	seriesCount: 1,
	formulaCount: 2,
};

const validate = (
	insight: InsightFacts,
	condition: unknown,
	config: unknown,
	threshold: unknown,
	calculationInterval: unknown,
	extra: { detectorConfig?: unknown; requireThresholdBounds?: boolean } = {},
) => validateAlertConfig({ insight, condition, config, threshold, calculationInterval, ...extra });

describe("TestValidateAlertConfig", () => {
	it.each([
		[
			"valid_absolute_config",
			baseQuery(),
			baseCondition(),
			baseConfig(),
			baseThreshold(),
			"daily",
			null,
		],
		[
			"valid_relative_increase",
			baseQuery(1, "ActionsLineGraph"),
			baseCondition("relative_increase"),
			baseConfig(),
			baseThreshold(),
			"daily",
			null,
		],
		[
			"none_condition",
			baseQuery(),
			null,
			baseConfig(),
			null,
			"daily",
			/Alert has invalid condition: None/,
		],
		[
			"empty_condition",
			baseQuery(),
			{},
			baseConfig(),
			null,
			"daily",
			/Alert has invalid condition/,
		],
		[
			"invalid_condition_type",
			baseQuery(),
			{ type: "bogus" },
			baseConfig(),
			null,
			"daily",
			/Alert has invalid condition/,
		],
		[
			"missing_config",
			baseQuery(),
			baseCondition(),
			null,
			null,
			"daily",
			/Unsupported alert config type: None/,
		],
		[
			"missing_config_type",
			baseQuery(),
			baseCondition(),
			{ series_index: 0 },
			null,
			"daily",
			/Unsupported alert config type/,
		],
		[
			"invalid_config_schema",
			baseQuery(),
			baseCondition(),
			{ type: "TrendsAlertConfig" },
			null,
			"daily",
			/Alert has invalid TrendsAlertConfig/,
		],
		[
			"unsupported_query_kind",
			funnelsQuery(null, 0),
			baseCondition(),
			baseConfig(),
			null,
			"daily",
			/query kind 'FunnelsQuery' is not supported/,
		],
		[
			"relative_on_pie",
			baseQuery(1, "ActionsPie"),
			baseCondition("relative_increase"),
			baseConfig(),
			null,
			"daily",
			/not compatible with non time series/,
		],
		[
			"relative_on_bold_number",
			baseQuery(1, "BoldNumber"),
			baseCondition("relative_decrease"),
			baseConfig(),
			null,
			"daily",
			/not compatible with non time series/,
		],
		[
			"absolute_with_percentage_threshold",
			baseQuery(),
			baseCondition("absolute_value"),
			baseConfig(),
			baseThreshold("percentage"),
			"daily",
			/Absolute value alerts require an absolute threshold, but a percentage threshold was configured/,
		],
		[
			"check_ongoing_no_upper_absolute",
			baseQuery(),
			baseCondition("absolute_value"),
			{ type: "TrendsAlertConfig", series_index: 0, check_ongoing_interval: true },
			baseThreshold("absolute", { lower: 0 }),
			"daily",
			/check_ongoing_interval is only supported .* when upper threshold is specified/,
		],
		[
			"check_ongoing_no_upper_relative",
			baseQuery(1, "ActionsLineGraph"),
			baseCondition("relative_increase"),
			{ type: "TrendsAlertConfig", series_index: 0, check_ongoing_interval: true },
			baseThreshold("absolute", { lower: 0 }),
			"daily",
			/check_ongoing_interval is only supported .* when upper threshold is specified/,
		],
		[
			"series_index_out_of_range",
			baseQuery(1),
			baseCondition(),
			baseConfig(5),
			null,
			"daily",
			/series_index 5 is out of range \(query has 1 series\)/,
		],
		[
			"series_index_valid_with_formulas",
			FORMULAS,
			baseCondition(),
			baseConfig(1),
			baseThreshold(),
			"daily",
			null,
		],
		[
			"series_index_out_of_range_with_formulas",
			FORMULAS,
			baseCondition(),
			baseConfig(2),
			null,
			"daily",
			/series_index 2 is out of range \(query has 2 series\)/,
		],
		[
			"valid_calculation_interval",
			baseQuery(),
			baseCondition(),
			baseConfig(),
			baseThreshold(),
			"daily",
			null,
		],
		[
			"invalid_calculation_interval",
			baseQuery(),
			baseCondition(),
			baseConfig(),
			baseThreshold(),
			"every_5_minutes",
			/Invalid calculation interval: every_5_minutes/,
		],
		[
			"none_calculation_interval",
			baseQuery(),
			baseCondition(),
			baseConfig(),
			baseThreshold(),
			null,
			/Invalid calculation interval: None/,
		],
		[
			"valid_funnels_config",
			funnelsQuery(),
			baseCondition("absolute_value"),
			funnelsConfig(),
			baseThreshold(),
			"daily",
			null,
		],
		[
			"funnels_config_with_trends_query_rejected",
			baseQuery(),
			baseCondition("absolute_value"),
			funnelsConfig(),
			baseThreshold(),
			"daily",
			/Funnel alert config requires a FunnelsQuery insight/,
		],
		[
			"funnels_relative_decrease_rejected",
			funnelsQuery(),
			baseCondition("relative_decrease"),
			funnelsConfig(),
			baseThreshold(),
			"daily",
			/This funnel only supports absolute value conditions/,
		],
		[
			"funnels_relative_increase_rejected",
			funnelsQuery(),
			baseCondition("relative_increase"),
			funnelsConfig(),
			baseThreshold(),
			"daily",
			/This funnel only supports absolute value conditions/,
		],
		[
			"funnels_from_previous_at_step_zero_rejected",
			funnelsQuery(),
			baseCondition("absolute_value"),
			{ type: "FunnelsAlertConfig", metric: "conversion_from_previous", funnel_step: 0 },
			baseThreshold(),
			"daily",
			/undefined at the first step/,
		],
		[
			"funnels_negative_step_rejected",
			funnelsQuery(),
			baseCondition("absolute_value"),
			{ type: "FunnelsAlertConfig", metric: "conversion_from_start", funnel_step: -1 },
			baseThreshold(),
			"daily",
			/funnel_step must be >= 0/,
		],
		[
			// A two-step funnel.
			"funnels_step_out_of_range_rejected",
			funnelsQuery(),
			baseCondition("absolute_value"),
			{ type: "FunnelsAlertConfig", metric: "conversion_from_start", funnel_step: 5 },
			baseThreshold(),
			"daily",
			/funnel_step 5 is out of range \(funnel has 2 steps\)/,
		],
		[
			"funnels_trends_viz_accepted",
			funnelsQuery("trends"),
			baseCondition("absolute_value"),
			funnelsConfig(),
			baseThreshold(),
			"daily",
			null,
		],
		[
			"funnels_time_to_convert_viz_rejected",
			funnelsQuery("time_to_convert"),
			baseCondition("absolute_value"),
			funnelsConfig(),
			baseThreshold(),
			"daily",
			/aren't supported for the/,
		],
		[
			"funnels_flow_viz_rejected",
			funnelsQuery("flow"),
			baseCondition("absolute_value"),
			funnelsConfig(),
			baseThreshold(),
			"daily",
			/aren't supported for the/,
		],
		[
			"funnels_trends_relative_condition_accepted",
			funnelsQuery("trends"),
			baseCondition("relative_increase"),
			funnelsConfig(),
			baseThreshold(),
			"daily",
			null,
		],
		[
			// A funnel without a view is a steps funnel.
			"funnels_steps_relative_condition_rejected",
			funnelsQuery(),
			baseCondition("relative_increase"),
			funnelsConfig(),
			baseThreshold(),
			"daily",
			/only supports absolute value conditions/,
		],
		[
			"valid_hogql_config",
			hogqlQuery(),
			baseCondition(),
			hogqlConfig(),
			baseThreshold(),
			"daily",
			null,
		],
		[
			"hogql_config_with_trends_query_rejected",
			baseQuery(),
			baseCondition(),
			hogqlConfig(),
			baseThreshold(),
			"daily",
			/SQL alert config requires a HogQLQuery insight/,
		],
		[
			"hogql_absolute_condition_with_percentage_threshold_rejected",
			hogqlQuery(),
			baseCondition("absolute_value"),
			hogqlConfig(),
			baseThreshold("percentage"),
			"daily",
			/Absolute value alerts require an absolute threshold/,
		],
	] as [string, InsightFacts, unknown, unknown, unknown, unknown, RegExp | null][])(
		"test_validate_alert_config %s",
		(_name, query, condition, config, threshold, calculationInterval, expected) => {
			const run = () => validate(query, condition, config, threshold, calculationInterval);
			if (expected === null) {
				expect(run).not.toThrow();
			} else {
				expect(run).toThrow(AlertConfigError);
				expect(run).toThrow(expected);
			}
		},
	);

	it.each([
		["hogql", hogqlQuery(), hogqlConfig()],
		["trends", baseQuery(), baseConfig()],
	] as [string, InsightFacts, Json][])(
		"test_threshold_alert_requires_at_least_one_bound %s",
		(_name, query, config) => {
			expect(() =>
				validate(query, baseCondition(), config, baseThreshold("absolute", {}), "daily"),
			).toThrow(/At least one threshold bound/);
		},
	);

	it("test_detector_alert_allows_empty_threshold_bounds", () => {
		expect(() =>
			validate(baseQuery(), baseCondition(), baseConfig(), baseThreshold("absolute", {}), "daily", {
				detectorConfig: { type: "zscore", threshold: 0.95, window: 30 },
			}),
		).not.toThrow();
	});

	it("test_detector_alert_rejects_non_time_series_trend", () => {
		expect(() =>
			validate(
				baseQuery(1, "ActionsPie"),
				baseCondition(),
				baseConfig(),
				baseThreshold(),
				"daily",
				{
					detectorConfig: { type: "zscore", threshold: 0.95, window: 30 },
				},
			),
		).toThrow("Anomaly detection isn't supported for non time series trends");
	});

	it("test_any_row_hogql_alert_rejects_relative_conditions", () => {
		expect(() =>
			validate(
				hogqlQuery(),
				baseCondition("relative_increase"),
				{ type: "HogQLAlertConfig", evaluation: "any_row" },
				baseThreshold("percentage"),
				"daily",
			),
		).toThrow(/Any-row SQL alerts only support absolute value conditions/);
	});

	it("test_invalid_hogql_config_rejected", () => {
		expect(() =>
			validate(
				hogqlQuery(),
				baseCondition(),
				{ type: "HogQLAlertConfig", evaluation: "sideways" },
				baseThreshold(),
				"daily",
			),
		).toThrow(/invalid HogQLAlertConfig/);
	});

	it("test_hogql_config_without_evaluation_rejected", () => {
		// `evaluation` is required: no silent default.
		expect(() =>
			validate(
				hogqlQuery(),
				baseCondition(),
				{ type: "HogQLAlertConfig" },
				baseThreshold(),
				"daily",
			),
		).toThrow(/invalid HogQLAlertConfig/);
	});

	it("test_first_row_hogql_alert_accepts_relative_conditions", () => {
		// Unlike any-row, first-row is a time axis, newest first, so a change is meaningful.
		expect(() =>
			validate(
				hogqlQuery(),
				baseCondition("relative_increase"),
				{ type: "HogQLAlertConfig", evaluation: "first_row" },
				baseThreshold("percentage"),
				"daily",
			),
		).not.toThrow();
	});

	it("test_detector_config_accepted_for_hogql_insight", () => {
		// SQL insights take a detector over their last-row or first-row series.
		expect(() =>
			validate(hogqlQuery(), baseCondition(), hogqlConfig(), baseThreshold(), "daily", {
				detectorConfig: ZSCORE,
			}),
		).not.toThrow();
	});

	it("test_detector_config_rejected_for_any_row_hogql_alert", () => {
		// Any-row's rows are entities, not a time series: refused at save, not at every check.
		expect(() =>
			validate(
				hogqlQuery(),
				baseCondition(),
				{ type: "HogQLAlertConfig", evaluation: "any_row" },
				baseThreshold(),
				"daily",
				{ detectorConfig: ZSCORE },
			),
		).toThrow(/Anomaly detection isn't supported for any-row SQL alerts/);
	});

	it("test_detector_config_rejected_for_unsupported_insight", () => {
		// Funnels have no detector extractor, so a detector config is refused at save.
		expect(() =>
			validate(
				funnelsQuery(null, 1),
				baseCondition(),
				{ type: "FunnelsAlertConfig", metric: "conversion_from_start", funnel_step: null },
				baseThreshold(),
				"daily",
				{ detectorConfig: { type: "zscore", threshold: 0.95, window: 30 } },
			),
		).toThrow(/Anomaly detection alerts aren't supported/);
	});

	it("test_skips_threshold_bounds_when_not_required", () => {
		expect(() =>
			validate(baseQuery(), baseCondition(), baseConfig(), baseThreshold("absolute", {}), "daily", {
				requireThresholdBounds: false,
			}),
		).not.toThrow();
	});
});

// plovent's own: the messages whole, Python's `str()` of what was given in them.
describe("messages as PostHog writes them", () => {
	it("writes a refused value as Python's repr", () => {
		expect(() => validate(baseQuery(), { type: "bogus" }, baseConfig(), null, "daily")).toThrow(
			"Alert has invalid condition: {'type': 'bogus'}",
		);
		expect(() =>
			validate(baseQuery(), baseCondition(), { series_index: 0, enabled: true }, null, "daily"),
		).toThrow("Unsupported alert config type: {'series_index': 0, 'enabled': True}");
		expect(() =>
			validate(
				baseQuery(),
				baseCondition(),
				{ type: "TrendsAlertConfig", series_index: "0" },
				null,
				"daily",
			),
		).toThrow(
			"Alert has invalid TrendsAlertConfig: {'type': 'TrendsAlertConfig', 'series_index': '0'}",
		);
		expect(() =>
			validate(
				baseQuery(),
				baseCondition(),
				baseConfig(),
				{ type: "absolute", bounds: { upper: "x" } },
				"daily",
			),
		).toThrow(
			"Alert has invalid threshold configuration: {'type': 'absolute', 'bounds': {'upper': 'x'}}",
		);
	});

	it("names the condition's own value where PostHog writes the enum", () => {
		expect(() =>
			validate(
				baseQuery(),
				baseCondition("relative_increase"),
				{ type: "TrendsAlertConfig", series_index: 0, check_ongoing_interval: true },
				baseThreshold("absolute", { lower: 0 }),
				"daily",
			),
		).toThrow(
			"check_ongoing_interval is only supported for alert condition relative_increase when upper threshold is specified",
		);
	});

	it("writes a metrics config's refusals as PostHog's `_validate_metrics_alert_config` does", () => {
		const metrics: InsightFacts = { kind: "MetricsQuery" };
		expect(() =>
			validate(
				baseQuery(),
				baseCondition(),
				{ type: "MetricsAlertConfig" },
				baseThreshold(),
				"daily",
			),
		).toThrow("Metrics alert config requires a MetricsQuery insight, got 'TrendsQuery'");
		expect(() =>
			validate(
				metrics,
				baseCondition(),
				{ type: "MetricsAlertConfig", check_ongoing_interval: "yes" },
				baseThreshold(),
				"daily",
			),
		).toThrow(
			"Alert has invalid MetricsAlertConfig: {'type': 'MetricsAlertConfig', 'check_ongoing_interval': 'yes'}",
		);
		expect(() =>
			validate(
				metrics,
				baseCondition(),
				{ type: "MetricsAlertConfig", check_ongoing_interval: true },
				baseThreshold("absolute", { lower: 1 }),
				"daily",
			),
		).toThrow(
			"check_ongoing_interval is only supported for alert condition absolute_value when upper threshold is specified",
		);
		expect(() =>
			validate(metrics, baseCondition(), { type: "MetricsAlertConfig" }, baseThreshold(), "daily", {
				detectorConfig: ZSCORE,
			}),
		).toThrow("Anomaly detection alerts aren't supported for MetricsQuery insights");
		expect(() =>
			validate(
				metrics,
				baseCondition("relative_decrease"),
				{ type: "MetricsAlertConfig", check_ongoing_interval: true },
				baseThreshold("absolute", { lower: 1 }),
				"daily",
			),
		).not.toThrow();
	});

	it("reads a config's fields as JSON: a boolean is not an index, a type no prototype's", () => {
		expect(() =>
			validate(
				baseQuery(),
				baseCondition(),
				{ type: "TrendsAlertConfig", series_index: true },
				baseThreshold(),
				"daily",
			),
		).toThrow("Alert has invalid TrendsAlertConfig");
		expect(() =>
			validate(baseQuery(), baseCondition(), { type: "constructor" }, baseThreshold(), "daily"),
		).toThrow("Unsupported alert config type: {'type': 'constructor'}");
	});

	it("tells a threshold with bounds from one without", () => {
		expect(insightThresholdHasBounds({ type: "absolute", bounds: { upper: 1 } })).toBe(true);
		expect(insightThresholdHasBounds({ type: "absolute", bounds: { lower: 0 } })).toBe(true);
		expect(insightThresholdHasBounds({ type: "absolute", bounds: {} })).toBe(false);
		expect(insightThresholdHasBounds({ type: "absolute" })).toBe(false);
		expect(insightThresholdHasBounds(null)).toBe(false);
		expect(insightThresholdHasBounds({ type: "bogus", bounds: { upper: 1 } })).toBe(false);
		expect(THRESHOLD_BOUNDS_REQUIRED_MESSAGE).toBe(
			"At least one threshold bound (lower or upper) must be provided.",
		);
	});
});
