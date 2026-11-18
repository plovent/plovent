/**
 * A project's ad accounts, their runs and Google's operations a day, kept in
 * the project's ad accounts object's SQLite (`object.ts`).
 *
 * **When each account is read.** Daily, at a minute of its own between
 * 05:00 and 07:00 UTC (by its id's hash, so a project's accounts and a
 * deployment's projects are not read at once), the days from its
 * `lookback_days` ago through the day it is read, or its `backfill_days`
 * until a read has completed. A run is due where `next_read_at` has come and
 * none is running; once started, the next is the next day's minute. A run
 * that fails for a setup problem marks the account `needs_setup` and is
 * tried again the next day (a test that passes makes it `active` again); a
 * `deferred` one, rate limited, tries again after what the platform said,
 * an hour at least, three times a day at most; a day's quota used up waits
 * for the next day's minute. A run that has said nothing for six hours is
 * failed: its Workflow is taken as lost.
 *
 * **Google's operations.** Kept by the service account's Cloud project and
 * the UTC day, as Google counts them (a sliding day there; a calendar day
 * here, the stricter for the first hours): a read reserves its eleven
 * before it starts and is deferred to the next day where the account's
 * `google_daily_operations` would be passed; a test reserves one. What a
 * run used is set right when it finishes.
 */

import type { Sql } from "../store.ts";
import type { AdTableKind } from "./tables.ts";
import { type AdAccount, type AdRun, type AdRunOutcome, addDays, dayOf } from "./types.ts";
import type { AccountRead } from "./read.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The first minute of the daily reads' two hours: 05:00 UTC. */
export const READ_WINDOW_START_MS = 5 * HOUR;
/** A run silent this long is taken as lost. */
export const RUN_LOST_MS = 6 * HOUR;
/** The least wait before a deferred run is tried again. */
export const DEFER_MIN_MS = HOUR;
/** The most runs one account starts in a UTC day, scheduled and manual. */
export const RUNS_A_DAY = 4;
/** Runs kept per account. */
export const RUNS_KEPT = 60;

/** The account's minute in the daily window: 0 to 119, by its id. */
export function readMinute(id: string): number {
	let hash = 0;
	for (let i = 0; i < id.length; i++) hash = (Math.imul(hash, 31) + id.charCodeAt(i)) | 0;
	return Math.abs(hash) % 120;
}

/** When the account is next read daily, after `now`: today's minute if it is still to come, else tomorrow's. */
export function nextDailyRead(id: string, now: number): number {
	const today = Math.floor(now / DAY) * DAY + READ_WINDOW_START_MS + readMinute(id) * 60_000;
	return today > now ? today : today + DAY;
}

/** The days a run reads: the backfill until one has completed, then the look-back, through `day`. */
export function windowFor(account: AdAccount, day: string): { from: string; to: string } {
	const days = account.backfilled ? account.settings.lookback_days : account.settings.backfill_days;
	return { from: addDays(day, -(days - 1)), to: day };
}

export class AdsState {
	private readonly sql: Sql;

	constructor(sql: Sql) {
		this.sql = sql;
		sql.exec(`CREATE TABLE IF NOT EXISTS ad_accounts (
			id TEXT PRIMARY KEY,
			platform TEXT NOT NULL,
			account_id TEXT NOT NULL,
			record TEXT NOT NULL,
			sealed TEXT NOT NULL,
			UNIQUE (platform, account_id)
		)`);
		sql.exec(`CREATE TABLE IF NOT EXISTS ad_runs (
			id TEXT PRIMARY KEY,
			account TEXT NOT NULL,
			started_at INTEGER NOT NULL,
			status TEXT NOT NULL,
			record TEXT NOT NULL
		)`);
		sql.exec("CREATE INDEX IF NOT EXISTS ad_runs_by_account ON ad_runs (account, started_at)");
		sql.exec(`CREATE TABLE IF NOT EXISTS ad_operations (
			cloud_project TEXT NOT NULL,
			day TEXT NOT NULL,
			used INTEGER NOT NULL,
			PRIMARY KEY (cloud_project, day)
		)`);
		sql.exec(
			"CREATE TABLE IF NOT EXISTS ad_tables (kind TEXT PRIMARY KEY, made_at INTEGER NOT NULL)",
		);
	}

