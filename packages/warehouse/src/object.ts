/**
 * A project's imports' Durable Object: what PostHog keeps in Postgres and
 * Temporal, kept here. Each schema that syncs has its schedule — made when
 * its sync settings are, as PostHog makes a Temporal schedule (`schedule.ts`),
 * and run at once when it is made or turned on — and the object's alarm is
 * every schedule's next run. A run due while the schema's last one is still
 * going is skipped, as PostHog's schedules skip an overlap.
 *
 * Each sync is a job, run by a Workflow (`workflow.ts`), which reports back
 * here: its start, each batch it commits — the rows, and the cursor the
 * batch moved, staged and promoted together since the batch is committed
 * (`cursor.ts`) — and its end, PostHog's after-run rules applied: the
 * schema's status, `last_synced_at` and first-sync latch on success; on a
 * failure retrying cannot mend, the schema turned off, as PostHog turns it
 * off (`external_data_job.py`).
 */

import { objectSql, uuidT } from "@plovent/schema";
import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import {
	promoteStagedIncrementalValues,
	resetPipelineRequested,
	resetSyncTypeConfig,
	stageIncrementalFieldValue,
	type StoredCursor,
} from "./cursor.ts";
import {
	type RatesEnv,
	type RatesMeta,
	type RatesOutcome,
	RatesState,
	ratesTarget,
	refreshRates,
} from "./rates.ts";
import { keptText } from "./kept-text.ts";
import type { WarehouseJob, WarehouseSchema, WarehouseSource, WarehouseTable } from "./records.ts";
import {
	nextRunAfter,
	restartFullRefreshClock,
	scheduledFullRefreshDue,
	syncSchedule,
} from "./schedule.ts";
import { type DeliveryCounts, type PendingObject, type Sql, WarehouseState } from "./store.ts";
import {
	DROP_RETRY_MS,
	type FinishedRun,
	type ModelRefusal,
	type ModelRunParams,
	Models,
	type RunStarter,
	type RunStructure,
	type SkippedNode,
	type ViewChange,
	type ViewInput,
	type ViewWithRun,
} from "./models.ts";
import type { Edge, ModelJob, StoredView, ViewLogLine, ViewsState } from "./views.ts";
import type { SliceProgress, WritePlan } from "./model-run.ts";
import type { SyncFrequencyBounds } from "@plovent/modeling";
import { projectZone, type StoredTier } from "./tiers.ts";
import { isStripeWebhookTable, webhookDrainable } from "./stripe-webhook.ts";
import { STRIPE_OBJECT_TYPES, type StripeEndpointName } from "./stripe.ts";
import type { JobStatus } from "./types.ts";

export interface SyncParams {
	project: string;
	sourceId: string;
	schemaId: string;
	jobId: string;
}

/** What starts and stops a sync: the Workflow binding. */
export interface SyncStarter {
	start(params: SyncParams): Promise<void>;
	stop(jobId: string): Promise<void>;
}

/** What a sync is given to run with, once it has begun. */
export interface SyncContext {
	job: WarehouseJob;
	source: WarehouseSource;
	schema: WarehouseSchema;
	table: WarehouseTable | null;
}

/** A batch committed: its rows, and where its cursor reached. */
export interface BatchCommitted {
	rows: number;
	/** The batch's cursor values, as `cursor.ts` serializes them: the highest, and for a newest-first source the lowest. */
	last?: StoredCursor;
	earliest?: StoredCursor;
	/** The table the batch was written to, registered or updated. */
	table?: Omit<
		WarehouseTable,
		"id" | "created_at" | "updated_at" | "deleted" | "deleted_at" | "created_by"
	> & { id?: string };
	/** A drain's claimed objects, read and committed: settled, but any delivered again since the claim. */
	settle?: PendingObject[];
}

/** How a sync ended. */
export type SyncOutcome =
	| { status: "Completed" }
	| {
			status: "Failed";
			error: string;
			/** Retrying cannot mend it: the schema is turned off. */ nonRetryable: boolean;
	  }
	| {
			status: "Cancelled";
			/** Why, as the job's error: PostHog's words for each way a sync is stopped. */
			reason?: string;
	  };

/** PostHog's message for a run cancelled by hand (`cancel`). */
export const SYNC_CANCELLED_MESSAGE = "Sync cancelled by user";
/** PostHog's messages for a run stopped as its schema is turned off or deleted (`external_data_schema.py`). */
export const SYNC_DISABLED_JOB_ERROR = "Sync stopped because syncing was turned off";
export const SCHEMA_DELETED_JOB_ERROR = "Sync stopped because the table was deleted";

export class Warehouse {
	readonly state: WarehouseState;
	/** The exchange rates fetched, and where their refresher stands (`rates.ts`). */
	readonly rates: RatesState;
	/** The project's views, their lineage and runs (API.md §5.37, `models.ts`). */
	readonly models: Models;
	private readonly project: string;
	private readonly starter: SyncStarter;
	private readonly now: () => number;
	private readonly newId: () => string;

	constructor(
		sql: Sql,
		project: string,
		starter: SyncStarter,
		now: () => number = Date.now,
		newId: () => string = () => uuidT(now()),
		runs: RunStarter = NO_RUNS,
		/** The project's zone, which its spread tiers fire in (`tiers.ts`). */
		zone = "UTC",
	) {
		this.state = new WarehouseState(sql);
		this.rates = new RatesState(sql);
		this.models = new Models(sql, this.state, project, runs, now, newId, zone);
		this.project = project;
		this.starter = starter;
		this.now = now;
		this.newId = newId;
	}

	/** A new id, time-ordered as PostHog's are. */
	id(): string {
		return this.newId();
	}

	/** Whether a schema syncs: on, set up, and of a source that is there. */
	private syncs(schema: WarehouseSchema | null): schema is WarehouseSchema {
		if (!schema || schema.deleted || !schema.should_sync || schema.sync_type === null) return false;
		const source = this.state.source(schema.source_id);
		return source !== null && !source.deleted;
	}

