/**
 * The deduplicator alone, for scripts/stress-dedupe.ts to load against a
 * real Cloudflare account: each request claims a batch, waits as a sink
 * would, settles it, and says how long each step took, measured in the
 * Worker, so the driver's own distance from Cloudflare is left out.
 * Never part of a deployment; deleted after a run.
 */

import type { Tenant } from "@plovent/ingest";
import type { WireEvent } from "@plovent/wire-posthog";
import { DedupeDO as Deduplicating, dedupeObjectsOf, objectDeduplicator } from "../src/index.ts";

/** The deduplicator's object, and where Cloudflare placed it. */
export class DedupeDO extends Deduplicating {
	async colo(): Promise<string> {
		const trace = await (await fetch("https://cloudflare.com/cdn-cgi/trace")).text();
		return /^colo=(.+)$/m.exec(trace)?.[1] ?? "?";
	}
}

interface Env {
	DEDUPE: DurableObjectNamespace<DedupeDO>;
	STRESS_KEY: string;
}

interface Run {
	project: string;
	/** `visitor` or `pool:<n>`. */
	objects?: string;
	events: WireEvent[];
	/** How long the sink takes. */
	sinkMs?: number;
	/** The events the sink does not take, by index. */
	unsent?: number[];
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (request.headers.get("authorization") !== `Bearer ${env.STRESS_KEY}`) {
			return new Response("no", { status: 401 });
		}
		const probe = new URL(request.url).searchParams.get("probe");
		if (probe) {
			const started = performance.now();
			const object = await env.DEDUPE.getByName(probe).colo();
			return Response.json({
				worker: (request.cf as { colo?: string } | undefined)?.colo ?? "?",
				object,
				ms: performance.now() - started,
			});
		}
		const run = (await request.json()) as Run;
		const dedupe = objectDeduplicator(env.DEDUPE, { objects: dedupeObjectsOf(run.objects) });
		const started = performance.now();
		try {
			const claim = await dedupe.claim({ project_id: run.project } as Tenant, run.events);
			const claimed = performance.now();
			if (run.sinkMs) await new Promise((done) => setTimeout(done, run.sinkMs));
			const sunk = performance.now();
			await claim.settle(new Set(run.unsent ?? []));
			const settled = performance.now();
			return Response.json({
				copies: [...claim.copies],
				claimMs: claimed - started,
				settleMs: settled - sunk,
			});
		} catch (error) {
			return Response.json(
				{ failed: String(error), claimMs: performance.now() - started },
				{ status: 503 },
			);
		}
	},
};
