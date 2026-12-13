/**
 * A project's AI visibility as its ad accounts object keeps it (API.md
 * §5.72), in that object's SQLite beside its ad accounts, Search Console
 * properties, site audit and Bing connections: the providers connected
 * (each key sealed), the hourly cron's last config, when each prompt was
 * last checked, each day's spending, the runs, and the checks recorded but
 * not yet written to `ai_visibility_checks`. No Durable Object class is
 * added.
 */

import type { Sql } from "../store.ts";
import {
	AI_RUN_LOST_MS,
	type AiCheck,
	type AiProvider,
	type AiProviderConnection,
	type AiVisibilityConfig,
	type AiVisibilityRun,
} from "./types.ts";

const DAY = 86_400_000;
/** Runs kept. */
export const AI_RUNS_KEPT = 60;

export class AiState {
	private readonly sql: Sql;

	constructor(sql: Sql) {
		this.sql = sql;
		sql.exec(`CREATE TABLE IF NOT EXISTS ai_providers (
			provider TEXT PRIMARY KEY,
			record TEXT NOT NULL,
			sealed TEXT NOT NULL
		)`);
		sql.exec(
			"CREATE TABLE IF NOT EXISTS ai_config (k TEXT PRIMARY KEY, record TEXT NOT NULL, updated_at INTEGER NOT NULL)",
		);
		sql.exec(
			"CREATE TABLE IF NOT EXISTS ai_checked (prompt_id TEXT PRIMARY KEY, last_checked_at INTEGER NOT NULL)",
		);
		sql.exec(`CREATE TABLE IF NOT EXISTS ai_runs (
			id TEXT PRIMARY KEY,
			day TEXT NOT NULL,
			trigger TEXT NOT NULL,
			started_at INTEGER NOT NULL,
			status TEXT NOT NULL,
			record TEXT NOT NULL
		)`);
		sql.exec(
			"CREATE TABLE IF NOT EXISTS ai_spend (day TEXT PRIMARY KEY, usd REAL NOT NULL, calls INTEGER NOT NULL)",
		);
		sql.exec(
			"CREATE TABLE IF NOT EXISTS ai_pending (check_id TEXT PRIMARY KEY, run TEXT NOT NULL, record TEXT NOT NULL)",
		);
		sql.exec(
			"CREATE TABLE IF NOT EXISTS ai_tables (kind TEXT PRIMARY KEY, made_at INTEGER NOT NULL)",
		);
	}

	// ---- Providers ------------------------------------------------------------------

	providers(): AiProviderConnection[] {
		return this.sql
			.exec<{ record: string }>("SELECT record FROM ai_providers ORDER BY provider")
			.toArray()
			.map((row) => JSON.parse(row.record) as AiProviderConnection);
	}

