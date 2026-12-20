/**
 * Cookieless salts and state in memory: for tests, and for a host with no
 * Durable Objects. The same rules as the object (`object.ts`): a salt is
 * made for a day only while it may be used, under the current scheme, and
 * is gone once it may not.
 */

import { isCalendarDateValid } from "./hash.ts";
import { CURRENT_SCHEME } from "./identity.ts";
import {
	type Identify,
	type Session,
	type StateStorage,
	sessionKey,
	type Track,
	type Tracked,
	track,
} from "./state.ts";
import type { CookielessStore, DaySalt } from "./step.ts";

/** A visitor-day's state in memory. */
export class MemoryStateStorage implements StateStorage {
	readonly kept = new Map<string, Identify[]>();
	readonly sessionsKept = new Map<string, Session>();

	identifies(bases: readonly string[]): Map<string, Identify[]> {
		const found = new Map<string, Identify[]>();
		for (const base of bases) {
			const identifies = this.kept.get(base);
			if (identifies)
				found.set(
					base,
					identifies.map((identify) => ({ ...identify })),
				);
		}
		return found;
	}

	sessions(bases: readonly string[]): Map<string, Session> {
		const wanted = new Set(bases);
		const found = new Map<string, Session>();
		for (const [key, session] of this.sessionsKept) {
			if (wanted.has(key.slice(0, key.indexOf("\u0000")))) found.set(key, { ...session });
		}
		return found;
	}

	write(
		identifies: ReadonlyArray<{ base: string } & Identify>,
		sessions: ReadonlyArray<{ base: string; n: number } & Session>,
	): void {
		for (const { base, ...identify } of identifies) {
			const kept = this.kept.get(base) ?? [];
			if (!kept.some((had) => had.uuid === identify.uuid)) kept.push(identify);
			this.kept.set(base, kept);
		}
		for (const { base, n, session, last } of sessions) {
			this.sessionsKept.set(sessionKey(base, n), { session, last });
		}
	}
}

/** Salts and every visitor-day's state, in memory. */
export class MemoryCookielessStore implements CookielessStore {
	/** Each day's salt and its scheme: a test sets one to stand for a salt made before. */
	readonly salts = new Map<string, DaySalt>();
	readonly states = new Map<string, MemoryStateStorage>();
	/** Calls to `track`, for tests that count round trips. */
	tracks = 0;
	private readonly key = crypto.getRandomValues(new Uint8Array(32));

	async carryKey(): Promise<Uint8Array> {
		return this.key;
	}

	async salt(day: string, now: number): Promise<DaySalt | null> {
		for (const kept of this.salts.keys()) {
			if (!isCalendarDateValid(kept, now)) this.salts.delete(kept);
		}
		if (!isCalendarDateValid(day, now)) return null;
		let salt = this.salts.get(day);
		if (!salt) {
			salt = { salt: crypto.getRandomValues(new Uint8Array(16)), scheme: CURRENT_SCHEME };
			this.salts.set(day, salt);
		}
		return salt;
	}

	async track(project: string, day: string, events: readonly Tracked[]): Promise<Track[]> {
		this.tracks++;
		const name = `${project}\u0000${day}`;
		let state = this.states.get(name);
		if (!state) {
			state = new MemoryStateStorage();
			this.states.set(name, state);
		}
		return track(state, events);
	}

	async identifies(project: string, day: string, base: string): Promise<number> {
		return this.states.get(`${project}\u0000${day}`)?.kept.get(base)?.length ?? 0;
	}
}
