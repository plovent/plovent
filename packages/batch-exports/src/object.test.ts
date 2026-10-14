/**
 * The batch exports object's work, over `node:sqlite` and a stand-in for
 * the Workflows it starts: the schedule, PostHog's after-run rules
 * (`products/batch_exports/backend/tests/temporal/test_run_updates.py` at
 * `6e7cc9f`: the outcome logged, the export paused at three failures in its
 * window, its backfills cancelled), and backfills one interval at a time
 * (`tests/temporal/backfills/test_backfill_schedule.py`).
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { BatchExports, failureWindow, type RunStarter } from "./object.ts";
import type { BatchExport } from "./types.ts";

const at = (iso: string) => Date.parse(iso);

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
		created_at: at("2024-01-01T00:00:00Z"),
		last_updated_at: at("2024-01-01T00:00:00Z"),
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

function setup(start = "2024-01-01T00:00:00Z") {
	let now = at(start);
	const started: string[] = [];
	const stopped: string[] = [];
	const starter: RunStarter = {
		start: async ({ runId }) => void started.push(runId),
		stop: async (runId) => void stopped.push(runId),
	};
	let n = 0;
	const work = new BatchExports(
		nodeSql(),
		"p",
		starter,
		() => now,
		() => `id-${++n}`,
	);
	return { work, started, stopped, setNow: (iso: string) => (now = at(iso)) };
}

describe("the schedule", () => {
	it("starts each run due, and says when the next is", async () => {
		const { work, started, setNow } = setup();
		await work.put(exported());
		setNow("2024-01-01T02:20:00Z");
		expect(await work.tick()).toBe(at("2024-01-01T03:15:00Z"));
		expect(started).toHaveLength(2);
		expect(
			work.state
				.runs("e1")
				.map((run) => [new Date(run.data_interval_end).toISOString(), run.status]),
		).toEqual([
			["2024-01-01T02:00:00.000Z", "Starting"],
			["2024-01-01T01:00:00.000Z", "Starting"],
		]);
	});
});

describe("after a run (test_run_updates)", () => {
	async function failing(work: BatchExports, setNow: (iso: string) => unknown, hours: number) {
		await work.put(exported());
		setNow(`2024-01-01T${String(hours).padStart(2, "0")}:20:00Z`);
		await work.tick();
		const runs = work.state.runs("e1").reverse();
		for (const [index, run] of runs.entries()) {
			setNow(`2024-01-02T00:${String(index).padStart(2, "0")}:00Z`);
			await work.startRun(run.id);
			await work.finishRun(run.id, { status: "Failed", latest_error: "S3Error: denied" });
		}
		return runs;
	}

	it("logs a completed run's outcome", async () => {
		const { work, setNow } = setup();
		await work.put(exported());
		setNow("2024-01-01T01:20:00Z");
		await work.tick();
		const [run] = work.state.runs("e1");
		await work.startRun(run?.id as string);
		await work.finishRun(run?.id as string, {
			status: "Completed",
			records_completed: 7,
			bytes_exported: 70,
		});
		expect(work.state.run(run?.id as string)).toMatchObject({
			status: "Completed",
			records_completed: 7,
			bytes_exported: 70,
		});
		expect(work.state.logs("e1", { limit: 10, after: 0 }).map((log) => log.message)).toEqual([
			"Batch export for range 2024-01-01T00:00:00+00:00 - 2024-01-01T01:00:00+00:00 finished successfully with 7 records exported",
		]);
	});

	it("pauses an export three of whose last runs failed", async () => {
		const { work, setNow } = setup();
		await failing(work, setNow, 3);
		expect(work.state.get("e1")?.paused).toBe(true);
		expect(work.state.get("e1")?.last_paused_at).not.toBeNull();
		expect(work.state.logs("e1", { limit: 1, after: 0, levels: ["WARN"] })[0]?.message).toBe(
			"Batch export was paused due to exceeding failure threshold of 3 failures in the last 24 runs",
		);
	});

	it("does not pause at two failures", async () => {
		const { work, setNow } = setup();
		await failing(work, setNow, 2);
		expect(work.state.get("e1")?.paused).toBe(false);
	});

	it("counts only failures in its window, by interval", () => {
		expect(
			["hour", "day", "week", "every 5 minutes", "every 15 minutes"].map((interval) =>
				failureWindow(interval as never),
			),
		).toEqual([24, 7, 4, 12, 4]);
	});
});

describe("backfills (test_backfill_schedule)", () => {
	it("runs its intervals one at a time, then completes with their records", async () => {
		const { work, started } = setup("2024-02-01T00:00:00Z");
		await work.put(exported());
		const backfill = await work.createBackfill(
			"e1",
			at("2024-01-01T00:00:00Z"),
			at("2024-01-01T03:00:00Z"),
		);
		expect(started).toHaveLength(1);
		expect(work.progress(backfill)).toEqual({ total_runs: 3, finished_runs: 0, progress: 0 });
		for (let index = 0; index < 3; index++) {
			const run = work.state.backfillRuns(backfill.id).at(-1);
			expect(run?.data_interval_end).toBe(at(`2024-01-01T0${index + 1}:00:00Z`));
			expect(run?.backfill_id).toBe(backfill.id);
			await work.startRun(run?.id as string);
			await work.finishRun(run?.id as string, { status: "Completed", records_completed: 5 });
		}
		expect(started).toHaveLength(3);
		const done = work.state.backfill(backfill.id);
		expect(done).toMatchObject({ status: "Completed", total_records_count: 15 });
		expect(work.progress(done as never)).toEqual({ total_runs: 3, finished_runs: 3, progress: 1 });
	});

	it("moves on past a failed run", async () => {
		const { work } = setup("2024-02-01T00:00:00Z");
		await work.put(exported());
		const backfill = await work.createBackfill(
			"e1",
			at("2024-01-01T00:00:00Z"),
			at("2024-01-01T02:00:00Z"),
		);
		const first = work.state.backfillRuns(backfill.id)[0];
		await work.startRun(first?.id as string);
		await work.finishRun(first?.id as string, {
			status: "Failed",
			latest_error: "S3Error: denied",
		});
		expect(work.state.backfillRuns(backfill.id)).toHaveLength(2);
	});

	it("is cancelled with its running run", async () => {
		const { work, stopped } = setup("2024-02-01T00:00:00Z");
		await work.put(exported());
		const backfill = await work.createBackfill(
			"e1",
			at("2024-01-01T00:00:00Z"),
			at("2024-01-01T05:00:00Z"),
		);
		const cancelled = await work.cancelBackfill(backfill.id);
		expect(cancelled?.status).toBe("Cancelled");
		expect(stopped).toHaveLength(1);
		expect(work.state.backfillRuns(backfill.id).map((run) => run.status)).toEqual(["Cancelled"]);
	});
});

describe("unending backfills (backfill_batch_export.py: no end_at)", () => {
	const done = async (
		work: BatchExports,
		id: string,
		status: "Completed" | "Failed" = "Completed",
	) => {
		const run = work.state.backfillRuns(id).at(-1);
		await work.startRun(run?.id as string);
		await work.finishRun(
			run?.id as string,
			status === "Completed"
				? { status, records_completed: 1 }
				: { status, latest_error: "S3Error: denied" },
		);
	};
	const windows = (work: BatchExports, id: string) =>
		work.state
			.backfillRuns(id)
			.map((run) => [
				run.data_interval_start === null ? null : new Date(run.data_interval_start).toISOString(),
				new Date(run.data_interval_end).toISOString(),
			])
			.sort((a, b) => String(a[1]).localeCompare(String(b[1])));

	it("test_backfill_batch_export_workflow_no_end_at", async () => {
		// PostHog's clock read 00:12:12 for two runs; a run here waits 15 minutes past its end, as
		// the schedule's do, so the same two runs at 00:27:12.
		const { work } = setup("2023-01-01T00:27:12Z");
		await work.put(exported({ interval: "every 5 minutes", paused: true }));
		const backfill = await work.createBackfill("e1", at("2023-01-01T00:00:00Z"), null);
		await done(work, backfill.id);
		await done(work, backfill.id);
		expect(windows(work, backfill.id)).toEqual([
			["2023-01-01T00:00:00.000Z", "2023-01-01T00:05:00.000Z"],
			["2023-01-01T00:05:00.000Z", "2023-01-01T00:10:00.000Z"],
		]);
		expect(work.state.backfill(backfill.id)).toMatchObject({ status: "Completed" });
		expect(work.state.get("e1")?.paused).toBe(false);
	});

	it("pauses the export while it runs, and hands it on to its schedule exactly where it stopped", async () => {
		const { work, setNow } = setup("2024-01-01T05:20:00Z");
		await work.put(exported());
		const backfill = await work.createBackfill("e1", at("2024-01-01T00:00:00Z"), null);
		expect(work.state.get("e1")?.paused).toBe(true);
		// Paused meanwhile: the schedule makes nothing.
		expect(await work.tick()).toBeNull();
		for (let n = 0; n < 5; n++) await done(work, backfill.id);
		expect(windows(work, backfill.id).at(-1)).toEqual([
			"2024-01-01T04:00:00.000Z",
			"2024-01-01T05:00:00.000Z",
		]);
		expect(work.state.backfill(backfill.id)).toMatchObject({ status: "Completed" });
		expect(work.state.get("e1")?.paused).toBe(false);
		// The next interval, from where the backfill stopped: nothing skipped, nothing run twice.
		setNow("2024-01-01T06:20:00Z");
		await work.tick();
		const scheduled = work.state.runs("e1").filter((run) => run.backfill_id === null);
		expect(scheduled.map((run) => [run.data_interval_start, run.data_interval_end])).toEqual([
			[at("2024-01-01T05:00:00Z"), at("2024-01-01T06:00:00Z")],
		]);
		expect(work.state.logs("e1", { limit: 50, after: 0 }).map((log) => log.message)).toContain(
			"Backfill caught up at 2024-01-01T05:00:00+00:00: the batch export was unpaused, its schedule going on from there",
		);
	});

	it("from the beginning of time, everyone to the latest settled run end, then each run end as it settles", async () => {
		const { work, setNow } = setup("2024-01-01T05:20:00Z");
		await work.put(exported({ model: "persons" }));
		const backfill = await work.createBackfill("e1", null, null);
		expect(windows(work, backfill.id)).toEqual([[null, "2024-01-01T05:00:00.000Z"]]);
		// Everyone took a while: the hour since has settled by the time it is done.
		setNow("2024-01-01T06:30:00Z");
		await done(work, backfill.id);
		expect(windows(work, backfill.id).at(-1)).toEqual([
			"2024-01-01T05:00:00.000Z",
			"2024-01-01T06:00:00.000Z",
		]);
		await done(work, backfill.id);
		expect(work.state.backfill(backfill.id)).toMatchObject({ status: "Completed" });
		expect(work.state.watermark("e1")).toBe(at("2024-01-01T06:00:00Z"));
	});

	it("unpaused by hand meanwhile, goes on only to where the schedule took over", async () => {
		const { work, setNow } = setup("2024-01-01T05:20:00Z");
		await work.put(exported());
		const backfill = await work.createBackfill("e1", at("2024-01-01T00:00:00Z"), null);
		await work.put({ ...(work.state.get("e1") as BatchExport), paused: false });
		for (let n = 0; n < 5; n++) await done(work, backfill.id);
		expect(windows(work, backfill.id)).toHaveLength(5);
		expect(work.state.backfill(backfill.id)).toMatchObject({ status: "Completed" });
		// The schedule's first run starts where the backfill's last ended.
		setNow("2024-01-01T06:20:00Z");
		await work.tick();
		const scheduled = work.state.runs("e1").filter((run) => run.backfill_id === null);
		expect(scheduled.map((run) => run.data_interval_start)).toEqual([at("2024-01-01T05:00:00Z")]);
	});

	it("cancelled, leaves the export paused", async () => {
		const { work } = setup("2024-01-01T05:20:00Z");
		await work.put(exported());
		const backfill = await work.createBackfill("e1", at("2024-01-01T00:00:00Z"), null);
		await work.cancelBackfill(backfill.id);
		expect(work.state.backfill(backfill.id)).toMatchObject({ status: "Cancelled" });
		expect(work.state.get("e1")?.paused).toBe(true);
	});

	it("is cancelled at the failure threshold, though its export was paused, as PostHog's are", async () => {
		const { work } = setup("2024-01-01T05:20:00Z");
		await work.put(exported());
		const backfill = await work.createBackfill("e1", at("2024-01-01T00:00:00Z"), null);
		for (let n = 0; n < 3; n++) await done(work, backfill.id, "Failed");
		expect(work.state.backfill(backfill.id)).toMatchObject({ status: "Cancelled" });
		expect(windows(work, backfill.id)).toHaveLength(3);
		expect(work.state.get("e1")?.paused).toBe(true);
	});
});

describe("deleting", () => {
	it("cancels the export's running runs, and a run started after does nothing", async () => {
		const { work, stopped, setNow } = setup();
		await work.put(exported());
		setNow("2024-01-01T01:20:00Z");
		await work.tick();
		const [run] = work.state.runs("e1");
		expect(await work.delete("e1")).toBe(true);
		expect(stopped).toEqual([run?.id]);
		expect(await work.startRun(run?.id as string)).toBeNull();
		expect(work.state.get("e1")?.deleted).toBe(true);
	});
});
