/**
 * Batches the ingest queue gave up on (ingest-queue.ts), kept until they are
 * stored. PostHog's ingestion retries a step three times and then stops,
 * Kafka handing the batch over again until it goes, so an outage is lag,
 * not loss; only an event that can never be ingested goes to its dead-letter
 * topic, with headers saying why and where (`produceMessageToDLQ` in
 * `nodejs/src/ingestion/framework/result-handling-helpers.ts`), and nothing
 * there reads it again. Queues move a message on after the consumer's
 * retries, about 70 minutes, and keep it 14 days: an outage longer than an
 * hour would be lost in two weeks, unseen. So here a dead batch is:
 *
 * - **Kept**, in the deployment's bucket under `DEAD_PREFIX`, whole (a
 *   spilled batch's events read back into it), with why and where it failed
 *   and its project: by the consumer itself on the try Queues would move it
 *   on, which knows the error, or else by the dead-letter queue's consumer,
 *   which doesn't (a consumer that crashed or ran out of time).
 * - **Said**: an ingestion warning in its project (`batch_dead_lettered`,
 *   API.md §4.7), and a health problem every hour any are kept (§4.8), which
 *   the account's notification policy emails.
 * - **Sent again** by the hourly cron, back onto the ingest queue: an hour
 *   after it died, then two, four, eight and sixteen hours after it died
 *   again, then a day (`replayDueAt`), until its days are up. By time, not
 *   by the Worker's version (three tries a version, before 2026-11-12): one
 *   that died early in a long outage is tried again after it without a
 *   deploy, and one failed by a bug within a day of its fix. A run spends
 *   `REPLAY_SUBREQUESTS` at most, the batch due longest first, and leaves
 *   the rest to the next. What was stored of it the first time is a copy,
 *   which the daily job's copy repair removes.
 * - **Deleted** `DEAD_LETTER_DAYS` after it first died, 28 unless set, sent
 *   again or not, by the hourly cron: a batch sent again says when
 *   (`Replayed.first_dead_at`), so one that dies again does not start its
 *   days anew (it did before 2026-11-12, and a batch no deploy could store
 *   never expired), and one delivered or dead again past them is neither
 *   stored nor kept. It holds visitors' events, IP addresses and
 *   user agents, which PostHog's dead-letter table keeps 4 weeks
 *   (`posthog/clickhouse/dead_letter_queue.py`, its TTL). The bucket's
 *   lifecycle rule (`ingest-dead`) deletes any left at the most it may be
 *   set to, `MAX_DEAD_LETTER_DAYS`, should the cron stop. An erased
 *   person's events are taken out of every one kept, as erasure runs
 *   (`scrubDeadLetters`), since their objects are gone and sent again they
 *   would be a new person; and out of a batch that dies after their
 *   erasure, as it is buried (`Burial.erased`): it was still on the queue
 *   when the erasure looked through what was kept.
 */

import type { IngestionWarning } from "@plovent/schema";
import { ingestionWarning } from "@plovent/schema";
import { payloadToken } from "@plovent/ingest";
import {
	batchOf,
	type CaptureMessage,
	captured,
	type DeadKeeper,
	enqueue,
	type Failure,
	type Replayed,
	type Spills,
	type Stored,
} from "./ingest-queue.ts";

/** Where a dead batch is kept in the bucket. */
export const DEAD_PREFIX = "ingest/dead/";

/** The ingest consumer's `max_retries`, as wrangler.jsonc and the installer set it. */
export const INGEST_RETRIES = 20;

/** How the ingest queue's dead-letter queue is named: the deployment's name and this. */
export const DEAD_LETTER_SUFFIX = "-ingest-dlq";

/**
 * How the destinations queue's dead-letter queue is named: the deployment's
 * name and this (destination-dead-letters.ts). Here, beside ingest's, so the
 * main module tells a dead batch from capture's without loading destinations.
 */
export const DESTINATIONS_DEAD_LETTER_SUFFIX = "-destinations-dlq";

/** How long a dead batch is kept unless `DEAD_LETTER_DAYS` says: PostHog's 4 weeks. */
export const DEFAULT_DEAD_LETTER_DAYS = 28;

