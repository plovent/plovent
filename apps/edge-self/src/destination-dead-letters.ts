/**
 * Messages the destinations queue gave up on, kept until they are run: what
 * dead-letters.ts is to capture, for what leaves. The queue carries a
 * delivery (a function's invocation for an event), what matching counted (an
 * outcome), a shard's issue notice and a Cloudflare issue's read (`consume`
 * in @plovent/destinations, issue-notices.ts, `runCloudflareReads`). Its
 * consumer tries a message six times over a quarter of an hour, the wait
 * doubling from 30 seconds (`retryDelaySeconds`); Queues then moves it to
 * the dead-letter queue, `<name>-destinations-dlq`, which this Worker
 * consumes too. Before 2026-11-12 there was none, and it was dropped. So a
 * dead message is:
 *
 * - **Kept**, in the deployment's bucket under `DESTINATIONS_DEAD_PREFIX`,
 *   whole (a spilled invocation's event read back into it), whatever its
 *   kind. A project's messages that died together and have the same history
 *   are one object, a batch: an outage's thousands are queued again a
 *   hundred a read. Why they died is in the Worker's log, where the consumer
 *   said it each time; the dead-letter queue does not know.
 * - **Said**: a health problem every hour any are kept (API.md §4.8), under
 *   one name, which the account's notification policy emails once.
 * - **Queued again** by the hourly cron, back onto the destinations queue,
 *   each message marked `replayed`: an hour after it died, then two, four,
 *   eight and sixteen hours after it died again, then a day, until its days
 *   are up, as capture's dead batches wait (`replayDueAt` in
 *   dead-letters.ts). By time, not by the Worker's version: an outage that ends and a
 *   fix that deploys are met alike, and nothing waits for a deploy. A run
 *   spends `REPLAY_SUBREQUESTS` at most, the batch due longest first, and
 *   leaves the rest to the next. The consumer runs a replayed invocation
 *   once (what it sent before is marked, `InvocationMessage.replayed`), a
 *   replayed notice makes the invocations it made before (`once`), and one
 *   whose function is since deleted or turned off is dropped and said.
 * - **Deleted** `DEAD_LETTER_DAYS` after it first died, 28 unless set,
 *   however often it died again: a replayed message carries when
 *   (`Replayed.first_dead_at`). It can hold a person's event, its properties
 *   and their profile's. The bucket's lifecycle rule (`destinations-dead`)
 *   deletes any left at `MAX_DEAD_LETTER_DAYS`, should the cron stop. An
 *   erased person's messages are deleted from every batch kept, as erasure
 *   runs (`scrubDestinationDeadLetters`); and who was erased is asked as a
 *   message is kept and again before it is queued again
 *   (`DestinationBurial.erased`), so one that died after the erasure, or
 *   that its pass over the kept did not reach, is not sent on. Nothing
 *   after the queue asks: one that can't be checked waits.
 */

import {
	type DestinationMessage,
	DESTINATIONS_SPILL_PREFIX,
	MAX_MESSAGE_BYTES,
	type Replayed,
	sendAll,
} from "@plovent/destinations";
import { type Burial, REPLAY_SUBREQUESTS, replayDueAt } from "./dead-letters.ts";
import type { Spills } from "./ingest-queue.ts";

/** Where a dead batch of the destinations queue's is kept in the bucket. */
export const DESTINATIONS_DEAD_PREFIX = "destinations/dead/";

/** How the destinations queue's dead-letter queue is named: the deployment's name and this. */
export const DESTINATIONS_DEAD_LETTER_SUFFIX = "-destinations-dlq";

/** The destinations consumer's `max_retries`, as wrangler.jsonc and the installer set it. */
export const DESTINATIONS_RETRIES = 5;

const DAY_MS = 86_400_000;

/** A message as its queue gave it up. */
export interface DeadMessage {
	/** The dead-letter queue's id for it, and how often that queue had delivered it. */
	id: string;
	attempts: number;
	/** What it said, whole: a spilled invocation's globals read back into it. */
	body: Record<string, unknown>;
}

/** A project's messages that died together and have the same history, as kept. */
export interface DestinationDeadLetter {
	id: string;
	project: string;
	/** When this batch was kept, epoch ms: its messages' latest death. */
	dead_at: number;
	/** When they first died: what their days are counted from. */
	first_dead_at: number;
	/** How often they were queued again. */
	replays: number;
	messages: DeadMessage[];
}

