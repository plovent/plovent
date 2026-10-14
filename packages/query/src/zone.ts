/**
 * Local time, in any IANA time zone, for the parts of a question that are cut
 * in JavaScript: relative dates, the periods an answer lists, the instant a
 * date names. The SQL cuts the same periods in the engine (`dialect.ts`), and
 * the two must agree to the instant, which is what these rules are for.
 *
 * - **A wall time that happens twice** — the hour a clock goes back — is the
 *   earlier one, as Python's `fold=0` and Temporal's `compatible` both take it.
 * - **A wall time that never happens** — the hour a clock goes forward — moves
 *   forward by the gap. So a day whose midnight is skipped, as Santiago's is
 *   on the first Sunday of September, starts at the first instant it has:
 *   01:00 at the new offset. R2 SQL's `date_trunc` and DuckDB's ICU both start
 *   it there too, measured 2026-09-25 (`2026-09-06T01:00:00-03:00`).
 *
 * `Intl` holds the time zone database, in a Worker as in Node, so nothing here
 * ships one. Formatters are made once per zone: making one is the slow part.
 */

import type { WeekStart } from "./types.ts";

export type ZoneUnit = "hour" | "day" | "week" | "month" | "quarter" | "year";

/** A local wall time. `month` is 1 to 12; `weekday` 0 (Sunday) to 6. */
export interface WallTime {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
	ms: number;
	weekday: number;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

const zones = new Map<string, Zone>();

export class Zone {
	readonly name: string;
	readonly utc: boolean;
	private readonly format: Intl.DateTimeFormat | null;

	private constructor(name: string) {
		this.name = name;
		this.utc = name === "UTC" || name === "Etc/UTC";
		this.format = this.utc
			? null
			: new Intl.DateTimeFormat("en-US", {
					timeZone: name,
					hourCycle: "h23",
					year: "numeric",
					month: "numeric",
					day: "numeric",
					hour: "numeric",
					minute: "numeric",
					second: "numeric",
					weekday: "short",
				});
	}

	/**
	 * The zone of that name. Throws a `RangeError` for one the time zone
	 * database does not know, or for anything that is not an IANA name: an
	 * offset such as `+02:00` is not a time zone, and R2 SQL would read it
	 * differently from Intl.
	 */
	static of(name: string): Zone {
		const known = zones.get(name);
		if (known) return known;
		if (!/^(?:[A-Za-z][A-Za-z0-9]{1,6}|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){1,2})$/.test(name)) {
			throw new RangeError(`not an IANA time zone: ${name}`);
		}
		const zone = new Zone(name);
		zones.set(name, zone);
		return zone;
	}

	/** The wall time at an instant. */
	wall(at: number): WallTime {
		if (!this.format) {
			const d = new Date(at);
			return {
				year: d.getUTCFullYear(),
				month: d.getUTCMonth() + 1,
				day: d.getUTCDate(),
				hour: d.getUTCHours(),
				minute: d.getUTCMinutes(),
				second: d.getUTCSeconds(),
				ms: d.getUTCMilliseconds(),
				weekday: d.getUTCDay(),
			};
		}
		const parts: Record<string, string> = {};
		for (const part of this.format.formatToParts(new Date(at))) parts[part.type] = part.value;
		return {
			year: Number(parts.year),
			month: Number(parts.month),
			day: Number(parts.day),
			hour: Number(parts.hour),
			minute: Number(parts.minute),
			second: Number(parts.second),
			ms: ((at % 1000) + 1000) % 1000,
			weekday: WEEKDAYS[parts.weekday as string] ?? 0,
		};
	}

