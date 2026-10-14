/**
 * PostHog's tests of an alert's quiet hours (`posthog/tasks/alerts/test/
 * test_schedule_restriction.py` at `019dfc5109`, its rows as `39d86ba8e4`
 * left them): blocked in the alert's own zone; the next free minute; the
 * scan's cap, tried once more a day later and then given up, each logged;
 * and the due time recomputed after the quiet hours change — cleared, moved
 * to the first free minute and on by the alert's offset unless that is
 * quiet too, with a start time, and not kept at a stale moved time.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type AlertSchedule,
	alertCheckOffset,
	isBlockedAt,
	nextCheckAtAfterScheduleRestrictionChange,
	nextUnblocked,
} from "./schedule.ts";

const at = (iso: string) => Date.parse(iso);

const ALERT_ID = "0193f3c6-2a4b-7d2e-8f00-3c1b5d7e9a10";
const HOURLY_OFFSET = alertCheckOffset("hourly", ALERT_ID);

describe("TestIsUtcDatetimeBlockedAndNextUnblocked", () => {
	const alert = (timezone: string, restriction: AlertSchedule["schedule_restriction"]) => ({
		id: "test-id",
		timezone,
		schedule_restriction: restriction,
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("test_is_blocked_reads_alert_timezone_and_restriction", () => {
		const given = alert("America/Los_Angeles", {
			blocked_windows: [{ start: "10:00", end: "12:00" }],
		});
		expect(isBlockedAt(given, at("2024-06-01T18:00:00Z"))).toBe(true);
	});

	it("test_next_unblocked_advances_to_end_of_window", () => {
		const given = alert("UTC", { blocked_windows: [{ start: "10:00", end: "12:00" }] });
		expect(nextUnblocked(given, at("2024-06-01T11:00:00Z"))).toBe(at("2024-06-01T12:00:00Z"));
	});

	it("test_next_unblocked_retries_and_logs_when_scan_hits_cap", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const given = alert("UTC", { blocked_windows: [{ start: "10:00", end: "12:00" }] });
		expect(nextUnblocked(given, at("2024-06-01T11:00:00Z"), { maxSteps: 5 })).toBe(
			at("2024-06-03T11:00:00Z"),
		);
		expect(warn).toHaveBeenCalledTimes(2);
		expect(warn).toHaveBeenCalledWith(expect.any(String), { alertId: "test-id", attempt: 0 });
		expect(error).toHaveBeenCalledTimes(1);
		expect(error).toHaveBeenCalledWith(expect.any(String), { alertId: "test-id" });
	});
});

describe("TestNextCheckAtAfterScheduleRestrictionChange", () => {
	const hourlyAlert = (overrides: Partial<AlertSchedule>): AlertSchedule => ({
		id: ALERT_ID,
		calculation_interval: "hourly",
		next_check_at: null,
		schedule_start_time: null,
		schedule_restriction: null,
		timezone: "UTC",
		...overrides,
	});

	it("test_cleared_restriction_schedules_from_now_and_restores_existing_value", () => {
		const existing = at("2026-04-07T18:30:00Z");
		const alert = hourlyAlert({ next_check_at: existing });
		expect(nextCheckAtAfterScheduleRestrictionChange(alert, at("2026-04-06T14:00:00Z"))).toBe(
			at("2026-04-06T15:00:00Z") + HOURLY_OFFSET,
		);
		expect(alert.next_check_at).toBe(existing);
	});

	it.each([
		// The first free minute is a window's end on the hour, so the alert's offset moves the check past it.
		["offset_after_window_end", [{ start: "11:00", end: "16:00" }], HOURLY_OFFSET],
		// The offset would land inside the next quiet window, so the check stays on the first free minute.
		[
			"offset_inside_next_window",
			[
				{ start: "11:00", end: "16:00" },
				{ start: "16:01", end: "17:00" },
			],
			0,
		],
	])(
		"test_future_next_check_inside_blocked_window_snaps_to_first_unblocked_minute %s",
		(_name, blockedWindows, offset) => {
			const alert = hourlyAlert({
				schedule_restriction: { blocked_windows: blockedWindows },
				next_check_at: at("2026-04-06T15:30:00Z"),
			});
			expect(nextCheckAtAfterScheduleRestrictionChange(alert, at("2026-04-06T14:00:00Z"))).toBe(
				at("2026-04-06T16:00:00Z") + offset,
			);
		},
	);

	it("test_custom_schedule_start_time_inside_blocked_window_snaps_to_first_unblocked_minute", () => {
		const alert = hourlyAlert({
			schedule_restriction: { blocked_windows: [{ start: "22:00", end: "07:00" }] },
			schedule_start_time: "22:30",
		});
		expect(nextCheckAtAfterScheduleRestrictionChange(alert, at("2026-04-06T20:00:00Z"))).toBe(
			at("2026-04-07T07:00:00Z"),
		);
	});

	it("test_does_not_keep_stale_snap_when_earlier_runs_are_allowed", () => {
		const alert = hourlyAlert({
			timezone: "America/Toronto",
			schedule_restriction: { blocked_windows: [{ start: "14:00", end: "16:00" }] },
			next_check_at: at("2026-04-06T20:00:00Z"),
		});
		expect(nextCheckAtAfterScheduleRestrictionChange(alert, at("2026-04-06T16:44:00Z"))).toBe(
			at("2026-04-06T17:00:00Z") + HOURLY_OFFSET,
		);
	});
});
