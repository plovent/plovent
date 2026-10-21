import type { DailyJob } from "../src/daily-job.ts";
import type { HealthDO } from "../src/health.ts";

declare global {
	namespace Cloudflare {
		interface Env {
			DAILY_JOB: DurableObjectNamespace<DailyJob>;
			HEALTH: DurableObjectNamespace<HealthDO>;
			UNBACKED_DAILY_JOB: DurableObjectNamespace<DailyJob>;
			OVERKEPT_DAILY_JOB: DurableObjectNamespace<DailyJob>;
			TABLES: R2Bucket;
			BACKUP: R2Bucket;
			TABLES_AGAIN: R2Bucket;
			EMAIL: SendEmail;
			EMAIL_TO_ONCALL: SendEmail;
		}
	}
}
