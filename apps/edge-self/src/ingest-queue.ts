/**
 * Capture behind a queue (ARCHITECTURE.md §2), as PostHog's capture puts a
 * batch on Kafka and answers: a capture request's batch is sent to
 * `INGEST_QUEUE` and the request answered once the queue has all of it, so
 * an answer means the batch is durable; this Worker consumes the queue and
 * ingests each message as its request would have been ingested
 * (`ingestCaptured`). The ingest lab's arm d (research/ingest-lab.md),
 * chosen over ingesting inline for reliability: it lost nothing and stored
 * no copies where inline ingest timed out under an error storm.
 *
 * ## Sending
 *
 * A batch is one message, or several split by its events where its JSON is
 * over `MESSAGE_BYTES`, each keeping the rest of the batch. An event too big
 * for a message alone, an AI generation's long prompt say, is written to the
 * deployment's bucket under `SPILL_PREFIX` and its message names it, as
 * destinations' queue does with a function's inputs; the consumer reads it
 * back and deletes it once ingested. Past one queue's 5,000 messages a
 * second, it is sharded: `INGEST_QUEUE_1`, `INGEST_QUEUE_2`… bound beside it,
 * numbered without gaps, each batch sent to one of them at random, so one
 * visitor sending a whole service's events (a server SDK) loads them all.
 *
 * A batch's exceptions go ahead of the rest (the urgent errors path's G4):
 * where `INGEST_URGENT` is bound, its `$exception` events are a batch of
 * their own on it, the rest of the request's batch with them, and the other
 * events go on as before. Its consumer is this one, in smaller batches
 * waiting less, so an error is ingested, linked and told of while a backlog
 * of pageviews waits, and stored in the same table by the same ingest. An
 * exception the urgent queue refuses goes on the ingest queue instead;
 * without the binding, every event does. Split from its batch, an exception
 * may be ingested before an `$identify` sent with it, under the id it had
 * before: the person's override mends it, as it does any event so sent.
 *
 * ## Consuming
 *
 * A consumer batch, up to 100 messages, is ingested all at once, where what
 * its messages hold is within `SLICE_BYTES` between them, as nearly every
 * batch is; one past it in slices, one after another (`slicesOf`), so that
 * a batch of batches spilled to the bucket is never all read at once. Each
 * is ingested sharing
 * what a batch can share: the deduplicator's answers, a copy still being
 * stored answered `held` so its message is tried again rather than stored
 * twice; the exceptions' links to their issues, one call a project
 * (`batch`); the events' sends to the stream, one a batch (`SinkGathering`),
 * which ended the stream's refusals that had stored copies; and each
 * distinct id's person, written once for all the batch's messages, its
 * steps in their order (`PersonGathering`), so one id flooding a batch costs
 * its person's pool one write, not one a message.
 *
 * A message is acknowledged once ingest has taken all of it, and tried again,
 * backing off (`backoffOf`), where the sink left any unsent or ingest threw:
 * what was stored the first time is a copy the second, which the
 * deduplicator drops. A project gone or disabled since its request is
 * acknowledged and dropped, as ingest would have refused it then. On the try
 * after which Queues would move it to the dead-letter queue, it is kept
 * dead instead, with why (dead-letters.ts), and sent again from there.
 *
 * Where `PRODUCT_METRICS` is bound, what the batch stored is counted into it
 * once the batch is done (`@plovent/ingest`'s `product-metrics.ts`): by
 * project, event, host, SDK and, for exceptions and flag calls, release, flag
 * and variant, one data point a group, for Cloudflare's Monitors and
 * Dashboards. It never holds or fails a message.
 */

import { type CapturedBatch, type EdgeOptions, ingestCaptured } from "@plovent/edge";
import {
	IngestError,
	type MetricsDataset,
	PersonGathering,
	ProductMetrics,
	SinkGathering,
} from "@plovent/ingest";
import type { WirePayload } from "@plovent/wire-posthog";

