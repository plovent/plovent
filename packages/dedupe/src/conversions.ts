/**
 * ConversionsDO: what `POST /v0/conversions` keeps of a project (API.md
 * §5.61), in objects of three kinds, each named by the project and never
 * shared with another's:
 *
 * - **`c:<project>:<shard>`, the conversions taken.** Each conversion is
 *   known by a hash of its project, event name and `event_id` (`conversionKey`)
 *   and kept 7 days from when it was taken, written down, so the same
 *   conversion sent again within the week, from a retry, a backfill run twice
 *   or a CRM's webhook sent again, is a duplicate however many requests apart
 *   and whoever it names. A project's are spread over `CONVERSION_SHARDS`
 *   objects by that hash: a key's object is always the same one, and SQLite
 *   finds a key by its primary key, so an object holds a week's conversions of
 *   any project (Cloudflare's 10 GB an object) and answers each request in
 *   one call. Today's capture dedupe (`object.ts`) is a visitor's and lasts
 *   ten minutes in memory; this one is the project's and lasts the week.
 *
 *   A conversion is claimed as its request arrives and taken or let go once
 *   ingest has answered for it, as `DedupeDO`'s are. A claim of one another
 *   request still holds is answered `busy` at once, never waited on: spread
 *   over objects by key, a batch and its copy claiming in opposite orders
 *   each waited on the other (`index.ts` says how that went for capture), so
 *   neither waits, each takes what it claimed first, and the other is asked
 *   to send again, when it is a duplicate. A claim never answered (its Worker
 *   ended first) lapses after `PENDING_MS`.
 * - **`m:<project>:<shard>`, the email match index**, where the project
 *   turned it on: a person's email, normalised and hashed as ad platforms
 *   hash it (SHA-256 of the trimmed, lower-cased address), then keyed with the
 *   project's own secret (`emailMatchKey`), against the distinct id that set
 *   it, so a conversion naming a hashed email reaches the person. The key is
 *   never the plain SHA-256: kept, that is an identifier any list of hashed
 *   emails joins; keyed per project with a key the deployment holds outside
 *   storage, it joins nothing but this project's own conversions. A row lasts
 *   `MATCH_KEEP_MS` from the last time the person's email was set, and goes
 *   with the person's erasure (`forget`).
 * - **`s:<project>`, the settings**: whether email matching is on, whether a
 *   signature is required, and the signing secrets, sealed by the deployment's
 *   key before they reach the object.
 *
 * What lapses is deleted by alarm, and an object left with nothing deletes
 * itself.
 */

import { DurableObject } from "cloudflare:workers";
import { objectSql } from "@plovent/schema";

/** How long a conversion taken is remembered: a week, as the plan's per-project dedupe asks. */
export const CONVERSION_KEEP_MS = 7 * 24 * 3_600_000;

/** A claim never answered (its Worker ended first) is let go after this. */
export const PENDING_MS = 30_000;

/** How long an email match lasts from when the person's email was last set: about 13 months. */
export const MATCH_KEEP_MS = 400 * 24 * 3_600_000;

/** Objects a project's conversions, and its email matches, are spread over. Changing it forgets a week. */
export const CONVERSION_SHARDS = 16;

/** Rows a statement names at once: Cloudflare's 100 bound parameters, less the clock. */
const CHUNK = 90;

/** Rows deleted an alarm, so one with a backlog never runs past its time. */
const DELETE_PAGE = 5_000;

export type ConversionVerdict = "new" | "copy" | "busy";

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS taken (key TEXT PRIMARY KEY, until INTEGER NOT NULL);
	CREATE INDEX IF NOT EXISTS taken_until ON taken (until);
	CREATE TABLE IF NOT EXISTS emails (
		key TEXT PRIMARY KEY,
		distinct_id TEXT NOT NULL,
		until INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS emails_until ON emails (until);
	CREATE INDEX IF NOT EXISTS emails_distinct ON emails (distinct_id);
	CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL);
