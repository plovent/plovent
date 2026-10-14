/**
 * A subscription's schedule (API.md §5.40), as PostHog keeps one
 * (`products/exports/backend/models/subscription.py` at `019dfc5109`):
 * iCalendar's recurrence rule, the part of it PostHog's model builds with
 * dateutil's `rrule` — four frequencies, an interval, a count, an end,
 * weekdays without ordinals, and a monthly position among them — ported from
 * dateutil 2.9's `rrule._iter` for that part (Apache-2.0 and BSD-3-Clause,
 * its text in `packages/library/LICENSES/dateutil`), and held to dateutil
 * itself by `scripts/dateutil_rrule.py`.
 *
 * dateutil's rules, which this keeps: microseconds of the start dropped; the
 * end inclusive; `count` counted from the start, so occurrences before now
 * use it up; a monthly rule on the 31st skips shorter months, a yearly one on
 * 29 February all but leap years; monthly or yearly with weekdays and no
 * position is every such weekday; weeks start on Monday; the start is no
 * occurrence unless the rule matches it.
 *
 * PostHog runs the rule in UTC. Here it runs in the project's zone: the rule
 * walks wall times from the start's, each made an instant as alerts'
 * schedules make one (`Zone.at`) — a wall time the clocks skip moved forward
 * by the gap, one they repeat the first — so "Mondays at 09:00" stays at
 * 09:00 across changes of the clocks, as dateutil keeps it given an aware
 * start. In UTC the two are the same.
 */

import { Zone } from "@plovent/query";

/** PostHog's `SubscriptionFrequency`: hourly came and went, its rows deleted. */
export const FREQUENCIES = ["daily", "weekly", "monthly", "yearly"] as const;
export type Frequency = (typeof FREQUENCIES)[number];

/** PostHog's `SubscriptionByWeekDay`, in dateutil's order: `MO` is 0. */
export const WEEKDAYS = [
	"monday",
	"tuesday",
	"wednesday",
	"thursday",
	"friday",
	"saturday",
	"sunday",
] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** The positions PostHog's UI offers and its summary names: the first to the fourth, and the last. */
export const SET_POSITIONS = [1, 2, 3, 4, -1] as const;