/** What a dead batch's listing says without reading it: R2's custom metadata, all strings. */
export interface DestinationDeadMeta {
	dead_at: string;
	first_dead_at: string;
	replays: string;
	project: string;
	messages: string;
	/** How many of each kind, as JSON: `{"invocation":98,"outcome":1}`. */
	kinds: string;
}

/** Where dead batches are kept: the deployment's bucket. */
export interface DestinationDeadStore {
	put(key: string, body: string, meta: DestinationDeadMeta): Promise<void>;
	get(key: string): Promise<string | null>;
	delete(key: string): Promise<void>;
	/** A page of what is kept: a project's, where one is named. */
	list(
		cursor?: string,
		project?: string,
	): Promise<{ keys: { key: string; meta: DestinationDeadMeta }[]; cursor: string | null }>;
}

const prefixOf = (project: string) => `${DESTINATIONS_DEAD_PREFIX}${encodeURIComponent(project)}/`;

/** The key a dead batch is kept under: by its project, the day it was kept, then its id. */
export function destinationDeadKey(project: string, id: string, deadAt: number): string {
	return `${prefixOf(project)}${new Date(deadAt).toISOString().slice(0, 10)}/${id}.json`;
}

/** `bucket` as a `DestinationDeadStore`. */
export function destinationDeadStoreOf(bucket: R2Bucket): DestinationDeadStore {
	return {
		put: async (key, body, meta) =>
			void (await bucket.put(key, body, { customMetadata: { ...meta } })),
		get: async (key) => (await bucket.get(key))?.text() ?? null,
		delete: (key) => bucket.delete(key),
		list: async (cursor, project) => {
			const listed = await bucket.list({
				prefix: project === undefined ? DESTINATIONS_DEAD_PREFIX : prefixOf(project),
				include: ["customMetadata"],
				...(cursor ? { cursor } : {}),
			});
			return {
				keys: listed.objects.map((object) => ({
					key: object.key,
					meta: (object.customMetadata ?? {}) as unknown as DestinationDeadMeta,
				})),
				cursor: listed.truncated ? listed.cursor : null,
			};
		},
	};
}

/** What burying needs besides the store. */
export interface DestinationBurial {
	store: DestinationDeadStore;
	/** Where an invocation too big for a message keeps its event (`queueable` in @plovent/destinations). */
	spills?: Spills;
	/**
	 * Which of a project's distinct ids were erased, and when (`Burial.erased`
	 * in dead-letters.ts): a message that dies after its person's erasure is
	 * not kept, and one kept is asked of again before it is queued again,
	 * whatever the erasure's own pass over the kept reached. Where it can't
	 * be asked the message waits, on its queue or in the bucket, as ingest
	 * leaves a batch it can't check: nothing after the queue asks.
	 */
	erased?: Burial["erased"];
	/**
	 * `DEAD_LETTER_DAYS`: a message queued again whose days ran out before it
	 * died again is not kept a second time. Without it the hourly cron deletes
	 * it, within the hour.
	 */
	days?: number;
}

type DeadQueueMessage = Pick<Message, "id" | "attempts" | "body" | "ack" | "retry">;

/** A message on its way to being kept: what it said, whole, and the spill that held its event. */
interface Dying {
	message: DeadQueueMessage;
	project: string;
	body: Record<string, unknown>;
	spilled?: string;
}

const errorNameOf = (error: unknown) =>
	error instanceof Error ? error.name || "Error" : typeof error === "string" ? error : "Error";

const kindOf = (body: Record<string, unknown>) =>
	typeof body.kind === "string" && body.kind !== "" ? body.kind : "unknown";

/** How a replayed message says it was: none where it never died before. */
function replayedOf(body: Record<string, unknown>): Replayed | null {
	const was = body.replayed as Partial<Replayed> | null | undefined;
	return was && Number.isFinite(was.count) && Number.isFinite(was.first_dead_at)
		? { count: Number(was.count), first_dead_at: Number(was.first_dead_at) }
		: null;
}

