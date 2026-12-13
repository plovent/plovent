/**
 * A project's Bing Webmaster Tools connections and their runs (API.md
 * §5.72), kept in the project's ad accounts object's SQLite beside its ad
 * accounts and Search Console properties (`../ads/object.ts`): a kind of
 * its own there, so no Durable Object class is added.
 *
 * **When each is read.** Once a week, at the ad reads' minute of its own
 * between 05:00 and 07:00 UTC (`nextWeeklyRead`), as Bing updates its
 * figures weekly. A run throttled by Bing is tried again an hour later; one
 * that fails for a setup problem marks the connection `needs_setup` and is
 * tried again the next day, so a key mended is read without waiting a
 * week; any other failure is tried again the next day. A run silent six
 * hours is failed as lost.
 */

import { nextDailyRead, RUN_LOST_MS } from "../ads/state.ts";
import type { Sql } from "../store.ts";
import type { BingTableKind } from "./tables.ts";
import type { BingConnection, BingRun, BingRunOutcome } from "./types.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Runs kept per connection. */
export const BING_RUNS_KEPT = 30;

/** The next weekly read: the connection's daily minute, six days on. */
export const nextWeeklyRead = (id: string, now: number) => nextDailyRead(id, now + 6 * DAY);

export class BingState {
	private readonly sql: Sql;

	constructor(sql: Sql) {
		this.sql = sql;
		sql.exec(`CREATE TABLE IF NOT EXISTS bing_connections (
			id TEXT PRIMARY KEY,
			record TEXT NOT NULL,
			sealed TEXT NOT NULL
		)`);
		sql.exec(`CREATE TABLE IF NOT EXISTS bing_runs (
			id TEXT PRIMARY KEY,
			connection TEXT NOT NULL,
			started_at INTEGER NOT NULL,
			status TEXT NOT NULL,
			trigger TEXT NOT NULL,
			record TEXT NOT NULL
		)`);
		sql.exec(
			"CREATE INDEX IF NOT EXISTS bing_runs_by_connection ON bing_runs (connection, started_at)",
		);
		sql.exec(
			"CREATE TABLE IF NOT EXISTS bing_tables (kind TEXT PRIMARY KEY, made_at INTEGER NOT NULL)",
		);
	}

	// ---- Connections ---------------------------------------------------------------

	connections(): BingConnection[] {
		return this.sql
			.exec<{ record: string }>("SELECT record FROM bing_connections ORDER BY id")
			.toArray()
			.map((row) => JSON.parse(row.record) as BingConnection);
	}

