/**
 * A project's batch exports' Durable Object: what PostHog keeps in Postgres
 * and Temporal for them. Its alarm is the schedule: when a run is due, it
 * makes the run and starts a Workflow instance to export it
 * (`workflow.ts`); the instance reports back here as it goes. A backfill
 * runs its intervals one at a time, the next made when one finishes or is
 * cancelled (`backfill_schedule`). After a run, PostHog's rules: its
 * outcome logged, and the export paused when three of its last runs failed
 * (24 hourly, 7 daily, 4 weekly, 12 every five minutes, 4 every fifteen),
 * its running backfills cancelled.
 */

import { pythonRound } from "@plovent/query";
import { objectSql, uuidT } from "@plovent/schema";
import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import {
	backfillRange,
	intervalMs,
	type Interval,
	lastRunEnd,
	nextRun,
	SETTLE_MS,
} from "./interval.ts";
import { isoformat } from "./rows.ts";
import type { Integration } from "./integrations.ts";
import { BatchExportsState, type RunsQuery, scheduleOf, type Sql } from "./store.ts";
import type { BatchExport, Backfill, Run, RunStatus } from "./types.ts";

/** PostHog's `failure_threshold`. */
export const FAILURE_THRESHOLD = 3;

/** PostHog's `failure_check_window`, by interval. */
export function failureWindow(interval: Interval): number {
	switch (interval) {
		case "hour":
			return 24;
		case "day":
			return 7;
		case "week":
			return 4;
		case "every 5 minutes":
			return 12;
		case "every 15 minutes":
			return 4;
	}
}

/** What starts a run's Workflow instance, and stops one. */
export interface RunStarter {
	start(params: { project: string; exportId: string; runId: string }): Promise<void>;
	stop(runId: string): Promise<void>;
}

const range = (run: Run) =>
	`${run.data_interval_start === null ? "START" : isoformat(run.data_interval_start)} - ${isoformat(run.data_interval_end)}`;

/** The object's work, over its SQL and a starter: what the Durable Object and the tests run. */
export class BatchExports {
	readonly state: BatchExportsState;
	private readonly project: string;
	private readonly starter: RunStarter;
	private readonly now: () => number;
	private readonly newId: () => string;

	constructor(
		sql: Sql,
		project: string,
		starter: RunStarter,
		now: () => number = Date.now,
		newId: () => string = () => uuidT(now()),
	) {
		this.state = new BatchExportsState(sql);
		this.project = project;
		this.starter = starter;
		this.now = now;
		this.newId = newId;
	}

	/** The schedule's tick: every run due made and started; when the next is due. */
	async tick(): Promise<number | null> {
		for (const run of this.state.due(this.now(), this.newId)) {
			await this.starter.start({
				project: this.project,
				exportId: run.batch_export_id,
				runId: run.id,
			});
		}
		return this.state.nextDue();
	}

	/** A run's Workflow begins: the run `Running`, with its export; null where it is not to run. */
	async startRun(runId: string): Promise<{ run: Run; exported: BatchExport } | null> {
		const run = this.state.run(runId);
		if (!run) return null;
		const exported = this.state.get(run.batch_export_id);
		if (!exported || exported.deleted || run.status === "Cancelled") {
			if (run.status !== "Cancelled")
				this.state.updateRun(runId, { status: "Cancelled" }, this.now());
			return null;
		}
		if (["Completed", "Failed"].includes(run.status)) return null;
		const running = this.state.updateRun(runId, { status: "Running" }, this.now()) as Run;
		return { run: running, exported };
	}

	/** A run's Workflow ends: its outcome kept and logged, PostHog's after-run rules applied. */
	async finishRun(
		runId: string,
		change: {
			status: "Completed" | "Failed" | "FailedRetryable" | "Cancelled";
			records_completed?: number;
			bytes_exported?: number;
			latest_error?: string | null;
		},
	): Promise<void> {
		const before = this.state.run(runId);
		if (!before || before.status === "Cancelled") return;
		const run = this.state.updateRun(
			runId,
			{
				status: change.status,
				records_completed: change.records_completed ?? before.records_completed,
				bytes_exported: change.bytes_exported ?? before.bytes_exported,
				latest_error: change.latest_error ?? null,
			},
			this.now(),
		) as Run;
		const exported = this.state.get(run.batch_export_id);
		if (change.status === "Completed") {
			this.log(
				run,
				"info",
				`Batch export for range ${range(run)} finished successfully with ${run.records_completed ?? 0} records exported`,
			);
		} else if (change.status === "Cancelled") {
			this.log(run, "info", `Batch export for range ${range(run)} was cancelled`);
		} else if (change.status === "FailedRetryable") {
			// Its retries ran out: not counted towards pausing it, as in PostHog.
			this.log(
				run,
				"error",
				`Batch export for range ${range(run)} failed with an error that can be retried: ${run.latest_error ?? ""}`,
			);
		} else {
			this.log(
				run,
				"error",
				`Batch export for range ${range(run)} failed with a non-recoverable error: ${run.latest_error ?? ""}`,
			);
			if (exported) await this.pauseIfFailing(exported, run);
		}
		if (run.backfill_id) await this.nextOfBackfill(run.backfill_id);
	}