/** The event a message carries: an invocation's, in its globals, or a notice's own. */
function eventOf(body: Record<string, unknown>): Record<string, unknown> | null {
	const event = (body.globals as { event?: unknown } | null | undefined)?.event ?? body.event;
	return event !== null && typeof event === "object" ? (event as Record<string, unknown>) : null;
}

/** The distinct ids a message's event names: its own, the anonymous one it identifies, the one it aliases. */
function idsNamedBy(body: Record<string, unknown>): string[] {
	const event = eventOf(body);
	if (!event) return [];
	const properties = (event.properties ?? {}) as Record<string, unknown>;
	const own = event.distinct_id;
	return [
		typeof own === "number" ? String(own) : own,
		properties.$anon_distinct_id,
		properties.alias,
	].filter((id): id is string => typeof id === "string" && id !== "");
}

/**
 * Whether a message is an erased person's: its event names an id erased at
 * or after the event's time. One whose time can't be read, or is yet to
 * come, is theirs whenever they were erased.
 */
function erasedSince(
	body: Record<string, unknown>,
	erased: ReadonlyMap<string, number>,
	now: number,
): boolean {
	const timestamp = eventOf(body)?.timestamp;
	const at = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
	const since = Number.isNaN(at) || at > now ? -Infinity : at;
	return idsNamedBy(body).some((id) => {
		const erasedAt = erased.get(id);
		return erasedAt !== undefined && erasedAt >= since;
	});
}

/** Doubling from 2 minutes to an hour, as capture's dead letters wait: the consumer's 100 retries span about four days. */
const buryAgainIn = (attempts: number) => Math.min(3_600, 60 * 2 ** Math.min(attempts, 6));

/**
 * `dying`, one project's, kept: without those whose days are up or whose
 * person was erased since their event, the rest a batch for each history
 * they have. Each is acknowledged once its batch is kept, or it was not to
 * be kept, and the spill that held its event deleted; retried where the
 * bucket won't take its batch, or the erased can't be asked.
 */
async function buryAll(
	burial: DestinationBurial,
	project: string,
	dying: readonly Dying[],
	now: number,
	uuid: () => string,
): Promise<void> {
	// Queued again and dead again past its days: counted from its first death, they are up.
	const { days } = burial;
	let kept =
		days === undefined
			? dying
			: dying.filter((one) => {
					const was = replayedOf(one.body);
					return !was || now - was.first_dead_at < days * DAY_MS;
				});
	if (kept.length < dying.length) {
		console.warn(
			"destination dead letter: dead again past its days, not kept",
			project,
			dying.length - kept.length,
		);
	}
	const done = async (one: Dying) => {
		one.message.ack();
		if (one.spilled && burial.spills) await burial.spills.delete(one.spilled).catch(() => {});
	};
	if (burial.erased && kept.length > 0) {
		const ids = [...new Set(kept.flatMap((one) => idsNamedBy(one.body)))];
		try {
			const erased = ids.length > 0 ? await burial.erased(project, ids) : new Map<string, number>();
			if (erased.size > 0) kept = kept.filter((one) => !erasedSince(one.body, erased, now));
		} catch (error) {
			console.error("destination dead letter: erased ids unread, not kept yet", errorNameOf(error));
			const waiting = new Set(kept);
			for (const one of kept)
				one.message.retry({ delaySeconds: buryAgainIn(one.message.attempts) });
			await Promise.all(dying.filter((one) => !waiting.has(one)).map(done));
			return;
		}
	}
	// Past its days, or an erased person's: nothing to keep, to say, or to queue again.
	const keeping = new Set(kept);
	await Promise.all(dying.filter((one) => !keeping.has(one)).map(done));

	const batches = new Map<string, { letter: DestinationDeadLetter; dying: Dying[] }>();
	for (const one of kept) {
		const was = replayedOf(one.body);
		const key = `${was?.count ?? 0}\u0000${was?.first_dead_at ?? now}`;
		const batch = batches.get(key) ?? {
			letter: {
				id: uuid(),
				project,
				dead_at: now,
				first_dead_at: was?.first_dead_at ?? now,
				replays: was?.count ?? 0,
				messages: [],
			},
			dying: [],
		};
		batch.letter.messages.push({
			id: one.message.id,
			attempts: one.message.attempts,
			body: one.body,
		});
		batch.dying.push(one);
		batches.set(key, batch);
	}
	await Promise.all(
		[...batches.values()].map(async (batch) => {
			const { letter } = batch;
			try {
				await burial.store.put(
					destinationDeadKey(project, letter.id, now),
					JSON.stringify(letter),
					metaOf(letter),
				);
			} catch (error) {
				console.error("destination dead letter: not kept", project, errorNameOf(error));
				for (const one of batch.dying) {
					one.message.retry({ delaySeconds: buryAgainIn(one.message.attempts) });
				}
				return;
			}
			await Promise.all(batch.dying.map(done));
		}),
	);
}

