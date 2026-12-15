/**
 * The Durable Objects whose code loads when one is first used (index.ts's
 * `lazyObject`): each as the Worker had it, placed and with its own hooks.
 */

import { TokenDO } from "@plovent/api";
import { FormsDO as FormsObject } from "@plovent/api";
import { type CapturedBatch, type EdgeOptions, ingestCaptured } from "@plovent/edge";
import type { IngestResult } from "@plovent/ingest";
import { BatchExportsDO as BatchExportsObject } from "@plovent/batch-exports";
import { LibraryDO as LibraryObject, type LiveDefinition } from "@plovent/library";
import { WarehouseDO as WarehouseObject } from "@plovent/warehouse";
import { AdsDO as AdsObject } from "@plovent/warehouse/ads";
import { DestinationsDO } from "@plovent/destinations";
import { seedTally } from "@plovent/person";
import { R2SqlEngine } from "@plovent/query";
import { RollupDO as RollupObject } from "@plovent/rollup";
import {
	type ExperimentPointsHook,
	type ActivityArchive,
	FlagsDO as FlagStoreDO,
	objectFlagStore,
	r2ActivityArchive,
	renewEveryOf,
	type Seeding,
} from "@plovent/flags";
import { DEFAULT_CATALOG, DIALECTS, RAW_LAG_MS } from "@plovent/query";
import { IssuesDO, NOTICE_LATE_MS, type OutboxState } from "@plovent/error-tracking";
import { DailyJob } from "./daily-job.ts";
import { healthBinding, HealthDO, movedAlarm, watchedAlarm } from "./health.ts";
import { keepHeartbeat, moveHeartbeat } from "./heartbeat.ts";
import { placed } from "./jurisdiction.ts";
import { offeredEnv } from "./products.ts";
import { labIngestOptions } from "./lab.ts";
import { LabBufferObject, type Owner } from "./lab-buffer.ts";
import { LabK2Consumer } from "./lab-k2.ts";
import type { Env } from "./env.ts";
import { ingestOptionsOf, projectNamed, projectZone, varsOf } from "./capture.ts";

/**
 * A project's issues object or shard, its outbox watched by the health check
 * (§4.8): a shard whose notices wait undelivered has a heartbeat, `notices:`
 * and its name, due a day after the oldest was made; gone well once all are
 * sent. A shard that never had to send one itself keeps none.
 */
class WatchedIssuesDO extends IssuesDO<Env> {
	protected override async noticesWaiting(left: OutboxState, now: number): Promise<void> {
		await super.noticesWaiting(left, now);
		const name = `notices:${this.ctx.id.name ?? this.ctx.id.toString()}`;
		const watched = this.ctx.storage.kv.get<boolean>(NOTICES_WATCHED) === true;
		if (left) {
			if (now - left.oldest_at < NOTICE_LATE_MS / 24 && !watched) return;
			this.ctx.storage.kv.put(NOTICES_WATCHED, true);
			await moveHeartbeat(this.env.HEALTH, name, left.oldest_at + NOTICE_LATE_MS);
		} else if (watched) {
			this.ctx.storage.kv.delete(NOTICES_WATCHED);
			await keepHeartbeat(this.env.HEALTH, name, { ok: true, due_at: null });
		}
	}
}

/** Kept by a shard whose outbox the health check watches. */
const NOTICES_WATCHED = "notices_watched";

// Every object is placed: its Durable Object bindings scoped to the deployment's
// JURISDICTION (jurisdiction.ts). These are the objects whose code loads when one
// is first used (index.ts); capture's are in the main module.
export const PlacedDailyJob = placed(DailyJob);
export const PlacedFormsDO = placed(FormsObject);
export const PlacedDestinationsDO = placed(DestinationsDO);
export const PlacedHealthDO = placed(HealthDO);
export const PlacedIssuesDO = placed(WatchedIssuesDO);
export const PlacedTokenDO = placed(TokenDO);

