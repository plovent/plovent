/**
 * DedupeDO — the events one visitor sent lately, by their own ids, so the
 * same event sent again is dropped before ingest makes anything of it
 * (`objectDeduplicator`, `index.ts`).
 *
 * An event is claimed when its request arrives, and taken or let go when that
 * request's sink has answered. The same id claimed again:
 * - **taken**: a copy, dropped.
 * - **claimed, not yet answered** (a browser sends its batch again while the
 *   first send is still being stored): held until the first is answered, at
 *   most `HOLD_MS`, then a copy if it was taken and new if it was let go, so
 *   an event is neither stored twice nor lost. Held past that, it is new: a
 *   slow sink never costs an event, only, at worst, a copy.
 * - **let go**, or never seen: new, and claimed by this request.
 *
 * Kept in memory for `MEMORY_MS`, which covers a page closing, an SDK's
 * retries and a proxy's: an object that is only asked about recent events
 * stores nothing, and leaves nothing behind once Cloudflare evicts it. A
 * claim may ask for longer (`keepMs`), for an SDK that saves its queue and
 * sends it again after an app restarts, hours or days later: those ids are
 * also written down, one row a request, and the object deletes them, by
 * alarm, and then itself, once each has lapsed.
 *
 * Its memory is lost when Cloudflare evicts it, which an idle object is
 * within minutes. A copy that arrives after that is new: the daily job's
 * count of copies, and questions' `dedupe`, are what catch it.
 */

import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import { objectSql } from "@plovent/schema";

/** How long an event taken is remembered in memory. */
export const MEMORY_MS = 10 * 60_000;

/** The longest a claim waits for an earlier claim of the same event to be answered. */
export const HOLD_MS = 10_000;

/** A claim never answered (its Worker ended first) is let go after this. */
export const PENDING_MS = 30_000;

/** The most ids remembered in memory; the oldest are forgotten first. */
export const MAX_REMEMBERED = 100_000;

/** One event's claim: its id, and how long to remember it once taken. */
export interface Claim {
	key: string;
	/** Past `MEMORY_MS`, it is also written down. */
	keepMs: number;
}

/** `held`: still being stored by another request past the wait, asked with `late: "held"`. */
export type Verdict = "new" | "copy" | "held";

/** What a claim held past the wait becomes: new, or held, for a caller that will ask again. */
export type Late = "new" | "held";

interface Answered {
	promise: Promise<boolean>;
	resolve(taken: boolean): void;
}

type Entry =
	| { state: "pending"; until: number; keepMs: number; answered: Answered }
	| { state: "taken"; until: number };

const TAKEN_SCHEMA = `
	CREATE TABLE IF NOT EXISTS taken (
		until INTEGER NOT NULL,
		keys  TEXT    NOT NULL
	);
`;

