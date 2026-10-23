/**
 * When a schema syncs, as PostHog schedules it
 * (`products/data_warehouse/backend/logic/data_load/service.py`,
 * `get_sync_schedule`, `to_temporal_schedule`, `get_discover_schemas_schedule`;
 * the frequencies, scheduled full refreshes and their API rules in
 * `products/warehouse_sources/backend/models/external_data_schema.py` and
 * `presentation/views/external_data_schema.py`; at `6e7cc9f`, MIT), and
 * when that schedule fires, as Temporal computes it
 * (`temporalio/temporal`, `service/worker/scheduler/spec.go`, at
 * `92aff39`, MIT).
 *
 * A schema runs every interval, at `offset` past each multiple of the
 * interval since the epoch, and not before `startAt`: its time of day, or
 * when it has none a time PostHog draws from Python's `random.Random`
 * seeded with the schema's id, so Plovent's runs land when PostHog's would.
 * A weekly schema therefore runs on Thursdays, the epoch's weekday, and a
 * monthly one every 30 days from 1970. PostHog also starts a run as the
 * schedule is created, skips a run while one is still going, and pauses
 * the schedule while the schema doesn't sync.
 */

import type { SyncType } from "./types.ts";

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The sync frequencies PostHog's API offers; `never` is refused (`sync_frequency`'s choices). */
export const SYNC_FREQUENCY_CHOICES = [
	"never",
	"5min",
	"15min",
	"30min",
	"1hour",
	"6hour",
	"12hour",
	"24hour",
	"7day",
	"30day",
] as const;

/** Each frequency's interval in seconds; `1min` is read for rows stored before the 5-minute floor. */
const FREQUENCY_SECONDS: Record<string, number> = {
	"1min": MINUTE,
	"5min": 5 * MINUTE,
	"15min": 15 * MINUTE,
	"30min": 30 * MINUTE,
	"1hour": HOUR,
	"6hour": 6 * HOUR,
	"12hour": 12 * HOUR,
	"24hour": 24 * HOUR,
	"7day": 7 * DAY,
	"30day": 30 * DAY,
};

/** The interval a new schema syncs at (`sync_frequency_interval`'s default). */
export const DEFAULT_SYNC_FREQUENCY_SECONDS = 6 * HOUR;

/** A frequency's interval in seconds, null for `never` (`sync_frequency_to_sync_frequency_interval`). */
export function syncFrequencyToSeconds(frequency: string): number | null {
	if (frequency === "never") return null;
	const seconds = FREQUENCY_SECONDS[frequency];
	if (seconds === undefined) throw new Error(`Frequency ${frequency} is not supported`);
	return seconds;
}

/** An interval's frequency (`sync_frequency_interval_to_sync_frequency`). */
export function secondsToSyncFrequency(seconds: number | null): string | null {
	if (seconds === null) return null;
	const frequency = Object.keys(FREQUENCY_SECONDS).find(
		(key) => FREQUENCY_SECONDS[key] === seconds,
	);
	if (frequency === undefined) {
		throw new Error(`Frequency interval ${pythonTimedelta(seconds)} is not supported`);
	}
	return frequency;
}

/** Python's `str(timedelta)`: `[-]D day[s], H:MM:SS[.ffffff]`. */
export function pythonTimedelta(seconds: number): string {
	const micros = Math.round(seconds * 1_000_000);
	const days = Math.floor(micros / (DAY * 1_000_000));
	const rest = micros - days * DAY * 1_000_000;
	const whole = Math.floor(rest / 1_000_000);
	const fraction = rest % 1_000_000;
	const clock = `${Math.floor(whole / HOUR)}:${String(Math.floor(whole / MINUTE) % 60).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}`;
	const prefix = days === 0 ? "" : `${days} day${Math.abs(days) === 1 ? "" : "s"}, `;
	return prefix + clock + (fraction ? `.${String(fraction).padStart(6, "0")}` : "");
}

export const SYNC_FREQUENCY_NEVER_ERROR =
	'"never" is not a sync frequency. To stop syncing this table, set should_sync to false.';

/** A schedule divides its time of day by the interval, so a schema without one can't be scheduled. */
export const NO_SYNC_FREQUENCY_ERROR =
	"This table has no sync frequency, so its sync cannot be scheduled. Set a sync frequency first.";

