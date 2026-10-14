/**
 * Hosted entrypoint: many projects, our Cloudflare account, metering in the
 * request path.
 *
 * Compare this file with `apps/edge-self/src/index.ts` — the difference between
 * the two deploy shapes is entirely here, in four lines of dependency wiring.
 * The decoding, person resolution, normalization and sink are the same code.
 * That is the whole point of the port split, and the reason self-deploy will
 * not quietly rot while the hosted tier gets the attention.
 *
 * **Known limitation.** This writes every tenant into one Iceberg table,
 * because Pipelines cannot partition by `project_id` and the beta caps an
 * account at 20 sinks. Every tenant's query therefore scans every tenant's
 * files. See DESIGN.md §3 — this is not settled, and it is the reason
 * the hosted tier is not the shape that ships first.
 */

import {
	AnalyticsEngineMeter,
	type EventRecord,
	KVTenantResolver,
	PipelinesSink,
} from "@plovent/adapters";
import { handleRequest } from "@plovent/edge";
import { systemClock } from "@plovent/ingest";
import {
	type DistinctIdStream,
	DOPersonResolver,
	type OverrideStream,
	PersonDO,
	type PersonStream,
} from "@plovent/person";

export { PersonDO };

interface Env {
	PERSON: DurableObjectNamespace<PersonDO>;
	STREAM: { send(records: EventRecord[]): Promise<void> };
	OVERRIDES: OverrideStream;
	PERSONS: PersonStream;
	/** Which person each distinct id belongs to: PersonDO's, as `PERSONS` is. */
	PERSON_DISTINCT_IDS: DistinctIdStream;
	/** Tenant records, each with its project's person switches. */
	TENANTS: KVNamespace;
	USAGE: { writeDataPoint(point: Record<string, unknown>): void };
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const cf = request.cf as IncomingRequestCfProperties | undefined;

		return handleRequest(request, {
			waitUntil: (promise) => ctx.waitUntil(promise),
			deps: {
				tenants: new KVTenantResolver(env.TENANTS),
				people: new DOPersonResolver({
					namespace: env.PERSON,
					waitUntil: (promise) => ctx.waitUntil(promise),
					cache: caches.default,
				}),
				sink: new PipelinesSink({ stream: env.STREAM }),
				meter: new AnalyticsEngineMeter(env.USAGE),
				clock: systemClock,
				geo: {
					country: (cf?.country as string | undefined) ?? null,
					region: (cf?.region as string | undefined) ?? null,
					city: (cf?.city as string | undefined) ?? null,
				},
			},
		});
	},
} satisfies ExportedHandler<Env>;
