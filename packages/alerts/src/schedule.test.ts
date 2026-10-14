/**
 * PostHog's tests of an alert's schedule (`products/alerts_platform/backend/
 * tests/test_scheduling.py` at `019dfc5109`, its rows as `39d86ba8e4` left
 * them, and `posthog/scheduling/test/test_jitter.py`): quiet hours checked
 * and stored the one way — off, overnight, merged, touching, the whole day
 * refused, too many windows before merging, malformed times, equal ends, the
 * 30-minute minimum, an end at midnight, unknown keys; a start time on
 * create for every cadence and after an edit; each alert at its own minute
 * inside its cadence's window, a check later and a late one; calendar
 * anchors in the project's zone; a due time past its anchor not skipping a
 * period; daylight saving time either way, Lord Howe's half hour among it;
 * local weekends; the scan for the next free minute, in local time and
 * across the clocks changing; and the offset drawn from an id. Its
 * `TestRecurrenceDispatch` is the alerts platform's, whose alerts are logs'.
 */

import { describe, expect, it } from "vitest";
import {
	alertCheckOffset,
	deterministicOffset,
	isWeekend,
	nextCalendarCheckTime,
	parseBlockedWindows,
	scanNextUnblocked,
	validateAndNormalizeScheduleRestriction,
	validateAndNormalizeScheduleStartTime,
} from "./schedule.ts";
import type { AlertCalculationInterval } from "./types.ts";

const at = (iso: string) => Date.parse(iso);

const MINUTE = 60_000;

// Wednesday 2026-03-18 12:00 UTC.
const NOW = at("2026-03-18T12:00:00Z");
const PREV_CHECK = at("2026-03-18T11:47:00Z");
const ALERT_ID = "0193f3c6-2a4b-7d2e-8f00-3c1b5d7e9a10";

