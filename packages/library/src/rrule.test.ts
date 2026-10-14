/**
 * A subscription's schedule (API.md §5.40), held two ways.
 *
 * PostHog's own cases, ported: the schedule and summary cases of
 * `posthog/models/test/test_subscription_model.py` at `019dfc5109` —
 * `TestSubscriptionScheduling`, the next dates `TestSubscription` computes
 * from a rule (a date in the next 15 minutes, days behind, a complex rule,
 * nth days, a position without weekdays, the first and last weekdays of
 * months), `test_subscription_summary` and `test_subscription_summary_weekday`
 * — and the rules of `getNextDeliveryDate` in
 * `products/subscriptions/frontend/components/Subscriptions/utils.test.ts`,
 * asked of the server's rule, which answers them the same. PostHog's dates
 * are UTC; so is the zone here unless a case names one. The cases that save
 * a subscription are `subscriptions.test.ts`'s.
 *
 * And generated rules, each asked of dateutil 2.9 itself through
 * `scripts/dateutil_rrule.py` (skipped where `uv` is missing), in UTC and in
 * zones whose clocks change, half-hour changes among them: their first
 * occurrences, `after`, and PostHog's next delivery date.
 */

import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
	nextDeliveryDate,
	occurrenceAfter,
	occurrences,
	type Schedule,
	scheduleKey,
	scheduleSummary,
	WEEKDAYS,
	weekdayName,
} from "./rrule.ts";

const at = (iso: string) => Date.parse(iso);
const isoOf = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** A schedule, PostHog's model's defaults filled. */
const schedule = (fields: Partial<Schedule> & Pick<Schedule, "frequency" | "start_date">) =>
	({
		interval: 1,
		count: null,
		byweekday: null,
		bysetpos: null,
		until_date: null,
		...fields,
	}) satisfies Schedule;

const MONDAY_TO_FRIDAY = ["monday", "tuesday", "wednesday", "thursday", "friday"];

describe("TestSubscriptionScheduling", () => {
	it("test_weekly_schedule_ignores_stale_monthly_position: a weekly rule keeps no position", () => {
		const weekly = schedule({
			frequency: "weekly",
			interval: 1,
			start_date: at("2026-08-03T09:00:00Z"),
			byweekday: ["monday", "wednesday", "friday"],
			bysetpos: 1,
		});
		expect(scheduleSummary(weekly)).toBe("sent every week on Monday, Wednesday and Friday");
		expect(occurrences(weekly, "UTC", 3).map(isoOf)).toEqual([
			"2026-08-03T09:00:00.000Z",
			"2026-08-05T09:00:00.000Z",
			"2026-08-07T09:00:00.000Z",
		]);
	});

	describe("test_selected_weekdays_control_delivery_dates", () => {
		const now = at("2024-01-01T08:00:00Z");
		it.each([
			[
				"daily_weekdays",
				"daily",
				MONDAY_TO_FRIDAY,
				"2024-01-05T09:00:00Z",
				"2024-01-08T09:00:00.000Z",
			],
			[
				"weekly_multiple_days",
				"weekly",
				["wednesday", "friday"],
				"2024-01-01T09:00:00Z",
				"2024-01-03T09:00:00.000Z",
			],
		])("%s: only the weekdays chosen", (_name, frequency, byweekday, from, expected) => {
			const next = nextDeliveryDate(
				schedule({ frequency, interval: 1, start_date: at("2024-01-01T09:00:00Z"), byweekday }),
				"UTC",
				now,
				at(from),
			);
			expect(isoOf(next)).toBe(expected);
		});
	});

	it("test_daily_interval_without_a_possible_weekday_returns_none: a daily rule every 7 days off its weekday never delivers", () => {
		const next = nextDeliveryDate(
			schedule({
				frequency: "daily",
				interval: 7,
				start_date: at("2024-01-01T09:00:00Z"),
				byweekday: ["tuesday"],
			}),
			"UTC",
			at("2024-01-01T08:00:00Z"),
		);
		expect(next).toBeNull();
	});
});

