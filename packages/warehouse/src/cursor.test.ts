/**
 * PostHog's tests of an incremental cursor, at `6e7cc9f`: the initial
 * values and operators (`temporal/data_imports/pipelines/test_helpers.py`);
 * and from `products/warehouse_sources/backend/tests/test_models.py`,
 * reading a cursor back, its lookback, `TestStagedIncrementalCursor` and
 * `TestStagedIncrementalCursorStaleWriters`, the reset cases,
 * `test_table_row_count_is_cumulative` and `TestIncrementalSyncBlocked`.
 *
 * PostHog stages and promotes under a row lock, its tests merge in memory;
 * here each step takes the config and returns the next, which is what the
 * lock serializes. `TestStagedIncrementalCursorStaleWriters` is that
 * sequence. Its other cases in `test_models.py` exercise Django saves, the
 * activity log, partitioning and CDC, none of which this module has; and
 * `test_clear_source_cursor_drops_the_legacy_keys_it_is_given`, whose
 * legacy keys are xmin's. The JavaScript `Date.toString()` cursor at
 * GMT-0800 is read as a date, so dateutil's reading of its offset, the
 * opposite of JavaScript's, never shows in PostHog's tests; the last case
 * here shows Plovent reads it as JavaScript means.
 */

import { describe, expect, it } from "vitest";
import {
	applyIncrementalLookback,
	compareCursorValues,
	CursorDate,
	CursorDateTime,
	CursorParseError,
	type CursorValue,
	cursorOperator,
	DUPLICATE_PRIMARY_KEY_DISABLED_MESSAGE,
	DUPLICATE_PRIMARY_KEYS_RAW_ERROR,
	incrementalSyncBlockedReason,
	initialCursorValue,
	MISSING_PRIMARY_KEY_DISABLED_MESSAGE,
	MISSING_PRIMARY_KEYS_RAW_ERROR,
	promoteStagedIncrementalValues,
	readCursorValue,
	resetPipelineRequested,
	resetSyncTypeConfig,
	serializeCursorValue,
	STAGED_CURSOR_PENDING_LIMIT,
	stageIncrementalFieldValue,
	stageSourceCursor,
	type SyncTypeConfig,
	tableRowCountIsCumulative,
} from "./cursor.ts";
import type { IncrementalFieldType, SyncType } from "./types.ts";

const datetime = (...parts: Parameters<typeof CursorDateTime.of>) => CursorDateTime.of(...parts);
const date = (...parts: Parameters<typeof CursorDate.of>) => CursorDate.of(...parts);
const UTC = 0;

/** A cursor as Python prints it, so expectations read as PostHog's do. */
function shown(value: CursorValue): unknown {
	if (value instanceof CursorDateTime) return `datetime ${value.isoformat()}`;
	if (value instanceof CursorDate) return `date ${value.isoformat()}`;
	return value;
}

describe("test_helpers.py", () => {
	it.each([
		// Date and XID are the inclusive (`>=`) cases.
		["date", ">="],
		["xid", ">="],
		["datetime", ">"],
		["timestamp", ">"],
		["integer", ">"],
		["numeric", ">"],
		["objectid", ">"],
	] as [IncrementalFieldType, string][])(
		"test_incremental_type_to_operator %s",
		(fieldType, expected) => {
			expect(cursorOperator(fieldType)).toBe(expected);
		},
	);

	it.each([
		["xid", 0],
		["integer", 0],
		["numeric", 0],
		["objectid", "000000000000000000000000"],
		["datetime", "datetime 1970-01-01T00:00:00+00:00"],
		["timestamp", "datetime 1970-01-01T00:00:00+00:00"],
		["date", "date 1970-01-01"],
	] as [IncrementalFieldType, unknown][])(
		"test_incremental_type_to_initial_value %s",
		(fieldType, expected) => {
			expect(shown(initialCursorValue(fieldType))).toBe(expected);
		},
	);
});

