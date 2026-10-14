/**
 * PostHog's scheduling tests of its two fast cadences
 * (`posthog/api/test/test_alert_15_minute_interval.py`,
 * `TestAlert15MinuteScheduling`, at `019dfc5109`, and
 * `test_alert_real_time_interval.py`, `TestAlertRealTimeScheduling`, at
 * `6e7cc9f`): their place in the order due alerts are taken in, the next
 * check in the next quarter hour at the alert's offset and 2 minutes on, and
 * an interval that is none or unknown refused. Their plan entitlements and
 * real-time limits are PostHog's billing, left out.
 */

import { describe, expect, it } from "vitest";
import {
	type AlertSchedule,
	alertCheckOffset,
	calculationIntervalToOrder,
	nextCheckTime,
} from "./schedule.ts";

const at = (iso: string) => Date.parse(iso);

const ALERT_ID = "0193f3c6-2a4b-7d2e-8f00-3c1b5d7e9a10";

const alert = (calculationInterval: string): AlertSchedule => ({
	id: ALERT_ID,
	calculation_interval: calculationInterval,
	next_check_at: at("2026-04-06T14:00:00Z"),
	timezone: "UTC",
	schedule_start_time: null,
	schedule_restriction: null,
	skip_weekend: false,
});

describe("TestAlert15MinuteScheduling", () => {
	it("test_calculation_interval_to_order_ranks_every_15_minutes_before_hourly", () => {
		expect(calculationIntervalToOrder("every_15_minutes")).toBeLessThan(
			calculationIntervalToOrder("hourly"),
		);
	});

	it("test_next_check_time_advances_by_15_minutes", () => {
		expect(nextCheckTime(alert("every_15_minutes"), at("2026-04-06T14:00:00Z"))).toBe(
			at("2026-04-06T14:15:00Z") + alertCheckOffset("every_15_minutes", ALERT_ID),
		);
	});

	it("test_calculation_interval_to_order_raises_for_none", () => {
		expect(() => calculationIntervalToOrder(null)).toThrow(
			"Invalid alert calculation interval: None",
		);
	});

	it("test_calculation_interval_to_order_raises_for_unknown_interval", () => {
		expect(() => calculationIntervalToOrder("every_5_minutes")).toThrow(
			"Unhandled alert calculation interval",
		);
	});
});

describe("TestAlertRealTimeScheduling", () => {
	it("test_calculation_interval_to_order_ranks_real_time_first", () => {
		expect(calculationIntervalToOrder("real_time")).toBeLessThan(
			calculationIntervalToOrder("every_15_minutes"),
		);
	});

	it("test_next_check_time_advances_by_2_minutes", () => {
		expect(nextCheckTime(alert("real_time"), at("2026-04-06T14:00:00Z"))).toBe(
			at("2026-04-06T14:02:00Z"),
		);
	});
});