/**
 * What the API says of a `sync_frequency`, or null when it is one
 * (`sync_frequency`'s choices and `validate_sync_frequency`). Null is
 * allowed; `1min`, below the floor, is no choice.
 */
export function validateSyncFrequency(input: unknown): string | null {
	if (input === null || input === undefined) return null;
	const text =
		typeof input === "boolean"
			? input
				? "True"
				: "False"
			: typeof input === "string" || typeof input === "number"
				? String(input)
				: JSON.stringify(input);
	if (!(SYNC_FREQUENCY_CHOICES as readonly string[]).includes(text)) {
		return `"${text}" is not a valid sync frequency. The fastest sync frequency is 5 minutes.`;
	}
	if (text === "never") return SYNC_FREQUENCY_NEVER_ERROR;
	return null;
}

/** Python's `random.Random`: MT19937, seeded from a string as Python's `seed(version=2)` does. */
export class PythonRandom {
	private readonly state = new Uint32Array(624);
	private index = 624;

	private constructor(key: Uint32Array) {
		const mt = this.state;
		mt[0] = 19_650_218;
		for (let i = 1; i < 624; i++) {
			const previous = mt[i - 1] as number;
			mt[i] = Math.imul(1_812_433_253, previous ^ (previous >>> 30)) + i;
		}
		let i = 1;
		let j = 0;
		for (let k = Math.max(624, key.length); k > 0; k--) {
			const previous = mt[i - 1] as number;
			mt[i] =
				((mt[i] as number) ^ Math.imul(previous ^ (previous >>> 30), 1_664_525)) +
				(key[j] as number) +
				j;
			i++;
			j++;
			if (i >= 624) {
				mt[0] = mt[623] as number;
				i = 1;
			}
			if (j >= key.length) j = 0;
		}
		for (let k = 623; k > 0; k--) {
			const previous = mt[i - 1] as number;
			mt[i] = ((mt[i] as number) ^ Math.imul(previous ^ (previous >>> 30), 1_566_083_941)) - i;
			i++;
			if (i >= 624) {
				mt[0] = mt[623] as number;
				i = 1;
			}
		}
		mt[0] = 0x8000_0000;
	}

	/**
	 * `random.Random(seed)` for a string: the integer of its UTF-8 bytes
	 * followed by their SHA-512, split into 32-bit words from the least
	 * significant.
	 */
	static async fromString(seed: string): Promise<PythonRandom> {
		const encoded = new TextEncoder().encode(seed);
		const digest = new Uint8Array(await crypto.subtle.digest("SHA-512", encoded));
		const bytes = new Uint8Array(encoded.length + digest.length);
		bytes.set(encoded);
		bytes.set(digest, encoded.length);
		let first = 0;
		while (first < bytes.length && bytes[first] === 0) first++;
		const significant = bytes.subarray(first);
		const bits =
			significant.length === 0
				? 0
				: (significant.length - 1) * 8 + (32 - Math.clz32(significant[0] as number));
		const key = new Uint32Array(bits === 0 ? 1 : Math.floor((bits - 1) / 32) + 1);
		for (let word = 0; word < key.length; word++) {
			let value = 0;
			for (let byte = 0; byte < 4; byte++) {
				const at = significant.length - 4 * word - 4 + byte;
				value = value * 256 + (at >= 0 ? (significant[at] as number) : 0);
			}
			key[word] = value;
		}
		return new PythonRandom(key);
	}

	private next(): number {
		const mt = this.state;
		if (this.index >= 624) {
			for (let k = 0; k < 624; k++) {
				const y = ((mt[k] as number) & 0x8000_0000) | ((mt[(k + 1) % 624] as number) & 0x7fff_ffff);
				mt[k] = (mt[(k + 397) % 624] as number) ^ (y >>> 1) ^ (y & 1 ? 0x9908_b0df : 0);
			}
			this.index = 0;
		}
		let y = mt[this.index++] as number;
		y ^= y >>> 11;
		y ^= (y << 7) & 0x9d2c_5680;
		y ^= (y << 15) & 0xefc6_0000;
		y ^= y >>> 18;
		return y >>> 0;
	}

