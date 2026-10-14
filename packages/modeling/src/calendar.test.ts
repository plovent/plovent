/**
 * plovent's own tests of when a schedule fires. Temporal has no tests of
 * `compiledCalendar.next` that run outside Go, so the expected times here
 * are Temporal's: its `next` and interval arithmetic (`calendar.go`,
 * `spec.go` at `92aff39`, MIT), copied verbatim into a Go program and run
 * on Go 1.27 over these specs. They cover the spread and pinned specs a
 * tier gets, the clocks going forward and back in New York, Berlin,
 * Santiago and Lord Howe, short months, leap days and the second
 * boundaries; and a tier's fire time as the warehouse object asks for it.
 */

import { describe, expect, it } from "vitest";
import {
	nextFireTime,
	type ScheduleCalendarSpec,
	type ScheduleSpec,
	scheduleCalendarSpec,
	scheduleRange,
} from "./calendar.ts";
import { nextTierFireTime } from "./schedule.ts";
import { tier } from "./tiers.ts";

const r = (start: number, end?: number) => scheduleRange(start, end);
const hours = (...values: number[]) => values.map((value) => r(value));
const everyHour = [r(0, 23)];

function calendars(timeZoneName: string, ...fields: Partial<ScheduleCalendarSpec>[]): ScheduleSpec {
	return { calendars: fields.map(scheduleCalendarSpec), intervals: [], timeZoneName };
}

/** `count` fire times from `after`, each the next after the last. */
function fires(spec: ScheduleSpec, after: string, count: number): string[] {
	const times: string[] = [];
	let at = Date.parse(after);
	for (let i = 0; i < count; i++) {
		const next = nextFireTime(spec, at);
		if (next === null) {
			times.push("none");
			break;
		}
		times.push(new Date(next).toISOString().replace(".000Z", "Z"));
		at = next;
	}
	return times;
}

