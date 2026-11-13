/**
 * RollupDO — the watermark, and the lock that keeps one runner at a time.
 *
 * A Durable Object rather than KV for one reason: the job is a
 * read-modify-write of a single number, and two runs overlapping would roll
 * the same slice twice. A Durable Object is single-threaded, so `claim` and
 * `advance` cannot interleave; KV is eventually consistent and would let them.
 *
 * It holds one row for the job: a watermark and, while a run is in flight, who
 * holds it and until when. And it holds what reconciliation found — how far it
 * has checked, and every hour of arrivals where the rollup and the events
 * table disagreed — which the query route asks before letting the rollup
 * answer. See `reconcile.ts`. And the late index, which the query route asks
 * where a window's late events arrived, and which this walks itself every
 * five minutes, on an alarm: see `late.ts`.
 */

import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import { inParts, objectSql } from "@plovent/schema";
import type { RollupCursor } from "./job.ts";
import { type CountsState, type CountsStore, countsCoverageOf } from "./counts.ts";
import { type FirstsState, type FirstsStore, firstsCoverageOf } from "./firsts.ts";
import { type RevenueState, type RevenueStore, revenueCoverageOf } from "./revenue.ts";
import {
	ANY_DAY,
	type LateCell,
	type LateHoursAsk,
	type QueryEngine,
	R2SqlEngine,
	rangesOf,
	readRanges,
} from "@plovent/query";
import {
	indexLate,
	LATE_EVERY_MS,
	type LateRange,
	type LateState,
	type LateStore,
} from "./late.ts";
import {
	type Coverage,
	coverageOf,
	type Mend,
	type Mismatch,
	type ReconcileState,
	type ReconcileStore,
	UNREADABLE,
} from "./reconcile.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** How far `__ingest_ts` may trail `ingested_at`: as `late.ts` has it. */
const SKEW_MS = 5 * 60_000;

/**
 * How long a claim lasts. A run that dies without releasing blocks the next
 * one for this long — long enough that a slow run is not interrupted, short
 * enough that a crash does not stop the rollup for an hour.
 */
const LEASE_MS = 120_000;

export interface Claim {
	/** Whether this caller may run. */
	granted: boolean;
	/** The `__ingest_ts` to resume from. */
	watermark: number;
	/** When the current holder's claim expires, if it was refused. */
	held_until?: number;
}

