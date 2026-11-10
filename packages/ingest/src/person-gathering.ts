/**
 * A queue consumer batch's person writes gathered: one call to the person
 * layer a distinct id, however many of the batch's messages name it, its
 * steps in the messages' order. Ingest already writes a distinct id once a
 * message (`groupByDistinctId` in pipeline.ts); across messages it wrote it
 * once each, so a server SDK sending one id's events, a request each, made
 * up to 100 writes a batch to the one cell, and since persons are kept many
 * to a pool object (`@plovent/person`'s pool.ts), its pool's other persons
 * queued behind them. Gathered, it is one write, or none where the cached
 * person needs none, and what each message is answered is its own steps'.
 *
 * A message's ingest asks for all its persons at once (`processAll`); once
 * every message still being ingested is waiting so, or `PERSON_WAIT_MS`
 * after the first asked, whatever has been asked is written together, each
 * distinct id once, different ids at once, as separate requests' always
 * were. A message that asks after that, slowed elsewhere, is written in a
 * round of its own. Nothing is acknowledged before its own writes land: a
 * write that fails fails every message that asked for it, each tried again.
 *
 * A distinct id's lookups (personless events) are shared while one is in
 * flight, so one id's anonymous storm reads its person once too.
 *
 * Gathered only within one invocation, as `SinkGathering` is: one consumer
 * batch's ingests, never across requests, whose promises one may not settle
 * for another in Workers.
 */

import type { PersonStep } from "@plovent/schema";
import type { PersonOutcome, PersonRef, PersonResolver, PersonWork } from "./ports.ts";

/**
 * How long a round waits, from its first message's asking, for the rest of
 * the batch: past it, what has been asked is written. A message's ingest
 * reaches its persons after its deduplication and error tracking, tens to
 * hundreds of milliseconds in the lab (research/ingest-lab.md); one slower
 * than this costs a second write, not a stall.
 */
export const PERSON_WAIT_MS = 500;

/** How many distinct ids a round writes at once: as many as a batch has messages. */
export const PERSON_CONCURRENCY = 100;

/**
 * The most merges one call to the person layer carries, where a distinct id's
 * steps hold more: its messages are written in pieces of about this many, in
 * order, each piece's messages answered as it lands. A merge is a few calls
 * to persons' objects, about a second live; one id's 4,750 merges gathered
 * from 19 messages into one call ran past the invocation's 15 minutes, and
 * every retry did them all again, the ones already done first, until its
 * subrequests ran out before any new one (measured on plovent-test,
 * 2026-11-10). In pieces, what lands is acknowledged and a retry carries
 * only the rest. A message's own steps are never split.
 */
export const PERSON_WRITE_MERGES = 100;

/**
 * How long after the batch began a piece may still start: a queue consumer
 * stops at 15 minutes, and one stopped there mid-write is a batch whose
 * messages all come again. Past it, the pieces left fail, to come again in
 * a batch of their own, and what landed is acknowledged.
 */
export const PERSON_WRITE_FOR_MS = 12 * 60_000;

interface Asked {
	message: number;
	projectId: string;
	work: readonly PersonWork[];
	outcomes: PersonOutcome[];
	/** Its distinct ids not yet written. */
	left: number;
	/** Why a write of its failed, the first. */
	error: { reason: unknown } | null;
	done: (outcomes: PersonOutcome[]) => void;
	failed: (error: unknown) => void;
}

/** One message's steps in a write, and where its results go. */
interface Part {
	asked: Asked;
	slot: number;
	from: number;
	to: number;
}

/** One distinct id's write in a round: every message's steps, and where each one's results go. */
interface Write {
	projectId: string;
	distinctId: string;
	steps: PersonStep[];
	parts: Part[];
}

/**
 * A write cut, at its messages' bounds, into pieces of at most `merges`
 * merges, each written after the one before; a message of more is a piece
 * of its own.
 */
export function piecesOf(write: Write, merges = PERSON_WRITE_MERGES): Write[] {
	const pieces: Write[] = [];
	let piece: Write | null = null;
	let held = 0;
	for (const part of write.parts) {
		const steps = write.steps.slice(part.from, part.to);
		const its = steps.filter((step) => step.merge !== null).length;
		if (!piece || (held > 0 && held + its > merges)) {
			piece = { projectId: write.projectId, distinctId: write.distinctId, steps: [], parts: [] };
			pieces.push(piece);
			held = 0;
		}
		const from = piece.steps.length;
		piece.steps.push(...steps);
		piece.parts.push({ ...part, from, to: piece.steps.length });
		held += its;
	}
	return pieces;
}

type State = "running" | "waiting" | "finished";

/** A batch of `messages` messages' person writes, each distinct id's gathered into one. */
export class PersonGathering {
	/** The calls made to the person layer's `process`: one a distinct id a round. */
	calls = 0;

