/**
 * The daily job, as a Cloudflare Container: the Iceberg writes a Worker cannot
 * do, because they need a JVM.
 *
 * Five of them, in order (`containers/daily/run.sh`). Erasures owed to the
 * tables: `scripts/erase.py --queue` claims everything queued, erases it in one
 * pass and reports back through the erasure route. Then events stored twice:
 * `scripts/dedupe_events.py` counts each settled day's copies over
 * `DEDUPE_LOOKBACK_DAYS` (7 unless set) and keeps each event once where a day's
 * copies are more than `DEDUPE_THRESHOLD` of its rows (any copy unless set),
 * then reports the hours it took them from to `/_plovent/copies`, where the
 * rollup and the 15-minute counts are checked again for them. A day over the
 * threshold it could not rewrite, or a report not taken, fails the run. Then the rollup:
 * `scripts/compact_rollup.py` regroups each settled day into a row per person,
 * day, event and arrival hour, which is what makes it worth reading for
 * browser traffic (`bench/ROLLUP-INGEST.md`). Then the first-seen table:
 * `scripts/compact_firsts.py` drops the rows a later first superseded, and
 * copies, which every first-time question would otherwise read. Then logs
 * and metrics: `scripts/expire_signals.py` deletes OpenTelemetry logs past
 * the days each was stamped with at intake (none past
 * `LOGS_MAX_RETENTION_DAYS`, 30 unless set; one stamped with none,
 * `LOGS_RETENTION_DAYS`, 14 unless set), metrics past
 * `METRICS_RETENTION_DAYS`, 30 unless set, as PostHog keeps them, and spans
 * past `TRACES_RETENTION_DAYS`, 14 unless set. Each parked product's part —
 * `person_distinct_ids` seeded for batch exports, and each signal expired —
 * runs only where `PRODUCTS` offers it (API.md §3.12). Then what the loop
 * keeps for a time, whatever is offered: recordings' summary rows and
 * console lines past their recording's days, heatmaps' points past
 * `HEATMAPS_RETENTION_DAYS`, 90 unless set, and, where any project keeps
 * them for a time, each such project's events and what was made from them
 * past its days (`events_retention_days`, `EVENTS_RETENTION_DAYS`; API.md
 * §3.10).
 *
 * The Worker's cron starts it once a day; `POST /v0/erasures/run` can start
 * it now, the whole job for a token on every project, else that token's
 * projects' erasures alone (API.md §7.5). One instance for the deployment,
 * so two runs never overlap.
 *
 * It drives its container through the Durable Object's own API
 * (`ctx.container`), which Cloudflare's `Container` class wraps, and which
 * Cloudflare maintains past 2026-12-31, when the class stops being updated.
 * While a run goes, an alarm each minute keeps the object awake: an idle
 * object's container is stopped, and only an awake one sees how it ended.
 *
 * It keeps its last run, when it started and how it ended, for the
 * deployment's health check (`health.ts`): a run that failed is an error in
 * the log when it ends, and a problem in `GET /v0/health` until the next.
 *
 * And, where `BACKUP` is bound, the daily backup (`backup.ts`, docs/recovery.md
 * §6): once the day's run has ended, so its erasures' rewrite is in what is
 * copied, the tables are copied to the backup bucket a page an alarm, the
 * container's watch taking the alarm back should a run start meanwhile. Each
 * backup ends in its heartbeat, with what it copied (API.md §4.8).
 */

import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import { StaticProjectRegistry } from "@plovent/adapters";
import { backupRetentionDays, productsOf } from "@plovent/schema";
import {
	BACKUP_ALLOWANCE_MS,
	BACKUP_HEARTBEAT,
	BackupRefused,
	type BackupRun,
	backupPage,
	backupRun,
	reportOf,
} from "./backup.ts";
import {
	errorName,
	expectHeartbeat,
	forgetHeartbeat,
	type HealthNamespace,
	keepHeartbeat,
} from "./heartbeat.ts";