	/**
	 * A schema's schedule made again from its settings, as PostHog makes or
	 * updates its Temporal schedule when they change: on, from today at its
	 * time of day, and run at once where `now` is asked, as creating one
	 * triggers it; off, stopped.
	 */
	async schedule(
		schemaId: string,
		options: { runNow?: boolean; by?: string | null } = {},
	): Promise<WarehouseJob | null> {
		const schema = this.state.schema(schemaId);
		if (!this.syncs(schema)) {
			this.state.setSchedule(schemaId, null, null);
			// What was delivered for a table turned off is forgotten: turned on again, it is read whole.
			this.state.dropPending(schemaId);
			return null;
		}
		if (schema.sync_type !== "webhook") this.state.dropPending(schemaId);
		const now = this.now();
		const schedule = await syncSchedule(
			schema.id,
			schema.sync_frequency_interval,
			schema.sync_time_of_day,
			now,
		);
		this.state.setSchedule(schemaId, schedule, nextRunAfter(schedule, now));
		return options.runNow ? this.startSync(schemaId, { by: options.by ?? null }) : null;
	}

	/**
	 * Starts each sync due, skipping a schema whose last is still running; when
	 * the next is due. A webhook table that drains starts only with something
	 * delivered for it, and not while another of its source's tables drains.
	 */
	async tick(): Promise<number | null> {
		const now = this.now();
		for (const due of this.state.due(now)) {
			this.state.setSchedule(due.id, due.schedule, nextRunAfter(due.schedule, now));
			if (this.state.runningJob(due.id)) continue;
			const schema = this.state.schema(due.id);
			if (schema && this.webhookRun(schema) === "drain" && !this.state.hasPending(schema.id))
				continue;
			await this.startSync(due.id, { by: null });
		}
		return this.state.nextDue();
	}

	/**
	 * How a webhook table's next run reads it: a drain of what was delivered,
	 * where `webhookDrainable` says it may (PostHog's `webhook_enabled`), else
	 * the whole table, read again. An Invoice table synced before its lines
	 * were written (no `revenue_lines`) is read whole once more, so its lines
	 * are whole before a drain adds to them. Null for any other table.
	 */
	webhookRun(schema: WarehouseSchema): "drain" | "full" | null {
		if (schema.sync_type !== "webhook") return null;
		const source = this.state.source(schema.source_id);
		const drainable = webhookDrainable({
			webhookExists: Boolean(source?.webhook),
			isWebhook: true,
			initialSyncComplete: schema.initial_sync_complete,
			resetPipeline: resetPipelineRequested(schema.sync_type_config),
		});
		if (!drainable) return "full";
		if (source?.source_type === "Stripe" && schema.name === "Invoice" && schema.table_id) {
			const table = this.state.table(schema.table_id);
			if (table && !table.deleted && !table.revenue_lines) return "full";
		}
		return "drain";
	}

	/**
	 * A sync of the schema, now: a job, the schema `Running`, and its
	 * Workflow started. The schema's running one, where it has one.
	 */
	async startSync(
		schemaId: string,
		options: { by: string | null; billable?: boolean },
	): Promise<WarehouseJob | null> {
		const schema = this.state.schema(schemaId);
		if (!schema || schema.deleted) return null;
		const source = this.state.source(schema.source_id);
		if (!source || source.deleted) return null;
		const running = this.state.runningJob(schemaId);
		if (running) return running;
		// One drain of a source at a time: its reads share the key's limits.
		const drain = this.webhookRun(schema) === "drain";
		if (drain && this.state.runningDrain(source.id)) return null;
		const now = this.now();
		const job = this.state.createJob({
			id: this.newId(),
			source_id: source.id,
			schema_id: schema.id,
			status: "Running",
			rows_synced: 0,
			latest_error: null,
			workflow_id: null,
			billable: options.billable ?? true,
			created_by: options.by,
			created_at: now,
			finished_at: null,
			...(drain ? { drain: true } : {}),
		});
		this.state.putSchema({ ...schema, status: "Running", updated_at: now });
		try {
			await this.starter.start({
				project: this.project,
				sourceId: source.id,
				schemaId: schema.id,
				jobId: job.id,
			});
			return this.state.updateJob(job.id, { workflow_id: job.id }) ?? job;
		} catch (error) {
			// Not started: the job never ran, and says why.
			await this.finishJob(job.id, {
				status: "Failed",
				error: error instanceof Error ? error.message : String(error),
				nonRetryable: false,
			});
			return this.state.job(job.id);
		}
	}

	/**
	 * The sync's Workflow begins: what it runs with; null where the job is no
	 * longer to run. Whether the run resets its table — `reset_pipeline`
	 * asked for, or the scheduled full refresh due (`scheduled_full_refresh_due`)
	 * — is decided the first time, and the watermarks dropped then, as
	 * PostHog's reset drops them; asked again, as a Workflow's replay asks,
	 * nothing is dropped twice.
	 */
	startJob(jobId: string): SyncContext | null {
		let job = this.state.job(jobId);
		if (!job || job.status !== "Running") return null;
		let schema = this.state.schema(job.schema_id);
		const source = this.state.source(job.source_id);
		if (!schema || schema.deleted || !source || source.deleted) {
			// PostHog's job creation, finding the schema gone, deletes its schedule and stops.
			this.state.updateJob(jobId, {
				status: "Failed",
				latest_error: "The schema was deleted",
				finished_at: this.now(),
			});
			this.state.setSchedule(job.schema_id, null, null);
			return null;
		}
		// A drain reads only what was delivered: it resets nothing.
		if (job.reset === undefined && !job.drain) {
			const now = this.now();
			const scheduled = scheduledFullRefreshDue(
				{
					syncType: schema.sync_type,
					fullRefreshIntervalDays: schema.full_refresh_interval_days,
					nextFullRefreshAt: schema.next_full_refresh_at,
					syncFrequencySeconds: schema.sync_frequency_interval,
				},
				now,
			);
			const reset = resetPipelineRequested(schema.sync_type_config) || scheduled;
			if (reset) {
				schema = this.state.putSchema({
					...schema,
					sync_type_config: {
						...resetSyncTypeConfig(schema.sync_type_config),
						reset_pipeline: true,
					},
					// A reset asked for starts the table again; the routine full refresh does not.
					...(scheduled ? {} : { initial_sync_complete: false }),
					updated_at: now,
				});
			}
			job = this.state.updateJob(jobId, { reset }) ?? job;
		}
		return {
			job,
			source,
			schema,
			table: schema.table_id ? this.state.table(schema.table_id) : null,
		};
	}