`;

function chunks<T>(items: readonly T[], size = CHUNK): T[][] {
	const out: T[][] = [];
	for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
	return out;
}

const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ");

export class ConversionsDO extends DurableObject {
	/** Keys claimed and not yet answered, by when the claim lapses. */
	private readonly pending = new Map<string, number>();
	private ready = false;

	/** Each key new (now claimed by this request), a copy of one taken, or busy: claimed by another. */
	async claim(keys: readonly string[], now = Date.now()): Promise<ConversionVerdict[]> {
		this.schema();
		for (const [key, until] of this.pending) if (until <= now) this.pending.delete(key);
		const taken = this.takenOf(keys, now);
		const asked = new Set<string>();
		return keys.map((key) => {
			if (asked.has(key)) return "copy";
			asked.add(key);
			if (taken.has(key)) return "copy";
			if (this.pending.has(key)) return "busy";
			this.pending.set(key, now + PENDING_MS);
			return "new";
		});
	}

	/** The claims' answers: `taken` kept a week, `released` free to be sent again. */
	async settle(
		taken: readonly string[],
		released: readonly string[],
		now = Date.now(),
	): Promise<void> {
		this.schema();
		const sql = objectSql(this.ctx.storage.sql, this.env);
		const until = now + CONVERSION_KEEP_MS;
		const kept = taken.filter((key) => this.pending.delete(key));
		for (const part of chunks(kept, CHUNK / 2)) {
			sql.exec(
				`INSERT OR REPLACE INTO taken (key, until) VALUES ${part.map(() => "(?, ?)").join(", ")}`,
				...part.flatMap((key) => [key, until]),
			);
		}
		for (const key of released) this.pending.delete(key);
		if (kept.length > 0) await this.alarmBy(until);
	}

	/** Each email key's distinct id, where one is kept and has not lapsed; null where not. */
	async match(keys: readonly string[], now = Date.now()): Promise<(string | null)[]> {
		this.schema();
		const sql = objectSql(this.ctx.storage.sql, this.env);
		const found = new Map<string, string>();
		for (const part of chunks([...new Set(keys)])) {
			for (const row of sql
				.exec<{ key: string; distinct_id: string }>(
					`SELECT key, distinct_id FROM emails WHERE until > ? AND key IN (${marks(part.length)})`,
					now,
					...part,
				)
				.toArray()) {
				found.set(row.key, row.distinct_id);
			}
		}
		return keys.map((key) => found.get(key) ?? null);
	}

	/** Keeps each email key against the distinct id that set it last, `MATCH_KEEP_MS` from now. */
	async remember(
		entries: readonly { key: string; distinct_id: string }[],
		now = Date.now(),
	): Promise<void> {
		if (entries.length === 0) return;
		this.schema();
		const sql = objectSql(this.ctx.storage.sql, this.env);
		const until = now + MATCH_KEEP_MS;
		for (const part of chunks(entries, Math.floor(CHUNK / 3))) {
			sql.exec(
				`INSERT OR REPLACE INTO emails (key, distinct_id, until) VALUES ${part.map(() => "(?, ?, ?)").join(", ")}`,
				...part.flatMap((one) => [one.key, one.distinct_id, until]),
			);
		}
		await this.alarmBy(until);
	}

	/** Forgets every email key these distinct ids set: an erasure's (API.md §7.4). How many. */
	async forget(distinctIds: readonly string[]): Promise<number> {
		if (!this.hasTables()) return 0;
		const sql = objectSql(this.ctx.storage.sql, this.env);
		let removed = 0;
		for (const part of chunks([...new Set(distinctIds)])) {
			const cursor = sql.exec(
				`DELETE FROM emails WHERE distinct_id IN (${marks(part.length)})`,
				...part,
			);
			cursor.toArray();
			removed += cursor.rowsWritten;
		}
		return removed;
	}

	/** The settings as kept, JSON; null where none were. */
	async readSettings(): Promise<string | null> {
		if (!this.hasTables()) return null;
		const sql = objectSql(this.ctx.storage.sql, this.env);
		const rows = sql.exec<{ body: string }>("SELECT body FROM settings WHERE id = 1").toArray();
		return rows[0]?.body ?? null;
	}

	/**
	 * Keeps the settings, where they are still `expected` (null: none kept):
	 * two changes at once never lose one. Whether it was kept.
	 */
	async writeSettings(body: string, expected: string | null): Promise<boolean> {
		this.schema();
		if ((await this.readSettings()) !== expected) return false;
		const sql = objectSql(this.ctx.storage.sql, this.env);
		sql.exec("INSERT OR REPLACE INTO settings (id, body) VALUES (1, ?)", body);
		return true;
	}

	override async alarm(): Promise<void> {
		if (!this.hasTables()) return;
		const now = Date.now();
		const sql = objectSql(this.ctx.storage.sql, this.env);
		for (const table of ["taken", "emails"] as const) {
			sql.exec(
				`DELETE FROM ${table} WHERE key IN (SELECT key FROM ${table} WHERE until <= ? LIMIT ${DELETE_PAGE})`,
				now,
			);
		}
		const next = sql
			.exec<{ until: number | null }>(
				"SELECT min(until) AS until FROM (SELECT min(until) AS until FROM taken UNION ALL SELECT min(until) FROM emails)",
			)
			.one().until;
		if (next !== null) {
			await this.ctx.storage.setAlarm(Math.max(next, now + 1_000));
			return;
		}
		const settings = sql.exec("SELECT 1 FROM settings").toArray().length > 0;
		// Nothing left to remember: leave nothing behind.
		if (!settings) await this.ctx.storage.deleteAll();
	}

	private takenOf(keys: readonly string[], now: number): Set<string> {
		const sql = objectSql(this.ctx.storage.sql, this.env);
		const taken = new Set<string>();
		for (const part of chunks([...new Set(keys)])) {
			for (const row of sql
				.exec<{ key: string }>(
					`SELECT key FROM taken WHERE until > ? AND key IN (${marks(part.length)})`,
					now,
					...part,
				)
				.toArray()) {
				taken.add(row.key);
			}
		}
		return taken;
	}

	private async alarmBy(until: number): Promise<void> {
		const alarm = await this.ctx.storage.getAlarm();
		if (alarm === null || alarm > until) await this.ctx.storage.setAlarm(until);
	}

	private schema(): void {
		if (this.ready) return;
		objectSql(this.ctx.storage.sql, this.env).exec(SCHEMA);
		this.ready = true;
	}

	private hasTables(): boolean {
		if (this.ready) return true;
		const sql = objectSql(this.ctx.storage.sql, this.env);
		return (
			sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").toArray()
				.length > 0
		);
	}
}
