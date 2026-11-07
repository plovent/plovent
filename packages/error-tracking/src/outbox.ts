/**
 * A shard's outbox, so an issue's notice is never lost (the urgent errors
 * path's G2). Each notice a link or a spike's judgment sets off is kept in
 * the transaction that judged it, which also set the cooldown or window that
 * keeps it from being said again: a notice whose send failed, whose answer
 * was lost or whose isolate ended would otherwise never be said at all.
 *
 * - **The Worker that linked sends it** at once, as before, and then says so
 *   (`noticesDone`), and so too for those the project's budget refused. One
 *   it could not send it gives back with the event it made (`noticesUnsent`),
 *   to be tried again with all it said.
 * - **The shard's alarm sends the rest**: what is still kept a minute after
 *   it was made, to the destinations' queue (`IssueNoticeMessage`), whose
 *   consumer hands it to the project's internal destinations as the Worker
 *   would have. One the Worker never gave back goes as the notice says it:
 *   without the exception's properties, which the shard never had, so a
 *   destination that filters on them does not hear it.
 * - **A notice's id is its event's uuid**, made to name its shard as an
 *   issue's id does, so the Worker's word finds it, and a destination that
 *   hears one twice (a send whose word was lost, then the alarm's) can tell.
 * - **Sent once its exception is stored**: the Worker sends a notice only
 *   once the sink took the exception that set it off (the urgent errors
 *   path's step 4). One whose exception the sink did not take it holds
 *   (`noticesHeld`), with the event it made, under that exception's id:
 *   the exception's retry, which its shard knows as seen and counts nothing
 *   of, is answered with it again, to be sent once stored. One whose
 *   exception can never be stored it lets go. A retry that never comes
 *   leaves it to the alarm, a minute on.
 * - **Tried again** half a minute on, doubling to an hour; still kept 24
 *   hours on, the deployment's health says so (`noticesWaiting`); after 7
 *   days, forgotten, and the Worker's log says how many.
 */

import {
	type LifecycleInternalEvent,
	type LifecycleNotice,
	lifecycleInternalEvent,
} from "./lifecycle.ts";

/** How long the Worker that linked has to say it sent a notice before its shard sends it. */
export const NOTICE_GRACE_MS = 60_000;
/** How long a notice may wait undelivered before the deployment's health says so. */
export const NOTICE_LATE_MS = 24 * 3_600_000;
/** How long one is kept at all. */
export const NOTICE_KEPT_MS = 7 * 24 * 3_600_000;
/** The most an alarm sends at once: the rest at its next. */
export const NOTICES_A_DRAIN = 50;

const FIRST_RETRY_MS = 30_000;
const LAST_RETRY_MS = 3_600_000;

/** When a notice tried `attempts` times is tried again, from `now`. */
export function retryAt(attempts: number, now: number): number {
	return now + Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, attempts - 1), LAST_RETRY_MS);
}

/** The destinations' queue's message a shard sends a notice in. */
export const ISSUE_NOTICE_MESSAGE = "issue_notice";

export interface IssueNoticeMessage {
	kind: typeof ISSUE_NOTICE_MESSAGE;
	project: string;
	event: LifecycleInternalEvent;
}

/** Whether a queue message is a shard's notice. */
export function isIssueNoticeMessage(body: unknown): body is IssueNoticeMessage {
	const message = body as Partial<IssueNoticeMessage> | null;
	return (
		message?.kind === ISSUE_NOTICE_MESSAGE &&
		typeof message.project === "string" &&
		typeof message.event?.uuid === "string"
	);
}

/** A kept notice: what it said, and the event the Worker made of it where it gave one back. */
export interface OutboxRow {
	id: string;
	notice: LifecycleNotice;
	event: LifecycleInternalEvent | null;
	/** The exception whose retry is answered with it, where the Worker held it for one. */
	held_for: string | null;
	at: number;
	attempts: number;
	next_at: number;
}

/** What is kept: none, or when the soonest is due and when the oldest was made. */
export type OutboxState = { waiting: number; next_at: number; oldest_at: number } | null;

export interface OutboxTables {
	/** Notices kept, each due at `nextAt`; one kept already is left as it is. */
	keep(notices: readonly LifecycleNotice[], nextAt: number): void;
	/** The notices due by `now`, soonest first, at most `limit`. */
	due(now: number, limit: number): OutboxRow[];
	forget(ids: readonly string[]): void;
	/** A kept notice tried again at `nextAt`, with the event the Worker made of it where given. */
	later(id: string, attempts: number, nextAt: number, event?: LifecycleInternalEvent): void;
	/** Kept notices held for their exceptions' retries, with the events made of them, due at `nextAt`. */
	hold(held: readonly HeldNotice[], nextAt: number): void;
	/** The events held for these exceptions, by exception, oldest first; due at `nextAt` again. */
	heldFor(exceptions: readonly string[], nextAt: number): Map<string, LifecycleInternalEvent[]>;
	state(): OutboxState;
	/** Those made before `before` forgotten: how many. */
	expire(before: number): number;
}