describe("TestSubscription", () => {
	const daily = schedule({ frequency: "daily", start_date: at("2022-01-01T10:00:00Z") });

	it("test_set_next_delivery_date_when_in_upcoming_delta: one due within 15 minutes moves to the next", () => {
		const next = nextDeliveryDate(
			daily,
			"UTC",
			at("2022-01-11T09:55:00Z"),
			at("2022-01-11T10:00:00Z"),
		);
		expect(isoOf(next)).toBe("2022-01-12T10:00:00.000Z");
	});

	it("test_set_next_delivery_date_when_days_behind: missed occurrences are skipped, not sent", () => {
		const next = nextDeliveryDate(
			daily,
			"UTC",
			at("2022-01-11T09:55:00Z"),
			at("2022-01-02T10:00:00Z"),
		);
		expect(isoOf(next)).toBe("2022-01-12T10:00:00.000Z");
	});

	/** PostHog's `_create_insight_subscription`: weekly, every 2 weeks, from 2022-01-01, at 2022-01-01. */
	const NOW = at("2022-01-01T00:00:00Z");
	const made = (fields: Partial<Schedule>) =>
		schedule({
			frequency: "weekly",
			interval: 2,
			start_date: at("2022-01-01T00:00:00Z"),
			...fields,
		});

	it("test_complex_rrule_configuration: the last Wednesday or Friday of every other month", () => {
		const rule = made({
			interval: 2,
			frequency: "monthly",
			bysetpos: -1,
			byweekday: ["wednesday", "friday"],
		});
		// Saved: the last Wednesday or Friday of January 2022 is Friday the 28th.
		const first = nextDeliveryDate(rule, "UTC", NOW);
		expect(isoOf(first)).toBe("2022-01-28T00:00:00.000Z");
		// Then March's, Wednesday the 30th, and May's, Friday the 27th.
		const second = nextDeliveryDate(rule, "UTC", NOW, first);
		expect(isoOf(second)).toBe("2022-03-30T00:00:00.000Z");
		expect(isoOf(nextDeliveryDate(rule, "UTC", NOW, second))).toBe("2022-05-27T00:00:00.000Z");
	});

	it("test_should_work_for_nth_days: the third day of every month", () => {
		const rule = made({ interval: 1, frequency: "monthly", bysetpos: 3, byweekday: [...WEEKDAYS] });
		const first = nextDeliveryDate(rule, "UTC", NOW);
		expect(isoOf(first)).toBe("2022-01-03T00:00:00.000Z");
		expect(isoOf(nextDeliveryDate(rule, "UTC", NOW, first))).toBe("2022-02-03T00:00:00.000Z");
	});

	it("test_should_ignore_bysetpos_if_missing_weeekday: a position without weekdays is ignored", () => {
		const rule = made({ interval: 1, frequency: "monthly", bysetpos: 3 });
		expect(isoOf(nextDeliveryDate(rule, "UTC", NOW))).toBe("2022-02-01T00:00:00.000Z");
	});

	describe("test_weekday_rrule_edge_cases", () => {
		it.each([
			["first_weekday_sat_start", "2022-01-01", 1, "2022-01-03T09:00:00.000Z"],
			["first_weekday_sun_start", "2022-05-01", 1, "2022-05-02T09:00:00.000Z"],
			["last_weekday_sat_end", "2022-07-01", -1, "2022-07-29T09:00:00.000Z"],
			["second_weekday", "2022-01-01", 2, "2022-01-04T09:00:00.000Z"],
			["last_weekday_feb_leap", "2024-02-01", -1, "2024-02-29T09:00:00.000Z"],
			["first_weekday_starts_on_weekday", "2022-03-01", 1, "2022-03-01T09:00:00.000Z"],
			["last_weekday_ends_on_weekday", "2022-06-01", -1, "2022-06-30T09:00:00.000Z"],
			["fourth_weekday", "2022-01-01", 4, "2022-01-06T09:00:00.000Z"],
			["last_weekday_feb_non_leap", "2022-02-01", -1, "2022-02-28T09:00:00.000Z"],
		])("%s", (_name, frozen, bysetpos, expected) => {
			const rule = made({
				interval: 1,
				frequency: "monthly",
				byweekday: MONDAY_TO_FRIDAY,
				bysetpos,
				start_date: at("2021-01-01T09:00:00Z"),
			});
			expect(isoOf(nextDeliveryDate(rule, "UTC", at(`${frozen}T00:00:00Z`)))).toBe(expected);
		});
	});

	describe("test_subscription_summary", () => {
		it.each([
			[
				"monthly_no_bysetpos",
				{ interval: 1, frequency: "monthly", bysetpos: null },
				"sent every month",
			],
			[
				"bimonthly_first_wednesday",
				{ interval: 2, frequency: "monthly", byweekday: ["wednesday"], bysetpos: 1 },
				"sent every 2 months on the first Wednesday",
			],
			[
				"weekly_last_wednesday",
				{ interval: 1, frequency: "weekly", byweekday: ["wednesday"], bysetpos: -1 },
				"sent every week on Wednesday",
			],
			[
				"weekly_wednesday_no_bysetpos",
				{ interval: 1, frequency: "weekly", byweekday: ["wednesday"] },
				"sent every week on Wednesday",
			],
			[
				"daily_weekdays",
				{ interval: 1, frequency: "daily", byweekday: MONDAY_TO_FRIDAY },
				"sent every day on weekdays",
			],
			[
				"weekly_multiple_days",
				{ interval: 1, frequency: "weekly", byweekday: ["monday", "wednesday", "friday"] },
				"sent every week on Monday, Wednesday and Friday",
			],
			[
				"weekly_all_days",
				{ interval: 1, frequency: "weekly", byweekday: [...WEEKDAYS] },
				"sent every week on Monday, Tuesday, Wednesday, Thursday, Friday, Saturday and Sunday",
			],
			[
				"monthly_third_day",
				{ interval: 1, frequency: "monthly", byweekday: [...WEEKDAYS], bysetpos: 3 },
				"sent every month on the third day",
			],
			[
				"unexpected_bysetpos_fallback",
				{ interval: 1, frequency: "monthly", byweekday: ["monday"], bysetpos: 10 },
				"sent on a schedule",
			],
		] as const)("%s", (_name, params, expected) => {
			expect(scheduleSummary(made(params as Partial<Schedule>))).toBe(expected);
		});
	});

	describe("test_subscription_summary_weekday", () => {
		it.each([
			["first_weekday", 1, "sent every month on the first weekday"],
			["second_weekday", 2, "sent every month on the second weekday"],
			["third_weekday", 3, "sent every month on the third weekday"],
			["fourth_weekday", 4, "sent every month on the fourth weekday"],
			["last_weekday", -1, "sent every month on the last weekday"],
			["no_bysetpos", null, "sent every month on weekdays"],
		])("%s", (_name, bysetpos, expected) => {
			expect(
				scheduleSummary(
					made({ interval: 1, frequency: "monthly", byweekday: MONDAY_TO_FRIDAY, bysetpos }),
				),
			).toBe(expected);
		});
	});
});