/** Python's `str(UUID(int=n))`. */
const uuidOfInt = (n: number): string => {
	const hex = n.toString(16).padStart(32, "0");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

describe("TestValidateAndNormalizeScheduleRestriction", () => {
	it.each([
		[null, null],
		[{}, null],
		[{ blocked_windows: [] }, null],
		[
			{ blocked_windows: [{ start: "22:00", end: "07:00" }] },
			{ blocked_windows: [{ start: "22:00", end: "07:00" }] },
		],
	])("test_normalize_feature_off_or_valid_overnight %#", (raw, expected) => {
		expect(validateAndNormalizeScheduleRestriction(raw)).toEqual(expected);
	});

	it("test_merges_overlapping_same_day_windows", () => {
		const raw = {
			blocked_windows: [
				{ start: "10:30", end: "11:00" },
				{ start: "10:40", end: "11:15" },
			],
		};
		expect(validateAndNormalizeScheduleRestriction(raw)).toEqual({
			blocked_windows: [{ start: "10:30", end: "11:15" }],
		});
	});

	it("test_adjacent_half_open_windows_merge", () => {
		const raw = {
			blocked_windows: [
				{ start: "12:00", end: "13:00" },
				{ start: "13:00", end: "14:00" },
			],
		};
		expect(validateAndNormalizeScheduleRestriction(raw)).toEqual({
			blocked_windows: [{ start: "12:00", end: "14:00" }],
		});
	});

	it("test_rejects_full_day_coverage", () => {
		const raw = {
			blocked_windows: [
				{ start: "00:00", end: "12:00" },
				{ start: "12:00", end: "00:00" },
			],
		};
		expect(() => validateAndNormalizeScheduleRestriction(raw)).toThrow(/at least one time/);
	});

	it("test_rejects_too_many_windows_before_merge", () => {
		const raw = {
			blocked_windows: Array.from({ length: 6 }, (_, i) => ({
				start: `${String(i).padStart(2, "0")}:00`,
				end: `${String(i).padStart(2, "0")}:30`,
			})),
		};
		expect(() => validateAndNormalizeScheduleRestriction(raw)).toThrow(/At most 5/);
	});

	it.each([["12:00:00"], ["not_a_time"]])("test_rejects_malformed_times %s", (bad) => {
		const raw = { blocked_windows: [{ start: bad, end: "13:00" }] };
		expect(() => validateAndNormalizeScheduleRestriction(raw)).toThrow();
	});

	it("test_rejects_equal_start_and_end", () => {
		const raw = { blocked_windows: [{ start: "10:00", end: "10:00" }] };
		expect(() => validateAndNormalizeScheduleRestriction(raw)).toThrow(/differ/);
	});

	it.each([
		["same_day_too_short", "10:00", "10:29", false],
		["same_day_minimum", "10:00", "10:30", true],
		["overnight_too_short", "23:50", "00:09", false],
		["overnight_minimum", "23:40", "00:10", true],
	] as const)("test_enforces_minimum_window_length %s", (_name, start, end, valid) => {
		const raw = { blocked_windows: [{ start, end }] };
		if (valid) expect(validateAndNormalizeScheduleRestriction(raw)).toEqual(raw);
		else expect(() => validateAndNormalizeScheduleRestriction(raw)).toThrow(/at least 30 minutes/);
	});

	it("test_evening_until_midnight_preserves_end_at_midnight", () => {
		const raw = { blocked_windows: [{ start: "19:00", end: "00:00" }] };
		expect(validateAndNormalizeScheduleRestriction(raw)).toEqual(raw);
	});

	it.each([
		["unknown_root_key", { typo: true }],
		["missing_blocked_windows", { enabled: true }],
		["unknown_window_key", { blocked_windows: [{ start: "10:00", end: "11:00", typo: true }] }],
	])("test_rejects_unknown_schedule_restriction_keys %s", (_name, raw) => {
		expect(() => validateAndNormalizeScheduleRestriction(raw)).toThrow();
	});
});

describe("TestScheduleStartTime", () => {
	it("test_accepts_any_valid_minute", () => {
		expect(validateAndNormalizeScheduleStartTime("08:02")).toBe("08:02");
	});

	it("test_hourly_check_returns_to_the_custom_minute_after_a_quiet_hours_delay", () => {
		expect(
			nextCalendarCheckTime("hourly", {
				now: at("2026-04-07T07:00:00Z"),
				timezone: "UTC",
				nextCheckAt: at("2026-04-07T07:00:00Z"),
				alertId: ALERT_ID,
				scheduleStartTime: "22:30",
			}),
		).toBe(at("2026-04-07T08:30:00Z"));
	});

	it("test_hourly_alert_created_after_its_start_time_uses_the_first_future_check", () => {
		expect(
			nextCalendarCheckTime("hourly", {
				now: at("2026-04-06T23:50:00Z"),
				timezone: "UTC",
				nextCheckAt: null,
				alertId: ALERT_ID,
				scheduleStartTime: "09:35",
			}),
		).toBe(at("2026-04-07T00:35:00Z"));
	});

	it.each([
		["real_time", "09:35", "2026-03-18T09:35:00Z"],
		["every_15_minutes", "00:00", "2026-03-18T09:45:00Z"],
		["every_15_minutes", "00:05", "2026-03-18T09:35:00Z"],
		["every_15_minutes", "00:55", "2026-03-18T09:40:00Z"],
		["hourly", "00:00", "2026-03-18T10:00:00Z"],
		["hourly", "00:05", "2026-03-18T10:05:00Z"],
		["hourly", "00:55", "2026-03-18T09:55:00Z"],
		["daily", "09:35", "2026-03-18T09:35:00Z"],
		["weekly", "09:35", "2026-03-23T09:35:00Z"],
		["monthly", "09:35", "2026-04-01T09:35:00Z"],
	] as const)(
		"test_next_check_uses_schedule_start_time_on_create %s %s",
		(interval: AlertCalculationInterval, startTime, expected) => {
			expect(
				nextCalendarCheckTime(interval, {
					now: at("2026-03-18T09:30:00Z"),
					timezone: "UTC",
					nextCheckAt: null,
					alertId: ALERT_ID,
					scheduleStartTime: startTime,
				}),
			).toBe(at(expected));
		},
	);

	it.each([
		["real_time", "2026-03-18T09:30:00Z", "2026-03-18T09:33:00Z"],
		["hourly", "2026-03-18T09:30:00Z", "2026-03-18T10:35:00Z"],
		["hourly", "2026-03-18T09:30:01Z", "2026-03-18T10:35:00Z"],
		["every_15_minutes", "2026-03-18T09:30:00Z", "2026-03-18T09:50:00Z"],
		["every_15_minutes", "2026-03-18T09:30:01Z", "2026-03-18T09:50:00Z"],
		["daily", "2026-03-18T09:30:00Z", "2026-03-19T09:35:00Z"],
		["weekly", "2026-03-18T09:30:00Z", "2026-03-30T09:35:00Z"],
		["monthly", "2026-03-18T09:30:00Z", "2026-05-01T09:35:00Z"],
	] as const)(
		"test_next_check_respects_the_cadence_after_an_anchor_edit %s %s",
		(interval: AlertCalculationInterval, now, expected) => {
			expect(
				nextCalendarCheckTime(interval, {
					now: at(now),
					timezone: "UTC",
					nextCheckAt: at("2026-03-18T09:30:00Z"),
					alertId: ALERT_ID,
					scheduleStartTime: "09:35",
				}),
			).toBe(at(expected));
		},
	);
});

describe("TestNextCalendarCheckTime", () => {
	it.each([
		// Sub-daily cadences keep one check an interval and skip the checks missed. Real time keeps
		// its phase; the others run at the alert's offset into the interval after the check before.
		["real_time_from_prev", "real_time", PREV_CHECK, "2026-03-18T12:01:00Z"],
		["real_time_first_check", "real_time", null, "2026-03-18T12:02:00Z"],
		["15min_from_prev", "every_15_minutes", PREV_CHECK, "2026-03-18T12:00:00Z"],
		["hourly_from_prev", "hourly", PREV_CHECK, "2026-03-18T12:00:00Z"],
		["hourly_skips_backlog", "hourly", at("2026-03-18T05:47:00Z"), "2026-03-18T12:00:00Z"],
	] as const)(
		"test_sub_daily_advances_from_previous %s",
		(_name, interval: AlertCalculationInterval, nextCheckAt, expected) => {
			expect(
				nextCalendarCheckTime(interval, {
					now: NOW,
					timezone: "UTC",
					nextCheckAt,
					alertId: ALERT_ID,
				}),
			).toBe(at(expected) + alertCheckOffset(interval, ALERT_ID));
		},
	);

	it.each([
		// name, interval, cadence, first minute of the window, first minute after it
		["every_15_minutes", "every_15_minutes", 15 * MINUTE, 1, 4],
		["hourly", "hourly", 60 * MINUTE, 2, 14],
		["daily", "daily", 24 * 60 * MINUTE, 2, 60],
		["weekly", "weekly", 7 * 24 * 60 * MINUTE, 2, 60],
	] as const)(
		"test_each_alert_checks_at_its_own_minute_inside_the_window %s",
		(_name, interval: AlertCalculationInterval, cadence, firstMinute, endMinute) => {
			const minutePeriod = Math.min(cadence, 60 * MINUTE) / MINUTE;
			const minutesUsed = new Set<number>();
			for (let index = 0; index < 600; index++) {
				const alertId = uuidOfInt(index);
				const check = nextCalendarCheckTime(interval, {
					now: NOW,
					timezone: "UTC",
					nextCheckAt: null,
					alertId,
				});
				const following = nextCalendarCheckTime(interval, {
					now: check,
					timezone: "UTC",
					nextCheckAt: check,
					alertId,
				});
				const lateNow = check + cadence * 2.5;
				const late = nextCalendarCheckTime(interval, {
					now: lateNow,
					timezone: "UTC",
					nextCheckAt: check,
					alertId,
				});
				const minute = new Date(check).getUTCMinutes() % minutePeriod;
				expect(minute).toBeGreaterThanOrEqual(firstMinute);
				expect(minute).toBeLessThan(endMinute);
				expect(following - check).toBe(cadence);
				expect(late).toBeGreaterThan(lateNow);
				expect([
					new Date(late).getUTCMinutes() % minutePeriod,
					new Date(late).getUTCSeconds(),
				]).toEqual([minute, new Date(check).getUTCSeconds()]);
				minutesUsed.add(minute);
			}
			expect([...minutesUsed].sort((a, b) => a - b)).toEqual(
				Array.from({ length: endMinute - firstMinute }, (_, i) => firstMinute + i),
			);
		},
	);

	it.each([
		// Daily: the 1am hour local tomorrow; US/Pacific is UTC-7 then.
		["daily_pacific", "daily", "US/Pacific", "2026-03-19T08:00:00Z"],
		// Weekly: the 3am hour next Monday local (2026-03-23), 3am PDT = 10:00 UTC.
		["weekly_pacific", "weekly", "US/Pacific", "2026-03-23T10:00:00Z"],
		// Monthly: the 4am hour on the 1st of next month, 4am PDT = 11:00 UTC.
		["monthly_pacific", "monthly", "US/Pacific", "2026-04-01T11:00:00Z"],
	] as const)(
		"test_calendar_anchors_in_team_timezone %s",
		(_name, interval: AlertCalculationInterval, timezone, anchor) => {
			const result = nextCalendarCheckTime(interval, {
				now: NOW,
				timezone,
				nextCheckAt: PREV_CHECK,
				alertId: ALERT_ID,
			});
			expect(result).toBe(at(anchor) + alertCheckOffset(interval, ALERT_ID));
		},
	);

	it.each([
		// Enabling an alert or changing its threshold sets its due time to now, so a due time
		// later in the day than the anchor is the common case.
		["due_after_the_anchor", "UTC", "09:35", "2026-03-19T09:40:00Z", "2026-03-20T09:35:00Z"],
		// 02:30 does not happen on 2026-03-08 in New York: that day's check ran at 03:30 local,
		// and the due time carries the shift.
		[
			"due_shifted_by_spring_forward",
			"America/New_York",
			"02:30",
			"2026-03-08T07:30:00Z",
			"2026-03-09T06:30:00Z",
		],
	] as const)(
		"test_a_due_time_past_the_anchor_does_not_skip_a_period %s",
		(_name, timezone, anchor, dueAt, expected) => {
			expect(
				nextCalendarCheckTime("daily", {
					now: at(dueAt),
					timezone,
					nextCheckAt: at(dueAt),
					alertId: ALERT_ID,
					scheduleStartTime: anchor,
				}),
			).toBe(at(expected));
		},
	);

	it("test_daily_across_dst_spring_forward", () => {
		// The US moved its clocks on 2026-03-08: 1am local is 09:00 UTC before, 08:00 after.
		const before = nextCalendarCheckTime("daily", {
			now: at("2026-03-07T12:00:00Z"),
			timezone: "US/Pacific",
			nextCheckAt: null,
			alertId: ALERT_ID,
		});
		const after = nextCalendarCheckTime("daily", {
			now: at("2026-03-08T12:00:00Z"),
			timezone: "US/Pacific",
			nextCheckAt: null,
			alertId: ALERT_ID,
		});
		expect(new Date(before).getUTCHours()).toBe(9);
		expect(new Date(after).getUTCHours()).toBe(8);
	});

	it.each([
		[
			"weekly_spring_forward",
			"weekly",
			"America/New_York",
			"2026-03-06T12:00:00Z",
			null,
			"2026-03-09T07:00:00Z",
		],
		[
			"monthly_fall_back",
			"monthly",
			"America/New_York",
			"2026-10-31T12:00:00Z",
			null,
			"2026-11-01T09:00:00Z",
		],
		[
			"hourly_repeated_hour",
			"hourly",
			"America/New_York",
			"2026-11-01T05:03:00Z",
			"2026-11-01T05:03:00Z",
			"2026-11-01T06:00:00Z",
		],
		// Lord Howe moves its clocks by 30 minutes at 02:00. In October the 02:00 hour starts at
		// 02:30 (15:30 UTC), one hour after the 01:00 hour starts.
		[
			"hourly_half_hour_spring_forward",
			"hourly",
			"Australia/Lord_Howe",
			"2026-10-03T14:33:00Z",
			"2026-10-03T14:33:00Z",
			"2026-10-03T15:30:00Z",
		],
		// A check that runs late, at 01:50 local, still finds the 30-minute 02:00 hour.
		[
			"hourly_half_hour_spring_forward_late",
			"hourly",
			"Australia/Lord_Howe",
			"2026-10-03T15:20:00Z",
			"2026-10-03T13:33:00Z",
			"2026-10-03T15:30:00Z",
		],
		// In April the 01:00 hour lasts 90 minutes, so the 02:00 hour starts at 15:30 UTC.
		[
			"hourly_half_hour_fall_back",
			"hourly",
			"Australia/Lord_Howe",
			"2026-04-04T14:03:00Z",
			"2026-04-04T14:03:00Z",
			"2026-04-04T15:30:00Z",
		],
		[
			"hourly_half_hour_fall_back_late",
			"hourly",
			"Australia/Lord_Howe",
			"2026-04-04T14:40:00Z",
			"2026-04-04T13:03:00Z",
			"2026-04-04T15:30:00Z",
		],
	] as const)(
		"test_checks_keep_local_wall_time_across_dst %s",
		(_name, interval: AlertCalculationInterval, timezone, now, nextCheckAt, intervalStart) => {
			expect(
				nextCalendarCheckTime(interval, {
					now: at(now),
					timezone,
					nextCheckAt: nextCheckAt === null ? null : at(nextCheckAt),
					alertId: ALERT_ID,
				}),
			).toBe(at(intervalStart) + alertCheckOffset(interval, ALERT_ID));
		},
	);
});

describe("test_jitter", () => {
	it.each([
		["whole_window", 10 * MINUTE, 0, 2 * MINUTE + 53_000],
		["after_floor", 12 * MINUTE, 2 * MINUTE, 12 * MINUTE + 53_000],
		["empty_window", 0, 2 * MINUTE, 2 * MINUTE],
	] as const)("test_deterministic_offset %s", (_name, window, floor, expected) => {
		expect(deterministicOffset("alert-1", window, floor)).toBe(expected);
		const offsets = Array.from({ length: 500 }, (_, index) =>
			deterministicOffset(`alert-${index}`, window, floor),
		);
		expect(Math.min(...offsets)).toBeGreaterThanOrEqual(floor);
		expect(Math.max(...offsets)).toBeLessThanOrEqual(floor + Math.max(window - 1000, 0));
	});
});

describe("TestIsWeekend", () => {
	it.each([
		// Friday 23:00 UTC is already Saturday 08:00 in Tokyo.
		["tokyo_saturday", "2026-03-20T23:00:00Z", "Asia/Tokyo", true],
		["utc_friday", "2026-03-20T23:00:00Z", "UTC", false],
		// Sunday 05:00 UTC is still Saturday 22:00 in Pacific.
		["pacific_saturday", "2026-03-22T05:00:00Z", "US/Pacific", true],
	] as const)("test_weekend_is_local %s", (_name, now, timezone, expected) => {
		expect(isWeekend(at(now), timezone)).toBe(expected);
	});
});

describe("TestScanNextUnblockedUtc", () => {
	const windows = (...pairs: [string, string][]) =>
		parseBlockedWindows(
			validateAndNormalizeScheduleRestriction({
				blocked_windows: pairs.map(([start, end]) => ({ start, end })),
			}),
		);

	it.each([
		// Inside a same-day window: its end, the window being half open.
		["inside_window", ["09:00", "17:00"], "2026-03-18T12:30:00Z", "UTC", "17:00"],
		// Outside every window: itself, to the minute.
		["outside_window", ["09:00", "17:00"], "2026-03-18T18:15:00Z", "UTC", "18:15"],
		// Overnight 22:00–06:00: 23:00 moves to 06:00 the next day.
		["overnight_window", ["22:00", "06:00"], "2026-03-18T23:00:00Z", "UTC", "06:00"],
	] as const)("test_snapping %s", (_name, window, candidate, timezone, expected) => {
		const result = scanNextUnblocked(at(candidate), timezone, windows([window[0], window[1]]));
		expect(result).not.toBeNull();
		expect(new Date(result ?? 0).toISOString().slice(11, 16)).toBe(expected);
	});

	it("test_window_is_evaluated_in_local_time", () => {
		// 09:00–17:00 in Pacific (PDT, UTC-7): 12:00 UTC is 05:00 local, not blocked.
		const blocked = windows(["09:00", "17:00"]);
		expect(scanNextUnblocked(at("2026-03-18T12:00:00Z"), "US/Pacific", blocked)).toBe(
			at("2026-03-18T12:00:00Z"),
		);
		// 18:00 UTC is 11:00 local: blocked until 17:00 local, 00:00 UTC the next day.
		expect(scanNextUnblocked(at("2026-03-18T18:00:00Z"), "US/Pacific", blocked)).toBe(
			at("2026-03-19T00:00:00Z"),
		);
	});

	it.each([
		["spring_forward", ["01:30", "03:30"], "2026-03-08T06:30:00Z", "2026-03-08T07:30:00Z"],
		["fall_back", ["00:30", "02:00"], "2026-11-01T05:00:00Z", "2026-11-01T07:00:00Z"],
	] as const)("test_scan_respects_dst_offset_changes %s", (_name, window, candidate, expected) => {
		expect(
			scanNextUnblocked(at(candidate), "America/New_York", windows([window[0], window[1]])),
		).toBe(at(expected));
	});
});
