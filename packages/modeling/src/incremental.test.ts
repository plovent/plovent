/**
 * PostHog's tests of incremental materialization's config, state and plan,
 * at `938cae8f0d`, ported case by case under their own names:
 * `products/data_modeling/backend/test/test_incremental_config.py`, all but
 * its five fingerprint cases, which test `@plovent/sql`'s
 * `definitionFingerprint` beside it; and the cases of
 * `posthog/temporal/tests/data_modeling/test_materialize_view_incremental.py`
 * whose assertions are the plan's and the state's — the rows each run writes
 * are the run's own tests, as is `test_flag_off_rebuilds_every_run`, whose
 * flag plovent has not.
 *
 * PostHog saves the state on its row and reads it back; here each step
 * takes the state as stored and returns the next, and "the database" is a
 * JSON round trip. Its datetimes are instants as ISO 8601 text, to the
 * millisecond.
 */

import { describe, expect, it } from "vitest";
import {
	clearIncrementalState,
	deserializeWatermark,
	FAILED_UPDATE_REASON_PREFIX,
	failedUpdateReason,
	hasIncrementalHistory,
	incrementalConfigOf,
	incrementalStateOf,
	MAX_STRING_WATERMARK,
	maxWatermark,
	reasonToRecord,
	recordIncrementalHistory,
	setIncrementalState,
	stateAfterRun,
	type Watermark,
	watermarkOf,
	windowStart,
	writePlan,
} from "./incremental.ts";

const CONFIG = { enabled: true, incremental_key: "day", unique_key: ["day"] };

/** The state as the database gives it back. */
const saved = (state: unknown): unknown => JSON.parse(JSON.stringify(state)) as unknown;

const instant = (iso: string): Watermark => ({ type: "datetime", value: iso });
const date = (iso: string): Watermark => ({ type: "date", value: iso });

const NOW = Date.parse("2026-10-03T12:34:56.789Z");
const HOUR = 3_600_000;