	private log(run: Run, level: string, message: string): void {
		this.state.log(run.batch_export_id, run.id, level, message, this.now());
	}

	/**
	 * PostHog's auto-pause: three of the window's last runs failed. Its running
	 * backfills are cancelled then too, paused or not, as PostHog's are
	 * (`try_cancel_running_backfills`), or an unending one would go on failing.
	 */
	private async pauseIfFailing(exported: BatchExport, run: Run): Promise<void> {
		const window = failureWindow(exported.interval);
		const recent = this.state.sql
			.exec<{ status: string }>(
				"SELECT status FROM runs WHERE export_id = ? ORDER BY last_updated_at DESC, id DESC LIMIT ?",
				exported.id,
				window,
			)
			.toArray();
		if (recent.filter((row) => row.status === "Failed").length < FAILURE_THRESHOLD) return;
		const now = this.now();
		if (!exported.paused) {
			this.state.put({ ...exported, paused: true, last_paused_at: now, last_updated_at: now }, now);
			this.log(
				run,
				"warn",
				`Batch export was paused due to exceeding failure threshold of ${FAILURE_THRESHOLD} failures in the last ${window} runs`,
			);
		}
		for (const backfill of this.state.backfills(exported.id, 1000)) {
			if (backfill.status === "Running" || backfill.status === "Starting")
				await this.cancelBackfill(backfill.id);
		}
	}

	// ---- Exports ------------------------------------------------------------

	/** An export kept, new or changed; its schedule set from now where it changed. */
	async put(exported: BatchExport): Promise<BatchExport> {
		this.state.put(exported, this.now());
		return exported;
	}

	/** Deleted: marked, its running backfills and runs cancelled, its schedule gone (`delete_batch_export`). */
	async delete(id: string): Promise<boolean> {
		const exported = this.state.get(id);
		if (!exported || exported.deleted) return false;
		const now = this.now();
		this.state.put({ ...exported, deleted: true, last_updated_at: now }, now);
		for (const backfill of this.state.backfills(id, 1000)) {
			if (backfill.status === "Running") await this.cancelBackfill(backfill.id);
		}
		for (const run of this.state.runs(id, { statuses: ["Running", "Starting"], limit: 1000 }))
			await this.cancelRun(run.id);
		return true;
	}

	// ---- Runs ---------------------------------------------------------------

	async cancelRun(runId: string): Promise<Run | null> {
		const run = this.state.run(runId);
		if (!run) return null;
		await this.starter.stop(runId).catch(() => undefined);
		const cancelled = this.state.updateRun(runId, { status: "Cancelled" }, this.now());
		if (cancelled)
			this.log(cancelled, "info", `Batch export for range ${range(cancelled)} was cancelled`);
		// A backfill goes on past a run cancelled alone, as PostHog's does once that run's workflow ends.
		if (cancelled?.backfill_id) await this.nextOfBackfill(cancelled.backfill_id);
		return cancelled;
	}

	// ---- Backfills ----------------------------------------------------------

	/**
	 * A backfill begun: its first interval's run started (`backfill_schedule`).
	 * With no start, one run from the beginning of time to the end, PostHog's
	 * earliest backfill. With no end, it runs until it has caught up, the
	 * export paused meanwhile, and then hands the export on to its schedule
	 * (`backfill_batch_export.py`'s unending backfill).
	 */
	async createBackfill(
		exportId: string,
		startAt: number | null,
		endAt: number | null,
	): Promise<Backfill> {
		const now = this.now();
		const exported = this.state.get(exportId);
		// The schedule must not export what the backfill does: paused until it hands on.
		if (endAt === null && exported && !exported.paused)
			this.state.put({ ...exported, paused: true, last_paused_at: now, last_updated_at: now }, now);
		const backfill = this.state.createBackfill(exportId, startAt, endAt, now, this.newId());
		await this.nextOfBackfill(backfill.id);
		return this.state.backfill(backfill.id) as Backfill;
	}