function metaOf(letter: DestinationDeadLetter): DestinationDeadMeta {
	const kinds: Record<string, number> = {};
	for (const { body } of letter.messages) kinds[kindOf(body)] = (kinds[kindOf(body)] ?? 0) + 1;
	return {
		dead_at: String(letter.dead_at),
		first_dead_at: String(letter.first_dead_at),
		replays: String(letter.replays),
		project: letter.project,
		messages: String(letter.messages.length),
		kinds: JSON.stringify(kinds),
	};
}

/**
 * The dead-letter queue's consumer: each message the destinations queue gave
 * up on, kept whole with its project's others, then acknowledged. An
 * invocation whose event waits in the bucket is kept alone, read and kept
 * before the next is read, its spill then deleted: one that big a batch
 * would be a hundred of. Retried where it can't be kept, the wait doubling
 * to an hour: its consumer's 100 retries span about four days.
 */
export async function consumeDestinationDeadLetters(
	batch: { readonly messages: readonly DeadQueueMessage[] },
	burial: DestinationBurial,
	now = Date.now(),
	uuid: () => string = () => crypto.randomUUID(),
): Promise<void> {
	const byProject = new Map<string, Dying[]>();
	for (const message of batch.messages) {
		const body = message.body as Record<string, unknown> | null;
		const project = body !== null && typeof body === "object" ? body.project : undefined;
		if (body === null || typeof project !== "string" || project === "") {
			// No project's, as its consumer finds it too (`consume`): nothing could run it again.
			console.error("destination dead letter: no project's, dropped", message.id);
			message.ack();
			continue;
		}
		const { spilled } = body;
		if (typeof spilled !== "string" || body.globals !== undefined || !burial.spills) {
			byProject.set(project, [...(byProject.get(project) ?? []), { message, project, body }]);
			continue;
		}
		try {
			const text = await burial.spills.get(spilled);
			if (text === null) {
				// Run, reported and deleted by an earlier delivery, whose acknowledgement was lost.
				console.warn("destination dead letter: a spilled event is gone", message.id);
				message.ack();
				continue;
			}
			let globals: unknown;
			try {
				globals = JSON.parse(text);
			} catch {
				// Nothing could run it again, and what is there may be someone's: neither kept.
				console.error("destination dead letter: a spilled event unreadable, dropped", message.id);
				message.ack();
				await burial.spills.delete(spilled).catch(() => {});
				continue;
			}
			const { spilled: _spilled, ...rest } = body;
			const whole = { ...rest, globals };
			await buryAll(burial, project, [{ message, project, body: whole, spilled }], now, uuid);
		} catch (error) {
			console.error("destination dead letter: not kept", message.id, errorNameOf(error));
			message.retry({ delaySeconds: buryAgainIn(message.attempts) });
		}
	}
	await Promise.all(
		[...byProject].map(([project, dying]) => buryAll(burial, project, dying, now, uuid)),
	);
}

/** Whether a kept batch has had its days: counted from when its messages first died. */
const expired = (meta: DestinationDeadMeta, days: number, now: number) =>
	now - (Number(meta.first_dead_at) || Number(meta.dead_at) || 0) >= days * DAY_MS;

/** What is kept dead of the destinations queue's, by the listing alone. */
export interface DestinationDeadLetters {
	/** How long each is kept from when it first died: `DEAD_LETTER_DAYS`. */
	days: number;
	batches: number;
	messages: number;
	/** When the oldest first died. */
	oldest_at: number | null;
	/** When the next is queued again, by the hourly cron that follows it. */
	next_at: number | null;
	by_kind: Record<string, number>;
	/** Where there were more than `limit` to look through. */
	truncated: boolean;
}