describe("test_models.py: reading a cursor back", () => {
	it("test_process_incremental_value_xid_returns_value_as_is", () => {
		expect(readCursorValue(4294967396, "xid")).toBe(4294967396);
		expect(readCursorValue(null, "xid")).toBeNull();
	});

	it.each([
		// Unix-epoch cursors (Stripe's `created`) arrive as numbers on datetime-typed fields.
		[1718377611, "datetime", 1718377611],
		[1718377611, "timestamp", 1718377611],
		[1718377611, "date", 1718377611],
		[1718377611.5, "datetime", 1718377611.5],
		[datetime(2024, 6, 14, 15, 33, 31), "datetime", "datetime 2024-06-14T15:33:31"],
		["2024-06-14T15:33:31", "datetime", "datetime 2024-06-14T15:33:31"],
		["2024-06-14", "date", "date 2024-06-14"],
		// A JS `Date.toString()` cursor's zone name is ignored; its GMT offset says it all.
		[
			"Sun Mar 15 2026 16:59:47 GMT+0000 (Coordinated Universal Time)",
			"datetime",
			"datetime 2026-03-15T16:59:47+00:00",
		],
		["Mon Jan 05 2026 09:15:00 GMT-0800 (Pacific Standard Time)", "date", "date 2026-01-05"],
		// A bare digit string on a date-typed field is the number it says, not a calendar year.
		["20662", "timestamp", 20662],
		["20662", "datetime", 20662],
		["20662", "date", 20662],
		["20662123456", "datetime", 20662123456],
		// A real compact date still parses.
		["20240115", "date", "date 2024-01-15"],
	] as [CursorValue, IncrementalFieldType, unknown][])(
		"test_process_incremental_value_datetime_handles_epoch_numbers %j %s",
		(value, fieldType, expected) => {
			expect(shown(readCursorValue(value, fieldType))).toEqual(expected);
		},
	);

	it.each(["datetime", "timestamp", "date"] as IncrementalFieldType[])(
		"test_process_incremental_value_datetime_reraises_unparseable_non_numeric_string %s",
		(fieldType) => {
			expect(() => readCursorValue("not-a-date-at-all", fieldType)).toThrow(CursorParseError);
			expect(() => readCursorValue("not-a-date-at-all", fieldType)).toThrow(
				"Unknown string format: not-a-date-at-all",
			);
		},
	);

	it.each([
		// What dateutil makes of what isoformat() writes, and its usual variants.
		["2024-06-14T15:33:31+00:00", "2024-06-14T15:33:31+00:00"],
		["2024-06-14T15:33:31Z", "2024-06-14T15:33:31+00:00"],
		["2024-06-14 15:33:31", "2024-06-14T15:33:31"],
		["2024-06-14T15:33:31.1234567", "2024-06-14T15:33:31.123456"],
		["2024-06-14T15:33:31.12+02:00", "2024-06-14T15:33:31.120000+02:00"],
		["2024-06-14T15:33:31-0530", "2024-06-14T15:33:31-05:30"],
		["2024-06-14T15:33+01", "2024-06-14T15:33:00+01:00"],
		["2024-06-14T15:33:31 UTC", "2024-06-14T15:33:31+00:00"],
		["2024-06-14", "2024-06-14T00:00:00"],
		["202406141533", "2024-06-14T15:33:00"],
	])("reads %j as dateutil does", (value, expected) => {
		expect(shown(readCursorValue(value, "datetime"))).toBe(`datetime ${expected}`);
	});

	it("refuses an impossible date with dateutil's message, and reads its digits as a number", () => {
		expect(() => readCursorValue("2024-02-30", "datetime")).toThrow(
			"day 30 must be in range 1..29 for month 2 in year 2024: 2024-02-30",
		);
		expect(readCursorValue("20241301", "datetime")).toBe(20241301);
		expect(readCursorValue("None", "datetime")).toBeNull();
		expect(readCursorValue("2024-06-14", null)).toBeNull();
	});

	it("reads a JavaScript Date.toString() offset as JavaScript means it", () => {
		// dateutil reads GMT+0100 as UTC-01:00.
		expect(
			shown(
				readCursorValue(
					"Mon Jan 05 2026 09:15:00 GMT+0100 (Central European Standard Time)",
					"datetime",
				),
			),
		).toBe("datetime 2026-01-05T09:15:00+01:00");
	});
});