/** A notice the Worker held: the event it made, for the exception whose retry sends it. */
export interface HeldNotice {
	exception: string;
	event: LifecycleInternalEvent;
}

export const OUTBOX_SCHEMA = `
CREATE TABLE IF NOT EXISTS outbox (
	id TEXT PRIMARY KEY,
	notice TEXT NOT NULL,
	event TEXT,
	at INTEGER NOT NULL,
	attempts INTEGER NOT NULL,
	next_at INTEGER NOT NULL,
	held_for TEXT
);
CREATE INDEX IF NOT EXISTS outbox_next ON outbox (next_at);
`;

/** The outbox's tables made, the column outboxes made before it had gained. */
export function ensureOutbox(sql: SqlStorage): void {
	sql.exec(OUTBOX_SCHEMA);
	const columns = sql.exec<{ name: string }>("PRAGMA table_info(outbox)").toArray();
	if (!columns.some((column) => column.name === "held_for")) {
		sql.exec("ALTER TABLE outbox ADD COLUMN held_for TEXT");
	}
	sql.exec("CREATE INDEX IF NOT EXISTS outbox_held ON outbox (held_for)");
}

type Row = {
	id: string;
	notice: string;
	event: string | null;
	at: number;
	attempts: number;
	next_at: number;
	held_for: string | null;
};

export class SqlOutboxTables implements OutboxTables {
	private readonly sql: SqlStorage;
	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	keep(notices: readonly LifecycleNotice[], nextAt: number) {
		for (const notice of notices) {
			this.sql.exec(
				`INSERT INTO outbox (id, notice, event, at, attempts, next_at) VALUES (?, ?, NULL, ?, 0, ?)
				 ON CONFLICT (id) DO NOTHING`,
				notice.id,
				JSON.stringify(notice),
				notice.at,
				nextAt,
			);
		}
	}
	due(now: number, limit: number) {
		return this.sql
			.exec<Row>("SELECT * FROM outbox WHERE next_at <= ? ORDER BY next_at, id LIMIT ?", now, limit)
			.toArray()
			.map((row) => ({
				...row,
				notice: JSON.parse(row.notice) as LifecycleNotice,
				event: row.event === null ? null : (JSON.parse(row.event) as LifecycleInternalEvent),
			}));
	}
	forget(ids: readonly string[]) {
		for (const id of ids) this.sql.exec("DELETE FROM outbox WHERE id = ?", id);
	}
	later(id: string, attempts: number, nextAt: number, event?: LifecycleInternalEvent) {
		this.sql.exec(
			"UPDATE outbox SET attempts = ?, next_at = ?, event = COALESCE(?, event) WHERE id = ?",
			attempts,
			nextAt,
			event ? JSON.stringify(event) : null,
			id,
		);
	}
	hold(held: readonly HeldNotice[], nextAt: number) {
		for (const { exception, event } of held) {
			this.sql.exec(
				"UPDATE outbox SET event = ?, held_for = ?, next_at = ? WHERE id = ?",
				JSON.stringify(event),
				exception,
				nextAt,
				event.uuid,
			);
		}
	}
	heldFor(exceptions: readonly string[], nextAt: number) {
		const found = new Map<string, LifecycleInternalEvent[]>();
		for (const exception of new Set(exceptions)) {
			const rows = this.sql
				.exec<{ id: string; event: string | null }>(
					"SELECT id, event FROM outbox WHERE held_for = ? ORDER BY at, id",
					exception,
				)
				.toArray()
				.filter((row) => row.event !== null);
			if (rows.length === 0) continue;
			for (const row of rows) {
				this.sql.exec("UPDATE outbox SET next_at = ? WHERE id = ?", nextAt, row.id);
			}
			found.set(
				exception,
				rows.map((row) => JSON.parse(row.event as string) as LifecycleInternalEvent),
			);
		}
		return found;
	}
	state(): OutboxState {
		const row = this.sql
			.exec<{ waiting: number; next_at: number | null; oldest_at: number | null }>(
				"SELECT COUNT(*) AS waiting, MIN(next_at) AS next_at, MIN(at) AS oldest_at FROM outbox",
			)
			.toArray()[0];
		return row && row.waiting > 0
			? { waiting: row.waiting, next_at: row.next_at as number, oldest_at: row.oldest_at as number }
			: null;
	}
	expire(before: number) {
		return this.sql.exec("DELETE FROM outbox WHERE at < ?", before).rowsWritten;
	}
}

