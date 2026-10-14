import type { GroupDO } from "../src/do.ts";

declare global {
	namespace Cloudflare {
		interface Env {
			GROUP: DurableObjectNamespace<GroupDO>;
			/** Set by the test projects' configs: `objectSql` holds each object's SQL to Cloudflare's limits. */
			SQL_LIMITS_STRICT?: string;
		}
	}
}
