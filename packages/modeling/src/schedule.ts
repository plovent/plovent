/**
 * When a tier fires, as PostHog's data modeling spreads its schedules
 * (`products/data_modeling/backend/schedule.py` at `938cae8f0d`, MIT): a
 * phase drawn from a SHA-256 of the graph's id and a salt, so a fleet's
 * runs do not all start at once —
 * - up to an hour, a minute bucket, repeated through each hour;
 * - up to a day, an hour bucket, repeated through each day;
 * - weekly, a weekday and an hour; monthly, a day from 1 to 28 and an hour;
 * - in the project's time zone, the interval in each salt but the weekly
 *   and monthly ones, so one project's tiers do not fire together.
 *
 * A pinned tier fires at times `t ≡ anchor (mod interval)`, `t` counted
 * from Monday 00:00 UTC, in UTC whatever the project's zone: a pin that
 * moves with the clocks is no pin. A monthly one fires on the 30-day grid
 * from the epoch, the one a 30-day source syncs on.
 *
 * PostHog hashes a DAG's id; a Plovent project has one graph, so this
 * hashes the project's. Its jitter is left out: Plovent's tiers start at
 * the time itself (`calendar.ts` says when that is).
 */

import { createHash } from "node:crypto";
import {
	nextFireTime,
	type ScheduleCalendarSpec,
	type ScheduleRange,
	type ScheduleSpec,
	scheduleCalendarSpec,
	scheduleRange,
} from "./calendar.ts";
import { pythonFloorDiv, pythonMod, ZERO_DIVISION } from "./python.ts";
import { MINUTES_PER_DAY, type Tier } from "./tiers.ts";

/** A whole number from the SHA-256 of `{entityId}-{salt}`: its first 64 bits (`_deterministic_int`). */
export function deterministicInt(entityId: string, salt: string): bigint {
	const digest = createHash("sha256").update(`${entityId}-${salt}`).digest("hex");
	return BigInt(`0x${digest.slice(0, 16)}`);
}

/** `deterministicInt % modulus`, which Python takes of an integer that can pass 2^53. */
function bucketOf(entityId: string, salt: string, modulus: number): number {
	if (modulus === 0) throw new RangeError(ZERO_DIVISION);
	return Number(deterministicInt(entityId, salt) % BigInt(modulus));
}

const point = (value: number): ScheduleRange => scheduleRange(value, value);
const pad = (value: number): string => String(value).padStart(2, "0");

/** Up to an hour: one minute of each window, through every hour. */
function shortIntervalSpec(
	entityId: string,
	intervalSeconds: number,
	timezone: string,
): ScheduleSpec {
	const intervalMins = Math.floor(intervalSeconds / 60);
	const windows = pythonFloorDiv(60, intervalMins);
	// The interval is in the salt: shared, a coarser tier's minutes would be a
	// subset of every finer one's, and all of a project's tiers would fire together.
	const baseMin = bucketOf(entityId, `minute-${intervalMins}`, intervalMins);
	const mins = Array.from({ length: windows }, (_, i) => (baseMin + i * intervalMins) % 60);
	return {
		calendars: [
			scheduleCalendarSpec({
				comment: `Every ${baseMin}th minute in the ${intervalMins}min interval window (bucketed)`,
				hour: [scheduleRange(0, 23)],
				minute: mins.map(point),
			}),
		],
		intervals: [],
		timeZoneName: timezone,
	};
}

/** Up to a day: one hour of each window, through every day. */
function mediumIntervalSpec(
	entityId: string,
	intervalSeconds: number,
	timezone: string,
): ScheduleSpec {
	const intervalHours = Math.floor(intervalSeconds / 3600);
	const windows = pythonFloorDiv(24, intervalHours);
	// The interval in the salt keeps a project's tiers apart, and apart from the weekly and monthly "hour".
	const baseHour = bucketOf(entityId, `hour-${intervalHours}`, intervalHours);
	const hours = Array.from({ length: windows }, (_, i) => (baseHour + i * intervalHours) % 24);
	return {
		calendars: [
			scheduleCalendarSpec({
				comment: `Every ${baseHour}th hour in the ${intervalHours} interval window (bucketed)`,
				hour: hours.map(point),
			}),
		],
		intervals: [],
		timeZoneName: timezone,
	};
}

/** Weekly: a weekday, 0 being Sunday, and an hour. */
function weeklySpec(entityId: string, timezone: string): ScheduleSpec {
	return {
		calendars: [
			scheduleCalendarSpec({
				comment: "Weekly (load-spread)",
				dayOfWeek: [point(bucketOf(entityId, "day", 7))],
				hour: [point(bucketOf(entityId, "hour", 24))],
			}),
		],
		intervals: [],
		timeZoneName: timezone,
	};
}