interface StateRow extends Record<string, SqlStorageValue> {
	watermark: number;
	leased_until: number;
}

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS cursor (
		id           INTEGER PRIMARY KEY CHECK (id = 1),
		watermark    INTEGER NOT NULL,
		leased_until INTEGER NOT NULL
	);
	CREATE TABLE IF NOT EXISTS reconciliation (
		id         INTEGER PRIMARY KEY CHECK (id = 1),
		since      INTEGER NOT NULL,
		horizon    INTEGER NOT NULL,
		checked_at INTEGER NOT NULL
	);
	CREATE TABLE IF NOT EXISTS mismatches (
		arrived       INTEGER NOT NULL,
		day           INTEGER NOT NULL,
		raw_events    INTEGER NOT NULL,
		rollup_events INTEGER NOT NULL,
		names         TEXT NOT NULL,
		PRIMARY KEY (arrived, day)
	);
	-- The count table's ledger (counts.ts): how far it is written, and each
	-- hour's state. A written_at of 0 is an hour an erasure touched.
	CREATE TABLE IF NOT EXISTS counts_state (
		id         INTEGER PRIMARY KEY CHECK (id = 1),
		since      INTEGER NOT NULL,
		written_to INTEGER NOT NULL,
		checked_at INTEGER NOT NULL
	);
	CREATE TABLE IF NOT EXISTS counts_hours (
		hour       INTEGER PRIMARY KEY,
		written_at INTEGER NOT NULL,
		verified   INTEGER NOT NULL
	);
	-- Hours of the rollup mended by reconciliation, until found to agree.
	CREATE TABLE IF NOT EXISTS rollup_mends (
		hour      INTEGER PRIMARY KEY,
		mended_at INTEGER NOT NULL,
		attempts  INTEGER NOT NULL
	);
	-- The first-seen table's ledger (firsts.ts), kept the same way.
	CREATE TABLE IF NOT EXISTS firsts_state (
		id         INTEGER PRIMARY KEY CHECK (id = 1),
		since      INTEGER NOT NULL,
		written_to INTEGER NOT NULL,
		checked_at INTEGER NOT NULL
	);
	CREATE TABLE IF NOT EXISTS firsts_hours (
		hour       INTEGER PRIMARY KEY,
		written_at INTEGER NOT NULL,
		verified   INTEGER NOT NULL
	);
	-- The revenue table's ledger (revenue.ts), kept the same way. Its names
	-- column is left '[]': the revenue events' names it was written for, as
	-- every project's settings name them, are revenue_names, a row each.
	CREATE TABLE IF NOT EXISTS revenue_state (
		id         INTEGER PRIMARY KEY CHECK (id = 1),
		since      INTEGER NOT NULL,
		written_to INTEGER NOT NULL,
		checked_at INTEGER NOT NULL,
		names      TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS revenue_names (name TEXT PRIMARY KEY) WITHOUT ROWID;
	CREATE TABLE IF NOT EXISTS revenue_hours (
		hour       INTEGER PRIMARY KEY,
		written_at INTEGER NOT NULL,
		verified   INTEGER NOT NULL
	);
	-- The late index (late.ts): how far it reaches, and each hour of arrivals'
	-- late events by the day they happened, with the earliest.
	CREATE TABLE IF NOT EXISTS late_state (
		id         INTEGER PRIMARY KEY CHECK (id = 1),
		since      INTEGER NOT NULL,
		indexed_to INTEGER NOT NULL,
		checked_at INTEGER NOT NULL
	);
	CREATE TABLE IF NOT EXISTS late_cells (
		arrived  INTEGER NOT NULL,
		day      INTEGER NOT NULL,
		first_ts INTEGER NOT NULL,
		events   INTEGER NOT NULL,
		PRIMARY KEY (arrived, day)
	);
	CREATE INDEX IF NOT EXISTS late_cells_by_day ON late_cells (day);
	-- How far the hours not yet settled have been read: read again every
	-- run, and a window reads them up to here.
	CREATE TABLE IF NOT EXISTS late_read (
		id      INTEGER PRIMARY KEY CHECK (id = 1),
		read_to INTEGER NOT NULL
	);
`;

interface MismatchRow extends Record<string, SqlStorageValue> {
	arrived: number;
	day: number;
	raw_events: number;
	rollup_events: number;
	names: string;
}

export class RollupDO
	extends DurableObject
	implements ReconcileStore, CountsStore, FirstsStore, RevenueStore, LateStore
{
	private schema = false;
	private held: SqlStorage | null = null;

	/** The object's SQL, held to Cloudflare's limits where its env sets `SQL_LIMITS_STRICT`. */
	private get sql(): SqlStorage {
		return (this.held ??= objectSql(this.ctx.storage.sql, this.env));
	}

	/**
	 * Takes the lock and says where to resume. Refused when another run holds
	 * it, which is not an error: the other run is doing the work.
	 */
	async claim(now: number, startAt: number): Promise<Claim> {
		this.ensureSchema();
		const row = this.row();
		// A first run starts wherever it is told to — usually "an hour ago", so a
		// fresh deployment does not try to roll up all of history on its first tick.
		const watermark = row?.watermark ?? startAt;
		const leasedUntil = row?.leased_until ?? 0;

		if (leasedUntil > now) return { granted: false, watermark, held_until: leasedUntil };

		this.write(watermark, now + LEASE_MS);
		return { granted: true, watermark };
	}

	/** Moves the watermark on. Refuses to move it backwards. */
	async advance(to: number): Promise<number> {
		this.ensureSchema();
		const row = this.row();
		const watermark = Math.max(to, row?.watermark ?? 0);
		this.write(watermark, row?.leased_until ?? 0);
		return watermark;
	}

	/** Gives the lock back, so the next tick need not wait out the lease. */
	async release(): Promise<void> {
		this.ensureSchema();
		const row = this.row();
		this.write(row?.watermark ?? 0, 0);
	}

	/** For an operator, and for the tests. */
	async describe(): Promise<{ watermark: number; leased_until: number }> {
		this.ensureSchema();
		const row = this.row();
		return { watermark: row?.watermark ?? 0, leased_until: row?.leased_until ?? 0 };
	}

	/**
	 * Moves the watermark by hand: to re-run a slice after a bad deploy, or to
	 * skip one that cannot be read. Both lose or duplicate data, so neither is
	 * something the job does on its own.
	 */
	async reset(to: number): Promise<void> {
		this.ensureSchema();
		this.write(to, 0);
	}

	// -------------------------------------------------------------------------
	// Reconciliation

	async reconciliation(): Promise<ReconcileState | null> {
		this.ensureSchema();
		return (
			this.sql
				.exec<ReconcileState & Record<string, SqlStorageValue>>(
					"SELECT since, horizon, checked_at FROM reconciliation WHERE id = 1",
				)
				.toArray()[0] ?? null
		);
	}

	async recordReconciliation(
		range: { from: number; to: number },
		mismatches: Mismatch[],
		now: number,
	): Promise<ReconcileState> {
		this.ensureSchema();
		const sql = this.sql;
		const since = (await this.reconciliation())?.since ?? range.from;
		// One transaction: a reader never sees a range's old findings gone and
		// its new ones not yet written.
		this.ctx.storage.transactionSync(() => {
			sql.exec("DELETE FROM mismatches WHERE arrived >= ? AND arrived < ?", range.from, range.to);
			for (const m of mismatches) {
				sql.exec(
					`INSERT INTO mismatches (arrived, day, raw_events, rollup_events, names)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT (arrived, day) DO UPDATE SET raw_events = excluded.raw_events,
					   rollup_events = excluded.rollup_events, names = excluded.names`,
					m.arrived,
					m.day,
					m.raw_events,
					m.rollup_events,
					JSON.stringify(m.names),
				);
			}
			// A range checked again inside the horizon — a mended hour — leaves
			// it where it is: the hours after were checked already.
			sql.exec(
				`INSERT INTO reconciliation (id, since, horizon, checked_at) VALUES (1, ?, ?, ?)
				 ON CONFLICT (id) DO UPDATE SET since = excluded.since,
				   horizon = max(horizon, excluded.horizon), checked_at = excluded.checked_at`,
				since,
				range.to,
				now,
			);
		});
		return (await this.reconciliation()) as ReconcileState;
	}

	async mismatchedHours(): Promise<number[]> {
		this.ensureSchema();
		return this.sql
			.exec<{ arrived: number }>(
				`SELECT DISTINCT arrived FROM mismatches WHERE day <> ${UNREADABLE} ORDER BY arrived`,
			)
			.toArray()
			.map((row) => row.arrived);
	}

	async mends(): Promise<Mend[]> {
		this.ensureSchema();
		return this.sql
			.exec<Mend & Record<string, SqlStorageValue>>(
				"SELECT hour, mended_at, attempts FROM rollup_mends ORDER BY hour",
			)
			.toArray()
			.map((row) => ({ hour: row.hour, mended_at: row.mended_at, attempts: row.attempts }));
	}

	async recordMend(hour: number, now: number): Promise<void> {
		this.ensureSchema();
		this.sql.exec(
			`INSERT INTO rollup_mends (hour, mended_at, attempts) VALUES (?, ?, 1)
			 ON CONFLICT (hour) DO UPDATE SET mended_at = excluded.mended_at, attempts = attempts + 1`,
			hour,
			now,
		);
	}

	async forgetMend(hour: number): Promise<void> {
		this.ensureSchema();
		this.sql.exec("DELETE FROM rollup_mends WHERE hour = ?", hour);
	}

	async covers(
		arrived: { from: number; to: number },
		days: { from: number; to: number },
	): Promise<Coverage> {
		this.ensureSchema();
		const where = `arrived >= ? AND arrived < ? AND (day = ${UNREADABLE} OR (day >= ? AND day < ?))`;
		const args = [arrived.from, arrived.to, days.from, days.to];
		const count =
			this.sql
				.exec<{ n: number }>(
					`SELECT count(DISTINCT arrived) AS n FROM mismatches WHERE ${where}`,
					...args,
				)
				.toArray()[0]?.n ?? 0;
		const first = this.sql
			.exec<MismatchRow>(
				`SELECT arrived, day, raw_events, rollup_events, names FROM mismatches
				 WHERE ${where} ORDER BY arrived, day LIMIT 1`,
				...args,
			)
			.toArray()[0];
		return coverageOf(await this.reconciliation(), arrived, {
			count,
			first: first ? mismatchOf(first) : null,
		});
	}

	async rewindReconciliation(from: number): Promise<void> {
		this.ensureSchema();
		const state = await this.reconciliation();
		const sql = this.sql;
		this.ctx.storage.transactionSync(() => {
			if (!state || from <= state.since) {
				sql.exec("DELETE FROM reconciliation");
				sql.exec("DELETE FROM mismatches");
				sql.exec("DELETE FROM rollup_mends");
				return;
			}
			sql.exec("UPDATE reconciliation SET horizon = min(horizon, ?) WHERE id = 1", from);
			sql.exec("DELETE FROM mismatches WHERE arrived >= ?", from);
			sql.exec("DELETE FROM rollup_mends WHERE hour >= ?", from);
		});
	}

	/** For an operator: how far it has checked, the most recent disagreements, and the mends. */
	async describeReconciliation(): Promise<{
		state: ReconcileState | null;
		mismatched_hours: number;
		recent: Mismatch[];
		mends: Mend[];
	}> {
		this.ensureSchema();
		const sql = this.sql;
		const mismatched =
			sql.exec<{ n: number }>("SELECT count(DISTINCT arrived) AS n FROM mismatches").toArray()[0]
				?.n ?? 0;
		const recent = sql
			.exec<MismatchRow>(
				"SELECT arrived, day, raw_events, rollup_events, names FROM mismatches ORDER BY arrived DESC, day DESC LIMIT 10",
			)
			.toArray()
			.map(mismatchOf);
		return {
			state: await this.reconciliation(),
			mismatched_hours: mismatched,
			recent,
			mends: await this.mends(),
		};
	}

	// -------------------------------------------------------------------------
	// The count table's ledger

	async countsState(): Promise<CountsState | null> {
		this.ensureSchema();
		return (
			this.sql
				.exec<CountsState & Record<string, SqlStorageValue>>(
					"SELECT since, written_to, checked_at FROM counts_state WHERE id = 1",
				)
				.toArray()[0] ?? null
		);
	}

	async recordCountsWritten(
		range: { from: number; to: number },
		since: number,
		now: number,
	): Promise<CountsState> {
		this.ensureSchema();
		const sql = this.sql;
		const first = (await this.countsState())?.since ?? since;
		this.ctx.storage.transactionSync(() => {
			for (let hour = range.from; hour < range.to; hour += HOUR_MS) {
				sql.exec(
					`INSERT INTO counts_hours (hour, written_at, verified) VALUES (?, ?, 0)
					 ON CONFLICT (hour) DO UPDATE SET written_at = excluded.written_at, verified = 0`,
					hour,
					now,
				);
			}
			sql.exec(
				`INSERT INTO counts_state (id, since, written_to, checked_at) VALUES (1, ?, ?, ?)
				 ON CONFLICT (id) DO UPDATE SET written_to = max(written_to, excluded.written_to),
				   checked_at = excluded.checked_at`,
				first,
				range.to,
				now,
			);
		});
		return (await this.countsState()) as CountsState;
	}

	async countsDue(landedBefore: number, limit: number): Promise<number[]> {
		this.ensureSchema();
		return this.sql
			.exec<{ hour: number }>(
				"SELECT hour FROM counts_hours WHERE verified = 0 AND written_at <= ? ORDER BY hour LIMIT ?",
				landedBefore,
				limit,
			)
			.toArray()
			.map((row) => row.hour);
	}

	async recordCountsChecked(agreed: number[], mended: number[], now: number): Promise<void> {
		this.ensureSchema();
		const sql = this.sql;
		this.ctx.storage.transactionSync(() => {
			for (const hour of agreed)
				sql.exec("UPDATE counts_hours SET verified = 1 WHERE hour = ?", hour);
			for (const hour of mended) {
				sql.exec("UPDATE counts_hours SET verified = 0, written_at = ? WHERE hour = ?", now, hour);
			}
			sql.exec("UPDATE counts_state SET checked_at = ? WHERE id = 1", now);
		});
	}

	async markCountsDirty(hours: number[]): Promise<void> {
		this.ensureSchema();
		const sql = this.sql;
		this.ctx.storage.transactionSync(() => {
			for (const hour of hours) {
				sql.exec("UPDATE counts_hours SET verified = 0, written_at = 0 WHERE hour = ?", hour);
			}
		});
	}

	async markStoredLate(hours: number[], now: number): Promise<void> {
		this.ensureSchema();
		const sql = this.sql;
		// All three ledgers', in one write: the hours each has written, no others.
		this.ctx.storage.transactionSync(() => {
			for (const hour of hours) {
				for (const table of ["counts_hours", "firsts_hours", "revenue_hours"]) {
					sql.exec(`UPDATE ${table} SET verified = 0, written_at = ? WHERE hour = ?`, now, hour);
				}
			}
		});
	}

	async countsCover(arrived: { from: number; to: number }): Promise<Coverage> {
		this.ensureSchema();
		const first =
			this.sql
				.exec<{ hour: number | null }>(
					"SELECT min(hour) AS hour FROM counts_hours WHERE hour >= ? AND hour < ? AND verified = 0",
					arrived.from,
					arrived.to,
				)
				.toArray()[0]?.hour ?? null;
		return countsCoverageOf(await this.countsState(), arrived, first);
	}

	/** For an operator: how far the count table is written, and how much is unchecked. */
	async describeCounts(): Promise<{
		state: CountsState | null;
		unverified_hours: number;
		dirty_hours: number;
	}> {
		this.ensureSchema();
		const sql = this.sql;
		const unverified =
			sql
				.exec<{ n: number }>("SELECT count(*) AS n FROM counts_hours WHERE verified = 0")
				.toArray()[0]?.n ?? 0;
		const dirty =
			sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM counts_hours WHERE verified = 0 AND written_at = 0",
				)
				.toArray()[0]?.n ?? 0;
		return { state: await this.countsState(), unverified_hours: unverified, dirty_hours: dirty };
	}

	// -------------------------------------------------------------------------
	// The first-seen table's ledger

	async firstsState(): Promise<FirstsState | null> {
		this.ensureSchema();
		return (
			this.sql
				.exec<FirstsState & Record<string, SqlStorageValue>>(
					"SELECT since, written_to, checked_at FROM firsts_state WHERE id = 1",
				)
				.toArray()[0] ?? null
		);
	}

	async recordFirstsWritten(
		range: { from: number; to: number },
		since: number,
		now: number,
	): Promise<FirstsState> {
		this.ensureSchema();
		const sql = this.sql;
		const first = (await this.firstsState())?.since ?? since;
		this.ctx.storage.transactionSync(() => {
			for (let hour = range.from; hour < range.to; hour += HOUR_MS) {
				sql.exec(
					`INSERT INTO firsts_hours (hour, written_at, verified) VALUES (?, ?, 0)
					 ON CONFLICT (hour) DO UPDATE SET written_at = excluded.written_at, verified = 0`,
					hour,
					now,
				);
			}
			sql.exec(
				`INSERT INTO firsts_state (id, since, written_to, checked_at) VALUES (1, ?, ?, ?)
				 ON CONFLICT (id) DO UPDATE SET written_to = max(written_to, excluded.written_to),
				   checked_at = excluded.checked_at`,
				first,
				range.to,
				now,
			);
		});
		return (await this.firstsState()) as FirstsState;
	}

	async firstsDue(landedBefore: number, limit: number): Promise<number[]> {
		this.ensureSchema();
		return this.sql
			.exec<{ hour: number }>(
				"SELECT hour FROM firsts_hours WHERE verified = 0 AND written_at <= ? ORDER BY hour LIMIT ?",
				landedBefore,
				limit,
			)
			.toArray()
			.map((row) => row.hour);
	}

	async recordFirstsChecked(whole: number[], mended: number[], now: number): Promise<void> {
		this.ensureSchema();
		const sql = this.sql;
		this.ctx.storage.transactionSync(() => {
			for (const hour of whole)
				sql.exec("UPDATE firsts_hours SET verified = 1 WHERE hour = ?", hour);
			for (const hour of mended) {
				sql.exec("UPDATE firsts_hours SET verified = 0, written_at = ? WHERE hour = ?", now, hour);
			}
			sql.exec("UPDATE firsts_state SET checked_at = ? WHERE id = 1", now);
		});
	}

	async firstsCover(): Promise<Coverage> {
		this.ensureSchema();
		const first =
			this.sql
				.exec<{ hour: number | null }>(
					"SELECT min(hour) AS hour FROM firsts_hours WHERE verified = 0",
				)
				.toArray()[0]?.hour ?? null;
		return firstsCoverageOf(await this.firstsState(), first);
	}

	// -------------------------------------------------------------------------
	// The revenue table's ledger

	async revenueState(): Promise<RevenueState | null> {
		this.ensureSchema();
		const row = this.sql
			.exec<Omit<RevenueState, "names"> & Record<string, SqlStorageValue>>(
				"SELECT since, written_to, checked_at FROM revenue_state WHERE id = 1",
			)
			.toArray()[0];
		if (!row) return null;
		const names = this.sql
			.exec<{ name: string }>("SELECT name FROM revenue_names ORDER BY name")
			.toArray()
			.map((one) => one.name);
		return { ...row, names };
	}

	async resetRevenue(names: readonly string[], now: number): Promise<void> {
		this.ensureSchema();
		const sql = this.sql;
		this.ctx.storage.transactionSync(() => {
			sql.exec("DELETE FROM revenue_hours");
			sql.exec("UPDATE revenue_state SET written_to = since, checked_at = ? WHERE id = 1", now);
			this.keepRevenueNames(names);
		});
	}

	/**
	 * The revenue events' names the ledger is for, in place of those it was:
	 * a row each, a part at a time, as every project's settings name them —
	 * 50 a project, which many projects' names together would take past what
	 * one row holds (`SQL_LIMITS.rowBytes`).
	 */
	private keepRevenueNames(names: readonly string[]): void {
		this.sql.exec("DELETE FROM revenue_names");
		for (const part of inParts([...new Set(names)])) {
			this.sql.exec(
				`INSERT INTO revenue_names (name) VALUES ${part.map(() => "(?)").join(", ")}`,
				...part,
			);
		}
	}

	async recordRevenueWritten(
		range: { from: number; to: number },
		since: number,
		names: readonly string[],
		now: number,
	): Promise<RevenueState> {
		this.ensureSchema();
		const sql = this.sql;
		const first = (await this.revenueState())?.since ?? since;
		this.ctx.storage.transactionSync(() => {
			for (let hour = range.from; hour < range.to; hour += HOUR_MS) {
				sql.exec(
					`INSERT INTO revenue_hours (hour, written_at, verified) VALUES (?, ?, 0)
					 ON CONFLICT (hour) DO UPDATE SET written_at = excluded.written_at, verified = 0`,
					hour,
					now,
				);
			}
			sql.exec(
				`INSERT INTO revenue_state (id, since, written_to, checked_at, names) VALUES (1, ?, ?, ?, '[]')
				 ON CONFLICT (id) DO UPDATE SET written_to = max(written_to, excluded.written_to),
				   checked_at = excluded.checked_at, names = '[]'`,
				first,
				range.to,
				now,
			);
			this.keepRevenueNames(names);
		});
		return (await this.revenueState()) as RevenueState;
	}

	async revenueDue(landedBefore: number, limit: number): Promise<number[]> {
		this.ensureSchema();
		return this.sql
			.exec<{ hour: number }>(
				"SELECT hour FROM revenue_hours WHERE verified = 0 AND written_at <= ? ORDER BY hour LIMIT ?",
				landedBefore,
				limit,
			)
			.toArray()
			.map((row) => row.hour);
	}

	async recordRevenueChecked(whole: number[], mended: number[], now: number): Promise<void> {
		this.ensureSchema();
		const sql = this.sql;
		this.ctx.storage.transactionSync(() => {
			for (const hour of whole)
				sql.exec("UPDATE revenue_hours SET verified = 1 WHERE hour = ?", hour);
			for (const hour of mended) {
				sql.exec("UPDATE revenue_hours SET verified = 0, written_at = ? WHERE hour = ?", now, hour);
			}
			sql.exec("UPDATE revenue_state SET checked_at = ? WHERE id = 1", now);
		});
	}

	async revenueCover(): Promise<Coverage> {
		this.ensureSchema();
		const first =
			this.sql
				.exec<{ hour: number | null }>(
					"SELECT min(hour) AS hour FROM revenue_hours WHERE verified = 0",
				)
				.toArray()[0]?.hour ?? null;
		return revenueCoverageOf(await this.revenueState(), first);
	}

	/** For an operator: how far the first-seen table is written, and how much is unchecked. */
	async describeFirsts(): Promise<{ state: FirstsState | null; unchecked_hours: number }> {
		this.ensureSchema();
		const unchecked =
			this.sql
				.exec<{ n: number }>("SELECT count(*) AS n FROM firsts_hours WHERE verified = 0")
				.toArray()[0]?.n ?? 0;
		return { state: await this.firstsState(), unchecked_hours: unchecked };
	}

	// -------------------------------------------------------------------------
	// The late index

	async lateState(): Promise<LateState | null> {
		this.ensureSchema();
		return (
			this.sql
				.exec<LateState & Record<string, SqlStorageValue>>(
					`SELECT s.since, s.indexed_to, max(coalesce(r.read_to, 0), s.indexed_to) AS read_to,
					        s.checked_at
					 FROM late_state s LEFT JOIN late_read r ON r.id = 1 WHERE s.id = 1`,
				)
				.toArray()[0] ?? null
		);
	}

	async recordLate(
		range: { from: number; to: number },
		cells: LateCell[],
		now: number,
	): Promise<LateState> {
		this.ensureSchema();
		const sql = this.sql;
		const since = (await this.lateState())?.since ?? range.from;
		// One transaction: a question never sees a range's cells gone and its
		// new ones not yet written.
		this.ctx.storage.transactionSync(() => {
			sql.exec("DELETE FROM late_cells WHERE arrived >= ? AND arrived < ?", range.from, range.to);
			for (const cell of cells) {
				sql.exec(
					`INSERT INTO late_cells (arrived, day, first_ts, events) VALUES (?, ?, ?, ?)
					 ON CONFLICT (arrived, day) DO UPDATE SET first_ts = excluded.first_ts,
					   events = excluded.events`,
					cell.arrived,
					cell.day,
					cell.first_ts,
					cell.events,
				);
			}
			sql.exec(
				`INSERT INTO late_state (id, since, indexed_to, checked_at) VALUES (1, ?, ?, ?)
				 ON CONFLICT (id) DO UPDATE SET indexed_to = max(indexed_to, excluded.indexed_to),
				   checked_at = excluded.checked_at`,
				since,
				range.to,
				now,
			);
		});
		return (await this.lateState()) as LateState;
	}

	async recordRecentLate(
		range: { from: number; to: number },
		cells: LateCell[],
		read_to: number,
		now: number,
	): Promise<LateState> {
		this.ensureSchema();
		const sql = this.sql;
		this.ctx.storage.transactionSync(() => {
			sql.exec("DELETE FROM late_cells WHERE arrived >= ? AND arrived < ?", range.from, range.to);
			for (const cell of cells) {
				sql.exec(
					`INSERT INTO late_cells (arrived, day, first_ts, events) VALUES (?, ?, ?, ?)
					 ON CONFLICT (arrived, day) DO UPDATE SET first_ts = excluded.first_ts,
					   events = excluded.events`,
					cell.arrived,
					cell.day,
					cell.first_ts,
					cell.events,
				);
			}
			sql.exec(
				`INSERT INTO late_read (id, read_to) VALUES (1, ?)
				 ON CONFLICT (id) DO UPDATE SET read_to = excluded.read_to`,
				read_to,
			);
			sql.exec(
				`INSERT INTO late_state (id, since, indexed_to, checked_at) VALUES (1, ?, ?, ?)
				 ON CONFLICT (id) DO UPDATE SET checked_at = excluded.checked_at`,
				range.from,
				range.from,
				now,
			);
		});
		return (await this.lateState()) as LateState;
	}

	/**
	 * As `lateRangesOf` in `@plovent/query` reads them, over the cells
	 * kept here: the hours `holds` takes, as runs, cut at `read_to`. Asking
	 * sets the walk's alarm, should it have stopped.
	 */
	async lateRanges(asks: readonly LateHoursAsk[]): Promise<LateRange[][]> {
		this.ensureSchema();
		await this.armLate();
		const sql = this.sql;
		const readTo = (await this.lateState())?.read_to ?? null;
		return asks.map((ask) => {
			const hours = sql
				.exec<{ arrived: number }>(
					`SELECT DISTINCT arrived FROM late_cells
					 WHERE arrived > ? AND first_ts < ?
					   AND (day = ${ANY_DAY} OR (day < ? AND day > ?))
					 ORDER BY arrived`,
					ask.after - HOUR_MS - SKEW_MS,
					ask.to,
					ask.to,
					ask.from - DAY_MS,
				)
				.toArray()
				.map((row) => row.arrived);
			return readRanges(rangesOf(hours), readTo).map((range): LateRange => ({
				from: range.from.getTime(),
				to: range.to.getTime(),
			}));
		});
	}

	/**
	 * Sets the late index's alarm, if none is set: what the hourly cron calls,
	 * and a question asking the index. Nothing without R2 SQL to read.
	 *
	 * The index keeps its own clock rather than a cron's. A cron every five
	 * minutes would do, but a trigger changed to fire so never fired, measured
	 * for an hour on 2026-10-01 though `/schedules` listed it, as others report
	 * of Cloudflare's cron triggers in 2026; the hourly one went on as before.
	 */
	async armLate(): Promise<void> {
		if (!this.lateEngine()) return;
		if ((await this.ctx.storage.getAlarm()) !== null) return;
		await this.ctx.storage.setAlarm(nextLateWalk(Date.now()));
	}

	/** The late index's walk, every five minutes, and the next one set. */
	override async alarm(): Promise<void> {
		const engine = this.lateEngine();
		if (!engine) return;
		try {
			console.log("late arrivals indexed", JSON.stringify(await indexLate(engine, this)));
		} catch (error) {
			// The next walk reads from where this one left off.
			console.error("late arrivals not indexed", error);
		}
		await this.ctx.storage.setAlarm(nextLateWalk(Date.now()));
	}

	/** R2 SQL, where the deployment has it: what the late index is walked over. */
	protected lateEngine(): QueryEngine | null {
		const env = this.env as {
			R2_SQL_ACCOUNT_ID?: string;
			R2_SQL_BUCKET?: string;
			R2_SQL_TOKEN?: string;
		};
		if (!env.R2_SQL_ACCOUNT_ID || !env.R2_SQL_BUCKET || !env.R2_SQL_TOKEN) return null;
		return new R2SqlEngine({
			account_id: env.R2_SQL_ACCOUNT_ID,
			bucket: env.R2_SQL_BUCKET,
			token: env.R2_SQL_TOKEN,
		});
	}

	/** For an operator: how far the late index reaches, and its most recent cells. */
	async describeLate(): Promise<{ state: LateState | null; cells: number; recent: LateCell[] }> {
		this.ensureSchema();
		const sql = this.sql;
		const cells =
			sql.exec<{ n: number }>("SELECT count(*) AS n FROM late_cells").toArray()[0]?.n ?? 0;
		const recent = sql
			.exec<LateCell & Record<string, SqlStorageValue>>(
				"SELECT arrived, day, first_ts, events FROM late_cells ORDER BY arrived DESC, day DESC LIMIT 10",
			)
			.toArray()
			.map((row) => ({
				arrived: row.arrived,
				day: row.day,
				first_ts: row.first_ts,
				events: row.events,
			}));
		return { state: await this.lateState(), cells, recent };
	}

	private row(): StateRow | undefined {
		return this.sql
			.exec<StateRow>("SELECT watermark, leased_until FROM cursor WHERE id = 1")
			.toArray()[0];
	}

	private write(watermark: number, leasedUntil: number): void {
		this.sql.exec(
			`INSERT INTO cursor (id, watermark, leased_until) VALUES (1, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET watermark = excluded.watermark,
			   leased_until = excluded.leased_until`,
			watermark,
			leasedUntil,
		);
	}

	private ensureSchema(): void {
		if (this.schema) return;
		this.sql.exec(SCHEMA);
		// The names a ledger kept as JSON before they had rows of their own, moved there:
		// binding nothing, and harmless again, as the second leaves no list to move.
		this.sql.exec(
			`INSERT OR IGNORE INTO revenue_names (name)
			 SELECT j.value FROM revenue_state AS s, json_each(s.names) AS j WHERE s.names <> '[]'`,
		);
		this.sql.exec("UPDATE revenue_state SET names = '[]' WHERE names <> '[]'");
		this.schema = true;
	}

	// Safe to run twice, so the runtime's automatic retries may run them again where it cannot
	// tell a call arrived: reads, the alarm armed if unset, and the ledgers' writes, each a
	// range replaced or a value set (`advance` keeps the larger). Not `claim`, which would find
	// its own lease; `release` and `reset`, which clear a lease another run may since hold;
	// `recordMend`, which counts attempts.
	static {
		/* oxlint-disable typescript/unbound-method -- retryable() is given the methods themselves and calls none of them */
		retryable(
			this.prototype.advance,
			this.prototype.describe,
			this.prototype.reconciliation,
			this.prototype.recordReconciliation,
			this.prototype.mismatchedHours,
			this.prototype.mends,
			this.prototype.forgetMend,
			this.prototype.covers,
			this.prototype.rewindReconciliation,
			this.prototype.describeReconciliation,
			this.prototype.countsState,
			this.prototype.recordCountsWritten,
			this.prototype.countsDue,
			this.prototype.recordCountsChecked,
			this.prototype.markCountsDirty,
			this.prototype.markStoredLate,
			this.prototype.countsCover,
			this.prototype.describeCounts,
			this.prototype.firstsState,
			this.prototype.recordFirstsWritten,
			this.prototype.firstsDue,
			this.prototype.recordFirstsChecked,
			this.prototype.firstsCover,
			this.prototype.revenueState,
			this.prototype.resetRevenue,
			this.prototype.recordRevenueWritten,
			this.prototype.revenueDue,
			this.prototype.recordRevenueChecked,
			this.prototype.revenueCover,
			this.prototype.describeFirsts,
			this.prototype.lateState,
			this.prototype.recordLate,
			this.prototype.recordRecentLate,
			this.prototype.lateRanges,
			this.prototype.armLate,
			this.prototype.describeLate,
		);
		/* oxlint-enable typescript/unbound-method */
	}
}

/** The next five-minute mark after `now`: when the late index is next walked. */
export function nextLateWalk(now: number): number {
	return Math.floor(now / LATE_EVERY_MS) * LATE_EVERY_MS + LATE_EVERY_MS;
}

function mismatchOf(row: MismatchRow): Mismatch {
	return {
		arrived: row.arrived,
		day: row.day,
		raw_events: row.raw_events,
		rollup_events: row.rollup_events,
		names: JSON.parse(row.names) as Mismatch["names"],
	};
}

/** The one object. There is a single rollup for the whole deployment. */
export const ROLLUP_CURSOR_NAME = "cursor";

/** `RollupCursor` over a claimed `RollupDO`, for `runRollup`. */
export class DOCursor implements RollupCursor {
	private readonly stub: { advance(to: number): Promise<number> };
	private readonly at: number;

	constructor(stub: { advance(to: number): Promise<number> }, watermark: number) {
		this.stub = stub;
		this.at = watermark;
	}

	async read(): Promise<number> {
		return this.at;
	}

	async advance(to: number): Promise<void> {
		await this.stub.advance(to);
	}
}
