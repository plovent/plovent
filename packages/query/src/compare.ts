/**
 * The period a question is compared with, as PostHog resolves it at
 * `6e7cc9f`: `QueryPreviousPeriodDateRange` and `QueryCompareToDateRange`
 * (`posthog/hogql_queries/utils/`), over `get_compare_period_dates` and the
 * relative dates of `posthog/utils.py`. Trends, funnels, stickiness and web
 * analytics all compare so.
 *
 * - **The period before** is as long as the window, and ends where it
 *   begins: by the hour, at the window's time of day; otherwise from the
 *   window's time of day to its end's. A start of `-7d`, `-14d` or any whole
 *   number of weeks of days, by the day and with no end asked, moves a day
 *   later, so weekdays line up: `-7d` is eight days with today, and the
 *   period before shares the window's first day.
 * - **This week, month, quarter or year** (`wStart` … `yStart`, no end) is
 *   compared with the one before: whole, for a chart (PostHog's
 *   `full_comparison_period`); or as far into it as the window is into its
 *   own.
 * - **`all`** is compared with as long a period, ending just before the
 *   window's start.
 * - **`compare_to`**, `-1w` say, starts that far before the window's start,
 *   and is as long as the window.
 *
 * PostHog computes on wall-clock times in the project's zone, as Python does
 * for aware datetimes in one zone, so a day is a calendar day across a
 * change of clocks; this does the same. A window's end, as PostHog reads it,
 * is the end of its last day, or by the hour of its last hour: `now` and a
 * date alike. Times are in milliseconds where PostHog's are in microseconds;
 * every end here is a millisecond earlier than the next start, as PostHog's
 * is a microsecond earlier, so none falls between.
 */

import type { TimeWindow, WeekStart } from "./types.ts";
import type { Zone } from "./zone.ts";

/** A window as it was asked, which the period before turns on. */
export interface AskedWindow {
	/** Its start as sent: a relative date such as `-7d` or `mStart`, a date, an instant, or `all`; absent for the default. */
	from?: string | number | undefined;
	/** Its end as sent; absent for now. */
	to?: string | number | undefined;
}