/** The most `DEAD_LETTER_DAYS` may be: the bucket's lifecycle rule's, which deletes any the cron left. */
export const MAX_DEAD_LETTER_DAYS = 90;

/**
 * `DEAD_LETTER_DAYS`, as days: the default unset, and a whole number from 1
 * to `MAX_DEAD_LETTER_DAYS`. Anything else is refused, never read as the
 * nearest, as `BACKUP_RETENTION_DAYS` is: the cron then deletes and sends
 * nothing, its heartbeat failing, until it is put right.
 */
export function deadLetterDays(value: unknown): number {
	if (value === undefined || value === null || value === "") return DEFAULT_DEAD_LETTER_DAYS;
	const days = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	if (!Number.isInteger(days) || days < 1 || days > MAX_DEAD_LETTER_DAYS) {
		throw new RangeError(
			`DEAD_LETTER_DAYS is ${JSON.stringify(value)}: a whole number of days from 1 to ${MAX_DEAD_LETTER_DAYS}`,
		);
	}
	return days;
}

/**
 * `DEAD_LETTER_DAYS` as days for what must outlast the dead batches: the
 * most it may be, where it is set wrong, as the bucket's rule then keeps them.
 */
export function deadLetterDaysAtLeast(value: unknown): number {
	try {
		return deadLetterDays(value);
	} catch {
		return MAX_DEAD_LETTER_DAYS;
	}
}

const DAY_MS = 86_400_000;

/** How long the ingest queue keeps a message: Queues' default, 4 days, as it is made. */
export const INGEST_QUEUE_KEPT_DAYS = 4;

/** How long its dead-letter queue keeps one: 14 days, as it is made. */
export const DEAD_LETTER_QUEUE_KEPT_DAYS = 14;

/**
 * How long a batch captured now could still reach ingest: waiting in the
 * ingest queue, then its dead-letter queue, then kept dead `days`
 * (`DEAD_LETTER_DAYS`) from when it first died, and sent again. No longer:
 * one sent again and delivered past those days is not ingested
 * (`DeadKeeper.spent`). An erased person's distinct ids are marked that
 * long, for ingest to drop such a batch's events of theirs (`erasedFor` in
 * @plovent/person).
 */
export function inQueueMs(days: number): number {
	return (INGEST_QUEUE_KEPT_DAYS + DEAD_LETTER_QUEUE_KEPT_DAYS + days) * DAY_MS;
}

/** When a kept batch first died: its own death, where it was kept before that was said. */
const firstDeadAt = (meta: DeadMeta) => Number(meta.first_dead_at) || Number(meta.dead_at) || 0;

/** Whether a kept batch has had its days: counted from when it first died. */
const expired = (meta: DeadMeta, days: number, now: number) =>
	now - firstDeadAt(meta) >= days * DAY_MS;

/** Whether what was sent again, and when it first died, says its days are up. */
const spent = (replayed: Replayed | null | undefined, days: number, now: number) =>
	replayed?.first_dead_at !== undefined && now - replayed.first_dead_at >= days * DAY_MS;

const HOUR_MS = 3_600_000;

/**
 * When a batch kept at `deadAt`, sent again `replays` times before, is next:
 * an hour on, the wait doubling each time it dies again, to a day. Its days
 * end the tries: some 30 at the default 28, some 90 at the most. The
 * destinations queue's dead messages wait as long (destination-dead-letters.ts).
 */
export function replayDueAt(deadAt: number, replays: number): number {
	return deadAt + Math.min(24, 2 ** Math.min(Math.max(0, replays), 5)) * HOUR_MS;
}

/**
 * What one hourly run may spend sending dead batches again: each list, read,
 * write, send and delete is one. A tenth of an invocation's 10,000
 * subrequests, the cron having the rest of the hour's work to do: at three a
 * batch, some 330 an hour. The destinations queue's run has as much again.
 */
export const REPLAY_SUBREQUESTS = 1_000;

/** A dead batch, as kept. */
export interface DeadLetter {
	/** The queue message's id. */
	id: string;
	/** Epoch ms. */
	dead_at: number;
	/**
	 * When it first died, which its days are counted from however often it is
	 * sent again and dies again. None on one kept before 2026-11-12: its own
	 * death is its first.
	 */
	first_dead_at?: number;
	/** How often the queue had delivered it. */
	attempts: number;
	step: Failure["step"];
	/** The error's name; its message is in `detail`, which may hold data. */
	reason: string;
	detail: string | null;
	project: string | null;
	events: number;
	/** How often it was sent again, and when it first died; none where never. */
	replayed: Replayed | null;
	/** The batch; null where it could never be read, its text in `raw`. */
	batch: Stored | null;
	raw?: string;
}

