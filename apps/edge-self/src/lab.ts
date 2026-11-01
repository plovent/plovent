/**
 * The ingest lab's arms (research/ingest-lab.md): how a capture request is
 * ingested, named by its `X-Plovent-Lab-Arm`, on a deployment with
 * `LAB_ARMS=1` only. Each arm runs the real ingest; they differ in where
 * and when.
 *
 * - **a**: inline, without the deduplicator.
 * - **b**: inline, the deduplicator's one object per visitor.
 * - **c**: inline, its pool of objects, each visitor hashed to one.
 * - **d**: Queues in front, now how every deployment captures
 *   (ingest-queue.ts): a request naming it is captured as any other.
 * - **h**: answered at once, ingested after, spilling to the ingest queue
 *   (lab-queue.ts).
 * - **f**: handed to a pool of objects as ingest's buffer (lab-buffer.ts),
 *   which also take arm g's WebSockets on `/lab/ws`; **i**: stored there,
 *   replied to, then ingested by the Worker in `waitUntil`, the objects
 *   recovering what it never finished.
 * - **e**: K2 in front (lab-k2.ts): produced, answered, pulled back by
 *   consumer objects started on `/lab/k2/start`.
 */

import type { EdgeOptions, LabArm } from "@plovent/edge";
import { type DedupeDO, dedupePoolFor, type Late, objectDeduplicator } from "@plovent/dedupe";
import type { IngestDeps } from "@plovent/ingest";
import { bufferArm, type LabBufferObject, savedArm } from "./lab-buffer.ts";
import { k2Arm, type K2Producer } from "./lab-k2.ts";
import { type IngestQueueEnv, ingestQueuesOf } from "./ingest-queue.ts";
import { backgroundArm } from "./lab-queue.ts";

/** What the arms need of the deployment. */
export interface LabEnv extends IngestQueueEnv {
	LAB_ARMS?: string;
	DEDUPE?: DurableObjectNamespace<DedupeDO>;
	LAB_BUFFER?: DurableObjectNamespace<LabBufferObject>;
	/** Arm e's K2 stream (lab-k2.ts). */
	LAB_K2?: K2Producer;
}

/** What the arms need of a request: its `waitUntil`, and ingest's options outside it (`ingestOptionsOf`). */
export interface LabContext {
	waitUntil: (promise: Promise<unknown>) => void;
	ingestOptions: () => EdgeOptions;
}

/** The most capture requests a second the lab sends: 100,000 events a second at about 5.4 a request. */
export const LAB_PEAK_REQUESTS = 18_500;

/** How many objects the deduplicator's pool has a project, sized from the lab's peak: 128. */
export const LAB_POOL = dedupePoolFor(LAB_PEAK_REQUESTS);

/** The edge's options for the lab: none where the deployment does not run it. */
export function labOf(env: LabEnv, context: LabContext): { lab?: Record<string, LabArm> } {
	return env.LAB_ARMS === "1" ? { lab: labArmsOf(env, context) } : {};
}

/**
 * Ingest's options for a batch ingested away from its request, by arms h, i
 * and e: the pool deduplicator, as arm c's. A consumer that can try a batch
 * again passes `late: "held"`, so a copy whose first is still being stored
 * is tried again, not stored twice.
 */
export function labIngestOptions(base: EdgeOptions, env: LabEnv, late?: Late): EdgeOptions {
	if (!env.DEDUPE) return base;
	const pool = objectDeduplicator(env.DEDUPE, {
		objects: { by: "pool", objects: LAB_POOL },
		...(late ? { late } : {}),
	});
	return { ...base, deps: { ...base.deps, dedupe: pool } };
}

/** The lab's arms. */
export function labArmsOf(env: LabEnv, context: LabContext): Record<string, LabArm> {
	const arms: Record<string, LabArm> = {
		a: {
			inline: ({ dedupe: _none, ...deps }: IngestDeps) => deps,
		},
	};
	if (env.DEDUPE) {
		const visitor = objectDeduplicator(env.DEDUPE, { objects: { by: "visitor" } });
		const pool = objectDeduplicator(env.DEDUPE, { objects: { by: "pool", objects: LAB_POOL } });
		arms.b = { inline: (deps) => ({ ...deps, dedupe: visitor }) };
		arms.c = { inline: (deps) => ({ ...deps, dedupe: pool }) };
	}
	arms.h = backgroundArm(ingestQueuesOf(env), context.waitUntil, () =>
		labIngestOptions(context.ingestOptions(), env),
	);
	if (env.LAB_BUFFER) {
		arms.f = bufferArm(env.LAB_BUFFER);
		arms.i = savedArm(env.LAB_BUFFER, context.waitUntil, () =>
			labIngestOptions(context.ingestOptions(), env),
		);
	}
	if (env.LAB_K2) arms.e = k2Arm(env.LAB_K2);
	return arms;
}
