import type { CookielessDO } from "@plovent/cookieless";
import type { GroupDO } from "@plovent/group";
import type { PersonDO } from "@plovent/person";

declare global {
	namespace Cloudflare {
		interface Env {
			PERSON: DurableObjectNamespace<PersonDO>;
			GROUP: DurableObjectNamespace<GroupDO>;
			COOKIELESS: DurableObjectNamespace<CookielessDO>;
			/** Set by the test projects' configs: `objectSql` holds each object's SQL to Cloudflare's limits. */
			SQL_LIMITS_STRICT?: string;
		}

		// Types `ctx.exports` / the `exports` import from cloudflare:workers, which
		// the integration test uses to call the Worker without going over the network.
		interface GlobalProps {
			mainModule: typeof import("./worker.ts");
			durableNamespaces: "PersonDO" | "GroupDO" | "CookielessDO";
		}
	}
}