	/** `random()`: 53 random bits in [0, 1). */
	random(): number {
		const a = this.next() >>> 5;
		const b = this.next() >>> 6;
		return (a * 67_108_864 + b) / 9_007_199_254_740_992;
	}

	/** `uniform(a, b)`. */
	uniform(a: number, b: number): number {
		return a + (b - a) * this.random();
	}
}

/** Python's `x // y` and `x % y` of floats, which snap the quotient to the integer `divmod` means. */
function pythonDivmod(x: number, y: number): [number, number] {
	let mod = x % y;
	let div = (x - mod) / y;
	if (mod !== 0 && y < 0 !== mod < 0) {
		mod += y;
		div -= 1;
	}
	let floor = Math.floor(div);
	if (div - floor > 0.5) floor += 1;
	return [floor, mod];
}

/** An hour and minute drawn uniformly below `maxSeconds` (`_jitter_timedelta`). */
export function jitterHourMinute(maxSeconds: number, random: () => number): [number, number] {
	const [hour, withinHour] = pythonDivmod(maxSeconds * random(), HOUR);
	const [minute] = pythonDivmod(withinHour, MINUTE);
	return [hour, minute];
}

/** The window a schema's drawn time falls in, by interval; none above a day (`get_sync_schedule`). */
function jitterWindow(intervalSeconds: number): number | null {
	for (const window of [5 * MINUTE, 30 * MINUTE, HOUR, 6 * HOUR, 12 * HOUR, DAY]) {
		if (intervalSeconds <= window) return window;
	}
	return null;
}

/**
 * The time of day PostHog gives a schema without one, so schemas of one
 * interval don't all sync at once: drawn below a window that grows with
 * the interval, from `random.Random(str(schema.id))`; midnight for weekly
 * and monthly schemas.
 */
export async function jitterTimeOfDay(
	schemaId: string,
	intervalSeconds: number,
): Promise<[number, number]> {
	const window = jitterWindow(intervalSeconds);
	if (window === null) return [0, 0];
	const random = await PythonRandom.fromString(schemaId);
	return jitterHourMinute(window, () => random.random());
}

/** A Temporal interval schedule, in seconds and epoch milliseconds. */
export interface SyncSchedule {
	everySeconds: number;
	/** Past each multiple of `every` since the epoch; less than `every`. */
	offsetSeconds: number;
	/** No run before this; null for none. */
	startAt: number | null;
}

/**
 * The schedule for a run every `intervalSeconds` at `hour:minute`
 * (`to_temporal_schedule`): offset by the time of day modulo the interval,
 * and starting today at that time, so no run comes before it.
 */
export function scheduleSpec(
	intervalSeconds: number,
	hour: number,
	minute: number,
	now: number,
): SyncSchedule {
	const offset = ((hour * 60 + minute) * MINUTE) % intervalSeconds;
	const today = Math.floor(now / (DAY * 1000)) * DAY * 1000;
	return {
		everySeconds: intervalSeconds,
		offsetSeconds: offset,
		startAt: today + (hour * HOUR + minute * MINUTE) * 1000,
	};
}

/**
 * A schema's schedule (`get_sync_schedule`): its `sync_time_of_day`
 * (`HH:MM:SS`, UTC; seconds ignored) if set, else its drawn time.
 */
