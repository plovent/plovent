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
 *   ended first) lapses after `PENDING_MS`. Claims are kept in memory, as
 *   `DedupeDO`'s are, not written: an object evicted or restarted between a
 *   claim and its answer (the ingest of one request, well under a second,
 *   while Cloudflare evicts an object only after seconds without a request)
 *   forgets it, and the same conversion sent at that moment by another
 *   request could be taken twice; what was taken is written, so a copy sent
 *   any time after is a duplicate. Decided: a write for every claim, to close
 *   that moment, costs more than the duplicate it might let through, which
 *   every ad platform dedupes again by the same key.
 * - **`m:<project>:<shard>`, the email match index**, where the project
 *   turned it on: a person's email, normalised and hashed as ad platforms
 *   hash it (SHA-256 of the trimmed, lower-cased address), then keyed with the
 *   project's own secret (`emailMatchKey`), against each person who set it
 *   and the distinct id they set it from last, so a conversion naming a
 *   hashed email reaches the person. An email more than one person set
 *   matches no one: a page's capture, sent with the public token, can set
 *   anyone's email on a person of its own making, and the last to set it
 *   winning would hand that person a victim's conversions. The key is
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
	CREATE TABLE IF NOT EXISTS email_people (
		key TEXT NOT NULL,
		person_id TEXT NOT NULL,
		distinct_id TEXT NOT NULL,
		until INTEGER NOT NULL,
		PRIMARY KEY (key, person_id)
	);
	CREATE INDEX IF NOT EXISTS email_people_until ON email_people (until);
	CREATE INDEX IF NOT EXISTS email_people_distinct ON email_people (distinct_id);
	CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL);
`;

/**
 * The index as it was first kept, one distinct id an email (`emails`), moved
 * into `email_people` once, each row its own person, as nothing said whose
 * person its distinct id was.
 */
const MIGRATION = `
	INSERT OR IGNORE INTO email_people (key, person_id, distinct_id, until)
		SELECT key, 'distinct:' || distinct_id, distinct_id, until FROM emails;
	DROP TABLE emails;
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

	/**
	 * Each email key's distinct id, where one person alone set it and it has
	 * not lapsed: the one they set it from last. Null where no one did, or
	 * more than one person did.
	 */
	async match(keys: readonly string[], now = Date.now()): Promise<(string | null)[]> {
		this.schema();
		const sql = objectSql(this.ctx.storage.sql, this.env);
		const found = new Map<string, string | null>();
		for (const part of chunks([...new Set(keys)])) {
			for (const row of sql
				.exec<{ key: string; distinct_id: string }>(
					`SELECT key, distinct_id FROM email_people WHERE until > ? AND key IN (${marks(part.length)})`,
					now,
					...part,
				)
				.toArray()) {
				// A second person's: the email is no one's to match.
				found.set(row.key, found.has(row.key) ? null : row.distinct_id);
			}
		}
		return keys.map((key) => found.get(key) ?? null);
	}

	/**
	 * Keeps each email key against the person who set it, with the distinct id
	 * they set it from (the latest of theirs), `MATCH_KEEP_MS` from now.
	 */
	async remember(
		entries: readonly { key: string; distinct_id: string; person_id: string }[],
		now = Date.now(),
	): Promise<void> {
		if (entries.length === 0) return;
		this.schema();
		const sql = objectSql(this.ctx.storage.sql, this.env);
		const until = now + MATCH_KEEP_MS;
		for (const part of chunks(entries, Math.floor(CHUNK / 4))) {
			sql.exec(
				`INSERT OR REPLACE INTO email_people (key, person_id, distinct_id, until) VALUES ${part.map(() => "(?, ?, ?, ?)").join(", ")}`,
				...part.flatMap((one) => [one.key, one.person_id, one.distinct_id, until]),
			);
		}
		await this.alarmBy(until);
	}

	/** Forgets every email key these distinct ids set: an erasure's (API.md §7.4). How many. */
	async forget(distinctIds: readonly string[]): Promise<number> {
		if (!this.hasTables()) return 0;
		this.schema();
		const sql = objectSql(this.ctx.storage.sql, this.env);
		let removed = 0;
		for (const part of chunks([...new Set(distinctIds)])) {
			const cursor = sql.exec(
				`DELETE FROM email_people WHERE distinct_id IN (${marks(part.length)})`,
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
		this.schema();
		for (const table of ["taken", "email_people"] as const) {
			sql.exec(
				`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE until <= ? LIMIT ${DELETE_PAGE})`,
				now,
			);
		}
		const next = sql
			.exec<{ until: number | null }>(
				"SELECT min(until) AS until FROM (SELECT min(until) AS until FROM taken UNION ALL SELECT min(until) FROM email_people)",
			)
			.one().until;
		if (next !== null) {
			await this.ctx.storage.setAlarm(Math.max(next, now + 1_000));
			return;
		}
		const settings = sql.exec("SELECT 1 FROM settings").toArray().length > 0;
		// Nothing left to remember: leave nothing behind, and make the tables again when next asked.
		if (!settings) {
			await this.ctx.storage.deleteAll();
			this.ready = false;
		}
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
		const sql = objectSql(this.ctx.storage.sql, this.env);
		sql.exec(SCHEMA);
		if (
			sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'emails'").toArray()
				.length > 0
		)
			sql.exec(MIGRATION);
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