	/**
	 * An unending backfill's next window, on its export's schedule: from the
	 * beginning of time, one run to the latest run end that has settled; after
	 * that, or from a start, a run to each next run end. None once the next has
	 * not settled — caught up — or, the export unpaused by hand meanwhile,
	 * once it would reach past where the schedule took over.
	 */
	private unendingWindow(
		backfill: Backfill,
		exported: BatchExport,
		next: number | null,
		runs: number,
	): [number | null, number] | undefined {
		const schedule = scheduleOf(exported);
		const until = exported.paused
			? this.now() - SETTLE_MS
			: (this.state.watermark(exported.id) ?? this.now() - SETTLE_MS);
		if (backfill.start_at === null && runs === 0) {
			const end = lastRunEnd(schedule, until);
			return end === null ? undefined : [null, end];
		}
		const from = next ?? backfill.start_at;
		if (from === null) return undefined;
		const end = nextRun(schedule, from);
		return end !== null && end <= until ? [from, end] : undefined;
	}

	/** The backfill's next interval's run made and started; the backfill finished after its last. */
	private async nextOfBackfill(id: string): Promise<void> {
		const backfill = this.state.backfill(id);
		if (!backfill || backfill.status !== "Running") return;
		const exported = this.state.get(backfill.batch_export_id);
		if (!exported || exported.deleted) {
			this.state.setBackfill(id, { status: "Cancelled" }, this.now());
			return;
		}
		// One at a time: wait while one of its runs is in flight.
		const runs = this.state.backfillRuns(id);
		if (runs.some((run) => run.status === "Starting" || run.status === "Running")) return;
		const next =
			this.state.sql
				.exec<{ next_start: number | null }>("SELECT next_start FROM backfills WHERE id = ?", id)
				.toArray()[0]?.next_start ?? null;
		// From the beginning of time, a first run with no start; after it, the next start is its end.
		const from = next ?? (backfill.start_at === null && runs.length === 0 ? null : undefined);
		const window =
			backfill.end_at === null
				? this.unendingWindow(backfill, exported, next, runs.length)
				: from === undefined
					? undefined
					: backfillRange(
							from,
							backfill.end_at,
							intervalMs(exported.interval),
							exported.timezone,
							this.now(),
						).next().value;
		if (!window) {
			const now = this.now();
			const total = runs
				.filter((run) => run.status === "Completed")
				.reduce((n, run) => n + (run.records_completed ?? 0) + (run.records_failed ?? 0), 0);
			this.state.setBackfill(id, { status: "Completed", total_records_count: total }, now);
			// Caught up: the export's schedule goes on from where the backfill stopped.
			const resumeFrom = next ?? backfill.start_at;
			if (backfill.end_at === null && exported.paused) {
				this.state.put(
					{ ...exported, paused: false, last_updated_at: now },
					now,
					resumeFrom ?? undefined,
				);
				this.state.log(
					exported.id,
					id,
					"info",
					`Backfill caught up${resumeFrom === null ? "" : ` at ${isoformat(resumeFrom)}`}: the batch export was unpaused, its schedule going on from there`,
					now,
				);
			}
			return;
		}
		const [start, end] = window;
		this.state.setBackfill(id, { next_start: end }, this.now());
		const run = this.state.createRun(exported, end, id, this.now(), this.newId, start);
		if (run)
			await this.starter.start({ project: this.project, exportId: exported.id, runId: run.id });
		else await this.nextOfBackfill(id);
	}

	async cancelBackfill(id: string): Promise<Backfill | null> {
		const backfill = this.state.backfill(id);
		if (!backfill) return null;
		this.state.setBackfill(id, { status: "Cancelled" }, this.now());
		for (const run of this.state.backfillRuns(id)) {
			if (run.status === "Running" || run.status === "Starting") await this.cancelRun(run.id);
		}
		return this.state.backfill(id);
	}

	/** A backfill's progress, as PostHog's serializer shows it (`get_progress`). */
	progress(
		backfill: Backfill,
	): { total_runs: number | null; finished_runs: number | null; progress: number } | null {
		const expected = this.expectedRuns(backfill);
		if (backfill.status === "Completed")
			return { total_runs: expected, finished_runs: expected, progress: 1 };
		if (backfill.status !== "Running" && backfill.status !== "Starting") return null;
		// One run from the beginning of time has nothing to count.
		if (!expected || (backfill.start_at === null && backfill.adjusted_start_at === null))
			return null;
		const finished = this.state
			.backfillRuns(backfill.id)
			.filter((run) => run.status === "Completed" || run.status === "Failed").length;
		const total = Math.max(expected, finished);
		return {
			total_runs: total,
			finished_runs: finished,
			progress: pythonRound(finished / total, 1),
		};
	}