/**
 * The rollup's object (`@plovent/rollup`): its late index's walk, every five
 * minutes on its alarm, watched by the deployment's health check (§4.8).
 */
export class RollupDO extends placed(RollupObject) {
	override async alarm(): Promise<void> {
		await watchedAlarm(healthBinding(this.env), this.ctx.storage, "alarm:late_index", () =>
			super.alarm(),
		);
	}
}

/**
 * The ingest lab's buffer (lab-buffer.ts, arms f, g and i): a visitor's
 * batches ingested by the real pipeline, f's and g's without a
 * deduplicator, the object being one, i's through arm c's pool.
 */
export class LabBufferDO extends placed(LabBufferObject) {
	protected override ingest(batch: CapturedBatch, owner: Owner): Promise<IngestResult> {
		const env = this.env as unknown as Env;
		const ctx = {
			waitUntil: (promise: Promise<unknown>) => this.ctx.waitUntil(promise),
			passThroughOnException: () => undefined,
			props: {},
		} as unknown as ExecutionContext;
		const options = ingestOptionsOf(env, ctx);
		if (owner === "worker") return ingestCaptured(batch, labIngestOptions(options, env));
		const { dedupe: _object, ...deps } = options.deps;
		return ingestCaptured(batch, { ...options, deps });
	}
}

/**
 * The ingest lab's K2 consumers (lab-k2.ts, arm e): batches pulled from the
 * lab's stream, ingested with arm c's pool deduplicator.
 */
export class LabK2ConsumerDO extends placed(LabK2Consumer) {
	protected override ingestOptions(): EdgeOptions {
		const env = this.env as unknown as Env;
		const ctx = {
			waitUntil: (promise: Promise<unknown>) => this.ctx.waitUntil(promise),
			passThroughOnException: () => undefined,
			props: {},
		} as unknown as ExecutionContext;
		return labIngestOptions(ingestOptionsOf(env, ctx), env);
	}
}

/**
 * A project's batch exports (`@plovent/batch-exports`): while the product is
 * parked, its alarm starts no run, its Workflow left out (API.md §3.12).
 */
export class BatchExportsDO extends placed(BatchExportsObject)<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, offeredEnv(env));
	}

	/** Its schedule's alarm, watched by the health check (§4.8). */
	override async alarm(): Promise<void> {
		await watchedAlarm(this.env.HEALTH, this.ctx.storage, alarmName(this.ctx), () => super.alarm());
	}
}

/**
 * A project's imports and views (`@plovent/warehouse`): while either is
 * parked, its alarm starts none of its Workflow's runs (API.md §3.12).
 */
export class WarehouseDO extends placed(WarehouseObject)<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, offeredEnv(env));
	}

	/** Its schedules' alarm, watched by the health check (§4.8). */
	override async alarm(): Promise<void> {
		await watchedAlarm(this.env.HEALTH, this.ctx.storage, alarmName(this.ctx), () => super.alarm());
	}
}

/** An object's alarm's heartbeat: `alarm:` and its name, `flags:shop` say. */
const alarmName = (ctx: DurableObjectState) => `alarm:${ctx.id.name ?? ctx.id.toString()}`;

/**
 * A project's ad accounts (`@plovent/warehouse/ads`, API.md §5.64): their
 * sealed credentials, runs and Google's operations a day; its alarm starts
 * each account's daily read. Its Search Console connections (§5.72) are
 * kept and read here too. The loop's, so never parked.
 */
export class AdsDO extends placed(AdsObject)<Env> {
	/** Its daily reads' alarm, watched by the health check (§4.8). */
	override async alarm(): Promise<void> {
		await watchedAlarm(this.env.HEALTH, this.ctx.storage, alarmName(this.ctx), () => super.alarm());
	}
}

/**
 * A project's flags object, told the project's zone, which its tallies
 * count days in, and how to seed them: the events table through R2 SQL, and
 * each person's object (FLAGS.md §5). Without R2 SQL, a tally is never
 * ready, and a flag naming a cohort that asks what the person did fails.
 */
