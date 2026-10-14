import type { RollupDO } from "../src/do.ts";
import type { WalkingRollupDO } from "./worker.ts";

declare global {
	namespace Cloudflare {
		interface Env {
			ROLLUP_CURSOR: DurableObjectNamespace<RollupDO>;
			WALKING_ROLLUP: DurableObjectNamespace<WalkingRollupDO>;
			/** Set by the test projects' configs: `objectSql` holds each object's SQL to Cloudflare's limits. */
			SQL_LIMITS_STRICT?: string;
		}
	}
}