	private readonly people: PersonResolver;
	private readonly waitMs: number;
	private readonly concurrency: number;
	private readonly merges: number;
	private readonly until: number;
	private readonly states = new Map<number, State>();
	private running: number;
	private asked: Asked[] = [];
	private timer: ReturnType<typeof setTimeout> | null = null;
	private readonly lookups = new Map<string, Promise<PersonRef | null>>();

	constructor(
		people: PersonResolver,
		messages: number,
		waitMs = PERSON_WAIT_MS,
		concurrency = PERSON_CONCURRENCY,
		merges = PERSON_WRITE_MERGES,
		writeForMs = PERSON_WRITE_FOR_MS,
	) {
		this.people = people;
		this.merges = Math.max(1, merges);
		this.until = Date.now() + writeForMs;
		this.running = messages;
		this.waitMs = waitMs;
		this.concurrency = Math.max(1, concurrency);
		for (let message = 0; message < messages; message++) this.states.set(message, "running");
	}

	/** The resolver message `message`'s ingest is given. */
	of(message: number): PersonResolver {
		const people = this.people;
		return {
			process: async (projectId, distinctId, steps) =>
				(await this.ask(message, projectId, [{ distinctId, steps }]))[0] as PersonOutcome,
			processAll: (projectId, work) => this.ask(message, projectId, work),
			lookup: (projectId, distinctId) => this.lookup(projectId, distinctId),
			get touches() {
				return people.touches;
			},
		};
	}

	/** Message `message`'s ingest is over, however it ended: the batch no longer waits for it. */
	done(message: number): void {
		if (this.states.get(message) !== "running") return;
		this.states.set(message, "finished");
		this.running--;
		this.check();
	}

	private ask(message: number, projectId: string, work: readonly PersonWork[]) {
		if (work.length === 0) return Promise.resolve([]);
		return new Promise<PersonOutcome[]>((done, failed) => {
			this.asked.push({
				message,
				projectId,
				work,
				outcomes: [],
				left: work.length,
				error: null,
				done,
				failed,
			});
			if (this.states.get(message) === "running") {
				this.states.set(message, "waiting");
				this.running--;
			}
			this.check();
		});
	}

	private check(): void {
		if (this.asked.length === 0) return;
		if (this.running <= 0) this.flush();
		else this.timer ??= setTimeout(() => this.flush(), this.waitMs);
	}

	/** What has been asked, written: each distinct id once, its messages' steps in their order. */
	private flush(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		const round = this.asked.splice(0).sort((a, b) => a.message - b.message);
		const writes = new Map<string, Write>();
		for (const asked of round) {
			if (this.states.get(asked.message) === "waiting") {
				this.states.set(asked.message, "running");
				this.running++;
			}
			const { projectId } = asked;
			for (const [slot, one] of asked.work.entries()) {
				const key = `${projectId}\u0000${one.distinctId}`;
				let write = writes.get(key);
				if (!write) {
					write = { projectId, distinctId: one.distinctId, steps: [], parts: [] };
					writes.set(key, write);
				}
				const from = write.steps.length;
				write.steps.push(...one.steps);
				write.parts.push({ asked, slot, from, to: write.steps.length });
			}
		}
		void this.write([...writes.values()]);
	}

	private async write(writes: Write[]): Promise<void> {
		let next = 0;
		const worker = async () => {
			for (;;) {
				const write = writes[next++];
				if (!write) return;
				const pieces = piecesOf(write, this.merges);
				for (const [index, piece] of pieces.entries()) {
					try {
						if (index > 0 && Date.now() >= this.until) {
							throw new Error(
								`${pieces.length - index} pieces of ${write.distinctId}'s writes left for a later batch`,
							);
						}
						this.calls++;
						const outcome = await this.people.process(
							piece.projectId,
							piece.distinctId,
							piece.steps,
						);
						for (const part of piece.parts) {
							part.asked.outcomes[part.slot] = {
								results: outcome.results.slice(part.from, part.to),
								cached: outcome.cached,
							};
						}
						this.settle(piece.parts, null);
					} catch (reason) {
						// The pieces after it come after it: none is written without it.
						this.settle(
							pieces.slice(index).flatMap((left) => left.parts),
							{ reason },
						);
						break;
					}
				}
			}
		};
		await Promise.all(
			Array.from({ length: Math.min(this.concurrency, writes.length) }, () => worker()),
		);
	}

	/** Parts' messages told, each once all of its distinct ids are written. */
	private settle(parts: readonly Part[], error: { reason: unknown } | null): void {
		for (const { asked } of parts) {
			asked.error ??= error;
			if (--asked.left > 0) continue;
			if (asked.error) asked.failed(asked.error.reason);
			else asked.done(asked.outcomes);
		}
	}

	private lookup(projectId: string, distinctId: string): Promise<PersonRef | null> {
		const key = `${projectId}\u0000${distinctId}`;
		const inFlight = this.lookups.get(key);
		if (inFlight) return inFlight;
		const read = this.people.lookup(projectId, distinctId);
		this.lookups.set(key, read);
		const forget = () => this.lookups.delete(key);
		read.then(forget, forget);
		return read;
	}
}
