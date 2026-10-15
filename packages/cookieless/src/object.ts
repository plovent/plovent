/**
 * CookielessDO — cookieless mode's salts and stateful mode's state, on
 * Durable Object SQLite, where PostHog keeps them in Redis (API.md §5.46).
 *
 * Two kinds of object, by name:
 * - **`salts`**, the deployment's one: 128 random bits a calendar day, made
 *   when the day's first cookieless event needs them and deleted, by alarm,
 *   when the day's window closes (`saltWindow`): 72 hours after the day has
 *   ended everywhere. Every isolate asks it once a day and keeps the answer
 *   (`objectCookielessStore`), so it is asked about as often as there are
 *   isolates, not events.
 * - **`carry`**, the deployment's carry key: 32 random bytes made once,
 *   which seal a cookieless visit carried over when its visitor says yes
 *   (`carry.ts`). Never deleted: a sealed visit opens for as long as it is kept.
 * - **`state:<project>:<day>:<shard>`**: a project's visitors on a day,
 *   spread over `STATE_SHARDS` objects by their base hash — their sessions
 *   and identifies (`state.ts`), never their address or user agent. Each
 *   deletes itself whole, by alarm, when its day's salt goes: no event can
 *   be hashed with that salt after, so nothing can reach the state either.
 *
 * Deleted means gone from the object at once. Like everything an object
 * keeps, it stays in the object's point-in-time recovery for Cloudflare's 30
 * days, which only the account's owner can restore (research/dpa-erasure.md).
 */

import { DurableObject } from "cloudflare:workers";
import { inParts, objectSql } from "@plovent/schema";
import { isCalendarDateValid, saltWindow } from "./hash.ts";
import type { CookielessStore } from "./step.ts";
import {
	type Session,
	type StateStorage,
	sessionKey,
	type Track,
	type Tracked,
	track,
} from "./state.ts";

/** The deployment's salts' object. */
export const SALTS_OBJECT = "salts";

/**
 * The deployment's carry key's object (`carry.ts`): one key, made once, never
 * deleted, and no alarm, so the salts' sweep never reaches it.
 */
export const CARRY_OBJECT = "carry";

/** How many objects a project's visitors are spread over each day, by their base hash. */
export const STATE_SHARDS = 16;

/** The object a visitor's day is kept in. */
export function stateObjectName(project: string, day: string, shard: number): string {
	return `state:${project}:${day}:${shard}`;
}

/** Which of a day's objects a visitor's base hash, in base64, belongs to. */
export function shardOf(base: string): number {
	let sum = 0;
	for (let i = 0; i < 4 && i < base.length; i++) sum = (sum * 31 + base.charCodeAt(i)) >>> 0;
	return sum % STATE_SHARDS;
}

const SALTS_SCHEMA = `
	CREATE TABLE IF NOT EXISTS salts (
		day   TEXT    PRIMARY KEY,
		salt  BLOB    NOT NULL,
		until INTEGER NOT NULL
	);
`;

const CARRY_SCHEMA = `
	CREATE TABLE IF NOT EXISTS carry_key (
		one INTEGER PRIMARY KEY CHECK (one = 1),
		key BLOB    NOT NULL
	);
`;

const STATE_SCHEMA = `
	CREATE TABLE IF NOT EXISTS identifies (
		base TEXT NOT NULL,
		uuid TEXT NOT NULL,
		PRIMARY KEY (base, uuid)
	);
	CREATE TABLE IF NOT EXISTS sessions (
		base       TEXT    NOT NULL,
		n          INTEGER NOT NULL,
		session_id TEXT    NOT NULL,
		last       INTEGER NOT NULL,
		PRIMARY KEY (base, n)
	);
`;

export class CookielessDO extends DurableObject {
	private sql(): SqlStorage {
		return objectSql(this.ctx.storage.sql, this.env);
	}

