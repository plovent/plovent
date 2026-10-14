/**
 * Instants from a request: as the rollup's admin route reads one
 * (`packages/rollup/src/admin.ts`), and as a question states one, relative
 * dates and dates in a time zone included (`instantAt`), which the API and
 * behavioural cohorts in flags both read.
 */

import type { WeekStart } from "./types.ts";
import { type Zone, UTC, type ZoneUnit } from "./zone.ts";

/** `timestamp()` writes four-digit years; R2 SQL reads nothing else. */
const LATEST = Date.parse("9999-12-31T23:59:59.999Z");

/**
 * An ISO 8601 date, or date-time **with an offset**. `Date.parse` reads a
 * date-time without one as local time — UTC in a Worker, and whatever the
 * machine says anywhere else — so the same request could mean two instants.
 */
const ISO_8601 = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

/**
 * An instant from a request: epoch milliseconds, as a number or digits, or an
 * ISO 8601 date or date-time with an offset. `null` for anything else.
 */
export function parseInstant(value: unknown): number | null {
	let at = Number.NaN;
	if (typeof value === "number") at = value;
	else if (typeof value === "string" && /^\d+$/.test(value)) at = Number(value);
	else if (typeof value === "string" && ISO_8601.test(value)) at = Date.parse(value);
	return Number.isInteger(at) && at >= 0 && at <= LATEST ? at : null;
}

/** How relative dates are read: when now is, the week's first day, and the zone dates are cut in. */
export interface InstantClock {
	now: number;
	weekStart: WeekStart;
	/** UTC when absent. */
	zone?: Zone;
}

type Unit = "h" | "d" | "w" | "m" | "q" | "y";

const UNITS: Record<Unit, ZoneUnit> = {
	h: "hour",
	d: "day",
	w: "week",
	m: "month",
	q: "quarter",
	y: "year",
};

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** With an offset: without one, the same string is two instants on two machines. */
const ISO_DATE_TIME =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const RELATIVE = /^(?:-(\d{1,5})([hdwmqy])(Start|End)?|([hdwmqy])(Start|End))$/;

/**
 * An instant, in epoch milliseconds, as a question states one (API.md §3.4):
 * an ISO 8601 date, a date-time with an offset, epoch milliseconds, or a
 * relative date in PostHog's syntax, `-7d` being the start of the day seven
 * days ago — or, `exact`, seven days ago to the millisecond, as PostHog's
 * `relative_date_parse` reads it. `role` decides what a date means: the
 * midnight it starts on as `from`, the midnight it ends on as `to`. Null for
 * anything else, and for `all`, which only a window's start can mean.
 */
export function instantAt(
	value: string | number,
	role: "from" | "to",
	clock: InstantClock,
	exact = false,
): number | null {
	const zone = clock.zone ?? UTC;
	let at: number | null = null;
	if (typeof value === "number") at = value;
	else if (/^\d+$/.test(value)) at = Number(value);
	else if (ISO_DATE.test(value)) at = dateAt(value, role, zone);
	else if (ISO_DATE_TIME.test(value)) at = Date.parse(value);
	else {
		const match = RELATIVE.exec(value);
		if (match) at = relative(match, clock, zone, exact);
	}
	if (at === null || !Number.isInteger(at) || at < 0 || at > LATEST) return null;
	return at;
}

function dateAt(value: string, role: "from" | "to", zone: Zone): number | null {
	const [, y, m, d] = ISO_DATE.exec(value) as RegExpExecArray;
	const utc = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
	// `2026-02-30` is not a date, and Date.UTC would quietly make it March.
	if (
		utc.getUTCFullYear() !== Number(y) ||
		utc.getUTCMonth() !== Number(m) - 1 ||
		utc.getUTCDate() !== Number(d)
	) {
		return null;
	}
	return zone.at(Number(y), Number(m), Number(d) + (role === "to" ? 1 : 0));
}

/** A date-time without an offset: `2026-03-19 14:00:00`, as PostHog's date picker writes one, or with a `T`. */
const WALL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;

/**
 * A date-time without an offset, as a wall time on the clock's zone, in
 * epoch milliseconds: what a date filter's value is read as
 * (`readPropertyFilter`), as PostHog reads one in the team's time zone,
 * `toDateTime(value, <zone>)`. Nowhere else: `instantAt` refuses one. Null
 * for anything else, and for a wall time no calendar has.
 */
export function wallTimeAt(value: string, clock: Pick<InstantClock, "zone">): number | null {
	const match = WALL_DATE_TIME.exec(value);
	if (!match) return null;
	const wall = [1, 2, 3, 4, 5, 6].map((i) => Number(match[i] ?? 0));
	const [y, m, d, h, min, s] = wall as [number, number, number, number, number, number];
	const ms = Number((match[7] ?? "").slice(0, 3).padEnd(3, "0"));
	// `2026-02-30 24:00:00` is not a time, and Date.UTC would quietly carry it.
	const utc = new Date(Date.UTC(y, m - 1, d, h, min, s));
	const read = [
		utc.getUTCFullYear(),
		utc.getUTCMonth() + 1,
		utc.getUTCDate(),
		utc.getUTCHours(),
		utc.getUTCMinutes(),
		utc.getUTCSeconds(),
	];
	if (read.some((field, i) => field !== wall[i])) return null;
	const at = (clock.zone ?? UTC).at(y, m, d, h, min, s, ms);
	return at < 0 || at > LATEST ? null : at;
}

function relative(match: RegExpExecArray, clock: InstantClock, zone: Zone, exact: boolean): number {
	const count = match[1] === undefined ? 0 : Number(match[1]);
	const unit = UNITS[(match[2] ?? match[4]) as Unit];
	const edge = match[3] ?? match[5];
	const at = zone.add(clock.now, unit, -count);
	if (edge === "Start") return zone.startOf(at, unit, clock.weekStart);
	if (edge === "End") return zone.endOf(at, unit, clock.weekStart);
	// PostHog's date ranges cut a relative date to the hour for hours and to
	// the day for the rest; its `relative_date_parse` alone does not (`exact`).
	if (exact) return at;
	return zone.startOf(at, unit === "hour" ? "hour" : "day", clock.weekStart);
}

/**
 * A period as an engine rendered it: R2 SQL writes
 * `2026-09-21T00:00:00.000000Z`, DuckDB `2026-09-21 00:00:00`. Either way,
 * epoch milliseconds, or null for something that is not a time.
 */
export function readTime(value: unknown): number | null {
	if (typeof value === "number") return value;
	if (value instanceof Date) return value.getTime();
	const match =
		/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/.exec(
			String(value),
		);
	if (!match) return null;
	const fraction = (match[3] ?? "").slice(0, 3).padEnd(3, "0");
	const at = Date.parse(`${match[1]}T${match[2]}.${fraction}${match[4] ?? "Z"}`);
	return Number.isNaN(at) ? null : at;
}