/** What a dead batch's listing says without reading it: R2's custom metadata, all strings. */
interface DeadMeta {
	dead_at: string;
	/** None on one kept before 2026-11-12, whose `dead_at` it is. */
	first_dead_at?: string;
	events: string;
	reason: string;
	project: string;
	/** `1` where it can be sent again. */
	replayable: string;
	replays: string;
}

/** Where dead batches are kept: the deployment's bucket. */
export interface DeadStore {
	put(key: string, body: string, meta: DeadMeta): Promise<void>;
	get(key: string): Promise<string | null>;
	delete(key: string): Promise<void>;
	list(
		cursor?: string,
	): Promise<{ keys: { key: string; meta: DeadMeta }[]; cursor: string | null }>;
}

/** `bucket` as a `DeadStore`. */
export function deadStoreOf(bucket: R2Bucket): DeadStore {
	return {
		put: async (key, body, meta) => {
			await bucket.put(key, body, { customMetadata: { ...meta } });
		},
		get: async (key) => (await bucket.get(key))?.text() ?? null,
		delete: (key) => bucket.delete(key),
		list: async (cursor) => {
			const listed = await bucket.list({
				prefix: DEAD_PREFIX,
				include: ["customMetadata"],
				...(cursor ? { cursor } : {}),
			});
			return {
				keys: listed.objects.map((object) => ({
					key: object.key,
					meta: (object.customMetadata ?? {}) as unknown as DeadMeta,
				})),
				cursor: listed.truncated ? listed.cursor : null,
			};
		},
	};
}

/** What burying needs besides the store: a project's name for a token, and where its warnings go. */
export interface Burial {
	store: DeadStore;
	projectOf?: (token: string) => Promise<string | null>;
	warn?: (project: string, warnings: IngestionWarning[]) => Promise<void>;
	/**
	 * Which of a project's distinct ids were erased, and when: the erasure
	 * queue's marks (`ErasedGate` in @plovent/person). A batch buried after
	 * its person's erasure keeps none of their events from before it, as
	 * ingest would have dropped them. Where it can't be asked the batch is
	 * kept whole, and ingest drops them when it is sent again.
	 */
	erased?: (
		project: string,
		distinctIds: readonly string[],
	) => Promise<ReadonlyMap<string, number>>;
	/**
	 * `DEAD_LETTER_DAYS`: a batch sent again whose days ran out before it was
	 * delivered, or before it died again, is neither ingested nor kept a
	 * second time. Without it the hourly cron deletes it, within the hour.
	 */
	days?: number;
}

/** The distinct ids an event names: its own, the anonymous one it identifies, the one it aliases. */
function idsNamedBy(event: Stored["payload"]["events"][number]): string[] {
	const properties = (event.properties ?? {}) as Record<string, unknown>;
	return [
		event.distinct_id === undefined || event.distinct_id === null ? "" : String(event.distinct_id),
		properties.$anon_distinct_id,
		properties.alias,
	].filter((id): id is string => typeof id === "string" && id !== "");
}

/**
 * `batch` without the events of people erased since it was captured: each
 * naming an id erased at or after the batch was received. All of it where
 * nothing says who was erased, or it can't be asked.
 */
async function withoutErased(
	burial: Burial,
	project: string | null,
	batch: Stored,
): Promise<Stored> {
	const { events } = batch.payload;
	if (!burial.erased || !project || events.length === 0) return batch;
	try {
		const named = events.map(idsNamedBy);
		const erased = await burial.erased(project, [...new Set(named.flat())]);
		if (erased.size === 0) return batch;
		const kept = events.filter(
			(_, at) => !(named[at] ?? []).some((id) => (erased.get(id) ?? -Infinity) >= batch.received),
		);
		return kept.length === events.length
			? batch
			: { ...batch, payload: { ...batch.payload, events: kept } };
	} catch (error) {
		console.error("dead letter: erased ids unread, kept whole", errorNameOf(error));
		return batch;
	}
}

