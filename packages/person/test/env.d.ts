import type { PersonDO } from "../src/do.ts";
import type { ErasureDO } from "../src/queue.ts";

// The pool now types `env` as `Cloudflare.Env`, so bindings are declared by
// augmenting that namespace rather than `cloudflare:test`'s old `ProvidedEnv`.
declare global {
	namespace Cloudflare {
		interface Env {
			PERSON: DurableObjectNamespace<PersonDO>;
			ERASURE_QUEUE: DurableObjectNamespace<ErasureDO>;
			WARNED_PERSON: DurableObjectNamespace<import("./worker.ts").WarnedPersonDO>;
			COUNTED_ERASURE_QUEUE: DurableObjectNamespace<import("./worker.ts").CountedErasureDO>;
			/** Set by the test projects' configs: `objectSql` holds each object's SQL to Cloudflare's limits. */
			SQL_LIMITS_STRICT?: string;
		}
	}
}