describe("test_models.py: lookback", () => {
	it.each([
		[datetime(2026, 6, 14, 15, 33, 31), "timestamp", 3600, "datetime 2026-06-14T14:33:31"],
		[datetime(2026, 6, 14, 15, 33, 31), "datetime", 86400, "datetime 2026-06-13T15:33:31"],
		[date(2026, 6, 14), "date", 86400, "date 2026-06-13"],
		// Date arithmetic ignores the sub-day part, so a <1-day lookback is a no-op for dates.
		[date(2026, 6, 14), "date", 3600, "date 2026-06-14"],
		[datetime(2026, 6, 14, 15, 33, 31), "timestamp", null, "datetime 2026-06-14T15:33:31"],
		[datetime(2026, 6, 14, 15, 33, 31), "timestamp", 0, "datetime 2026-06-14T15:33:31"],
		[datetime(2026, 6, 14, 15, 33, 31), "timestamp", -5, "datetime 2026-06-14T15:33:31"],
		[100, "integer", 3600, 100],
		[100, "numeric", 3600, 100],
		// An epoch-second cursor on a datetime field shifts directly.
		[1718377611, "datetime", 3600, 1718374011],
		["abc123", "objectid", 3600, "abc123"],
		[null, "timestamp", 3600, null],
		[datetime(2026, 6, 14, 15, 33, 31), null, 3600, "datetime 2026-06-14T15:33:31"],
	] as [CursorValue, IncrementalFieldType | null, number | null, unknown][])(
		"test_apply_incremental_lookback %j %s %s",
		(value, fieldType, lookback, expected) => {
			expect(shown(applyIncrementalLookback(value, fieldType, lookback))).toEqual(expected);
		},
	);

	it("keeps an aware cursor's offset (from the code)", () => {
		expect(
			shown(applyIncrementalLookback(datetime(2026, 6, 14, 0, 0, 30, 0, 7200), "datetime", 3600)),
		).toBe("datetime 2026-06-13T23:00:30+02:00");
	});
});

/** PostHog's Kafka merger: each partition keeps the larger offset. */
function mergeKafkaOffsets(current: unknown, candidate: unknown): unknown {
	const offsetsOf = (cursor: unknown) =>
		(cursor as { data: { offsets: Record<string, number> } }).data.offsets;
	const merged = { ...offsetsOf(current) };
	for (const [partition, offset] of Object.entries(offsetsOf(candidate))) {
		merged[partition] = Math.max(merged[partition] ?? offset, offset);
	}
	return { kind: "kafka", data: { offsets: merged } };
}

function makeConfig(config: SyncTypeConfig = {}): SyncTypeConfig {
	return { incremental_field_type: "integer", ...config };
}

