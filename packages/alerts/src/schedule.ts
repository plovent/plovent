/**
 * When an alert is checked next, as PostHog schedules it
 * (`products/alerts_platform/backend/facade/scheduling.py`,
 * `posthog/scheduling/jitter.py`, `posthog/tasks/alerts/schedule_restriction.py`
 * and the schedule half of `posthog/tasks/alerts/utils.py`, at `019dfc5109`,
 * which spread checks over a window after each interval in `39d86ba8e4`), in
 * the project's time zone:
 * - real time keeps the phase of its first check, every 2 minutes, skipping
 *   the ones missed;
 * - every 15 minutes and hourly run once a local quarter hour or hour, at
 *   the alert's own offset after it: 1 to 3 minutes, and 2 to 13;
 * - daily in the 01:00 hour local tomorrow, weekly in the 03:00 hour next
 *   Monday, monthly in the 04:00 hour on the 1st, each 2 to 59 minutes in at
 *   the alert's own offset;
 * - the offset is the alert id's CRC-32 spread over its window, in whole
 *   minutes, the same at every check, so alerts sharing a cadence do not all
 *   read at its boundary;
 * - a start time (`HH:MM`, local) anchors any of them instead, unspread;
 * - quiet hours (local `[start, end)` windows) move a due time to their
 *   first free minute, then on by the alert's offset where that is free too,
 *   and weekends can be skipped.
 * Times are epoch ms.
 */

import { AlertConfigError } from "./errors.ts";
import { pythonInt, pythonRepr } from "./python.ts";
import { type AlertCalculationInterval, isAlertCalculationInterval } from "./types.ts";
import { knownZone, type WallTime, Zone } from "@plovent/query";

/** The wall time at an instant in a zone, `@plovent/query`'s rules. */
const wallTime = (at: number, timezone: string): WallTime => Zone.of(timezone).wall(at);

/**
 * The instant of a wall time in a zone, as pytz localizes one: one that
 * happens twice is the first, one the clocks skip moves forward by the gap.
 */
const instantOf = (
	timezone: string,
	year: number,
	month: number,
	day: number,
	hour = 0,
	minute = 0,
	second = 0,
	ms = 0,
): number => Zone.of(timezone).at(year, month, day, hour, minute, second, ms);

export const REAL_TIME_CADENCE_MINUTES = 2;
export const EVERY_15_MINUTES_CADENCE_MINUTES = 15;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const SUB_DAILY_CADENCE_MINUTES = {
	real_time: REAL_TIME_CADENCE_MINUTES,
	every_15_minutes: EVERY_15_MINUTES_CADENCE_MINUTES,
	hourly: 60,
} as const;

// --- Spreading checks: each alert's offset after its interval's boundary. ---

/** The CRC-32 lookup table, IEEE 802.3's reflected polynomial: zlib's. */
const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});