/** In memory, for tests that do not need workerd. */
export class MapOutboxTables implements OutboxTables {
	readonly rows = new Map<string, OutboxRow>();

	keep(notices: readonly LifecycleNotice[], nextAt: number) {
		for (const notice of notices) {
			if (this.rows.has(notice.id)) continue;
			this.rows.set(notice.id, {
				id: notice.id,
				notice: structuredClone(notice),
				event: null,
				held_for: null,
				at: notice.at,
				attempts: 0,
				next_at: nextAt,
			});
		}
	}
	due(now: number, limit: number) {
		return [...this.rows.values()]
			.filter((row) => row.next_at <= now)
			.sort((a, b) => a.next_at - b.next_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
			.slice(0, limit)
			.map((row) => structuredClone(row));
	}
	forget(ids: readonly string[]) {
		for (const id of ids) this.rows.delete(id);
	}
	later(id: string, attempts: number, nextAt: number, event?: LifecycleInternalEvent) {
		const row = this.rows.get(id);
		if (!row) return;
		this.rows.set(id, {
			...row,
			attempts,
			next_at: nextAt,
			event: event ? structuredClone(event) : row.event,
		});
	}
	hold(held: readonly HeldNotice[], nextAt: number) {
		for (const { exception, event } of held) {
			const row = this.rows.get(event.uuid);
			if (!row) continue;
			this.rows.set(event.uuid, {
				...row,
				event: structuredClone(event),
				held_for: exception,
				next_at: nextAt,
			});
		}
	}
	heldFor(exceptions: readonly string[], nextAt: number) {
		const found = new Map<string, LifecycleInternalEvent[]>();
		for (const exception of new Set(exceptions)) {
			const rows = [...this.rows.values()]
				.filter((row) => row.held_for === exception && row.event !== null)
				.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
			if (rows.length === 0) continue;
			for (const row of rows) row.next_at = nextAt;
			found.set(
				exception,
				rows.map((row) => structuredClone(row.event as LifecycleInternalEvent)),
			);
		}
		return found;
	}
	state(): OutboxState {
		const rows = [...this.rows.values()];
		if (rows.length === 0) return null;
		return {
			waiting: rows.length,
			next_at: Math.min(...rows.map((row) => row.next_at)),
			oldest_at: Math.min(...rows.map((row) => row.at)),
		};
	}
	expire(before: number) {
		let gone = 0;
		for (const [id, row] of this.rows) {
			if (row.at >= before) continue;
			this.rows.delete(id);
			gone++;
		}
		return gone;
	}
}

/**
 * The event a kept notice is sent as by its shard: the Worker's where it
 * gave it back, else the notice's own, which has no exception to say; each
 * marked `delivered_late`.
 */
export function lateEvent(row: Pick<OutboxRow, "notice" | "event">): LifecycleInternalEvent {
	if (row.event)
		return { ...row.event, properties: { ...row.event.properties, delivered_late: true } };
	const event = lifecycleInternalEvent(row.notice, { properties: {}, occurredAt: row.notice.at });
	const { exception_props: _none, ...properties } = event.properties;
	return {
		...event,
		properties: { ...properties, exception_props_lost: true, delivered_late: true },
	};
}

export interface Drained {
	sent: number;
	failed: number;
	expired: number;
	/** What is still kept. */
	left: OutboxState;
}

/**
 * The notices due by `now` sent, at most `NOTICES_A_DRAIN`: each sent one
 * forgotten, each that failed tried again later; those kept past
 * `NOTICE_KEPT_MS` forgotten first.
 */
export async function drainOutbox(
	outbox: OutboxTables,
	send: (event: LifecycleInternalEvent) => Promise<void>,
	now: number,
): Promise<Drained> {
	const expired = outbox.expire(now - NOTICE_KEPT_MS);
	if (expired > 0) {
		console.error("issue notices undelivered for 7 days forgotten", expired);
	}
	const rows = outbox.due(now, NOTICES_A_DRAIN);
	const results = await Promise.allSettled(rows.map((row) => send(lateEvent(row))));
	const sent: string[] = [];
	let failed = 0;
	for (const [k, result] of results.entries()) {
		const row = rows[k] as OutboxRow;
		if (result.status === "fulfilled") {
			sent.push(row.id);
			continue;
		}
		failed++;
		outbox.later(row.id, row.attempts + 1, retryAt(row.attempts + 1, now));
	}
	outbox.forget(sent);
	if (failed > 0) {
		console.error(
			"issue notices not sent by their shard; tried again later",
			failed,
			results.find((result) => result.status === "rejected")?.reason,
		);
	}
	return { sent: sent.length, failed, expired, left: outbox.state() };
}
