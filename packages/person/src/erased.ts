/**
 * The distinct ids erased lately, for ingest behind a queue to drop the
 * events captured before (`ErasedIds` in @plovent/ingest).
 *
 * A capture batch can wait in the ingest queue, its retries and its dead
 * letters long after the request that sent it was answered. Its person
 * erased meanwhile, the batch, ingested, would make them again: a new person
 * of the same distinct ids, their properties and events back. So erasing a
 * person behind a queue marks each of their distinct ids erased, in the
 * erasure queue's object (`ErasureDO.markErased`), as a hash with its
 * project: `erasedKey`, which the object never reads back as an id.
 *
 * Ingest asks of every batch, so the marks are read from the object at most
 * once each `ERASED_FRESH_MS` in each isolate, only those since the last
 * read, and the batch's ids hashed only where any are marked. A batch
 * ingested within that while of an erasure can miss its marks; the queue
 * wipes the person's objects again after `REWIPE_AFTER_MS` for what such a
 * batch made of them, and the tables' batch, which waits longer still,
 * erases what it stored.
 *
 * The marks are the isolate's, kept from one invocation to the next; a read
 * under way never is. A promise kept across invocations is the I/O of the
 * one that began it, and where that one is cancelled before it settles, its
 * CPU or its time spent, the promise never settles: every batch after it in
 * the isolate would wait on it for good. So each invocation asks through its
 * own `forInvocation`, whose callers, a consumer batch's messages at once,
 * share the one read they wait on, and no other's.
 *
 * Where the object can't be read, ingest throws and the batch is tried again
 * later, rather than stored unchecked: lag, never an erased person back.
 */

import type { ErasedIds, Tenant } from "@plovent/ingest";
import type { ErasedMark, ErasedPage } from "./queue.ts";

/** How old the marks an isolate holds may be before a batch reads them again. */
export const ERASED_FRESH_MS = 60_000;

/**
 * How long after an erasure its objects are wiped again: past the marks'
 * `ERASED_FRESH_MS`, and a consumer batch's few seconds of ingest, with room.
 */
export const REWIPE_AFTER_MS = 5 * 60_000;

/** A distinct id's mark: SHA-256 of its project and it, as hex. */
export async function erasedKey(project: string, distinctId: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(`${project}\0${distinctId}`),
	);
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Where the marks are read from: the erasure queue's object. */
export interface ErasedSource {
	erasedAfter(seq: number, now: number): Promise<ErasedPage>;
}

/**
 * The marks, held in an isolate and read again once `ERASED_FRESH_MS` old.
 * Asked as it is, a caller that finds them old reads them for itself; an
 * invocation asks through `forInvocation`, where its callers share its read.
 */
export class ErasedGate implements ErasedIds {
	private readonly marks = new Map<string, Pick<ErasedMark, "erased_at" | "until">>();
	private seq = 0;
	private readAt: number | null = null;

	private readonly source: () => ErasedSource;
	private readonly clock: () => number;
	private readonly freshMs: number;

	constructor(
		source: () => ErasedSource,
		clock: () => number = Date.now,
		freshMs = ERASED_FRESH_MS,
	) {
		this.source = source;
		this.clock = clock;
		this.freshMs = freshMs;
	}

	async erasedAt(tenant: Tenant, distinctIds: readonly string[]): Promise<Map<string, number>> {
		if (this.old()) await this.read(this.clock());
		return this.held(tenant, distinctIds);
	}

	/**
	 * The gate as one invocation asks it: where the marks are old, its callers
	 * wait on one read of them, begun by the first and the invocation's own,
	 * and each that fails with it. Made anew for each invocation, never kept.
	 */
	forInvocation(): ErasedIds {
		let reading: Promise<void> | null = null;
		return {
			erasedAt: async (tenant, distinctIds) => {
				if (this.old()) {
					reading ??= this.read(this.clock()).finally(() => {
						reading = null;
					});
					await reading;
				}
				return this.held(tenant, distinctIds);
			},
		};
	}

	/** Which of these ids the marks held say are erased, and when. */
	private async held(tenant: Tenant, distinctIds: readonly string[]): Promise<Map<string, number>> {
		const now = this.clock();
		const erased = new Map<string, number>();
		if (this.marks.size === 0) return erased;
		await Promise.all(
			[...new Set(distinctIds)].map(async (id) => {
				const mark = this.marks.get(await erasedKey(tenant.project_id, id));
				if (mark && mark.until > now) erased.set(id, mark.erased_at);
			}),
		);
		return erased;
	}

	/** Whether the marks are to be read again: never read, or `freshMs` old. */
	private old(): boolean {
		return this.readAt === null || this.clock() - this.readAt >= this.freshMs;
	}

	private async read(now: number): Promise<void> {
		const source = this.source();
		let seq = this.seq;
		for (;;) {
			const page = await source.erasedAfter(seq, now);
			for (const mark of page.marks) {
				this.marks.set(mark.key, { erased_at: mark.erased_at, until: mark.until });
				seq = Math.max(seq, mark.seq);
			}
			if (page.next === null) break;
			seq = page.next;
		}
		for (const [key, mark] of this.marks) if (mark.until <= now) this.marks.delete(key);
		// Two invocations may read at once: whichever ends last takes nothing back.
		this.seq = Math.max(this.seq, seq);
		this.readAt = Math.max(this.readAt ?? now, now);
	}
}
