/**
 * Late data's hold (`late.ts`), Plovent's own: a check that would read an
 * interval still filling with late data waits until 15 minutes after it
 * ended, batch exports' rule (API.md §5.26, §5.29); one that reads the
 * interval under way, or an insight's own window, runs when due. PostHog
 * checks at the minute an alert is due, and has no such rule.
 */

import { describe, expect, it } from "vitest";
import type { FunnelsInsightFacts, TrendsInsightFacts } from "./insight.ts";
import { type LateDataInput, lateDataHold } from "./late.ts";

const at = (iso: string) => Date.parse(iso);

const HOURLY: TrendsInsightFacts = { kind: "TrendsQuery", interval: "hour" };

const hold = (fields: Partial<LateDataInput> = {}) =>
	lateDataHold({
		insight: HOURLY,
		config: { type: "TrendsAlertConfig", series_index: 0 },
		condition: { type: "absolute_value" },
		detector: false,
		delay: 0,
		now: at("2026-09-10T10:02:00Z"),
		timezone: "UTC",
		weekStart: "sunday",
		...fields,
	});

const ONGOING = { type: "TrendsAlertConfig", series_index: 0, check_ongoing_interval: true };

describe("lateDataHold", () => {
	it("holds an hourly trend's check at 10:02 until a quarter past: the 09:00 hour has just ended", () => {
		expect(hold()).toBe(at("2026-09-10T10:15:00Z"));
	});

	it("lets it run once the quarter hour has passed", () => {
		expect(hold({ now: at("2026-09-10T10:15:00Z") })).toBeNull();
		expect(hold({ now: at("2026-09-10T10:40:00Z") })).toBeNull();
	});

	it("does not hold a check of the interval under way", () => {
		expect(hold({ config: ONGOING })).toBeNull();
		expect(hold({ config: ONGOING, condition: { type: "relative_increase" } })).toBeNull();
	});

	it("holds a detector's check, which scores the last completed interval whatever its config", () => {
		expect(hold({ config: ONGOING, detector: true })).toBe(at("2026-09-10T10:15:00Z"));
	});

	it("holds a decrease, which never reads the interval under way", () => {
		expect(hold({ config: ONGOING, condition: { type: "relative_decrease" } })).toBe(
			at("2026-09-10T10:15:00Z"),
		);
	});

	it("never holds a total trend or a steps funnel, which read their own window up to now", () => {
		expect(
			hold({ insight: { kind: "TrendsQuery", interval: null, display: "BoldNumber" } }),
		).toBeNull();
		const steps: FunnelsInsightFacts = {
			kind: "FunnelsQuery",
			interval: "hour",
			funnelVizType: "steps",
		};
		expect(hold({ insight: steps })).toBeNull();
	});

	it("holds a funnel trend's check as a trend's", () => {
		const trends: FunnelsInsightFacts = {
			kind: "FunnelsQuery",
			interval: "hour",
			funnelVizType: "trends",
		};
		expect(hold({ insight: trends })).toBe(at("2026-09-10T10:15:00Z"));
		expect(
			hold({ insight: trends, config: { ...ONGOING, type: "FunnelsAlertConfig" } }),
		).toBeNull();
	});

	it("reads further back with a delay, whose interval ended long enough ago", () => {
		// The 08:00 hour, ended at 09:00.
		expect(hold({ delay: 1 })).toBeNull();
	});

	it("ends a day at the project's midnight", () => {
		const daily: TrendsInsightFacts = { kind: "TrendsQuery", interval: "day" };
		// 00:05 in Berlin on the 11th: the 10th has just ended there.
		expect(
			hold({ insight: daily, timezone: "Europe/Berlin", now: at("2026-09-10T22:05:00Z") }),
		).toBe(at("2026-09-10T22:15:00Z"));
		expect(hold({ insight: daily, now: at("2026-09-10T22:05:00Z") })).toBeNull();
	});

	it("ends a week where the project's week starts", () => {
		const weekly: TrendsInsightFacts = { kind: "TrendsQuery", interval: "week" };
		// Monday 2026-09-14, 00:05.
		const monday = at("2026-09-14T00:05:00Z");
		expect(hold({ insight: weekly, weekStart: "monday", now: monday })).toBe(
			at("2026-09-14T00:15:00Z"),
		);
		// Weeks starting on Sunday: the last one ended a day ago.
		expect(hold({ insight: weekly, weekStart: "sunday", now: monday })).toBeNull();
	});
});