/**
 * What an error says, logged before the error itself: Workers Logs kept only
 * the stack of an error logged alone, without its message, so a failing
 * batch's log said where and never why (plovent-test, 2026-11-10).
 */
const said = (error: unknown): string =>
	error instanceof Error ? `${error.name}: ${error.message}` : String(error);

type WireEvent = CapturedBatch["payload"]["events"][number];

/**
 * A batch as JSON keeps it: `force_personless` is a Set, which Queues'
 * JSON, an object's row and a K2 record drop.
 */
export interface Stored extends Omit<CapturedBatch, "payload"> {
	payload: Omit<WirePayload, "force_personless"> & { force_personless?: string[] };
}

export function stored(batch: CapturedBatch): Stored {
	const { force_personless, ...payload } = batch.payload;
	return {
		...batch,
		payload: {
			...payload,
			...(force_personless ? { force_personless: [...force_personless] } : {}),
		},
	};
}

export function captured(row: Stored): CapturedBatch {
	const { force_personless, ...payload } = row.payload;
	return {
		...row,
		payload: {
			...payload,
			...(force_personless ? { force_personless: new Set(force_personless) } : {}),
		},
	};
}

/** Why a message was given up on: where it failed, and with what. */
export interface Failure {
	/** `ingest`, `spill` (its spilled events unreadable), or `queue` (the consumer never said). */
	step: "ingest" | "spill" | "queue";
	error: unknown;
	/** What was spilled, as it is, where it can't be read. */
	raw?: string;
}

/** Where a message given up on is kept, with why (dead-letters.ts, `keeperOf`). */
export interface DeadKeeper {
	/** The consumer's `max_retries`: on the try past them, a message is kept rather than moved on. */
	retries: number;
	keep(message: Message<CaptureMessage>, batch: Stored | null, failure: Failure): Promise<void>;
}

/** How often a dead batch was sent again (dead-letters.ts), on which version of the Worker. */
export interface Replayed {
	count: number;
	version?: string;
}

/**
 * A message on the ingest queue: a batch, or where one too big for a message
 * was put, and how many bytes of JSON it is there (`bytes`; none on one sent
 * before they were said).
 */
export type CaptureMessage = (
	| ({ kind: "capture" } & Stored)
	| { kind: "capture"; spilled: string; bytes?: number }
) & { replayed?: Replayed };

/** Where a batch too big for a message is kept until it is ingested: the deployment's bucket. */
export interface Spills {
	put(key: string, body: string): Promise<void>;
	get(key: string): Promise<string | null>;
	delete(key: string): Promise<void>;
}

/** Where in the bucket a spilled batch is kept, by a key of its own. */
export const SPILL_PREFIX = "ingest/spill/";

/** `bucket` as `Spills`. */
export function spillsOf(bucket: R2Bucket): Spills {
	return {
		put: async (key, body) => void (await bucket.put(key, body)),
		get: async (key) => (await bucket.get(key))?.text() ?? null,
		delete: (key) => bucket.delete(key),
	};
}

/** What capture behind a queue needs of the deployment. */
export interface IngestQueueEnv {
	INGEST_QUEUE: Queue<CaptureMessage>;
	/** Where a batch's exceptions go ahead of the rest, where it is bound. */
	INGEST_URGENT?: Queue<CaptureMessage>;
	/** The deployment's bucket, where a batch too big for a message is kept. */
	TABLES?: R2Bucket;
}

/** The ingest queue and its shards, `INGEST_QUEUE_1`, `INGEST_QUEUE_2`… numbered without gaps, in order. */
export function ingestQueuesOf(env: IngestQueueEnv): Queue<CaptureMessage>[] {
	const shards = env as IngestQueueEnv & Record<string, Queue<CaptureMessage> | undefined>;
	const queues = [env.INGEST_QUEUE];
	for (let shard = 1; ; shard++) {
		const queue = shards[`INGEST_QUEUE_${shard}`];
		if (!queue) return queues;
		queues.push(queue);
	}
}

