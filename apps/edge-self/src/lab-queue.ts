/**
 * The ingest lab's arm h (research/ingest-lab.md, lab.ts), answered once
 * taken: capture answers at once and ingests in `waitUntil`, the pool
 * deduplicator before the sink as inline. What fails there, or the sink
 * leaves unsent, goes to the ingest queue (ingest-queue.ts), whose consumer
 * finishes it; each spill is logged as `lab-spill`, and one that cannot be
 * sent as `lab-spill-lost`, for the report to count.
 *
 * Arm d, Queues in front, is no longer the lab's: it is how every
 * deployment captures (ingest-queue.ts), so a request naming it is captured
 * as any other.
 */

import { type CapturedBatch, type EdgeOptions, type LabArm, ingestCaptured } from "@plovent/edge";
import { type CaptureMessage, enqueue } from "./ingest-queue.ts";

type WireEvent = CapturedBatch["payload"]["events"][number];

/** The events of `batch` the sink did not take: by uuid, or, where an event has none, all of them. */
function unsentOf(batch: CapturedBatch, outcomes: Map<string, string>): WireEvent[] {
	return batch.payload.events.filter((event) => {
		const outcome = typeof event.uuid === "string" ? outcomes.get(event.uuid) : undefined;
		return outcome === "unsent" || outcome === undefined;
	});
}

/**
 * Arm h: answered at once, ingested in `waitUntil`; what fails, or the sink
 * leaves unsent, spilled to the ingest queue.
 */
export function backgroundArm(
	queues: readonly Queue<CaptureMessage>[],
	waitUntil: (promise: Promise<unknown>) => void,
	options: () => EdgeOptions,
): LabArm {
	const spill = async (batch: CapturedBatch, reason: string) => {
		console.log(`lab-spill arm=h reason=${reason} events=${batch.payload.events.length}`);
		try {
			await enqueue(queues, batch);
		} catch (error) {
			console.error(
				`lab-spill-lost arm=h reason=${reason} events=${batch.payload.events.length}`,
				error,
			);
		}
	};
	const finish = async (batch: CapturedBatch) => {
		try {
			const result = await ingestCaptured(batch, options());
			if (result.unsent > 0) {
				const unsent = unsentOf(batch, result.outcomes);
				await spill({ ...batch, payload: { ...batch.payload, events: unsent } }, "unsent");
			}
		} catch (error) {
			console.error("lab arm h: ingest failed", error);
			await spill(batch, "threw");
		}
	};
	return {
		handoff: async (batch) => {
			waitUntil(finish(batch));
		},
	};
}