	/**
	 * A batch the sync committed to its table: its rows counted, its cursor
	 * promoted — the batch is in the table, so the watermark may move past
	 * it — and the table registered or brought up to date.
	 */
	committed(jobId: string, batch: BatchCommitted): WarehouseJob | null {
		const job = this.state.job(jobId);
		if (!job || job.status !== "Running") return null;
		const schema = this.state.schema(job.schema_id);
		if (!schema) return null;
		const now = this.now();
		let config = schema.sync_type_config;
		if (batch.last !== undefined || batch.earliest !== undefined) {
			config = stageIncrementalFieldValue(
				config,
				jobId,
				batch.last ?? null,
				batch.earliest ?? null,
			);
			config = promoteStagedIncrementalValues(config, jobId).config;
		}
		let tableId = schema.table_id;
		if (batch.table) {
			const existing = tableId ? this.state.table(tableId) : null;
			const { id: _id, ...fields } = batch.table;
			const table: WarehouseTable = existing
				? { ...existing, ...fields, updated_at: now }
				: {
						...fields,
						id: this.newId(),
						created_by: null,
						created_at: now,
						updated_at: now,
						deleted: false,
						deleted_at: null,
					};
			this.state.putTable(table);
			tableId = table.id;
		}
		this.state.putSchema({
			...schema,
			sync_type_config: config,
			table_id: tableId,
			updated_at: now,
		});
		if (batch.settle?.length) this.state.settlePending(schema.id, batch.settle);
		return this.state.updateJob(jobId, { rows_synced: job.rows_synced + batch.rows });
	}

	/** The sync's end: its job ended, and PostHog's rules applied to its schema. */
	async finishJob(jobId: string, outcome: SyncOutcome): Promise<WarehouseJob | null> {
		const job = this.state.job(jobId);
		if (!job) return null;
		const now = this.now();
		const status: JobStatus = outcome.status === "Completed" ? "Completed" : "Failed";
		// Another system's words, cut before the job and the schema keep them (`kept-text.ts`).
		const said =
			outcome.status === "Failed"
				? outcome.error
				: outcome.status === "Cancelled"
					? (outcome.reason ?? SYNC_CANCELLED_MESSAGE)
					: null;
		const error = said === null ? null : keptText(said);
		const ended = this.state.updateJob(jobId, {
			status,
			latest_error: error,
			finished_at: job.finished_at ?? now,
		});
		if (!ended) return null;
		const schema = this.state.schema(job.schema_id);
		if (!schema) return ended;
		if (outcome.status === "Completed") {
			// A reset done: its flag cleared, and the scheduled full refresh's clock restarted, as a full resync restarts it.
			const { reset_pipeline: _reset, ...config } = schema.sync_type_config;
			this.state.putSchema({
				...schema,
				status: "Completed",
				latest_error: null,
				last_synced_at: job.created_at,
				initial_sync_complete: true,
				...(job.reset
					? {
							sync_type_config: config,
							next_full_refresh_at: restartFullRefreshClock(
								schema.full_refresh_interval_days,
								schema.full_refresh_time_of_day,
								now,
							),
						}
					: {}),
				updated_at: now,
			});
			// A webhook table read whole has read every object delivered before it began, after its change.
			if (schema.sync_type === "webhook" && !job.drain)
				this.state.settlePendingBefore(schema.id, job.created_at);
			this.log(job, "info", `Successfully finished syncing: ${ended.rows_synced} rows`);
		} else {
			const off = outcome.status === "Failed" && outcome.nonRetryable;
			this.state.putSchema({
				...schema,
				status: "Failed",
				latest_error: error,
				...(off ? { should_sync: false, auto_disabled_at: now } : {}),
				updated_at: now,
			});
			if (off) {
				this.state.setSchedule(schema.id, null, null);
				this.state.dropPending(schema.id);
			}
			this.log(job, "error", error ?? "The sync failed");
		}
		return ended;
	}

	/**
	 * A delivery's object marked pending in each of its source's tables that
	 * syncs by webhook and holds that object type, and counted, with what the
	 * route counted since it last said: what Stripe is answered after, its
	 * write durable once this returns. Where no table holds it, counted
	 * skipped.
	 */
	recordDelivery(
		sourceId: string,
		objectType: string,
		objectId: string,
		tally: Partial<DeliveryCounts> = {},
	): { tables: number } {
		const now = this.now();
		const source = this.state.source(sourceId);
		const tables =
			source && !source.deleted
				? this.state
						.schemas(sourceId)
						.filter(
							(schema) =>
								schema.sync_type === "webhook" &&
								schema.should_sync &&
								isStripeWebhookTable(schema.name) &&
								STRIPE_OBJECT_TYPES[schema.name as StripeEndpointName] === objectType,
						)
						.map((schema) => schema.id)
				: [];
		this.state.notePending(tables, objectId, now);
		this.state.countDeliveries(sourceId, now, {
			...tally,
			received: (tally.received ?? 0) + (tables.length > 0 ? 1 : 0),
			skipped: (tally.skipped ?? 0) + (tables.length > 0 ? 0 : 1),
		});
		return { tables: tables.length };
	}

	/** Deliveries the route counted without noting any: dropped, skipped, refused. */
	countDeliveries(sourceId: string, tally: Partial<DeliveryCounts>): void {
		this.state.countDeliveries(sourceId, this.now(), tally);
	}

