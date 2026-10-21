/**
 * Instants and windows, as a question states them. API.md §3.4 and §5.1.
 *
 * An instant is an ISO 8601 date, a date-time with an offset, epoch
 * milliseconds, or a relative date in PostHog's syntax — `-7d`, `-24h`,
 * `mStart`, `-1wEnd` — meaning what it means there: `-7d` is the start of the
 * day seven days ago, so with today it is eight calendar days.
 *
 * Dates and relative dates are the question's time zone's: `2026-09-21` in
 * Berlin starts at its midnight, 22:00 the day before in UTC, and `-7d`
 * counts seven days back on Berlin's calendar, as PostHog counts them on the
 * project's (`relative_date_parse`, over an aware `datetime`).
 *
 * Two differences from PostHog, both refusals where PostHog guesses: a string
 * that matches nothing is an error (PostHog reads it as now), and the minus is
 * required (PostHog ignores the sign).
 */

export { readTime } from "@plovent/query";

import {
	INSTANT_FORMS,
	type InstantClock,
	instantAt,
	quantizeWindow,
	type TimeWindow,
	UTC,
	type Zone,
	type ZoneUnit,
} from "@plovent/query";
import { invalid } from "./errors.ts";

/** When now is, the week's first day, and the zone dates are cut in: UTC when absent. */
export type Clock = InstantClock;

type Unit = "h" | "d" | "w" | "m" | "q" | "y";

const UNITS: Record<Unit, ZoneUnit> = {
	h: "hour",
	d: "day",
	w: "week",
	m: "month",
	q: "quarter",
	y: "year",
};

/**
 * An instant, in epoch milliseconds. `role` decides what a date means: the
 * midnight it starts on as `from`, the midnight it ends on as `to`.
 */
export function instantOf(
	value: string | number,
	role: "from" | "to",
	clock: Clock,
	attr: string,
): number {
	if (value === "all") {
		// Resolved before this is asked (`fromTheStart`), where it is a start.
		throw invalid(
			"invalid_value",
			"`all` means from the first event: it is a window's `from`",
			attr,
		);
	}
	const at = instantAt(value, role, clock);
	// The guess an agent makes first: an end of now is a window without one.
	if (
		at === null &&
		role === "to" &&
		typeof value === "string" &&
		value.trim().toLowerCase() === "now"
	)
		throw invalid(
			"invalid_value",
			`\`${attr}\` has no \`now\`: leave \`to\` out to end the window now`,
			attr,
		);
	if (at === null) throw invalid("invalid_value", `\`${attr}\` must be ${INSTANT_FORMS}`, attr);
	return at;
}

/** The start of the unit `at` falls in, on the clock's zone. */
export function startOf(at: number, unit: Unit, clock: Pick<Clock, "weekStart" | "zone">): number {
	return (clock.zone ?? UTC).startOf(at, UNITS[unit], clock.weekStart);
}

/** The start of the next unit: an end, exclusive. */
export function endOf(at: number, unit: Unit, clock: Pick<Clock, "weekStart" | "zone">): number {
	return (clock.zone ?? UTC).endOf(at, UNITS[unit], clock.weekStart);
}

export interface WindowInput {
	from?: string | number | undefined;
	to?: string | number | undefined;
}

/**
 * A question's window, from what it said and the default for its kind. Half
 * open, `[from, to)`, and refused when empty — including when it falls inside
 * one roll interval, which is the finest a question is asked at.
 */
export function windowOf(
	given: WindowInput | undefined,
	fallback: string,
	clock: Clock,
	attr = "window",
	/** Whether it must span a five-minute interval, as a cached question must: not SQL's. */
	quantized = true,
): TimeWindow {
	const from = instantOf(given?.from ?? fallback, "from", clock, `${attr}.from`);
	const to = given?.to === undefined ? clock.now : instantOf(given.to, "to", clock, `${attr}.to`);
	if (from >= to)
		throw invalid("invalid_value", `\`${attr}.from\` must be before \`${attr}.to\``, attr);
	const window = { from: new Date(from), to: new Date(to) };
	const asked = quantizeWindow(window);
	if (quantized && asked.from.getTime() >= asked.to.getTime()) {
		throw invalid(
			"invalid_value",
			`\`${attr}\` falls inside one five-minute interval, which is the finest a question is asked at`,
			attr,
		);
	}
	return window;
}

/**
 * An instant as RFC 3339: in UTC by default, without milliseconds when there
 * are none; in a zone, with its offset at that instant.
 */
export function iso(at: number, zone: Zone = UTC): string {
	return zone.iso(at);
}