	/** How far ahead of UTC the wall clock is at an instant, in milliseconds. */
	offset(at: number): number {
		if (!this.format) return 0;
		const w = this.wall(at);
		const wall = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second, w.ms);
		return wall - at;
	}

	/**
	 * The instant of a wall time. Fields past their range carry, as `Date.UTC`
	 * carries them: day 0 is the last of the month before.
	 */
	at(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, ms = 0): number {
		const wall = Date.UTC(year, month - 1, day, hour, minute, second, ms);
		if (!this.format) return wall;
		// The offsets twelve hours either side: transitions are months apart, so
		// these are the one before and the one after any transition near here.
		const before = this.offset(wall - DAY_MS / 2);
		const after = this.offset(wall + DAY_MS / 2);
		const early = wall - before;
		const late = wall - after;
		const earlyHolds = this.offset(early) === before;
		const lateHolds = this.offset(late) === after;
		if (earlyHolds && lateHolds) return Math.min(early, late);
		if (earlyHolds) return early;
		if (lateHolds) return late;
		// Skipped: read the wall time at the offset it was reached from.
		return early;
	}

	/** The start of the unit an instant falls in. */
	startOf(at: number, unit: ZoneUnit, weekStart: WeekStart): number {
		if (unit === "hour") {
			// By the instant's own offset, so each of an hour that happens twice
			// is its own hour.
			const local = at + this.offset(at);
			return at - (((local % HOUR_MS) + HOUR_MS) % HOUR_MS);
		}
		const w = this.wall(at);
		switch (unit) {
			case "day":
				return this.at(w.year, w.month, w.day);
			case "week": {
				const back = weekStart === "sunday" ? w.weekday : (w.weekday + 6) % 7;
				return this.at(w.year, w.month, w.day - back);
			}
			case "month":
				return this.at(w.year, w.month, 1);
			case "quarter":
				return this.at(w.year, Math.floor((w.month - 1) / 3) * 3 + 1, 1);
			case "year":
				return this.at(w.year, 1, 1);
		}
	}

	/**
	 * The start of the next unit: an end, exclusive. Hours are real hours, so
	 * the hour a clock goes back is two of them; the rest start at the next
	 * unit's own midnight, not at the wall time this one started at, which on
	 * a day with a skipped midnight is 01:00.
	 */
	endOf(at: number, unit: ZoneUnit, weekStart: WeekStart): number {
		const start = this.startOf(at, unit, weekStart);
		if (unit === "hour") return start + HOUR_MS;
		const w = this.wall(start);
		switch (unit) {
			case "day":
				return this.at(w.year, w.month, w.day + 1);
			case "week":
				return this.at(w.year, w.month, w.day + 7);
			case "month":
				return this.at(w.year, w.month + 1, 1);
			case "quarter":
				return this.at(w.year, w.month + 3, 1);
			case "year":
				return this.at(w.year + 1, 1, 1);
		}
	}

	/**
	 * An instant moved by whole units of wall time, as Python moves an aware
	 * `datetime` by a `relativedelta`, which is how PostHog reads `-7d`: seven
	 * days back on the calendar, whatever the clocks did in between. A month
	 * from the 31st of March is the 30th of April.
	 */
	add(at: number, unit: ZoneUnit, count: number): number {
		if (count === 0) return at;
		if (unit === "hour") {
			const w = this.wall(at);
			return this.at(w.year, w.month, w.day, w.hour + count, w.minute, w.second, w.ms);
		}
		const w = this.wall(at);
		if (unit === "day" || unit === "week") {
			const days = unit === "week" ? 7 * count : count;
			return this.at(w.year, w.month, w.day + days, w.hour, w.minute, w.second, w.ms);
		}
		const months = count * (unit === "month" ? 1 : unit === "quarter" ? 3 : 12);
		const first = new Date(Date.UTC(w.year, w.month - 1 + months, 1));
		const last = new Date(
			Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0),
		).getUTCDate();
		return this.at(
			first.getUTCFullYear(),
			first.getUTCMonth() + 1,
			Math.min(w.day, last),
			w.hour,
			w.minute,
			w.second,
			w.ms,
		);
	}

	/**
	 * The start of every period a window touches, in order: the first may
	 * begin before the window does.
	 */
	periods(
		window: { from: number; to: number },
		unit: ZoneUnit,
		weekStart: WeekStart,
		limit = 100_000,
	): number[] {
		const out: number[] = [];
		for (
			let at = this.startOf(window.from, unit, weekStart);
			at < window.to;
			at = this.endOf(at, unit, weekStart)
		) {
			out.push(at);
			if (out.length > limit) throw new RangeError(`more than ${limit} periods`);
		}
		return out;
	}

	/** RFC 3339, with the zone's offset at that instant: `2026-09-21T00:00:00+02:00`. */
	iso(at: number): string {
		const offset = this.offset(at);
		const shifted = new Date(at + offset).toISOString();
		const body = shifted.slice(0, 19) + (at % 1000 === 0 ? "" : shifted.slice(19, 23));
		if (offset === 0) return `${body}Z`;
		const sign = offset < 0 ? "-" : "+";
		const minutes = Math.abs(offset) / 60_000;
		const hh = String(Math.floor(minutes / 60)).padStart(2, "0");
		const mm = String(minutes % 60).padStart(2, "0");
		return `${body}${sign}${hh}:${mm}`;
	}
}

export const UTC = Zone.of("UTC");

/** Whether a name is a time zone this runtime, and so this API, knows. */
export function knownZone(name: string): boolean {
	try {
		Zone.of(name).offset(0);
		return true;
	} catch {
		zones.delete(name);
		return false;
	}
}
