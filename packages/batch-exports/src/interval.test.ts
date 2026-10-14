/**
 * PostHog's tests of a batch export's windows (`products/batch_exports/
 * backend/tests/temporal/test_batch_exports.py`, `test_get_data_interval*`)
 * and of a backfill's (`tests/temporal/backfills/test_backfill_range.py`), at
 * `6e7cc9f`; and the schedule's firing times, as Temporal's interval and
 * calendar specs that `_get_schedule_spec` builds fire.
 */

import { describe, expect, it } from "vitest";
import { backfillRange, dataInterval, dueRuns, nextRun, type Schedule } from "./interval.ts";

const at = (iso: string) => Date.parse(iso);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("test_get_data_interval", () => {
	it.each([
		["hour", "2023-08-01T00:00:00+00:00", "2023-07-31T23:00:00Z"],
		["day", "2023-08-01T00:00:00+00:00", "2023-07-31T00:00:00Z"],
	] as const)("%s ending %s", (interval, end, start) => {
		expect(dataInterval(interval, at(end))).toEqual({ start: at(start), end: at(end) });
	});

	it.each([
		// US/Eastern spring forward: 2024-03-10 skips 2am to 3am, a 23-hour day.
		["2024-03-11T04:00:00+00:00", 23],
		// US/Eastern fall back: 2024-11-03 repeats 1am, a 25-hour day.
		["2024-11-04T05:00:00+00:00", 25],
	])("test_get_data_interval_dst_transition, %s", (end, hours) => {
		const window = dataInterval("day", at(end), "US/Eastern");
		expect((window.end - window.start) / HOUR).toBe(hours);
	});

	it("cuts every N minutes and weeks", () => {
		expect(dataInterval("every 5 minutes", at("2023-08-01T00:00:00Z")).start).toBe(
			at("2023-07-31T23:55:00Z"),
		);
		expect(dataInterval("week", at("2023-08-01T00:00:00Z")).start).toBe(at("2023-07-25T00:00:00Z"));
	});
});

describe("test_backfill_range", () => {
	const cases: [string, string | null, string | null, number, [string | null, string][]][] = [
		[
			"a day",
			"2023-01-01T00:00:00Z",
			"2023-01-02T00:00:00Z",
			DAY,
			[["2023-01-01T00:00:00Z", "2023-01-02T00:00:00Z"]],
		],
		[
			"hours, the last short one left out",
			"2023-01-01T10:00:00Z",
			"2023-01-01T12:20:00Z",
			HOUR,
			[
				["2023-01-01T10:00:00Z", "2023-01-01T11:00:00Z"],
				["2023-01-01T11:00:00Z", "2023-01-01T12:00:00Z"],
			],
		],
		[
			"half days",
			"2023-01-01T00:00:00Z",
			"2023-01-02T00:00:00Z",
			12 * HOUR,
			[
				["2023-01-01T00:00:00Z", "2023-01-01T12:00:00Z"],
				["2023-01-01T12:00:00Z", "2023-01-02T00:00:00Z"],
			],
		],
		[
			"days from a Pacific morning",
			"2023-01-01T06:00:00-08:00",
			"2023-01-05T06:00:00-08:00",
			DAY,
			[
				["2023-01-01T06:00:00-08:00", "2023-01-02T06:00:00-08:00"],
				["2023-01-02T06:00:00-08:00", "2023-01-03T06:00:00-08:00"],
				["2023-01-03T06:00:00-08:00", "2023-01-04T06:00:00-08:00"],
				["2023-01-04T06:00:00-08:00", "2023-01-05T06:00:00-08:00"],
			],
		],
		["no start", null, "2023-01-05T00:00:00Z", DAY, [[null, "2023-01-05T00:00:00Z"]]],
		[
			"weeks from a Berlin morning",
			"2023-01-01T06:00:00+01:00",
			"2023-01-15T06:00:00+01:00",
			7 * DAY,
			[
				["2023-01-01T06:00:00+01:00", "2023-01-08T06:00:00+01:00"],
				["2023-01-08T06:00:00+01:00", "2023-01-15T06:00:00+01:00"],
			],
		],
	];
	it.each(cases)("%s", (_name, start, end, step, expected) => {
		const range = [
			...backfillRange(start === null ? null : at(start), end === null ? null : at(end), step),
		];
		expect(range).toEqual(expected.map(([a, b]) => [a === null ? null : at(a), at(b)]));
	});

	it("with no end, steps on", () => {
		const range = backfillRange(at("2023-01-01T00:00:00Z"), null, DAY);
		const first = [range.next().value, range.next().value, range.next().value, range.next().value];
		expect(first).toEqual(
			[1, 2, 3, 4].map((n) => [at(`2023-01-0${n}T00:00:00Z`), at(`2023-01-0${n + 1}T00:00:00Z`)]),
		);
	});

	it("with neither bound, ends at the last whole step before now", () => {
		expect([...backfillRange(null, null, HOUR, undefined, at("2023-01-01T10:37:00Z"))]).toEqual([
			[null, at("2023-01-01T10:00:00Z")],
		]);
	});

	it.each([
		[
			"spring_forward",
			"2024-03-09T05:00:00Z",
			"2024-03-12T04:00:00Z",
			[
				["2024-03-09T05:00:00Z", "2024-03-10T05:00:00Z"],
				["2024-03-10T05:00:00Z", "2024-03-11T04:00:00Z"],
				["2024-03-11T04:00:00Z", "2024-03-12T04:00:00Z"],
			],
		],
		[
			"fall_back",
			"2024-11-02T04:00:00Z",
			"2024-11-05T05:00:00Z",
			[
				["2024-11-02T04:00:00Z", "2024-11-03T04:00:00Z"],
				["2024-11-03T04:00:00Z", "2024-11-04T05:00:00Z"],
				["2024-11-04T05:00:00Z", "2024-11-05T05:00:00Z"],
			],
		],
	] as const)("test_backfill_range_dst_transitions, %s", (_name, start, end, expected) => {
		expect([...backfillRange(at(start), at(end), DAY, "US/Eastern")]).toEqual(
			expected.map(([a, b]) => [at(a), at(b)]),
		);
	});
});

