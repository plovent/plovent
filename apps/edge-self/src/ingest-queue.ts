/**
 * Capture behind a queue (ARCHITECTURE.md §2), as PostHog's capture puts a
 * batch on Kafka and answers: a capture request's batch is sent to
 * `INGEST_QUEUE` and the request answered once the queue has all of it, so
 * an answer means the batch is durable; this Worker consumes the queue and
 * ingests each message as its request would have been ingested
 * (`ingestCaptured`). The ingest lab's arm d,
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
 * So do the events a project's live alerts watch (API.md §5.29), by name,
 * 20 names a project at most (`FAST_LANE_NAMES`), so an alert is judged
 * while a backlog waits; never page views and the other events a site sends
 * with nearly every page, nor person operations (`NEVER_AHEAD`). Which they are is read from the project's
 * definitions copy as the isolate holds it, never waiting on a read: where
 * it holds none, or one past its 30 seconds, the batch's exceptions alone
 * go ahead and the copy is read after the answer, for the next batch. Split
 * from its `$identify`, such an event is mended as an exception is; but a
 * live alert counting visitors counts it as it was ingested, under the
 * person it had before, so one visitor may count twice in its window.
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
 * Events ingest hands back, their persons more than one request's events are
 * stamped with or than the batch has room for (`too_many`), are queued again
 * as a batch of their own once the message has stored the rest, and the
 * message acknowledged (`ConsumerHooks.again`); one that stored nothing,
 * and sent no `$$heatmap`'s points, which coming again whole would send
 * again, is tried again instead, backing off, so nothing goes round without
 * getting anywhere. What a message's events carried of their persons is counted
 * against its address's rate limit here, where it is known
 * (`IngestLimits.charge`), and an address found past its limit has its
 * messages held back a minute at a time: the limit's counters are a
 * location's, and capture's are seldom this one's. And an hour of arrivals
 * stored for more than `STORED_LATE_MS` after, a backlog's or a dead batch's,
 * is marked for the rollup's ledgers to count again (`ConsumerHooks.late`),
 * before its message is acknowledged.
 *
 * An invocation has 10,000 subrequests, and a batch of a hundred messages of
 * a thousand events each can ask far more: a call or more to each visitor's
 * person, two to each object the deduplicator asks, one to each group. So
 * where the deployment counts them (`IngestDeps.calls`), a message is begun
 * only where what it is likely to ask (`likelyCalls`) fits in what the
 * invocation has for those, all but what it keeps for the rest
 * (`CALLS_KEPT`), with what the messages begun before it are likely to: one
 * that does not fit is left whole, a try, backing off, to an invocation
 * with room. Begun all at once on what was left, each took its claims
 * first and none had a call for its persons. Which are begun is decided
 * once every message of a slice is read, the most tried first and then as
 * they were delivered, so one left before is not left again behind newer
 * ones, nor a spilled one behind those read sooner. The first message of an
 * invocation is always begun, so a batch always moves. Under the estimate
 * the count itself is the net: those stop asking once the invocation has
 * only what it keeps, the events not asked for handed back and queued
 * again, as those past the byte limits are, what was stored acknowledged.
 *
 * Where `PRODUCT_METRICS` is bound, what the batch stored is counted into it
 * once the batch is done (`@plovent/ingest`'s `product-metrics.ts`): by
 * project, event, host, SDK and, for exceptions and flag calls, release, flag
 * and variant, one data point a group, for Cloudflare's Monitors and
 * Dashboards. It never holds or fails a message.
 */

import {
	addressOf,
	countsOf,
	type CapturedBatch,
	type EdgeOptions,
	ingestCaptured,
	RATE_PERIOD_SECONDS,
} from "@plovent/edge";
import {
	IngestError,
	type IngestResult,
	type MetricsDataset,
	payloadToken,
	PersonGathering,
	ProductMetrics,
	SinkGathering,
	type Tenant,
} from "@plovent/ingest";
import { STORED_LATE_MS } from "@plovent/rollup/portable";
import { IDENTITY_EVENTS } from "@plovent/schema";
import { extractDistinctId, isCookieless, mergeOf, type WirePayload } from "@plovent/wire-posthog";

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
	/**
	 * Whether a batch sent again has had its days, counted from its first
	 * death (`DEAD_LETTER_DAYS`): delivered past them, it is not ingested.
	 */
	spent?(replayed: Replayed | undefined, now?: number): boolean;
}

