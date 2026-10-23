// Test-only entrypoint: the Workers pool needs a Worker to host, and R2 and
// Durable Objects only exist inside workerd. The real entrypoint is src/index.ts.
import { DailyJob, type DailyJobEnv } from "../src/daily-job.ts";

export { DailyJob } from "../src/daily-job.ts";
export { HealthDO } from "../src/health.ts";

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

export default {
	fetch(): Response {
		return new Response("Plovent edge-self test worker", { status: 200 });
	},
};