describe("TestIncrementalConfig", () => {
	it.each([
		["absent", null],
		["not_enabled", { enabled: false, incremental_key: "day", unique_key: ["day"] }],
		["no_key", { enabled: true, unique_key: ["day"] }],
		["empty_unique_key", { enabled: true, incremental_key: "day", unique_key: [] }],
		["unique_key_not_a_list", { enabled: true, incremental_key: "day", unique_key: "day" }],
	])("test_incomplete_config_reads_as_off %s", (_name, raw) => {
		// A half-written config must degrade to a full refresh rather than failing a run.
		expect(incrementalConfigOf(raw)).toBeNull();
	});

	it("test_lookback_is_clamped_and_defaulted", () => {
		const config = incrementalConfigOf({ ...CONFIG, lookback_seconds: 10 ** 9 });
		expect(config).not.toBeNull();
		expect(config?.lookback_seconds).toBe(60 * 60 * 24 * 30);
	});

	it.each([
		["datetime", instant("2026-08-01T12:30:00.000Z"), "datetime"],
		["date", date("2026-08-01"), "date"],
		["int", { type: "int", value: 42 }, "int"],
		["float", { type: "float", value: 42.5 }, "float"],
		["date_like_string", { type: "string", value: "2026-08-01" }, "string"],
		["datetime_like_string", { type: "string", value: "2026-08-01T12:30:00+00:00" }, "string"],
	] as Array<[string, Watermark, string]>)(
		"test_state_round_trips_a_watermark_by_type %s",
		(_name, watermark, expectedType) => {
			// The tag is what keeps a string key stable: a day's text looks like a date, and read
			// back as one would compare a date with a string column on the next run.
			const state = incrementalStateOf(
				saved(
					setIncrementalState(null, {
						watermark,
						fingerprint: "abc",
						mode: "incremental",
						now: NOW,
					}),
				),
			);
			const restored = deserializeWatermark(state.watermark, state.watermark_type);
			expect(restored).toEqual(watermark);
			expect(restored?.type).toBe(expectedType);
			expect(state.definition_fingerprint).toBe("abc");
			expect(state.last_run_mode).toBe("incremental");
		},
	);

	it.each([
		[
			"future_datetime",
			instant(new Date(NOW + 23 * HOUR).toISOString()),
			instant(new Date(NOW).toISOString()),
		],
		[
			"past_datetime",
			instant(new Date(NOW - HOUR).toISOString()),
			instant(new Date(NOW - HOUR).toISOString()),
		],
		["future_date", date("2026-10-06"), date("2026-10-03")],
		// Strings never clamp: their order is not time, whatever they look like.
		[
			"date_like_string",
			{ type: "string", value: "2999-01-01" },
			{ type: "string", value: "2999-01-01" },
		],
	] as Array<[string, Watermark, Watermark]>)(
		"test_a_temporal_watermark_never_persists_past_now %s",
		(_name, watermark, expected) => {
			// Capture accepts future-dated events, and one would carry the watermark past rows
			// that have not arrived yet, which later runs would then skip.
			const state = incrementalStateOf(
				saved(
					setIncrementalState(null, {
						watermark,
						fingerprint: "abc",
						mode: "incremental",
						now: NOW,
					}),
				),
			);
			expect(deserializeWatermark(state.watermark, state.watermark_type)).toEqual(expected);
		},
	);

	it.each([
		["datetime_string", "2026-08-01T12:30:00+00:00"],
		["date_string", "2026-08-01"],
		["non_iso_string", "not-a-date"],
		["integer", 42],
	])("test_an_untagged_watermark_reads_as_absent %s", (_name, stored) => {
		// Without a tag its type would have to be guessed, which the tag exists to prevent.
		expect(deserializeWatermark(stored, null)).toBeNull();
	});

	it("test_a_corrupted_tagged_watermark_reads_as_absent", () => {
		// A watermark its tag cannot read routes the run to a full refresh instead of failing it.
		expect(deserializeWatermark("not-a-datetime", "datetime")).toBeNull();
	});

	it("test_setting_state_leaves_a_concurrent_config_edit_alone", () => {
		// The API writes the config while a run writes the state: the run's write reads and
		// writes the state alone, so the edit survives it.
		const row: { incremental_config: unknown; incremental_state: unknown } = {
			incremental_config: null,
			incremental_state: null,
		};
		row.incremental_config = { enabled: true, incremental_key: "day", unique_key: ["day"] };
		row.incremental_state = setIncrementalState(row.incremental_state, {
			watermark: { type: "int", value: 1 },
			fingerprint: "abc",
			mode: "incremental",
			now: NOW,
		});
		expect(incrementalConfigOf(saved(row.incremental_config))).not.toBeNull();
		expect(incrementalStateOf(saved(row.incremental_state)).watermark).toBe(1);
	});

	it("test_clearing_state_drops_progress_but_keeps_config_and_history", () => {
		const config = { enabled: true, incremental_key: "day", unique_key: ["day"] };
		let state = recordIncrementalHistory(null);
		state = setIncrementalState(state, {
			watermark: { type: "int", value: 5 },
			fingerprint: "abc",
			mode: "incremental",
			now: NOW,
		});

		const cleared = incrementalStateOf(saved(clearIncrementalState(saved(state))));
		expect(cleared.watermark).toBeNull();
		expect(cleared.watermark_type).toBeNull();
		expect(cleared.has_incremental_history).toBe(true);
		expect(incrementalConfigOf(config)).not.toBeNull();
	});

	it("test_existing_incremental_config_is_history_evidence", () => {
		const view = {
			incremental_config: {
				enabled: false,
				incremental_key: "day",
				unique_key: ["day"],
			} as unknown,
			incremental_state: null,
		};
		expect(hasIncrementalHistory(view)).toBe(true);

		view.incremental_config = null;
		expect(hasIncrementalHistory(view)).toBe(false);
	});

	it.each([
		["no_watermark", null, null, 3600, null],
		[
			"datetime_shifts_back",
			"2026-08-02T00:00:00.000Z",
			"datetime",
			3600,
			instant("2026-08-01T23:00:00.000Z"),
		],
		[
			"persisted_datetime_string_shifts_back",
			"2026-08-02T00:00:00+00:00",
			"datetime",
			3600,
			instant("2026-08-01T23:00:00.000Z"),
		],
		[
			"datetime_no_lookback",
			"2026-08-02T00:00:00.000Z",
			"datetime",
			0,
			instant("2026-08-02T00:00:00.000Z"),
		],
		["date_shifts_back_whole_days", "2026-08-10", "date", 60 * 60 * 24 * 5, date("2026-08-05")],
		[
			"date_rounds_partial_day_lookback_up_to_whole_days",
			"2026-08-10",
			"date",
			60 * 60 * 24 + 3600,
			date("2026-08-08"),
		],
		[
			"date_sub_day_lookback_reaches_previous_bucket",
			"2026-08-10",
			"date",
			3600,
			date("2026-08-09"),
		],
		["integer_key_ignores_lookback", 42, "int", 3600, { type: "int", value: 42 }],
		[
			"string_key_ignores_lookback",
			"2026-08-02",
			"string",
			3600,
			{ type: "string", value: "2026-08-02" },
		],
	] as Array<[string, unknown, string | null, number, Watermark | null]>)(
		"test_window_start %s",
		(_name, watermark, watermarkType, lookback, expected) => {
			expect(
				windowStart({ watermark, watermark_type: watermarkType }, { lookback_seconds: lookback }),
			).toEqual(expected);
		},
	);

	it("test_lookback_applies_to_a_watermark_persisted_through_the_database", () => {
		// A stored instant is ISO text: the lookback moves the instant it says, not the text,
		// or every run silently ignores it and misses late rows.
		const watermark = instant("2026-08-02T00:00:00.000Z");
		const state = incrementalStateOf(
			saved(
				setIncrementalState(null, { watermark, fingerprint: "abc", mode: "incremental", now: NOW }),
			),
		);
		expect(windowStart(state, { lookback_seconds: 90 })).toEqual(
			instant("2026-08-01T23:58:30.000Z"),
		);
	});
});