describe("plovent: Temporal's fire times", () => {
	it.each<[string, ScheduleSpec, string, string[]]>([
		[
			"15min minute bucket, UTC",
			calendars("UTC", { hour: everyHour, minute: hours(3, 18, 33, 48) }),
			"2026-03-07T23:40:00Z",
			[
				"2026-03-07T23:48:00Z",
				"2026-03-08T00:03:00Z",
				"2026-03-08T00:18:00Z",
				"2026-03-08T00:33:00Z",
				"2026-03-08T00:48:00Z",
				"2026-03-08T01:03:00Z",
			],
		],
		[
			"30min in Asia/Kolkata",
			calendars("Asia/Kolkata", { hour: everyHour, minute: hours(10, 40) }),
			"2026-05-01T00:00:00Z",
			[
				"2026-05-01T00:10:00Z",
				"2026-05-01T00:40:00Z",
				"2026-05-01T01:10:00Z",
				"2026-05-01T01:40:00Z",
			],
		],
		[
			"daily 01:00 New York, spring forward",
			calendars("America/New_York", { hour: hours(1) }),
			"2026-03-06T12:00:00Z",
			[
				"2026-03-07T06:00:00Z",
				"2026-03-08T06:00:00Z",
				"2026-03-09T05:00:00Z",
				"2026-03-10T05:00:00Z",
			],
		],
		[
			"daily 02:00 New York, spring forward skips",
			calendars("America/New_York", { hour: hours(2) }),
			"2026-03-06T12:00:00Z",
			[
				"2026-03-07T07:00:00Z",
				"2026-03-09T06:00:00Z",
				"2026-03-10T06:00:00Z",
				"2026-03-11T06:00:00Z",
			],
		],
		[
			"daily 01:00 New York, fall back repeats",
			calendars("America/New_York", { hour: hours(1) }),
			"2026-10-30T12:00:00Z",
			[
				"2026-10-31T05:00:00Z",
				"2026-11-01T05:00:00Z",
				"2026-11-01T06:00:00Z",
				"2026-11-02T06:00:00Z",
			],
		],
		[
			"6hour New York across fall back",
			calendars("America/New_York", { hour: hours(1, 7, 13, 19) }),
			"2026-10-31T20:00:00Z",
			[
				"2026-10-31T23:00:00Z",
				"2026-11-01T05:00:00Z",
				"2026-11-01T06:00:00Z",
				"2026-11-01T12:00:00Z",
				"2026-11-01T18:00:00Z",
				"2026-11-02T00:00:00Z",
			],
		],
		[
			"15min New York across fall back",
			calendars("America/New_York", { hour: everyHour, minute: hours(0, 15, 30, 45) }),
			"2026-11-01T05:20:00Z",
			[
				"2026-11-01T05:30:00Z",
				"2026-11-01T05:45:00Z",
				"2026-11-01T06:00:00Z",
				"2026-11-01T06:15:00Z",
				"2026-11-01T06:30:00Z",
				"2026-11-01T06:45:00Z",
				"2026-11-01T07:00:00Z",
				"2026-11-01T07:15:00Z",
				"2026-11-01T07:30:00Z",
				"2026-11-01T07:45:00Z",
			],
		],
		[
			"daily 02:00 Berlin, fall back repeats",
			calendars("Europe/Berlin", { hour: hours(2) }),
			"2026-10-23T12:00:00Z",
			[
				"2026-10-24T00:00:00Z",
				"2026-10-25T01:00:00Z",
				"2026-10-26T01:00:00Z",
				"2026-10-27T01:00:00Z",
			],
		],
		[
			"daily 02:00 Berlin, spring forward skips",
			calendars("Europe/Berlin", { hour: hours(2) }),
			"2026-03-27T12:00:00Z",
			["2026-03-28T01:00:00Z", "2026-03-30T00:00:00Z", "2026-03-31T00:00:00Z"],
		],
		[
			"daily midnight Santiago, skipped midnight",
			calendars("America/Santiago", { hour: hours(0) }),
			"2026-09-04T12:00:00Z",
			[
				"2026-09-05T04:00:00Z",
				"2026-09-07T03:00:00Z",
				"2026-09-08T03:00:00Z",
				"2026-09-09T03:00:00Z",
			],
		],
		[
			"12hour Lord Howe, half-hour shift",
			calendars("Australia/Lord_Howe", { hour: hours(1, 13) }),
			"2026-10-02T00:00:00Z",
			[
				"2026-10-02T02:30:00Z",
				"2026-10-02T14:30:00Z",
				"2026-10-03T02:30:00Z",
				"2026-10-03T14:30:00Z",
				"2026-10-04T02:00:00Z",
				"2026-10-04T14:00:00Z",
			],
		],
		[
			"weekly Thursday 18:00 New York",
			calendars("America/New_York", { dayOfWeek: hours(4), hour: hours(18) }),
			"2026-10-03T00:00:00Z",
			["2026-10-08T22:00:00Z", "2026-10-15T22:00:00Z", "2026-10-22T22:00:00Z"],
		],
		[
			"weekly Monday 01:00 Tokyo",
			calendars("Asia/Tokyo", { dayOfWeek: hours(1), hour: hours(1) }),
			"2026-10-03T00:00:00Z",
			["2026-10-04T16:00:00Z", "2026-10-11T16:00:00Z"],
		],
		[
			"weekly Sunday 22:00 Los Angeles",
			calendars("America/Los_Angeles", { dayOfWeek: hours(0), hour: hours(22) }),
			"2026-10-27T00:00:00Z",
			["2026-11-02T06:00:00Z", "2026-11-09T06:00:00Z", "2026-11-16T06:00:00Z"],
		],
		[
			"monthly 12th 18:00 Tokyo",
			calendars("Asia/Tokyo", { dayOfMonth: hours(12), hour: hours(18) }),
			"2026-12-20T00:00:00Z",
			["2027-01-12T09:00:00Z", "2027-02-12T09:00:00Z", "2027-03-12T09:00:00Z"],
		],
		[
			"monthly 31st skips short months",
			calendars("UTC", { dayOfMonth: hours(31), hour: hours(0) }),
			"2026-01-31T00:00:00Z",
			["2026-03-31T00:00:00Z", "2026-05-31T00:00:00Z", "2026-07-31T00:00:00Z"],
		],
		[
			"anchored weekly Tuesday 02:00 UTC",
			calendars("UTC", { dayOfWeek: hours(2), hour: hours(2), minute: hours(0) }),
			"2026-10-03T00:00:00Z",
			["2026-10-06T02:00:00Z", "2026-10-13T02:00:00Z"],
		],
		[
			"anchored 30-day grid 02:30",
			{
				calendars: [],
				intervals: [{ everySeconds: 30 * 86400, offsetSeconds: 150 * 60 }],
				timeZoneName: "UTC",
			},
			"2026-10-03T00:00:00Z",
			["2026-10-04T02:30:00Z", "2026-11-03T02:30:00Z", "2026-12-03T02:30:00Z"],
		],
		[
			"exactly at a fire time",
			calendars("UTC", { hour: everyHour, minute: hours(3, 18, 33, 48) }),
			"2026-03-08T00:03:00Z",
			["2026-03-08T00:18:00Z"],
		],
		[
			"half a second before a fire time",
			calendars("UTC", { hour: everyHour, minute: hours(3, 18, 33, 48) }),
			"2026-03-08T00:02:59.500Z",
			["2026-03-08T00:03:00Z"],
		],
		[
			"leap day",
			calendars("UTC", { dayOfMonth: hours(29), month: hours(2), hour: hours(6) }),
			"2026-03-01T00:00:00Z",
			["2028-02-29T06:00:00Z", "2032-02-29T06:00:00Z"],
		],
	])("%s", (_name, spec, after, expected) => {
		expect(fires(spec, after, expected.length)).toEqual(expected);
	});

	it("fires never past 2100", () => {
		const leapCentury = calendars("UTC", {
			dayOfMonth: hours(29),
			month: hours(2),
			year: hours(2100),
		});
		expect(nextFireTime(leapCentury, Date.parse("2026-01-01T00:00:00Z"))).toBeNull();
	});

	it("refuses a time that is no time, which a walk would never end on", () => {
		const daily = calendars("UTC", { hour: hours(3) });
		for (const after of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			expect(() => nextFireTime(daily, after)).toThrow(RangeError);
		}
	});

	it("ends an interval at 2100 too", () => {
		const daily: ScheduleSpec = {
			calendars: [],
			intervals: [{ everySeconds: 86400, offsetSeconds: 0 }],
			timeZoneName: "UTC",
		};
		expect(nextFireTime(daily, Date.parse("2100-12-30T12:00:00Z"))).toEqual(
			Date.parse("2100-12-31T00:00:00Z"),
		);
		expect(nextFireTime(daily, Date.parse("2100-12-31T12:00:00Z"))).toBeNull();
	});

	it("takes whichever of several calendars and intervals comes first", () => {
		const spec: ScheduleSpec = {
			calendars: [
				scheduleCalendarSpec({ hour: hours(9) }),
				scheduleCalendarSpec({ hour: hours(3) }),
			],
			intervals: [{ everySeconds: 86400, offsetSeconds: 6 * 3600 }],
			timeZoneName: "UTC",
		};
		expect(fires(spec, "2026-10-03T00:00:00Z", 3)).toEqual([
			"2026-10-03T03:00:00Z",
			"2026-10-03T06:00:00Z",
			"2026-10-03T09:00:00Z",
		]);
	});
});

describe("plovent: a tier's next fire", () => {
	it("spreads an unpinned tier by its project, in the project's zone", () => {
		// "default"'s 6-hour bucket is hour 1 of every 6 (schedule.test.ts), read in New York
		const after = Date.parse("2026-10-03T00:00:00Z");
		expect(nextTierFireTime("default", tier(6 * 3600), "America/New_York", after)).toEqual(
			Date.parse("2026-10-03T05:00:00Z"),
		);
		expect(nextTierFireTime("default", tier(15 * 60), "UTC", after)).toEqual(
			Date.parse("2026-10-03T00:03:00Z"),
		);
	});

	it("pins an anchored tier in UTC, whatever the project's zone", () => {
		// a daily tier anchored at Tuesday 02:00 fires at 02:00 UTC every day
		const after = Date.parse("2026-10-03T00:00:00Z");
		expect(nextTierFireTime("default", tier(86400, 1560), "Asia/Tokyo", after)).toEqual(
			Date.parse("2026-10-03T02:00:00Z"),
		);
	});
});