	private hasTable(name: string): boolean {
		return (
			this.sql()
				.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name)
				.toArray().length > 0
		);
	}

	/**
	 * The day's salt, made on first use; null for a day whose salt may not be
	 * used at `now`, for which none is ever made. Everything before the alarm
	 * is synchronous, so two first events of a day cannot make two salts.
	 */
	async salt(day: string, now: number): Promise<Uint8Array | null> {
		const window = saltWindow(day);
		if (!window || !isCalendarDateValid(day, now)) return null;
		const sql = this.sql();
		sql.exec(SALTS_SCHEMA);
		const kept = sql
			.exec<{ salt: ArrayBuffer }>("SELECT salt FROM salts WHERE day = ?", day)
			.toArray()[0];
		if (kept) return new Uint8Array(kept.salt);
		const salt = crypto.getRandomValues(new Uint8Array(16));
		sql.exec(
			"INSERT INTO salts (day, salt, until) VALUES (?, ?, ?)",
			day,
			salt.buffer,
			window.until,
		);
		const alarm = await this.ctx.storage.getAlarm();
		if (alarm === null || alarm > window.until) await this.ctx.storage.setAlarm(window.until);
		return salt;
	}

	/** The deployment's carry key, made on first use (`CARRY_OBJECT`); synchronous, so it is made once. */
	carryKey(): Uint8Array {
		const sql = this.sql();
		sql.exec(CARRY_SCHEMA);
		const kept = sql.exec<{ key: ArrayBuffer }>("SELECT key FROM carry_key").toArray()[0];
		if (kept) return new Uint8Array(kept.key);
		const key = crypto.getRandomValues(new Uint8Array(32));
		sql.exec("INSERT INTO carry_key (one, key) VALUES (1, ?)", key.buffer);
		return key;
	}

	/** Stateful mode's sessions and identifies for a batch of the day's visitors (`state.ts`). */
	async track(day: string, events: readonly Tracked[]): Promise<Track[]> {
		const window = saltWindow(day);
		if (!window) throw new Error(`no day ${JSON.stringify(day)} to keep state for`);
		const tracked = track(new SqlStateStorage(this.sql()), events);
		// The state goes with the day's salt.
		if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(window.until);
		return tracked;
	}

	/** How many identifies a visitor's base hash has, for `/flags`: read, never written. */
	count(base: string): number {
		if (!this.hasTable("identifies")) return 0;
		return this.sql()
			.exec<{ count: number }>("SELECT COUNT(*) AS count FROM identifies WHERE base = ?", base)
			.one().count;
	}

	/**
	 * The salts whose day's window has closed, deleted, and the alarm moved
	 * to the next to close; the object emptied when none is left. Public, so
	 * a test can sweep at a time of its choosing.
	 */
	async sweep(now: number): Promise<void> {
		if (!this.hasTable("salts")) {
			// A visitor-day's state, its day over.
			await this.ctx.storage.deleteAll();
			return;
		}
		const sql = this.sql();
		sql.exec("DELETE FROM salts WHERE until <= ?", now);
		const next = sql
			.exec<{ next: number | null }>("SELECT MIN(until) AS next FROM salts")
			.one().next;
		if (next === null) {
			await this.ctx.storage.deleteAlarm();
			await this.ctx.storage.deleteAll();
			return;
		}
		await this.ctx.storage.setAlarm(next);
	}

	/** The days whose salts are kept, for tests and for looking. */
	days(): string[] {
		if (!this.hasTable("salts")) return [];
		return this.sql()
			.exec<{ day: string }>("SELECT day FROM salts ORDER BY day")
			.toArray()
			.map((row) => row.day);
	}

	override async alarm(): Promise<void> {
		await this.sweep(Date.now());
	}
}

/** A visitor-day object's state, on its SQLite. Its tables are made on the first write. */
class SqlStateStorage implements StateStorage {
	private readonly sql: SqlStorage;

	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	private ready(): boolean {
		return (
			this.sql
				.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
				.toArray().length > 0
		);
	}

	identifies(bases: readonly string[]): Map<string, Set<string>> {
		const found = new Map<string, Set<string>>();
		if (!this.ready()) return found;
		for (const part of inParts(bases)) {
			const rows = this.sql
				.exec<{ base: string; uuid: string }>(
					`SELECT base, uuid FROM identifies WHERE base IN (${part.map(() => "?").join(", ")})`,
					...part,
				)
				.toArray();
			for (const { base, uuid } of rows) {
				const uuids = found.get(base) ?? new Set<string>();
				uuids.add(uuid);
				found.set(base, uuids);
			}
		}
		return found;
	}

