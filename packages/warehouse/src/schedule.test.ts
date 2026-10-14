/**
 * PostHog's tests of a schema's schedule, at `6e7cc9f`: from
 * `products/data_warehouse/backend/logic/data_load/test/test_service.py`,
 * `test_get_sync_schedule`, `test_jitter_timedelta` and the interval of
 * `TestDiscoverSchemasSchedule`; from
 * `products/warehouse_sources/backend/tests/test_models.py`,
 * `TestScheduledFullRefreshDue`, `TestRestartFullRefreshClock` and
 * `test_the_clock_restarts_from_the_interval_saved_during_the_run`; and from
 * `tests/api/test_external_data_schema.py`, the frequency floor, `never`,
 * and `test_full_refresh_interval_schedules_the_next_full_refresh`, its
 * PATCH reduced to the settings it changes.
 *
 * `test_get_sync_schedule` creates the schedule in a live Temporal and reads
 * back `next_action_times`. Here those times are what Temporal's server
 * computes from the same spec (`service/worker/scheduler/spec.go`,
 * `GetNextTime`: from a second before the start, the next
 * `n × every + phase` in whole seconds), ten of them, from fixed times
 * rather than the clock. PostHog's own assertions are kept, and the exact
 * runs asserted besides, which its test could not do (it calls a weekly
 * schedule's first run unreliable; it is the next Thursday, the epoch's
 * weekday). `test_jitter_timedelta` draws from Python's unseeded `Random()`;
 * here from seeded ones, with the draws PostHog would make for given ids
 * pinned, computed under Python 3.14.7. Left out: the rest of
 * `test_service.py`, which mocks Temporal's client (pause, unpause, bulk
 * updates, triggers) or covers CDC; and the API cases that need a stored
 * schema without a frequency.
 */

import { describe, expect, it } from "vitest";
import {
	discoverySchedule,
	jitterHourMinute,
	jitterTimeOfDay,
	nextRunAfter,
	nextRuns,
	PythonRandom,
	pythonTimedelta,
	restartFullRefreshClock,
	SCHEDULED_FULL_REFRESH_SYNC_TYPE_ERROR,
	scheduledFullRefreshDue,
	scheduledFullRefreshTooShortError,
	secondsToSyncFrequency,
	syncFrequencyToSeconds,
	syncSchedule,
	updateFullRefresh,
	validateSyncFrequency,
} from "./schedule.ts";
import type { SyncType } from "./types.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(iso);
const SCHEMA_ID = "0190f1d2-7c3a-7b40-9a52-6f1e2d3c4b5a";

