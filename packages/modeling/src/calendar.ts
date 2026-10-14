/**
 * When a schedule fires, as Temporal computes it (`temporalio/temporal`,
 * `service/worker/scheduler/calendar.go` and `spec.go` at `92aff39`, MIT):
 * the first second after a time whose wall clock in the schedule's zone
 * every field of a calendar matches, or that lies on an interval's grid,
 * whichever comes first. Daylight saving time is Temporal's: a wall time
 * the clocks skip never fires, and an hour they repeat fires as Temporal's
 * walk lands on it — in New York both copies, in Berlin the second only.
 * A calendar's defaults are Temporal's Python SDK's (`ScheduleCalendarSpec`,
 * sdk-python 1.33.0, MIT): second, minute and hour 0, every day, month and
 * weekday, any year. No jitter, start or end time, or exclusion: PostHog's
 * schedules set only jitter, which plovent leaves out.
 *
 * Times are epoch milliseconds; Temporal's resolution is a second.
 */

const HOUR = 3600;

/** The latest year a calendar matches (`maxCalendarYear`). */
const MAX_CALENDAR_YEAR = 2100;

/** An inclusive range of values, every `step`th. */
export interface ScheduleRange {
	readonly start: number;
	readonly end: number;
	readonly step: number;
}

/** A range as the SDK makes one: `end` below `start` is `start`, `step` 0 is 1. */
export function scheduleRange(start: number, end = 0, step = 0): ScheduleRange {
	return { start, end: end < start ? start : end, step: step === 0 ? 1 : step };
}

/** When a time matches: every field's ranges, read in the spec's time zone. Weekday 0 is Sunday. */
export interface ScheduleCalendarSpec {
	readonly second: readonly ScheduleRange[];
	readonly minute: readonly ScheduleRange[];
	readonly hour: readonly ScheduleRange[];
	readonly dayOfMonth: readonly ScheduleRange[];
	readonly month: readonly ScheduleRange[];
	/** Empty matches every year. */
	readonly year: readonly ScheduleRange[];
	readonly dayOfWeek: readonly ScheduleRange[];
	readonly comment: string | null;
}

/** A calendar with the SDK's defaults for every field not given. */
export function scheduleCalendarSpec(fields: Partial<ScheduleCalendarSpec>): ScheduleCalendarSpec {
	return {
		second: [scheduleRange(0)],
		minute: [scheduleRange(0)],
		hour: [scheduleRange(0)],
		dayOfMonth: [scheduleRange(1, 31)],
		month: [scheduleRange(1, 12)],
		year: [],
		dayOfWeek: [scheduleRange(0, 6)],
		comment: null,
		...fields,
	};
}

/** Times `n × every + offset` from the epoch, whatever the time zone. */
export interface ScheduleIntervalSpec {
	readonly everySeconds: number;
	readonly offsetSeconds: number | null;
}

export interface ScheduleSpec {
	readonly calendars: readonly ScheduleCalendarSpec[];
	readonly intervals: readonly ScheduleIntervalSpec[];
	/** IANA; the calendars are read in it. */
	readonly timeZoneName: string;
}

/**
 * The first time after `after` (epoch ms) the spec fires, epoch ms, null
 * when it never does (`GetNextTime`, `rawNextTime`). A time that is no time
 * throws: Go's has none to give, and the walk would never end on one.
 */
export function nextFireTime(spec: ScheduleSpec, after: number): number | null {
	if (!Number.isFinite(after)) throw new RangeError(`not a time: ${after}`);
	// No start time: from a second before the epoch at the earliest.
	const from = Math.floor(Math.max(after, -1000) / 1000);
	const clock = clockOf(spec.timeZoneName);
	let earliest = Infinity;
	for (const calendar of spec.calendars) {
		const next = calendarNext(compile(calendar, clock), from);
		if (next !== null && next < earliest) earliest = next;
	}
	for (const interval of spec.intervals) {
		const next = nextIntervalTime(interval, from);
		if (next < earliest) earliest = next;
	}
	if (earliest === Infinity || new Date(earliest * 1000).getUTCFullYear() > MAX_CALENDAR_YEAR) {
		return null;
	}
	return earliest * 1000;
}

