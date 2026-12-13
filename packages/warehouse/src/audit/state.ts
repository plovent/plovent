/**
 * A project's site audit as its ad accounts object keeps it (API.md §5.72),
 * in the same SQLite, so no Durable Object class is added: what it reads
 * (the hosts and pages a day the hourly cron last gave), the sitemap URLs
 * it rotates through with when each was last fetched, its runs, and the
 * tables it made. Nothing here names a visitor.
 */

import type { Sql } from "../store.ts";
import type { AuditTableKind } from "./tables.ts";
import { AUDIT_URLS_KEPT, type AuditConfig, type AuditRun, type AuditUrl } from "./types.ts";

const DAY = 86_400_000;
/** Runs kept. */
export const AUDIT_RUNS_KEPT = 60;
/** A URL no sitemap has listed for this long is forgotten. */
export const AUDIT_URL_FORGOTTEN_DAYS = 30;

export class AuditState {
	private readonly sql: Sql;

	constructor(sql: Sql) {
		this.sql = sql;
		sql.exec(
			"CREATE TABLE IF NOT EXISTS audit_config (key TEXT PRIMARY KEY, record TEXT NOT NULL)",
		);
		sql.exec(`CREATE TABLE IF NOT EXISTS audit_urls (
			url TEXT PRIMARY KEY,
			host TEXT NOT NULL,
			sitemap TEXT NOT NULL,
			lastmod TEXT,
			first_listed INTEGER NOT NULL,
			listed_day TEXT NOT NULL,
			last_fetched INTEGER
		)`);
		sql.exec(
			"CREATE INDEX IF NOT EXISTS audit_urls_by_turn ON audit_urls (listed_day, last_fetched)",
		);
		sql.exec(`CREATE TABLE IF NOT EXISTS audit_runs (
			id TEXT PRIMARY KEY,
			started_at INTEGER NOT NULL,
			status TEXT NOT NULL,
			record TEXT NOT NULL
		)`);
		sql.exec(
			"CREATE TABLE IF NOT EXISTS audit_tables (kind TEXT PRIMARY KEY, made_at INTEGER NOT NULL)",
		);
	}

	// ---- What it reads ------------------------------------------------------------

	config(): AuditConfig | null {
		const row = this.sql
			.exec<{ record: string }>("SELECT record FROM audit_config WHERE key = 'config'")
			.toArray()[0];
		return row ? (JSON.parse(row.record) as AuditConfig) : null;
	}

	putConfig(config: AuditConfig | null): void {
		if (!config) {
			this.sql.exec("DELETE FROM audit_config WHERE key = 'config'");
			return;
		}
		this.sql.exec(
			"INSERT INTO audit_config (key, record) VALUES ('config', ?) ON CONFLICT (key) DO UPDATE SET record = excluded.record",
			JSON.stringify(config),
		);
	}

	// ---- Its sitemap URLs ------------------------------------------------------------

	/** URLs kept, listed lately or not. */
	urlCount(): number {
		return (
			this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM audit_urls").toArray()[0]?.n ?? 0
		);
	}

	/**
	 * The URLs a run's sitemaps listed, kept as listed on `day`: a new one
	 * from now, one kept its sitemap and `lastmod` brought up to date. Past
	 * `AUDIT_URLS_KEPT`, a new one is not kept. URLs no sitemap listed for
	 * 30 days are forgotten. The number kept new.
	 */
	list(urls: readonly AuditUrl[], day: string, now: number): number {
		this.sql.exec(
			"DELETE FROM audit_urls WHERE listed_day < ?",
			new Date(Date.parse(`${day}T00:00:00Z`) - AUDIT_URL_FORGOTTEN_DAYS * DAY)
				.toISOString()
				.slice(0, 10),
		);
		let room = AUDIT_URLS_KEPT - this.urlCount();
		let added = 0;
		for (const one of urls) {
			const kept = this.sql
				.exec<{ n: number }>("SELECT count(*) AS n FROM audit_urls WHERE url = ?", one.url)
				.toArray()[0]?.n;
			if (kept) {
				this.sql.exec(
					"UPDATE audit_urls SET host = ?, sitemap = ?, lastmod = ?, listed_day = ? WHERE url = ?",
					one.host,
					one.sitemap,
					one.lastmod,
					day,
					one.url,
				);
				continue;
			}
			if (room <= 0) continue;
			this.sql.exec(
				"INSERT INTO audit_urls (url, host, sitemap, lastmod, first_listed, listed_day, last_fetched) VALUES (?, ?, ?, ?, ?, ?, NULL)",
				one.url,
				one.host,
				one.sitemap,
				one.lastmod,
				now,
				day,
			);
			room -= 1;
			added += 1;
		}
		return added;
	}