	provider(provider: AiProvider): AiProviderConnection | null {
		const row = this.sql
			.exec<{ record: string }>("SELECT record FROM ai_providers WHERE provider = ?", provider)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as AiProviderConnection) : null;
	}

	sealed(provider: AiProvider): string | null {
		return (
			this.sql
				.exec<{ sealed: string }>("SELECT sealed FROM ai_providers WHERE provider = ?", provider)
				.toArray()[0]?.sealed ?? null
		);
	}

	/** Keeps the connection; its sealed key with it where given, else as it was. */
	putProvider(connection: AiProviderConnection, sealed?: string): AiProviderConnection {
		const kept = sealed ?? this.sealed(connection.provider);
		if (kept === null) throw new Error("a provider is kept with its sealed key");
		this.sql.exec(
			`INSERT INTO ai_providers (provider, record, sealed) VALUES (?, ?, ?)
			 ON CONFLICT (provider) DO UPDATE SET record = excluded.record, sealed = excluded.sealed`,
			connection.provider,
			JSON.stringify(connection),
			kept,
		);
		return connection;
	}

	deleteProvider(provider: AiProvider): void {
		this.sql.exec("DELETE FROM ai_providers WHERE provider = ?", provider);
	}

	// ---- Config ---------------------------------------------------------------------

	config(): AiVisibilityConfig | null {
		const row = this.sql
			.exec<{ record: string }>("SELECT record FROM ai_config WHERE k = 'config'")
			.toArray()[0];
		return row ? (JSON.parse(row.record) as AiVisibilityConfig) : null;
	}

	putConfig(config: AiVisibilityConfig | null, now: number): void {
		if (!config) {
			this.sql.exec("DELETE FROM ai_config WHERE k = 'config'");
			return;
		}
		this.sql.exec(
			`INSERT INTO ai_config (k, record, updated_at) VALUES ('config', ?, ?)
			 ON CONFLICT (k) DO UPDATE SET record = excluded.record, updated_at = excluded.updated_at`,
			JSON.stringify(config),
			now,
		);
	}

	// ---- Prompts checked ------------------------------------------------------------

	/** When each prompt was last checked, epoch ms, by its id. */
	checkedAt(): Map<string, number> {
		return new Map(
			this.sql
				.exec<{ prompt_id: string; last_checked_at: number }>(
					"SELECT prompt_id, last_checked_at FROM ai_checked",
				)
				.toArray()
				.map((row) => [row.prompt_id, row.last_checked_at]),
		);
	}

	markChecked(promptId: string, at: number): void {
		this.sql.exec(
			`INSERT INTO ai_checked (prompt_id, last_checked_at) VALUES (?, ?)
			 ON CONFLICT (prompt_id) DO UPDATE SET last_checked_at = max(last_checked_at, excluded.last_checked_at)`,
			promptId,
			at,
		);
	}

	// ---- Spending -------------------------------------------------------------------

	spent(day: string): { usd: number; calls: number } {
		const row = this.sql
			.exec<{ usd: number; calls: number }>("SELECT usd, calls FROM ai_spend WHERE day = ?", day)
			.toArray()[0];
		return row ? { usd: row.usd, calls: row.calls } : { usd: 0, calls: 0 };
	}

	spend(day: string, usd: number): void {
		this.sql.exec(
			`INSERT INTO ai_spend (day, usd, calls) VALUES (?, ?, 1)
			 ON CONFLICT (day) DO UPDATE SET usd = usd + excluded.usd, calls = calls + 1`,
			day,
			usd,
		);
		// Ninety days of spending are kept.
		const oldest = new Date(Date.parse(`${day}T00:00:00Z`) - 90 * DAY).toISOString().slice(0, 10);
		this.sql.exec("DELETE FROM ai_spend WHERE day < ?", oldest);
	}

	// ---- Runs -----------------------------------------------------------------------

	run(id: string): AiVisibilityRun | null {
		const row = this.sql
			.exec<{ record: string }>("SELECT record FROM ai_runs WHERE id = ?", id)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as AiVisibilityRun) : null;
	}

	runs(limit = 20): AiVisibilityRun[] {
		return this.sql
			.exec<{ record: string }>(
				"SELECT record FROM ai_runs ORDER BY started_at DESC, id DESC LIMIT ?",
				limit,
			)
			.toArray()
			.map((row) => JSON.parse(row.record) as AiVisibilityRun);
	}

	running(): AiVisibilityRun | null {
		const row = this.sql
			.exec<{ record: string }>(
				"SELECT record FROM ai_runs WHERE status = 'running' ORDER BY started_at DESC LIMIT 1",
			)
			.toArray()[0];
		return row ? (JSON.parse(row.record) as AiVisibilityRun) : null;
	}

	/** Runs started on a UTC day, of a trigger or any. */
	runsOn(day: string, trigger?: AiVisibilityRun["trigger"]): number {
		return (
			this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM ai_runs WHERE day = ? AND (? IS NULL OR trigger = ?)",
					day,
					trigger ?? null,
					trigger ?? null,
				)
				.toArray()[0]?.n ?? 0
		);
	}

	putRun(run: AiVisibilityRun): AiVisibilityRun {
		this.sql.exec(
			`INSERT INTO ai_runs (id, day, trigger, started_at, status, record) VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET status = excluded.status, record = excluded.record`,
			run.id,
			run.day,
			run.trigger,
			run.started_at,
			run.status,
			JSON.stringify(run),
		);
		this.sql.exec(
			`DELETE FROM ai_runs WHERE id NOT IN (
				SELECT id FROM ai_runs ORDER BY started_at DESC, id DESC LIMIT ?
			)`,
			AI_RUNS_KEPT,
		);
		return run;
	}

	/** A running run silent too long, failed as lost. */
	loseSilent(now: number): void {
		const running = this.running();
		if (!running || running.updated_at + AI_RUN_LOST_MS > now) return;
		this.putRun({
			...running,
			status: "failed",
			finished_at: now,
			error: {
				code: "run_lost",
				message: "the run said nothing for two hours",
				fix: "Nothing: the checks it recorded are kept, and tomorrow's run asks the prompts it did not.",
			},
		});
	}

	// ---- Checks not yet written -------------------------------------------------------

	/** Keeps a check to write; false where it is kept already. */
	addPending(check: AiCheck): boolean {
		const before =
			this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM ai_pending WHERE check_id = ?",
					check.check_id,
				)
				.toArray()[0]?.n ?? 0;
		if (before > 0) return false;
		this.sql.exec(
			"INSERT INTO ai_pending (check_id, run, record) VALUES (?, ?, ?)",
			check.check_id,
			check.run,
			JSON.stringify(check),
		);
		return true;
	}

	pending(limit: number): AiCheck[] {
		return this.sql
			.exec<{ record: string }>("SELECT record FROM ai_pending ORDER BY check_id LIMIT ?", limit)
			.toArray()
			.map((row) => JSON.parse(row.record) as AiCheck);
	}

	dropPending(ids: readonly string[]): void {
		for (const id of ids) this.sql.exec("DELETE FROM ai_pending WHERE check_id = ?", id);
	}

	// ---- The table ------------------------------------------------------------------

	tableMade(): boolean {
		return (
			(this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM ai_tables").toArray()[0]?.n ?? 0) > 0
		);
	}

	markTable(now: number): void {
		this.sql.exec(
			"INSERT INTO ai_tables (kind, made_at) VALUES ('checks', ?) ON CONFLICT (kind) DO NOTHING",
			now,
		);
	}
}