const DAY1 = "2026-08-01T00:00:00.000Z";
const DAY2 = "2026-08-02T00:00:00.000Z";
const DAY3 = "2026-08-03T00:00:00.000Z";

/**
 * One run, as `materialize_view_activity` plans and records it, its rows
 * given rather than read: the plan; the history recorded before any row is
 * written; the key's maximum over the rows; the state after them. A table is
 * there once a run has written one.
 */
function run(
	view: {
		incremental_config: unknown;
		incremental_state: unknown;
		table: boolean;
		fingerprint: string;
	},
	days: string[],
	recorded: string | null = null,
) {
	const plan = writePlan({
		config: view.incremental_config,
		state: view.incremental_state,
		fingerprint: incrementalConfigOf(view.incremental_config) ? view.fingerprint : null,
		tableExists: view.table,
	});
	let state =
		plan.config === null
			? view.incremental_state
			: recordIncrementalHistory(view.incremental_state);
	let watermark: Watermark | null = null;
	for (const day of days) watermark = maxWatermark(watermark, watermarkOf(day, "timestamp"));
	state = saved(stateAfterRun(state, { plan, watermark, now: NOW }) ?? state);
	view.incremental_state = state;
	view.table = true;
	return {
		plan,
		state: incrementalStateOf(state),
		run_mode: plan.incremental ? "incremental" : "full_refresh",
		full_refresh_reason: reasonToRecord(recorded, plan),
	};
}

const viewOf = (config: unknown = CONFIG) => ({
	incremental_config: config,
	incremental_state: null as unknown,
	table: false,
	fingerprint: "f1",
});