	/**
	 * The URLs listed on `day` to fetch next, `limit` at most: those never
	 * fetched first, the first listed first; then the longest since fetched.
	 */
	turn(day: string, limit: number): AuditUrl[] {
		return this.sql
			.exec<{ url: string; host: string; sitemap: string; lastmod: string | null }>(
				`SELECT url, host, sitemap, lastmod FROM audit_urls WHERE listed_day = ?
				 ORDER BY last_fetched IS NOT NULL, last_fetched, first_listed, url LIMIT ?`,
				day,
				limit,
			)
			.toArray()
			.map((row) => ({
				url: row.url,
				host: row.host,
				sitemap: row.sitemap,
				lastmod: row.lastmod ?? null,
			}));
	}

	fetched(urls: readonly string[], at: number): void {
		for (const url of urls)
			this.sql.exec("UPDATE audit_urls SET last_fetched = ? WHERE url = ?", at, url);
	}

	/** When a URL was last fetched; null where it never was or is not kept. */
	lastFetched(url: string): number | null {
		return (
			this.sql
				.exec<{
					last_fetched: number | null;
				}>("SELECT last_fetched FROM audit_urls WHERE url = ?", url)
				.toArray()[0]?.last_fetched ?? null
		);
	}

	// ---- Runs ------------------------------------------------------------------------

	run(id: string): AuditRun | null {
		const row = this.sql
			.exec<{ record: string }>("SELECT record FROM audit_runs WHERE id = ?", id)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as AuditRun) : null;
	}

	runs(limit = 10): AuditRun[] {
		return this.sql
			.exec<{ record: string }>(
				"SELECT record FROM audit_runs ORDER BY started_at DESC, id DESC LIMIT ?",
				limit,
			)
			.toArray()
			.map((row) => JSON.parse(row.record) as AuditRun);
	}

	running(): AuditRun | null {
		const row = this.sql
			.exec<{ record: string }>(
				"SELECT record FROM audit_runs WHERE status = 'running' ORDER BY started_at DESC LIMIT 1",
			)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as AuditRun) : null;
	}

	/** Runs started on a UTC day. */
	runsOn(day: string): number {
		const from = Date.parse(`${day}T00:00:00Z`);
		return (
			this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM audit_runs WHERE started_at >= ? AND started_at < ?",
					from,
					from + DAY,
				)
				.toArray()[0]?.n ?? 0
		);
	}

	putRun(run: AuditRun): AuditRun {
		this.sql.exec(
			`INSERT INTO audit_runs (id, started_at, status, record) VALUES (?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET status = excluded.status, record = excluded.record`,
			run.id,
			run.started_at,
			run.status,
			JSON.stringify(run),
		);
		this.sql.exec(
			`DELETE FROM audit_runs WHERE id NOT IN (
				SELECT id FROM audit_runs ORDER BY started_at DESC, id DESC LIMIT ?
			)`,
			AUDIT_RUNS_KEPT,
		);
		return run;
	}

	// ---- Tables --------------------------------------------------------------------

	tablesMade(): Set<AuditTableKind> {
		return new Set(
			this.sql
				.exec<{ kind: string }>("SELECT kind FROM audit_tables")
				.toArray()
				.map((row) => row.kind as AuditTableKind),
		);
	}

	markTables(kinds: readonly AuditTableKind[], now: number): void {
		for (const kind of kinds)
			this.sql.exec(
				"INSERT INTO audit_tables (kind, made_at) VALUES (?, ?) ON CONFLICT (kind) DO NOTHING",
				kind,
				now,
			);
	}
}