describe("TestStagedIncrementalCursor", () => {
	it("test_stage_writes_run_uuid_and_last_value", () => {
		const config = stageIncrementalFieldValue(makeConfig(), "run-1", 42);
		expect(config.incremental_staged).toEqual({ run_uuid: "run-1", last_value: 42 });
	});

	it("test_stage_keeps_epoch_number_for_datetime_field", () => {
		// It must round-trip as a number, or the next run reads "1718377611" as a date.
		const config = stageIncrementalFieldValue(
			makeConfig({ incremental_field_type: "datetime" }),
			"run-1",
			1718377611,
		);
		expect(config.incremental_staged?.last_value).toBe(1718377611);
	});

	it("test_update_incremental_field_value_keeps_epoch_number_for_datetime_field", () => {
		expect(serializeCursorValue(1718377611, "datetime")).toBe(1718377611);
	});

	it("test_stage_writes_earliest_value", () => {
		const config = stageIncrementalFieldValue(makeConfig(), "run-1", null, 10);
		expect(config.incremental_staged).toEqual({ run_uuid: "run-1", earliest_value: 10 });
	});

	it("test_stage_overwrites_when_different_run_uuid", () => {
		const config = stageIncrementalFieldValue(
			makeConfig({ incremental_staged: { run_uuid: "old", last_value: 1, earliest_value: 5 } }),
			"run-2",
			99,
		);
		expect(config.incremental_staged).toEqual({ run_uuid: "run-2", last_value: 99 });
		expect(config.incremental_staged_pending).toEqual([
			{ run_uuid: "old", last_value: 1, earliest_value: 5 },
		]);
	});

	it("test_stage_does_not_park_a_cursor_that_holds_no_value", () => {
		const config = stageIncrementalFieldValue(
			makeConfig({ incremental_staged: { run_uuid: "run-1" } }),
			"run-2",
			99,
		);
		expect(config).not.toHaveProperty("incremental_staged_pending");
	});

	it("test_stage_continues_a_parked_cursor_for_the_same_run", () => {
		const config = stageIncrementalFieldValue(
			makeConfig({
				incremental_staged: { run_uuid: "run-2", earliest_value: 3 },
				incremental_staged_pending: [{ run_uuid: "run-1", earliest_value: 5 }],
			}),
			"run-1",
			42,
		);
		expect(config.incremental_staged).toEqual({
			run_uuid: "run-1",
			earliest_value: 5,
			last_value: 42,
		});
		expect(config.incremental_staged_pending).toEqual([{ run_uuid: "run-2", earliest_value: 3 }]);
	});

	it("test_parked_cursors_stay_bounded", () => {
		let config = makeConfig();
		for (let index = 0; index < STAGED_CURSOR_PENDING_LIMIT + 5; index++) {
			config = stageIncrementalFieldValue(config, `run-${index}`, index);
		}
		const pending = config.incremental_staged_pending ?? [];
		expect(pending).toHaveLength(STAGED_CURSOR_PENDING_LIMIT);
		expect(pending[0]?.run_uuid).toBe("run-4");
		expect(pending.at(-1)?.run_uuid).toBe(`run-${STAGED_CURSOR_PENDING_LIMIT + 3}`);
		expect(config.incremental_staged?.run_uuid).toBe(`run-${STAGED_CURSOR_PENDING_LIMIT + 4}`);
	});

	it("test_promote_reads_a_parked_cursor", () => {
		const { config, found } = promoteStagedIncrementalValues(
			makeConfig({
				incremental_staged: { run_uuid: "run-2", last_value: 10 },
				incremental_staged_pending: [{ run_uuid: "run-1", last_value: 42 }],
			}),
			"run-1",
		);
		expect(found).toBe(true);
		expect(config.incremental_field_last_value).toBe(42);
		expect(config.incremental_staged).toEqual({ run_uuid: "run-2", last_value: 10 });
		expect(config).not.toHaveProperty("incremental_staged_pending");
	});

	it("test_promote_never_moves_last_value_backwards", () => {
		const { config, found } = promoteStagedIncrementalValues(
			makeConfig({
				incremental_field_last_value: 99,
				incremental_staged_pending: [{ run_uuid: "run-1", last_value: 42 }],
			}),
			"run-1",
		);
		expect(found).toBe(true);
		expect(config.incremental_field_last_value).toBe(99);
	});

	it("test_promote_never_moves_earliest_value_forwards", () => {
		const { config, found } = promoteStagedIncrementalValues(
			makeConfig({
				incremental_field_earliest_value: 5,
				incremental_staged_pending: [{ run_uuid: "run-1", earliest_value: 40 }],
			}),
			"run-1",
		);
		expect(found).toBe(true);
		expect(config.incremental_field_earliest_value).toBe(5);
	});

	it("test_promote_advances_earliest_value_backwards", () => {
		const { config, found } = promoteStagedIncrementalValues(
			makeConfig({
				incremental_field_earliest_value: 40,
				incremental_staged: { run_uuid: "run-1", earliest_value: 5 },
			}),
			"run-1",
		);
		expect(found).toBe(true);
		expect(config.incremental_field_earliest_value).toBe(5);
	});

	it.each([
		["older_epoch_keeps_iso", "datetime", "2026-06-14T00:00:00+00:00", 1767225600],
		["older_iso_keeps_epoch", "datetime", 1781395200, "2026-01-01T00:00:00+00:00"],
		["older_epoch_keeps_naive_iso", "datetime", "2026-06-14T00:00:00", 1767225600],
		["older_epoch_keeps_date", "date", "2026-06-14", 1767225600],
		[
			"older_objectid_keeps_newer",
			"objectid",
			"65f0c0c0a1b2c3d4e5f60002",
			"65f0c0c0a1b2c3d4e5f60001",
		],
	] as [string, IncrementalFieldType, string | number, string | number][])(
		"test_promote_never_moves_last_value_backwards_across_cursor_encodings %s",
		(_name, fieldType, current, older) => {
			const { config, found } = promoteStagedIncrementalValues(
				makeConfig({
					incremental_field_type: fieldType,
					incremental_field_last_value: current,
					incremental_staged: { run_uuid: "run-1", last_value: older },
				}),
				"run-1",
			);
			expect(found).toBe(true);
			expect(config.incremental_field_last_value).toBe(current);
		},
	);

	it("test_promote_advances_an_epoch_cursor_to_a_newer_iso_cursor", () => {
		const { config } = promoteStagedIncrementalValues(
			makeConfig({
				incremental_field_type: "datetime",
				incremental_field_last_value: 1767225600,
				incremental_staged: { run_uuid: "run-1", last_value: "2026-06-14T00:00:00+00:00" },
			}),
			"run-1",
		);
		expect(config.incremental_field_last_value).toBe("2026-06-14T00:00:00+00:00");
	});

	it("test_promote_keeps_newest_when_cursors_cannot_be_ordered", () => {
		const { config, found } = promoteStagedIncrementalValues(
			makeConfig({
				incremental_field_type: null,
				incremental_field_last_value: "aaa",
				incremental_staged: { run_uuid: "run-1", last_value: "bbb" },
			}),
			"run-1",
		);
		expect(found).toBe(true);
		expect(config.incremental_field_last_value).toBe("bbb");
	});

	it("test_promote_rejects_a_run_uuid_with_no_slot_anywhere", () => {
		const { config, found } = promoteStagedIncrementalValues(
			makeConfig({
				incremental_staged: { run_uuid: "run-2", last_value: 10 },
				incremental_staged_pending: [{ run_uuid: "run-1", last_value: 42 }],
			}),
			"run-WRONG",
		);
		expect(found).toBe(false);
		expect(config).not.toHaveProperty("incremental_field_last_value");
	});

	it("test_stage_merges_when_same_run_uuid", () => {
		let config = stageIncrementalFieldValue(makeConfig(), "run-1", null, 10);
		config = stageIncrementalFieldValue(config, "run-1", 42);
		expect(config.incremental_staged).toEqual({
			run_uuid: "run-1",
			earliest_value: 10,
			last_value: 42,
		});
	});

	it("test_promote_moves_last_value_to_live", () => {
		const { config, found } = promoteStagedIncrementalValues(
			makeConfig({ incremental_staged: { run_uuid: "run-1", last_value: 42 } }),
			"run-1",
		);
		expect(found).toBe(true);
		expect(config.incremental_field_last_value).toBe(42);
		expect(config).not.toHaveProperty("incremental_staged");
	});

	it("test_promote_moves_earliest_value_to_live", () => {
		const { config, found } = promoteStagedIncrementalValues(
			makeConfig({ incremental_staged: { run_uuid: "run-1", earliest_value: 5 } }),
			"run-1",
		);
		expect(found).toBe(true);
		expect(config.incremental_field_earliest_value).toBe(5);
	});

	it("test_promote_rejects_wrong_run_uuid", () => {
		const { config, found } = promoteStagedIncrementalValues(
			makeConfig({ incremental_staged: { run_uuid: "run-1", last_value: 42 } }),
			"run-WRONG",
		);
		expect(found).toBe(false);
		expect(config).not.toHaveProperty("incremental_field_last_value");
	});

	it("test_promote_merges_the_source_cursor_with_the_current_value", () => {
		const currentCursor = { kind: "kafka", data: { offsets: { "0": 50 } } };
		let config = makeConfig({ source_cursor: currentCursor });
		config = stageIncrementalFieldValue(config, "run-1", 42);
		config = stageSourceCursor(config, "run-1", { kind: "kafka", data: { offsets: { "0": 10 } } });
		const promoted = promoteStagedIncrementalValues(config, "run-1", mergeKafkaOffsets);
		expect(promoted.found).toBe(true);
		expect(promoted.config.source_cursor).toEqual(currentCursor);
		expect(promoted.config.incremental_field_last_value).toBe(42);
		expect(promoted.config).not.toHaveProperty("incremental_staged");
	});

	it("test_an_older_displaced_source_cursor_cannot_replace_a_newer_cursor", () => {
		const newerCursor = { kind: "kafka", data: { offsets: { "0": 20 } } };
		const { config, found } = promoteStagedIncrementalValues(
			makeConfig({
				source_cursor: newerCursor,
				incremental_staged_pending: [
					{ run_uuid: "run-1", source_cursor: { kind: "kafka", data: { offsets: { "0": 10 } } } },
				],
			}),
			"run-1",
			mergeKafkaOffsets,
		);
		expect(found).toBe(true);
		expect(config.source_cursor).toEqual(newerCursor);
	});

	it("test_promote_returns_false_when_no_staged", () => {
		expect(promoteStagedIncrementalValues(makeConfig(), "run-1").found).toBe(false);
	});

	it("test_reset_pipeline_clears_staged", () => {
		const config = resetSyncTypeConfig(
			makeConfig({
				incremental_staged: { run_uuid: "run-1", last_value: 42 },
				incremental_staged_pending: [{ run_uuid: "run-0", last_value: 1 }],
			}),
		);
		expect(config).not.toHaveProperty("incremental_staged");
		expect(config).not.toHaveProperty("incremental_staged_pending");
	});

	it("needs a merger to promote onto a stored source cursor, and changes nothing without one (from the code)", () => {
		const config = stageSourceCursor(makeConfig({ source_cursor: { at: 1 } }), "run-1", { at: 2 });
		expect(() => promoteStagedIncrementalValues(config, "run-1")).toThrow(
			"Source cursor promotion requires a merger when a cursor is already stored",
		);
		expect(config.incremental_staged).toEqual({ run_uuid: "run-1", source_cursor: { at: 2 } });
	});
});