function answered(): Answered {
	let resolve: (taken: boolean) => void = () => {};
	const promise = new Promise<boolean>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

export class DedupeDO extends DurableObject {
	/** By id, oldest first: a taken id is moved to the end when taken. */
	private readonly seen = new Map<string, Entry>();
	private loaded = false;

	/** Each event new or a copy, in the order claimed. A new one is claimed until `settle`. */
	async claim(
		claims: readonly Claim[],
		now = Date.now(),
		holdMs = HOLD_MS,
		late: Late = "new",
	): Promise<Verdict[]> {
		this.load(now);
		this.forget(now);
		// The same id twice in one batch: the second is a copy of the first,
		// which this request is about to answer for, so it is never waited on.
		const asked = new Set<string>();
		return Promise.all(
			claims.map((claim) => {
				if (asked.has(claim.key)) return Promise.resolve<Verdict>("copy");
				asked.add(claim.key);
				return this.claimOne(claim, now, holdMs, late);
			}),
		);
	}

	/** The claims' answers: `taken` stored (or refused for good), `released` not. */
	async settle(
		taken: readonly string[],
		released: readonly string[],
		now = Date.now(),
	): Promise<void> {
		const written: { key: string; until: number }[] = [];
		for (const key of taken) {
			const entry = this.seen.get(key);
			if (entry?.state !== "pending") continue;
			const until = now + Math.max(entry.keepMs, MEMORY_MS);
			this.seen.delete(key);
			this.seen.set(key, { state: "taken", until });
			if (entry.keepMs > MEMORY_MS) written.push({ key, until });
			entry.answered.resolve(true);
		}
		for (const key of released) {
			const entry = this.seen.get(key);
			if (entry?.state !== "pending") continue;
			this.seen.delete(key);
			entry.answered.resolve(false);
		}
		if (written.length > 0) await this.write(written, now);
	}

	override async alarm(): Promise<void> {
		const now = Date.now();
		const sql = objectSql(this.ctx.storage.sql, this.env);
		if (!this.hasTable()) return;
		sql.exec("DELETE FROM taken WHERE until <= ?", now);
		const next = sql.exec<{ until: number | null }>("SELECT min(until) AS until FROM taken").one();
		if (next.until === null) {
			// Nothing left to remember: leave nothing behind.
			await this.ctx.storage.deleteAll();
			return;
		}
		await this.ctx.storage.setAlarm(next.until);
	}

	private async claimOne(claim: Claim, now: number, holdMs: number, late: Late): Promise<Verdict> {
		const entry = this.seen.get(claim.key);
		if (entry?.state === "taken") return "copy";
		if (entry?.state === "pending") {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const waited = await Promise.race([
				entry.answered.promise,
				new Promise<"late">((done) => {
					timer = setTimeout(() => done("late"), Math.max(0, Math.min(holdMs, entry.until - now)));
				}),
			]);
			clearTimeout(timer);
			if (waited === true) return "copy";
			if (waited === "late") {
				if (Date.now() < entry.until) return late;
				// Never answered in its time (its Worker ended first): let go, so a held copy isn't held for good.
				if (this.seen.get(claim.key) === entry) {
					this.seen.delete(claim.key);
					entry.answered.resolve(false);
				}
			}
			// Let go: this request takes it on, unless another got there while it waited.
			return this.claimOne(claim, Date.now(), holdMs, late);
		}
		this.seen.set(claim.key, {
			state: "pending",
			until: now + PENDING_MS,
			keepMs: claim.keepMs,
			answered: answered(),
		});
		return "new";
	}

	/** Forgets what has lapsed, and the oldest past `MAX_REMEMBERED`. */
	private forget(now: number): void {
		for (const [key, entry] of this.seen) {
			if (this.seen.size <= MAX_REMEMBERED && entry.until > now) break;
			if (entry.state === "pending") entry.answered.resolve(false);
			this.seen.delete(key);
		}
	}

	/** What was written down before the object was last evicted, read once. */
	private load(now: number): void {
		if (this.loaded) return;
		this.loaded = true;
		if (!this.hasTable()) return;
		const sql = objectSql(this.ctx.storage.sql, this.env);
		const rows = sql
			.exec<{ until: number; keys: string }>("SELECT until, keys FROM taken WHERE until > ?", now)
			.toArray()
			.sort((a, b) => a.until - b.until);
		for (const row of rows) {
			for (const key of JSON.parse(row.keys) as string[]) {
				if (!this.seen.has(key)) this.seen.set(key, { state: "taken", until: row.until });
			}
		}
	}

	private hasTable(): boolean {
		const sql = objectSql(this.ctx.storage.sql, this.env);
		return (
			sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'taken'").toArray()
				.length > 0
		);
	}

	/** One row a request, each with the latest its ids are kept to: what an app's saved queue needs. */
	private async write(keys: readonly { key: string; until: number }[], now: number): Promise<void> {
		const sql = objectSql(this.ctx.storage.sql, this.env);
		sql.exec(TAKEN_SCHEMA);
		const until = Math.max(...keys.map((one) => one.until));
		sql.exec(
			"INSERT INTO taken (until, keys) VALUES (?, ?)",
			until,
			JSON.stringify(keys.map((one) => one.key)),
		);
		const alarm = await this.ctx.storage.getAlarm();
		if (alarm === null || alarm < now) await this.ctx.storage.setAlarm(until);
	}

	// Safe to run again where the runtime cannot tell a call arrived: `settle`
	// answers only claims still pending. Not `claim`: run twice, its second
	// would find its own first claim pending and wait on it.
	static {
		// oxlint-disable-next-line typescript/unbound-method -- retryable() is given the methods themselves and calls none of them
		retryable(this.prototype.settle);
	}
}
