/**
 * A project's Search Console connections and their runs (API.md §5.72),
 * kept in the project's ad accounts object's SQLite beside its ad accounts
 * (`../ads/object.ts`): a kind of its own there, so no Durable Object
 * class is added.
 *
 * **When each property is read.** Daily, at the ad reads' minute of its own
 * between 05:00 and 07:00 UTC (`nextDailyRead`), each search type from the
 * last Pacific day it holds, read again, to three days ago. A first read
 * reaches back 480 days, 60 days a run, the next run ten minutes after the
 * last, so no Workflow runs for hours. A run that fails for a setup
 * problem marks the connection `needs_setup` and is tried again the next
 * day; one deferred by a rate limit is tried again after an hour; one
 * deferred by the day's quota the next day. A run silent six hours is
 * failed as lost. What a run read is kept whatever its end, so the next
 * starts where it stopped.
 *
 * **Pages by impressions.** Each `web` read of `by_page` also keeps here,
 * by property and Pacific day, the day's `SEARCH_PAGES_KEPT` pages with the
 * most impressions, 28 days of them after the latest held: what the daily
 * site audit asks URL Inspection about first (`../audit/`), so it never
 * reads the Iceberg tables. Pages and counts, never a visitor.
 */

import { nextDailyRead, RUN_LOST_MS } from "../ads/state.ts";
import { dayOf } from "../ads/types.ts";
import type { Sql } from "../store.ts";
import type { SearchTableKind } from "./tables.ts";
import {
	BACKFILL_GAP_MS,
	caughtUp,
	pacificDay,
	type SearchConnection,
	type SearchRun,
	type SearchRunOutcome,
} from "./types.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Runs kept per connection. */
export const SEARCH_RUNS_KEPT = 60;
/** A day's pages with the most impressions kept, by property: as many as URL Inspection allows a day. */
export const SEARCH_PAGES_KEPT = 2_000;
/** The search days pages' impressions are summed over. */
export const SEARCH_PAGE_DAYS = 28;

export class SearchState {
	private readonly sql: Sql;

	constructor(sql: Sql) {
		this.sql = sql;
		sql.exec(`CREATE TABLE IF NOT EXISTS search_connections (
			id TEXT PRIMARY KEY,
			property TEXT NOT NULL UNIQUE,
			record TEXT NOT NULL,
			sealed TEXT NOT NULL
		)`);
		sql.exec(`CREATE TABLE IF NOT EXISTS search_runs (
			id TEXT PRIMARY KEY,
			connection TEXT NOT NULL,
			started_at INTEGER NOT NULL,
			status TEXT NOT NULL,
			trigger TEXT NOT NULL,
			record TEXT NOT NULL
		)`);
		sql.exec(
			"CREATE INDEX IF NOT EXISTS search_runs_by_connection ON search_runs (connection, started_at)",
		);
		sql.exec(
			"CREATE TABLE IF NOT EXISTS search_tables (kind TEXT PRIMARY KEY, made_at INTEGER NOT NULL)",
		);
		sql.exec(`CREATE TABLE IF NOT EXISTS search_page_impressions (
			property TEXT NOT NULL,
			date TEXT NOT NULL,
			page TEXT NOT NULL,
			impressions INTEGER NOT NULL,
			PRIMARY KEY (property, date, page)
		)`);
	}

	// ---- Connections ---------------------------------------------------------------

	connections(): SearchConnection[] {
		return this.sql
			.exec<{ record: string }>("SELECT record FROM search_connections ORDER BY id")
			.toArray()
			.map((row) => JSON.parse(row.record) as SearchConnection);
	}