describe("TestStagedIncrementalCursorStaleWriters", () => {
	it("test_two_stale_instances_of_one_run_keep_each_others_entries", () => {
		// Each write merges onto what the last one left, as under the row lock.
		let config = makeConfig();
		config = stageIncrementalFieldValue(config, "run-a1", null, 5);
		config = stageIncrementalFieldValue(config, "run-a2", null, 7);
		config = stageIncrementalFieldValue(config, "run-a1", 42);
		expect(config.incremental_staged).toEqual({
			run_uuid: "run-a1",
			earliest_value: 5,
			last_value: 42,
		});
		expect(config.incremental_staged_pending).toEqual([{ run_uuid: "run-a2", earliest_value: 7 }]);

		let promoted = promoteStagedIncrementalValues(config, "run-a1");
		expect(promoted.found).toBe(true);
		promoted = promoteStagedIncrementalValues(promoted.config, "run-a2");
		expect(promoted.found).toBe(true);
		expect(promoted.config.incremental_field_last_value).toBe(42);
		expect(promoted.config.incremental_field_earliest_value).toBe(5);
		expect(promoted.config).not.toHaveProperty("incremental_staged");
		expect(promoted.config).not.toHaveProperty("incremental_staged_pending");
	});
});

describe("test_models.py: resets", () => {
	it.each([
		[{ source_cursor: { kind: "postgres_xmin", data: { ceiling_xid: 100 } } }],
		[{ xmin_last_value: 100, xmin_ceiling: 4294967396, xmin_num_wraparound: 1 }],
	] as [SyncTypeConfig][])("test_reset_pipeline_clears_the_source_cursor %j", (before) => {
		const after = resetSyncTypeConfig(before);
		expect(Object.keys(after).filter((key) => key in before)).toEqual([]);
	});

	it("test_reset_pipeline_preserves_partition_overrides_but_clears_auto_detected", () => {
		const after = resetSyncTypeConfig({
			partition_count: 72,
			partition_count_override: 10,
			partition_size_override: 5,
			partitioning_enabled: true,
			partition_mode: "md5",
		});
		expect(after).toEqual({ partition_count_override: 10, partition_size_override: 5 });
	});

	it("test_reset_pipeline_preserves_partition_mode_override", () => {
		const after = resetSyncTypeConfig({
			partition_mode: "md5",
			partitioning_keys: ["record_id", "action_date"],
			partition_count: 30,
			partition_mode_override: "datetime",
			partitioning_keys_override: ["action_date"],
			partition_format: "month",
			partitioning_enabled: true,
		});
		// partition_format is never reset, so the datetime granularity carries into the resync.
		expect(after).toEqual({
			partition_mode_override: "datetime",
			partitioning_keys_override: ["action_date"],
			partition_format: "month",
		});
	});

	it("reads reset_pipeline as PostHog does (from the code)", () => {
		expect(resetPipelineRequested({ reset_pipeline: true })).toBe(true);
		expect(resetPipelineRequested({ reset_pipeline: "True" })).toBe(true);
		expect(resetPipelineRequested({ reset_pipeline: "yes" })).toBe(false);
		expect(resetPipelineRequested(null)).toBe(false);
	});
});

