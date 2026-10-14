import type { CookielessDO } from "../src/object.ts";

declare global {
	namespace Cloudflare {
		interface Env {
			COOKIELESS: DurableObjectNamespace<CookielessDO>;
			/** Set by the test projects' configs: `objectSql` holds each object's SQL to Cloudflare's limits. */
			SQL_LIMITS_STRICT?: string;
		}
	}
}