describe("TestIncrementalMaterialization, the plan", () => {
	it("test_first_run_rebuilds_and_records_a_watermark", () => {
		// With no watermark there is nothing to build on: the first run is a full refresh.
		const first = run(viewOf(), [DAY1, DAY2]);
		expect(first.plan.incremental).toBe(false);
		expect(first.state.last_run_mode).toBe("full_refresh");
		expect(first.state.watermark).not.toBeNull();
		expect(first.state.has_incremental_history).toBe(true);
		// The runs list reads the mode off the job to explain what its row count means.
		expect(first.run_mode).toBe("full_refresh");
		expect(first.full_refresh_reason).toBe("first run");
	});

	it("test_second_run_updates_touched_rows_and_leaves_the_rest", () => {
		const view = viewOf();
		run(view, [DAY1, DAY2]);
		const second = run(view, [DAY2, DAY3]);
		expect(second.plan.since).toEqual(instant(DAY2));
		expect(second.state.last_run_mode).toBe("incremental");
		expect(second.run_mode).toBe("incremental");
		expect(second.full_refresh_reason).toBeNull();
	});

	it("test_a_rebuild_after_a_failed_update_is_not_labelled_a_first_run", () => {
		const view = viewOf();
		run(view, [DAY1]);
		const failed = writePlan({
			config: view.incremental_config,
			state: view.incremental_state,
			fingerprint: view.fingerprint,
			tableExists: true,
		});
		expect(failed.incremental).toBe(true);
		// The update cannot be applied: the watermark is dropped, and why kept on the job.
		view.incremental_state = saved(clearIncrementalState(view.incremental_state));
		const recorded = failedUpdateReason(
			new Error("The query's output changed: it now returns renamed."),
		);

		const retry = run(view, [DAY2], recorded);
		expect(retry.run_mode).toBe("full_refresh");
		expect(retry.full_refresh_reason).not.toBeNull();
		expect(retry.full_refresh_reason?.startsWith(FAILED_UPDATE_REASON_PREFIX)).toBe(true);
	});

	it("test_a_definition_change_forces_a_rebuild", () => {
		// Rows built under the old query must not survive beside rows built under the new one.
		const view = viewOf();
		run(view, [DAY1]);
		view.fingerprint = "f2";
		const second = run(view, [DAY2]);
		expect(second.plan.incremental).toBe(false);
		expect(second.state.last_run_mode).toBe("full_refresh");
		expect(second.full_refresh_reason).toBe("definition changed");
	});

	it("test_a_zero_row_window_leaves_the_table_and_watermark_alone", () => {
		// A quiet window is normal, not an error.
		const view = viewOf();
		run(view, [DAY1]);
		const before = view.incremental_state;
		const quiet = run(view, []);
		expect(quiet.plan.incremental).toBe(true);
		expect(quiet.state.watermark).toBe(incrementalStateOf(before).watermark);
		// Nothing is recorded: PostHog writes no state for a run that reached no key.
		expect(view.incremental_state).toEqual(before);
	});

	it("test_no_config_rebuilds_every_run", () => {
		const view = viewOf(null);
		for (const days of [[DAY1], [DAY2]]) {
			const each = run(view, days);
			expect(each.plan).toEqual({
				incremental: false,
				reason: "not configured for incremental materialization",
				since: null,
				fingerprint: null,
				config: null,
			});
		}
	});

	it("test_lookback_shifts_the_second_runs_window", () => {
		// The watermark is stored as text; the lookback moves the instant, or late rows are missed.
		const view = viewOf({ ...CONFIG, lookback_seconds: 3600 });
		const first = run(view, [DAY1, DAY2]);
		expect(first.plan.incremental).toBe(false);
		expect(first.plan.since).toBeNull();
		const second = run(view, [DAY3]);
		expect(second.plan.since).toEqual(instant("2026-08-01T23:00:00.000Z"));
	});
});