describe("test_service.py", () => {
	const intervals = [5 * MINUTE, 6 * HOUR, 12 * HOUR, 24 * HOUR, 7 * DAY, 30 * DAY];
	const times = ["00:00:00", "07:11:00", "22:59:00"];
	// PostHog reads the clock, which is never exactly on a run; neither are these.
	const nows = [at("2026-10-02T10:30:15.250Z"), at("2026-10-02T23:30:07Z")];
	const cases = intervals.flatMap((interval) =>
		times.flatMap((time) => nows.map((now) => [interval, time, now] as const)),
	);

	it.each(cases)(
		"test_get_sync_schedule every %d ms at %s from %d",
		async (interval, time, now) => {
			const schedule = await syncSchedule(SCHEMA_ID, interval / 1000, time, now);
			const runs = nextRuns(schedule, now, 10);
			const [hours, minutes] = time.split(":").map(Number) as [number, number];
			// PostHog's expected start: today at the time, an interval on until it isn't past.
			let start = Math.floor(now / DAY) * DAY + hours * HOUR + minutes * MINUTE;
			while (start < now) start += interval;
			if (interval > DAY) {
				expect(runs[0]).toBeLessThan(start + interval);
				for (let i = 0; i < runs.length - 1; i++)
					expect((runs[i + 1] as number) - (runs[i] as number)).toBe(interval);
				// Exactly: every interval since the epoch, at the time of day.
				expect(((runs[0] as number) - hours * HOUR - minutes * MINUTE) % interval).toBe(0);
			} else {
				// PostHog allows a minute either way for its retired jitter; these are exact.
				expect(runs).toEqual(runs.map((_, i) => start + i * interval));
			}
		},
	);

	it("runs a weekly schema on Thursdays and a monthly one every 30 days from 1970 (from Temporal's spec)", async () => {
		const now = at("2026-10-02T10:30:00Z");
		const weekly = await syncSchedule(SCHEMA_ID, 7 * 86_400, "07:11:00", now);
		expect(new Date(nextRunAfter(weekly, now)).toISOString()).toBe("2026-10-08T07:11:00.000Z");
		const monthly = await syncSchedule(SCHEMA_ID, 30 * 86_400, "00:00:00", now);
		expect(new Date(nextRunAfter(monthly, now)).toISOString()).toBe("2026-10-04T00:00:00.000Z");
	});

	it("doesn't run before today's time of day, however short the interval (from Temporal's spec)", async () => {
		const schedule = await syncSchedule(SCHEMA_ID, 300, "22:59:00", at("2026-10-02T10:30:00Z"));
		expect(schedule).toEqual({
			everySeconds: 300,
			offsetSeconds: 240,
			startAt: at("2026-10-02T22:59:00Z"),
		});
		expect(
			nextRuns(schedule, at("2026-10-02T10:30:00Z"), 2).map((t) => new Date(t).toISOString()),
		).toEqual(["2026-10-02T22:59:00.000Z", "2026-10-02T23:04:00.000Z"]);
	});

	it.each([
		[86_400, 24],
		[43_200, 12],
		[21_600, 6],
		[3600, 1],
		[1800, 0],
		[300, 0],
	])("test_jitter_timedelta below %d s", async (maxSeconds, maxHours) => {
		for (let i = 0; i < 100; i++) {
			const random = await PythonRandom.fromString(String(i));
			const [hours, minutes] = jitterHourMinute(maxSeconds, () => random.random());
			expect(hours).toBeGreaterThanOrEqual(0);
			expect(hours).toBeLessThanOrEqual(maxHours);
			if (maxHours === 0) expect(minutes).toBeLessThanOrEqual(maxSeconds / 60);
			else if (hours === maxHours) expect(minutes).toBe(0);
			else expect(minutes).toBeLessThan(60);
		}
	});

	it("TestDiscoverSchemasSchedule: every six hours, at the source's drawn time", async () => {
		const schedule = await discoverySchedule(SCHEMA_ID);
		expect(schedule).toEqual({
			everySeconds: 21_600,
			offsetSeconds: (5 * 60 + 48) * 60,
			startAt: null,
		});
	});
});

describe("PostHog's drawn time of day, seeded by the schema's id", () => {
	// [5min, 15min, 30min, 1hour, 6hour, 12hour, 24hour, 7day, 30day], each PostHog's.
	it.each([
		[
			"0190f1d2-7c3a-7b40-9a52-6f1e2d3c4b5a",
			[
				[0, 4],
				[0, 29],
				[0, 29],
				[0, 58],
				[5, 48],
				[11, 37],
				[23, 15],
				[0, 0],
				[0, 0],
			],
		],
		[
			"01a0393e-a79f-0000-0361-2cabb703888f",
			[
				[0, 4],
				[0, 28],
				[0, 28],
				[0, 57],
				[5, 44],
				[11, 29],
				[22, 58],
				[0, 0],
				[0, 0],
			],
		],
		[
			"00000000-0000-0000-0000-000000000000",
			[
				[0, 2],
				[0, 16],
				[0, 16],
				[0, 32],
				[3, 16],
				[6, 33],
				[13, 6],
				[0, 0],
				[0, 0],
			],
		],
	])("%s", async (schemaId, expected) => {
		const intervals = [300, 900, 1800, 3600, 21_600, 43_200, 86_400, 604_800, 2_592_000];
		const drawn = await Promise.all(intervals.map((seconds) => jitterTimeOfDay(schemaId, seconds)));
		expect(drawn).toEqual(expected);
	});

	it("draws what Python's random.Random draws for a string seed", async () => {
		const random = await PythonRandom.fromString("0190f1d2-7c3a-7b40-9a52-6f1e2d3c4b5a");
		expect([random.random(), random.random(), random.random()]).toEqual([
			0.9692477105329836, 0.012700199529226852, 0.8717577954553808,
		]);
		const empty = await PythonRandom.fromString("");
		expect(empty.random()).toBe(0.9602256525641875);
	});

	it("uses the time of day it is given, else the drawn one", async () => {
		const now = at("2026-10-02T10:30:00Z");
		expect(await syncSchedule(SCHEMA_ID, 21_600, null, now)).toEqual({
			everySeconds: 21_600,
			offsetSeconds: (5 * 60 + 48) * 60,
			startAt: at("2026-10-02T05:48:00Z"),
		});
		expect((await syncSchedule(SCHEMA_ID, 21_600, "07:11:00", now)).offsetSeconds).toBe(71 * 60);
		await expect(syncSchedule(SCHEMA_ID, 21_600, "7:11", now)).rejects.toThrow(
			"does not match format",
		);
	});
});