	/**
	 * The runs a backfill makes, an interval each (`total_expected_runs`):
	 * without an end, up to when it finished, or to now while it runs; null
	 * where that cannot be told.
	 */
	private expectedRuns(backfill: Backfill): number | null {
		const start = backfill.adjusted_start_at ?? backfill.start_at;
		if (start === null) return 1;
		if (backfill.total_records_count === 0) return 0;
		const end =
			backfill.end_at ??
			backfill.finished_at ??
			(backfill.status === "Running" ? this.now() : null);
		const exported = this.state.get(backfill.batch_export_id);
		if (end === null || !exported) return null;
		return Math.ceil((end - start) / intervalMs(exported.interval));
	}

	runStatus(runId: string): RunStatus | null {
		return this.state.run(runId)?.status ?? null;
	}
}

/** Where the object starts a run's Workflow: a `Workflow` binding. */
export interface BatchExportsEnv {
	BATCH_EXPORT_RUNS?: Workflow<{ project: string; exportId: string; runId: string }>;
}

/** The Durable Object: the work above over its own SQLite, its alarm the schedule. */
export class BatchExportsDO<
	Env extends BatchExportsEnv = BatchExportsEnv,
> extends DurableObject<Env> {
	private work: BatchExports | null = null;
	private held: SqlStorage | null = null;

	/** The object's SQL, held to Cloudflare's limits where its env sets `SQL_LIMITS_STRICT`. */
	private get sql(): SqlStorage {
		return (this.held ??= objectSql(this.ctx.storage.sql, this.env));
	}

	/** The project, from the object's name: `batch-exports:{project}`. */
	private exports(project?: string): BatchExports {
		if (this.work) return this.work;
		const name =
			project ??
			(this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'project'").toArray()[0]
				?.value as string);
		const workflows = this.env.BATCH_EXPORT_RUNS;
		const starter: RunStarter = {
			start: async (params) => {
				if (!workflows)
					throw new Error(
						"batch exports need the BATCH_EXPORT_RUNS Workflow, which this deployment has not bound",
					);
				await workflows.create({ id: params.runId, params });
			},
			stop: async (runId) => {
				const instance = await workflows?.get(runId);
				await instance?.terminate();
			},
		};
		this.work = new BatchExports(this.sql as unknown as Sql, name, starter);
		return this.work;
	}

	/** Every call names its project first, which the alarm then reads back. */
	private of(project: string): BatchExports {
		this.sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		this.sql.exec(
			"INSERT INTO meta (key, value) VALUES ('project', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
			project,
		);
		return this.exports(project);
	}

	private async armAlarm(work: BatchExports): Promise<void> {
		const next = work.state.nextDue();
		if (next === null) return;
		const set = await this.ctx.storage.getAlarm();
		if (set === null || set > next) await this.ctx.storage.setAlarm(next);
	}

	override async alarm(): Promise<void> {
		const work = this.exports();
		work.state.prune(Date.now());
		const next = await work.tick();
		if (next !== null) await this.ctx.storage.setAlarm(next);
	}

	async list(project: string) {
		return this.of(project).state.list();
	}
	async get(project: string, id: string) {
		return this.of(project).state.get(id);
	}
	async put(project: string, exported: BatchExport) {
		const work = this.of(project);
		const kept = await work.put(exported);
		await this.armAlarm(work);
		return kept;
	}
	async delete(project: string, id: string) {
		return this.of(project).delete(id);
	}
	async latestRuns(project: string, id: string) {
		return this.of(project).state.runs(id, { limit: 10 });
	}
	async runs(project: string, id: string, query: RunsQuery) {
		return this.of(project).state.runs(id, query);
	}
	async run(project: string, runId: string) {
		return this.of(project).state.run(runId);
	}
	async cancelRun(project: string, runId: string) {
		return this.of(project).cancelRun(runId);
	}
	async createBackfill(
		project: string,
		exportId: string,
		startAt: number | null,
		endAt: number | null,
	) {
		return this.of(project).createBackfill(exportId, startAt, endAt);
	}
	async backfills(project: string, exportId: string) {
		const work = this.of(project);
		return work.state
			.backfills(exportId)
			.map((backfill) => ({ ...backfill, progress: work.progress(backfill) }));
	}
	async backfill(project: string, id: string) {
		const work = this.of(project);
		const backfill = work.state.backfill(id);
		return backfill ? { ...backfill, progress: work.progress(backfill) } : null;
	}
	async runningBackfills(project: string) {
		return this.of(project).state.runningBackfills();
	}
	async cancelBackfill(project: string, id: string) {
		return this.of(project).cancelBackfill(id);
	}
	async logs(project: string, exportId: string, query: Parameters<BatchExportsState["logs"]>[1]) {
		return this.of(project).state.logs(exportId, query);
	}
	// What a run's Workflow calls.
	async startRun(project: string, runId: string) {
		return this.of(project).startRun(runId);
	}
	async finishRun(
		project: string,
		runId: string,
		change: Parameters<BatchExports["finishRun"]>[1],
	) {
		const work = this.of(project);
		await work.finishRun(runId, change);
	}
	async integration(project: string, id: number) {
		return this.of(project).state.integration(id);
	}
	async integrations(project: string, kind?: string) {
		return this.of(project).state.integrations(kind);
	}
	async addIntegration(
		project: string,
		integration: Parameters<BatchExportsState["addIntegration"]>[0],
	) {
		return this.of(project).state.addIntegration(integration);
	}
	async integrationNameTaken(project: string, kind: string, name: string) {
		return this.of(project).state.nameTaken(kind, name);
	}
	async deleteIntegration(project: string, id: number) {
		return this.of(project).state.deleteIntegration(id);
	}
	async logRun(project: string, exportId: string, runId: string, level: string, message: string) {
		this.of(project).state.log(exportId, runId, level, message, Date.now());
	}

	// Safe to run again where the runtime cannot tell a call arrived: reads;
	// `put`, the export as given, its schedule moved only where it changed;
	// `startRun`, a run already Running answered as before; and
	// `deleteIntegration`, gone either way. Not what logs, cancels, finishes,
	// makes a new id or answers a second delete as not found.
	static {
		/* oxlint-disable typescript/unbound-method -- retryable() is given the methods themselves and calls none of them */
		retryable(
			this.prototype.list,
			this.prototype.get,
			this.prototype.put,
			this.prototype.latestRuns,
			this.prototype.runs,
			this.prototype.run,
			this.prototype.backfills,
			this.prototype.backfill,
			this.prototype.runningBackfills,
			this.prototype.logs,
			this.prototype.startRun,
			this.prototype.integration,
			this.prototype.integrations,
			this.prototype.integrationNameTaken,
			this.prototype.deleteIntegration,
		);
		/* oxlint-enable typescript/unbound-method */
	}
}