describe("the plan, plovent's", () => {
	const state = (fingerprint: string, watermark: Watermark) =>
		saved(setIncrementalState(null, { watermark, fingerprint, mode: "full_refresh", now: NOW }));

	it("rebuilds where the table is missing, keeping the window it would have read", () => {
		const plan = writePlan({
			config: CONFIG,
			state: state("f1", instant(DAY2)),
			fingerprint: "f1",
			tableExists: false,
		});
		expect(plan).toMatchObject({
			incremental: false,
			reason: "table missing",
			since: instant(DAY2),
		});
	});

	it("rebuilds where the watermark cannot be read, and where the query does not parse", () => {
		const corrupted = {
			watermark: "not-a-datetime",
			watermark_type: "datetime",
			definition_fingerprint: "f1",
		};
		expect(
			writePlan({ config: CONFIG, state: corrupted, fingerprint: "f1", tableExists: true }).reason,
		).toBe("no usable watermark");
		expect(
			writePlan({
				config: CONFIG,
				state: state("f1", instant(DAY2)),
				fingerprint: null,
				tableExists: true,
			}).reason,
		).toBe("definition changed");
	});

	it("updates from the watermark less the lookback, the plan carrying what the run needs", () => {
		const config = { ...CONFIG, unique_key: ["day", "event"], lookback_seconds: 86_400 };
		expect(
			writePlan({
				config,
				state: state("f1", date("2026-08-10")),
				fingerprint: "f1",
				tableExists: true,
			}),
		).toEqual({
			incremental: true,
			reason: "incremental",
			since: date("2026-08-09"),
			fingerprint: "f1",
			config: { incremental_key: "day", unique_key: ["day", "event"], lookback_seconds: 86_400 },
		});
	});

	it("reads a malformed lookback as none, and a config off by Python's truthiness", () => {
		for (const lookback of [-1, 1.5, "60", true, null]) {
			expect(incrementalConfigOf({ ...CONFIG, lookback_seconds: lookback })?.lookback_seconds).toBe(
				0,
			);
		}
		expect(incrementalConfigOf({ ...CONFIG, lookback_seconds: 600 })?.lookback_seconds).toBe(600);
		for (const enabled of [0, "", [], {}, null])
			expect(incrementalConfigOf({ ...CONFIG, enabled })).toBeNull();
		expect(incrementalConfigOf({ ...CONFIG, enabled: "yes" })).not.toBeNull();
		expect(incrementalConfigOf({ ...CONFIG, unique_key: ["day", ""] })).toBeNull();
		expect(incrementalConfigOf({ ...CONFIG, incremental_key: "" })).toBeNull();
	});

	it("records a full refresh's time, and keeps the state's other keys", () => {
		const after = setIncrementalState(
			{ has_incremental_history: true, other: 1 },
			{ watermark: null, fingerprint: "f1", mode: "full_refresh", now: NOW },
		);
		expect(after).toEqual({
			has_incremental_history: true,
			other: 1,
			last_run_mode: "full_refresh",
			last_full_refresh_at: "2026-10-03T12:34:56.789Z",
			definition_fingerprint: "f1",
		});
	});

	it("labels a failed update's rebuild in 200 characters", () => {
		const reason = failedUpdateReason("x".repeat(500));
		expect(reason).toHaveLength(200);
		expect(reason.startsWith("incremental update failed: xxx")).toBe(true);
	});
});

