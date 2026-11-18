import type { ConversionsDO } from "../src/conversions.ts";
import type { DedupeDO } from "../src/object.ts";

declare global {
	namespace Cloudflare {
		interface Env {
			DEDUPE: DurableObjectNamespace<DedupeDO>;
			CONVERSIONS: DurableObjectNamespace<ConversionsDO>;
			/** Set by the test projects' configs: `objectSql` holds each object's SQL to Cloudflare's limits. */
			SQL_LIMITS_STRICT?: string;
		}
	}
}