describe("getNextDeliveryDate (PostHog's UI, asked of the server's rule)", () => {
	const now = at("2024-01-15T12:00:00Z");
	const start = at("2024-01-01T09:00:00Z");

	it.each([
		["with explicit interval", { interval: 1 }],
		["defaulting interval to 1", { interval: null }],
	] as const)("computes next daily delivery %s", (_label, fields) => {
		expect(
			isoOf(
				nextDeliveryDate(
					schedule({ frequency: "daily", start_date: start, ...fields }),
					"UTC",
					now,
				),
			),
		).toBe("2024-01-16T09:00:00.000Z");
	});

	it("computes the next selected daily delivery day", () => {
		const rule = schedule({ frequency: "daily", start_date: start, byweekday: MONDAY_TO_FRIDAY });
		expect(isoOf(nextDeliveryDate(rule, "UTC", now))).toBe("2024-01-16T09:00:00.000Z");
	});

	it("computes the next selected weekly delivery day", () => {
		const rule = schedule({
			frequency: "weekly",
			start_date: start,
			byweekday: ["wednesday", "friday"],
		});
		expect(isoOf(nextDeliveryDate(rule, "UTC", now))).toBe("2024-01-17T09:00:00.000Z");
	});

	it("computes next monthly delivery with bysetpos", () => {
		const rule = schedule({
			frequency: "monthly",
			start_date: start,
			byweekday: MONDAY_TO_FRIDAY,
			bysetpos: 1,
		});
		// The first weekday of February 2024 is Thursday the 1st.
		expect(isoOf(nextDeliveryDate(rule, "UTC", now))).toBe("2024-02-01T09:00:00.000Z");
	});
});