describe("watermarks, plovent's", () => {
	it("reads a key's value by its column's type, as Basin SQL describes it", () => {
		expect(watermarkOf("2026-09-21T00:00:00.123456Z", "timestamp")).toEqual(
			instant("2026-09-21T00:00:00.123Z"),
		);
		expect(watermarkOf("2026-09-21 10:00:00", "timestamp")).toEqual(
			instant("2026-09-21T10:00:00.000Z"),
		);
		expect(watermarkOf(new Date(DAY1), "timestamp")).toEqual(instant(DAY1));
		// An offset in hours alone, as DuckDB writes a TIMESTAMPTZ, and a comma before the fraction.
		expect(watermarkOf("2026-09-21 10:00:00+00", "timestamptz")).toEqual(
			instant("2026-09-21T10:00:00.000Z"),
		);
		expect(watermarkOf("2026-09-21 12:00:00,5+02", "timestamptz")).toEqual(
			instant("2026-09-21T10:00:00.500Z"),
		);
		expect(watermarkOf("2026-09-21 10:00:00+24", "timestamptz")).toBeNull();
		expect(watermarkOf("2026-09-21", "date")).toEqual(date("2026-09-21"));
		expect(watermarkOf(42, "integer")).toEqual({ type: "int", value: 42 });
		expect(watermarkOf(2n ** 63n - 1n, "integer")).toEqual({
			type: "int",
			value: "9223372036854775807",
		});
		expect(watermarkOf(1.5, "float")).toEqual({ type: "float", value: 1.5 });
		expect(watermarkOf("b", "string")).toEqual({ type: "string", value: "b" });
		// PostHog tags no watermark of a boolean, nor of a decimal; nor is a null one.
		for (const [value, type] of [
			[true, "boolean"],
			["1.50", "decimal"],
			[null, "timestamp"],
			["2026-02-30", "date"],
			[2 ** 60, "integer"],
		] as Array<[unknown, string]>) {
			expect(watermarkOf(value, type)).toBeNull();
		}
	});

	it("keeps the running maximum, and the earlier one where types differ", () => {
		let running: Watermark | null = null;
		for (const value of [DAY2, DAY1, DAY3, null]) {
			running = maxWatermark(running, value === null ? null : instant(value));
		}
		expect(running).toEqual(instant(DAY3));
		expect(
			maxWatermark(
				{ type: "int", value: "9223372036854775806" },
				{ type: "int", value: "9223372036854775807" },
			),
		).toEqual({
			type: "int",
			value: "9223372036854775807",
		});
		expect(maxWatermark({ type: "int", value: 10 }, { type: "int", value: 9 })).toEqual({
			type: "int",
			value: 10,
		});
		expect(maxWatermark({ type: "int", value: 10 }, { type: "string", value: "z" })).toEqual({
			type: "int",
			value: 10,
		});
		// Not an integer, whatever its tag says: no maximum can be trusted past it.
		expect(maxWatermark({ type: "int", value: 10 }, { type: "int", value: 11.5 })).toEqual({
			type: "int",
			value: 10,
		});
		// By code point, as DataFusion and Python order text: U+FFFD before an emoji.
		expect(maxWatermark({ type: "string", value: "�" }, { type: "string", value: "😀" })).toEqual({
			type: "string",
			value: "😀",
		});
	});

	it("reads back an instant written by Python, and refuses one that is not a time", () => {
		expect(deserializeWatermark("2026-08-01T12:30:00.123456+02:00", "datetime")).toEqual(
			instant("2026-08-01T10:30:00.123Z"),
		);
		for (const value of ["2026-02-30T00:00:00Z", "2026-08-01T24:00:00Z", 5]) {
			expect(deserializeWatermark(value, "datetime")).toBeNull();
		}
		expect(deserializeWatermark("2026-02-30", "date")).toBeNull();
		expect(deserializeWatermark(1.5, "int")).toBeNull();
		expect(deserializeWatermark("12345678901234567890", "int")).toEqual({
			type: "int",
			value: "12345678901234567890",
		});
	});
});

describe("a string key's watermark", () => {
	it("keeps a key to its first 1,000 characters, and one of 1,000 whole", () => {
		const edge = "k".repeat(MAX_STRING_WATERMARK);
		expect(watermarkOf(edge, "string")).toEqual({ type: "string", value: edge });
		expect(watermarkOf(`${edge}z`, "string")).toEqual({ type: "string", value: edge });
		// One of megabytes would pass what the view's row holds: its prefix is kept.
		const huge = `${edge}${"z".repeat(3_000_000)}`;
		expect(watermarkOf(huge, "text")).toEqual({ type: "string", value: edge });
		const pair = `${"k".repeat(MAX_STRING_WATERMARK - 1)}🙂`;
		expect(watermarkOf(pair, "utf8")).toEqual({ type: "string", value: pair.slice(0, -2) });
		const state = setIncrementalState(null, {
			watermark: watermarkOf(huge, "string"),
			fingerprint: "f",
			mode: "incremental",
			now: 0,
		});
		expect(JSON.stringify(state).length).toBeLessThan(2 * MAX_STRING_WATERMARK);
	});

	it("never passes a key the run read, so the next run, reading from it on, skips none", () => {
		const long = (fill: string, tail: string) => `${fill.repeat(MAX_STRING_WATERMARK)}${tail}`;
		const read = [long("b", "1"), long("b", "3"), long("a", "9"), "c"];
		let running: Watermark | null = null;
		for (const key of read) running = maxWatermark(running, watermarkOf(key, "string"));
		expect(running).toEqual({ type: "string", value: "c" });
		const close = [long("b", "1"), long("b", "3"), long("a", "9")];
		running = null;
		for (const key of close) running = maxWatermark(running, watermarkOf(key, "string"));
		const kept = (running as { value: string }).value;
		expect(kept).toBe("b".repeat(MAX_STRING_WATERMARK));
		// Every key read is at or past it but those below the greatest; a later, greater key too.
		expect(close.filter((key) => key >= kept).sort()).toEqual([long("b", "1"), long("b", "3")]);
		expect(long("b", "4") >= kept).toBe(true);
	});
});