	/** Up to `limit` of a drain's table's pending objects after `after`: none for a job that is not a running drain. */
	claimPending(jobId: string, after: string | null, limit: number): PendingObject[] {
		const job = this.state.job(jobId);
		if (!job || job.status !== "Running" || !job.drain) return [];
		return this.state.claimPending(job.schema_id, after, limit);
	}

	/** A source's webhook as it stands here: each table's pending objects, by schema id, and its deliveries since `since`. */
	webhookStatus(sourceId: string, since: number) {
		const counts = this.state.pendingCounts();
		const pending: Record<string, number> = {};
		for (const schema of this.state.schemas(sourceId)) {
			const n = counts[schema.id];
			if (n) pending[schema.id] = n;
		}
		return { pending, deliveries: this.state.deliveries(sourceId, since) };
	}

	/** Cancels the schema's running sync, as PostHog's `cancel` does: the job failed, then its Workflow stopped. */
	async cancel(
		schemaId: string,
		reason: string = SYNC_CANCELLED_MESSAGE,
	): Promise<WarehouseJob | null> {
		const running = this.state.runningJob(schemaId);
		if (!running) return null;
		const ended = await this.finishJob(running.id, { status: "Cancelled", reason });
		await this.starter.stop(running.id).catch(() => undefined);
		return ended;
	}

	log(
		job: Pick<WarehouseJob, "id" | "schema_id">,
		level: "debug" | "info" | "warn" | "error",
		message: string,
	): void {
		this.state.log(job.schema_id, job.id, level, message, this.now());
	}
}

/**
 * Where the object starts a sync's Workflow: a `Workflow` binding; and what
 * it writes the exchange rates with (`rates.ts`).
 */
export interface WarehouseEnv extends RatesEnv {
	WAREHOUSE_SYNCS?: Workflow<SyncParams>;
	/** Views' runs (API.md §5.37): a Workflow each, which `model-run.ts` runs. */
	MODEL_RUNS?: Workflow<ModelRunParams>;
	/** The most the project's view runs, whatever started them, may read in a UTC day, in bytes: 100 GB unless set. */
	MODELING_DAILY_BYTES?: string | number;
	/** The project's IANA zone, which views' spread tiers fire in (§5.37): UTC unless set. */
	PROJECT_TIMEZONE?: string;
}

/** `MODELING_DAILY_BYTES` unless set: 100 GB a day, ten days of R2 SQL's monthly allowance. */
export const DEFAULT_MODELING_DAILY_BYTES = 100_000_000_000;

/** The project's daily budget for its view runs, from its setting. */
export function modelingDailyBytes(env: Pick<WarehouseEnv, "MODELING_DAILY_BYTES">): number {
	const n = Number(env.MODELING_DAILY_BYTES ?? DEFAULT_MODELING_DAILY_BYTES);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MODELING_DAILY_BYTES;
}

/** Where a deployment without `MODEL_RUNS` starts a view's run: nowhere, saying so. */
const NO_RUNS: RunStarter = {
	start: async () => {
		throw new Error(
			"views' runs need the MODEL_RUNS Workflow, which this deployment has not bound",
		);
	},
	status: async () => "unknown",
};

/** A run's Workflow, as the object starts it and asks whether it still runs. */
export function workflowRuns(workflows: Workflow<ModelRunParams> | undefined): RunStarter {
	if (!workflows) return NO_RUNS;
	return {
		start: async (params) => {
			await workflows.create({ id: params.runId, params });
		},
		status: async (runId) => {
			try {
				const { status } = await (await workflows.get(runId)).status();
				return status === "complete" || status === "errored" || status === "terminated"
					? "gone"
					: status === "unknown"
						? "unknown"
						: "running";
			} catch (error) {
				// Only an instance that is not there is gone; anything else says nothing of it.
				return /not.?found|does not exist/i.test(error instanceof Error ? error.message : "")
					? "gone"
					: "unknown";
			}
		},
	};
}

/** The Durable Object: the work above over its own SQLite, its alarm the schedules. */
export class WarehouseDO<Env extends WarehouseEnv = WarehouseEnv> extends DurableObject<Env> {
	private work: Warehouse | null = null;
	private held: SqlStorage | null = null;

	/** The object's SQL, held to Cloudflare's limits where its env sets `SQL_LIMITS_STRICT`. */
	private get sql(): SqlStorage {
		return (this.held ??= objectSql(this.ctx.storage.sql, this.env));
	}

	private warehouse(project?: string): Warehouse {
		if (this.work) return this.work;
		const sql = this.sql;
		sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		if (project) {
			sql.exec(
				"INSERT INTO meta (key, value) VALUES ('project', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
				project,
			);
		}
		const name =
			project ??
			(sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'project'").toArray()[0]
				?.value as string);
		const workflows = this.env.WAREHOUSE_SYNCS;
		const starter: SyncStarter = {
			start: async (params) => {
				if (!workflows)
					throw new Error(
						"imports need the WAREHOUSE_SYNCS Workflow, which this deployment has not bound",
					);
				await workflows.create({ id: params.jobId, params });
			},
			stop: async (jobId) => {
				const instance = await workflows?.get(jobId);
				await instance?.terminate();
			},
		};
		this.work = new Warehouse(
			sql as unknown as Sql,
			name,
			starter,
			Date.now,
			() => uuidT(Date.now()),
			workflowRuns(this.env.MODEL_RUNS),
			projectZone(this.env.PROJECT_TIMEZONE),
		);
		return this.work;
	}

	/** Every call names its project first, which the alarm then reads back. */
	private of(project: string): Warehouse {
		return this.warehouse(project);
	}

	private async arm(work: Warehouse): Promise<void> {
		const next = soonest(work.state.nextDue(), work.models.nextDue());
		if (next === null) return;
		const set = await this.ctx.storage.getAlarm();
		if (set === null || set > next) await this.ctx.storage.setAlarm(next);
	}

