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
 * One difference: a session's last activity only moves forward. PostHog's
 * takes each event's time, so an event that arrives late, sent again, can
 * move it back and end a session that had not been idle.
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
	/** The event's time, epoch ms. */
	timestamp: number;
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
	/** The identifies' uuids kept for each of these visitors. */
	identifies(bases: readonly string[]): Map<string, Set<string>>;
	/** The sessions kept for each of these visitors, by `sessionKey`. */
	sessions(bases: readonly string[]): Map<string, Session>;
	/** New identifies, and sessions made or moved on. */
	write(
		identifies: ReadonlyArray<{ base: string; uuid: string }>,
		sessions: ReadonlyArray<{ base: string; n: number } & Session>,
	): void;
}

export const sessionKey = (base: string, n: number) => `${base}\u0000${n}`;

/**
 * Each event's `n` and session, in order, as PostHog's passes compute them:
 * - **`n`** is how many identifies came before: for an `$identify`, the
 *   others kept, itself not counted twice; for an event under the sentinel,
 *   all of them, so a visitor who logged out is someone new; for an event
 *   under an identified id, all but the one that identified them.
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
	const newIdentifies: Array<{ base: string; uuid: string }> = [];
	const moved = new Map<string, { base: string; n: number } & Session>();
	const tracked: Track[] = [];
	for (const event of events) {
		let seen = identifies.get(event.base);
		if (!seen) {
			seen = new Set();
			identifies.set(event.base, seen);
		}
		let n: number;
		if (event.kind === "identify") {
			n = seen.size - (seen.has(event.uuid) ? 1 : 0);
			if (!seen.has(event.uuid)) {
				seen.add(event.uuid);
				newIdentifies.push({ base: event.base, uuid: event.uuid });
			}
		} else if (event.kind === "anonymous") {
			n = seen.size;
		} else {
			n = seen.size - 1;
		}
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