/** The next time on an interval's grid after `from` (seconds), Go's truncating division. */
function nextIntervalTime(interval: ScheduleIntervalSpec, from: number): number {
	const every = Math.max(Math.trunc(interval.everySeconds), 1);
	const phase = Math.max(Math.trunc(interval.offsetSeconds ?? 0), 0);
	return (Math.trunc((from - phase) / every) + 1) * every + phase;
}

interface CompiledCalendar {
	clock: Clock;
	year: (value: number) => boolean;
	month: (value: number) => boolean;
	dayOfMonth: (value: number) => boolean;
	dayOfWeek: (value: number) => boolean;
	hour: (value: number) => boolean;
	minute: (value: number) => boolean;
	second: (value: number) => boolean;
}

function compile(calendar: ScheduleCalendarSpec, clock: Clock): CompiledCalendar {
	const years = values(calendar.year);
	return {
		clock,
		year: (value) => calendar.year.length === 0 || years.has(value),
		month: matcher(calendar.month),
		dayOfMonth: matcher(calendar.dayOfMonth),
		dayOfWeek: matcher(calendar.dayOfWeek),
		hour: matcher(calendar.hour),
		minute: matcher(calendar.minute),
		second: matcher(calendar.second),
	};
}

function values(ranges: readonly ScheduleRange[]): Set<number> {
	const set = new Set<number>();
	for (const range of ranges) {
		const step = range.step === 0 ? 1 : range.step;
		const end = range.end < range.start ? range.start : range.end;
		for (let value = range.start; value <= end; value += step) set.add(value);
	}
	return set;
}

function matcher(ranges: readonly ScheduleRange[]): (value: number) => boolean {
	const set = values(ranges);
	return (value) => set.has(value);
}

const isLeapYear = (y: number): boolean => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);

/** Days in month `m` (1–12) of year `y`; Temporal's bit table, which reads 30 past December. */
function daysInMonth(m: number, y: number): number {
	if (m === 2) return isLeapYear(y) ? 29 : 28;
	return 30 + ((0b1010110101010 >> m) & 1);
}

/** The first matching second after `after` (seconds), null past 2100 (`compiledCalendar.next`). */
function calendarNext(cal: CompiledCalendar, after: number): number | null {
	const { clock } = cal;
	const wall = clock.wall(after);
	let y = wall.year;
	let mo = wall.month;
	let d = wall.day;
	let h = wall.hour;
	let m = wall.minute;
	let s = wall.second;
	// In the second copy of an hour the clocks repeat.
	let dstOffset = clock.wall(after - HOUR).hour === h ? HOUR : 0;

	// The first matching time after, so a second on.
	s++;

	outer: for (;;) {
		// Carry what overflowed.
		if (s >= 60) {
			m += 1;
			s = 0;
		}
		if (m >= 60) {
			const prev = clock.date(y, mo, d, h, 0, 0);
			h += 1;
			m = 0;
			const next = clock.date(y, mo, d, h, 0, 0);
			// Two hours on for one: a repeated hour was skipped over, so try it again with an offset.
			if (dstOffset === 0 && next - prev > HOUR) {
				h -= 1;
				dstOffset = HOUR;
			} else {
				dstOffset = 0;
			}
		}
		if (h >= 24) {
			d += 1;
			h = 0;
		}
		if (d > daysInMonth(mo, y)) {
			mo += 1;
			d = 1;
		}
		if (mo > 12) {
			y += 1;
			mo = 1;
		}
		if (y > MAX_CALENDAR_YEAR) break;
		// Match from the year in.
		if (!cal.year(y)) {
			y += 1;
			mo = 1;
			d = 1;
			h = 0;
			m = 0;
			s = 0;
			dstOffset = 0;
			continue;
		}
		while (!cal.month(mo)) {
			mo += 1;
			d = 1;
			h = 0;
			m = 0;
			s = 0;
			dstOffset = 0;
			if (mo > 12) continue outer;
		}
		while (
			!cal.dayOfMonth(d) ||
			!cal.dayOfWeek(clock.wall(clock.date(y, mo, d, h, m, s)).weekday)
		) {
			d += 1;
			h = 0;
			m = 0;
			s = 0;
			dstOffset = 0;
			if (d > daysInMonth(mo, y)) continue outer;
		}
		while (!cal.hour(h)) {
			h += 1;
			m = 0;
			s = 0;
			dstOffset = 0;
			if (h >= 24) continue outer;
		}
		while (!cal.minute(m)) {
			m += 1;
			s = 0;
			if (m >= 60) continue outer;
		}
		while (!cal.second(s)) {
			s += 1;
			if (s >= 60) continue outer;
		}
		const at = clock.date(y, mo, d, h, m, s);
		// A wall time the clocks jumped over reads as another hour.
		if (clock.wall(at).hour !== h) {
			h += 1;
			m = 0;
			s = 0;
			continue;
		}
		return at + dstOffset;
	}
	return null;
}