/** zlib's `crc32` of a text's UTF-8 bytes: stable across restarts, where a salted hash is not. */
export function crc32(text: string): number {
	let crc = 0xffffffff;
	for (const byte of new TextEncoder().encode(text)) {
		crc = (CRC32_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

/**
 * An offset in `[floor, floor + window)`, to the second, that depends only
 * on `key` (PostHog's `deterministic_offset`). Milliseconds in and out.
 */
export function deterministicOffset(key: string, windowMs: number, floorMs = 0): number {
	const windowSeconds = Math.trunc(windowMs / 1000);
	if (windowSeconds < 1) return floorMs;
	return floorMs + (crc32(key) % windowSeconds) * 1000;
}

/**
 * The window after each interval's boundary an alert's check runs in: its
 * earliest offset, which gives ingestion time to deliver the interval that
 * just closed, and its width. Real time has none: it runs every two minutes.
 */
const CHECK_WINDOWS: Partial<Record<AlertCalculationInterval, [earliest: number, width: number]>> =
	{
		every_15_minutes: [1 * MINUTE_MS, 3 * MINUTE_MS],
		hourly: [2 * MINUTE_MS, 12 * MINUTE_MS],
		daily: [2 * MINUTE_MS, 58 * MINUTE_MS],
		weekly: [2 * MINUTE_MS, 58 * MINUTE_MS],
		monthly: [2 * MINUTE_MS, 58 * MINUTE_MS],
	};

/**
 * How long after each interval's boundary this alert's check runs
 * (`alert_check_offset`): the same at every check, and alerts sharing an
 * interval spread evenly over its window, so they do not all ask at the
 * boundary. Whole minutes, as due checks are collected once a minute.
 */
export function alertCheckOffset(interval: AlertCalculationInterval, alertId: string): number {
	const window = CHECK_WINDOWS[interval];
	if (window === undefined) return 0;
	const [earliest, width] = window;
	const offset = deterministicOffset(alertId, width, earliest);
	return Math.floor(offset / MINUTE_MS) * MINUTE_MS;
}

/**
 * The instant a local period that holds `at` starts, `periodMinutes` long
 * (`_local_period_start`): found on the local wall clock, so a half-hour
 * change (Australia/Lord_Howe) keeps its hours on the wall's. A start the
 * clocks repeat is the occurrence `at` is in; one they skip moves forward by
 * the gap.
 */
function localPeriodStart(at: number, timezone: string, periodMinutes: number): number {
	const zone = Zone.of(timezone);
	const local = zone.wall(at);
	const minute = local.minute - (local.minute % periodMinutes);
	const wall = Date.UTC(local.year, local.month - 1, local.day, local.hour, minute);
	// At the instant's own offset, where that offset still holds at the start.
	const own = wall - zone.offset(at);
	if (zone.offset(own) === zone.offset(at)) return own;
	return zone.at(local.year, local.month, local.day, local.hour, minute);
}

/**
 * The first start of a local period later than `after`
 * (`_next_local_period_start`). A change of the clocks can make a local
 * period shorter than its length — Lord Howe's 30-minute change leaves an
 * hour of 30 minutes — so the probe steps at most 15 minutes, which no local
 * period is shorter than.
 */
function nextLocalPeriodStart(after: number, timezone: string, periodMinutes: number): number {
	const step = Math.min(periodMinutes, 15) * MINUTE_MS;
	let probe = after + step;
	let start = localPeriodStart(probe, timezone, periodMinutes);
	while (start <= after) {
		probe += step;
		start = localPeriodStart(probe, timezone, periodMinutes);
	}
	return start;
}

/** The interval as the schedule takes it; none, or one it does not know, refused. */
export function toCalendarInterval(value: string | null | undefined): AlertCalculationInterval {
	if (value == null) throw new AlertConfigError("Unhandled alert calculation interval: None");
	if (!isAlertCalculationInterval(value)) {
		throw new AlertConfigError(`Unhandled alert calculation interval: ${pythonRepr(value)}`);
	}
	return value;
}

/** The order due alerts are taken in: cheaper, more time-sensitive cadences first. */
export const CALCULATION_INTERVAL_ORDER: Record<AlertCalculationInterval, number> = {
	real_time: 0,
	every_15_minutes: 1,
	hourly: 2,
	daily: 3,
	weekly: 4,
	monthly: 4,
};

export function calculationIntervalToOrder(interval: string | null | undefined): number {
	if (interval == null) throw new AlertConfigError("Invalid alert calculation interval: None");
	if (!isAlertCalculationInterval(interval)) {
		throw new AlertConfigError(`Unhandled alert calculation interval: ${pythonRepr(interval)}`);
	}
	return CALCULATION_INTERVAL_ORDER[interval];
}

/** Whether it is Saturday or Sunday in the zone. */
export function isWeekend(now: number, timezone: string): boolean {
	const { weekday } = wallTime(now, timezone);
	return weekday === 0 || weekday === 6;
}

/** A wall time to the minute. */
interface Wall {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
}

const instantOfWall = (timezone: string, wall: Wall) =>
	instantOf(timezone, wall.year, wall.month, wall.day, wall.hour, wall.minute);

/** A wall time some days on, the calendar's way. */
function addDays(wall: Wall, days: number): Wall {
	const date = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + days));
	return {
		...wall,
		year: date.getUTCFullYear(),
		month: date.getUTCMonth() + 1,
		day: date.getUTCDate(),
	};
}

/** A wall time some months on, the day kept within the month, as `relativedelta` keeps it. */
function addMonths(wall: Wall, months: number): Wall {
	const first = new Date(Date.UTC(wall.year, wall.month - 1 + months, 1));
	const year = first.getUTCFullYear();
	const month = first.getUTCMonth() + 1;
	const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
	return { ...wall, year, month, day: Math.min(wall.day, lastDay) };
}

/** Python's `weekday()`: Monday 0 to Sunday 6. */
const mondayFirst = (weekday: number) => (weekday + 6) % 7;

export interface CalendarCheckInput {
	now: number;
	timezone: string;
	/** When this check was due; null before the first. */
	nextCheckAt: number | null;
	/** The alert's id: what its offset after each interval's boundary is drawn from. */
	alertId: string;
	/** Local `HH:MM` that anchors the checks. */
	scheduleStartTime?: string | null;
}

/**
 * The next check's nominal instant, before quiet hours
 * (`next_calendar_check_time`). A wall time that never happens moves
 * forward by the gap; one that happens twice is the first.
 */
export function nextCalendarCheckTime(
	interval: AlertCalculationInterval,
	input: CalendarCheckInput,
): number {
	const { now, timezone, nextCheckAt } = input;
	const local = wallTime(now, timezone);
	if (input.scheduleStartTime != null) {
		return nextCheckForStartTime(interval, input, input.scheduleStartTime);
	}
	switch (interval) {
		case "real_time": {
			const step = REAL_TIME_CADENCE_MINUTES * MINUTE_MS;
			let candidate = (nextCheckAt ?? now) + step;
			if (candidate <= now) candidate += step * (Math.floor((now - candidate) / step) + 1);
			return candidate;
		}
		case "every_15_minutes":
		case "hourly": {
			// The alert's offset into the first local interval after the check before, which
			// also moves an alert off the minute it was made at.
			const cadence = SUB_DAILY_CADENCE_MINUTES[interval];
			const offset = alertCheckOffset(interval, input.alertId);
			let candidate = nextLocalPeriodStart(nextCheckAt ?? now, timezone, cadence) + offset;
			if (candidate <= now) {
				candidate = nextLocalPeriodStart(now - offset, timezone, cadence) + offset;
			}
			return candidate;
		}
		case "daily":
			return calendarAnchor(timezone, local, 1, 1, alertCheckOffset(interval, input.alertId));
		case "weekly":
			return calendarAnchor(
				timezone,
				local,
				7 - mondayFirst(local.weekday),
				3,
				alertCheckOffset(interval, input.alertId),
			);
		case "monthly":
			return instantOf(
				timezone,
				local.year,
				local.month + 1,
				1,
				4,
				alertCheckOffset(interval, input.alertId) / MINUTE_MS,
			);
		default:
			throw new AlertConfigError(
				`Unhandled alert calculation interval: ${pythonRepr(String(interval))}`,
			);
	}
}

/** That many days on from today, at that hour and the alert's offset into it (`_calendar_anchor_utc`). */
function calendarAnchor(
	timezone: string,
	local: WallTime,
	days: number,
	hour: number,
	offset: number,
): number {
	return instantOf(timezone, local.year, local.month, local.day + days, hour, offset / MINUTE_MS);
}

function nextCheckForStartTime(
	interval: AlertCalculationInterval,
	input: CalendarCheckInput,
	startTime: string,
): number {
	const { now, timezone, nextCheckAt } = input;
	const start = parseHhmm(startTime);
	const local = wallTime(now, timezone);
	const startWall: Wall = {
		year: local.year,
		month: local.month,
		day: local.day,
		hour: Math.floor(start / 60),
		minute: start % 60,
	};
	switch (interval) {
		case "real_time":
		case "every_15_minutes":
		case "hourly": {
			// The cadence's grid from today's start time: the first slot after
			// now, and at least a cadence after the check that was due.
			const step = SUB_DAILY_CADENCE_MINUTES[interval] * MINUTE_MS;
			let at = instantOfWall(timezone, startWall);
			const earliest = Math.max(nextCheckAt === null ? now : nextCheckAt + step, now);
			if (nextCheckAt !== null || at <= now) at += Math.ceil((earliest - at) / step) * step;
			if (at <= now) at += step;
			return at;
		}
		case "daily":
			return nextCalendarStart(startWall, (wall) => addDays(wall, 1), input);
		case "weekly":
			return nextCalendarStart(
				addDays(startWall, (7 - mondayFirst(local.weekday)) % 7),
				(wall) => addDays(wall, 7),
				input,
			);
		case "monthly":
			return nextCalendarStart({ ...startWall, day: 1 }, (wall) => addMonths(wall, 1), input);
		default:
			throw new AlertConfigError(
				`Unhandled alert calculation interval: ${pythonRepr(String(interval))}`,
			);
	}
}

/**
 * The first anchor after now, and not before a period after the anchor the
 * due check belonged to. The due time is not always an anchor — enabling an
 * alert or changing it sets it to now, and a skipped wall time shifts it —
 * so the period is added to its day's anchor, not to it, which would skip a
 * period.
 */
function nextCalendarStart(
	first: Wall,
	next: (wall: Wall) => Wall,
	input: CalendarCheckInput,
): number {
	const { now, timezone, nextCheckAt } = input;
	let earliest = now;
	if (nextCheckAt !== null) {
		const due = wallTime(nextCheckAt, timezone);
		const previousAnchor: Wall = { ...first, year: due.year, month: due.month, day: due.day };
		earliest = Math.max(earliest, instantOfWall(timezone, next(previousAnchor)));
	}
	let candidate = first;
	let at = instantOfWall(timezone, candidate);
	while (at <= now || at < earliest) {
		candidate = next(candidate);
		at = instantOfWall(timezone, candidate);
	}
	return at;
}

// --- Quiet hours: blocked local time windows. ---

export const MAX_BLOCKED_WINDOWS = 5;
export const MINUTES_PER_DAY = 1440;
/** The shortest a window may be, on the local day's timeline. */
export const MIN_BLOCKED_WINDOW_MINUTES = 30;
/** How many minutes a scan for a free one looks through: fourteen days. */
export const MAX_UNBLOCK_STEPS = MINUTES_PER_DAY * 14;

/** A window's start and end, minutes into the local day, and whether it runs past midnight. */
export type BlockedWindow = readonly [start: number, end: number, overnight: boolean];

/** Quiet hours as stored and answered: `{"blocked_windows": [{"start": "22:00", "end": "07:00"}]}`. */
export interface ScheduleRestriction {
	blocked_windows: { start: string; end: string }[];
}

const hhmm = (minutes: number) =>
	`${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** Minutes into the day of a local `HH:MM`. */
function parseHhmm(value: unknown): number {
	if (typeof value !== "string") throw new AlertConfigError("Time must be a string HH:MM");
	const text = value.trim();
	const parts = text.split(":");
	if (parts.length !== 2) throw new AlertConfigError("Time must be HH:MM (seconds not allowed)");
	const hours = pythonInt(parts[0] ?? "");
	const minutes = pythonInt(parts[1] ?? "");
	if (hours === null || minutes === null) throw new AlertConfigError("Invalid HH:MM");
	if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
		throw new AlertConfigError("Invalid HH:MM");
	}
	return hours * 60 + minutes;
}

/** A start time as stored: `HH:MM`, or null. */
export function validateAndNormalizeScheduleStartTime(raw: unknown): string | null {
	if (raw == null) return null;
	if (typeof raw !== "string")
		throw new AlertConfigError("schedule_start_time must be a HH:MM string");
	return hhmm(parseHhmm(raw));
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Python's `str()` of what a window's start or end was given as. */
const pythonStr = (value: unknown): string => {
	if (typeof value === "string") return value;
	if (typeof value === "boolean") return value ? "True" : "False";
	return typeof value === "number" ? String(value) : JSON.stringify(value);
};

/** Null for what means "off" (`null`, `{}`, no windows); the restriction otherwise, its shape checked. */
export function normalizeScheduleRestrictionValue(raw: unknown): Record<string, unknown> | null {
	if (raw == null) return null;
	if (isObject(raw) && Object.keys(raw).length === 0) return null;
	if (!isObject(raw)) throw new AlertConfigError("schedule_restriction must be an object or null");
	if (Object.keys(raw).some((key) => key !== "blocked_windows")) {
		throw new AlertConfigError("schedule_restriction only supports blocked_windows");
	}
	if (!("blocked_windows" in raw)) {
		throw new AlertConfigError("schedule_restriction must include blocked_windows");
	}
	const windows = raw.blocked_windows;
	if (Array.isArray(windows) && windows.length === 0) return null;
	if (!Array.isArray(windows)) throw new AlertConfigError("blocked_windows must be an array");
	return raw;
}

function parseWindowPair(start: string, end: string): BlockedWindow {
	const from = parseHhmm(start);
	const to = parseHhmm(end);
	if (from === to) throw new AlertConfigError("Start and end must differ for a blocked window");
	return [from, to, from > to];
}

/** The minutes a window blocks in a day. */
function windowSpan([start, end, overnight]: BlockedWindow): number {
	if (!overnight) return end - start;
	if (end === 0) return MINUTES_PER_DAY - start;
	return MINUTES_PER_DAY - start + end;
}

/** The windows as half-open intervals of one day, an overnight one split at midnight. */
function expandWindows(windows: readonly BlockedWindow[]): [number, number][] {
	return windows.flatMap(([start, end, overnight]): [number, number][] => {
		if (!overnight) return [[start, end]];
		if (end === 0) return [[start, MINUTES_PER_DAY]];
		return [
			[start, MINUTES_PER_DAY],
			[0, end],
		];
	});
}

/** Sorted, with overlapping and touching intervals merged. */
function mergeIntervals(intervals: [number, number][]): [number, number][] {
	const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const merged: [number, number][] = [];
	for (const [start, end] of sorted) {
		if (end <= start) continue;
		const last = merged[merged.length - 1];
		if (last === undefined || last[1] < start) merged.push([start, end]);
		else last[1] = Math.max(last[1], end);
	}
	return merged;
}

const coversFullDay = (merged: [number, number][]) =>
	merged.length > 0 && merged[0]?.[0] === 0 && (merged[0]?.[1] ?? 0) >= MINUTES_PER_DAY;

/** Merged intervals back to stored windows: an overnight pair as one window, an end at midnight as `00:00`. */
function encodeWindows(merged: [number, number][]): { start: string; end: string }[] {
	if (merged.length === 2) {
		const [[a1, b1], [a2, b2]] = merged as [[number, number], [number, number]];
		if (a1 === 0 && b2 === MINUTES_PER_DAY && a2 > b1) return [{ start: hhmm(a2), end: hhmm(b1) }];
	}
	return merged.flatMap(([start, end]) => {
		if (start >= end) return [];
		return [
			{ start: hhmm(start), end: end === MINUTES_PER_DAY && start > 0 ? "00:00" : hhmm(end) },
		];
	});
}

/**
 * Quiet hours checked and stored the one way: at most five windows, each at
 * least 30 minutes, overlapping ones merged, and never the whole day. Null
 * for none. Every refusal is an `AlertConfigError`; PostHog's API answers
 * each as "Invalid schedule restriction.".
 */
export function validateAndNormalizeScheduleRestriction(raw: unknown): ScheduleRestriction | null {
	const restriction = normalizeScheduleRestrictionValue(raw);
	if (restriction === null) return null;
	const windows = restriction.blocked_windows;
	if (!Array.isArray(windows)) throw new AlertConfigError("blocked_windows must be an array");
	if (windows.length > MAX_BLOCKED_WINDOWS) {
		throw new AlertConfigError(`At most ${MAX_BLOCKED_WINDOWS} blocked time windows are allowed`);
	}
	const parsed = windows.map((window: unknown, index): BlockedWindow => {
		if (!isObject(window))
			throw new AlertConfigError(`blocked_windows[${index}] must be an object`);
		if (Object.keys(window).some((key) => key !== "start" && key !== "end")) {
			throw new AlertConfigError(`blocked_windows[${index}] only supports start and end`);
		}
		if (window.start == null || window.end == null) {
			throw new AlertConfigError(`blocked_windows[${index}] must have start and end (HH:MM)`);
		}
		const pair = parseWindowPair(pythonStr(window.start), pythonStr(window.end));
		if (windowSpan(pair) < MIN_BLOCKED_WINDOW_MINUTES) {
			throw new AlertConfigError(
				`blocked_windows[${index}] must span at least ${MIN_BLOCKED_WINDOW_MINUTES} minutes ` +
					"(half-open local window [start, end))",
			);
		}
		return pair;
	});
	const merged = mergeIntervals(expandWindows(parsed));
	if (coversFullDay(merged)) {
		throw new AlertConfigError("Leave at least one time in the day when this alert can run");
	}
	const encoded = encodeWindows(merged);
	return encoded.length > 0 ? { blocked_windows: encoded } : null;
}

/** The windows of a stored restriction, or null when it has none. */
export function parseBlockedWindows(
	restriction: ScheduleRestriction | Record<string, unknown> | null | undefined,
): BlockedWindow[] | null {
	if (!restriction || Object.keys(restriction).length === 0) return null;
	const windows = (restriction as { blocked_windows?: unknown }).blocked_windows;
	if (!Array.isArray(windows) || windows.length === 0) return null;
	const parsed = windows.flatMap((window: unknown) =>
		isObject(window) && "start" in window && "end" in window
			? [parseWindowPair(pythonStr(window.start), pythonStr(window.end))]
			: [],
	);
	return parsed.length > 0 ? parsed : null;
}

/** Whether a minute of the local day falls in a window. */
export function isLocalMinuteBlocked(minute: number, windows: readonly BlockedWindow[]): boolean {
	return windows.some(([start, end, overnight]) => {
		if (!overnight) return start <= minute && minute < end;
		if (end === 0) return minute >= start;
		return minute >= start || minute < end;
	});
}

/** Whether an instant falls in the alert's quiet hours, in its project's zone. */
export function isBlockedAt(
	alert: Pick<AlertSchedule, "schedule_restriction" | "timezone">,
	at: number,
): boolean {
	return isBlocked(at, alert.timezone, parseBlockedWindows(alert.schedule_restriction));
}

/** The minute of the local day an instant falls in. */
export function localMinuteOf(at: number, timezone: string): number {
	const local = wallTime(at, timezone);
	return local.hour * 60 + local.minute;
}

export function isBlocked(
	at: number,
	timezone: string,
	windows: readonly BlockedWindow[] | null,
): boolean {
	if (!windows || windows.length === 0) return false;
	return isLocalMinuteBlocked(localMinuteOf(at, timezone), windows);
}

const toSecond = (at: number) => at - (((at % 1000) + 1000) % 1000);
const toMinute = (at: number) => at - (((at % MINUTE_MS) + MINUTE_MS) % MINUTE_MS);

/**
 * The first minute at or after `from` outside every window, looking through
 * at most `maxSteps` minutes; null when none is found. Without windows,
 * `from` itself, to the second.
 */
export function scanNextUnblocked(
	from: number,
	timezone: string,
	windows: readonly BlockedWindow[] | null,
	maxSteps = MAX_UNBLOCK_STEPS,
): number | null {
	if (!windows || windows.length === 0) return toSecond(from);
	let at = toMinute(from);
	for (let step = 0; step < maxSteps; step++) {
		if (!isLocalMinuteBlocked(localMinuteOf(at, timezone), windows)) return at;
		at += MINUTE_MS;
	}
	return null;
}

/** What the schedule reads of an alert. `timezone` is its project's. */
export interface AlertSchedule {
	/** What its checks' offset after each interval's boundary is drawn from. */
	id: string;
	calculation_interval: string | null;
	next_check_at: number | null;
	schedule_start_time: string | null;
	schedule_restriction: ScheduleRestriction | null;
	skip_weekend?: boolean | null;
	timezone: string;
}

/**
 * The first free minute at or after `from` in the alert's quiet hours. When
 * the scan finds none, it tries once more from a day later, then gives up
 * and answers a day after that.
 */
export function nextUnblocked(
	alert: Pick<AlertSchedule, "id" | "schedule_restriction" | "timezone">,
	from: number,
	options: { maxSteps?: number } = {},
): number {
	const windows = parseBlockedWindows(alert.schedule_restriction);
	const maxSteps = options.maxSteps ?? MAX_UNBLOCK_STEPS;
	let start = from;
	for (let attempt = 0; ; attempt++) {
		const found = scanNextUnblocked(start, alert.timezone, windows, maxSteps);
		if (found !== null) return found;
		console.warn("quiet hours left no free minute to check in", {
			alertId: alert.id,
			attempt,
		});
		if (attempt >= 1) {
			console.error("quiet hours left no free minute a day later either: checking a day on", {
				alertId: alert.id,
			});
			return toSecond(start + DAY_MS);
		}
		start += DAY_MS;
	}
}

/**
 * A due time moved out of quiet hours, to the minute; without quiet hours, as
 * it is (`snap_candidate_utc_to_schedule_restriction`). Moved, it lands on a
 * window's end, usually on the hour, where every alert behind that window
 * would check at once: so it goes on by the alert's offset, unless that is
 * quiet too, or the alert keeps a start time.
 */
export function snapToScheduleRestriction(
	alert: Pick<
		AlertSchedule,
		"id" | "calculation_interval" | "schedule_restriction" | "schedule_start_time" | "timezone"
	>,
	candidate: number,
): number {
	const restriction = alert.schedule_restriction;
	if (!restriction || Object.keys(restriction).length === 0) return candidate;
	const normalized = toMinute(candidate);
	const snapped = nextUnblocked(alert, normalized);
	if (snapped === normalized || alert.schedule_start_time != null) return snapped;
	const spread =
		snapped + alertCheckOffset(toCalendarInterval(alert.calculation_interval), alert.id);
	return isBlockedAt(alert, spread) ? snapped : spread;
}

/** When the alert is next due, after a check now (`next_check_time`). */
export function nextCheckTime(alert: AlertSchedule, now: number): number {
	const candidate = nextCalendarCheckTime(toCalendarInterval(alert.calculation_interval), {
		now,
		timezone: alert.timezone,
		nextCheckAt: alert.next_check_at,
		alertId: alert.id,
		scheduleStartTime: alert.schedule_start_time,
	});
	return snapToScheduleRestriction(alert, candidate);
}

/**
 * When the alert is next due after its quiet hours or start time change:
 * counted from now, not from a due time that may itself have been moved by
 * the quiet hours before.
 */
export function nextCheckAtAfterScheduleRestrictionChange(
	alert: AlertSchedule,
	now: number,
): number {
	return nextCheckTime({ ...alert, next_check_at: null }, now);
}

/** The zone an alert's schedule is kept in: the project's, or UTC where it names none the runtime knows. */
export function scheduleZone(name: string | null | undefined): string {
	const zone = name?.trim() || "UTC";
	return knownZone(zone) ? zone : "UTC";
}

/** Whether a check now falls on the alert's skipped weekend. */
export function skipBecauseOfWeekend(alert: AlertSchedule, now: number): boolean {
	if (!alert.skip_weekend) return false;
	return isWeekend(now, alert.timezone);
}