	override async alarm(): Promise<void> {
		const work = this.warehouse();
		work.state.prune(Date.now());
		const next = await work.tick();
		await this.modelsTick(work);
		const due = soonest(next, work.models.nextDue());
		if (due !== null) await this.ctx.storage.setAlarm(due);
	}

	/**
	 * Data modeling's part of the alarm (API.md §5.37): the rebuilds an
	 * erasure owes started, and old generations dropped from the catalog,
	 * files and all, where the deployment can write it.
	 */
	private async modelsTick(work: Warehouse): Promise<void> {
		await work.models.tick().catch((error: unknown) => {
			console.error("views' alarm failed", error instanceof Error ? error.message : "error");
		});
		const now = Date.now();
		const target = ratesTarget(this.env);
		for (const { location } of work.models.state.dueDrops(now)) {
			const dot = location.indexOf(".");
			try {
				if (!target) throw new Error("no catalog this deployment writes");
				await target.catalog.dropTable(location.slice(0, dot), location.slice(dot + 1), true);
				work.models.state.dropped(location);
			} catch (error) {
				// Tried again later, so the alarm never fires in a loop on it.
				work.models.state.postponeDrop(location, now + DROP_RETRY_MS);
				console.error(
					"a view's old table was not dropped",
					error instanceof Error ? error.message : "error",
				);
			}
		}
	}

	// ---- What the API asks -------------------------------------------------

	async sources(project: string, includeDeleted = false) {
		return this.of(project).state.sources(includeDeleted);
	}
	async source(project: string, id: string) {
		return this.of(project).state.source(id);
	}
	async putSource(project: string, source: WarehouseSource) {
		const work = this.of(project);
		const kept = work.state.putSource(source);
		// What its tables deliver may have changed, so the views' tiers are made again (§5.37).
		work.models.reconcileTiers();
		await this.arm(work);
		return kept;
	}
	async schemas(project: string, sourceId?: string, includeDeleted = false) {
		return this.of(project).state.schemas(sourceId, includeDeleted);
	}
	async schema(project: string, id: string) {
		return this.of(project).state.schema(id);
	}
	/** A schema kept, and its schedule made again from it; run at once where asked. */
	async putSchema(
		project: string,
		schema: WarehouseSchema,
		options: { runNow?: boolean; by?: string | null } = {},
	) {
		const work = this.of(project);
		work.state.putSchema(schema);
		const job = await work.schedule(schema.id, options);
		// A table's cadence is a floor for the views reading it: their tiers are made again (§5.37).
		work.models.reconcileTiers();
		await this.arm(work);
		return { schema: work.state.schema(schema.id) as WarehouseSchema, job };
	}
	async startSync(project: string, schemaId: string, by: string | null) {
		const work = this.of(project);
		return work.startSync(schemaId, { by });
	}
	async cancel(project: string, schemaId: string, reason?: string) {
		return this.of(project).cancel(schemaId, reason);
	}
	async jobs(project: string, sourceId: string, query: Parameters<WarehouseState["jobs"]>[1]) {
		return this.of(project).state.jobs(sourceId, query);
	}
	async lastCompletedJob(project: string, sourceId: string) {
		return this.of(project).state.lastCompletedJob(sourceId);
	}
	async runningJob(project: string, schemaId: string) {
		return this.of(project).state.runningJob(schemaId);
	}
	async tables(project: string, includeDeleted = false) {
		return this.of(project).state.tables(includeDeleted);
	}
	async table(project: string, id: string) {
		return this.of(project).state.table(id);
	}
	async putTable(project: string, table: WarehouseTable) {
		const work = this.of(project);
		const kept = work.state.putTable(table);
		work.models.reconcileTiers();
		await this.arm(work);
		return kept;
	}
	async logs(project: string, schemaId: string, query: Parameters<WarehouseState["logs"]>[1]) {
		return this.of(project).state.logs(schemaId, query);
	}
	async newId(project: string) {
		return this.of(project).id();
	}

	// ---- Exchange rates (`rates.ts`) -------------------------------------------

	/**
	 * Brings the exchange rates up to yesterday, once a day: what the hourly
	 * cron asks. Without the catalog's bindings there is nowhere to write them.
	 */
	async refreshRates(project: string): Promise<RatesOutcome> {
		const work = this.of(project);
		const target = ratesTarget(this.env);
		if (!target) {
			return {
				through: work.rates.meta().through,
				status: "failed",
				error:
					"exchange rates are written to the catalog: set TABLES, R2_CATALOG_TOKEN, R2_SQL_ACCOUNT_ID and R2_SQL_BUCKET",
			};
		}
		return refreshRates({
			state: work.rates,
			target,
			fetch: (url, init) => fetch(url, init),
			appId: this.env.OPEN_EXCHANGE_RATES_APP_ID,
			now: Date.now(),
		});
	}

	/** Where the exchange rates stand: the last day their tables hold. */
	async ratesMeta(project: string): Promise<RatesMeta> {
		return this.of(project).rates.meta();
	}

	// ---- Webhooks (`stripe-webhook.ts`, `drain.ts`) -----------------------------

	/** A delivery noted: answered only once its write is durable, as the object's output gate holds the answer. */
	async recordDelivery(
		project: string,
		sourceId: string,
		objectType: string,
		objectId: string,
		tally: Partial<DeliveryCounts>,
	) {
		return this.of(project).recordDelivery(sourceId, objectType, objectId, tally);
	}
	async countDeliveries(project: string, sourceId: string, tally: Partial<DeliveryCounts>) {
		this.of(project).countDeliveries(sourceId, tally);
	}
	async claimPending(project: string, jobId: string, after: string | null, limit: number) {
		return this.of(project).claimPending(jobId, after, limit);
	}
	async webhookStatus(project: string, sourceId: string, since: number) {
		return this.of(project).webhookStatus(sourceId, since);
	}

	// ---- Views (API.md §5.37, `models.ts`) -------------------------------------

