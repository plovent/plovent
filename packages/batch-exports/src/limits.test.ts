/**
 * The batch exports object's lists within a Durable Object's SQL limits,
 * over the stand-in that holds `node:sqlite` to them: an export's runs and
 * logs filtered by lists of any length, each bound as one JSON array, and a
 * log search past SQLite's 50-byte LIKE pattern found as written.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { BatchExportsState } from "./store.ts";
import type { BatchExport } from "./types.ts";

const NOW = Date.parse("2026-10-07T12:00:00Z");
const HOUR = 3_600_000;

/** 150 values, the first one used: past the 100 a statement binds. */
const many = (first: string) => [first, ...Array.from({ length: 149 }, (_, i) => `${first}${i}`)];

const exported: BatchExport = {
	id: "e1",
	name: "S3",
	model: "events",
	destination: {
		type: "S3Compatible",
		config: {
			bucket_name: "b",
			region: "auto",
			prefix: "",
			compression: null,
			file_format: "JSONLines",
			max_file_size_mb: null,
		},
		integration: null,
	},
	interval: "hour",
	paused: false,
	deleted: false,
	created_at: NOW,
	last_updated_at: NOW,
	last_paused_at: null,
	start_at: null,
	end_at: null,
	filters: null,
	timezone: "UTC",
	interval_offset: null,
	created_by: "admin",
};

describe("the batch exports object, past a statement's 100 values", () => {
	it("lists an export's runs of 150 statuses", () => {
		const state = new BatchExportsState(nodeSql());
		state.put(exported, NOW);
		let n = 0;
		for (let hour = 1; hour <= 3; hour++)
			state.createRun(exported, NOW + hour * HOUR, null, NOW, () => `run-${++n}`);
		expect(state.runs("e1", { statuses: many("Starting") }).map((run) => run.id)).toEqual([
			"run-3",
			"run-2",
			"run-1",
		]);
		expect(state.runs("e1", { statuses: many("Completed") })).toEqual([]);
	});

	it("filters an export's logs by 150 levels, and searches past a LIKE pattern", () => {
		const state = new BatchExportsState(nodeSql());
		const long = `upload to s3://exports/${"x".repeat(40)} failed: SlowDown`;
		state.log("e1", "run-1", "error", long, NOW);
		state.log("e1", "run-1", "info", "Exporting", NOW + 1);
		const query = { limit: 100, after: NOW - 1 };
		expect(
			state.logs("e1", { ...query, levels: many("ERROR") }).map((line) => line.message),
		).toEqual([long]);
		expect(state.logs("e1", { ...query, search: long })).toHaveLength(1);
	});
});