	connection(id: string): SearchConnection | null {
		const row = this.sql
			.exec<{ record: string }>("SELECT record FROM search_connections WHERE id = ?", id)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as SearchConnection) : null;
	}

	byProperty(property: string): SearchConnection | null {
		const row = this.sql
			.exec<{ record: string }>(
				"SELECT record FROM search_connections WHERE property = ?",
				property,
			)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as SearchConnection) : null;
	}

	sealed(id: string): string | null {
		const row = this.sql
			.exec<{ sealed: string }>("SELECT sealed FROM search_connections WHERE id = ?", id)
			.toArray()[0];
		return row?.sealed ?? null;
	}

	/** Keeps the connection; its sealed key with it where given, else as it was. */
	putConnection(connection: SearchConnection, sealed?: string): SearchConnection {
		const kept = sealed ?? this.sealed(connection.id);
		if (kept === null) throw new Error("a connection is kept with its sealed key");
		this.sql.exec(
			`INSERT INTO search_connections (id, property, record, sealed) VALUES (?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET property = excluded.property, record = excluded.record,
			   sealed = excluded.sealed`,
			connection.id,
			connection.property,
			JSON.stringify(connection),
			kept,
		);
		return connection;
	}

	/** The connection gone, its runs and pages by impressions with it: its tables' rows stay. */
	deleteConnection(id: string): void {
		const property = this.connection(id)?.property;
		if (property) this.sql.exec("DELETE FROM search_page_impressions WHERE property = ?", property);
		this.sql.exec("DELETE FROM search_runs WHERE connection = ?", id);
		this.sql.exec("DELETE FROM search_connections WHERE id = ?", id);
	}

	// ---- Runs -----------------------------------------------------------------------

	run(id: string): SearchRun | null {
		const row = this.sql
			.exec<{ record: string }>("SELECT record FROM search_runs WHERE id = ?", id)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as SearchRun) : null;
	}

	runs(connection: string, limit = 20): SearchRun[] {
		return this.sql
			.exec<{ record: string }>(
				"SELECT record FROM search_runs WHERE connection = ? ORDER BY started_at DESC, id DESC LIMIT ?",
				connection,
				limit,
			)
			.toArray()
			.map((row) => JSON.parse(row.record) as SearchRun);
	}

	running(connection: string): SearchRun | null {
		const row = this.sql
			.exec<{ record: string }>(
				"SELECT record FROM search_runs WHERE connection = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1",
				connection,
			)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as SearchRun) : null;
	}

	/** Runs started for the connection on a UTC day, of a trigger or any. */
	runsOn(connection: string, day: string, trigger?: SearchRun["trigger"]): number {
		const from = Date.parse(`${day}T00:00:00Z`);
		return (
			this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM search_runs WHERE connection = ? AND started_at >= ? AND started_at < ? AND (? IS NULL OR trigger = ?)",
					connection,
					from,
					from + DAY,
					trigger ?? null,
					trigger ?? null,
				)
				.toArray()[0]?.n ?? 0
		);
	}

	putRun(run: SearchRun): SearchRun {
		this.sql.exec(
			`INSERT INTO search_runs (id, connection, started_at, status, trigger, record) VALUES (?, ?, ?, ?, ?, ?)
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
			`DELETE FROM search_runs WHERE connection = ? AND id NOT IN (
				SELECT id FROM search_runs WHERE connection = ? ORDER BY started_at DESC, id DESC LIMIT ?
			)`,
			connection,
			connection,
			SEARCH_RUNS_KEPT,
		);
	}

	// ---- Tables -------------------------------------------------------------------

	tablesMade(): Set<SearchTableKind> {
		return new Set(
			this.sql
				.exec<{ kind: string }>("SELECT kind FROM search_tables")
				.toArray()
				.map((row) => row.kind as SearchTableKind),
		);
	}

	markTables(kinds: readonly SearchTableKind[], now: number): void {
		for (const kind of kinds)
			this.sql.exec(
				"INSERT INTO search_tables (kind, made_at) VALUES (?, ?) ON CONFLICT (kind) DO NOTHING",
				kind,
				now,
			);
	}

	// ---- Pages by impressions -------------------------------------------------------

	/**
	 * A property's day of pages, replacing what the day held: the
	 * `SEARCH_PAGES_KEPT` with the most impressions. Days more than
	 * `SEARCH_PAGE_DAYS` before the latest held are dropped.
	 */
	putPageImpressions(
		property: string,
		date: string,
		pages: ReadonlyArray<readonly [string, number]>,
	): void {
		this.sql.exec(
			"DELETE FROM search_page_impressions WHERE property = ? AND date = ?",
			property,
			date,
		);
		const kept = [...pages]
			.filter(([, impressions]) => impressions > 0)
			.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
			.slice(0, SEARCH_PAGES_KEPT);
		for (const [page, impressions] of kept)
			this.sql.exec(
				`INSERT INTO search_page_impressions (property, date, page, impressions) VALUES (?, ?, ?, ?)
				 ON CONFLICT (property, date, page) DO UPDATE SET impressions = excluded.impressions`,
				property,
				date,
				page,
				impressions,
			);
		const latest = this.sql
			.exec<{ date: string | null }>(
				"SELECT max(date) AS date FROM search_page_impressions WHERE property = ?",
				property,
			)
			.toArray()[0]?.date;
		if (latest)
			this.sql.exec(
				"DELETE FROM search_page_impressions WHERE property = ? AND date <= ?",
				property,
				new Date(Date.parse(`${latest}T00:00:00Z`) - SEARCH_PAGE_DAYS * DAY)
					.toISOString()
					.slice(0, 10),
			);
	}

	/**
	 * The pages with the most impressions over a property's last
	 * `SEARCH_PAGE_DAYS` days held, of the properties named, `limit` at most.
	 */
	topPages(
		properties: readonly string[],
		limit: number,
	): Array<{ property: string; page: string; impressions: number }> {
		if (properties.length === 0 || limit <= 0) return [];
		return this.sql
			.exec<{ property: string; page: string; impressions: number }>(
				`SELECT property, page, sum(impressions) AS impressions FROM search_page_impressions
				 WHERE property IN (${properties.map(() => "?").join(", ")})
				 GROUP BY property, page ORDER BY impressions DESC, page LIMIT ?`,
				...properties,
				limit,
			)
			.toArray()
			.map((row) => ({
				property: row.property,
				page: row.page,
				impressions: Number(row.impressions),
			}));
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

	/** The outcome kept on the run and the connection, what it read kept, and when it is read next. */
	finish(runId: string, outcome: SearchRunOutcome, now: number): SearchRun | null {
		const run = this.run(runId);
		if (!run || run.status !== "running") return run;
		const finished: SearchRun = {
			...run,
			status: outcome.status,
			finished_at: now,
			rows: outcome.rows,
			requests: outcome.requests,
			error: outcome.status === "completed" ? null : outcome.error,
		};
		this.putRun(finished);
		const connection = this.connection(run.connection);
		if (!connection) return finished;
		const next: SearchConnection = {
			...connection,
			read_through: { ...connection.read_through },
			updated_at: now,
		};
		// What it read, kept whatever its end: the next run starts there.
		for (const [type, day] of Object.entries(outcome.through)) {
			const kept = next.read_through[type as keyof typeof next.read_through];
			if (day && (!kept || day > kept))
				next.read_through[type as keyof typeof next.read_through] = day;
		}
		if (outcome.sitemaps_read) next.sitemaps_day = dayOf(now);
		const daily = nextDailyRead(connection.id, now);
		const paused = connection.status === "paused";
		if (outcome.status === "completed") {
			if (!paused) next.status = "active";
			next.setup = null;
			next.last_success_at = now;
			if (!paused)
				next.next_read_at = caughtUp(next, pacificDay(now)) ? daily : now + BACKFILL_GAP_MS;
		} else if (outcome.status === "failed") {
			if (outcome.setup && !paused) {
				next.status = "needs_setup";
				next.setup = outcome.error;
			}
			if (!paused) next.next_read_at = daily;
		} else if (!paused) {
			next.next_read_at =
				outcome.retry_after_ms > 0
					? Math.min(now + Math.max(HOUR, outcome.retry_after_ms), daily)
					: daily;
		}
		this.putConnection(next);
		this.prune(connection.id);
		return finished;
	}
}