	// ---- Accounts ---------------------------------------------------------------

	accounts(): AdAccount[] {
		return this.sql
			.exec<{ record: string }>("SELECT record FROM ad_accounts ORDER BY id")
			.toArray()
			.map((row) => JSON.parse(row.record) as AdAccount);
	}

	account(id: string): AdAccount | null {
		const row = this.sql
			.exec<{ record: string }>("SELECT record FROM ad_accounts WHERE id = ?", id)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as AdAccount) : null;
	}

	byPlatformId(platform: string, accountId: string): AdAccount | null {
		const row = this.sql
			.exec<{ record: string }>(
				"SELECT record FROM ad_accounts WHERE platform = ? AND account_id = ?",
				platform,
				accountId,
			)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as AdAccount) : null;
	}

	sealed(id: string): string | null {
		const row = this.sql
			.exec<{ sealed: string }>("SELECT sealed FROM ad_accounts WHERE id = ?", id)
			.toArray()[0];
		return row?.sealed ?? null;
	}

	/** Keeps the account; its sealed credential with it where given, else as it was. */
	putAccount(account: AdAccount, sealed?: string): AdAccount {
		const kept = sealed ?? this.sealed(account.id);
		if (kept === null) throw new Error("an account is kept with its sealed credential");
		this.sql.exec(
			`INSERT INTO ad_accounts (id, platform, account_id, record, sealed) VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET platform = excluded.platform, account_id = excluded.account_id,
			   record = excluded.record, sealed = excluded.sealed`,
			account.id,
			account.platform,
			account.account_id,
			JSON.stringify(account),
			kept,
		);
		return account;
	}

	deleteAccount(id: string): void {
		this.sql.exec("DELETE FROM ad_accounts WHERE id = ?", id);
	}

	// ---- Runs -------------------------------------------------------------------

	run(id: string): AdRun | null {
		const row = this.sql
			.exec<{ record: string }>("SELECT record FROM ad_runs WHERE id = ?", id)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as AdRun) : null;
	}

	runs(account: string, limit = 20): AdRun[] {
		return this.sql
			.exec<{ record: string }>(
				"SELECT record FROM ad_runs WHERE account = ? ORDER BY started_at DESC, id DESC LIMIT ?",
				account,
				limit,
			)
			.toArray()
			.map((row) => JSON.parse(row.record) as AdRun);
	}

	running(account: string): AdRun | null {
		const row = this.sql
			.exec<{ record: string }>(
				"SELECT record FROM ad_runs WHERE account = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1",
				account,
			)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as AdRun) : null;
	}

	/** Runs started for the account on a UTC day. */
	runsOn(account: string, day: string): number {
		return (
			this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM ad_runs WHERE account = ? AND started_at >= ? AND started_at < ?",
					account,
					Date.parse(`${day}T00:00:00Z`),
					Date.parse(`${day}T00:00:00Z`) + DAY,
				)
				.toArray()[0]?.n ?? 0
		);
	}

	putRun(run: AdRun): AdRun {
		this.sql.exec(
			`INSERT INTO ad_runs (id, account, started_at, status, record) VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET status = excluded.status, record = excluded.record`,
			run.id,
			run.account,
			run.started_at,
			run.status,
			JSON.stringify(run),
		);
		return run;
	}

	/** Old runs gone: the newest `RUNS_KEPT` an account kept. */
	prune(account: string): void {
		this.sql.exec(
			`DELETE FROM ad_runs WHERE account = ? AND id NOT IN (
				SELECT id FROM ad_runs WHERE account = ? ORDER BY started_at DESC, id DESC LIMIT ?
			)`,
			account,
			account,
			RUNS_KEPT,
		);
	}

	// ---- Google's operations ---------------------------------------------------------

	operationsUsed(cloudProject: string, day: string): number {
		return (
			this.sql
				.exec<{ used: number }>(
					"SELECT used FROM ad_operations WHERE cloud_project = ? AND day = ?",
					cloudProject,
					day,
				)
				.toArray()[0]?.used ?? 0
		);
	}

	/** Takes `n` of the day's operations where `limit` allows them; false where it does not. */
	reserveOperations(cloudProject: string, day: string, n: number, limit: number): boolean {
		const used = this.operationsUsed(cloudProject, day);
		if (used + n > limit) return false;
		this.addOperations(cloudProject, day, n);
		return true;
	}

	addOperations(cloudProject: string, day: string, n: number): void {
		this.sql.exec(
			`INSERT INTO ad_operations (cloud_project, day, used) VALUES (?, ?, max(0, ?))
			 ON CONFLICT (cloud_project, day) DO UPDATE SET used = max(0, used + ?)`,
			cloudProject,
			day,
			n,
			n,
		);
		this.sql.exec("DELETE FROM ad_operations WHERE day < ?", addDays(day, -7));
	}

	// ---- Tables ---------------------------------------------------------------

	tablesMade(): Set<AdTableKind> {
		return new Set(
			this.sql
				.exec<{ kind: string }>("SELECT kind FROM ad_tables")
				.toArray()
				.map((row) => row.kind as AdTableKind),
		);
	}

	markTables(kinds: readonly AdTableKind[], now: number): void {
		for (const kind of kinds)
			this.sql.exec(
				"INSERT INTO ad_tables (kind, made_at) VALUES (?, ?) ON CONFLICT (kind) DO NOTHING",
				kind,
				now,
			);
	}

	// ---- The schedule ------------------------------------------------------------

	/** The soonest any account is due, or a running run would be taken as lost; null for none. */
	nextDue(): number | null {
		let next: number | null = null;
		for (const account of this.accounts()) {
			if (account.next_read_at !== null)
				next = next === null ? account.next_read_at : Math.min(next, account.next_read_at);
			const running = this.running(account.id);
			if (running) {
				const lost = running.started_at + RUN_LOST_MS;
				next = next === null ? lost : Math.min(next, lost);
			}
		}
		return next;
	}

	/** The outcome kept on the run and the account, and when the account is read next. */
	finish(
		runId: string,
		outcome: AdRunOutcome,
		read: AccountRead | null,
		now: number,
	): AdRun | null {
		const run = this.run(runId);
		if (!run || run.status !== "running") return run;
		const finished: AdRun = {
			...run,
			status: outcome.status,
			finished_at: now,
			rows: outcome.rows,
			requests: outcome.requests,
			error: outcome.status === "completed" ? null : outcome.error,
		};
		this.putRun(finished);
		const account = this.account(run.account);
		if (!account) return finished;
		const google =
			account.platform === "google"
				? (account.credential.cloud_project ?? account.credential.hint)
				: null;
		if (google && run.trigger !== "remove" && run.reserved) {
			// What it used, set right against what it reserved.
			this.addOperations(google, run.day, outcome.requests - GOOGLE_RESERVED);
		}
		const daily = nextDailyRead(account.id, now);
		const next: AdAccount = { ...account, updated_at: now };
		if (read) {
			next.name = read.name ?? next.name;
			next.currency = read.currency ?? next.currency;
			next.time_zone = read.time_zone ?? next.time_zone;
		}
		if (account.status === "removing") {
			// Being removed, it stays so and is read no more; a purge that did not complete is
			// started again within the hour (`startDue`).
			next.next_read_at =
				run.trigger === "remove" && outcome.status !== "completed" ? now + DEFER_MIN_MS : null;
		} else if (outcome.status === "completed") {
			next.status = account.status === "paused" ? "paused" : "active";
			next.setup = null;
			next.last_read_day = run.to;
			next.last_success_at = now;
			next.backfilled = true;
			if (run.trigger !== "manual" && next.status !== "paused") next.next_read_at = daily;
		} else if (outcome.status === "failed") {
			if (outcome.setup) {
				next.status = account.status === "paused" ? "paused" : "needs_setup";
				next.setup = outcome.error;
			}
			if (next.status !== "paused") next.next_read_at = daily;
		} else if (next.status !== "paused") {
			const day = dayOf(now);
			const again =
				outcome.retry_after_ms > 0 ? now + Math.max(DEFER_MIN_MS, outcome.retry_after_ms) : daily;
			next.next_read_at =
				this.runsOn(account.id, day) >= RUNS_A_DAY - 1 ? daily : Math.min(again, daily);
		}
		this.putAccount(next);
		this.prune(account.id);
		return finished;
	}
}

/** The operations a Google read reserves before it starts: a daily read's eleven queries. */
export const GOOGLE_RESERVED = 11;
