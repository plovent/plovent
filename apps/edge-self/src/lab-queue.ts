/**
 * The ingest lab's queue arms (research/ingest-lab.md, lab.ts):
 *
 * - **d**, Queues in front: capture sends the batch to `LAB_QUEUE` and
 *   answers; the queue's consumer ingests it, with the pool deduplicator,
 *   as arm c does inline. A batch over a message's 128 KB is sent as several,
 *   by its events. Past one queue's 5,000 messages a second, the queue is
 *   sharded: `LAB_QUEUE_1`, `LAB_QUEUE_2`… besides, named as `LAB_QUEUE_NAME`
 *   with `-1`, `-2`…, each batch sent to one of them at random, so one
 *   visitor sending a whole service's events (a server SDK) loads them all.
 * - **h**, answered once taken: capture answers at once and ingests in
 *   `waitUntil`, the pool deduplicator before the sink as inline. What fails
 *   there, or the sink leaves unsent, goes to `LAB_QUEUE`, whose consumer
 *   (d's) finishes it; each spill is logged as `lab-spill`, and one that
 *   cannot be sent as `lab-spill-lost`, for the report to count.
 *
 * The consumer acknowledges a message once ingest has taken all of it, and
 * retries it, backing off, where the sink left some unsent or ingest threw:
 * what was stored the first time is a copy the second, which the
 * deduplicator drops.
 */

import { captured, type Stored, stored } from "./lab-buffer.ts";
import { type CapturedBatch, type EdgeOptions, type LabArm, ingestCaptured } from "@plovent/edge";
import { SinkGathering } from "@plovent/ingest";

type WireEvent = CapturedBatch["payload"]["events"][number];

/** What the queue arms need of the deployment. */
export interface LabQueueEnv {
	/** Batches as JSON keeps them (`stored`): Queues send JSON, which drops `force_personless`'s Set. */
	LAB_QUEUE?: Queue<Stored>;
	/** The lab queue's name, which its consumer's batches carry; its shards' are this, `-1`, `-2`… */
	LAB_QUEUE_NAME?: string;
}

/**
 * The lab queue and its shards, `LAB_QUEUE_1`, `LAB_QUEUE_2`… numbered
 * without gaps, in order: none where it has no queue.
 */
export function labQueuesOf(env: LabQueueEnv): Queue<Stored>[] {
	if (!env.LAB_QUEUE) return [];
	const shards = env as LabQueueEnv & Record<string, Queue<Stored> | undefined>;
	const queues = [env.LAB_QUEUE];
	for (let shard = 1; ; shard++) {
		const queue = shards[`LAB_QUEUE_${shard}`];
		if (!queue) return queues;
		queues.push(queue);
	}
}

/**
 * The most a message's body may take, as JSON: Queues' 128 KB less its own
 * metadata, about 100 bytes, and room to spare.
 */
export const MESSAGE_BYTES = 120_000;

/**
 * How many of a consumer batch's messages are ingested at once: the whole
 * batch (`max_batch_size`), so their exceptions' links meet in one call to
 * the issue store (`@plovent/error-tracking`'s `links.ts`).
 */
export const CONSUMER_CONCURRENCY = 100;

const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/**
 * `batch` as messages each within `MESSAGE_BYTES`, split by its events, each
 * part keeping the rest of the batch. An event too big for a message alone is
 * sent alone, and the queue refuses it, as it must.
 */
export function messagesOf(batch: CapturedBatch, limit = MESSAGE_BYTES): CapturedBatch[] {
	if (bytesOf(batch) <= limit) return [batch];
	const empty = bytesOf({ ...batch, payload: { ...batch.payload, events: [] } });
	const parts: WireEvent[][] = [];
	let part: WireEvent[] = [];
	let size = empty;
	for (const event of batch.payload.events) {
		const bytes = bytesOf(event) + 1;
		if (part.length > 0 && size + bytes > limit) {
			parts.push(part);
			part = [];
			size = empty;
		}
		part.push(event);
		size += bytes;
	}
	if (part.length > 0) parts.push(part);
	return parts.map((events) => ({ ...batch, payload: { ...batch.payload, events } }));
}

async function enqueue(queue: Queue<Stored>, batch: CapturedBatch): Promise<void> {
	await Promise.all(messagesOf(batch).map((message) => queue.send(stored(message))));
}

/** Arm d: the batch to one of the queues, at random; the request is answered once it is there. */
export function queueArm(queues: readonly Queue<Stored>[], random = Math.random): LabArm {
	return {
		handoff: (batch) =>
			enqueue(queues[Math.floor(random() * queues.length)] as Queue<Stored>, batch),
	};
}

/** The events of `batch` the sink did not take: by uuid, or, where an event has none, all of them. */
function unsentOf(batch: CapturedBatch, outcomes: Map<string, string>): WireEvent[] {
	return batch.payload.events.filter((event) => {
		const outcome = typeof event.uuid === "string" ? outcomes.get(event.uuid) : undefined;
		return outcome === "unsent" || outcome === undefined;
	});
}

/**
 * Arm h: answered at once, ingested in `waitUntil`; what fails, or the sink
 * leaves unsent, spilled to the queue.
 */
export function backgroundArm(
	queue: Queue<Stored>,
	waitUntil: (promise: Promise<unknown>) => void,
	options: () => EdgeOptions,
): LabArm {
	const spill = async (batch: CapturedBatch, reason: string) => {
		console.log(`lab-spill arm=h reason=${reason} events=${batch.payload.events.length}`);
		try {
			await enqueue(queue, batch);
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

/** Whether a consumer batch is the lab queue's or a shard's: by name where set, else by its messages' shape. */
export function isLabQueue(batch: MessageBatch, env: LabQueueEnv): boolean {
	const name = env.LAB_QUEUE_NAME;
	if (name) {
		if (batch.queue === name) return true;
		return batch.queue.startsWith(name) && /^-[1-9]\d*$/.test(batch.queue.slice(name.length));
	}
	return batch.messages.some((message) => {
		const body = message.body as Partial<CapturedBatch> | null;
		return typeof body?.received === "number" && typeof body.payload === "object";
	});
}

/** Seconds before a message's next try: doubling from 2, at most a minute. */
export function backoffOf(attempts: number): number {
	return Math.min(60, 2 ** Math.max(1, attempts));
}

/**
 * The lab queue's consumer: each message ingested as its request would have
 * been, `CONSUMER_CONCURRENCY` at a time; acknowledged once all of it is
 * taken, retried, backing off, where any went unsent or ingest threw.
 */
export async function consumeLabQueue(
	batch: MessageBatch<Stored>,
	options: EdgeOptions,
): Promise<void> {
	const messages = [...batch.messages];
	// The batch's exceptions linked together, a call a project rather than a
	// message, and its events sent to the stream together, a send a batch.
	const batched: EdgeOptions = {
		...options,
		batch: {},
		deps: { ...options.deps, sink: new SinkGathering(options.deps.sink) },
	};
	let next = 0;
	const worker = async () => {
		while (next < messages.length) {
			const message = messages[next++] as Message<Stored>;
			try {
				const result = await ingestCaptured(captured(message.body), batched);
				if (result.unsent > 0) message.retry({ delaySeconds: backoffOf(message.attempts) });
				else message.ack();
			} catch (error) {
				console.error("lab queue: ingest failed", error);
				message.retry({ delaySeconds: backoffOf(message.attempts) });
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(CONSUMER_CONCURRENCY, messages.length) }, worker),
	);
}