/** Monthly: a day from 1 to 28, which every month has, and an hour. */
function monthlySpec(entityId: string, timezone: string): ScheduleSpec {
	return {
		calendars: [
			scheduleCalendarSpec({
				comment: "Monthly (load-spread)",
				dayOfMonth: [point(bucketOf(entityId, "day", 28) + 1)],
				hour: [point(bucketOf(entityId, "hour", 24))],
			}),
		],
		intervals: [],
		timeZoneName: timezone,
	};
}

/**
 * A pinned phase: times `t ≡ anchor (mod interval)` from Monday 00:00 UTC,
 * always in UTC. Below a week only the anchor's time of day matters, since
 * every such bucket divides the day; weekly reads its day; monthly its time
 * of day, on the epoch's 30-day grid, as no day of the month holds a 30-day
 * cycle. Nothing here depends on the project: a pinned tier's phase is its
 * anchor.
 */
function anchoredSpec(intervalSeconds: number, anchorMinutes: number): ScheduleSpec {
	const timeOfDay = pythonMod(anchorMinutes, MINUTES_PER_DAY);
	const anchorHour = Math.floor(timeOfDay / 60);
	const anchorMin = timeOfDay % 60;
	const totalHours = intervalSeconds / 3600;

	if (totalHours <= 1) {
		const intervalMins = Math.floor(intervalSeconds / 60);
		const baseMin = pythonMod(timeOfDay, intervalMins);
		const mins = Array.from(
			{ length: pythonFloorDiv(60, intervalMins) },
			(_, i) => (baseMin + i * intervalMins) % 60,
		).sort((a, b) => a - b);
		return utc(
			scheduleCalendarSpec({
				comment: `Anchored: every ${intervalMins}min at minute phase ${baseMin}`,
				hour: [scheduleRange(0, 23)],
				minute: mins.map(point),
			}),
		);
	}
	if (totalHours <= 24) {
		const intervalHours = Math.trunc(totalHours);
		const baseHour = anchorHour % intervalHours;
		const hours = Array.from(
			{ length: pythonFloorDiv(24, intervalHours) },
			(_, i) => (baseHour + i * intervalHours) % 24,
		).sort((a, b) => a - b);
		return utc(
			scheduleCalendarSpec({
				comment: `Anchored: every ${intervalHours}hr at ${pad(baseHour)}:${pad(anchorMin)}`,
				hour: hours.map(point),
				minute: [point(anchorMin)],
			}),
		);
	}
	if (totalHours <= 168) {
		// The anchor counts days from Monday; a calendar's weekday 0 is Sunday.
		const dayOfWeek = pythonMod(Math.floor(anchorMinutes / MINUTES_PER_DAY) + 1, 7);
		return utc(
			scheduleCalendarSpec({
				comment: `Anchored: weekly at day ${dayOfWeek} ${pad(anchorHour)}:${pad(anchorMin)}`,
				dayOfWeek: [point(dayOfWeek)],
				hour: [point(anchorHour)],
				minute: [point(anchorMin)],
			}),
		);
	}
	// Months are 28 to 31 days, so no day of the month holds a 30-day cycle. A
	// 30-day source syncs on days where days since the epoch % 30 is 0; sharing
	// that grid is what lets a pinned view read the sync it was pinned for.
	return {
		calendars: [],
		intervals: [{ everySeconds: intervalSeconds, offsetSeconds: timeOfDay * 60 }],
		timeZoneName: "UTC",
	};
}

const utc = (calendar: ScheduleCalendarSpec): ScheduleSpec => ({
	calendars: [calendar],
	intervals: [],
	timeZoneName: "UTC",
});

/**
 * A tier's schedule (`build_schedule_spec`): spread by the project's id in
 * its time zone, or pinned by an anchor in UTC.
 */
export function buildScheduleSpec(
	projectId: string,
	intervalSeconds: number,
	timezone = "UTC",
	anchorMinutes: number | null = null,
): ScheduleSpec {
	if (anchorMinutes !== null) return anchoredSpec(intervalSeconds, anchorMinutes);
	const totalHours = intervalSeconds / 3600;
	if (totalHours <= 1) return shortIntervalSpec(projectId, intervalSeconds, timezone);
	if (totalHours <= 24) return mediumIntervalSpec(projectId, intervalSeconds, timezone);
	if (totalHours <= 168) return weeklySpec(projectId, timezone);
	return monthlySpec(projectId, timezone);
}

/** When a project's tier next fires after `after`, epoch ms; null when it never does. */
export function nextTierFireTime(
	projectId: string,
	t: Tier,
	timezone: string,
	after: number,
): number | null {
	return nextFireTime(
		buildScheduleSpec(projectId, t.intervalSeconds, timezone, t.anchorMinutes),
		after,
	);
}
