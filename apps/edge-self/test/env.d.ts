import type { TokenDO } from "@plovent/api";
import type { CookielessDO } from "@plovent/cookieless";
import type { ConversionsDO } from "@plovent/dedupe";
import type { DailyJob } from "../src/daily-job.ts";
import type { HealthDO } from "../src/health.ts";
import type { LiveLibraryDO, TestLabBufferDO } from "./worker.ts";

declare global {
	namespace Cloudflare {
		interface Env {
			DAILY_JOB: DurableObjectNamespace<DailyJob>;
			HEALTH: DurableObjectNamespace<HealthDO>;
			LAZY_HEALTH: DurableObjectNamespace<HealthDO>;
			UNBACKED_DAILY_JOB: DurableObjectNamespace<DailyJob>;
			OVERKEPT_DAILY_JOB: DurableObjectNamespace<DailyJob>;
			TABLES: R2Bucket;
			BACKUP: R2Bucket;
			TABLES_AGAIN: R2Bucket;
			EMAIL: SendEmail;
			EMAIL_TO_ONCALL: SendEmail;
			LAB_BUFFER: DurableObjectNamespace<TestLabBufferDO>;
			TOKENS: DurableObjectNamespace<TokenDO>;
			COOKIELESS: DurableObjectNamespace<CookielessDO>;
			CONVERSIONS: DurableObjectNamespace<ConversionsDO>;
			LIVE_LIBRARY: DurableObjectNamespace<LiveLibraryDO>;
		}
	}
}
