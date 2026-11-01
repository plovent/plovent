/**
 * What an alert reads of the question its insight saves (`question.ts`),
 * Plovent's own: the kinds that can carry an alert, as PostHog's
 * `alertable_query_kind` (`products/product_analytics/backend/models/insight.py`
 * at `019dfc5109`) lets trends, funnels, SQL and metrics; the facts PostHog's rules read off
 * a query, read off a question; and the question a check asks, PostHog's
 * date range override written as a `window`, never compared.
 */

import { describe, expect, it } from "vitest";
import { checkQuestion, insightFacts, isAlertable, thresholdWindow } from "./question.ts";

type Json = Record<string, unknown>;

const TREND: Json = { v: 1, kind: "trend", series: [{ event: "$pageview" }] };
const FUNNEL: Json = {
	v: 1,
	kind: "funnel",
	steps: [{ event: "$pageview" }, { event: "signed_up" }, { event: "paid" }],
};

describe("insightFacts", () => {
	it("reads a trend: a day unless it says, its series, formulas, breakdowns and comparison", () => {
		expect(insightFacts(TREND)).toEqual({
			kind: "TrendsQuery",
			interval: "day",
			display: null,
			hasBreakdown: false,
			compare: false,
			daysOfWeek: null,
			seriesCount: 1,
			formulaCount: 0,
		});
		expect(
			insightFacts({
				...TREND,
				interval: "hour",
				series: [{ event: "a" }, { event: "b" }],
				formulas: [{ formula: "A/B" }],
				breakdowns: [{ property: "$browser" }],
				compare_to: "-1w",
				days_of_week: [1, 2, 7],
			}),
		).toEqual({
			kind: "TrendsQuery",
			interval: "hour",
			display: null,
			hasBreakdown: true,
			compare: true,
			// ISO's Monday 1 to Sunday 7, as PostHog's Sunday 0 to Saturday 6.
			daysOfWeek: [1, 2, 0],
			seriesCount: 2,
			formulaCount: 1,
		});
	});

	it("reads a total trend as PostHog's non-time-series one: one value a series, no interval", () => {
		expect(insightFacts({ ...TREND, interval: "total" })).toMatchObject({
			interval: null,
			display: "BoldNumber",
		});
	});

	it("reads a funnel: its view, steps unless it says, its interval and steps", () => {
		expect(insightFacts(FUNNEL)).toEqual({
			kind: "FunnelsQuery",
			interval: "day",
			funnelVizType: "steps",
			stepCount: 3,
		});
		expect(insightFacts({ ...FUNNEL, view: "trends", interval: "week" })).toMatchObject({
			funnelVizType: "trends",
			interval: "week",
		});
	});
});

describe("isAlertable", () => {
	it.each([
		["trend", true],
		["funnel", true],
		["retention", false],
		["stickiness", false],
		["lifecycle", false],
		["paths", false],
		["paths_v1", false],
		["web_overview", false],
		["web_stats", false],
		["sql", true],
		["metrics", true],
	])("a saved %s: %s", (kind, alertable) => {
		expect(isAlertable({ v: 1, kind })).toBe(alertable);
	});

	it.each([["box_plot"], ["calendar_heatmap"], ["slope"]])(
		"not a trend drawn as a %s, whose answer is not lines",
		(display) => {
			expect(isAlertable({ ...TREND, display })).toBe(false);
		},
	);

	it("not anything else", () => {
		expect(isAlertable(null)).toBe(false);
		expect(isAlertable([TREND])).toBe(false);
		expect(isAlertable({})).toBe(false);
	});
});

describe("thresholdWindow", () => {
	const facts = (question: Json) => {
		const read = insightFacts(question);
		if (!read) throw new Error("not alertable");
		return read;
	};

	it("asks a trend's last intervals: two for a value, three for a change, and the delay's", () => {
		expect(thresholdWindow(facts(TREND), { type: "absolute_value" }, 0)).toEqual({ from: "-2d" });
		expect(thresholdWindow(facts(TREND), { type: "relative_increase" }, 0)).toEqual({
			from: "-3d",
		});
		expect(thresholdWindow(facts(TREND), { type: "relative_decrease" }, 2)).toEqual({
			from: "-5d",
		});
		expect(
			thresholdWindow(facts({ ...TREND, interval: "hour" }), { type: "absolute_value" }, 0),
		).toEqual({ from: "-2h" });
		expect(
			thresholdWindow(facts({ ...TREND, interval: "month" }), { type: "absolute_value" }, 0),
		).toEqual({ from: "-2m" });
	});

	it("leaves a total trend its own window", () => {
		expect(
			thresholdWindow(facts({ ...TREND, interval: "total" }), { type: "absolute_value" }, 0),
		).toBeNull();
	});

	it("leaves a funnel its own window, but widens a change's to three of its intervals", () => {
		expect(thresholdWindow(facts(FUNNEL), { type: "absolute_value" }, 0)).toBeNull();
		expect(
			thresholdWindow(
				facts({ ...FUNNEL, view: "trends", interval: "week" }),
				{ type: "relative_increase" },
				0,
			),
		).toEqual({ from: "-3w" });
	});
});

describe("checkQuestion", () => {
	it("replaces the window, drops the comparison, and keeps the rest", () => {
		const saved = {
			...TREND,
			window: { from: "-30d", to: "-1d" },
			compare: true,
			compare_to: "-1w",
			filter_test_accounts: true,
		};
		expect(checkQuestion(saved, { from: "-2d" })).toEqual({
			...TREND,
			window: { from: "-2d" },
			filter_test_accounts: true,
			dedupe: true,
		});
	});

	it("keeps the saved window where none is given", () => {
		expect(checkQuestion({ ...TREND, window: { from: "-30d" }, compare: true }, null)).toEqual({
			...TREND,
			window: { from: "-30d" },
			dedupe: true,
		});
	});

	it("reads a trend's events once each, and asks a funnel as saved", () => {
		expect(checkQuestion({ ...TREND, dedupe: false }, null)).toMatchObject({ dedupe: true });
		expect(checkQuestion(FUNNEL, null)).toEqual(FUNNEL);
	});
});