	async views(project: string) {
		return this.of(project).models.list();
	}
	async view(project: string, id: string) {
		return this.of(project).models.get(id);
	}
	async viewEdges(project: string) {
		return this.of(project).models.state.edges();
	}
	async createView(project: string, input: ViewInput) {
		const work = this.of(project);
		const made = work.models.create(input);
		// Its target may have made a tier, which the alarm fires.
		await this.arm(work);
		return made;
	}
	async updateView(project: string, id: string, change: ViewChange) {
		const work = this.of(project);
		const changed = work.models.update(id, change);
		await this.arm(work);
		return changed;
	}
	async deleteView(project: string, id: string) {
		const work = this.of(project);
		const done = work.models.delete(id);
		await this.arm(work);
		return done;
	}
	async materializeView(project: string, id: string, frequency: string, by: string | null) {
		const work = this.of(project);
		const done = await work.models.materialize(id, frequency, by);
		await this.arm(work);
		return done;
	}
	async revertView(project: string, id: string) {
		const work = this.of(project);
		const reverted = work.models.revert(id);
		await this.arm(work);
		return reverted;
	}
	async runView(project: string, id: string, fullRefresh: boolean, by: string | null) {
		return this.of(project).models.run(id, fullRefresh, by);
	}
	async runViewNodes(
		project: string,
		id: string,
		direction: "upstream" | "downstream",
		by: string | null,
	) {
		return this.of(project).models.runNodes(id, direction, by);
	}
	async cancelView(project: string, id: string) {
		const work = this.of(project);
		const cancelled = work.models.cancel(id);
		await this.arm(work);
		return cancelled;
	}
	async resumeView(project: string, id: string) {
		return this.of(project).models.resume(id);
	}
	async modelJobs(project: string, query: Parameters<ViewsState["jobs"]>[0]) {
		const state = this.of(project).models.state;
		return { jobs: state.jobs(query), count: state.countJobs(query) };
	}
	async modelJob(project: string, id: string) {
		return this.of(project).models.state.job(id);
	}
	async runningModelJobs(project: string) {
		return this.of(project).models.state.runningJobs();
	}
	async recentModelJobs(project: string) {
		return this.of(project).models.state.recentJobs();
	}
	async viewLogs(project: string, id: string, query: Parameters<ViewsState["logs"]>[1]) {
		return this.of(project).models.state.logs(id, query);
	}
	/** After an erasure: the materialized views reaching people owe a rebuild, and the alarm is set for it. */
	async oweRebuilds(project: string) {
		const work = this.of(project);
		const owed = work.models.oweRebuilds();
		await this.arm(work);
		return owed;
	}
	async owedRebuilds(project: string) {
		return this.of(project).models.owed();
	}

	// ---- Tiers (API.md §5.37, `tiers.ts`) ----------------------------------------

	/** A view's `sync_frequency_bounds`; null where there is none. */
	async viewFrequencyBounds(project: string, id: string) {
		return this.of(project).models.frequencyBounds(id);
	}
	/** Each scheduled view's cadence and its tier's next fire. */
	async viewCadences(project: string) {
		return this.of(project).models.cadences();
	}
	/** The project's tiers. */
	async modelTiers(project: string) {
		return this.of(project).models.tiers.tiers();
	}
	/** A view's tier pinned to a phase, or spread again. */
	async setViewAnchor(project: string, id: string, anchorMinutes: number | null) {
		const work = this.of(project);
		const set = work.models.setAnchor(id, anchorMinutes);
		await this.arm(work);
		return set;
	}
	/** What revenue views read, as the API compiled them (§5.35). */
	async noteRevenueLineage(project: string, lineage: Record<string, string[]>) {
		const work = this.of(project);
		work.models.noteRevenueLineage(lineage);
		await this.arm(work);
	}

	// ---- What a view's run reports (`model-run.ts`) ------------------------------

	async beginModelRun(project: string, params: ModelRunParams) {
		const work = this.of(project);
		const structure = await work.models.beginRun(params);
		// What it preempted wrote generations to drop.
		await this.arm(work);
		return structure;
	}
	async openModelJob(project: string, params: ModelRunParams, viewId: string) {
		return this.of(project).models.openJob(params, viewId);
	}
	async priceModelJob(
		project: string,
		jobId: string,
		estimate: ModelJob["estimate"],
		write?: WritePlan,
	) {
		const models = this.of(project).models;
		const refused = models.priceJob(jobId, estimate, modelingDailyBytes(this.env));
		// Where it may go on, how it writes is kept on the job (§5.37).
		if (refused === null && write) models.planJob(jobId, write);
		return refused;
	}
	async modelSliceCommitted(
		project: string,
		jobId: string,
		rows: number,
		progress?: SliceProgress,
	) {
		return this.of(project).models.sliceCommitted(jobId, rows, progress);
	}
	async rebuildModelJob(project: string, jobId: string, reason: string) {
		return this.of(project).models.rebuildJob(jobId, reason);
	}
	async compactModelJob(project: string, jobId: string) {
		return this.of(project).models.compactJob(jobId);
	}
	async modelJobRunning(project: string, jobId: string) {
		return this.of(project).models.stillRunning(jobId);
	}
	async finishModelJob(project: string, jobId: string, done: FinishedRun) {
		const work = this.of(project);
		const kept = work.models.finishJob(jobId, done);
		await this.arm(work);
		return kept;
	}
	async failModelJob(
		project: string,
		jobId: string,
		failure: { error: string; cancelled?: boolean },
	) {
		const work = this.of(project);
		const failed = work.models.failJob(jobId, failure);
		await this.arm(work);
		return failed;
	}
	async skipModelJobs(project: string, params: ModelRunParams, skipped: SkippedNode[]) {
		this.of(project).models.skipJobs(params, skipped);
	}
	async logModelJob(
		project: string,
		jobId: string,
		level: "debug" | "info" | "warn" | "error",
		message: string,
	) {
		this.of(project).models.logJob(jobId, level, message);
	}

	// ---- What a sync's Workflow reports --------------------------------------