export async function syncSchedule(
	schemaId: string,
	intervalSeconds: number,
	syncTimeOfDay: string | null,
	now: number,
): Promise<SyncSchedule> {
	if (syncTimeOfDay !== null) {
		const match = /^(\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(syncTimeOfDay);
		const [hour, minute, second] = (match ?? []).slice(1).map(Number);
		if (!match || (hour as number) > 23 || (minute as number) > 59 || (second as number) > 61) {
			throw new Error(`time data '${syncTimeOfDay}' does not match format '%H:%M:%S'`);
		}
		return scheduleSpec(intervalSeconds, hour as number, minute as number, now);
	}
	const [hour, minute] = await jitterTimeOfDay(schemaId, intervalSeconds);
	return scheduleSpec(intervalSeconds, hour, minute, now);
}

/** How often a source's tables are discovered again (`DISCOVER_SCHEMAS_INTERVAL`). */
export const DISCOVER_SCHEMAS_INTERVAL_SECONDS = 6 * HOUR;

/** A source's discovery schedule: every six hours, at a time drawn from its id, from now on (`get_discover_schemas_schedule`). */
export async function discoverySchedule(sourceId: string): Promise<SyncSchedule> {
	const random = await PythonRandom.fromString(sourceId);
	const [hour, minute] = jitterHourMinute(DISCOVER_SCHEMAS_INTERVAL_SECONDS, () => random.random());
	return {
		everySeconds: DISCOVER_SCHEMAS_INTERVAL_SECONDS,
		offsetSeconds: (hour * 60 + minute) * MINUTE,
		startAt: null,
	};
}

/**
 * When the schedule next fires after `after` (exclusive), epoch ms, as
 * Temporal's `GetNextTime` computes it: from a second before `startAt` at
 * the earliest, the next whole second of the form
 * `n × every + offset` since the epoch.
 */
export function nextRunAfter(schedule: SyncSchedule, after: number): number {
	const from = Math.max(after, (schedule.startAt ?? 0) - 1000);
	const ts = Math.floor(from / 1000);
	const interval = Math.max(Math.floor(schedule.everySeconds), 1);
	const phase = Math.max(Math.floor(schedule.offsetSeconds), 0);
	return ((Math.trunc((ts - phase) / interval) + 1) * interval + phase) * 1000;
}

/** The schedule's next `count` runs after `after`, as a schedule's `next_action_times` lists them. */
export function nextRuns(schedule: SyncSchedule, after: number, count: number): number[] {
	const runs: number[] = [];
	for (let at = after; runs.length < count;) {
		at = nextRunAfter(schedule, at);
		runs.push(at);
	}
	return runs;
}

/** A time of day, `HH:MM[:SS[.ffffff]]` as DRF's `TimeField` reads it, in ms after midnight. */
function timeOfDayMs(text: string): number {
	const match = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:[.,](\d{1,6}))?)?$/.exec(text);
	const [hour, minute, second] = (match ?? []).slice(1, 4).map((part) => Number(part ?? 0));
	if (!match || (hour as number) > 23 || (minute as number) > 59 || (second as number) > 59) {
		throw new Error(`Time has wrong format: ${text}`);
	}
	const micros = Number((match[4] ?? "").padEnd(6, "0"));
	return (
		(((hour as number) * 60 + (minute as number)) * 60 + (second as number)) * 1000 + micros / 1000
	);
}

/** The sync types a scheduled full refresh applies to: those that only ever add to the table. */
export const SCHEDULED_FULL_REFRESH_SYNC_TYPES: readonly SyncType[] = [
	"incremental",
	"append",
	"xmin",
];
export const MAX_FULL_REFRESH_INTERVAL_DAYS = 90;
/** How early a sync may take a due refresh: the wipe that restarts the clock lands just after its tick. */
const SCHEDULED_FULL_REFRESH_MAX_SLACK_MS = HOUR * 1000;

export const SCHEDULED_FULL_REFRESH_SYNC_TYPE_ERROR =
	"Scheduled full refreshes are only available for incremental, append only, and xmin syncs. Change the sync method first.";

export function scheduledFullRefreshTooShortError(days: number): string {
	return `A full refresh runs on a scheduled sync, so the interval must be at least ${days} days. Choose a longer interval, or sync more often.`;
}

/**
 * When the next scheduled full refresh is due, from `now`
 * (`restart_full_refresh_clock`): an interval on, or, with a time of day,
 * an interval after the slot of that time the refresh served, counting a
 * slot less than an hour away as served, so the time doesn't drift.
 */
export function restartFullRefreshClock(
	intervalDays: number | null,
	timeOfDay: string | null,
	now: number,
): number | null {
	if (intervalDays === null) return null;
	const interval = intervalDays * DAY * 1000;
	if (timeOfDay === null) return now + interval;
	const served = now + SCHEDULED_FULL_REFRESH_MAX_SLACK_MS;
	let anchor = Math.floor(served / (DAY * 1000)) * DAY * 1000 + timeOfDayMs(timeOfDay);
	if (anchor > served) anchor -= DAY * 1000;
	return anchor + interval;
}

export interface FullRefreshState {
	syncType: SyncType | null;
	fullRefreshIntervalDays: number | null;
	/** Epoch ms. */
	nextFullRefreshAt: number | null;
	syncFrequencySeconds: number | null;
}

