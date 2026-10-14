/**
 * PostHog's tests of a schedule's fire times (`products/data_modeling/
 * backend/test/test_schedule.py` at `938cae8f0d`, MIT), case by case: the
 * hash, the minute, hour, weekly and monthly buckets, their spread over a
 * thousand ids, tiers of one id kept apart, the boundaries between kinds,
 * and pinned phases. Not its jitter (plovent has none), nor its guards for
 * PostHog's first scheduler or Temporal. Then plovent's own: the buckets
 * PostHog's arithmetic gives for named ids, run in Python, and a pin's zone.
 */

import { describe, expect, it } from "vitest";
import type { ScheduleRange, ScheduleSpec } from "./calendar.ts";
import { buildScheduleSpec, deterministicInt } from "./schedule.ts";

const MINUTE = 60;
const HOUR = 3600;
const DAY = 24 * HOUR;

/** Python's `str(uuid.UUID(int=i))`. */
function uuidOfInt(i: number): string {
	const hex = i.toString(16).padStart(32, "0");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const uuid4 = (): string => crypto.randomUUID();

/** The one calendar of a spec. */
function calendarOf(spec: ScheduleSpec) {
	const calendar = spec.calendars[0];
	if (!calendar) throw new Error("no calendar");
	return calendar;
}

const starts = (ranges: readonly ScheduleRange[]): number[] => ranges.map((range) => range.start);

/** Every value the ranges cover, as `range(r.start, r.end + 1)` does. */
function covered(ranges: readonly ScheduleRange[]): Set<number> {
	const values = new Set<number>();
	for (const range of ranges) for (let v = range.start; v <= range.end; v++) values.add(v);
	return values;
}

describe("TestDeterministicInt", () => {
	it("test_same_inputs_produce_same_output", () => {
		const entityId = "12345678-1234-5678-1234-567812345678";
		expect(deterministicInt(entityId, "salt")).toEqual(deterministicInt(entityId, "salt"));
	});

	it("test_different_salts_produce_different_outputs", () => {
		const entityId = "12345678-1234-5678-1234-567812345678";
		expect(deterministicInt(entityId, "a")).not.toEqual(deterministicInt(entityId, "b"));
	});

	it("test_different_ids_produce_different_outputs", () => {
		const idA = "12345678-1234-5678-1234-567812345678";
		const idB = "87654321-4321-8765-4321-876543218765";
		expect(deterministicInt(idA, "salt")).not.toEqual(deterministicInt(idB, "salt"));
	});
});

describe("TestShortIntervalSpec", () => {
	it("test_15min_uses_calendar_spec_with_4_minutes", () => {
		const spec = buildScheduleSpec(uuid4(), 15 * MINUTE);
		expect(spec.calendars).toHaveLength(1);
		expect(calendarOf(spec).minute).toHaveLength(4);
	});

	it("test_30min_uses_calendar_spec_with_2_minutes", () => {
		const spec = buildScheduleSpec(uuid4(), 30 * MINUTE);
		expect(calendarOf(spec).minute).toHaveLength(2);
	});

	it("test_1hr_uses_calendar_spec_with_1_minute", () => {
		const spec = buildScheduleSpec(uuid4(), HOUR);
		expect(calendarOf(spec).minute).toHaveLength(1);
	});

	it("test_15min_runs_every_hour", () => {
		const spec = buildScheduleSpec(uuid4(), 15 * MINUTE);
		expect(calendarOf(spec).hour).toHaveLength(1);
		expect(calendarOf(spec).hour[0]?.start).toEqual(0);
		expect(calendarOf(spec).hour[0]?.end).toEqual(23);
	});

	it("test_15min_minutes_are_spaced_15_apart", () => {
		const spec = buildScheduleSpec(uuid4(), 15 * MINUTE);
		const mins = starts(calendarOf(spec).minute).sort((a, b) => a - b);
		for (let i = 1; i < mins.length; i++) {
			expect((mins[i] as number) - (mins[i - 1] as number)).toEqual(15);
		}
	});

	it("test_deterministic_same_id", () => {
		const entityId = uuid4();
		const specA = buildScheduleSpec(entityId, 30 * MINUTE);
		const specB = buildScheduleSpec(entityId, 30 * MINUTE);
		expect(calendarOf(specA).minute).toEqual(calendarOf(specB).minute);
	});

	it("test_timezone_set", () => {
		const spec = buildScheduleSpec(uuid4(), 15 * MINUTE, "US/Eastern");
		expect(spec.timeZoneName).toEqual("US/Eastern");
	});

	it("test_distribution_15min_covers_all_buckets", () => {
		const baseMins = new Set<number>();
		for (let i = 0; i < 1000; i++) {
			const spec = buildScheduleSpec(uuidOfInt(i), 15 * MINUTE);
			baseMins.add(Math.min(...starts(calendarOf(spec).minute)));
		}
		expect(baseMins.size).toEqual(15);
	});

	it("test_distribution_60min_covers_all_buckets", () => {
		const baseMins = new Set<number>();
		for (let i = 0; i < 1000; i++) {
			const spec = buildScheduleSpec(uuidOfInt(i), 60 * MINUTE);
			baseMins.add(Math.min(...starts(calendarOf(spec).minute)));
		}
		expect(baseMins.size).toEqual(60);
	});
});

describe("TestMediumIntervalSpec", () => {
	it("test_6hr_uses_calendar_spec_with_4_hours", () => {
		const spec = buildScheduleSpec(uuid4(), 6 * HOUR, "US/Eastern");
		expect(spec.calendars).toHaveLength(1);
		expect(calendarOf(spec).hour).toHaveLength(4);
		expect(spec.timeZoneName).toEqual("US/Eastern");
	});

	it("test_12hr_uses_calendar_spec_with_2_hours", () => {
		const spec = buildScheduleSpec(uuid4(), 12 * HOUR);
		expect(calendarOf(spec).hour).toHaveLength(2);
	});

	it("test_24hr_uses_calendar_spec_with_1_hour", () => {
		const spec = buildScheduleSpec(uuid4(), 24 * HOUR);
		expect(calendarOf(spec).hour).toHaveLength(1);
	});

	it("test_6hr_hours_are_spaced_6_apart", () => {
		const spec = buildScheduleSpec(uuid4(), 6 * HOUR);
		const hours = starts(calendarOf(spec).hour).sort((a, b) => a - b);
		for (let i = 1; i < hours.length; i++) {
			expect((hours[i] as number) - (hours[i - 1] as number)).toEqual(6);
		}
	});

	it("test_12hr_hours_are_spaced_12_apart", () => {
		const spec = buildScheduleSpec(uuid4(), 12 * HOUR);
		const hours = starts(calendarOf(spec).hour).sort((a, b) => a - b);
		expect((hours[1] as number) - (hours[0] as number)).toEqual(12);
	});

	it("test_deterministic_same_id", () => {
		const entityId = uuid4();
		const specA = buildScheduleSpec(entityId, 24 * HOUR);
		const specB = buildScheduleSpec(entityId, 24 * HOUR);
		expect(calendarOf(specA).hour[0]?.start).toEqual(calendarOf(specB).hour[0]?.start);
	});

	it("test_distribution_24hr_covers_all_hours", () => {
		const hours = new Set<number>();
		for (let i = 0; i < 1000; i++) {
			hours.add(calendarOf(buildScheduleSpec(uuidOfInt(i), 24 * HOUR)).hour[0]?.start as number);
		}
		expect(hours.size).toEqual(24);
	});

	it("test_distribution_6hr_covers_all_buckets", () => {
		const baseHours = new Set<number>();
		for (let i = 0; i < 1000; i++) {
			const spec = buildScheduleSpec(uuidOfInt(i), 6 * HOUR);
			baseHours.add(Math.min(...starts(calendarOf(spec).hour)));
		}
		expect(baseHours.size).toEqual(6);
	});
});

describe("TestWeeklySpec", () => {
	it("test_uses_calendar_spec_with_day_and_hour", () => {
		const spec = buildScheduleSpec(uuid4(), 7 * DAY, "Europe/London");
		expect(spec.calendars).toHaveLength(1);
		expect(calendarOf(spec).dayOfWeek).toHaveLength(1);
		expect(calendarOf(spec).hour).toHaveLength(1);
		expect(spec.timeZoneName).toEqual("Europe/London");
	});

	it("test_deterministic_same_id", () => {
		const entityId = uuid4();
		const specA = buildScheduleSpec(entityId, 7 * DAY);
		const specB = buildScheduleSpec(entityId, 7 * DAY);
		expect(calendarOf(specA).dayOfWeek[0]?.start).toEqual(calendarOf(specB).dayOfWeek[0]?.start);
		expect(calendarOf(specA).hour[0]?.start).toEqual(calendarOf(specB).hour[0]?.start);
	});

	it("test_distribution_covers_all_days", () => {
		const days = new Set<number>();
		for (let i = 0; i < 1000; i++) {
			days.add(calendarOf(buildScheduleSpec(uuidOfInt(i), 7 * DAY)).dayOfWeek[0]?.start as number);
		}
		expect(days.size).toEqual(7);
	});

	it("test_distribution_covers_all_hours", () => {
		const hours = new Set<number>();
		for (let i = 0; i < 1000; i++) {
			hours.add(calendarOf(buildScheduleSpec(uuidOfInt(i), 7 * DAY)).hour[0]?.start as number);
		}
		expect(hours.size).toEqual(24);
	});
});

describe("TestMonthlySpec", () => {
	it("test_uses_calendar_spec_with_day_and_hour", () => {
		const spec = buildScheduleSpec(uuid4(), 30 * DAY, "Asia/Tokyo");
		expect(spec.calendars).toHaveLength(1);
		expect(calendarOf(spec).dayOfMonth).toHaveLength(1);
		expect(calendarOf(spec).hour).toHaveLength(1);
		expect(spec.timeZoneName).toEqual("Asia/Tokyo");
	});

	it("test_day_of_month_in_safe_range", () => {
		for (let i = 0; i < 500; i++) {
			const day = calendarOf(buildScheduleSpec(uuidOfInt(i), 30 * DAY)).dayOfMonth[0]?.start;
			expect(day).toBeGreaterThanOrEqual(1);
			expect(day).toBeLessThanOrEqual(28);
		}
	});

	it("test_deterministic_same_id", () => {
		const entityId = uuid4();
		const specA = buildScheduleSpec(entityId, 30 * DAY);
		const specB = buildScheduleSpec(entityId, 30 * DAY);
		expect(calendarOf(specA).dayOfMonth[0]?.start).toEqual(calendarOf(specB).dayOfMonth[0]?.start);
	});

	it("test_distribution_covers_all_28_days", () => {
		const days = new Set<number>();
		for (let i = 0; i < 5000; i++) {
			days.add(
				calendarOf(buildScheduleSpec(uuidOfInt(i), 30 * DAY)).dayOfMonth[0]?.start as number,
			);
		}
		expect(days.size).toEqual(28);
	});
});

describe("TestTierPhaseAlignment", () => {
	// Cadence tiers of one DAG must not be phase-aligned. All tiers of a DAG derive their
	// bucket from the same entity_id, so unless the interval participates in the salt, a
	// coarser tier's fire times are a subset of every finer tier's — every tier of a DAG
	// piles onto the same minute/hour.
	const N = 500;
	const minuteSet = (spec: ScheduleSpec) => new Set(starts(calendarOf(spec).minute));
	const hourSet = (spec: ScheduleSpec) => new Set(starts(calendarOf(spec).hour));

	it.each<[string, number, number, (spec: ScheduleSpec) => Set<number>]>([
		["15min_vs_30min", 15 * MINUTE, 30 * MINUTE, minuteSet],
		["15min_vs_1hr", 15 * MINUTE, HOUR, minuteSet],
		["30min_vs_1hr", 30 * MINUTE, HOUR, minuteSet],
		["6hr_vs_12hr", 6 * HOUR, 12 * HOUR, hourSet],
		["6hr_vs_24hr", 6 * HOUR, 24 * HOUR, hourSet],
		["12hr_vs_24hr", 12 * HOUR, 24 * HOUR, hourSet],
		["24hr_vs_weekly", 24 * HOUR, 7 * DAY, hourSet],
	])("test_coarser_tier_not_contained_in_finer %s", (_name, finer, coarser, buckets) => {
		let aligned = 0;
		for (let i = 0; i < N; i++) {
			const entityId = uuidOfInt(i);
			const finerSet = buckets(buildScheduleSpec(entityId, finer));
			const coarserSet = buckets(buildScheduleSpec(entityId, coarser));
			if ([...coarserSet].every((value) => finerSet.has(value))) aligned++;
		}
		// Incidental overlap is fine (expected ~1/interval-ratio of ids); systematic
		// alignment is the defect.
		expect(
			aligned,
			`${aligned}/${N} ids have the coarser tier phase-aligned into the finer`,
		).toBeLessThan(Math.floor(N / 2));
	});
});

describe("TestBuildScheduleSpecEdgeCases", () => {
	it("test_timezone_passed_to_all_tiers", () => {
		for (const interval of [15 * MINUTE, 6 * HOUR, 7 * DAY, 30 * DAY]) {
			const spec = buildScheduleSpec(uuid4(), interval, "America/New_York");
			expect(spec.timeZoneName).toEqual("America/New_York");
		}
	});

	it("test_boundary_1hr_is_short", () => {
		const spec = buildScheduleSpec(uuid4(), HOUR);
		expect(spec.calendars).toHaveLength(1);
		// Short tier: minute-level buckets, 1 window for 60min interval
		expect(calendarOf(spec).minute).toHaveLength(1);
	});

	it("test_boundary_6hr_is_medium", () => {
		const spec = buildScheduleSpec(uuid4(), 6 * HOUR);
		expect(spec.calendars).toHaveLength(1);
		expect(calendarOf(spec).hour).toHaveLength(4);
	});

	it("test_boundary_24hr_is_medium", () => {
		const spec = buildScheduleSpec(uuid4(), 24 * HOUR);
		expect(spec.calendars).toHaveLength(1);
		expect(calendarOf(spec).hour).toHaveLength(1);
	});

	it("test_boundary_7d_is_weekly", () => {
		expect(calendarOf(buildScheduleSpec(uuid4(), 7 * DAY)).dayOfWeek).toHaveLength(1);
	});

	it("test_boundary_30d_is_monthly", () => {
		expect(calendarOf(buildScheduleSpec(uuid4(), 30 * DAY)).dayOfMonth).toHaveLength(1);
	});
});

const EPOCH = 0;

describe("TestAnchoredSpec", () => {
	// anchored specs fire at t ≡ anchor (mod interval), t in minutes from Monday 00:00 UTC
	it.each<[number, number, number[], number[]]>([
		// 24h @ 00:00: exactly midnight
		[24 * HOUR, 0, [0], [0]],
		// 6h @ 07:30: phase 1:30, so 01:30 / 07:30 / 13:30 / 19:30
		[6 * HOUR, 450, [1, 7, 13, 19], [30]],
		// 12h @ 14:00: phase 2:00, so 02:00 / 14:00
		[12 * HOUR, 14 * 60, [2, 14], [0]],
		// 15min @ 07:00: minute phase 0, every quarter-hour of every hour
		[15 * MINUTE, 420, Array.from({ length: 24 }, (_, h) => h), [0, 15, 30, 45]],
		// 30min @ xx:40: minute phase 10
		[30 * MINUTE, 40, Array.from({ length: 24 }, (_, h) => h), [10, 40]],
		// 1h @ 01:30: minute phase 30
		[HOUR, 90, Array.from({ length: 24 }, (_, h) => h), [30]],
		// the day part of a week-based anchor is inert below weekly cadence:
		// Tuesday 02:00 (1560) on a daily schedule pins 02:00, same as anchor 120
		[24 * HOUR, 1560, [2], [0]],
	])("test_fire_times %d %d", (interval, anchor, expectedHours, expectedMinutes) => {
		const calendar = calendarOf(buildScheduleSpec(uuid4(), interval, "UTC", anchor));
		expect(covered(calendar.hour)).toEqual(new Set(expectedHours));
		expect(covered(calendar.minute)).toEqual(new Set(expectedMinutes));
	});

	it("test_weekly_anchor_pins_day_of_week", () => {
		// anchor counts days from Monday; Temporal counts day_of_week from Sunday (0),
		// so Tuesday 02:00 (minute 1560) must land on Temporal day 2, not day 1
		const calendar = calendarOf(buildScheduleSpec(uuid4(), 7 * DAY, "UTC", 1560));
		const pairs = (ranges: readonly ScheduleRange[]) =>
			ranges.map((range) => [range.start, range.end]);
		expect(pairs(calendar.dayOfWeek)).toEqual([[2, 2]]);
		expect(pairs(calendar.hour)).toEqual([[2, 2]]);
		expect(pairs(calendar.minute)).toEqual([[0, 0]]);
	});

	it("test_monthly_anchor_fires_on_the_source_30_day_grid", () => {
		// a 30-day warehouse source syncs on days where days_since_epoch % 30 == 0, so an
		// anchored monthly tier has to land on that grid to read the sync it was pinned for
		const spec = buildScheduleSpec(uuid4(), 30 * DAY, "UTC", 150);
		const { everySeconds: every, offsetSeconds: offset } = spec.intervals[0] ?? {
			everySeconds: 0,
			offsetSeconds: null,
		};
		expect(every).toEqual(30 * DAY);
		expect(offset).not.toBeNull(); // a missing offset would drop the pin back to grid midnight
		const fires = Array.from({ length: 6 }, (_, n) => EPOCH + ((offset ?? 0) + n * every) * 1000);
		expect(new Set(fires.map((fire) => Math.floor(fire / (DAY * 1000)) % 30))).toEqual(
			new Set([0]),
		);
		expect(
			new Set(
				fires.map((fire) => `${new Date(fire).getUTCHours()}:${new Date(fire).getUTCMinutes()}`),
			),
		).toEqual(new Set(["2:30"]));
	});

	it("test_monthly_ignores_the_anchors_day_component", () => {
		// a 30-day cycle has no fixed weekday, so Tuesday 02:30 can only mean 02:30
		const tuesday = buildScheduleSpec(uuid4(), 30 * DAY, "UTC", 1590);
		const timeOnly = buildScheduleSpec(uuid4(), 30 * DAY, "UTC", 150);
		expect(tuesday.intervals).toEqual(timeOnly.intervals);
	});
});

describe("plovent: PostHog's buckets for named ids", () => {
	// From PostHog's own arithmetic (`_deterministic_int` and the spec builders' lines),
	// run in Python 3 over these ids.
	it.each<[string, string, bigint]>([
		["default", "salt", 647104822288323956n],
		["acme", "salt", 15484478409846077811n],
		["12345678-1234-5678-1234-567812345678", "salt", 642884026037314040n],
		[uuidOfInt(7), "salt", 12504597915751620740n],
	])("hashes %s with %s as Python does", (entityId, salt, expected) => {
		expect(deterministicInt(entityId, salt)).toEqual(expected);
	});

	it.each<[string, number, string, number[]]>([
		["default", 15 * MINUTE, "minute", [3, 18, 33, 48]],
		["default", 30 * MINUTE, "minute", [6, 36]],
		["default", HOUR, "minute", [6]],
		["default", 6 * HOUR, "hour", [1, 7, 13, 19]],
		["default", 12 * HOUR, "hour", [8, 20]],
		["default", 24 * HOUR, "hour", [12]],
		["acme", 15 * MINUTE, "minute", [10, 25, 40, 55]],
		["acme", HOUR, "minute", [24]],
		["acme", 12 * HOUR, "hour", [11, 23]],
		[uuidOfInt(7), 30 * MINUTE, "minute", [24, 54]],
		[uuidOfInt(7), 6 * HOUR, "hour", [3, 9, 15, 21]],
	])("gives %s at %d seconds the %ss %j", (entityId, interval, field, expected) => {
		const calendar = calendarOf(buildScheduleSpec(entityId, interval));
		const ranges = field === "minute" ? calendar.minute : calendar.hour;
		expect(starts(ranges).sort((a, b) => a - b)).toEqual(expected);
	});

	it.each<[string, number, number, number]>([
		["default", 4, 12, 18],
		["acme", 5, 20, 13],
		["12345678-1234-5678-1234-567812345678", 3, 11, 17],
		[uuidOfInt(7), 2, 24, 11],
	])("gives %s weekday %d, month day %d and hour %d", (entityId, weekday, monthDay, hour) => {
		const weekly = calendarOf(buildScheduleSpec(entityId, 7 * DAY));
		const monthly = calendarOf(buildScheduleSpec(entityId, 30 * DAY));
		expect([weekly.dayOfWeek[0]?.start, weekly.hour[0]?.start]).toEqual([weekday, hour]);
		expect([monthly.dayOfMonth[0]?.start, monthly.hour[0]?.start]).toEqual([monthDay, hour]);
		// unspread fields keep the SDK's defaults: on the hour, any month
		expect([weekly.minute, weekly.second]).toEqual([
			[{ start: 0, end: 0, step: 1 }],
			[{ start: 0, end: 0, step: 1 }],
		]);
	});

	it.each<[number, number | null, string]>([
		[15 * MINUTE, null, "Every 3th minute in the 15min interval window (bucketed)"],
		[6 * HOUR, null, "Every 1th hour in the 6 interval window (bucketed)"],
		[7 * DAY, null, "Weekly (load-spread)"],
		[30 * DAY, null, "Monthly (load-spread)"],
		[30 * MINUTE, 40, "Anchored: every 30min at minute phase 10"],
		[6 * HOUR, 450, "Anchored: every 6hr at 01:30"],
		[7 * DAY, 1560, "Anchored: weekly at day 2 02:00"],
	])("labels a %d-second schedule pinned at %s as PostHog does", (interval, anchor, comment) => {
		expect(calendarOf(buildScheduleSpec("default", interval, "UTC", anchor)).comment).toEqual(
			comment,
		);
	});

	it("pins in UTC whatever the project's zone, and spreads in it", () => {
		for (const interval of [15 * MINUTE, 24 * HOUR, 7 * DAY, 30 * DAY]) {
			expect(buildScheduleSpec("default", interval, "US/Eastern", 0).timeZoneName).toEqual("UTC");
			expect(buildScheduleSpec("default", interval, "US/Eastern").timeZoneName).toEqual(
				"US/Eastern",
			);
		}
	});

	it("refuses a cadence under a minute, which Python divides by zero", () => {
		expect(() => buildScheduleSpec("default", 30)).toThrow("integer division or modulo by zero");
		expect(() => buildScheduleSpec("default", 30, "UTC", 0)).toThrow(
			"integer division or modulo by zero",
		);
	});
});