const errorNameOf = (error: unknown) =>
	error instanceof Error ? error.name || "Error" : typeof error === "string" ? error : "Error";

const errorDetailOf = (error: unknown) =>
	error instanceof Error ? error.message.slice(0, 2_000) : null;

/** The key a dead batch is kept under: by its day, then its message. */
export function deadKey(id: string, deadAt: number): string {
	return `${DEAD_PREFIX}${new Date(deadAt).toISOString().slice(0, 10)}/${id}.json`;
}

/**
 * A message's batch kept as dead, its project warned: what failed it, where,
 * and how often it was tried. A spill it names is left for the caller to
 * delete once this is kept, the record holding its events. Without the
 * events of anyone erased since it was captured (`Burial.erased`): a batch
 * left with none is not kept at all. Nor is one sent again that dies again
 * past its days (`Burial.days`), which are counted from its first death.
 */
export async function bury(
	burial: Burial,
	message: Pick<Message<CaptureMessage>, "id" | "attempts" | "body">,
	whole: Stored | null,
	failure: Failure,
	now: number,
): Promise<DeadLetter> {
	const token = whole ? payloadToken(whole.payload) : null;
	const project =
		token && burial.projectOf ? await burial.projectOf(token).catch(() => null) : null;
	const batch = whole ? await withoutErased(burial, project, whole) : null;
	const was = message.body.replayed ?? null;
	const letter: DeadLetter = {
		id: message.id,
		dead_at: now,
		// One sent again before it said when it first died: this death is its first.
		first_dead_at: was?.first_dead_at ?? now,
		attempts: message.attempts,
		step: failure.step,
		reason: errorNameOf(failure.error),
		detail: errorDetailOf(failure.error),
		project,
		events: batch?.payload.events.length ?? 0,
		replayed: was,
		batch,
		...(failure.raw === undefined ? {} : { raw: failure.raw }),
	};
	// Every event of it an erased person's: nothing to keep, to say, or to send again.
	if (whole && batch && whole.payload.events.length > 0 && batch.payload.events.length === 0) {
		return letter;
	}
	// Dead again past its days: they are up, and it is not kept a second time.
	if (burial.days !== undefined && spent(was, burial.days, now)) {
		console.warn("dead letter: dead again past its days, not kept", message.id);
		return letter;
	}
	await burial.store.put(deadKey(letter.id, now), JSON.stringify(letter), {
		dead_at: String(now),
		first_dead_at: String(letter.first_dead_at),
		events: String(letter.events),
		reason: letter.reason,
		project: project ?? "",
		replayable: batch ? "1" : "",
		replays: String(letter.replayed?.count ?? 0),
	});
	if (project && burial.warn) {
		await burial
			.warn(project, [
				ingestionWarning(
					"batch_dead_lettered",
					{
						messageId: letter.id,
						events: letter.events,
						reason: letter.reason,
						attempts: letter.attempts,
						replays: letter.replayed?.count ?? 0,
						key: deadKey(letter.id, now),
					},
					"ingest",
					letter.step,
					now,
				),
			])
			.catch((error: unknown) => {
				console.error("dead letter: warning unrecorded", errorNameOf(error));
			});
	}
	return letter;
}

/**
 * The ingest consumer's keeper: each message it gives up on buried, with
 * why; and whether one sent again has had its days, where the burial says
 * how many those are.
 */
export function keeperOf(burial: Burial): DeadKeeper {
	const { days } = burial;
	return {
		retries: INGEST_RETRIES,
		keep: async (message, batch, failure) => {
			await bury(burial, message, batch, failure, Date.now());
		},
		...(days === undefined
			? {}
			: { spent: (replayed, now = Date.now()) => spent(replayed, days, now) }),
	};
}

/**
 * The dead-letter queue's consumer: each message Queues gave up on, kept
 * whole, then its spill deleted and it acknowledged. The consumer keeps most
 * itself, knowing why (`consumeIngest`); what comes here is what it never
 * answered for. Retried where it can't be kept, the queue keeping it 14 days.
 */
