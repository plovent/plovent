/**
 * The period before, held to PostHog's own cases at `6e7cc9f`:
 * `test_query_previous_period_date_range.py`,
 * `test_query_compare_to_date_range.py`, and the dates its trends' compare
 * tests assert (`test_trends.py`, `test_trends_query_runner.py`). Windows are
 * resolved as the API resolves them (`instantAt`); each expected end is
 * PostHog's, a microsecond before the next start, so here the next start.
 */

import { describe, expect, it } from "vitest";
import { type AskedWindow, comparedTo, previousPeriod } from "./compare.ts";
import { instantAt } from "./instant.ts";
import { Zone } from "./zone.ts";

const UTC = Zone.of("UTC");

function spec(
	now: string,
	asked: AskedWindow,
	interval: "hour" | "day" | "week" | "month",
	full: boolean,
	zone = UTC,
) {
	const clock = { now: Date.parse(now), weekStart: "sunday" as const, zone };
	const from =
		typeof asked.from === "string" && asked.from !== "all"
			? (instantAt(asked.from, "from", clock) as number)
			: Number(asked.from ?? instantAt("-7d", "from", clock));
	const to = asked.to === undefined ? clock.now : (instantAt(asked.to, "to", clock) as number);
	return {
		asked,
		window: { from: new Date(from), to: new Date(to) },
		interval,
		zone,
		weekStart: "sunday" as const,
		now: clock.now,
		fallback: "-7d",
		full,
	};
}

/** PostHog's inclusive `[from, to]`, as the half-open window here: `to` a microsecond later. */
const window = (from: string, to: string) => {
	const end = Date.parse(to.replace(/\.999999Z$/, ".999Z"));
	return { from: new Date(from), to: new Date(end + 1) };
};

describe("the period before, as PostHog's QueryPreviousPeriodDateRange", () => {
	it("is as long as the window, ending where it begins: test_previous_period", () => {
		expect(previousPeriod(spec("2021-08-25T00:00:00Z", { from: "-48h" }, "day", false))).toEqual(
			window("2021-08-20T00:00:00Z", "2021-08-22T23:59:59.999999Z"),
		);
	});

	it.each([
		["at midnight", "2021-07-06T00:00:00Z", "2021-05-16T00:00:00Z"],
		["mid-day", "2021-07-06T12:34:00Z", "2021-05-17T01:08:00Z"],
	])(
		"ends just before the first event, from all time, the first %s: test_previous_period_for_all_time_ends_before_the_earliest_event",
		(_name, earliest, expected) => {
			const asked = spec("2021-08-25T12:34:00Z", { from: "all" }, "day", false);
			asked.window.from = new Date(earliest);
			expect(previousPeriod(asked)).toEqual({
				from: new Date(expected),
				to: new Date(earliest),
			});
		},
	);

	it.each([
		["today_hour", "dStart", false, "2021-08-24T00:00:00Z", "2021-08-24T12:59:59.999999Z"],
		[
			"today_hour_full_period",
			"dStart",
			true,
			"2021-08-24T00:00:00Z",
			"2021-08-24T23:59:59.999999Z",
		],
		["last_7d_hour", "-7d", false, "2021-08-10T00:00:00Z", "2021-08-17T12:59:59.999999Z"],
		[
			"last_7d_hour_full_period",
			"-7d",
			true,
			"2021-08-10T00:00:00Z",
			"2021-08-17T23:59:59.999999Z",
		],
		[
			"last_24h_hour_full_period",
			"-24h",
			true,
			"2021-08-23T12:00:00Z",
			"2021-08-24T12:59:59.999999Z",
		],
	])(
		"sizes it by the hour as PostHog does: test_previous_period_hourly_range_sizing, %s",
		(_name, from, full, expectedFrom, expectedTo) => {
			expect(previousPeriod(spec("2021-08-25T12:34:00Z", { from }, "hour", full))).toEqual(
				window(expectedFrom, expectedTo),
			);
		},
	);

	it.each([
		[
			"this_week",
			"2021-08-25T12:34:00Z",
			"wStart",
			false,
			"2021-08-15T00:00:00Z",
			"2021-08-18T23:59:59.999999Z",
		],
		[
			"this_week_full_period",
			"2021-08-25T12:34:00Z",
			"wStart",
			true,
			"2021-08-15T00:00:00Z",
			"2021-08-21T23:59:59.999999Z",
		],
		[
			"this_month",
			"2021-08-25T12:34:00Z",
			"mStart",
			false,
			"2021-07-01T00:00:00Z",
			"2021-07-25T23:59:59.999999Z",
		],
		[
			"this_month_ending_past_the_previous_month",
			"2021-03-31T12:34:00Z",
			"mStart",
			false,
			"2021-02-01T00:00:00Z",
			"2021-02-28T23:59:59.999999Z",
		],
		[
			"this_quarter",
			"2021-08-25T12:34:00Z",
			"qStart",
			false,
			"2021-04-01T00:00:00Z",
			"2021-05-25T23:59:59.999999Z",
		],
		[
			"this_month_full_period",
			"2021-08-25T12:34:00Z",
			"mStart",
			true,
			"2021-07-01T00:00:00Z",
			"2021-07-31T23:59:59.999999Z",
		],
		[
			"this_month_february_full_period",
			"2021-03-15T12:34:00Z",
			"mStart",
			true,
			"2021-02-01T00:00:00Z",
			"2021-02-28T23:59:59.999999Z",
		],
		[
			"this_quarter_full_period",
			"2021-08-25T12:34:00Z",
			"qStart",
			true,
			"2021-04-01T00:00:00Z",
			"2021-06-30T23:59:59.999999Z",
		],
		[
			"this_year",
			"2021-08-25T12:34:00Z",
			"yStart",
			false,
			"2020-01-01T00:00:00Z",
			"2020-08-25T23:59:59.999999Z",
		],
		[
			"this_year_full_period",
			"2021-08-25T12:34:00Z",
			"yStart",
			true,
			"2020-01-01T00:00:00Z",
			"2020-12-31T23:59:59.999999Z",
		],
	])(
		"compares this week, month, quarter or year with the one before: test_previous_period_for_calendar_anchored_range, %s",
		(_name, now, from, full, expectedFrom, expectedTo) => {
			expect(previousPeriod(spec(now, { from }, "day", full))).toEqual(
				window(expectedFrom, expectedTo),
			);
		},
	);

	it("is cut in the project's zone: the same `-2d` starts at another instant in Los Angeles", () => {
		const la = Zone.of("America/Los_Angeles");
		const there = previousPeriod(spec("2021-08-25T00:00:00Z", { from: "-2d" }, "day", false, la));
		const here = previousPeriod(spec("2021-08-25T00:00:00Z", { from: "-2d" }, "day", false));
		expect(there.from).not.toEqual(here.from);
		// Midnight there, on the calendar there: 2021-08-24 17:00 there is now.
		expect(la.wall(there.from.getTime())).toMatchObject({ hour: 0, minute: 0 });
	});
});