/** A wall time; `month` 1–12, `weekday` 0 (Sunday) to 6. */
interface Wall {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
	weekday: number;
}

const WEEKDAYS: Readonly<Record<string, number>> = {
	Sun: 0,
	Mon: 1,
	Tue: 2,
	Wed: 3,
	Thu: 4,
	Fri: 5,
	Sat: 6,
};

/** A time zone's wall clock, read from `Intl`, which holds the zone database in a Worker as in Node. */
interface Clock {
	/** The wall time at an instant, epoch seconds (Go's `t.In(zone)`). */
	wall(at: number): Wall;
	/** The instant of a wall time, epoch seconds; fields past their range carry (Go's `time.Date`). */
	date(
		year: number,
		month: number,
		day: number,
		hour: number,
		minute: number,
		second: number,
	): number;
}

const clocks = new Map<string, Clock>();

function clockOf(zone: string): Clock {
	const known = clocks.get(zone);
	if (known) return known;
	// Go's `LoadLocation` reads an empty name as UTC.
	const clock = zone === "UTC" || zone === "" ? utcClock : zonedClock(zone);
	clocks.set(zone, clock);
	return clock;
}

const utcClock: Clock = {
	wall(at) {
		const date = new Date(at * 1000);
		return {
			year: date.getUTCFullYear(),
			month: date.getUTCMonth() + 1,
			day: date.getUTCDate(),
			hour: date.getUTCHours(),
			minute: date.getUTCMinutes(),
			second: date.getUTCSeconds(),
			weekday: date.getUTCDay(),
		};
	},
	date: (year, month, day, hour, minute, second) =>
		Date.UTC(year, month - 1, day, hour, minute, second) / 1000,
};

function zonedClock(zone: string): Clock {
	const format = new Intl.DateTimeFormat("en-US", {
		timeZone: zone,
		hourCycle: "h23",
		year: "numeric",
		month: "numeric",
		day: "numeric",
		hour: "numeric",
		minute: "numeric",
		second: "numeric",
		weekday: "short",
	});
	const wall = (at: number): Wall => {
		const parts: Record<string, string> = {};
		for (const part of format.formatToParts(new Date(at * 1000))) parts[part.type] = part.value;
		return {
			year: Number(parts.year),
			month: Number(parts.month),
			day: Number(parts.day),
			hour: Number(parts.hour),
			minute: Number(parts.minute),
			second: Number(parts.second),
			weekday: WEEKDAYS[parts.weekday ?? ""] ?? 0,
		};
	};
	/** Seconds the wall clock is ahead of UTC at an instant. */
	const offset = (at: number): number => {
		const w = wall(at);
		return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) / 1000 - at;
	};
	return {
		wall,
		// Go reads the offset at the wall time taken as UTC, then, where the
		// instant that gives falls outside that offset's span, the offset at
		// that instant: which comes to the offset at `local - offset(local)`.
		date(year, month, day, hour, minute, second) {
			const local = Date.UTC(year, month - 1, day, hour, minute, second) / 1000;
			return local - offset(local - offset(local));
		},
	};
}