export interface DailyJobEnv {
	R2_SQL_ACCOUNT_ID?: string;
	R2_SQL_BUCKET?: string;
	/**
	 * An R2 Data Catalog token that can write — the erasure deletes rows and
	 * rewrites files. Not `R2_SQL_TOKEN`, which only needs to read.
	 */
	R2_CATALOG_TOKEN?: string;
	/** The batch reports back through the erasure route, with this token. */
	ERASURE_TOKEN?: string;
	/** Where this Worker is reached, for the container to call back to. */
	PUBLIC_URL?: string;
	/** How many days OpenTelemetry logs are kept, where intake did not say: 14 unless set, PostHog's default. */
	LOGS_RETENTION_DAYS?: string | number;
	/** The most days any log record is kept, whatever its own days say: 30 unless set (API.md §5.23). */
	LOGS_MAX_RETENTION_DAYS?: string | number;
	/** How many days OpenTelemetry metrics are kept: 30 unless set, PostHog's default. */
	METRICS_RETENTION_DAYS?: string | number;
	/** How many days OpenTelemetry spans are kept: 14 unless set, as logs are. */
	TRACES_RETENTION_DAYS?: string | number;
	/** How many days heatmaps' points are kept from the day they arrived: 90 unless set, PostHog's. */
	HEATMAPS_RETENTION_DAYS?: string | number;
	/** How many settled days the daily job looks over for events stored twice: 7 unless set. */
	DEDUPE_LOOKBACK_DAYS?: string | number;
	/** The share of a day's rows its copies must pass for the daily job to rewrite it: 0 unless set, any copy. */
	DEDUPE_THRESHOLD?: string | number;
	/**
	 * How many days each project's events are kept from the day they arrived,
	 * where its entry in `PROJECTS` says nothing (API.md §3.10): unset, until
	 * they are deleted. Read with the projects, whose own days are over it.
	 */
	EVENTS_RETENTION_DAYS?: string | number | boolean;
	/** The deployment's projects, each perhaps with its events' days: see `index.ts`'s `Env`. */
	PROJECTS?: string | readonly object[];
	PROJECT_TOKEN?: string;
	PROJECT_ID?: string;
	/** The parked products the deployment offers (API.md §3.12): their parts of the job run only where they are. */
	PRODUCTS?: string | readonly string[];
	/** The bucket the tables live in: what the backup copies from. */
	TABLES?: R2Bucket;
	/** The backup bucket (docs/recovery.md §6): unbound, nothing is backed up. */
	BACKUP?: R2Bucket;
	/** How many days a copy lasts, as the backup bucket's lifecycle rule says: 21 unless set, and at most. */
	BACKUP_RETENTION_DAYS?: string | number;
	/** The deployment's heartbeats: the backup's is kept there. */
	HEALTH?: HealthNamespace;
}

/**
 * Each project's events' days, as JSON for `expire_signals.py --signal
 * events`, null for one keeping them until they are deleted — every project
 * listed, so the script knows where all keep them alike — or undefined
 * where none keeps them for a time, or the projects cannot be read, which
 * keeps them: a mistake in `PROJECTS` never deletes anything.
 */
export function eventsRetentionOf(env: DailyJobEnv): string | undefined {
	let projects: ReturnType<StaticProjectRegistry["list"]>;
	try {
		projects = StaticProjectRegistry.fromVars(env).list();
	} catch (error) {
		console.error(
			"events' retention unread: none expired",
			error instanceof Error ? error.message : "error",
		);
		return undefined;
	}
	if (projects.every((project) => project.events_retention_days === undefined)) return undefined;
	return JSON.stringify(
		Object.fromEntries(
			projects.map((project) => [project.id, project.events_retention_days ?? null]),
		),
	);
}

/** The one instance. */
export const DAILY_JOB_NAME = "daily";

/** The last run, as the health check reads it (`health.ts`). Times are epoch ms. */
export interface DailyRun {
	started_at: number | null;
	ended_at: number | null;
	/** Null for a run that ended without one: stopped at the cap, say. */
	exit_code: number | null;
	reason: string | null;
}

const LAST_RUN = "last_run";

/**
 * A cap, not a pace: a run takes minutes, and one still running after half an
 * hour has failed. Stopped then, the erasure claim lapses and the next day's
 * run takes the requests again; an uncompacted day waits a day.
 */
const RUN_CAP_MS = 30 * 60_000;

/** How often an alarm looks in on a run. */
const WATCH_MS = 60_000;

/** A backup due: set by the day's run, and taken once no run is going. */
const BACKUP_DUE = "backup_due";
/** The backup going, between its alarms: where it got to, and what it has done. */
const BACKUP_RUN = "backup_run";