describe("test_models.py: sync types and blocked syncs", () => {
	it.each([
		["xmin", true],
		["incremental", true],
		["append", true],
		["webhook", true],
		["cdc", true],
		["full_refresh", false],
		[null, false],
	] as [SyncType | null, boolean][])(
		"test_table_row_count_is_cumulative %s",
		(syncType, expected) => {
			expect(tableRowCountIsCumulative(syncType)).toBe(expected);
		},
	);

	it.each([
		["friendly_missing", MISSING_PRIMARY_KEY_DISABLED_MESSAGE, "missing_primary_key"],
		["friendly_duplicate", DUPLICATE_PRIMARY_KEY_DISABLED_MESSAGE, "duplicate_primary_key"],
		[
			"raw_missing",
			`MissingPrimaryKeysException: ${MISSING_PRIMARY_KEYS_RAW_ERROR}`,
			"missing_primary_key",
		],
		[
			"raw_duplicate",
			`DuplicatePrimaryKeysException: ${DUPLICATE_PRIMARY_KEYS_RAW_ERROR}. Primary keys being used are: ['id']`,
			"duplicate_primary_key",
		],
		["unrelated_failure", "Your SSH tunnel credentials are not valid", null],
		["healthy_schema", null, null],
	])(
		"TestIncrementalSyncBlocked: test_only_a_key_failure_reports_a_blocked_sync %s",
		(_name, error, expected) => {
			expect(incrementalSyncBlockedReason(error)).toBe(expected);
		},
	);

	it("TestIncrementalSyncBlocked: test_blocked_markers_match_the_raised_errors", () => {
		// arrow_utils.py's MISSING_PRIMARY_KEYS_ERROR and DUPLICATE_PRIMARY_KEYS_ERROR.
		expect(MISSING_PRIMARY_KEYS_RAW_ERROR).toBe("Primary key required for incremental syncs");
		expect(DUPLICATE_PRIMARY_KEYS_RAW_ERROR).toBe("The primary keys for this table are not unique");
	});
});