	async startJob(project: string, jobId: string) {
		return this.of(project).startJob(jobId);
	}
	async committed(project: string, jobId: string, batch: BatchCommitted) {
		return this.of(project).committed(jobId, batch);
	}
	async finishJob(project: string, jobId: string, outcome: SyncOutcome) {
		const work = this.of(project);
		const ended = await work.finishJob(jobId, outcome);
		// A failure retrying cannot mend turns its schema off: what reads it is then best-effort.
		work.models.reconcileTiers();
		await this.arm(work);
		return ended;
	}
	async logJob(
		project: string,
		jobId: string,
		level: "debug" | "info" | "warn" | "error",
		message: string,
	) {
		const work = this.of(project);
		const job = work.state.job(jobId);
		if (job) work.log(job, level, message);
	}

	// Safe to run twice, so the runtime's automatic retries may run them again where it cannot
	// tell a call arrived: reads, upserts of what the caller sends (a source, a table, an anchor,
	// revenue lineage, rebuilds owed), and `startJob`, which decides a reset once. Not the rest:
	// they make ids or runs, start or stop Workflows, count rows, deliveries or bytes, append
	// logs or jobs, claim pending objects, or end a job whose second end answers otherwise.
	static {
		/* oxlint-disable typescript/unbound-method -- retryable() is given the methods themselves and calls none of them */
		retryable(
			this.prototype.sources,
			this.prototype.source,
			this.prototype.putSource,
			this.prototype.schemas,
			this.prototype.schema,
			this.prototype.jobs,
			this.prototype.lastCompletedJob,
			this.prototype.runningJob,
			this.prototype.tables,
			this.prototype.table,
			this.prototype.putTable,
			this.prototype.logs,
			this.prototype.ratesMeta,
			this.prototype.webhookStatus,
			this.prototype.views,
			this.prototype.view,
			this.prototype.viewEdges,
			this.prototype.modelJobs,
			this.prototype.modelJob,
			this.prototype.runningModelJobs,
			this.prototype.recentModelJobs,
			this.prototype.viewLogs,
			this.prototype.oweRebuilds,
			this.prototype.owedRebuilds,
			this.prototype.viewFrequencyBounds,
			this.prototype.viewCadences,
			this.prototype.modelTiers,
			this.prototype.setViewAnchor,
			this.prototype.noteRevenueLineage,
			this.prototype.modelJobRunning,
			this.prototype.startJob,
		);
		/* oxlint-enable typescript/unbound-method */
	}
}

/**
 * What the object answers, typed: its stub calls a row holding settings
 * (`Record<string, unknown>`) unserializable, and so types the answer as
 * nothing at all.
 */
const answered = <T>(call: unknown) => call as Promise<T>;

