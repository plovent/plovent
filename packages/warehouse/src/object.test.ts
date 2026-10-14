/**
 * The imports object's work over `node:sqlite`, with a stand-in for the
 * Workflows it starts: schedules made from a schema's settings and run at
 * once, a run skipped while the last is going, and PostHog's after-run rules
 * (`temporal/data_imports/external_data_job.py` at `6e7cc9f`): the job's
 * terminal status absorbing, a completed run's `last_synced_at` and latch, a
 * failure retrying cannot mend turning the schema off, and a cancel.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type SyncParams, type SyncStarter, SYNC_CANCELLED_MESSAGE, Warehouse } from "./object.ts";
import type { WarehouseSchema } from "./records.ts";
import { schema, source } from "./records.fixture.ts";

const at = (iso: string) => Date.parse(iso);

function setup(start = "2026-10-01T00:30:00Z") {
	let now = at(start);
	const started: SyncParams[] = [];
	const stopped: string[] = [];
	const starter: SyncStarter = {
		start: async (params) => void started.push(params),
		stop: async (jobId) => void stopped.push(jobId),
	};
	let n = 0;
	const work = new Warehouse(
		nodeSql(),
		"p",
		starter,
		() => now,
		() => `id-${++n}`,
	);
	work.state.putSource(source());
	return { work, started, stopped, setNow: (iso: string) => (now = at(iso)) };
}

describe("schedules", () => {
	it("makes a schema's schedule from its time of day, and runs it at once when asked", async () => {
		const { work, started } = setup();
		work.state.putSchema(schema());
		const job = await work.schedule("sch-1", { runNow: true, by: "admin" });
		expect(job).toMatchObject({ status: "Running", schema_id: "sch-1", created_by: "admin" });
		expect(started).toEqual([
			{ project: "p", sourceId: "src-1", schemaId: "sch-1", jobId: job?.id },
		]);
		expect(work.state.schema("sch-1")?.status).toBe("Running");
		// Every six hours from one o'clock today, the schedule's start: the first at 01:00.
		expect(work.state.scheduleOf("sch-1").nextRunAt).toBe(at("2026-10-01T01:00:00Z"));
	});

	it("starts each run due, and skips one while the last is still running", async () => {
		const { work, started, setNow } = setup();
		work.state.putSchema(schema());
		await work.schedule("sch-1");
		setNow("2026-10-01T01:00:00Z");
		expect(await work.tick()).toBe(at("2026-10-01T07:00:00Z"));
		expect(started).toHaveLength(1);
		setNow("2026-10-01T07:00:00Z");
		await work.tick();
		// The 01:00 run is still going: 07:00's is skipped, as an overlap is.
		expect(started).toHaveLength(1);
		expect(work.state.scheduleOf("sch-1").nextRunAt).toBe(at("2026-10-01T13:00:00Z"));
	});

	it("stops a schema's schedule once it is off", async () => {
		const { work } = setup();
		work.state.putSchema(schema({ should_sync: false }));
		await work.schedule("sch-1");
		expect(work.state.scheduleOf("sch-1")).toEqual({ schedule: null, nextRunAt: null });
		expect(work.state.nextDue()).toBeNull();
	});
});

describe("a run's end (PostHog's after-run rules)", () => {
	async function running() {
		const ctx = setup();
		ctx.work.state.putSchema(schema());
		const job = await ctx.work.startSync("sch-1", { by: null });
		return { ...ctx, job: job as NonNullable<typeof job> };
	}

	it("counts committed rows, moves the cursor, and registers the table", async () => {
		const { work, job } = await running();
		work.committed(job.id, {
			rows: 3,
			last: 1_700_000_300,
			earliest: 1_700_000_100,
			table: {
				name: "stripe_charge",
				namespace: "warehouse",
				table: "stripe_charge",
				external_data_source_id: "src-1",
				columns: { id: { hogql: "StringDatabaseField", iceberg: "string", valid: true } },
				column_order: ["id"],
				row_count: 3,
				created_via: "source",
			},
		});
		work.committed(job.id, { rows: 2, last: 1_700_000_200, earliest: 1_700_000_050 });
		const kept = work.state.schema("sch-1");
		expect(kept?.sync_type_config).toMatchObject({
			incremental_field_last_value: 1_700_000_300,
			incremental_field_earliest_value: 1_700_000_050,
		});
		expect(work.state.job(job.id)?.rows_synced).toBe(5);
		expect(work.state.table(kept?.table_id as string)?.name).toBe("stripe_charge");
	});

	it("completes: the schema's last sync is when the job began, and its first sync latched", async () => {
		const { work, job, setNow } = await running();
		setNow("2026-10-01T00:45:00Z");
		await work.finishJob(job.id, { status: "Completed" });
		expect(work.state.schema("sch-1")).toMatchObject({
			status: "Completed",
			last_synced_at: job.created_at,
			initial_sync_complete: true,
			latest_error: null,
		});
		// A job's end is absorbing.
		expect(
			await work.finishJob(job.id, { status: "Failed", error: "late", nonRetryable: false }),
		).toBeNull();
		expect(work.state.job(job.id)?.status).toBe("Completed");
	});

	it("turns the schema off after a failure retrying cannot mend, and keeps it on after one it can", async () => {
		const { work, job } = await running();
		await work.finishJob(job.id, {
			status: "Failed",
			error: "Your API key is invalid",
			nonRetryable: true,
		});
		expect(work.state.schema("sch-1")).toMatchObject({
			status: "Failed",
			should_sync: false,
			latest_error: "Your API key is invalid",
		});
		expect(work.state.schema("sch-1")?.auto_disabled_at).not.toBeNull();
		expect(work.state.scheduleOf("sch-1").nextRunAt).toBeNull();

		const other = await running();
		await other.work.finishJob(other.job.id, {
			status: "Failed",
			error: "Rate limited",
			nonRetryable: false,
		});
		expect(other.work.state.schema("sch-1")).toMatchObject({
			status: "Failed",
			should_sync: true,
			auto_disabled_at: null,
		});
	});

	it("cancels: the job failed with PostHog's message, then its Workflow stopped", async () => {
		const { work, job, stopped } = await running();
		await work.cancel("sch-1");
		expect(work.state.job(job.id)).toMatchObject({
			status: "Failed",
			latest_error: SYNC_CANCELLED_MESSAGE,
		});
		expect(stopped).toEqual([job.id]);
	});

	it("does not start a job for a schema whose source is gone, and gives a run whose schema went none to run", async () => {
		const { work, job } = await running();
		work.state.putSchema({ ...(work.state.schema("sch-1") as WarehouseSchema), deleted: true });
		expect(work.startJob(job.id)).toBeNull();
		expect(work.state.job(job.id)?.status).toBe("Failed");
	});
});

describe("resets (reset_pipeline and the scheduled full refresh)", () => {
	it("drops the watermarks once, however often the run is asked to begin, and clears the flag when it completes", async () => {
		const { work } = setup();
		work.state.putSchema(
			schema({
				sync_type_config: {
					incremental_field: "created",
					incremental_field_type: "integer",
					incremental_field_last_value: 20,
					reset_pipeline: true,
				},
				initial_sync_complete: true,
			}),
		);
		const job = (await work.startSync("sch-1", { by: null })) as NonNullable<
			Awaited<ReturnType<typeof work.startSync>>
		>;
		expect(work.startJob(job.id)?.schema.sync_type_config).toEqual({
			incremental_field: "created",
			incremental_field_type: "integer",
			reset_pipeline: true,
		});
		expect(work.state.schema("sch-1")?.initial_sync_complete).toBe(false);
		// The run moves its watermark; a replay that asks again drops nothing.
		work.committed(job.id, { rows: 1, last: 30 });
		expect(work.startJob(job.id)?.schema.sync_type_config.incremental_field_last_value).toBe(30);
		await work.finishJob(job.id, { status: "Completed" });
		expect(work.state.schema("sch-1")?.sync_type_config).toEqual({
			incremental_field: "created",
			incremental_field_type: "integer",
			incremental_field_last_value: 30,
		});
	});

	it("takes the scheduled full refresh when due, and restarts its clock when it completes", async () => {
		const { work, setNow } = setup("2026-10-08T00:30:00Z");
		work.state.putSchema(
			schema({
				full_refresh_interval_days: 7,
				next_full_refresh_at: at("2026-10-08T01:00:00Z"),
				initial_sync_complete: true,
				sync_type_config: {
					incremental_field: "created",
					incremental_field_type: "integer",
					incremental_field_last_value: 20,
				},
			}),
		);
		const job = (await work.startSync("sch-1", { by: null })) as NonNullable<
			Awaited<ReturnType<typeof work.startSync>>
		>;
		// Due within the hour's slack: a routine full refresh, which keeps the first-sync latch.
		expect(work.startJob(job.id)?.job.reset).toBe(true);
		expect(work.state.schema("sch-1")?.initial_sync_complete).toBe(true);
		setNow("2026-10-08T00:40:00Z");
		await work.finishJob(job.id, { status: "Completed" });
		expect(work.state.schema("sch-1")?.next_full_refresh_at).toBe(at("2026-10-15T00:40:00Z"));
	});
});