/** What is kept dead and not yet had its `days`, looking through at most `limit`. */
export async function destinationDeadLettersOf(
	store: DestinationDeadStore,
	days: number,
	now = Date.now(),
	limit = 10_000,
): Promise<DestinationDeadLetters> {
	const summary: DestinationDeadLetters = {
		days,
		batches: 0,
		messages: 0,
		oldest_at: null,
		next_at: null,
		by_kind: {},
		truncated: false,
	};
	let cursor: string | undefined;
	do {
		const page = await store.list(cursor);
		for (const { meta } of page.keys) {
			if (expired(meta, days, now)) continue;
			if (summary.batches === limit) return { ...summary, truncated: true };
			summary.batches++;
			summary.messages += Number(meta.messages) || 0;
			const first = Number(meta.first_dead_at);
			if (first && (summary.oldest_at === null || first < summary.oldest_at)) {
				summary.oldest_at = first;
			}
			const next = replayDueAt(Number(meta.dead_at) || 0, Number(meta.replays) || 0);
			if (summary.next_at === null || next < summary.next_at) summary.next_at = next;
			for (const [kind, count] of Object.entries(kindsOf(meta))) {
				summary.by_kind[kind] = (summary.by_kind[kind] ?? 0) + count;
			}
		}
		cursor = page.cursor ?? undefined;
	} while (cursor);
	return summary;
}

function kindsOf(meta: DestinationDeadMeta): Record<string, number> {
	try {
		const kinds = JSON.parse(meta.kinds || "{}") as Record<string, unknown>;
		return Object.fromEntries(
			Object.entries(kinds).filter(
				(entry): entry is [string, number] => typeof entry[1] === "number",
			),
		);
	} catch {
		return {};
	}
}

/** A message's size as the queue counts it: its JSON in UTF-8 bytes. */
const bytesOf = (message: unknown) => new TextEncoder().encode(JSON.stringify(message)).length;

/**
 * The hourly cron's: each kept batch past its `days` deleted, and those due
 * queued again, the one due longest first, each deleted once the queue has
 * its messages. Each message goes marked with how often it was queued again
 * and when it first died, so that it comes back counted should it die again;
 * an invocation too big for a message has its event put back where the
 * consumer reads it; one of a person erased since its event does not go
 * (`DestinationBurial.erased`), and a batch that can't be asked of waits.
 * Stops once `budget` is spent, saying how many due were left for the next
 * run, and looks through at most `limit`.
 */
export async function replayDestinationDeadLetters(
	burial: DestinationBurial,
	send: (messages: unknown[]) => Promise<void>,
	days: number,
	now = Date.now(),
	budget = REPLAY_SUBREQUESTS,
	limit = 10_000,
): Promise<{ replayed: number; messages: number; failed: number; deleted: number; left: number }> {
	const { store, spills } = burial;
	const done = { replayed: 0, messages: 0, failed: 0, deleted: 0, left: 0 };
	let spent = 0;
	let looked = 0;
	const over: string[] = [];
	const due: { key: string; at: number }[] = [];
	let cursor: string | undefined;
	do {
		spent++;
		const page = await store.list(cursor);
		for (const { key, meta } of page.keys) {
			looked++;
			if (expired(meta, days, now)) over.push(key);
			else {
				const at = replayDueAt(Number(meta.dead_at) || 0, Number(meta.replays) || 0);
				if (at <= now) due.push({ key, at });
			}
		}
		cursor = page.cursor ?? undefined;
	} while (cursor && looked < limit && spent < budget);

	// What has had its days goes first: it is someone's data, sent again or not.
	for (const key of over) {
		if (spent >= budget) break;
		spent++;
		await store.delete(key);
		done.deleted++;
	}
	due.sort((a, b) => a.at - b.at);
	for (const [index, { key }] of due.entries()) {
		// A batch is a read, the erased asked, a send or more, and a delete: not begun on less.
		if (spent + (burial.erased ? 4 : 3) > budget) {
			done.left = due.length - index;
			break;
		}
		try {
			spent++;
			const text = await store.get(key);
			if (text === null) continue;
			const letter = JSON.parse(text) as DestinationDeadLetter;
			const replayed: Replayed = {
				count: letter.replays + 1,
				first_dead_at: letter.first_dead_at,
			};
			let { messages } = letter;
			const ids = [...new Set(messages.flatMap(({ body }) => idsNamedBy(body)))];
			if (burial.erased && ids.length > 0) {
				spent++;
				const erased = await burial.erased(letter.project, ids);
				if (erased.size > 0) {
					messages = messages.filter(({ body }) => !erasedSince(body, erased, now));
				}
			}
			const bodies: Record<string, unknown>[] = [];
			for (const { body } of messages) {
				const marked: Record<string, unknown> = { ...body, replayed };
				if (
					kindOf(body) !== "invocation" ||
					body.globals === undefined ||
					bytesOf(marked) <= MAX_MESSAGE_BYTES
				) {
					bodies.push(marked);
					continue;
				}
				if (!spills) throw new Error("an invocation too big to queue, and no bucket for its event");
				const { globals, ...rest } = marked;
				const spilled = `${DESTINATIONS_SPILL_PREFIX}${letter.project}/${String(body.id)}.json`;
				spent++;
				await spills.put(spilled, JSON.stringify(globals));
				bodies.push({ ...rest, spilled });
			}
			await sendAll(bodies as unknown as DestinationMessage[], async (batch) => {
				spent++;
				await send(batch);
			});
			spent++;
			await store.delete(key);
			done.replayed++;
			done.messages += bodies.length;
		} catch (error) {
			done.failed++;
			console.error("destination dead letter: not queued again", key, errorNameOf(error));
		}
	}
	return done;
}