export class FlagsDO extends placed(FlagStoreDO)<Env> {
	/** The project it keeps the flags of: its name says, `flags:<project>`. */
	private project(): string {
		return projectNamed(this.env, this.ctx.id.name, "flags:");
	}

	protected override zone(): string {
		return projectZone(varsOf(this.env, this.project()));
	}

	protected override renewEvery(): number | null {
		return renewEveryOf(this.env.TALLY_RENEW_HOURS);
	}

	/** Its alarm, seeding tallies and starting experiments' points, watched by the health check (§4.8). */
	override async alarm(): Promise<void> {
		await watchedAlarm(this.env.HEALTH, this.ctx.storage, alarmName(this.ctx), () => super.alarm());
	}

	/**
	 * Where the activity record's oldest entries go past its budget (API.md
	 * §5.45): the `TABLES` bucket, under a prefix of the project's own, kept
	 * as long as the bucket is. Without it, they are dropped.
	 */
	protected override activityArchive(): ActivityArchive | null {
		const { TABLES } = this.env;
		return TABLES ? r2ActivityArchive(TABLES, `activity/${this.project()}/`) : null;
	}

	/** Saved experiments' points (API.md §5.39): each due experiment-day an `EXPERIMENT_POINTS` instance. */
	protected override experimentPoints(): ExperimentPointsHook | null {
		const { EXPERIMENT_POINTS } = this.env;
		return EXPERIMENT_POINTS ? { workflow: EXPERIMENT_POINTS, project: this.project() } : null;
	}

	protected override seeding(): Seeding | null {
		const { R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_SQL_TOKEN, PERSON } = this.env;
		if (!R2_SQL_ACCOUNT_ID || !R2_SQL_BUCKET || !R2_SQL_TOKEN) return null;
		return {
			engine: new R2SqlEngine({
				account_id: R2_SQL_ACCOUNT_ID,
				bucket: R2_SQL_BUCKET,
				token: R2_SQL_TOKEN,
			}),
			tables: {
				project: this.project(),
				catalog: DEFAULT_CATALOG,
				dialect: DIALECTS.r2sql,
				lag: RAW_LAG_MS,
			},
			fold: async (personId, key, since, counts) => {
				await seedTally(PERSON, this.project(), personId, key, since, counts);
			},
		};
	}
}

/**
 * A project's insights, dashboards and alerts (`@plovent/library`): its
 * alerts' schedules kept in its project's zone.
 */
export class LibraryDO extends placed(LibraryObject)<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		// A parked product's Workflows out: its alarm schedules none of them (API.md §3.12).
		super(ctx, offeredEnv(env));
	}

	protected override alertVars(): Env {
		return varsOf(this.env, projectNamed(this.env, this.ctx.id.name, "library:"));
	}

	/** Its live alerts handed to the project's flags object, whose definitions copy ingest matches with (§5.29). */
	protected override async publishLiveAlerts(
		project: string,
		definitions: LiveDefinition[],
		now: number,
	): Promise<void> {
		const { FLAGS } = this.env;
		if (!FLAGS) return;
		await objectFlagStore(FLAGS, project).putLiveAlerts?.(definitions, now);
	}

	/** Whether its alarm is running: its heartbeat is then kept once it has run. */
	private running = false;

	/** Its alarm, the schedule of alerts and subscriptions, watched by the health check (§4.8). */
	override async alarm(): Promise<void> {
		this.running = true;
		try {
			await watchedAlarm(this.env.HEALTH, this.ctx.storage, alarmName(this.ctx), () =>
				super.alarm(),
			);
		} finally {
			this.running = false;
		}
	}

	/**
	 * Its alarm set outside its run, as a check's Workflow reporting back sets
	 * it, from the check's hold to the next one due: the heartbeat due then.
	 */
	protected override async alarmSet(at: number): Promise<void> {
		if (!this.running) await movedAlarm(this.env.HEALTH, alarmName(this.ctx), at);
	}
}
