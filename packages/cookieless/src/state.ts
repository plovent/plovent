/**
 * Stateful mode's state: each visitor's sessions, and the identifies that
 * keep a visitor who logs in and out from colliding with themselves.
 *
 * PostHog's passes 2 to 4 of `doBatchInner` (MIT, (c) PostHog Inc.,
 * nodejs/src/ingestion/common/cookieless/cookieless-manager.ts at
 * d89edf9d5652f76d0145c9362afcd4e9e8a8502a), which keep both in Redis,
 * done here in one call to the Durable Object that holds the visitor's day
 * (`object.ts`), and without their address or user agent: each visitor is
 * their base hash, and a session is keyed by the base hash and `n`, where
 * PostHog keys it by the final hash, which is the same visitor and `n` hashed.
 *
 * Two differences:
 * - **Identifies are counted by when they happened**, where PostHog's counts
 *   them as they arrive. posthog-js sends `$identify` at once and the rest
 *   in batches, so an event captured before the identify and sent after it
 *   (a flag read on the page, an experiment's exposure) was counted the next
 *   anonymous visitor's, under an id `/flags` had not evaluated it for.
 *   Each identify is kept with its time, and an event is after it when the
 *   device's own clock says so: two events of one page can be a millisecond
 *   apart, closer than the skew correction of two requests can tell. Where
 *   either sent no time of the device's, by the server's corrected time.
 * - **A session's last activity only moves forward.** PostHog's takes each
 *   event's time, so an event that arrives late, sent again, can move it
 *   back and end a session that had not been idle.
 */

import { uuidv7 } from "./hash.ts";

/** A session ends after this long without an event: PostHog's 30 minutes. */
export const SESSION_INACTIVITY_MS = 30 * 60_000;

/** One cookieless event as the state sees it: never the address or the user agent. */
export interface Tracked {
	/** The visitor's base hash for the day, in base64: whose identifies and sessions these are. */
	base: string;
	/**
	 * `identify` for an `$identify`; `anonymous` for an event under the
	 * sentinel, before any identify; `identified` for one under the id a
	 * visitor was identified with.
	 */
	kind: "identify" | "anonymous" | "identified";
	/** The event's uuid: an identify sent twice is counted once. */
	uuid: string;
	/** The event's time, epoch ms, its clock corrected: the server's. */
	timestamp: number;
	/**
	 * The event's time as the device sent it, epoch ms, uncorrected: what
	 * orders it against an identify from the same device. Null or absent
	 * where it sent none.
	 */
	clock?: number | null | undefined;
}

/** An identify as the state keeps it: its uuid and when it happened. */
export interface Identify {
	uuid: string;
	/** Its time, the server's (`Tracked.timestamp`); null for one kept before times were, counted before every event. */
	at: number | null;
	/** Its time by the device's clock (`Tracked.clock`); null where it sent none. */
	clock: number | null;
}

/** What the state says of an event: its `n`, which the final hash takes, and its session. */
export interface Track {
	n: number;
	session: string;
}

export interface Session {
	session: string;
	/** Epoch ms. */
	last: number;
}

/** Where the state is kept: a Durable Object's SQLite (`object.ts`), or memory (`memory.ts`). */
export interface StateStorage {
	/** The identifies kept for each of these visitors. */
	identifies(bases: readonly string[]): Map<string, Identify[]>;
	/** The sessions kept for each of these visitors, by `sessionKey`. */
	sessions(bases: readonly string[]): Map<string, Session>;
	/** New identifies, and sessions made or moved on. */
	write(
		identifies: ReadonlyArray<{ base: string } & Identify>,
		sessions: ReadonlyArray<{ base: string; n: number } & Session>,
	): void;
}

export const sessionKey = (base: string, n: number) => `${base}\u0000${n}`;

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7/iu;

/**
 * Whether an identify happened before an event: by the device's clock where
 * both carry one, else by the server's time; an identify kept without a
 * time, always. In the same millisecond, which a page's flag read and its
 * identify often share: in one batch, by its order, which is the order a
 * client captured them in; else by their UUIDv7s, which posthog-js makes in
 * order within a millisecond; else the identify, kept first, before.
 * `arrived` is the identify's place in the batch, -1 for one kept before it.
 */
function happenedBefore(
	identify: Identify,
	arrived: number,
	event: Tracked,
	index: number,
): boolean {
	if (identify.at === null) return true;
	const device = identify.clock !== null && typeof event.clock === "number";
	const its = device ? (identify.clock as number) : identify.at;
	const theirs = device ? (event.clock as number) : event.timestamp;
	if (its !== theirs) return its < theirs;
	if (arrived >= 0) return arrived < index;
	if (UUID_V7.test(identify.uuid) && UUID_V7.test(event.uuid)) {
		return identify.uuid.toLowerCase() < event.uuid.toLowerCase();
	}
	return true;
}

/**
 * Each event's `n` and session, in order:
 * - **`n`** is how many identifies came before, by when they happened, the
 *   batch's own among them wherever they are in it: for an `$identify`,
 *   the others, itself not counted twice; for an event under the sentinel,
 *   all of them, so a visitor who logged out is someone new; for an event
 *   under an identified id, all but the one that identified them. PostHog's
 *   passes count the same by arrival (the header says why not here).
 * - **A session** is kept a visitor and `n`, and a new one is made when
 *   there is none or the last event was more than 30 minutes before: a
 *   UUIDv7 of the event's time.
 */
export function track(
	storage: StateStorage,
	events: readonly Tracked[],
	random: (bytes: Uint8Array) => Uint8Array = (bytes) => crypto.getRandomValues(bytes),
	inactivityMs = SESSION_INACTIVITY_MS,
): Track[] {
	const bases = [...new Set(events.map((event) => event.base))];
	const identifies = storage.identifies(bases);
	const sessions = storage.sessions(bases);
	const newIdentifies: Array<{ base: string } & Identify> = [];
	// Each identify's place in the batch; one kept before it is absent.
	const arrived = new Map<Identify, number>();
	for (const [index, event] of events.entries()) {
		if (event.kind !== "identify") continue;
		let seen = identifies.get(event.base);
		if (!seen) {
			seen = [];
			identifies.set(event.base, seen);
		}
		if (seen.some((identify) => identify.uuid === event.uuid)) continue;
		const identify: Identify = {
			uuid: event.uuid,
			at: event.timestamp,
			clock: typeof event.clock === "number" ? event.clock : null,
		};
		seen.push(identify);
		arrived.set(identify, index);
		newIdentifies.push({ base: event.base, ...identify });
	}
	const moved = new Map<string, { base: string; n: number } & Session>();
	const tracked: Track[] = [];
	for (const [index, event] of events.entries()) {
		let before = 0;
		for (const identify of identifies.get(event.base) ?? []) {
			if (event.kind === "identify" && identify.uuid === event.uuid) continue;
			if (happenedBefore(identify, arrived.get(identify) ?? -1, event, index)) before++;
		}
		const n = event.kind === "identified" ? Math.max(0, before - 1) : before;
		const key = sessionKey(event.base, n);
		const kept = sessions.get(key);
		let session: Session;
		if (!kept || event.timestamp - kept.last > inactivityMs) {
			session = {
				session: uuidv7(event.timestamp, random(new Uint8Array(10))),
				last: event.timestamp,
			};
		} else {
			session = { session: kept.session, last: Math.max(kept.last, event.timestamp) };
		}
		sessions.set(key, session);
		moved.set(key, { base: event.base, n, ...session });
		tracked.push({ n, session: session.session });
	}
	storage.write(newIdentifies, [...moved.values()]);
	return tracked;
}