/**
 * Whether this sync is the scheduled full refresh (`scheduled_full_refresh_due`):
 * from an hour before it is due, or half the sync interval if shorter, so
 * the sync nearest the due time takes it.
 */
export function scheduledFullRefreshDue(state: FullRefreshState, now: number): boolean {
	if (
		state.fullRefreshIntervalDays === null ||
		state.nextFullRefreshAt === null ||
		!state.syncType ||
		!SCHEDULED_FULL_REFRESH_SYNC_TYPES.includes(state.syncType)
	) {
		return false;
	}
	let slack = SCHEDULED_FULL_REFRESH_MAX_SLACK_MS;
	if (state.syncFrequencySeconds !== null)
		slack = Math.min(slack, (state.syncFrequencySeconds * 1000) / 2);
	return now >= state.nextFullRefreshAt - slack;
}

export interface FullRefreshUpdate {
	/** The sync type after this update. */
	syncType: SyncType | null;
	/** The schema's settings before it, but for a sync frequency this update changes. */
	current: {
		fullRefreshIntervalDays: number | null;
		fullRefreshTimeOfDay: string | null;
		nextFullRefreshAt: number | null;
		syncFrequencySeconds: number | null;
	};
	/** What the update sends; a key it leaves out is undefined. */
	requested: { fullRefreshIntervalDays?: number | null; fullRefreshTimeOfDay?: string | null };
	syncFrequencyChanged: boolean;
	now: number;
}

export type FullRefreshOutcome =
	| { ok: false; field: "full_refresh_interval_days"; message: string }
	| {
			ok: true;
			fullRefreshIntervalDays: number | null;
			fullRefreshTimeOfDay: string | null;
			nextFullRefreshAt: number | null;
	  };

/**
 * A schema update's scheduled full refresh (`ExternalDataSchemaSerializer.update`):
 * refused on a sync type that rereads anyway, or when shorter than the sync
 * interval; turned off by a switch to such a type; a time of day kept only
 * with an interval; and the clock restarted only when either changes, as
 * the settings are sent again with every save.
 */
export function updateFullRefresh(update: FullRefreshUpdate): FullRefreshOutcome {
	const { current, requested } = update;
	let days =
		requested.fullRefreshIntervalDays === undefined
			? current.fullRefreshIntervalDays
			: requested.fullRefreshIntervalDays;
	let timeOfDay =
		requested.fullRefreshTimeOfDay === undefined
			? current.fullRefreshTimeOfDay
			: requested.fullRefreshTimeOfDay;
	if (
		days !== null &&
		!(update.syncType && SCHEDULED_FULL_REFRESH_SYNC_TYPES.includes(update.syncType))
	) {
		const asked = requested.fullRefreshIntervalDays;
		if (asked !== undefined && asked !== null && asked !== current.fullRefreshIntervalDays) {
			return {
				ok: false,
				field: "full_refresh_interval_days",
				message: SCHEDULED_FULL_REFRESH_SYNC_TYPE_ERROR,
			};
		}
		days = null;
	}
	if (
		days !== null &&
		(requested.fullRefreshIntervalDays !== undefined || update.syncFrequencyChanged) &&
		current.syncFrequencySeconds !== null &&
		days * DAY < current.syncFrequencySeconds
	) {
		return {
			ok: false,
			field: "full_refresh_interval_days",
			message: scheduledFullRefreshTooShortError(Math.floor(current.syncFrequencySeconds / DAY)),
		};
	}
	if (days === null) timeOfDay = null;
	const sameTime =
		timeOfDay === current.fullRefreshTimeOfDay ||
		(timeOfDay !== null &&
			current.fullRefreshTimeOfDay !== null &&
			timeOfDayMs(timeOfDay) === timeOfDayMs(current.fullRefreshTimeOfDay));
	if (days === current.fullRefreshIntervalDays && sameTime) {
		return {
			ok: true,
			fullRefreshIntervalDays: days,
			fullRefreshTimeOfDay: current.fullRefreshTimeOfDay,
			nextFullRefreshAt: current.nextFullRefreshAt,
		};
	}
	return {
		ok: true,
		fullRefreshIntervalDays: days,
		fullRefreshTimeOfDay: timeOfDay,
		nextFullRefreshAt: restartFullRefreshClock(days, timeOfDay, update.now),
	};
}