describe("a schedule in the project's zone (plovent's own)", () => {
	it("keeps its wall time across changes of the clocks, where UTC moves it an hour", () => {
		const mondays = schedule({
			frequency: "weekly",
			start_date: at("2026-03-23T09:00:00+01:00"),
			byweekday: ["monday"],
		});
		expect(occurrences(mondays, "Europe/Berlin", 3).map(isoOf)).toEqual([
			"2026-03-23T08:00:00.000Z",
			// The clocks went forward on the 29th: 09:00 is now 07:00 UTC.
			"2026-03-30T07:00:00.000Z",
			"2026-04-06T07:00:00.000Z",
		]);
		expect(occurrences(mondays, "UTC", 2).map(isoOf)).toEqual([
			"2026-03-23T08:00:00.000Z",
			"2026-03-30T08:00:00.000Z",
		]);
	});

	it("moves a wall time the clocks skip forward by the gap, and takes the first of one they repeat", () => {
		const daily = schedule({ frequency: "daily", start_date: at("2026-03-28T02:30:00+01:00") });
		expect(occurrences(daily, "Europe/Berlin", 2).map(isoOf)).toEqual([
			"2026-03-28T01:30:00.000Z",
			// 02:30 on the 29th never happens: it is 03:30, an hour later in the day.
			"2026-03-29T01:30:00.000Z",
		]);
		const autumn = schedule({ frequency: "daily", start_date: at("2026-10-24T02:30:00+02:00") });
		expect(occurrences(autumn, "Europe/Berlin", 2).map(isoOf)).toEqual([
			"2026-10-24T00:30:00.000Z",
			// 02:30 on the 25th happens twice: the first, still summer time.
			"2026-10-25T00:30:00.000Z",
		]);
	});

	it("reads the start's weekday in the zone for the daily trap", () => {
		// Monday 01:00 in Tokyo is Sunday in UTC.
		const rule = schedule({
			frequency: "daily",
			interval: 7,
			start_date: at("2026-10-05T01:00:00+09:00"),
			byweekday: ["monday"],
		});
		expect(nextDeliveryDate(rule, "Asia/Tokyo", at("2026-10-01T00:00:00Z"))).not.toBeNull();
		expect(nextDeliveryDate(rule, "UTC", at("2026-10-01T00:00:00Z"))).toBeNull();
	});

	it("says nothing of a daily rule's days when it names all seven, as PostHog's summary leaves them", () => {
		const every = (frequency: string) =>
			schedule({ frequency, start_date: at("2026-01-01T09:00:00Z"), byweekday: [...WEEKDAYS] });
		expect(scheduleSummary(every("daily"))).toBe("sent every day");
		expect(scheduleSummary({ ...every("daily"), byweekday: ["monday", "friday"] })).toBe(
			"sent every day on Monday and Friday",
		);
	});

	it("keys a schedule by what decides its dates, as PostHog's rule's text does", () => {
		const weekly = schedule({
			frequency: "weekly",
			start_date: at("2026-08-03T09:00:00Z"),
			byweekday: ["friday", "monday"],
			bysetpos: 1,
		});
		// Weekdays as a set, a weekly rule's position ignored, the start to the second.
		expect(scheduleKey(weekly)).toBe(
			scheduleKey({
				...weekly,
				byweekday: ["monday", "friday"],
				bysetpos: null,
				start_date: weekly.start_date + 999,
			}),
		);
		expect(scheduleKey(weekly)).not.toBe(scheduleKey({ ...weekly, interval: 2 }));
		expect(scheduleKey({ ...weekly, frequency: "monthly" })).not.toBe(
			scheduleKey({ ...weekly, frequency: "monthly", bysetpos: 2 }),
		);
	});

	it("finds none past an end, or after its count, and none before its start's", () => {
		const rule = schedule({
			frequency: "daily",
			start_date: at("2026-01-01T09:00:00Z"),
			count: 3,
		});
		expect(occurrences(rule, "UTC").map(isoOf)).toEqual([
			"2026-01-01T09:00:00.000Z",
			"2026-01-02T09:00:00.000Z",
			"2026-01-03T09:00:00.000Z",
		]);
		expect(occurrenceAfter(rule, "UTC", at("2026-01-03T09:00:00Z"))).toBeNull();
		const ending = schedule({
			frequency: "daily",
			start_date: at("2026-01-01T09:00:00Z"),
			until_date: at("2026-01-02T09:00:00Z"),
		});
		// The end is inclusive.
		expect(occurrences(ending, "UTC").map(isoOf)).toEqual([
			"2026-01-01T09:00:00.000Z",
			"2026-01-02T09:00:00.000Z",
		]);
	});
});