/** A project's batch exports object, as the API asks it. */
export function objectBatchExports(
	namespace: DurableObjectNamespace<BatchExportsDO>,
	project: string,
) {
	const stub = () => namespace.getByName(`batch-exports:${project}`);
	return {
		list: async () => (await stub().list(project)) as BatchExport[],
		get: async (id: string) => (await stub().get(project, id)) as BatchExport | null,
		put: async (exported: BatchExport) =>
			(await stub().put(project, structuredClone(exported))) as BatchExport,
		delete: async (id: string) => (await stub().delete(project, id)) as boolean,
		latestRuns: async (id: string) => (await stub().latestRuns(project, id)) as Run[],
		runs: async (id: string, query: RunsQuery) => (await stub().runs(project, id, query)) as Run[],
		run: async (runId: string) => (await stub().run(project, runId)) as Run | null,
		cancelRun: async (runId: string) => (await stub().cancelRun(project, runId)) as Run | null,
		createBackfill: async (exportId: string, startAt: number | null, endAt: number | null) =>
			(await stub().createBackfill(project, exportId, startAt, endAt)) as Backfill,
		backfills: async (exportId: string) =>
			(await stub().backfills(project, exportId)) as (Backfill & { progress: unknown })[],
		backfill: async (id: string) =>
			(await stub().backfill(project, id)) as (Backfill & { progress: unknown }) | null,
		runningBackfills: async () => (await stub().runningBackfills(project)) as number,
		cancelBackfill: async (id: string) =>
			(await stub().cancelBackfill(project, id)) as Backfill | null,
		logs: async (exportId: string, query: Parameters<BatchExportsState["logs"]>[1]) =>
			(await stub().logs(project, exportId, query)) as unknown[],
		integrations: async (kind?: string) =>
			(await stub().integrations(project, kind)) as Integration[],
		integration: async (id: number) =>
			(await stub().integration(project, id)) as Integration | null,
		addIntegration: async (integration: Omit<Integration, "id">) =>
			(await stub().addIntegration(project, structuredClone(integration))) as Integration,
		integrationNameTaken: async (kind: string, name: string) =>
			(await stub().integrationNameTaken(project, kind, name)) as boolean,
		deleteIntegration: async (id: number) =>
			(await stub().deleteIntegration(project, id)) as { deleted: boolean; usedBy: string[] },
	};
}