/**
 * An erased person's messages deleted from every dead batch kept for
 * `project`: each whose event names one of `distinctIds`, whenever it was;
 * a batch left with none is deleted. Each of the project's is read.
 */
export async function scrubDestinationDeadLetters(
	store: DestinationDeadStore,
	project: string,
	distinctIds: readonly string[],
): Promise<{
	destination_batches_changed: number;
	destination_batches_deleted: number;
	destination_messages_removed: number;
}> {
	const ids = new Set(distinctIds);
	const done = {
		destination_batches_changed: 0,
		destination_batches_deleted: 0,
		destination_messages_removed: 0,
	};
	let cursor: string | undefined;
	do {
		const page = await store.list(cursor, project);
		for (const { key } of page.keys) {
			const text = await store.get(key);
			if (text === null) continue;
			const letter = JSON.parse(text) as DestinationDeadLetter;
			const kept = letter.messages.filter(
				({ body }) => !idsNamedBy(body).some((id) => ids.has(id)),
			);
			if (kept.length === letter.messages.length) continue;
			done.destination_messages_removed += letter.messages.length - kept.length;
			if (kept.length === 0) {
				await store.delete(key);
				done.destination_batches_deleted++;
				continue;
			}
			const scrubbed: DestinationDeadLetter = { ...letter, messages: kept };
			await store.put(key, JSON.stringify(scrubbed), metaOf(scrubbed));
			done.destination_batches_changed++;
		}
		cursor = page.cursor ?? undefined;
	} while (cursor);
	return done;
}

/**
 * Messages the consumer itself gives up on, kept as the dead-letter queue
 * keeps its own: an ad platform's verdict on a conversion (`deadLetter` in
 * @plovent/destinations' `ConsumerDeps`), its event read back into it, so
 * that it is queued again by the hourly cron once its destination is fixed
 * and deleted after its days. Throws where any cannot be kept yet, so the
 * consumer's batch goes again and nothing is lost.
 */
export async function keepDestinationMessages(
	burial: DestinationBurial,
	project: string,
	bodies: readonly Record<string, unknown>[],
	now = Date.now(),
	uuid: () => string = () => crypto.randomUUID(),
): Promise<void> {
	let failed = 0;
	const dying: Dying[] = bodies.map((body) => ({
		project,
		body,
		message: {
			id: typeof body.id === "string" ? body.id : uuid(),
			attempts: 1,
			body,
			ack: () => undefined,
			retry: () => {
				failed++;
			},
		},
	}));
	await buryAll(burial, project, dying, now, uuid);
	if (failed > 0) throw new Error(`${failed} destination messages not kept yet`);
}