export async function consumeDeadLetters(
	batch: MessageBatch<CaptureMessage>,
	burial: Burial,
	spills: Spills | undefined,
	now = Date.now(),
): Promise<void> {
	await Promise.all(
		batch.messages.map(async (message) => {
			try {
				let stored: Stored | null;
				try {
					stored = await batchOf(message.body, spills);
				} catch (error) {
					if (!(error instanceof SyntaxError)) throw error;
					const key = "spilled" in message.body ? message.body.spilled : null;
					const raw = key && spills ? ((await spills.get(key)) ?? undefined) : undefined;
					await bury(burial, message, null, { step: "spill", error, raw }, now);
					message.ack();
					// Kept as it is in the record: the spill itself is nobody's to read again.
					if (key && spills) await spills.delete(key).catch(() => {});
					return;
				}
				if (!stored) {
					// Read, stored and deleted by an earlier delivery, whose acknowledgement was lost.
					console.warn("dead letter: a spilled batch is gone", message.id);
					message.ack();
					return;
				}
				const error = new Error(`retried ${message.attempts} times without an answer`);
				error.name = "RetriesExhausted";
				await bury(burial, message, stored, { step: "queue", error }, now);
				message.ack();
				const spilled = "spilled" in message.body ? message.body.spilled : null;
				if (spilled && spills) await spills.delete(spilled).catch(() => {});
			} catch (error) {
				console.error("dead letter: not kept", message.id, errorNameOf(error));
				// Doubling from 2 minutes to an hour: the consumer's 100 retries span about four days.
				message.retry({ delaySeconds: Math.min(3_600, 60 * 2 ** Math.min(message.attempts, 6)) });
			}
		}),
	);
}

/** What is kept dead, by the listing alone. */
export interface DeadLetters {
	/** How long each is kept: `DEAD_LETTER_DAYS`. */
	days: number;
	batches: number;
	events: number;
	oldest_at: number | null;
	/** Those the hourly cron still sends again, each when it is due; the rest can't be read. */
	to_replay: number;
	by_reason: Record<string, number>;
	/** Where there were more than `limit` to look through. */
	truncated: boolean;
}

/** Whether a kept batch is still sent again: one that can be read, until it has had its `days`. */
const replays = (meta: DeadMeta, days: number, now: number) =>
	meta.replayable === "1" && !expired(meta, days, now);

/** What is kept dead and not yet had its `days`, looking through at most `limit`. */
export async function deadLettersOf(
	store: DeadStore,
	days: number,
	now = Date.now(),
	limit = 10_000,
): Promise<DeadLetters> {
	const summary: DeadLetters = {
		days,
		batches: 0,
		events: 0,
		oldest_at: null,
		to_replay: 0,
		by_reason: {},
		truncated: false,
	};
	let cursor: string | undefined;
	do {
		const page = await store.list(cursor);
		for (const { meta } of page.keys) {
			if (expired(meta, days, now)) continue;
			if (summary.batches === limit) return { ...summary, truncated: true };
			summary.batches++;
			summary.events += Number(meta.events) || 0;
			const at = firstDeadAt(meta);
			if (at && (summary.oldest_at === null || at < summary.oldest_at)) summary.oldest_at = at;
			if (replays(meta, days, now)) summary.to_replay++;
			const reason = meta.reason || "Error";
			summary.by_reason[reason] = (summary.by_reason[reason] ?? 0) + 1;
		}
		cursor = page.cursor ?? undefined;
	} while (cursor);
	return summary;
}

/**
 * The hourly cron's: each kept batch past its `days` deleted, and those due
 * sent back onto the ingest queue, the one due longest first, each deleted
 * once it is there. It goes saying how often it was sent again and when it
 * first died, so that it comes back counted, its days still running, should
 * it die again. Stops once `budget` is spent (each list, read, write, send
 * and delete is one), saying how many due were left for the next run, and
 * looks through at most `limit`.
 */
