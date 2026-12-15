// Test-only entrypoint: the Workers pool needs a Worker to host, and R2 and
// Durable Objects only exist inside workerd. The real entrypoint is src/index.ts.
import { DailyJob, type DailyJobEnv } from "../src/daily-job.ts";
import type { CapturedBatch } from "@plovent/edge";
import type { EventOutcome, IngestResult } from "@plovent/ingest";
import { LabBufferObject } from "../src/lab-buffer.ts";
import { LibraryDO, type LibraryEnv, type LiveNoticeMessage } from "@plovent/library";
import { lazyObject } from "../src/lazy.ts";

export { DailyJob } from "../src/daily-job.ts";
export { TokenDO } from "@plovent/api";
export { CookielessDO } from "@plovent/cookieless";
export { ConversionsDO } from "@plovent/dedupe";
export { HealthDO } from "../src/health.ts";

/**
 * The health object as the Worker exports its objects whose code loads when
 * one is first used (src/index.ts): its class loaded by `import()` in the
 * constructor, every call handed on (lazy.test.ts).
 */
export const LazyHealthDO = lazyObject(
	async () => (await import("../src/health.ts")).HealthDO,
	["alarm", "arm", "beat", "beats", "due", "expect", "forget", "heartbeats"],
);

/** The daily job of a deployment that binds no backup bucket. */
export class UnbackedDailyJob extends DailyJob {
	constructor(ctx: DurableObjectState, env: DailyJobEnv) {
		super(ctx, { ...env, BACKUP: undefined });
	}
}

/** The daily job of a deployment that says its copies last 30 days. */
export class OverkeptDailyJob extends DailyJob {
	constructor(ctx: DurableObjectState, env: DailyJobEnv) {
		super(ctx, { ...env, BACKUP_RETENTION_DAYS: "30" });
	}
}

/**
 * The ingest lab's buffer with a stand-in for ingest: it records each batch,
 * and leaves unsent the events a test names, or fails outright.
 */
export class TestLabBufferDO extends LabBufferObject {
	readonly ingested: CapturedBatch[] = [];
	unsent = new Set<string>();
	failing = false;

	/** Arm i's recovery threshold, which tests shorten or lengthen. */
	setRecoverAfter(ms: number): void {
		this.recoverAfterMs = ms;
	}

	protected override async ingest(batch: CapturedBatch): Promise<IngestResult> {
		if (this.failing) throw new Error("stream down");
		this.ingested.push(batch);
		const outcomes = new Map<string, EventOutcome>();
		let unsent = 0;
		for (const event of batch.payload.events) {
			const left = this.unsent.has(event.uuid ?? "");
			if (left) unsent++;
			outcomes.set(event.uuid ?? "", left ? "unsent" : "stored");
		}
		return {
			accepted: batch.payload.events.length - unsent,
			rejected: 0,
			dropped: 0,
			do_touches: 0,
			cache_hits: 0,
			duplicates: 0,
			personless: 0,
			over_limit: false,
			unsent,
			too_big: 0,
			too_many: 0,
			again: [],
			advances: false,
			stamped_bytes: 0,
			heatmap_bytes: 0,
			outcomes,
		};
	}
}

/**
 * The project's library object, its destinations' queue a stand-in that
 * keeps what the alarm sends it: live alerts' observing, judging and
 * notices in workerd (live-alerts.test.ts).
 */
export class LiveLibraryDO extends LibraryDO {
	private readonly queued: LiveNoticeMessage[] = [];

	constructor(ctx: DurableObjectState, env: LibraryEnv) {
		const queued: LiveNoticeMessage[] = [];
		super(ctx, {
			...env,
			DESTINATIONS_QUEUE: {
				send: async (message: LiveNoticeMessage) => {
					queued.push(message);
				},
			},
		});
		this.queued = queued;
	}

	/** What the alarm sent to the destinations' queue. */
	queuedNotices(): LiveNoticeMessage[] {
		return [...this.queued];
	}
}

export default {
	fetch(): Response {
		return new Response("Plovent edge-self test worker", { status: 200 });
	},
};
