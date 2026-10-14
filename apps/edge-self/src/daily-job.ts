/**
 * The daily job, as a Cloudflare Container: the Iceberg writes a Worker cannot
 * do, because they need a JVM.
 *
 * Four of them, in order (`containers/daily/run.sh`). Erasures owed to the
 * tables: `scripts/erase.py --queue` claims everything queued, erases it in one
 * pass and reports back through the erasure route. Then the rollup:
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
 * runs only where `PRODUCTS` offers it (API.md §3.12).
 *
 * The Worker's cron starts it once a day; the erasure route can start it now.
 * One instance for the deployment, so two runs never overlap.
 *
 * It drives its container through the Durable Object's own API
 * (`ctx.container`), which Cloudflare's `Container` class wraps, and which
 * Cloudflare maintains past 2026-12-31, when the class stops being updated.
 * While a run goes, an alarm each minute keeps the object awake: an idle
 * object's container is stopped, and only an awake one sees how it ended.
 */

import { DurableObject } from "cloudflare:workers";
import { productsOf } from "@plovent/schema";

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
	/** The parked products the deployment offers (API.md §3.12): their parts of the job run only where they are. */
	PRODUCTS?: string | readonly string[];
}

/** The one instance. */
export const DAILY_JOB_NAME = "daily";

/**
 * A cap, not a pace: a run takes minutes, and one still running after half an
 * hour has failed. Stopped then, the erasure claim lapses and the next day's
 * run takes the requests again; an uncompacted day waits a day.
 */
const RUN_CAP_MS = 30 * 60_000;

/** How often an alarm looks in on a run. */
const WATCH_MS = 60_000;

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

	/** Starts a run, unless one is going or something it needs is missing. */
	async run(): Promise<{ started: boolean; reason?: string }> {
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
			},
		});
		// Should the alarms stop, the container stops on its own within the cap.
		await container.setInactivityTimeout(RUN_CAP_MS);
		await this.ctx.storage.put("started_at", Date.now());
		await this.ctx.storage.setAlarm(Date.now() + WATCH_MS);
		this.watch(container);
		console.log("daily job started");
		return { started: true };
	}

	/** Looks in on a run, and stops it at the cap. */
	override async alarm(): Promise<void> {
		const container = this.ctx.container;
		if (!container?.running) return;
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

	/**
	 * Logs how the run ended. What the erasures did is in their queue; what
	 * compaction did is in the container's log. A failure here means one of
	 * them did not finish.
	 */
	private watch(container: Container): void {
		if (this.watching) return;
		this.watching = container
			.monitor()
			.then(
				() => console.log("daily job finished", JSON.stringify({ exitCode: 0 })),
				(error: unknown) =>
					console.log(
						"daily job failed",
						JSON.stringify({
							exitCode: (error as { exitCode?: number } | null)?.exitCode ?? null,
							reason: String(error),
						}),
					),
			)
			.finally(() => {
				this.watching = null;
			});
		this.ctx.waitUntil(this.watching);
	}
}
