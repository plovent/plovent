/**
 * A project's site audit as its ad accounts object keeps it (API.md §5.72),
 * in the same SQLite, so no Durable Object class is added: what it reads
 * (the hosts and pages a day the hourly cron last gave), the sitemap URLs
 * it rotates through with when each was last fetched, its runs, and the
 * tables it made; and for URL Inspection, each URL's own findings at its
 * latest fetch and when Google was last asked about it, with the findings
 * it had then; and for IndexNow, the day it was taken as on, the URLs
 * waiting to be posted, and its posts. Nothing here names a visitor.
 */

import type { Sql } from "../store.ts";
import {
	INDEXNOW_PENDING_DAYS,
	INDEXNOW_POSTS_KEPT,
	type IndexNowPost,
	lastmodMoved,
} from "./indexnow.ts";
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
		sql.exec(`CREATE TABLE IF NOT EXISTS audit_url_findings (
			url TEXT PRIMARY KEY,
			kinds TEXT NOT NULL,
			found_at INTEGER NOT NULL
		)`);
		sql.exec(`CREATE TABLE IF NOT EXISTS audit_inspected (
			url TEXT PRIMARY KEY,
			inspected_day TEXT NOT NULL,
			inspected_at INTEGER NOT NULL,
			kinds TEXT NOT NULL
		)`);
		sql.exec(`CREATE TABLE IF NOT EXISTS audit_indexnow_pending (
			url TEXT PRIMARY KEY,
			host TEXT NOT NULL,
			since INTEGER NOT NULL
		)`);
		sql.exec(`CREATE TABLE IF NOT EXISTS audit_indexnow_posts (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			at INTEGER NOT NULL,
			record TEXT NOT NULL
		)`);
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
	 * 30 days are forgotten. The URLs kept new, and those whose `lastmod`
	 * moved (`lastmodMoved`).
	 */
	list(
		urls: readonly AuditUrl[],
		day: string,
		now: number,
	): { added: AuditUrl[]; moved: AuditUrl[] } {
		this.sql.exec(
			"DELETE FROM audit_urls WHERE listed_day < ?",
			new Date(Date.parse(`${day}T00:00:00Z`) - AUDIT_URL_FORGOTTEN_DAYS * DAY)
				.toISOString()
				.slice(0, 10),
		);
		let room = AUDIT_URLS_KEPT - this.urlCount();
		const added: AuditUrl[] = [];
		const moved: AuditUrl[] = [];
		for (const one of urls) {
			const kept = this.sql
				.exec<{ lastmod: string | null }>("SELECT lastmod FROM audit_urls WHERE url = ?", one.url)
				.toArray()[0];
			if (kept) {
				if (lastmodMoved(kept.lastmod ?? null, one.lastmod)) moved.push(one);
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
			added.push(one);
		}
		return { added, moved };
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

	// ---- URL Inspection ------------------------------------------------------------

	/** A URL's own findings at its latest fetch, kept; none, forgotten. */
	putFindings(url: string, kinds: readonly string[], at: number): void {
		if (kinds.length === 0) {
			this.sql.exec("DELETE FROM audit_url_findings WHERE url = ?", url);
			return;
		}
		this.sql.exec(
			`INSERT INTO audit_url_findings (url, kinds, found_at) VALUES (?, ?, ?)
			 ON CONFLICT (url) DO UPDATE SET kinds = excluded.kinds, found_at = excluded.found_at`,
			url,
			JSON.stringify([...new Set(kinds)].sort()),
			at,
		);
	}

	/** Each URL with findings, its kinds, the latest found first. */
	urlFindings(): Array<{ url: string; kinds: string[] }> {
		return this.sql
			.exec<{ url: string; kinds: string }>(
				"SELECT url, kinds FROM audit_url_findings ORDER BY found_at DESC, url",
			)
			.toArray()
			.map((row) => ({ url: row.url, kinds: JSON.parse(row.kinds) as string[] }));
	}

	/** A URL's own findings, as last fetched. */
	findingsOf(url: string): string[] {
		const row = this.sql
			.exec<{ kinds: string }>("SELECT kinds FROM audit_url_findings WHERE url = ?", url)
			.toArray()[0];
		return row ? (JSON.parse(row.kinds) as string[]) : [];
	}

	/** When each URL was last inspected, and the findings it had then. */
	inspected(): Map<string, { day: string; kinds: string[] }> {
		return new Map(
			this.sql
				.exec<{ url: string; inspected_day: string; kinds: string }>(
					"SELECT url, inspected_day, kinds FROM audit_inspected",
				)
				.toArray()
				.map((row) => [
					row.url,
					{ day: row.inspected_day, kinds: JSON.parse(row.kinds) as string[] },
				]),
		);
	}

	/** A URL inspected on `day`, with the findings it had. */
	markInspected(url: string, day: string, at: number): void {
		this.sql.exec(
			`INSERT INTO audit_inspected (url, inspected_day, inspected_at, kinds) VALUES (?, ?, ?, ?)
			 ON CONFLICT (url) DO UPDATE SET inspected_day = excluded.inspected_day,
			   inspected_at = excluded.inspected_at, kinds = excluded.kinds`,
			url,
			day,
			at,
			JSON.stringify(this.findingsOf(url)),
		);
	}

	/** The sitemap URLs listed on `day`, never inspected first, then those inspected longest ago. */
	listedByInspection(day: string): Array<{ url: string; sitemap: string }> {
		return this.sql
			.exec<{ url: string; sitemap: string }>(
				`SELECT u.url AS url, u.sitemap AS sitemap FROM audit_urls u
				 LEFT JOIN audit_inspected i ON i.url = u.url
				 WHERE u.listed_day = ?
				 ORDER BY i.inspected_at IS NOT NULL, i.inspected_at, u.first_listed, u.url`,
				day,
			)
			.toArray();
	}

	/** The sitemap that listed a URL, where one did. */
	sitemapOf(url: string): string | null {
		return (
			this.sql
				.exec<{ sitemap: string }>("SELECT sitemap FROM audit_urls WHERE url = ?", url)
				.toArray()[0]?.sitemap ?? null
		);
	}

	/** Findings and inspections of URLs no longer kept, and inspections older than `before`, forgotten. */
	forgetInspections(before: number): void {
		this.sql.exec("DELETE FROM audit_url_findings WHERE url NOT IN (SELECT url FROM audit_urls)");
		this.sql.exec("DELETE FROM audit_inspected WHERE inspected_at < ?", before);
	}

	// ---- IndexNow ------------------------------------------------------------------------

	/** The key IndexNow was taken as on with, and the day it was: null while it is off. */
	indexNowBaseline(): { key: string; day: string } | null {
		const row = this.sql
			.exec<{ record: string }>("SELECT record FROM audit_config WHERE key = 'indexnow'")
			.toArray()[0];
		return row ? (JSON.parse(row.record) as { key: string; day: string }) : null;
	}

	/** IndexNow taken as on from `day` with `key`, nothing waiting; or, given null, off, nothing waiting. */
	putIndexNowBaseline(baseline: { key: string; day: string } | null): void {
		this.sql.exec("DELETE FROM audit_indexnow_pending");
		if (!baseline) {
			this.sql.exec("DELETE FROM audit_config WHERE key = 'indexnow'");
			return;
		}
		this.sql.exec(
			"INSERT INTO audit_config (key, record) VALUES ('indexnow', ?) ON CONFLICT (key) DO UPDATE SET record = excluded.record",
			JSON.stringify(baseline),
		);
	}

	/**
	 * URLs to post, each kept once from when it first waited; those no
	 * sitemap lists any more, and those waiting past `INDEXNOW_PENDING_DAYS`,
	 * dropped. The number waiting.
	 */
	putPending(urls: readonly AuditUrl[], now: number): number {
		for (const one of urls)
			this.sql.exec(
				"INSERT INTO audit_indexnow_pending (url, host, since) VALUES (?, ?, ?) ON CONFLICT (url) DO NOTHING",
				one.url,
				one.host,
				now,
			);
		this.sql.exec(
			"DELETE FROM audit_indexnow_pending WHERE url NOT IN (SELECT url FROM audit_urls) OR since < ?",
			now - INDEXNOW_PENDING_DAYS * DAY,
		);
		return this.pendingCount();
	}

	pendingCount(): number {
		return (
			this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM audit_indexnow_pending").toArray()[0]
				?.n ?? 0
		);
	}

	/** Each host's URLs waiting, the longest waiting first, `perHost` a host at most. */
	pendingByHost(perHost: number): Array<{ host: string; urls: string[] }> {
		const hosts = new Map<string, string[]>();
		for (const row of this.sql
			.exec<{ url: string; host: string }>(
				"SELECT url, host FROM audit_indexnow_pending ORDER BY host, since, url",
			)
			.toArray()) {
			const urls = hosts.get(row.host) ?? [];
			if (urls.length < perHost) urls.push(row.url);
			hosts.set(row.host, urls);
		}
		return [...hosts].map(([host, urls]) => ({ host, urls }));
	}

	/** URLs no longer waiting: posted, or refused for good. */
	dropPending(urls: readonly string[]): void {
		for (const url of urls) this.sql.exec("DELETE FROM audit_indexnow_pending WHERE url = ?", url);
	}

	/** A post kept, the oldest past `INDEXNOW_POSTS_KEPT` forgotten. */
	putPost(post: IndexNowPost): void {
		this.sql.exec(
			"INSERT INTO audit_indexnow_posts (at, record) VALUES (?, ?)",
			post.at,
			JSON.stringify(post),
		);
		this.sql.exec(
			`DELETE FROM audit_indexnow_posts WHERE id NOT IN (
				SELECT id FROM audit_indexnow_posts ORDER BY at DESC, id DESC LIMIT ?
			)`,
			INDEXNOW_POSTS_KEPT,
		);
	}

	/** The posts kept, the latest first. */
	posts(limit = 20): IndexNowPost[] {
		return this.sql
			.exec<{ record: string }>(
				"SELECT record FROM audit_indexnow_posts ORDER BY at DESC, id DESC LIMIT ?",
				limit,
			)
			.toArray()
			.map((row) => JSON.parse(row.record) as IndexNowPost);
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
