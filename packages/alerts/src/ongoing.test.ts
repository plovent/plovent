/**
 * PostHog's tests of when `check_ongoing_interval` is turned on for an
 * alert left without it (`products/alerts/backend/evaluation/test/
 * test_check_ongoing_default.py` at `6e7cc9f`), case by case. Each insight is
 * given by what the rule reads of PostHog's query: its kind, interval,
 * display and funnel visualization.
 */

import { describe, expect, it } from "vitest";
import type { InsightFacts } from "./insight.ts";
import { shouldDefaultCheckOngoingInterval } from "./ongoing.ts";
import type { IntervalType } from "./types.ts";

const TRENDS = "TrendsAlertConfig";
const FUNNELS = "FunnelsAlertConfig";

const trendsQuery = (interval: IntervalType = "day", nonTimeSeries = false): InsightFacts => ({
	kind: "TrendsQuery",
	interval,
	...(nonTimeSeries ? { display: "BoldNumber" } : {}),
});

const funnelsQuery = (interval: IntervalType = "day", viz = "trends"): InsightFacts => ({
	kind: "FunnelsQuery",
	interval,
	funnelVizType: viz,
});

const threshold = (upper: number | null = 100, lower: number | null = null) => ({
	type: "absolute",
	bounds: { ...(upper === null ? {} : { upper }), ...(lower === null ? {} : { lower }) },
});

const ABSOLUTE = { type: "absolute_value" };
const INCREASE = { type: "relative_increase" };
const DECREASE = { type: "relative_decrease" };

describe("TestShouldDefaultCheckOngoingInterval", () => {
	it.each([
		["trends day + 15min", trendsQuery(), TRENDS, ABSOLUTE, threshold(), "every_15_minutes", true],
		["trends day + hourly", trendsQuery(), TRENDS, ABSOLUTE, threshold(), "hourly", true],
		[
			"trends day + real_time increase",
			trendsQuery(),
			TRENDS,
			INCREASE,
			threshold(),
			"real_time",
			true,
		],
		["trends day + daily", trendsQuery(), TRENDS, ABSOLUTE, threshold(), "daily", false],
		["trends hour + hourly", trendsQuery("hour"), TRENDS, ABSOLUTE, threshold(), "hourly", false],
		[
			"trends hour + 15min",
			trendsQuery("hour"),
			TRENDS,
			ABSOLUTE,
			threshold(),
			"every_15_minutes",
			true,
		],
		["trends no upper bound", trendsQuery(), TRENDS, ABSOLUTE, threshold(null, 5), "hourly", false],
		["trends decrease condition", trendsQuery(), TRENDS, DECREASE, threshold(), "hourly", false],
		[
			"trends non-time-series",
			trendsQuery("day", true),
			TRENDS,
			ABSOLUTE,
			threshold(),
			"hourly",
			false,
		],
		[
			"trends funnel day + 15min",
			funnelsQuery(),
			FUNNELS,
			ABSOLUTE,
			threshold(),
			"every_15_minutes",
			true,
		],
		[
			"steps funnel day + 15min",
			funnelsQuery("day", "steps"),
			FUNNELS,
			ABSOLUTE,
			threshold(),
			"every_15_minutes",
			false,
		],
		["trends funnel day + daily", funnelsQuery(), FUNNELS, ABSOLUTE, threshold(), "daily", false],
	] as const)(
		"test_should_default %s",
		(_name, insight, type, condition, given, cadence, expected) => {
			expect(
				shouldDefaultCheckOngoingInterval({
					insight,
					config: { type },
					condition,
					threshold: given,
					calculationInterval: cadence,
				}),
			).toBe(expected);
		},
	);

	it.each([
		["hogql config", { type: "HogQLAlertConfig" }],
		["not a dict", null],
	] as const)("test_non_ongoing_config_never_defaults %s", (_name, config) => {
		expect(
			shouldDefaultCheckOngoingInterval({
				insight: trendsQuery(),
				config,
				condition: ABSOLUTE,
				threshold: threshold(),
				calculationInterval: "hourly",
			}),
		).toBe(false);
	});
});