describe("the schedule", () => {
	const schedule = (overrides: Partial<Schedule>): Schedule => ({
		interval: "hour",
		timezone: "UTC",
		offsetHour: 0,
		offsetDay: 0,
		...overrides,
	});

	it("fires hourly and every N minutes at multiples of the interval since the epoch", () => {
		expect(nextRun(schedule({}), at("2024-01-01T10:20:00Z"))).toBe(at("2024-01-01T11:00:00Z"));
		expect(nextRun(schedule({}), at("2024-01-01T11:00:00Z"))).toBe(at("2024-01-01T12:00:00Z"));
		expect(nextRun(schedule({ interval: "every 5 minutes" }), at("2024-01-01T10:21:00Z"))).toBe(
			at("2024-01-01T10:25:00Z"),
		);
		expect(nextRun(schedule({ interval: "every 15 minutes" }), at("2024-01-01T10:21:00Z"))).toBe(
			at("2024-01-01T10:30:00Z"),
		);
	});

	it("fires daily at the offset hour in the zone, through a change of clocks", () => {
		const daily = schedule({ interval: "day", timezone: "US/Eastern", offsetHour: 3 });
		expect(nextRun(daily, at("2024-03-09T12:00:00Z"))).toBe(at("2024-03-10T07:00:00Z"));
		expect(nextRun(daily, at("2024-03-10T07:00:00Z"))).toBe(at("2024-03-11T07:00:00Z"));
		expect(nextRun(schedule({ interval: "day" }), at("2024-03-10T00:00:00Z"))).toBe(
			at("2024-03-11T00:00:00Z"),
		);
	});

	it("fires weekly on the offset day at the offset hour", () => {
		// 2024-01-01 is a Monday; offset day 3 is Wednesday.
		const weekly = schedule({ interval: "week", offsetDay: 3, offsetHour: 6 });
		expect(nextRun(weekly, at("2024-01-01T00:00:00Z"))).toBe(at("2024-01-03T06:00:00Z"));
		expect(nextRun(weekly, at("2024-01-03T06:00:00Z"))).toBe(at("2024-01-10T06:00:00Z"));
		expect(nextRun(schedule({ interval: "week" }), at("2024-01-01T00:00:00Z"))).toBe(
			at("2024-01-07T00:00:00Z"),
		);
	});

	it("keeps within its bounds", () => {
		const bounded = schedule({
			startAt: at("2024-01-01T05:30:00Z"),
			endAt: at("2024-01-01T08:00:00Z"),
		});
		expect(dueRuns(bounded, at("2024-01-01T00:00:00Z"), at("2024-01-02T00:00:00Z"), 10)).toEqual(
			["06", "07", "08"].map((hour) => at(`2024-01-01T${hour}:00:00Z`)),
		);
		expect(
			dueRuns(schedule({}), at("2024-01-01T00:00:00Z"), at("2024-01-02T00:00:00Z"), 3),
		).toHaveLength(3);
	});
});