export async function replayDeadLetters(
	store: DeadStore,
	queues: readonly Pick<Queue<CaptureMessage>, "send">[],
	spills: Spills | undefined,
	days: number,
	now = Date.now(),
	budget = REPLAY_SUBREQUESTS,
	limit = 10_000,
): Promise<{ replayed: number; failed: number; deleted: number; left: number }> {
	const done = { replayed: 0, failed: 0, deleted: 0, left: 0 };
	let used = 0;
	let looked = 0;
	const over: string[] = [];
	const due: { key: string; at: number }[] = [];
	let cursor: string | undefined;
	do {
		used++;
		const page = await store.list(cursor);
		for (const { key, meta } of page.keys) {
			looked++;
			if (expired(meta, days, now)) over.push(key);
			else if (replays(meta, days, now)) {
				const at = replayDueAt(Number(meta.dead_at) || 0, Number(meta.replays) || 0);
				if (at <= now) due.push({ key, at });
			}
		}
		cursor = page.cursor ?? undefined;
	} while (cursor && looked < limit && used < budget);

	// What has had its days goes first: it is visitors' data, sent again or not.
	for (const key of over) {
		if (used >= budget) break;
		used++;
		await store.delete(key);
		done.deleted++;
	}
	// What sending one again spends is counted as it is spent: a send a message, a write a spill.
	const counted = queues.map((queue) => ({
		send: (...sent: Parameters<Queue<CaptureMessage>["send"]>) => {
			used++;
			return queue.send(...sent);
		},
	}));
	const spilling: Spills | undefined = spills && {
		put: (key, body) => {
			used++;
			return spills.put(key, body);
		},
		get: (key) => spills.get(key),
		delete: (key) => spills.delete(key),
	};
	due.sort((a, b) => a.at - b.at);
	for (const [index, { key }] of due.entries()) {
		// A batch is a read, a send or more, and a delete: not begun on less.
		if (used + 3 > budget) {
			done.left = due.length - index;
			break;
		}
		try {
			used++;
			const text = await store.get(key);
			if (text === null) continue;
			const letter = JSON.parse(text) as DeadLetter;
			if (!letter.batch) continue;
			await enqueue(counted, captured(letter.batch), spilling, Math.random, undefined, {
				count: (letter.replayed?.count ?? 0) + 1,
				first_dead_at: letter.first_dead_at ?? letter.dead_at,
			});
			used++;
			await store.delete(key);
			done.replayed++;
		} catch (error) {
			done.failed++;
			console.error("dead letter: not sent again", key, errorNameOf(error));
		}
	}
	return done;
}

/** Whether an event is one of `ids`': its distinct id, or the anonymous one it was identified from. */
function names(event: Stored["payload"]["events"][number], ids: ReadonlySet<string>): boolean {
	const anonymous = (event.properties as Record<string, unknown> | undefined)?.$anon_distinct_id;
	return (
		ids.has(String(event.distinct_id)) || (typeof anonymous === "string" && ids.has(anonymous))
	);
}

/**
 * An erased person's events taken out of every dead batch kept for
 * `project`, or for no project known: a batch left with none is deleted,
 * one that can't be read is deleted where its text names any of the ids.
 * Few are ever kept, so each is read.
 */
export async function scrubDeadLetters(
	store: DeadStore,
	project: string,
	distinctIds: readonly string[],
): Promise<{ batches_changed: number; batches_deleted: number; events_removed: number }> {
	const ids = new Set(distinctIds);
	const done = { batches_changed: 0, batches_deleted: 0, events_removed: 0 };
	let cursor: string | undefined;
	do {
		const page = await store.list(cursor);
		for (const { key, meta } of page.keys) {
			if (meta.project && meta.project !== project) continue;
			const text = await store.get(key);
			if (text === null) continue;
			const letter = JSON.parse(text) as DeadLetter;
			if (!letter.batch) {
				if ([...ids].some((id) => (letter.raw ?? "").includes(id))) {
					await store.delete(key);
					done.batches_deleted++;
				}
				continue;
			}
			const events = letter.batch.payload.events;
			const kept = events.filter((event) => !names(event, ids));
			if (kept.length === events.length) continue;
			done.events_removed += events.length - kept.length;
			if (kept.length === 0) {
				await store.delete(key);
				done.batches_deleted++;
				continue;
			}
			const scrubbed: DeadLetter = {
				...letter,
				events: kept.length,
				batch: { ...letter.batch, payload: { ...letter.batch.payload, events: kept } },
			};
			await store.put(key, JSON.stringify(scrubbed), { ...meta, events: String(kept.length) });
			done.batches_changed++;
		}
		cursor = page.cursor ?? undefined;
	} while (cursor);
	return done;
}