export interface CompareSpec {
	asked: AskedWindow | undefined;
	/** The window as resolved, `[from, to)`: `to` is now when no end was asked. */
	window: TimeWindow;
	/** What its periods are cut by: a total is a day's, as PostHog's total values are. */
	interval: "hour" | "day" | "week" | "month";
	zone: Zone;
	weekStart: WeekStart;
	now: number;
	/** The start read when none was asked: `-7d`. */
	fallback: string;
	/** PostHog's `full_comparison_period`: a chart's period before runs whole. */
	full: boolean;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ABSOLUTE = /^\d{4}-\d{2}-\d{2}(?:T.*)?$|^\d+$/;
/** PostHog's, searched rather than matched, as `re.search` finds it. */
const RELATIVE = /-?(\d+)?([hdwmqy])(Start|End)?/;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** The period before the window, `[from, to)`. */
export function previousPeriod(spec: CompareSpec): TimeWindow {
	const { zone } = spec;
	const from = naiveOf(zone, spec.window.from.getTime());
	const to = endOf(spec);
	const asked = spec.asked?.from ?? spec.fallback;

	// This week, month, quarter or year: the one before, at the same place in it.
	const calendar = typeof asked === "string" && spec.asked?.to === undefined && CALENDAR[asked];
	if (calendar) {
		const shift = { months: calendar.months, days: calendar.days };
		return instants(zone, shifted(from, shift, -1), spec.full ? from - 1 : shifted(to, shift, -1));
	}
	if (asked === "all") {
		// As long as the window, ending just before it.
		const end = from - 1;
		return instants(zone, end - (to - from), end);
	}

	const diff = to - from;
	let start = from - diff;
	let end: number;
	if (spec.interval === "hour") {
		start = withTimeOf(start, from, "day");
		end = withTimeOf(start + diff, to, "hour");
	} else {
		start = withTimeOf(start, from, "day");
		const days = deltaOf(asked)?.days;
		if (
			spec.interval === "day" &&
			days !== undefined &&
			days > 0 &&
			days % 7 === 0 &&
			!hasDelta(spec.asked?.to)
		) {
			// PostHog's kludge: `-7d` is eight days with today, so a week before it would
			// misalign by one. A day later lines the weekdays up.
			start = shifted(start, { days: 1 }, 1);
		}
		end = withTimeOf(start + diff, to, "day");
	}
	return instants(zone, start, end);
}

/** The period `compare_to` names: that far before the window's start, as long as the window. */
export function comparedTo(compareTo: string, spec: CompareSpec): TimeWindow {
	const { zone } = spec;
	const from = naiveOf(zone, spec.window.from.getTime());
	const start = relativeTo(compareTo, from, spec.weekStart);
	if (start === null) throw new Error(`\`${compareTo}\` is not a relative date`);
	return instants(zone, start, start + (endOf(spec) - from));
}

/** Whether `text` is a relative date `compare_to` can be: `-1w`, `-30d`, `-1y`. */
export function isCompareTo(text: string): boolean {
	return /^-\d{1,5}[hdwmqy]$/.test(text);
}

// ---------------------------------------------------------------------------
// The window's end, as PostHog reads it (`QueryDateRange.date_to`,
// `nominal_comparison_date_to`): inclusive, wall clock.

function endOf(spec: CompareSpec): number {
	const { zone, interval, asked } = spec;
	const hourly = interval === "hour";
	const to = asked?.to;
	const now = naiveOf(zone, spec.now);
	if (to === undefined) {
		// A chart's period before, by the hour, of a range anchored on days, runs to the end of today.
		const from = asked?.from ?? spec.fallback;
		const daily =
			typeof from === "string" &&
			from !== "all" &&
			!ABSOLUTE.test(from) &&
			deltaOf(from)?.hours === undefined;
		if (hourly && !(spec.full && daily)) return endOfUnit(now, "hour");
		return endOfUnit(now, "day");
	}
	// A date is its whole day, by any interval.
	if (typeof to === "string" && ISO_DATE.test(to))
		return naiveOf(zone, spec.window.to.getTime()) - 1;
	// A relative end is read from now untruncated; an instant is itself.
	const relative = typeof to === "string" && !ABSOLUTE.test(to);
	const at = relative
		? (relativeTo(to, now, spec.weekStart) ?? now)
		: naiveOf(zone, spec.window.to.getTime());
	if (!hourly) return endOfUnit(at, "day");
	return relative ? endOfUnit(at, "hour") : at;
}

// ---------------------------------------------------------------------------
// Relative dates, as `relative_date_parse_with_delta_mapping` reads them.

interface Delta {
	years?: number;
	months?: number;
	weeks?: number;
	days?: number;
	hours?: number;
	/** Fields set outright: dateutil's singular `relativedelta` arguments. */
	month?: number;
	day?: number;
	hour?: number;
	minute?: number;
	second?: number;
	ms?: number;
}

const CALENDAR: Record<string, { months: number; days: number } | undefined> = {
	wStart: { months: 0, days: 7 },
	mStart: { months: 1, days: 0 },
	qStart: { months: 3, days: 0 },
	yStart: { months: 12, days: 0 },
};

/** A relative date's delta, PostHog's `get_delta_mapping_for`; null for a date or an instant. */
function deltaOf(text: string | number | undefined): Delta | null {
	if (text === undefined || typeof text === "number" || ABSOLUTE.test(text)) return null;
	const match = RELATIVE.exec(text);
	if (!match) return {};
	const n = match[1] === undefined ? undefined : Number(match[1]);
	const kind = match[2] as "h" | "d" | "w" | "m" | "q" | "y";
	const position = match[3];
	const delta: Delta = {};
	switch (kind) {
		case "h":
			if (n) delta.hours = n;
			if (position === "Start") Object.assign(delta, { minute: 0, second: 0, ms: 0 });
			if (position === "End") Object.assign(delta, { minute: 59, second: 59, ms: 999 });
			break;
		case "d":
			if (n) delta.days = n;
			if (position === "Start") Object.assign(delta, { hour: 0, minute: 0, second: 0, ms: 0 });
			if (position === "End") Object.assign(delta, { hour: 23, minute: 59, second: 59, ms: 999 });
			break;
		case "w":
			if (n) delta.weeks = n;
			break;
		case "m":
			if (n) delta.months = n;
			if (position === "Start") delta.day = 1;
			if (position === "End") delta.day = 31;
			break;
		case "q":
			if (n) delta.months = 3 * n;
			break;
		case "y":
			if (n) delta.years = n;
			if (position === "Start") Object.assign(delta, { month: 1, day: 1 });
			if (position === "End") delta.day = 31;
			break;
	}
	return delta;
}

/** Whether an end was asked as a relative date, whose delta PostHog's kludge minds. */
function hasDelta(text: string | number | undefined): boolean {
	const delta = deltaOf(text);
	return delta !== null && Object.keys(delta).length > 0;
}

/** A relative date before `now`, untruncated: `relative_date_parse` as `compare_to` reads it. Null for none. */
function relativeTo(text: string, now: number, weekStart: WeekStart): number | null {
	if (ABSOLUTE.test(text)) return null;
	const match = RELATIVE.exec(text);
	if (!match) return null;
	let at = now;
	const kind = match[2];
	const position = match[3];
	if (kind === "w" && position) {
		// Days since the week's first, at now's time of day.
		const weekday = new Date(at).getUTCDay();
		const since = weekStart === "monday" ? (weekday + 6) % 7 : weekday;
		at += (position === "Start" ? -since : 6 - since) * DAY_MS;
	}
	at = applied(at, deltaOf(text) ?? {}, -1);
	if (kind === "q" && position) {
		const d = new Date(at);
		const first = Math.floor(d.getUTCMonth() / 3) * 3 + 1;
		at = applied(
			at,
			position === "Start" ? { month: first, day: 1 } : { month: first + 2, day: 31 },
			1,
		);
	}
	return at;
}

// ---------------------------------------------------------------------------
// Wall-clock arithmetic: a naive time is the zone's wall clock read as UTC.

function naiveOf(zone: Zone, at: number): number {
	const w = zone.wall(at);
	return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second, w.ms);
}