describe("the period `compare_to` names, as PostHog's QueryCompareToDateRange", () => {
	it.each([
		[
			"test_zero",
			"2021-08-25T00:00:00Z",
			"-0d",
			"2021-08-23T00:00:00Z",
			"2021-08-25T23:59:59.999999Z",
		],
		[
			"test_minus_one_month",
			"2021-08-25T00:00:00Z",
			"-1m",
			"2021-07-23T00:00:00Z",
			"2021-07-25T23:59:59.999999Z",
		],
		[
			"test_minus_one_year",
			"2021-08-25T00:00:00Z",
			"-1y",
			"2020-08-23T00:00:00Z",
			"2020-08-25T23:59:59.999999Z",
		],
		[
			"test_feb",
			"2021-03-31T00:00:00Z",
			"-1m",
			"2021-02-28T00:00:00Z",
			"2021-03-02T23:59:59.999999Z",
		],
	])("%s", (_name, now, compareTo, expectedFrom, expectedTo) => {
		expect(comparedTo(compareTo, spec(now, { from: "-48h" }, "day", false))).toEqual(
			window(expectedFrom, expectedTo),
		);
	});
});

describe("the period a trend compares with, as PostHog's trends tests assert it", () => {
	it("is the five days before five days: test_trends_compare", () => {
		expect(
			previousPeriod(
				spec("2020-01-20T12:00:00Z", { from: "2020-01-15", to: "2020-01-19" }, "day", true),
			),
		).toEqual(window("2020-01-10T00:00:00Z", "2020-01-14T23:59:59.999999Z"));
	});

	it("lines `-7d`'s weekdays up, by the week before and by `compare_to`: test_trends_resolved_compare_date_range", () => {
		const asked = spec("2020-01-15T12:00:00Z", { from: "-7d" }, "day", true);
		const expected = window("2020-01-01T00:00:00Z", "2020-01-08T23:59:59.999999Z");
		expect(previousPeriod(asked)).toEqual(expected);
		expect(comparedTo("-1w", asked)).toEqual(expected);
	});

	it("shares the window's first day: test_trends_compare_weeks, test_trends_compare_day_interval_relative_range", () => {
		expect(previousPeriod(spec("2020-01-24T00:00:00Z", { from: "-7d" }, "day", true))).toEqual(
			window("2020-01-10T00:00:00Z", "2020-01-17T23:59:59.999999Z"),
		);
		expect(previousPeriod(spec("2020-01-04T13:00:01Z", { from: "-7d" }, "day", true))).toEqual(
			window("2019-12-21T00:00:00Z", "2019-12-28T23:59:59.999999Z"),
		);
	});

	it("is the day before one day: test_trends_compare_day_interval_fixed_range_single", () => {
		expect(
			previousPeriod(spec("2020-01-02T20:17:00Z", { from: "2020-01-02" }, "day", true)),
		).toEqual(window("2020-01-01T00:00:00Z", "2020-01-01T23:59:59.999999Z"));
	});

	it("runs yesterday whole, by the hour, against today so far: test_trends_compare_hour_interval_relative_range", () => {
		expect(previousPeriod(spec("2020-01-02T20:17:00Z", { from: "dStart" }, "hour", true))).toEqual(
			window("2020-01-01T00:00:00Z", "2020-01-01T23:59:59.999999Z"),
		);
	});

	it("does not line `-1w` up as it does `-7d`, as PostHog's kludge reads only days", () => {
		expect(previousPeriod(spec("2020-01-15T12:00:00Z", { from: "-1w" }, "day", true))).toEqual(
			window("2019-12-31T00:00:00Z", "2020-01-07T23:59:59.999999Z"),
		);
	});
});
