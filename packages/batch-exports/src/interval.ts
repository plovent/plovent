/**
 * A batch export's intervals, as PostHog's schedule and runs cut them
 * (`products/batch_exports/backend/service.py`, `_get_schedule_spec`;
 * `temporal/batch_exports.py`, `get_data_interval`;
 * `temporal/backfill_batch_export.py`, `backfill_range`; and the model's
 * interval properties, at `6e7cc9f`, MIT):
 * - an hourly or every-N-minutes export runs at each multiple of its
 *   interval since the epoch, as Temporal's interval schedule fires;
 * - a daily one at its `offset_hour` in its time zone, a weekly one on its
 *   `offset_day` (0 Sunday) at that hour, as its calendar schedule fires;
 * - a run's window ends when it was due and starts an interval before, a
 *   day or week counted on its zone's calendar, so a day changing the
 *   clocks is 23 or 25 hours. Windows are half open.
 */

import { Zone } from "@plovent/query";

export const INTERVALS = ["hour", "day", "week", "every 5 minutes", "every 15 minutes"] as const;
export type Interval = (typeof INTERVALS)[number];

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** The interval's nominal length (`interval_time_delta`). */
export function intervalMs(interval: Interval): number {
	switch (interval) {
		case "hour":
			return HOUR_MS;
		case "day":
			return DAY_MS;
		case "week":
			return 7 * DAY_MS;
		case "every 5 minutes":
			return 5 * MINUTE_MS;
		case "every 15 minutes":
			return 15 * MINUTE_MS;
	}
}

/** Whether the interval is a calendar's: cut in the export's time zone. */
const calendar = (interval: Interval) => interval === "day" || interval === "week";

/** A run's window: an interval before its end, on the zone's calendar for days and weeks (`get_data_interval`). */
export function dataInterval(
	interval: Interval,
	end: number,
	timezone = "UTC",
): { start: number; end: number } {
	if (!calendar(interval)) return { start: end - intervalMs(interval), end };
	const zone = Zone.of(timezone);
	return { start: zone.add(end, "day", interval === "day" ? -1 : -7), end };
}

export interface Schedule {
	interval: Interval;
	timezone: string;
	/** Daily and weekly: the hour after local midnight it runs at, 0–23. */
	offsetHour: number;
	/** Weekly: the day it runs on, 0 Sunday to 6 Saturday. */
	offsetDay: number;
	/** Bounds, epoch ms: no run before or after (`start_at`, `end_at`). */
	startAt?: number | null;
	endAt?: number | null;
}

/** The first time the schedule fires after `after` (exclusive), or null past its end. */
export function nextRun(schedule: Schedule, after: number): number | null {
	let next: number;
	if (!calendar(schedule.interval)) {
		const step = intervalMs(schedule.interval);
		next = (Math.floor(after / step) + 1) * step;
	} else {
		const zone = Zone.of(schedule.timezone);
		const wall = zone.wall(after);
		// Today's run, at the hour, in the zone; else the next day's (or week's) at that hour.
		let candidate = zone.at(wall.year, wall.month, wall.day, schedule.offsetHour);
		if (schedule.interval === "week") {
			const ahead = (schedule.offsetDay - wall.weekday + 7) % 7;
			candidate = zone.at(wall.year, wall.month, wall.day + ahead, schedule.offsetHour);
		}
		while (candidate <= after) {
			const at = zone.wall(candidate);
			candidate = zone.at(
				at.year,
				at.month,
				at.day + (schedule.interval === "week" ? 7 : 1),
				schedule.offsetHour,
			);
		}
		next = candidate;
	}
	if (schedule.startAt != null && next < schedule.startAt)
		return nextRun(schedule, schedule.startAt - 1);
	if (schedule.endAt != null && next > schedule.endAt) return null;
	return next;
}

/** The schedule's latest run end at or before `until`, or null where there is none. */
export function lastRunEnd(schedule: Schedule, until: number): number | null {
	// Back two of its intervals and a day, past any zone's shift.
	let last: number | null = null;
	for (
		let at = nextRun(schedule, until - 2 * intervalMs(schedule.interval) - DAY_MS);
		at !== null && at <= until;
		at = nextRun(schedule, at)
	) {
		last = at;
	}
	return last;
}

/** Every run's end the schedule has due in `(after, until]`, at most `limit` of them, oldest first. */
export function dueRuns(schedule: Schedule, after: number, until: number, limit: number): number[] {
	const due: number[] = [];
	for (
		let at = nextRun(schedule, after);
		at !== null && at <= until && due.length < limit;
		at = nextRun(schedule, at)
	) {
		due.push(at);
	}
	return due;
}

/**
 * A backfill's windows, oldest first (`backfill_range`): a step each,
 * stepped on the zone's calendar where a zone is given and the step is a
 * day or more; none shorter than a step at the end. With no start, one
 * window from the beginning of time to the end, or to the last whole step
 * before now.
 */
export function* backfillRange(
	startAt: number | null,
	endAt: number | null,
	stepMs: number,
	timezone?: string,
	now: number = Date.now(),
): Generator<[number | null, number]> {
	if (startAt === null) {
		yield [null, endAt ?? now - (now % stepMs)];
		return;
	}
	const zone = timezone && stepMs >= DAY_MS ? Zone.of(timezone) : null;
	let current = startAt;
	while (endAt === null || current < endAt) {
		// Wall-clock hours, as Python adds a timedelta to an aware datetime.
		const currentEnd = zone ? zone.add(current, "hour", stepMs / HOUR_MS) : current + stepMs;
		if (endAt !== null && currentEnd > endAt) break;
		yield [current, currentEnd];
		current = currentEnd;
	}
}

/** The time a run waits past its window's end for rows to settle: Pipelines rolls files every 300 s, then commits. */
export const SETTLE_MS = 15 * MINUTE_MS;