// ---------------------------------------------------------------------------
// Generated rules, held to dateutil 2.9.

function hasUv(): boolean {
	try {
		execFileSync("uv", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const SCRIPT = new URL("../../../scripts/dateutil_rrule.py", import.meta.url).pathname;

interface Case {
	frequency: string;
	interval: number;
	count: number | null;
	byweekday: string[] | null;
	bysetpos: number | null;
	start: string;
	until: string | null;
	zone: string;
	take: number;
	after: string[];
	now: string;
	from: string | null;
}

interface Result {
	occurrences?: Array<number | null>;
	after?: Array<number | null>;
	next?: number | null;
	error?: string;
}

function dateutil(cases: Case[]): Result[] {
	const out = execFileSync("uv", ["run", "--quiet", SCRIPT], {
		input: JSON.stringify({ cases }),
		encoding: "utf8",
		maxBuffer: 1 << 26,
	});
	return (JSON.parse(out) as { results: Result[] }).results;
}

/** mulberry32: the same cases every run. */
function seeded(seed: number) {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
	const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)] as T;
	return { next, int, pick };
}

const ZONES = [
	"UTC",
	"Europe/Berlin",
	"America/New_York",
	"Australia/Lord_Howe",
	"America/Santiago",
	"Asia/Kolkata",
];

/** Generated schedules over 2020 to 2027, every frequency, odd times of day among them. */
function generated(count: number): Case[] {
	const rng = seeded(20261007);
	const iso = (ms: number) => new Date(ms).toISOString();
	const span = [at("2020-01-01T00:00:00Z"), at("2027-12-31T00:00:00Z")] as const;
	const cases: Case[] = [];
	for (let i = 0; i < count; i++) {
		const frequency = rng.pick(["daily", "weekly", "monthly", "yearly"]);
		const days =
			rng.next() < 0.45
				? null
				: WEEKDAYS.filter(() => rng.next() < 0.4).concat(
						rng.next() < 0.5 ? [] : [rng.pick(WEEKDAYS)],
					);
		const byweekday = days === null || days.length === 0 ? null : [...new Set(days)];
		// A start on the hour, at odd minutes and seconds, or in the small hours the clocks change in.
		const start =
			rng.next() < 0.3
				? span[0] + rng.int(0, Math.floor((span[1] - span[0]) / 3_600_000)) * 3_600_000
				: span[0] + rng.int(0, Math.floor((span[1] - span[0]) / 1000)) * 1000;
		const interval = rng.pick([1, 1, 1, 2, 3, 4, 5, 7, 14]);
		const zone = rng.pick(ZONES);
		// A daily rule that never lands on its weekdays has no occurrences to list: only its next date is asked.
		const trap =
			frequency === "daily" &&
			interval % 7 === 0 &&
			byweekday !== null &&
			!byweekday.includes(weekdayName(start, zone));
		const until = rng.next() < 0.3 ? start + rng.int(0, 900) * 86_400_000 : null;
		const now = start + rng.int(-200, 900) * 86_400_000 + rng.int(0, 86_399) * 1000;
		cases.push({
			frequency,
			interval,
			count: rng.next() < 0.3 ? rng.int(1, 40) : null,
			byweekday,
			bysetpos: rng.next() < 0.5 ? rng.pick([1, 2, 3, 4, -1]) : null,
			start: iso(start),
			until: until === null ? null : iso(until),
			zone,
			take: trap ? 0 : 25,
			after: trap
				? []
				: [0, 1, 2].map(() =>
						iso(start + rng.int(-30, 800) * 86_400_000 + rng.int(0, 86_399) * 1000),
					),
			now: iso(now),
			from: rng.next() < 0.5 ? iso(now + rng.int(-40, 40) * 86_400_000) : null,
		});
	}
	return cases;
}

/** Rules dateutil's own edges live on: the 31st, 29 February, a week across the year's end, the hours the clocks change. */
const EDGES: Case[] = [
	["monthly", 1, null, null, "2026-01-31T10:00:00Z", "UTC"],
	["monthly", 2, null, null, "2026-08-31T10:00:00Z", "UTC"],
	["yearly", 1, null, null, "2024-02-29T08:00:00Z", "UTC"],
	["yearly", 1, null, ["monday"], "2025-12-31T08:00:00Z", "UTC"],
	["weekly", 1, null, ["wednesday", "monday"], "2025-12-30T08:00:00Z", "UTC"],
	["weekly", 3, null, ["sunday", "saturday"], "2026-12-27T08:00:00Z", "UTC"],
	["monthly", 1, -1, ["friday", "saturday"], "2026-01-01T07:15:00Z", "UTC"],
	["daily", 1, null, null, "2026-03-28T02:30:00+01:00", "Europe/Berlin"],
	["daily", 1, null, null, "2026-10-24T02:30:00+02:00", "Europe/Berlin"],
	// A start at the second of an hour that happens twice.
	["daily", 1, null, null, "2026-10-25T02:30:00+01:00", "Europe/Berlin"],
	["weekly", 1, null, ["sunday"], "2026-03-08T02:30:00-05:00", "America/New_York"],
	["daily", 2, null, null, "2026-04-04T02:15:00+11:00", "Australia/Lord_Howe"],
	["daily", 1, null, null, "2026-09-05T23:30:00-04:00", "America/Santiago"],
	[
		"monthly",
		1,
		1,
		["monday", "tuesday", "wednesday", "thursday", "friday"],
		"2021-01-01T09:00:00Z",
		"UTC",
	],
].map(([frequency, interval, bysetpos, byweekday, start, zone]) => ({
	frequency: frequency as string,
	interval: interval as number,
	count: null,
	byweekday: byweekday as string[] | null,
	bysetpos: bysetpos as number | null,
	start: start as string,
	until: null,
	zone: zone as string,
	take: 30,
	after: ["2026-03-29T00:30:00Z", "2026-10-25T00:45:00Z", "2027-02-28T12:00:00Z"],
	now: "2026-10-07T12:00:00Z",
	from: null,
}));

const ruleOf = (one: Case): Schedule => ({
	frequency: one.frequency,
	interval: one.interval,
	count: one.count,
	byweekday: one.byweekday,
	bysetpos: one.bysetpos,
	start_date: at(one.start),
	until_date: one.until === null ? null : at(one.until),
});

describe.skipIf(!hasUv())("rules held to dateutil 2.9 (scripts/dateutil_rrule.py)", () => {
	const cases = [...EDGES, ...generated(400)];
	const expected = dateutil(cases);

	it("gives every rule dateutil's occurrences, `after` and PostHog's next date, in its zone", () => {
		let compared = 0;
		for (const [i, one] of cases.entries()) {
			const theirs = expected[i] as Result;
			const rule = ruleOf(one);
			const label = `case ${i}: ${JSON.stringify(one)}`;
			expect(theirs.error, label).toBeUndefined();
			expect(occurrences(rule, one.zone, one.take).slice(0, one.take), label).toEqual(
				(theirs.occurrences ?? []).slice(0, one.take),
			);
			expect(
				one.after.map((when) => occurrenceAfter(rule, one.zone, at(when))),
				label,
			).toEqual(theirs.after);
			expect(
				nextDeliveryDate(rule, one.zone, at(one.now), one.from === null ? null : at(one.from)),
				label,
			).toBe(theirs.next);
			compared++;
		}
		expect(compared).toBe(cases.length);
	});
});