describe("frequencies", () => {
	it.each([
		["5min", 300],
		["15min", 900],
		["30min", 1800],
		["1hour", 3600],
		["6hour", 21_600],
		["12hour", 43_200],
		["24hour", 86_400],
		["7day", 604_800],
		["30day", 2_592_000],
		["1min", 60],
	])("%s is %d seconds, both ways", (frequency, seconds) => {
		expect(syncFrequencyToSeconds(frequency)).toBe(seconds);
		expect(secondsToSyncFrequency(seconds)).toBe(frequency);
	});

	it("says what it can't map as PostHog does", () => {
		expect(syncFrequencyToSeconds("never")).toBeNull();
		expect(secondsToSyncFrequency(null)).toBeNull();
		expect(() => syncFrequencyToSeconds("2min")).toThrow("Frequency 2min is not supported");
		expect(() => secondsToSyncFrequency(7200)).toThrow(
			"Frequency interval 2:00:00 is not supported",
		);
		expect(pythonTimedelta(90_000)).toBe("1 day, 1:00:00");
		expect(pythonTimedelta(172_800)).toBe("2 days, 0:00:00");
		expect(pythonTimedelta(1.5)).toBe("0:00:01.500000");
		expect(pythonTimedelta(-1)).toBe("-1 day, 23:59:59");
	});

	it.each([
		["incremental_one_minute", "1min", false],
		["full_refresh_one_minute", "1min", false],
		["cdc_one_minute", "1min", false],
		["cdc_five_minutes", "5min", true],
	])("test_update_schema_sync_frequency_floors_at_five_minutes %s", (_name, frequency, valid) => {
		const error = validateSyncFrequency(frequency);
		if (valid) expect(error).toBeNull();
		else expect(error?.toLowerCase()).toContain("not a valid sync frequency");
	});

	it.each([
		["one_minute_rejected", "1min", false],
		["five_minute_accepted", "5min", true],
	])("test_update_schema_xmin_floors_at_five_minutes %s", (_name, frequency, valid) => {
		expect(validateSyncFrequency(frequency) === null).toBe(valid);
	});

	it("test_schedule_needs_a_usable_sync_frequency never_frequency", () => {
		expect(validateSyncFrequency("never")).toContain("set should_sync to false");
	});

	it("words the refusal as DRF's choice field does (from the code)", () => {
		expect(validateSyncFrequency("1min")).toBe(
			'"1min" is not a valid sync frequency. The fastest sync frequency is 5 minutes.',
		);
		expect(validateSyncFrequency(null)).toBeNull();
	});
});

