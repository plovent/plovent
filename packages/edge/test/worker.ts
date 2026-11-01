/**
 * Test-only Worker: the real router, the real PersonDO, and an in-memory sink
 * so the integration test can read back exactly what would have been written to
 * Iceberg. There are no OVERRIDES or PERSONS streams, so each PersonDO keeps its
 * overrides and its person's latest version in its outbox, where the test reads
 * them.
 */

import {
	MemoryLogSink,
	MemoryMetricSink,
	MemorySink,
	NoopMeter,
	StaticTenantResolver,
} from "@plovent/adapters";
import { CookielessDO } from "@plovent/cookieless";
import { GroupDO, GroupLayer, groupCell } from "@plovent/group";
import { systemClock } from "@plovent/ingest";
import { DOPersonResolver, PersonDO } from "@plovent/person";
import { handleRequest } from "../src/index.ts";

export { CookielessDO, GroupDO, PersonDO };

export const sink = new MemorySink();
export const logSink = new MemoryLogSink();
export const metricSink = new MemoryMetricSink();

interface Env {
	PERSON: DurableObjectNamespace<PersonDO>;
	GROUP: DurableObjectNamespace<GroupDO>;
}

export const TEST_TOKEN = "phc_test";

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		return handleRequest(request, {
			waitUntil: (promise) => ctx.waitUntil(promise),
			deps: {
				tenants: new StaticTenantResolver(TEST_TOKEN, "proj_test"),
				people: new DOPersonResolver({
					namespace: env.PERSON,
					waitUntil: (promise) => ctx.waitUntil(promise),
					// No Cache API here: the test asserts on Durable Object behaviour,
					// and a colo cache would mask it.
				}),
				groups: new GroupLayer({ objects: (project, id) => groupCell(env.GROUP, project, id) }),
				sink,
				logs: logSink,
				metrics: metricSink,
				meter: new NoopMeter(),
				clock: systemClock,
				geo: { country: "GB", region: "England", city: "London" },
			},
		});
	},
} satisfies ExportedHandler<Env>;