/** Naive `[from, end]`, as instants `[from, end + 1)`. */
function instants(zone: Zone, from: number, end: number): TimeWindow {
	return { from: new Date(awareOf(zone, from)), to: new Date(awareOf(zone, end) + 1) };
}

function awareOf(zone: Zone, naive: number): number {
	const d = new Date(naive);
	return zone.at(
		d.getUTCFullYear(),
		d.getUTCMonth() + 1,
		d.getUTCDate(),
		d.getUTCHours(),
		d.getUTCMinutes(),
		d.getUTCSeconds(),
		d.getUTCMilliseconds(),
	);
}

/** `at` with `like`'s time: of the day, or by the hour only past the hour. */
function withTimeOf(at: number, like: number, unit: "day" | "hour"): number {
	const span = unit === "day" ? DAY_MS : HOUR_MS;
	return at - mod(at, span) + mod(like, span);
}

function endOfUnit(at: number, unit: "day" | "hour"): number {
	const span = unit === "day" ? DAY_MS : HOUR_MS;
	return at - mod(at, span) + span - 1;
}

function mod(a: number, b: number): number {
	return ((a % b) + b) % b;
}

/** A calendar shift: months clamped to the month's last day, as dateutil's are. */
function shifted(at: number, by: { months?: number; days?: number }, sign: 1 | -1): number {
	return applied(at, { months: by.months ?? 0, days: by.days ?? 0 }, sign);
}

/** dateutil's `datetime + sign * relativedelta(...)`: fields set, then months, then days and hours. */
function applied(at: number, delta: Delta, sign: 1 | -1): number {
	const d = new Date(at);
	let year = d.getUTCFullYear() + sign * (delta.years ?? 0);
	let month = delta.month ?? d.getUTCMonth() + 1;
	if (delta.months) {
		const total = year * 12 + (month - 1) + sign * delta.months;
		year = Math.floor(total / 12);
		month = (total % 12) + 1;
	}
	const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
	const day = Math.min(last, delta.day ?? d.getUTCDate());
	const base = Date.UTC(
		year,
		month - 1,
		day,
		delta.hour ?? d.getUTCHours(),
		delta.minute ?? d.getUTCMinutes(),
		delta.second ?? d.getUTCSeconds(),
		delta.ms ?? d.getUTCMilliseconds(),
	);
	const days = (delta.days ?? 0) + 7 * (delta.weeks ?? 0);
	return base + sign * (days * DAY_MS + (delta.hours ?? 0) * HOUR_MS);
}
