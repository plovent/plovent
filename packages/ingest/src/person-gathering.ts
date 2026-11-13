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
 * What the batch's ingests hold of their persons between them is held to
 * `PERSONS_MAX_CHARS`: each call says how much it has room for
 * (`PERSON_ALLOW_CHARS`, then what a person past that needs, where the batch
 * has it), the person's object answers no more, and a distinct id the batch
 * has no room for is answered `over`, its events not stored now and handed
 * back to come again. Persons are read into objects three times their text,
 * and a hundred calls at once each answering a person holding all they may
 * were an isolate's memory before any event was stamped.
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

/**
 * The most a batch's ingests hold of their persons between them, as their
 * JSON's length: as much as one request's events may be stamped with
 * (`STAMPED_MAX_BYTES`), more than any one person's answer, so a message
 * alone always stores something, and some 32 MB of an isolate's 128 once
 * read into objects and stamped. Counted as the person layer counts it
 * (`PersonOutcome.bytes`): what its objects and the colo's cache answered,
 * never what the isolate held already.
 */
export const PERSONS_MAX_CHARS = 8_000_000;

/**
 * What a call may hold of its persons unless the batch gives it more: 64 KB,
 * which nearly every person is far within (a browser's is 1–3 KB), and which
 * `PERSON_CONCURRENCY` calls at once keep within `PERSONS_MAX_CHARS`.
 */
export const PERSON_ALLOW_CHARS = 64_000;

/**
 * How often a write is asked: with the usual room, then with what it says it
 * needs, then with all the batch can give, since what a run of merges needs
 * is only known a merge at a time.
 */
export const PERSON_ASKS = 3;

/**
 * The share of the batch's room kept from persons past `PERSON_ALLOW_CHARS`:
 * an eighth, so a batch they have filled still has some for the rest, who
 * are nearly everyone and a few kilobytes each.
 */
const SPARE_SHARE = 8;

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
	private readonly budget: number;
	private readonly spare: number;
	private readonly allow: number;
	/** What the batch's settled calls hold of their persons, and what those in flight may yet. */
	private held = 0;
	private reserved = 0;
	private waiting: (() => void)[] = [];

	constructor(
		people: PersonResolver,
		messages: number,
		waitMs = PERSON_WAIT_MS,
		concurrency = PERSON_CONCURRENCY,
		merges = PERSON_WRITE_MERGES,
		writeForMs = PERSON_WRITE_FOR_MS,
		budget = PERSONS_MAX_CHARS,
		allow = PERSON_ALLOW_CHARS,
	) {
		this.people = people;
		this.budget = budget;
		this.spare = Math.floor(budget / SPARE_SHARE);
		this.allow = allow;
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
						const outcome = await this.within(piece);
						if (outcome.over !== undefined || outcome.later) {
							// No room for its person, or no calls left to ask them: nor are
							// the pieces after it written before it.
							const over: PersonOutcome =
								outcome.over === undefined
									? { results: [], cached: false, later: true }
									: { results: [], cached: false, over: outcome.over };
							const parts = pieces.slice(index).flatMap((left) => left.parts);
							for (const part of parts) part.asked.outcomes[part.slot] = over;
							this.settle(parts, null);
							break;
						}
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

	/**
	 * One piece written within the batch's room: asked with room for a small
	 * person, then with what it says it needs where the batch has that; `over`
	 * where it has not, or where it needs more each time it is asked.
	 */
	private async within(piece: Write): Promise<PersonOutcome> {
		let allow = this.allow;
		for (let asks = 1; ; asks++) {
			if (!(await this.room(allow, asks > 1))) return { results: [], cached: false, over: allow };
			let outcome: PersonOutcome;
			try {
				this.calls++;
				outcome = await this.people.process(piece.projectId, piece.distinctId, piece.steps, allow);
			} catch (error) {
				this.release(allow, 0);
				throw error;
			}
			this.release(allow, outcome.over === undefined ? (outcome.bytes ?? 0) : 0);
			// Out of calls to ask with is no matter of room: asked again in another invocation.
			if (outcome.over === undefined || outcome.later || asks >= PERSON_ASKS) return outcome;
			const rest = this.budget - this.spare - this.held - this.reserved;
			allow = Math.max(outcome.over, asks + 1 < PERSON_ASKS ? allow * 2 : rest);
		}
	}

	/**
	 * Room for `chars` more of persons, reserved: waited for while calls in
	 * flight may yet give some of theirs back, false where the batch has none.
	 * A person past the usual (`big`) is kept out of the share spared the rest.
	 */
	private async room(chars: number, big = false): Promise<boolean> {
		const most = this.budget - (big ? this.spare : 0);
		while (this.held + this.reserved + chars > most) {
			if (this.reserved === 0) return false;
			await new Promise<void>((freed) => this.waiting.push(freed));
		}
		this.reserved += chars;
		return true;
	}

	/** A call over: what it reserved given back, and what it holds counted. */
	private release(reserved: number, held: number): void {
		this.reserved -= reserved;
		this.held += held;
		for (const freed of this.waiting.splice(0)) freed();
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
		const read = this.looked(projectId, distinctId);
		this.lookups.set(key, read);
		const forget = () => this.lookups.delete(key);
		read.then(forget, forget);
		return read;
	}

	/**
	 * A person looked up within the batch's room: without their properties
	 * (`PersonRef.over`) where they are past what a call has room for and the
	 * batch has none for them, which an event that only belongs to them never
	 * needed.
	 */
	private async looked(projectId: string, distinctId: string): Promise<PersonRef | null> {
		let allow = (await this.room(this.allow)) ? this.allow : 0;
		for (let asks = 1; ; asks++) {
			let person: PersonRef | null;
			try {
				person = await this.people.lookup(projectId, distinctId, allow);
			} catch (error) {
				this.release(allow, 0);
				throw error;
			}
			this.release(allow, person?.over === undefined ? (person?.bytes ?? 0) : 0);
			if (person?.over === undefined || person.later || asks >= PERSON_ASKS) return person;
			if (!(await this.room(person.over, true))) return person;
			allow = person.over;
		}
	}
}