	sessions(bases: readonly string[]): Map<string, Session> {
		const found = new Map<string, Session>();
		if (!this.ready()) return found;
		for (const part of inParts(bases)) {
			const rows = this.sql
				.exec<{ base: string; n: number; session_id: string; last: number }>(
					`SELECT base, n, session_id, last FROM sessions WHERE base IN (${part.map(() => "?").join(", ")})`,
					...part,
				)
				.toArray();
			for (const row of rows) {
				found.set(sessionKey(row.base, row.n), { session: row.session_id, last: row.last });
			}
		}
		return found;
	}

	write(
		identifies: ReadonlyArray<{ base: string; uuid: string }>,
		sessions: ReadonlyArray<{ base: string; n: number } & Session>,
	): void {
		if (identifies.length === 0 && sessions.length === 0) return;
		this.sql.exec(STATE_SCHEMA);
		for (const { base, uuid } of identifies) {
			this.sql.exec("INSERT OR IGNORE INTO identifies (base, uuid) VALUES (?, ?)", base, uuid);
		}
		for (const { base, n, session, last } of sessions) {
			this.sql.exec(
				`INSERT INTO sessions (base, n, session_id, last) VALUES (?, ?, ?, ?)
				 ON CONFLICT (base, n) DO UPDATE SET session_id = excluded.session_id, last = excluded.last`,
				base,
				n,
				session,
				last,
			);
		}
	}
}

/** Salts kept in this isolate, a day each, and the asks for them in flight. */
const kept = new Map<string, Uint8Array>();
const asking = new Map<string, Promise<Uint8Array | null>>();
/** The carry key, asked of its object once an isolate. */
let carrying: Promise<Uint8Array> | undefined;

/**
 * The store over the deployment's `COOKIELESS` objects: each day's salt
 * asked of `salts` once an isolate, as PostHog keeps a salt in its process,
 * and dropped from the isolate when its day may not be used; and each
 * batch's state, one call an object it needs.
 */
export function objectCookielessStore(
	namespace: DurableObjectNamespace<CookielessDO>,
): CookielessStore {
	return {
		async salt(day, now) {
			for (const old of kept.keys()) {
				if (!isCalendarDateValid(old, now)) kept.delete(old);
			}
			if (!isCalendarDateValid(day, now)) return null;
			const salt = kept.get(day);
			if (salt) return salt;
			let pending = asking.get(day);
			if (!pending) {
				pending = namespace
					.getByName(SALTS_OBJECT)
					.salt(day, now)
					.then((answer) => {
						if (!answer) return null;
						const salt = new Uint8Array(answer);
						kept.set(day, salt);
						return salt;
					})
					.finally(() => asking.delete(day));
				asking.set(day, pending);
			}
			return pending;
		},
		async track(project, day, events) {
			const shards = new Map<number, number[]>();
			for (const [index, event] of events.entries()) {
				const shard = shardOf(event.base);
				const same = shards.get(shard);
				if (same) same.push(index);
				else shards.set(shard, [index]);
			}
			const tracked: Track[] = Array.from({ length: events.length });
			await Promise.all(
				[...shards].map(async ([shard, indexes]) => {
					const answers = await namespace.getByName(stateObjectName(project, day, shard)).track(
						day,
						indexes.map((index) => events[index] as Tracked),
					);
					for (const [k, index] of indexes.entries()) tracked[index] = answers[k] as Track;
				}),
			);
			return tracked;
		},
		async identifies(project, day, base) {
			return namespace.getByName(stateObjectName(project, day, shardOf(base))).count(base);
		},
		carryKey() {
			carrying ??= namespace
				.getByName(CARRY_OBJECT)
				.carryKey()
				.then((key) => new Uint8Array(key))
				.catch((error: unknown) => {
					carrying = undefined;
					throw error;
				});
			return carrying;
		},
	};
}

/** Forgets this isolate's salts and carry key: for tests. */
export function forgetKeptSalts(): void {
	kept.clear();
	asking.clear();
	carrying = undefined;
}
