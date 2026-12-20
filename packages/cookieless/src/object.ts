/**
 * CookielessDO — cookieless mode's salts and stateful mode's state, on
 * Durable Object SQLite, where PostHog keeps them in Redis (API.md §5.46).
 *
 * Two kinds of object, by name:
 * - **`salts`**, the deployment's one: 128 random bits a calendar day, made
 *   when the day's first cookieless event needs them and deleted, by alarm,
 *   when the day's window closes (`saltWindow`): 72 hours after the day has
 *   ended everywhere. Each is kept with the scheme it was made under
 *   (`HashScheme`), which every hash of its day reads the address and user
 *   agent by. Every isolate asks it once a day and keeps the answer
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
 * days, which only the account's owner can restore.
 */

import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import { inParts, objectSql } from "@plovent/schema";
import { isCalendarDateValid, saltWindow } from "./hash.ts";
import { CURRENT_SCHEME, schemeOf } from "./identity.ts";
import type { CookielessStore, DaySalt } from "./step.ts";
import {
	type Identify,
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

/**
 * A salt's `scheme` is null for a salt made before schemes were kept, which
 * is PostHog's (`schemeOf`).
 */
const SALTS_SCHEMA = `
	CREATE TABLE IF NOT EXISTS salts (
		day    TEXT    PRIMARY KEY,
		salt   BLOB    NOT NULL,
		until  INTEGER NOT NULL,
		scheme INTEGER
	);
`;

/**
 * Added with schemes: `CREATE TABLE IF NOT EXISTS` does not add it to a
 * table made before, whose salts it leaves null, PostHog's, as they were used.
 */
const SCHEME_COLUMN = "ALTER TABLE salts ADD COLUMN scheme INTEGER";

const CARRY_SCHEMA = `
	CREATE TABLE IF NOT EXISTS carry_key (
		one INTEGER PRIMARY KEY CHECK (one = 1),
		key BLOB    NOT NULL
	);
`;

/**
 * An identify's `at` and `clock` are its times (`Identify`): `at` null only
 * for one kept before times were, which every event counts as before it.
 */
const STATE_SCHEMA = `
	CREATE TABLE IF NOT EXISTS identifies (
		base  TEXT    NOT NULL,
		uuid  TEXT    NOT NULL,
		at    INTEGER,
		clock INTEGER,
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

/**
 * Added with identifies' times: a visitor-day's object made before keeps
 * its identifies, their times null, each counted before every event, as
 * counting by arrival counted it for an event after; it goes with its day.
 */
const IDENTIFY_TIME_COLUMNS = [
	"ALTER TABLE identifies ADD COLUMN at INTEGER",
	"ALTER TABLE identifies ADD COLUMN clock INTEGER",
];

export class CookielessDO extends DurableObject {
	/** Whether this instance has made or brought up to date the `salts` table. */
	private saltsReady = false;

	/** Whether this instance has given an `identifies` table made before its times. */
	private identifiesReady = false;

	private sql(): SqlStorage {
		return objectSql(this.ctx.storage.sql, this.env);
	}

	/** The `salts` table, made or given its `scheme` column, once an instance. */
	private saltsTable(): SqlStorage {
		const sql = this.sql();
		if (this.saltsReady) return sql;
		sql.exec(SALTS_SCHEMA);
		const columns = sql
			.exec<{ name: string }>("PRAGMA table_info(salts)")
			.toArray()
			.map((column) => column.name);
		if (!columns.includes("scheme")) sql.exec(SCHEME_COLUMN);
		this.saltsReady = true;
		return sql;
	}

	private hasTable(name: string): boolean {
		return (
			this.sql()
				.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name)
				.toArray().length > 0
		);
	}

	/**
	 * The day's salt and its scheme, made on first use under the current
	 * scheme; null for a day whose salt may not be used at `now`, for which
	 * none is ever made. Everything before the alarm is synchronous, so two
	 * first events of a day cannot make two salts.
	 */
	async salt(day: string, now: number): Promise<DaySalt | null> {
		const window = saltWindow(day);
		if (!window || !isCalendarDateValid(day, now)) return null;
		const sql = this.saltsTable();
		const kept = sql
			.exec<{ salt: ArrayBuffer; scheme: number | null }>(
				"SELECT salt, scheme FROM salts WHERE day = ?",
				day,
			)
			.toArray()[0];
		if (kept) return { salt: new Uint8Array(kept.salt), scheme: schemeOf(kept.scheme) };
		const salt = crypto.getRandomValues(new Uint8Array(16));
		sql.exec(
			"INSERT INTO salts (day, salt, until, scheme) VALUES (?, ?, ?, ?)",
			day,
			salt.buffer,
			window.until,
			CURRENT_SCHEME,
		);
		const alarm = await this.ctx.storage.getAlarm();
		if (alarm === null || alarm > window.until) await this.ctx.storage.setAlarm(window.until);
		return { salt, scheme: CURRENT_SCHEME };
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
		this.identifiesTable();
		const tracked = track(new SqlStateStorage(this.sql()), events);
		// The state goes with the day's salt.
		if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(window.until);
		return tracked;
	}

	/** An `identifies` table made before its times given them, once an instance. */
	private identifiesTable(): void {
		if (this.identifiesReady) return;
		if (this.hasTable("identifies")) {
			const sql = this.sql();
			const columns = sql
				.exec<{ name: string }>("PRAGMA table_info(identifies)")
				.toArray()
				.map((column) => column.name);
			if (!columns.includes("at")) for (const add of IDENTIFY_TIME_COLUMNS) sql.exec(add);
		}
		this.identifiesReady = true;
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
			// The table goes with the rest: the next salt makes it again.
			this.saltsReady = false;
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

	// Safe to run twice, so the runtime's automatic retries may run them again where it cannot
	// tell a call arrived: reads, the salt and carry key (made once, the same answered after),
	// and the sweep. Not `track`: its first run's identifies move an anonymous event's count.
	static {
		/* oxlint-disable typescript/unbound-method -- retryable() is given the methods themselves and calls none of them */
		retryable(
			this.prototype.salt,
			this.prototype.carryKey,
			this.prototype.count,
			this.prototype.sweep,
			this.prototype.days,
		);
		/* oxlint-enable typescript/unbound-method */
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

	identifies(bases: readonly string[]): Map<string, Identify[]> {
		const found = new Map<string, Identify[]>();
		if (!this.ready()) return found;
		for (const part of inParts(bases)) {
			const rows = this.sql
				.exec<{ base: string; uuid: string; at: number | null; clock: number | null }>(
					`SELECT base, uuid, at, clock FROM identifies WHERE base IN (${part.map(() => "?").join(", ")})`,
					...part,
				)
				.toArray();
			for (const { base, uuid, at, clock } of rows) {
				const identifies = found.get(base) ?? [];
				identifies.push({ uuid, at, clock });
				found.set(base, identifies);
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
		identifies: ReadonlyArray<{ base: string } & Identify>,
		sessions: ReadonlyArray<{ base: string; n: number } & Session>,
	): void {
		if (identifies.length === 0 && sessions.length === 0) return;
		this.sql.exec(STATE_SCHEMA);
		for (const { base, uuid, at, clock } of identifies) {
			this.sql.exec(
				"INSERT OR IGNORE INTO identifies (base, uuid, at, clock) VALUES (?, ?, ?, ?)",
				base,
				uuid,
				at,
				clock,
			);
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

/**
 * Salts kept in this isolate, a day each, and the carry key: kept once
 * answered, never while asked, as an ask its request left unfinished would
 * never finish for the requests waiting on it.
 */
const kept = new Map<string, DaySalt>();
let carried: Uint8Array | undefined;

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
			const answer = await namespace.getByName(SALTS_OBJECT).salt(day, now);
			if (!answer) return null;
			const asked: DaySalt = {
				salt: new Uint8Array(answer.salt),
				scheme: schemeOf(answer.scheme),
			};
			kept.set(day, asked);
			return asked;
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
		async carryKey() {
			carried ??= new Uint8Array(await namespace.getByName(CARRY_OBJECT).carryKey());
			return carried;
		},
	};
}

/** Forgets this isolate's salts and carry key: for tests. */
export function forgetKeptSalts(): void {
	kept.clear();
	carried = undefined;
}