	connection(id: string): BingConnection | null {
		const row = this.sql
			.exec<{ record: string }>("SELECT record FROM bing_connections WHERE id = ?", id)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as BingConnection) : null;
	}

	sealed(id: string): string | null {
		const row = this.sql
			.exec<{ sealed: string }>("SELECT sealed FROM bing_connections WHERE id = ?", id)
			.toArray()[0];
		return row?.sealed ?? null;
	}

	/** Keeps the connection; its sealed key with it where given, else as it was. */
	putConnection(connection: BingConnection, sealed?: string): BingConnection {
		const kept = sealed ?? this.sealed(connection.id);
		if (kept === null) throw new Error("a connection is kept with its sealed key");
		this.sql.exec(
			`INSERT INTO bing_connections (id, record, sealed) VALUES (?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET record = excluded.record, sealed = excluded.sealed`,
			connection.id,
			JSON.stringify(connection),
			kept,
		);
		return connection;
	}

	/** The connection gone, its runs with it: its tables' rows stay. */
	deleteConnection(id: string): void {
		this.sql.exec("DELETE FROM bing_runs WHERE connection = ?", id);
		this.sql.exec("DELETE FROM bing_connections WHERE id = ?", id);
	}

	// ---- Runs -----------------------------------------------------------------------

	run(id: string): BingRun | null {
		const row = this.sql
			.exec<{ record: string }>("SELECT record FROM bing_runs WHERE id = ?", id)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as BingRun) : null;
	}

	runs(connection: string, limit = 20): BingRun[] {
		return this.sql
			.exec<{ record: string }>(
				"SELECT record FROM bing_runs WHERE connection = ? ORDER BY started_at DESC, id DESC LIMIT ?",
				connection,
				limit,
			)
			.toArray()
			.map((row) => JSON.parse(row.record) as BingRun);
	}

	running(connection: string): BingRun | null {
		const row = this.sql
			.exec<{ record: string }>(
				"SELECT record FROM bing_runs WHERE connection = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1",
				connection,
			)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as BingRun) : null;
	}

	/** Runs started for the connection on a UTC day, of a trigger or any. */
	runsOn(connection: string, day: string, trigger?: BingRun["trigger"]): number {
		const from = Date.parse(`${day}T00:00:00Z`);
		return (
			this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM bing_runs WHERE connection = ? AND started_at >= ? AND started_at < ? AND (? IS NULL OR trigger = ?)",
					connection,
					from,
					from + DAY,
					trigger ?? null,
					trigger ?? null,
				)
				.toArray()[0]?.n ?? 0
		);
	}

	putRun(run: BingRun): BingRun {
		this.sql.exec(
			`INSERT INTO bing_runs (id, connection, started_at, status, trigger, record) VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET status = excluded.status, record = excluded.record`,
			run.id,
			run.connection,
			run.started_at,
			run.status,
			run.trigger,
			JSON.stringify(run),
		);
		return run;
	}

	private prune(connection: string): void {
		this.sql.exec(
			`DELETE FROM bing_runs WHERE connection = ? AND id NOT IN (
				SELECT id FROM bing_runs WHERE connection = ? ORDER BY started_at DESC, id DESC LIMIT ?
			)`,
			connection,
			connection,
			BING_RUNS_KEPT,
		);
	}

	// ---- Tables -------------------------------------------------------------------

	tablesMade(): Set<BingTableKind> {
		return new Set(
			this.sql
				.exec<{ kind: string }>("SELECT kind FROM bing_tables")
				.toArray()
				.map((row) => row.kind as BingTableKind),
		);
	}

	markTables(kinds: readonly BingTableKind[], now: number): void {
		for (const kind of kinds)
			this.sql.exec(
				"INSERT INTO bing_tables (kind, made_at) VALUES (?, ?) ON CONFLICT (kind) DO NOTHING",
				kind,
				now,
			);
	}

	// ---- The schedule ---------------------------------------------------------------

	/** The soonest a connection is due, or a running run would be taken as lost; null for none. */
	nextDue(): number | null {
		let next: number | null = null;
		const soonest = (at: number) => (next = next === null ? at : Math.min(next, at));
		for (const connection of this.connections()) {
			if (connection.next_read_at !== null) soonest(connection.next_read_at);
			const running = this.running(connection.id);
			if (running) soonest(running.started_at + RUN_LOST_MS);
		}
		return next;
	}

	/** The outcome kept on the run and the connection, and when it is read next. */
	finish(runId: string, outcome: BingRunOutcome, now: number): BingRun | null {
		const run = this.run(runId);
		if (!run || run.status !== "running") return run;
		const finished: BingRun = {
			...run,
			status: outcome.status,
			finished_at: now,
			sites: outcome.sites.length > 0 ? outcome.sites : run.sites,
			rows: outcome.rows,
			requests: outcome.requests,
			error: outcome.status === "completed" ? null : outcome.error,
		};
		this.putRun(finished);
		const connection = this.connection(run.connection);
		if (!connection) return finished;
		const next: BingConnection = {
			...connection,
			read_through: { ...connection.read_through },
			updated_at: now,
		};
		for (const [site, day] of Object.entries(outcome.through)) {
			const kept = next.read_through[site];
			if (day && (!kept || day > kept)) next.read_through[site] = day;
		}
		if (outcome.sites.length > 0) next.read_sites = outcome.sites;
		const paused = connection.status === "paused";
		if (outcome.status === "completed") {
			if (!paused) next.status = "active";
			next.setup = null;
			next.last_success_at = now;
			if (!paused) next.next_read_at = nextWeeklyRead(connection.id, now);
		} else if (outcome.status === "failed") {
			if (outcome.setup && !paused) {
				next.status = "needs_setup";
				next.setup = outcome.error;
			}
			if (!paused) next.next_read_at = nextDailyRead(connection.id, now);
		} else if (!paused) {
			next.next_read_at = now + Math.max(HOUR, outcome.retry_after_ms);
		}
		this.putConnection(next);
		this.prune(connection.id);
		return finished;
	}
}