/** A project's imports object, as the API and a sync ask it. */
export function objectWarehouse(namespace: DurableObjectNamespace<WarehouseDO>, project: string) {
	const stub = () => namespace.getByName(`warehouse:${project}`);
	return {
		sources: (includeDeleted = false) =>
			answered<WarehouseSource[]>(stub().sources(project, includeDeleted)),
		source: async (id: string) => (await stub().source(project, id)) as WarehouseSource | null,
		putSource: (source: WarehouseSource) =>
			answered<WarehouseSource>(stub().putSource(project, structuredClone(source))),
		schemas: (sourceId?: string, includeDeleted = false) =>
			answered<WarehouseSchema[]>(stub().schemas(project, sourceId, includeDeleted)),
		schema: async (id: string) => (await stub().schema(project, id)) as WarehouseSchema | null,
		putSchema: (schema: WarehouseSchema, options: { runNow?: boolean; by?: string | null } = {}) =>
			answered<{ schema: WarehouseSchema; job: WarehouseJob | null }>(
				stub().putSchema(project, structuredClone(schema), options),
			),
		startSync: async (schemaId: string, by: string | null) =>
			(await stub().startSync(project, schemaId, by)) as WarehouseJob | null,
		cancel: async (schemaId: string, reason?: string) =>
			(await stub().cancel(project, schemaId, reason)) as WarehouseJob | null,
		jobs: async (sourceId: string, query: Parameters<WarehouseState["jobs"]>[1]) =>
			(await stub().jobs(project, sourceId, query)) as WarehouseJob[],
		lastCompletedJob: async (sourceId: string) =>
			(await stub().lastCompletedJob(project, sourceId)) as WarehouseJob | null,
		runningJob: async (schemaId: string) =>
			(await stub().runningJob(project, schemaId)) as WarehouseJob | null,
		tables: async (includeDeleted = false) =>
			(await stub().tables(project, includeDeleted)) as WarehouseTable[],
		table: async (id: string) => (await stub().table(project, id)) as WarehouseTable | null,
		putTable: async (table: WarehouseTable) =>
			(await stub().putTable(project, structuredClone(table))) as WarehouseTable,
		logs: async (schemaId: string, query: Parameters<WarehouseState["logs"]>[1]) =>
			(await stub().logs(project, schemaId, query)) as unknown[],
		newId: async () => (await stub().newId(project)) as string,
		startJob: async (jobId: string) =>
			(await stub().startJob(project, jobId)) as SyncContext | null,
		committed: async (jobId: string, batch: BatchCommitted) =>
			(await stub().committed(project, jobId, structuredClone(batch))) as WarehouseJob | null,
		finishJob: async (jobId: string, outcome: SyncOutcome) =>
			(await stub().finishJob(project, jobId, outcome)) as WarehouseJob | null,
		logJob: async (jobId: string, level: "debug" | "info" | "warn" | "error", message: string) => {
			await stub().logJob(project, jobId, level, message);
		},
		refreshRates: async () => (await stub().refreshRates(project)) as RatesOutcome,
		ratesMeta: async () => (await stub().ratesMeta(project)) as RatesMeta,
		recordDelivery: async (
			sourceId: string,
			objectType: string,
			objectId: string,
			tally: Partial<DeliveryCounts> = {},
		) =>
			(await stub().recordDelivery(project, sourceId, objectType, objectId, { ...tally })) as {
				tables: number;
			},
		countDeliveries: async (sourceId: string, tally: Partial<DeliveryCounts>) => {
			await stub().countDeliveries(project, sourceId, { ...tally });
		},
		claimPending: async (jobId: string, after: string | null, limit: number) =>
			(await stub().claimPending(project, jobId, after, limit)) as PendingObject[],
		views: async () => (await stub().views(project)) as ViewWithRun[],
		view: async (id: string) => (await stub().view(project, id)) as ViewWithRun | null,
		viewEdges: async () => (await stub().viewEdges(project)) as Edge[],
		createView: async (input: ViewInput) =>
			(await stub().createView(project, structuredClone(input))) as StoredView | ModelRefusal,
		updateView: async (id: string, change: ViewChange) =>
			(await stub().updateView(project, id, structuredClone(change))) as
				| StoredView
				| ModelRefusal
				| null,
		deleteView: async (id: string) =>
			(await stub().deleteView(project, id)) as true | ModelRefusal | null,
		materializeView: async (id: string, frequency: string, by: string | null) =>
			(await stub().materializeView(project, id, frequency, by)) as
				| { view: StoredView; runId: string }
				| ModelRefusal
				| null,
		revertView: async (id: string) => (await stub().revertView(project, id)) as StoredView | null,
		runView: async (id: string, fullRefresh: boolean, by: string | null) =>
			(await stub().runView(project, id, fullRefresh, by)) as
				| { runId: string; joined: boolean }
				| ModelRefusal
				| null,
		runViewNodes: async (id: string, direction: "upstream" | "downstream", by: string | null) =>
			(await stub().runViewNodes(project, id, direction, by)) as {
				runId: string;
				nodes: string[];
			} | null,
		cancelView: async (id: string) =>
			(await stub().cancelView(project, id)) as { cancelled: number } | ModelRefusal | null,
		resumeView: async (id: string) => (await stub().resumeView(project, id)) as boolean | null,
		modelJobs: async (query: Parameters<ViewsState["jobs"]>[0]) =>
			(await stub().modelJobs(project, query)) as { jobs: ModelJob[]; count: number },
		modelJob: async (id: string) => (await stub().modelJob(project, id)) as ModelJob | null,
		runningModelJobs: async () => (await stub().runningModelJobs(project)) as ModelJob[],
		recentModelJobs: async () => (await stub().recentModelJobs(project)) as ModelJob[],
		viewLogs: async (id: string, query: Parameters<ViewsState["logs"]>[1]) =>
			(await stub().viewLogs(project, id, query)) as ViewLogLine[],
		oweRebuilds: async () => (await stub().oweRebuilds(project)) as number,
		owedRebuilds: async () => (await stub().owedRebuilds(project)) as number,
		viewFrequencyBounds: async (id: string) =>
			(await stub().viewFrequencyBounds(project, id)) as SyncFrequencyBounds | null,
		viewCadences: async () =>
			(await stub().viewCadences(project)) as Record<
				string,
				{ cadence: string | null; next_fire: number | null }
			>,
		modelTiers: async () => (await stub().modelTiers(project)) as StoredTier[],
		setViewAnchor: async (id: string, anchorMinutes: number | null) =>
			(await stub().setViewAnchor(project, id, anchorMinutes)) as StoredView | ModelRefusal | null,
		noteRevenueLineage: async (lineage: Record<string, string[]>) => {
			await stub().noteRevenueLineage(project, structuredClone(lineage));
		},
		beginModelRun: async (params: ModelRunParams) =>
			(await stub().beginModelRun(project, structuredClone(params))) as RunStructure | null,
		openModelJob: async (params: ModelRunParams, viewId: string) =>
			(await stub().openModelJob(project, structuredClone(params), viewId)) as {
				job: ModelJob;
				view: StoredView;
				table: string;
			} | null,
		priceModelJob: async (jobId: string, estimate: ModelJob["estimate"], write?: WritePlan) =>
			(await stub().priceModelJob(
				project,
				jobId,
				estimate,
				write === undefined ? undefined : structuredClone(write),
			)) as string | null,
		modelSliceCommitted: async (jobId: string, rows: number, progress?: SliceProgress) =>
			(await stub().modelSliceCommitted(
				project,
				jobId,
				rows,
				progress === undefined ? undefined : structuredClone(progress),
			)) as boolean,
		rebuildModelJob: async (jobId: string, reason: string) =>
			(await stub().rebuildModelJob(project, jobId, reason)) as string | null,
		compactModelJob: async (jobId: string) =>
			(await stub().compactModelJob(project, jobId)) as string | null,
		modelJobRunning: async (jobId: string) =>
			(await stub().modelJobRunning(project, jobId)) as boolean,
		finishModelJob: async (jobId: string, done: FinishedRun) =>
			(await stub().finishModelJob(project, jobId, structuredClone(done))) as boolean,
		failModelJob: async (jobId: string, failure: { error: string; cancelled?: boolean }) =>
			(await stub().failModelJob(project, jobId, failure)) as ModelJob | null,
		skipModelJobs: async (params: ModelRunParams, skipped: SkippedNode[]) => {
			await stub().skipModelJobs(project, structuredClone(params), structuredClone(skipped));
		},
		logModelJob: async (
			jobId: string,
			level: "debug" | "info" | "warn" | "error",
			message: string,
		) => {
			await stub().logModelJob(project, jobId, level, message);
		},
		webhookStatus: async (sourceId: string, since: number) =>
			(await stub().webhookStatus(project, sourceId, since)) as {
				pending: Record<string, number>;
				deliveries: DeliveryCounts & { last_received_at: number | null };
			},
	};
}

export type WarehouseClient = ReturnType<typeof objectWarehouse>;

/** The sooner of two times, either of which may be none. */
function soonest(a: number | null, b: number | null): number | null {
	if (a === null) return b;
	if (b === null) return a;
	return Math.min(a, b);
}