describe("cursor comparison (from the code, each answer PostHog's under Python 3.14.7)", () => {
	it.each([
		[5, 10, "integer", -1],
		["5", "10", "integer", null],
		[true, 1, "integer", null],
		["2026-06-14T00:00:00", "2026-06-14T00:00:00+00:00", "datetime", null],
		["2026-06-14T00:00:00+02:00", "2026-06-13T23:00:00+00:00", "datetime", -1],
		["abc", "abcd", "objectid", null],
		[1767225600000, "2026-06-14T00:00:00+00:00", "datetime", null],
		[1767225600.5, "2026-01-01T00:00:00.500000+00:00", "datetime", 0],
		["2026-01-01T10:00:00", "2026-01-01", "date", 0],
		["4294967296", "4294967295", "xid", null],
	] as [CursorValue, CursorValue, IncrementalFieldType, number | null][])(
		"%j against %j as %s",
		(current, candidate, fieldType, expected) => {
			expect(compareCursorValues(current, candidate, fieldType)).toBe(expected);
		},
	);

	it("stores what a source hands it as PostHog does", () => {
		expect(serializeCursorValue(datetime(2024, 6, 14, 15, 33, 31, 120000, UTC), "timestamp")).toBe(
			"2024-06-14T15:33:31.120000+00:00",
		);
		expect(serializeCursorValue(new Date("2024-06-14T15:33:31.120Z"), "datetime")).toBe(
			"2024-06-14T15:33:31.120000+00:00",
		);
		expect(serializeCursorValue("42", "integer")).toBe(42);
		expect(() => serializeCursorValue("4.2", "integer")).toThrow("invalid literal for int()");
		expect(serializeCursorValue(date(2024, 6, 14), "date")).toBe("2024-06-14");
		expect(serializeCursorValue(datetime(2024, 6, 14, 1, 2, 3), "date")).toBe(
			"2024-06-14 01:02:03",
		);
		expect(serializeCursorValue(4294967296, "xid")).toBe("4294967296");
		expect(serializeCursorValue(true, "datetime")).toBe("True");
	});
});
