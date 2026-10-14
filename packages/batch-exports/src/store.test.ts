import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { BatchExportsState, keptText, MAX_KEPT_TEXT } from "./store.ts";
import type { BatchExport } from "./types.ts";

const at = (iso: string) => Date.parse(iso);
const NOW = at("2024-01-01T10:20:00Z");

function exported(overrides: Partial<BatchExport> = {}): BatchExport {
	return {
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
		...overrides,
	};
}

let ids = 0;
const newId = () => `run-${++ids}`;

describe("batch exports' store", () => {
	it("schedules from when an export is made: its first run the next interval end, once settled", () => {
		const state = new BatchExportsState(nodeSql());
		state.put(exported(), NOW);
		expect(state.nextDue()).toBe(at("2024-01-01T11:15:00Z"));
		expect(state.due(at("2024-01-01T11:14:59Z"), newId)).toEqual([]);
		const [run] = state.due(at("2024-01-01T11:15:00Z"), newId);
		expect(run).toMatchObject({
			status: "Starting",
			data_interval_start: at("2024-01-01T10:00:00Z"),
			data_interval_end: at("2024-01-01T11:00:00Z"),
		});
		expect(state.nextDue()).toBe(at("2024-01-01T12:15:00Z"));
	});

	it("catches up the runs it missed, oldest first, and makes each once", () => {
		const state = new BatchExportsState(nodeSql());
		state.put(exported(), NOW);
		const made = state.due(at("2024-01-01T14:20:00Z"), newId);
		expect(made.map((run) => new Date(run.data_interval_end).toISOString())).toEqual([
			"2024-01-01T11:00:00.000Z",
			"2024-01-01T12:00:00.000Z",
			"2024-01-01T13:00:00.000Z",
			"2024-01-01T14:00:00.000Z",
		]);
		expect(state.due(at("2024-01-01T14:20:00Z"), newId)).toEqual([]);
		expect(state.createRun(exported(), at("2024-01-01T12:00:00Z"), null, NOW, newId)).toBeNull();
	});

	it("makes nothing due for a paused or deleted export, and resumes from the unpause", () => {
		const state = new BatchExportsState(nodeSql());
		state.put(exported({ paused: true }), NOW);
		expect(state.due(at("2024-01-02T00:00:00Z"), newId)).toEqual([]);
		expect(state.nextDue()).toBeNull();
		state.put(exported(), at("2024-01-02T00:00:00Z"));
		expect(state.nextDue()).toBe(at("2024-01-02T01:15:00Z"));
	});

	it("records a run's end, and lists runs newest first", () => {
		const state = new BatchExportsState(nodeSql());
		state.put(exported(), NOW);
		const [first, second] = state.due(at("2024-01-01T12:20:00Z"), newId);
		state.updateRun(
			first?.id as string,
			{ status: "Completed", records_completed: 10, bytes_exported: 100 },
			at("2024-01-01T12:21:00Z"),
		);
		state.updateRun(
			second?.id as string,
			{ status: "Failed", latest_error: "S3Error: no\u0000" },
			at("2024-01-01T12:22:00Z"),
		);
		expect(state.run(first?.id as string)).toMatchObject({
			status: "Completed",
			records_completed: 10,
			finished_at: at("2024-01-01T12:21:00Z"),
		});
		expect(state.run(second?.id as string)?.latest_error).toBe("S3Error: no");
		expect(state.runs("e1", { statuses: ["Failed"] }).map((run) => run.id)).toEqual([second?.id]);
	});

	it("keeps logs, newest first", () => {
		const state = new BatchExportsState(nodeSql());
		state.log("e1", "r1", "info", "Batch exporting range", NOW);
		state.log("e1", "r1", "error", "Batch export failed", NOW + 1);
		expect(state.logs("e1", { limit: 10, after: 0, levels: ["ERROR"] })).toEqual([
			{
				log_source_id: "e1",
				instance_id: "r1",
				timestamp: new Date(NOW + 1).toISOString(),
				level: "ERROR",
				message: "Batch export failed",
			},
		]);
	});

	it("cuts what it keeps of a run's error and of a log line, past what one row holds", () => {
		// 3 MB of a remote server's words: refused whole by a Durable Object's 2 MB, as `nodeSql` is.
		const remote = "x".repeat(3_000_000);
		const state = new BatchExportsState(nodeSql());
		state.put(exported(), NOW);
		const [run] = state.due(at("2024-01-01T11:20:00Z"), newId);
		state.updateRun(
			run?.id as string,
			{ status: "Failed", latest_error: `ClientError: ${remote}` },
			NOW,
		);
		const kept = state.run(run?.id as string)?.latest_error as string;
		expect(kept).toHaveLength(MAX_KEPT_TEXT);
		expect(kept.startsWith("ClientError: xxx")).toBe(true);
		expect(kept.endsWith("x... (truncated)")).toBe(true);
		state.log("e1", "r1", "error", `Batch export failed: ${remote}`, NOW);
		const [line] = state.logs("e1", { limit: 10, after: 0 });
		expect(line?.message).toHaveLength(MAX_KEPT_TEXT);
	});
});

describe("keptText", () => {
	it("keeps text up to 10,000 characters, and cuts the rest, marked, to exactly that", () => {
		const at = "a".repeat(MAX_KEPT_TEXT);
		expect(keptText(at)).toBe(at);
		const over = keptText(`${at}b`);
		expect(over).toHaveLength(MAX_KEPT_TEXT);
		expect(over).toBe(`${"a".repeat(MAX_KEPT_TEXT - 15)}... (truncated)`);
		// Cut again, unchanged: the store cuts what a run already cut.
		expect(keptText(over)).toBe(over);
	});

	it("never cuts inside a surrogate pair", () => {
		// An emoji's two halves astride the cut: both go.
		const text = `${"a".repeat(MAX_KEPT_TEXT - 16)}😀${"b".repeat(20)}`;
		expect(keptText(text)).toBe(`${"a".repeat(MAX_KEPT_TEXT - 16)}... (truncated)`);
	});
});