/** What a schedule is: PostHog's `RRULE_FIELDS`. Instants are epoch ms. */
export interface Schedule {
	frequency: string;
	/** 1 where none is kept, as the model's default. */
	interval: number | null;
	count: number | null;
	byweekday: readonly string[] | null;
	bysetpos: number | null;
	start_date: number;
	until_date: number | null;
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Wall times and instants are never further apart than this: zones are within 14 hours of UTC. */
const NEAR_MS = 2 * DAY_MS;
/** PostHog's "never schedule into the past": a delivery is at least this far ahead. */
export const DELIVERY_BUFFER_MS = 15 * MINUTE_MS;
/** Python's `datetime.MAXYEAR`, where dateutil stops. */
const MAX_YEAR = 9999;

const FREQUENCY_DAYS: Readonly<Record<string, string>> = {
	daily: "day",
	weekly: "week",
	monthly: "month",
	yearly: "year",
};

const isWeekday = (name: string): name is Weekday => (WEEKDAYS as readonly string[]).includes(name);

/** dateutil's weekday of a day number (days since 1970-01-01, a Thursday): Monday is 0. */
const weekdayOf = (day: number): number => ((day % 7) + 7 + 3) % 7;

const dayNumber = (year: number, month: number, day: number): number =>
	Date.UTC(year, month - 1, day) / DAY_MS;

const isLeap = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/** The first day of each month in a year, and the next year's: dateutil's `M365RANGE`/`M366RANGE`. */
function monthStarts(year: number): number[] {
	const lengths = [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	const starts = [0];
	for (const length of lengths) starts.push((starts.at(-1) as number) + length);
	return starts;
}

/** The rule as dateutil holds it once built: its defaults filled from the start. */
interface Rule {
	frequency: Frequency;
	interval: number;
	count: number | null;
	until: number | null;
	/** The start's wall time, as UTC ms of the same digits, seconds kept and milliseconds dropped. */
	start: number;
	/** Seconds into the day: the one time of day every occurrence has. */
	time: number;
	bymonth: number | null;
	bymonthday: number | null;
	byweekday: ReadonlySet<number> | null;
	bysetpos: readonly number[] | null;
}

/**
 * The rule dateutil builds from a schedule, PostHog's `_build_rrule`: the
 * position only for a monthly rule with weekdays; then dateutil's defaults —
 * yearly on the start's month and day, monthly on its day, weekly on its
 * weekday, unless weekdays are given.
 */
function ruleOf(schedule: Schedule, zone: Zone): Rule {
	const frequency = schedule.frequency as Frequency;
	if (!(FREQUENCIES as readonly string[]).includes(frequency))
		throw new RangeError(`not a frequency: ${schedule.frequency}`);
	const wall = zone.wall(schedule.start_date);
	const day = dayNumber(wall.year, wall.month, wall.day);
	const time = wall.hour * 3600 + wall.minute * 60 + wall.second;
	const named = schedule.byweekday?.length ? schedule.byweekday : null;
	const weekdays = named
		? new Set(
				named.map((name) => {
					if (!isWeekday(name)) throw new RangeError(`not a weekday: ${name}`);
					return WEEKDAYS.indexOf(name);
				}),
			)
		: null;
	return {
		frequency,
		interval: schedule.interval ?? 1,
		count: schedule.count,
		until: schedule.until_date,
		start: day * DAY_MS + time * 1000,
		time,
		bymonth: frequency === "yearly" && !weekdays ? wall.month : null,
		bymonthday: (frequency === "yearly" || frequency === "monthly") && !weekdays ? wall.day : null,
		byweekday: weekdays ?? (frequency === "weekly" ? new Set([weekdayOf(day)]) : null),
		bysetpos: weekdays && frequency === "monthly" && schedule.bysetpos ? [schedule.bysetpos] : null,
	};
}

/** A wall time, as UTC ms of the same digits, made the instant it is in a zone. */
function instantOf(zone: Zone, wall: number): number {
	const at = new Date(wall);
	return zone.at(
		at.getUTCFullYear(),
		at.getUTCMonth() + 1,
		at.getUTCDate(),
		at.getUTCHours(),
		at.getUTCMinutes(),
		at.getUTCSeconds(),
	);
}

/**
 * Whether a wall time's instant is later than an instant. Only a wall time
 * within two days of it is made an instant: the rest are plainly before or
 * after, and a search from a start long ago passes thousands of them.
 */
function laterThan(zone: Zone, wall: number, instant: number): boolean {
	if (wall > instant + NEAR_MS) return true;
	if (wall < instant - NEAR_MS) return false;
	return instantOf(zone, wall) > instant;
}

/**
 * The rule's occurrences as wall times, in order, dateutil's `_iter` for
 * this part of the rule: each period's days — a year's, a month's, a week's
 * from Monday, a day — kept where the rule's months, days of the month and
 * weekdays allow, then by position where it has one; stopping past `until`
 * or after `count`. Each is the start's time of day on its day.
 */
function* walls(rule: Rule, zone: Zone): Generator<number> {
	const startDay = Math.floor(rule.start / DAY_MS);
	const first = new Date(startDay * DAY_MS);
	let year = first.getUTCFullYear();
	let month = first.getUTCMonth() + 1;
	// The day a weekly or daily period starts on; a yearly or monthly one reads the year and month.
	let current = startDay;
	let left = rule.count;
	for (;;) {
		const yearStart = dayNumber(year, 1, 1);
		const starts = monthStarts(year);
		let from = 0;
		let to = 0;
		switch (rule.frequency) {
			case "yearly":
				from = 0;
				to = starts[12] as number;
				break;
			case "monthly":
				from = starts[month - 1] as number;
				to = starts[month] as number;
				break;
			case "weekly": {
				// From this day to the day before the next Monday, across the year's end where it is.
				from = current - yearStart;
				to = from;
				for (let j = 0; j < 7; j++) {
					to++;
					if (weekdayOf(yearStart + to) === 0) break;
				}
				break;
			}
			case "daily":
				from = current - yearStart;
				to = from + 1;
				break;
		}
		const kept: number[] = [];
		for (let i = from; i < to; i++) {
			const day = yearStart + i;
			const date = new Date(day * DAY_MS);
			if (rule.bymonth !== null && date.getUTCMonth() + 1 !== rule.bymonth) continue;
			if (rule.byweekday !== null && !rule.byweekday.has(weekdayOf(day))) continue;
			if (rule.bymonthday !== null && date.getUTCDate() !== rule.bymonthday) continue;
			kept.push(day);
		}
		let days = kept;
		if (rule.bysetpos !== null) {
			// Each position among the period's days, those past its end left out, each once, in order.
			const chosen = new Set<number>();
			for (const position of rule.bysetpos) {
				const day = position > 0 ? kept[position - 1] : kept[kept.length + position];
				if (day !== undefined) chosen.add(day);
			}
			days = [...chosen].sort((a, b) => a - b);
		}
		for (const day of days) {
			const wall = day * DAY_MS + rule.time * 1000;
			if (rule.until !== null && laterThan(zone, wall, rule.until)) return;
			if (wall >= rule.start) {
				if (left !== null) {
					left--;
					if (left < 0) return;
				}
				yield wall;
			}
		}
		// On to the next period.
		switch (rule.frequency) {
			case "yearly":
				year += rule.interval;
				break;
			case "monthly": {
				const months = year * 12 + (month - 1) + rule.interval;
				year = Math.floor(months / 12);
				month = (months % 12) + 1;
				break;
			}
			case "weekly":
				// Back to this week's Monday, then on by the interval's weeks.
				current += -weekdayOf(current) + rule.interval * 7;
				break;
			case "daily":
				current += rule.interval;
				break;
		}
		if (rule.frequency === "weekly" || rule.frequency === "daily") {
			const at = new Date(current * DAY_MS);
			year = at.getUTCFullYear();
			month = at.getUTCMonth() + 1;
		}
		if (year > MAX_YEAR) return;
	}
}

/**
 * The schedule's occurrences in a zone, in order, as instants: dateutil's
 * iteration, made instants. At most `most` of them, a rule's being endless.
 */
export function occurrences(schedule: Schedule, zoneName: string, most = 100): number[] {
	const zone = Zone.of(zoneName);
	const out: number[] = [];
	if (most <= 0) return out;
	for (const wall of walls(ruleOf(schedule, zone), zone)) {
		out.push(instantOf(zone, wall));
		if (out.length >= most) break;
	}
	return out;
}

/** The first occurrence later than an instant, dateutil's `rrule.after(dt, inc=False)`; null for none. */
export function occurrenceAfter(
	schedule: Schedule,
	zoneName: string,
	after: number,
): number | null {
	const zone = Zone.of(zoneName);
	for (const wall of walls(ruleOf(schedule, zone), zone)) {
		if (laterThan(zone, wall, after)) return instantOf(zone, wall);
	}
	return null;
}

/** The weekday's name of an instant in a zone, as Python's `strftime("%A").lower()` writes it. */
export function weekdayName(at: number, zoneName: string): Weekday {
	const wall = Zone.of(zoneName).wall(at);
	return WEEKDAYS[weekdayOf(dayNumber(wall.year, wall.month, wall.day))] as Weekday;
}

/**
 * A daily rule whose interval is a whole number of weeks lands on the
 * start's weekday every time: without it among the weekdays, it never
 * delivers (PostHog's guard in `_compute_next_delivery_date`).
 */
export function neverOnItsWeekday(schedule: Schedule, zoneName: string): boolean {
	const interval = schedule.interval || 1;
	return (
		schedule.frequency === "daily" &&
		interval % 7 === 0 &&
		Boolean(schedule.byweekday?.length) &&
		!(schedule.byweekday as readonly string[]).includes(weekdayName(schedule.start_date, zoneName))
	);
}

/**
 * When a subscription next delivers, PostHog's `_compute_next_delivery_date`:
 * the first occurrence strictly after `from`, or after now, and never within
 * 15 minutes of now — "never schedule into the past"; null where there is
 * none. A delivery advances its date by passing the date it was due as
 * `from`, so missed occurrences are skipped, not sent.
 */
export function nextDeliveryDate(
	schedule: Schedule,
	zoneName: string,
	now: number,
	from?: number | null,
): number | null {
	if (neverOnItsWeekday(schedule, zoneName)) return null;
	const floor = now + DELIVERY_BUFFER_MS;
	return occurrenceAfter(schedule, zoneName, Math.max(from ?? floor, floor));
}

const capitalized = (name: string) => name.charAt(0).toUpperCase() + name.slice(1).toLowerCase();

const sameDays = (days: readonly string[], set: readonly string[]) => {
	const given = new Set(days);
	return given.size === set.length && set.every((day) => given.has(day));
};

const WORKING_DAYS = WEEKDAYS.slice(0, 5);
const POSITIONS: Readonly<Record<number, string>> = {
	1: "first",
	2: "second",
	3: "third",
	4: "fourth",
	[-1]: "last",
};

/**
 * The schedule in a phrase, PostHog's `Subscription.summary`: "sent every 2
 * weeks on Monday and Friday", "sent every month on the last weekday"; a
 * frequency or position it cannot name is "sent on a schedule".
 */
export function scheduleSummary(
	schedule: Pick<Schedule, "frequency" | "interval" | "byweekday" | "bysetpos">,
): string {
	const unit = FREQUENCY_DAYS[schedule.frequency];
	if (unit === undefined) return "sent on a schedule";
	const interval = schedule.interval ?? 1;
	let summary = `sent every ${interval > 1 ? `${interval} ` : ""}${unit}${interval > 1 ? "s" : ""}`;
	const days = schedule.byweekday ?? [];
	if (schedule.frequency === "monthly" && days.length > 0 && schedule.bysetpos) {
		const position = POSITIONS[schedule.bysetpos];
		if (position === undefined) return "sent on a schedule";
		const label =
			days.length === 1
				? capitalized(days[0] as string)
				: sameDays(days, WORKING_DAYS)
					? "weekday"
					: "day";
		summary += ` on the ${position} ${label}`;
	} else if (days.length > 0 && (schedule.frequency !== "daily" || !sameDays(days, WEEKDAYS))) {
		if (sameDays(days, WORKING_DAYS)) summary += " on weekdays";
		else {
			const labels = days.map(capitalized);
			summary +=
				labels.length === 1
					? ` on ${labels[0]}`
					: ` on ${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
		}
	}
	return summary;
}

/**
 * What decides a schedule's dates, as PostHog's `str(rrule)` writes it: the
 * start and the end to the second, the frequency, an interval other than 1,
 * the count, the weekdays as a set, and the position where the rule takes
 * one. A write that leaves it as it was leaves the next date as it was.
 */
export function scheduleKey(schedule: Schedule): string {
	const days = schedule.byweekday?.length
		? [...new Set(schedule.byweekday)].sort(
				(a, b) => WEEKDAYS.indexOf(a as Weekday) - WEEKDAYS.indexOf(b as Weekday),
			)
		: null;
	return JSON.stringify([
		Math.floor(schedule.start_date / 1000),
		schedule.frequency,
		schedule.interval ?? 1,
		schedule.count,
		schedule.until_date === null ? null : Math.floor(schedule.until_date / 1000),
		days,
		days && schedule.frequency === "monthly" ? schedule.bysetpos : null,
	]);
}
