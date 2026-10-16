import type { UsageDO } from "../src/usage.ts";

declare global {
	namespace Cloudflare {
		interface Env {
			USAGE: DurableObjectNamespace<UsageDO>;
			/** Set by the test project's config: `objectSql` holds each object's SQL to Cloudflare's limits. */
			SQL_LIMITS_STRICT?: string;
		}
	}
}