/**
 * What one alarm's page of the backup may spend: half an invocation's 10,000
 * subrequests, and five of an alarm's fifteen minutes. A run of a bigger
 * bucket is the next alarm's, set at once.
 */
const BACKUP_SUBREQUESTS = 5_000;
const BACKUP_PAGE_MS = 5 * 60_000;

export class DailyJob extends DurableObject<DailyJobEnv> {
	/** This instance's watch on the container's exit, while it has one. */
	private watching: Promise<void> | null = null;

	constructor(ctx: DurableObjectState, env: DailyJobEnv) {
		super(ctx, env);
		// Restarted mid-run, by a deploy say: the timeout does not carry over,
		// and neither does the watch.
		const container = ctx.container;
		if (container?.running) {
			void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(RUN_CAP_MS));
			this.watch(container);
		}
	}

	/**
	 * The day's run, from the cron: the whole job, and then, where `BACKUP` is
	 * bound, the backup, once no run is going, so what is copied is what the
	 * run left. A run that does not start leaves nothing to wait for: the
	 * backup starts now. Without `BACKUP`, its heartbeat is forgotten: a
	 * backup turned off is never late.
	 */
	async daily(): Promise<{ started: boolean; reason?: string }> {
		if (!this.env.BACKUP) {
			await forgetHeartbeat(this.env.HEALTH, BACKUP_HEARTBEAT);
			return this.run();
		}
		await this.ctx.storage.put(BACKUP_DUE, Date.now());
		const outcome = await this.run();
		// A run going, started now or before, takes the alarm, and its end gives it back.
		if (!this.ctx.container?.running) await this.ctx.storage.setAlarm(Date.now());
		return outcome;
	}

	/**
	 * Starts a run, unless one is going or something it needs is missing: the
	 * whole job; or, with `erasures`, its erasures alone, of these projects or
	 * of every one where null, as a token on some projects starts it (API.md
	 * §7.5). The rest of the job waits for the next whole run.
	 */
	async run(
		options: { erasures?: { projects: readonly string[] | null } } = {},
	): Promise<{ started: boolean; reason?: string }> {
		const { R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_CATALOG_TOKEN, ERASURE_TOKEN, PUBLIC_URL } =
			this.env;
		if (
			!R2_SQL_ACCOUNT_ID ||
			!R2_SQL_BUCKET ||
			!R2_CATALOG_TOKEN ||
			!ERASURE_TOKEN ||
			!PUBLIC_URL
		) {
			return {
				started: false,
				reason:
					"the daily job needs R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_CATALOG_TOKEN, ERASURE_TOKEN and PUBLIC_URL",
			};
		}
		// An empty list is no project's erasures, never every project's.
		if (options.erasures?.projects?.length === 0) {
			return { started: false, reason: "there is no project's erasures to run" };
		}
		const container = this.ctx.container;
		if (!container) return { started: false, reason: "the daily job has no container" };
		if (container.running) return { started: false, reason: "a run is already going" };

		container.start({
			// R2 Data Catalog, and this Worker's erasure route.
			enableInternet: true,
			env: {
				ACCOUNT_ID: R2_SQL_ACCOUNT_ID,
				BUCKET: R2_SQL_BUCKET,
				CATALOG_TOKEN: R2_CATALOG_TOKEN,
				ERASURE_TOKEN,
				QUEUE_URL: `${PUBLIC_URL.replace(/\/+$/, "")}/_plovent/erase`,
				// Where the copy repair says which hours it rewrote, under ERASURE_TOKEN too.
				COPIES_URL: `${PUBLIC_URL.replace(/\/+$/, "")}/_plovent/copies`,
				// Erasures alone, a token's projects' or every one's: `run.sh` runs nothing else.
				...(options.erasures
					? {
							ERASURES_ONLY: "1",
							ERASURE_PROJECTS: options.erasures.projects?.join(",") ?? "",
						}
					: {}),
				// The instance has 6 GiB; Spark's driver needs well under half.
				SPARK_DRIVER_MEMORY: "2g",
				// The parked products offered, by name, `all` spelled out: `run.sh` runs a
				// parked product's part only where it is offered (API.md §3.12).
				PRODUCTS: [...productsOf(this.env.PRODUCTS)].sort().join(","),
				...(this.env.LOGS_RETENTION_DAYS === undefined
					? {}
					: { LOGS_RETENTION_DAYS: String(this.env.LOGS_RETENTION_DAYS) }),
				...(this.env.LOGS_MAX_RETENTION_DAYS === undefined
					? {}
					: { LOGS_MAX_RETENTION_DAYS: String(this.env.LOGS_MAX_RETENTION_DAYS) }),
				...(this.env.METRICS_RETENTION_DAYS === undefined
					? {}
					: { METRICS_RETENTION_DAYS: String(this.env.METRICS_RETENTION_DAYS) }),
				...(this.env.TRACES_RETENTION_DAYS === undefined
					? {}
					: { TRACES_RETENTION_DAYS: String(this.env.TRACES_RETENTION_DAYS) }),
				// What a whole run expires besides: heatmaps' points, and each project's events.
				...(options.erasures ? {} : this.expiring()),
			},
		});
		// Should the alarms stop, the container stops on its own within the cap.
		await container.setInactivityTimeout(RUN_CAP_MS);
		const startedAt = Date.now();
		await this.ctx.storage.put("started_at", startedAt);
		await this.ctx.storage.put(LAST_RUN, {
			started_at: startedAt,
			ended_at: null,
			exit_code: null,
			reason: null,
		} satisfies DailyRun);
		await this.ctx.storage.setAlarm(Date.now() + WATCH_MS);
		this.watch(container);
		console.log("daily job started");
		return { started: true };
	}

	/**
	 * The days a whole run expires by, beyond the signals': heatmaps' points'
	 * where set, and each project's events where any keeps them for a time
	 * (`run.sh` expires none without). Recordings' rows carry their own. And how
	 * far back, and past what share, it drops events stored twice, where set.
	 */
	private expiring(): Record<string, string> {
		const events = eventsRetentionOf(this.env);
		return {
			...(this.env.HEATMAPS_RETENTION_DAYS === undefined
				? {}
				: { HEATMAPS_RETENTION_DAYS: String(this.env.HEATMAPS_RETENTION_DAYS) }),
			...(this.env.DEDUPE_LOOKBACK_DAYS === undefined
				? {}
				: { DEDUPE_LOOKBACK_DAYS: String(this.env.DEDUPE_LOOKBACK_DAYS) }),
			...(this.env.DEDUPE_THRESHOLD === undefined
				? {}
				: { DEDUPE_THRESHOLD: String(this.env.DEDUPE_THRESHOLD) }),
			...(events === undefined ? {} : { EVENTS_RETENTION: events }),
		};
	}

	/** Looks in on a run, and stops it at the cap; with none going, the backup's next page. */
	override async alarm(): Promise<void> {
		const container = this.ctx.container;
		if (!container?.running) return this.backingUp();
		const startedAt = (await this.ctx.storage.get<number>("started_at")) ?? 0;
		if (Date.now() - startedAt >= RUN_CAP_MS) {
			// The watch logs it as failed, with this reason.
			this.watch(container);
			await container.destroy(new Error(`ran past ${RUN_CAP_MS / 60_000} minutes`));
			await this.watching;
			return;
		}
		await this.ctx.storage.setAlarm(Date.now() + WATCH_MS);
	}

	/** The last run: when it started and how it ended; null before the first. */
	async lastRun(): Promise<DailyRun | null> {
		return (await this.ctx.storage.get<DailyRun>(LAST_RUN)) ?? null;
	}

	/**
	 * The backup's next page, where one is going or due: another alarm at once
	 * where it is not done, its heartbeat where it is. A listing that fails is
	 * thrown, so Cloudflare tries the alarm again; a run left stopped is taken
	 * up again by the next day's.
	 */
	private async backingUp(): Promise<void> {
		const { storage } = this.ctx;
		const { TABLES, BACKUP, HEALTH } = this.env;
		let run = (await storage.get<BackupRun>(BACKUP_RUN)) ?? null;
		if (run === null) {
			if ((await storage.get(BACKUP_DUE)) === undefined) return;
			await storage.delete(BACKUP_DUE);
			// Unbound since it came due: nothing to do, and nothing to keep.
			if (!BACKUP) return;
			run = backupRun(Date.now());
			// A first backup that never ends is late, as one that stops going well is.
			await expectHeartbeat(HEALTH, BACKUP_HEARTBEAT, run.started_at + BACKUP_ALLOWANCE_MS);
		}
		if (!BACKUP) {
			await storage.delete(BACKUP_RUN);
			return;
		}
		if (!TABLES) {
			console.error(
				"backup not run",
				"it copies from TABLES, the tables' bucket, which is unbound",
			);
			return this.backedUp(run, "NoTables");
		}
		// Read only to refuse a setting the bucket's lifecycle rule cannot be:
		// every copy is made again at six days, whatever the retention.
		try {
			backupRetentionDays(this.env.BACKUP_RETENTION_DAYS);
		} catch (error) {
			console.error("backup not run", error instanceof Error ? error.message : String(error));
			return this.backedUp(run, errorName(error));
		}
		let done: boolean;
		try {
			const now = Date.now();
			done = await backupPage(TABLES, BACKUP, run, {
				now,
				subrequests: BACKUP_SUBREQUESTS,
				until: now + BACKUP_PAGE_MS,
			});
		} catch (error) {
			if (error instanceof BackupRefused) {
				console.error("backup not run", error.message);
				return this.backedUp(run, error.name);
			}
			await storage.put(BACKUP_RUN, run);
			throw error;
		}
		if (!done) {
			await storage.put(BACKUP_RUN, run);
			await storage.setAlarm(Date.now());
			return;
		}
		await this.backedUp(run, run.errors > 0 ? (run.error ?? "Error") : null);
	}

	/**
	 * A backup's end: its log line and its heartbeat, due again in two days
	 * where every copy was made, failing where one was not. Then the next,
	 * should one have come due while this one ran.
	 */
	private async backedUp(run: BackupRun, error: string | null): Promise<void> {
		const { storage } = this.ctx;
		await storage.delete(BACKUP_RUN);
		const report = reportOf(run);
		const at = Date.now();
		const ms = at - run.started_at;
		if (error === null) {
			console.log("backup finished", JSON.stringify({ ...report, ms }));
			await keepHeartbeat(this.env.HEALTH, BACKUP_HEARTBEAT, {
				ok: true,
				due_at: at + BACKUP_ALLOWANCE_MS,
				report,
			});
		} else {
			// An error, so Workers Issues says so: the copies it missed are made by the next.
			console.error("backup failed", JSON.stringify({ ...report, error, ms }));
			await keepHeartbeat(this.env.HEALTH, BACKUP_HEARTBEAT, { ok: false, error, report });
		}
		if ((await storage.get(BACKUP_DUE)) !== undefined) await storage.setAlarm(Date.now());
	}

	/** Gives a backup going or due the alarm, once a run has ended. */
	private async backupsTurn(): Promise<void> {
		const { storage } = this.ctx;
		const waiting =
			(await storage.get(BACKUP_RUN)) !== undefined ||
			(await storage.get(BACKUP_DUE)) !== undefined;
		if (waiting) await storage.setAlarm(Date.now());
	}

	/**
	 * Logs how the run ended, and keeps it as the last run's end. What the
	 * erasures did is in their queue; what compaction did is in the
	 * container's log. A failure here means one of them did not finish: an
	 * error, so Workers Issues says so.
	 */
	private watch(container: Container): void {
		if (this.watching) return;
		const ended = async (exitCode: number | null, reason: string | null) => {
			const run = await this.ctx.storage.get<DailyRun>(LAST_RUN);
			await this.ctx.storage.put(LAST_RUN, {
				started_at: run?.started_at ?? null,
				ended_at: Date.now(),
				exit_code: exitCode,
				reason,
			} satisfies DailyRun);
			// However it ended: a night the job fails, the tables are still copied.
			await this.backupsTurn();
		};
		this.watching = container
			.monitor()
			.then(
				async () => {
					console.log("daily job finished", JSON.stringify({ exitCode: 0 }));
					await ended(0, null);
				},
				async (error: unknown) => {
					const exitCode = (error as { exitCode?: number } | null)?.exitCode ?? null;
					console.error("daily job failed", JSON.stringify({ exitCode, reason: String(error) }));
					await ended(exitCode, String(error));
				},
			)
			.finally(() => {
				this.watching = null;
			});
		this.ctx.waitUntil(this.watching);
	}

	// Safe to run again where the runtime cannot tell a call arrived: a read.
	// Not `daily` or `run`, whose second would find its own container going.
	static {
		retryable(this.prototype.lastRun);
	}
}