/**
 * How often a dead batch was sent again (dead-letters.ts), and when it first
 * died, epoch ms, which its days are counted from however often it dies
 * again: none on one sent again before 2026-11-12, whose next death is taken
 * as its first. `version`, the Worker's that sent it, is what tries were
 * counted by until then; it is no longer said, nor read.
 */
export interface Replayed {
	count: number;
	first_dead_at?: number;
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
		put: async (key, body) => {
			await bucket.put(key, body);
		},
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
	queues: readonly Pick<Queue<CaptureMessage>, "send">[],
	batch: CapturedBatch,
	spills?: Spills,
	random = Math.random,
	limit = MESSAGE_BYTES,
	replayed?: Replayed,
): Promise<void> {
	const queue = queues[Math.floor(random() * queues.length)] as Pick<Queue<CaptureMessage>, "send">;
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

/** The events every project sends ahead of the rest, where the urgent queue is bound: exceptions. */
export const URGENT_EVENTS: ReadonlySet<string> = new Set(["$exception"]);

/**
 * The most event names a project's live alerts send ahead of the rest,
 * beside exceptions (API.md §5.29).
 */
export const FAST_LANE_NAMES = 20;

/**
 * The events a live alert may watch but never sends ahead (API.md §5.29):
 * the ones a site sends with nearly every page, which on the urgent queue
 * would be most of the project's events beside its exceptions, and the
 * person operations, which ingest must take in the order they were sent.
 * PostHog's destinations take every event from the one topic ingestion
 * writes, none ahead of another; these are judged as their events arrive
 * through the ingest queue, as an alert past `FAST_LANE_NAMES` is.
 */
export const NEVER_AHEAD: ReadonlySet<string> = new Set([
	"$pageview",
	"$pageleave",
	"$screen",
	"$autocapture",
	"$web_vitals",
	"$snapshot",
	"$feature_flag_called",
	"$identify",
	"$set",
	"$create_alias",
	"$groupidentify",
	"$merge_dangerously",
]);

/** Each list of live alerts' urgent events, made once: a copy of the definitions is shared until read anew. */
const urgentByAlerts = new WeakMap<readonly { event: string }[], ReadonlySet<string>>();

/**
 * The events a project sends ahead of the rest (API.md §5.29): exceptions,
 * and the events its live alerts watch, by name whatever their filters, in
 * the order their library object publishes them, the oldest alert's first,
 * `FAST_LANE_NAMES` at most, none of `NEVER_AHEAD`. `alerts` are the live
 * alerts of the project's definitions copy; none, exceptions alone.
 */
export function urgentEventsOf(
	alerts: readonly { event: string }[] | undefined,
): ReadonlySet<string> {
	if (!alerts || alerts.length === 0) return URGENT_EVENTS;
	let urgent = urgentByAlerts.get(alerts);
	if (urgent) return urgent;
	const names = new Set(URGENT_EVENTS);
	for (const { event } of alerts) {
		if (names.size - URGENT_EVENTS.size >= FAST_LANE_NAMES) break;
		if (typeof event === "string" && event !== "" && !NEVER_AHEAD.has(event)) names.add(event);
	}
	urgent = names;
	urgentByAlerts.set(alerts, urgent);
	return urgent;
}

/**
 * `batch` split into its urgent events, those `urgent` names (exceptions
 * unless given), and the rest, each keeping the rest of the batch; null for
 * none.
 */
export function urgentOf(
	batch: CapturedBatch,
	urgentEvents: ReadonlySet<string> = URGENT_EVENTS,
): {
	urgent: CapturedBatch | null;
	rest: CapturedBatch | null;
} {
	const urgent: WireEvent[] = [];
	const rest: WireEvent[] = [];
	for (const event of batch.payload.events)
		(urgentEvents.has(event.event ?? "") ? urgent : rest).push(event);
	const of = (events: WireEvent[]) =>
		events.length === 0 ? null : { ...batch, payload: { ...batch.payload, events } };
	return urgent.length === 0
		? { urgent: null, rest: batch }
		: { urgent: of(urgent), rest: of(rest) };
}

/**
 * The edge's `handoff`: each capture request's batch to the ingest queue,
 * its urgent events to the urgent queue where it is bound, and to the ingest
 * queue where that refuses them. Its urgent events are exceptions, and the
 * events `urgentFor` names for the project capture admitted it for, which
 * must answer at once, from what the isolate holds.
 */
export function handoffOf(
	env: IngestQueueEnv,
	urgentFor?: (tenant: Tenant) => ReadonlySet<string>,
): (batch: CapturedBatch, tenant?: Tenant) => Promise<void> {
	const queues = ingestQueuesOf(env);
	const spills = env.TABLES ? spillsOf(env.TABLES) : undefined;
	const urgentQueue = env.INGEST_URGENT;
	if (!urgentQueue) return (batch) => enqueue(queues, batch, spills);
	return async (batch, tenant) => {
		const { urgent, rest } = urgentOf(
			batch,
			urgentFor && tenant ? urgentFor(tenant) : URGENT_EVENTS,
		);
		await Promise.all([
			rest ? enqueue(queues, rest, spills) : undefined,
			urgent
				? enqueue([urgentQueue], urgent, spills).catch((error: unknown) => {
						console.error(
							"ingest queue: the urgent queue refused a batch's urgent events, sent on:",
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

/** What the consumer does beside ingesting, each where the deployment gives it. */
export interface ConsumerHooks {
	/**
	 * Events ingest handed back (`IngestResult.again`), as a batch of their
	 * own to queue again: `replayed` as the message they came in was.
	 */
	again?(batch: CapturedBatch, replayed?: Replayed): Promise<void>;
	/**
	 * An hour of arrivals, epoch ms, that events were stored for more than
	 * `STORED_LATE_MS` after: once a slice of messages, before any of that
	 * hour's is acknowledged.
	 */
	late?(hour: number): Promise<void>;
	/** The clock, where it is not the isolate's. */
	now?: () => number;
}

const HOUR_MS = 3_600_000;

/**
 * Addresses found past their rate limit by what their events carried of
 * their persons, by project token, and until when: this isolate's, the
 * newest `HELD_ADDRESSES`. A limit's counters are a location's, so capture,
 * at the visitor's, seldom sees what is charged here.
 */
const heldBack = new Map<string, number>();
const HELD_ADDRESSES = 1_000;

/** Calls a visitor's person is likely asked with: a lookup or a write, and where they live. */
export const PERSON_CALLS = 2;

/**
 * Calls an event that merges is likely to add to its visitor's: the other
 * id looked up, and attached or merged away and taken in. Measured, a
 * hundred identifies each merging a person of its own asked 4.3 calls an
 * identify in all.
 */
export const MERGING_CALLS = 4;

/**
 * What a message is likely to ask of its invocation's subrequests, counted
 * as it is begun: the deduplicator's calls for its events, `PERSON_CALLS`
 * for each visitor it names, `MERGING_CALLS` more for each event that merges
 * (`mergeOf`), a call for each group it writes, one more a visitor where the
 * deployment counts events for realtime cohorts (`IngestDeps.tallies`, a
 * call a person, counted nowhere else), and its spilled batch's reading and
 * deleting. A message's cookieless events are one visitor and one claim:
 * they are hashed from its request's one address and user agent, and every
 * visitor is cookieless before consent, a browser's twenty events a request.
 * An estimate: a visitor the isolate holds asks nothing.
 */
export async function likelyCalls(
	batch: CapturedBatch,
	deps: EdgeOptions["deps"],
	spilled = false,
): Promise<number> {
	const visitors = new Set<string>();
	const claimed: WireEvent[] = [];
	let cookieless = false;
	let merges = 0;
	let groups = 0;
	for (const wire of batch.payload.events) {
		if (wire.event === IDENTITY_EVENTS.groupIdentify) groups++;
		if (mergeOf(wire)) merges++;
		if (isCookieless(wire)) {
			cookieless = true;
			continue;
		}
		claimed.push(wire);
		const distinctId = extractDistinctId(wire);
		if (distinctId !== "") visitors.add(distinctId);
	}
	const persons = visitors.size + (cookieless ? 1 : 0);
	let claims = deps.dedupe && cookieless ? 2 : 0;
	const token = payloadToken(batch.payload);
	if (token && deps.dedupe?.cost && claimed.length > 0) {
		// A project that can't be read now is ingest's to refuse, or to try again.
		const tenant = await deps.tenants.byToken(token).catch(() => null);
		if (tenant) claims += deps.dedupe.cost(tenant, claimed);
	}
	return (
		claims +
		PERSON_CALLS * persons +
		MERGING_CALLS * merges +
		groups +
		(deps.tallies ? persons : 0) +
		(spilled ? 2 : 0)
	);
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
 * read, is kept dead, with why, rather than moved on unexplained; and one
 * sent again that comes past its days is dropped, not ingested. With
 * `metrics`, what the batch stored is counted into it once all is done.
 * `hooks` are what it does with events handed back and hours stored late;
 * `options.limits`, where given, what its addresses are held to.
 */
export async function consumeIngest(
	batch: MessageBatch<CaptureMessage>,
	options: EdgeOptions,
	spills?: Spills,
	dead?: DeadKeeper,
	metrics?: MetricsDataset,
	hooks: ConsumerHooks = {},
): Promise<void> {
	const counted = metrics ? new ProductMetrics() : null;
	const sink = counted ? counted.tap(options.deps.sink) : options.deps.sink;
	const now = hooks.now ?? (() => Date.now());
	// The invocation's subrequests, where the deployment counts them: what its persons,
	// claims and groups may ask with, what the messages begun are likely to, and how many are.
	const calls = options.deps.calls;
	const room = calls ? calls.allowance.left - calls.keep : 0;
	let likely = 0;
	let begun = 0;
	const retry = (message: Message<CaptureMessage>) =>
		message.retry({ delaySeconds: backoffOf(message.attempts) });
	// What a message's events carried of their persons, and its heatmap points took as
	// rows, charged to its address: held back once past its limit.
	const charge = async (
		message: Message<CaptureMessage>,
		taken: CapturedBatch,
		result: IngestResult,
		key: string | null,
	): Promise<void> => {
		const token = payloadToken(taken.payload);
		const made = result.stamped_bytes + result.heatmap_bytes;
		if (!options.limits?.charge || !key || !token || made <= 0) return;
		// A spilled batch was admitted for its bytes; one in a message, for its events.
		const spilled = "spilled" in message.body ? (message.body.bytes ?? 0) : 0;
		const events = taken.payload.events.length;
		// Within what it was admitted for, as nearly every message is: nothing to ask.
		if (countsOf(events, spilled + made) <= countsOf(events, spilled)) return;
		try {
			const tenant = await options.deps.tenants.byToken(token);
			const within =
				!tenant ||
				(await options.limits.charge(tenant, addressOf(taken.client.ip), made, events, spilled));
			if (within) return;
			heldBack.delete(key);
			heldBack.set(key, now() + RATE_PERIOD_SECONDS * 1000);
			if (heldBack.size > HELD_ADDRESSES) heldBack.delete(heldBack.keys().next().value as string);
		} catch (error) {
			console.warn("ingest queue: an address's rows were not counted:", said(error));
		}
	};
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
	/** A message read, with what it is likely to ask: ready to be begun. */
	interface Ready {
		message: Message<CaptureMessage>;
		body: Stored;
		taken: CapturedBatch;
		/** Its address's key among those held back, where it has one. */
		key: string | null;
		asks: number;
	}
	// A slice's messages at once, sharing what a batch can share between them.
	const ingestSlice = async (messages: readonly Message<CaptureMessage>[]): Promise<void> => {
		const shared: EdgeOptions = {
			...options,
			batch: {},
			deps: { ...options.deps, sink: new SinkGathering(sink) },
		};
		// Each hour of arrivals this slice stores late, marked once: its messages wait on it.
		const marks = new Map<number, Promise<void>>();
		const storedLate = (received: number): Promise<void> | undefined => {
			if (!hooks.late || now() - received <= STORED_LATE_MS) return undefined;
			const hour = Math.floor(received / HOUR_MS) * HOUR_MS;
			let mark = marks.get(hour);
			if (!mark) {
				calls?.allowance.spend(1);
				marks.set(hour, (mark = hooks.late(hour)));
			}
			return mark;
		};
		// A message read and made ready, or dealt with where it is not to be ingested: null.
		const ready = async (message: Message<CaptureMessage>): Promise<Ready | null> => {
			let body: Stored | null = null;
			try {
				// Sent again, and delivered past its days (its queue held it meanwhile): not stored now.
				if (dead?.spent?.(message.body.replayed)) {
					console.warn("ingest queue: a dead batch sent again past its days, dropped", message.id);
					message.ack();
					const spilled = "spilled" in message.body ? message.body.spilled : null;
					if (spilled && spills) await spills.delete(spilled).catch(() => {});
					return null;
				}
				try {
					if ("spilled" in message.body) calls?.allowance.spend(1);
					body = await batchOf(message.body, spills);
				} catch (error) {
					if (!(error instanceof SyntaxError)) throw error;
					// Never readable, however often tried.
					const key = "spilled" in message.body ? message.body.spilled : null;
					const raw = key && spills ? ((await spills.get(key)) ?? undefined) : undefined;
					await buryOrRetry(message, null, { step: "spill", error, raw });
					return null;
				}
				if (!body) {
					// Read, ingested and deleted by an earlier delivery, whose acknowledgement was lost.
					console.warn("ingest queue: a spilled batch is gone", message.id);
					message.ack();
					return null;
				}
				const taken = captured(body);
				// Its address past its limit by what its events carry: not now.
				const address = addressOf(taken.client.ip);
				const key =
					address === null ? null : `${payloadToken(taken.payload) ?? ""}\u0000${address}`;
				if (key !== null && (heldBack.get(key) ?? 0) > now()) {
					if (!lastTry(message)) {
						message.retry({ delaySeconds: RATE_PERIOD_SECONDS });
						return null;
					}
					const error = new Error("its address is past its rate limit by what its events carry");
					error.name = "RateLimited";
					await buryOrRetry(message, body, { step: "ingest", error });
					return null;
				}
				const asks = calls ? await likelyCalls(taken, options.deps, "spilled" in message.body) : 0;
				return { message, body, taken, key, asks };
			} catch (error) {
				console.error("ingest queue: ingest failed:", said(error), error);
				if (lastTry(message) && body) await buryOrRetry(message, body, { step: "ingest", error });
				else retry(message);
				return null;
			}
		};
		// Which are begun, once every one is read: in the slice's order, the most tried
		// first. What one is likely to ask, with what those begun before it are, past
		// what the invocation has for them, or past what it has left: left whole to
		// another, a try of its own, backing off. The first is always begun, so a batch
		// moves.
		const begins: Ready[] = [];
		for (const one of await Promise.all(messages.map(ready))) {
			if (!one) continue;
			if (calls) {
				const fits = likely + one.asks <= room && calls.allowance.left - one.asks >= calls.keep;
				if (begun > 0 && !fits) {
					if (!lastTry(one.message)) {
						retry(one.message);
						continue;
					}
					const error = new Error("its invocation had too few subrequests left to begin it");
					error.name = "NoCalls";
					await buryOrRetry(one.message, one.body, { step: "ingest", error });
					continue;
				}
				likely += one.asks;
			}
			begun++;
			begins.push(one);
		}
		const people = new PersonGathering(options.deps.people, begins.length);
		const ingestReady = async ({ message, body, taken, key }: Ready, index: number) => {
			try {
				const result = await ingestCaptured(taken, {
					...shared,
					deps: { ...shared.deps, people: people.of(index) },
				});
				// Marked before it is acknowledged, whatever it stored now: a try before this may have.
				await storedLate(taken.received);
				await charge(message, taken, result, key);
				if (result.unsent > 0) {
					if (!lastTry(message)) return retry(message);
					const error = new Error(`${result.unsent} events unsent to the stream`);
					error.name = "Unsent";
					await buryOrRetry(message, body, { step: "ingest", error });
					return;
				}
				if (result.again.length > 0) {
					// Queued again where the message got somewhere, an event stored or a
					// `$$heatmap`'s points sent, which coming again whole would send again;
					// where it got nowhere, or there is nowhere to queue them, it comes
					// again whole.
					const moved = result.accepted > 0 || result.heatmap_bytes > 0;
					if (!hooks.again || !moved) {
						if (!lastTry(message)) return retry(message);
						const error = new Error(
							`${result.again.length} events carry more than there was room for`,
						);
						error.name = "TooMany";
						await buryOrRetry(message, body, { step: "ingest", error });
						return;
					}
					calls?.allowance.spend(1);
					await hooks.again(
						{ ...taken, payload: { ...taken.payload, events: result.again, bytes: 0 } },
						message.body.replayed,
					);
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
				// What it stored before it failed may be late too: marked where that can be.
				await storedLate(body.received)?.catch(() => {});
				if (lastTry(message)) await buryOrRetry(message, body, { step: "ingest", error });
				else retry(message);
			} finally {
				people.done(index);
			}
		};
		await Promise.all(begins.map(ingestReady));
	};
	// Where which are begun is decided, the most tried first, and then as they were
	// delivered: one left before goes ahead of those that have not been.
	const ordered = calls
		? [...batch.messages].sort((a, b) => b.attempts - a.attempts)
		: batch.messages;
	// One slice after another, each done, and what it held let go, before the next is read.
	for (const messages of slicesOf(ordered)) await ingestSlice(messages);
	if (counted && metrics) counted.flush(metrics);
}