describe("scheduled full refreshes", () => {
	const state = (syncType: SyncType, frequencySeconds: number) => ({
		syncType,
		syncFrequencySeconds: frequencySeconds,
		fullRefreshIntervalDays: 7,
		nextFullRefreshAt: at("2026-09-22T03:10:00Z"),
	});

	it.each([
		["daily_tick_just_before_the_due_time", 86_400, "2026-09-22T03:00:05Z", true],
		["daily_tick_a_day_early", 86_400, "2026-09-21T03:00:05Z", false],
		["half_hourly_tick_just_before_the_due_time", 1800, "2026-09-22T03:00:05Z", true],
		["half_hourly_tick_one_cadence_early", 1800, "2026-09-22T02:30:05Z", false],
	])(
		"TestScheduledFullRefreshDue: test_due_on_the_tick_nearest_the_due_time %s",
		(_name, frequency, now, expected) => {
			expect(scheduledFullRefreshDue(state("incremental", frequency), at(now))).toBe(expected);
		},
	);

	it.each(["full_refresh", "cdc", "webhook"] as SyncType[])(
		"TestScheduledFullRefreshDue: test_never_due_for_a_sync_type_that_rereads_or_streams %s",
		(syncType) => {
			expect(scheduledFullRefreshDue(state(syncType, 86_400), at("2026-10-01T00:00:00Z"))).toBe(
				false,
			);
		},
	);

	it.each([
		["wipe_just_after_the_time", "2026-09-22T03:04:00Z", "2026-09-29T03:00:00Z"],
		["wipe_on_a_sync_up_to_an_hour_early", "2026-09-22T02:10:00Z", "2026-09-29T03:00:00Z"],
		["wipe_on_a_later_daily_sync", "2026-09-22T05:00:00Z", "2026-09-29T03:00:00Z"],
		["saved_hours_before_the_time", "2026-09-22T01:00:00Z", "2026-09-28T03:00:00Z"],
	])(
		"TestRestartFullRefreshClock: test_the_next_refresh_keeps_the_chosen_time %s",
		(_name, now, expected) => {
			expect(restartFullRefreshClock(7, "03:00:00", at(now))).toBe(at(expected));
		},
	);

	it("TestRunSavesKeepTheFullRefreshInterval: test_the_clock_restarts_from_the_interval_saved_during_the_run", () => {
		// The reset runs at 03:10 with the 3-day interval saved meanwhile, not the run's 7.
		const now = at("2026-09-22T03:10:00Z");
		const next = restartFullRefreshClock(3, null, now);
		expect(next).toBe(at("2026-09-25T03:10:00Z"));
		const restarted = {
			syncType: "incremental" as const,
			syncFrequencySeconds: 21_600,
			fullRefreshIntervalDays: 3,
			nextFullRefreshAt: next,
		};
		expect(scheduledFullRefreshDue(restarted, now)).toBe(false);
	});

	type Payload = {
		sync_type?: SyncType;
		sync_frequency?: string;
		sync_time_of_day?: string;
		full_refresh_interval_days?: number | null;
		full_refresh_time_of_day?: string | null;
	};

	/** The PATCH, as far as the full refresh goes: a schema syncing every six hours, at 2026-09-24 12:00. */
	function patch(
		syncType: SyncType,
		initialDays: number | null,
		payload: Payload,
		initialTime: string | null,
	) {
		let frequency = 21_600;
		let changed = false;
		if (payload.sync_frequency) {
			const seconds = syncFrequencyToSeconds(payload.sync_frequency) as number;
			changed = seconds !== frequency;
			frequency = seconds;
		}
		return updateFullRefresh({
			syncType: payload.sync_type ?? syncType,
			current: {
				fullRefreshIntervalDays: initialDays,
				fullRefreshTimeOfDay: initialTime,
				nextFullRefreshAt: initialDays ? at("2026-09-26T00:00:00Z") : null,
				syncFrequencySeconds: frequency,
			},
			requested: {
				fullRefreshIntervalDays: payload.full_refresh_interval_days,
				fullRefreshTimeOfDay: payload.full_refresh_time_of_day,
			},
			syncFrequencyChanged: changed,
			now: at("2026-09-24T12:00:00Z"),
		});
	}

	it.each([
		[
			"enabling_starts_the_clock",
			"incremental",
			null,
			{ full_refresh_interval_days: 7 },
			200,
			[7, "2026-10-01T12:00:00Z"],
		],
		[
			"changing_the_interval_restarts_the_clock",
			"incremental",
			7,
			{ full_refresh_interval_days: 3 },
			200,
			[3, "2026-09-27T12:00:00Z"],
		],
		[
			"resaving_the_same_interval_keeps_the_clock",
			"incremental",
			7,
			{ full_refresh_interval_days: 7, sync_time_of_day: "05:00:00" },
			200,
			[7, "2026-09-26T00:00:00Z"],
		],
		[
			"clearing_the_interval_clears_the_clock",
			"incremental",
			7,
			{ full_refresh_interval_days: null },
			200,
			[null, null],
		],
		[
			"switching_to_full_refresh_turns_it_off",
			"incremental",
			7,
			{ sync_type: "full_refresh" },
			200,
			[null, null],
		],
		[
			"switching_to_full_refresh_with_the_saved_interval_resent_turns_it_off",
			"incremental",
			7,
			{ sync_type: "full_refresh", full_refresh_interval_days: 7 },
			200,
			[null, null],
		],
		[
			"a_full_refresh_table_rejects_it",
			"full_refresh",
			null,
			{ full_refresh_interval_days: 7 },
			400,
			[null, null],
		],
		[
			"an_interval_shorter_than_the_sync_frequency_is_rejected",
			"incremental",
			null,
			{ full_refresh_interval_days: 3, sync_frequency: "7day" },
			400,
			[null, null],
		],
		[
			"a_sync_frequency_longer_than_the_interval_is_rejected",
			"incremental",
			3,
			{ sync_frequency: "7day" },
			400,
			[3, "2026-09-26T00:00:00Z"],
		],
		[
			"setting_a_time_moves_the_next_refresh_to_it",
			"incremental",
			7,
			{ full_refresh_interval_days: 7, full_refresh_time_of_day: "03:00:00" },
			200,
			[7, "2026-10-01T03:00:00Z"],
			null,
			"03:00:00",
		],
		[
			"resaving_the_same_time_keeps_the_clock",
			"incremental",
			7,
			{ full_refresh_interval_days: 7, full_refresh_time_of_day: "03:00:00" },
			200,
			[7, "2026-09-26T00:00:00Z"],
			"03:00:00",
			"03:00:00",
		],
		[
			"a_time_without_an_interval_is_not_stored",
			"incremental",
			null,
			{ full_refresh_time_of_day: "03:00:00" },
			200,
			[null, null],
		],
		[
			"clearing_the_interval_clears_the_time",
			"incremental",
			7,
			{ full_refresh_interval_days: null, full_refresh_time_of_day: "03:00:00" },
			200,
			[null, null],
			"03:00:00",
			null,
		],
	] as [
		string,
		SyncType,
		number | null,
		Payload,
		number,
		[number | null, string | null],
		(string | null)?,
		(string | null)?,
	][])(
		"test_full_refresh_interval_schedules_the_next_full_refresh %s",
		(
			_name,
			syncType,
			initialDays,
			payload,
			status,
			[days, next],
			initialTime = null,
			expectedTime = null,
		) => {
			const outcome = patch(syncType, initialDays, payload, initialTime);
			expect(outcome.ok).toBe(status === 200);
			// A refused PATCH leaves the schema as it was.
			const stored = outcome.ok
				? [outcome.fullRefreshIntervalDays, outcome.nextFullRefreshAt, outcome.fullRefreshTimeOfDay]
				: [initialDays, initialDays ? at("2026-09-26T00:00:00Z") : null, initialTime];
			expect(stored).toEqual([
				days,
				next === null ? null : at(next),
				status === 200 ? expectedTime : initialTime,
			]);
		},
	);

	it("refuses with PostHog's words (from the code)", () => {
		expect(patch("full_refresh", null, { full_refresh_interval_days: 7 }, null)).toEqual({
			ok: false,
			field: "full_refresh_interval_days",
			message: SCHEDULED_FULL_REFRESH_SYNC_TYPE_ERROR,
		});
		expect(patch("incremental", 3, { sync_frequency: "7day" }, null)).toMatchObject({
			message: scheduledFullRefreshTooShortError(7),
		});
		expect(scheduledFullRefreshTooShortError(7)).toBe(
			"A full refresh runs on a scheduled sync, so the interval must be at least 7 days. Choose a longer interval, or sync more often.",
		);
	});
});