/**
 * The most a message's body may take, as JSON: Queues' 128 KB less its own
 * metadata, about 100 bytes, and room to spare.
 */
export const MESSAGE_BYTES = 120_000;

const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/**
 * `batch` as messages each within `limit`, split by its events, each part
 * keeping the rest of the batch. An event too big for a message alone is a
 * part alone, over the limit, which `enqueue` spills.
 */
export function messagesOf(batch: CapturedBatch, limit = MESSAGE_BYTES): CapturedBatch[] {
	if (bytesOf(stored(batch)) <= limit) return [batch];
	const empty = bytesOf(stored({ ...batch, payload: { ...batch.payload, events: [] } }));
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

/**
 * `batch` sent to one of `queues`, at random: resolved once every message is
 * on it, rejected where any send failed (the request is answered 503, and
 * what did go is a copy when the SDK sends it again). A part too big for a
 * message is spilled first, where there is somewhere to spill it; without,
 * the queue refuses it, as it must. A spill whose message the queue did not
 * take is deleted again: nothing would name it, and nothing but the bucket's
 * rule would ever delete it. A dead batch sent again says so, in `replayed`.
 */
export async function enqueue(
	queues: readonly Queue<CaptureMessage>[],
	batch: CapturedBatch,
	spills?: Spills,
	random = Math.random,
	limit = MESSAGE_BYTES,
	replayed?: Replayed,
): Promise<void> {
	const queue = queues[Math.floor(random() * queues.length)] as Queue<CaptureMessage>;
	const again = replayed ? { replayed } : {};
	await Promise.all(
		messagesOf(batch, limit).map(async (part) => {
			const body: CaptureMessage = { kind: "capture", ...stored(part), ...again };
			const bytes = bytesOf(body);
			if (!spills || bytes <= limit) return queue.send(body);
			const key = `${SPILL_PREFIX}${crypto.randomUUID()}.json`;
			await spills.put(key, JSON.stringify(stored(part)));
			try {
				return await queue.send({ kind: "capture", spilled: key, bytes, ...again });
			} catch (error) {
				await spills.delete(key).catch(() => {});
				throw error;
			}
		}),
	);
}

/** The events sent ahead of the rest, where the urgent queue is bound: exceptions. */
export const URGENT_EVENTS: ReadonlySet<string> = new Set(["$exception"]);

/** `batch` split into its urgent events and the rest, each keeping the rest of the batch; null for none. */
export function urgentOf(batch: CapturedBatch): {
	urgent: CapturedBatch | null;
	rest: CapturedBatch | null;
} {
	const urgent: WireEvent[] = [];
	const rest: WireEvent[] = [];
	for (const event of batch.payload.events)
		(URGENT_EVENTS.has(event.event ?? "") ? urgent : rest).push(event);
	const of = (events: WireEvent[]) =>
		events.length === 0 ? null : { ...batch, payload: { ...batch.payload, events } };
	return urgent.length === 0
		? { urgent: null, rest: batch }
		: { urgent: of(urgent), rest: of(rest) };
}

/**
 * The edge's `handoff`: each capture request's batch to the ingest queue,
 * its exceptions to the urgent queue where it is bound, and to the ingest
 * queue where that refuses them.
 */
export function handoffOf(env: IngestQueueEnv): (batch: CapturedBatch) => Promise<void> {
	const queues = ingestQueuesOf(env);
	const spills = env.TABLES ? spillsOf(env.TABLES) : undefined;
	const urgentQueue = env.INGEST_URGENT;
	if (!urgentQueue) return (batch) => enqueue(queues, batch, spills);
	return async (batch) => {
		const { urgent, rest } = urgentOf(batch);
		await Promise.all([
			rest ? enqueue(queues, rest, spills) : undefined,
			urgent
				? enqueue([urgentQueue], urgent, spills).catch((error: unknown) => {
						console.error(
							"ingest queue: the urgent queue refused exceptions, sent on:",
							said(error),
							error,
						);
						return enqueue(queues, urgent, spills);
					})
				: undefined,
		]);
	};
}

/** Whether a consumer batch is the ingest queue's, or a shard's: by its messages' kind. */
export function isCaptureBatch(batch: MessageBatch): boolean {
	return batch.messages.some(
		(message) => (message.body as { kind?: unknown } | null)?.kind === "capture",
	);
}

/**
 * Seconds before a message's next try: doubling from 2, at most 5 minutes,
 * so the consumer's 20 retries span about 70 minutes of a stream down.
 */
export function backoffOf(attempts: number): number {
	return Math.min(300, 2 ** Math.max(1, attempts));
}

/**
 * A message's batch, read back from the bucket where it was spilled; null
 * where it is gone. A SyntaxError where what was spilled can't be read.
 */
export async function batchOf(
	body: CaptureMessage,
	spills: Spills | undefined,
): Promise<Stored | null> {
	if (!("spilled" in body)) {
		const { kind: _kind, replayed: _replayed, ...batch } = body;
		return batch;
	}
	if (!spills) throw new Error(`a spilled batch (${body.spilled}) with no bucket to read it from`);
	const text = await spills.get(body.spilled);
	return text === null ? null : (JSON.parse(text) as Stored);
}

/**
 * The most a spilled batch is, for a message that does not say (`bytes`):
 * one event of the largest request capture decodes, an AI batch's 14 MiB.
 */
export const SPILL_BYTES = 14 * 1024 * 1024;

/**
 * The most the messages ingested at once may hold between them, as their
 * batches' JSON: 16 MiB. A batch is held several times over while it is
 * ingested, its text, what that parses to, each event's properties as stored
 * and its row as sent: measured, three to five times its JSON. So 16 MiB is
 * half an isolate's 128 MB or so at the worst, beside the Worker itself. It
 * is a hundred messages of the most one takes (`MESSAGE_BYTES`, 12 MB), so a
 * batch with nothing spilled is never cut; and the largest spill there is
 * (`SPILL_BYTES`), which is ingested alone.
 */
export const SLICE_BYTES = 16 * 1024 * 1024;

/** What a message's batch may be, as JSON: a spilled one's own bytes, else the most a message takes. */
const heldBy = (body: CaptureMessage): number =>
	"spilled" in body ? (body.bytes ?? SPILL_BYTES) : MESSAGE_BYTES;

/**
 * A consumer batch's messages in the slices they are ingested in, in order:
 * each holding at most `limit` bytes of batches between its messages, and a
 * message past that by itself alone.
 */
export function slicesOf<M extends { body: CaptureMessage }>(
	messages: readonly M[],
	limit = SLICE_BYTES,
): M[][] {
	const slices: M[][] = [];
	let slice: M[] = [];
	let held = 0;
	for (const message of messages) {
		const bytes = heldBy(message.body);
		if (slice.length > 0 && held + bytes > limit) {
			slices.push(slice);
			slice = [];
			held = 0;
		}
		slice.push(message);
		held += bytes;
	}
	if (slice.length > 0) slices.push(slice);
	return slices;
}

/**
 * The ingest queue's consumer: a batch's messages ingested at once, or in
 * slices where they hold more than `SLICE_BYTES` between them, each as
 * its request would have been, sharing the slice's deduplicator answers,
 * issue links, stream sends and person writes; each acknowledged once all
 * of it is taken, retried, backing off, where any went unsent or ingest
 * threw. `options` is ingest's outside a request (`ingestOptionsOf`), with
 * the deduplicator answering `held` for a copy still being stored. With
 * `dead`, a message on its last try, or whose spilled events can't be
 * read, is kept dead, with why, rather than moved on unexplained. With
 * `metrics`, what the batch stored is counted into it once all is done.
 */
export async function consumeIngest(
	batch: MessageBatch<CaptureMessage>,
	options: EdgeOptions,
	spills?: Spills,
	dead?: DeadKeeper,
	metrics?: MetricsDataset,
): Promise<void> {
	const counted = metrics ? new ProductMetrics() : null;
	const sink = counted ? counted.tap(options.deps.sink) : options.deps.sink;
	const retry = (message: Message<CaptureMessage>) =>
		message.retry({ delaySeconds: backoffOf(message.attempts) });
	// Kept dead, then its spill deleted; where it can't be kept, moved on to the dead-letter queue.
	const buryOrRetry = async (
		message: Message<CaptureMessage>,
		body: Stored | null,
		failure: Failure,
	) => {
		if (!dead) return retry(message);
		try {
			await dead.keep(message, body, failure);
		} catch (error) {
			console.error("ingest queue: a dead batch was not kept", message.id, said(error), error);
			return retry(message);
		}
		message.ack();
		const spilled = "spilled" in message.body ? message.body.spilled : null;
		if (spilled && spills) await spills.delete(spilled).catch(() => {});
	};
	const lastTry = (message: Message<CaptureMessage>) =>
		dead !== undefined && message.attempts > dead.retries;
	// A slice's messages at once, sharing what a batch can share between them.
	const ingestSlice = async (messages: readonly Message<CaptureMessage>[]): Promise<void> => {
		const people = new PersonGathering(options.deps.people, messages.length);
		const shared: EdgeOptions = {
			...options,
			batch: {},
			deps: { ...options.deps, sink: new SinkGathering(sink) },
		};
		const ingestMessage = async (message: Message<CaptureMessage>, index: number) => {
			let body: Stored | null = null;
			try {
				try {
					body = await batchOf(message.body, spills);
				} catch (error) {
					if (!(error instanceof SyntaxError)) throw error;
					// Never readable, however often tried.
					const key = "spilled" in message.body ? message.body.spilled : null;
					const raw = key && spills ? ((await spills.get(key)) ?? undefined) : undefined;
					await buryOrRetry(message, null, { step: "spill", error, raw });
					return;
				}
				if (!body) {
					// Read, ingested and deleted by an earlier delivery, whose acknowledgement was lost.
					console.warn("ingest queue: a spilled batch is gone", message.id);
					message.ack();
					return;
				}
				const result = await ingestCaptured(captured(body), {
					...shared,
					deps: { ...shared.deps, people: people.of(index) },
				});
				if (result.unsent > 0) {
					if (!lastTry(message)) return retry(message);
					const error = new Error(`${result.unsent} events unsent to the stream`);
					error.name = "Unsent";
					await buryOrRetry(message, body, { step: "ingest", error });
					return;
				}
				message.ack();
				const spilled = "spilled" in message.body ? message.body.spilled : null;
				if (spilled && spills) {
					await spills.delete(spilled).catch((error: unknown) => {
						console.error(
							"ingest queue: a spilled batch was not deleted",
							spilled,
							said(error),
							error,
						);
					});
				}
			} catch (error) {
				// Its project gone or disabled since: never ingested, however often tried.
				if (error instanceof IngestError && error.status < 500) {
					console.warn("ingest queue: dropped,", error.message);
					message.ack();
					// Its spilled events with it: acknowledged, nothing names them again.
					const spilled = "spilled" in message.body ? message.body.spilled : null;
					if (spilled && spills) await spills.delete(spilled).catch(() => {});
					return;
				}
				console.error("ingest queue: ingest failed:", said(error), error);
				if (lastTry(message) && body) await buryOrRetry(message, body, { step: "ingest", error });
				else retry(message);
			} finally {
				people.done(index);
			}
		};
		await Promise.all(messages.map(ingestMessage));
	};
	// One slice after another, each done, and what it held let go, before the next is read.
	for (const messages of slicesOf(batch.messages)) await ingestSlice(messages);
	if (counted && metrics) counted.flush(metrics);
}
