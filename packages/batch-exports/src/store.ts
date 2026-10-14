/**
 * A project's batch exports, their runs, backfills and logs, as PostHog's
 * Postgres rows keep them (`products/batch_exports/backend/models/
 * batch_export.py` at `6e7cc9f`, MIT), in one Durable Object's SQLite; and
 * the schedule PostHog keeps in Temporal: a watermark per export, the end
 * of the last run made, from which the object's alarm makes each run due.
 */

import { containsText } from "@plovent/schema";
import { dueRuns, intervalMs, type Schedule, SETTLE_MS } from "./interval.ts";
import type { Integration } from "./integrations.ts";
import type { BatchExport, Backfill, Run, RunStatus } from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS exports (
	id TEXT PRIMARY KEY,
	doc TEXT NOT NULL,
	watermark INTEGER,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
	id TEXT PRIMARY KEY,
	export_id TEXT NOT NULL,
	status TEXT NOT NULL,
	records_completed INTEGER,
	records_failed INTEGER,
	bytes_exported INTEGER,
	latest_error TEXT,
	data_interval_start INTEGER,
	data_interval_end INTEGER NOT NULL,
	records_total_count INTEGER,
	backfill_id TEXT,
	created_at INTEGER NOT NULL,
	finished_at INTEGER,
	last_updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_by_export ON runs (export_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS runs_by_interval ON runs (export_id, data_interval_end, ifnull(backfill_id, ''));
CREATE TABLE IF NOT EXISTS backfills (
	id TEXT PRIMARY KEY,
	export_id TEXT NOT NULL,
	status TEXT NOT NULL,
	start_at INTEGER,
	end_at INTEGER,
	next_start INTEGER,
	total_records_count INTEGER,
	adjusted_start_at INTEGER,
	created_at INTEGER NOT NULL,
	finished_at INTEGER,
	last_updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS logs (
	export_id TEXT NOT NULL,
	instance_id TEXT NOT NULL,
	timestamp INTEGER NOT NULL,
	level TEXT NOT NULL,
	message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS logs_by_export ON logs (export_id, timestamp);
CREATE TABLE IF NOT EXISTS integrations (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	kind TEXT NOT NULL,
	name TEXT NOT NULL,
	doc TEXT NOT NULL,
	UNIQUE (kind, name)
);
`;

/** The SQL a Durable Object runs, which `node:sqlite` can stand in for. */
export interface Sql {
	exec<T extends Record<string, SqlStorageValue>>(
		query: string,
		...bindings: unknown[]
	): { toArray(): T[] };
}

/** Logs are kept 30 days. */
export const LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The most of any text a run keeps, its `latest_error` and each log line:
 * 10,000 characters, as PostHog cuts a destination's log lines
 * (`MAX_LOG_LENGTH`, nodejs/src/cdp/utils.ts at 019dfc5109). PostHog keeps a
 * run's error whole, in Postgres; here a row holds 2 MB, and an
 * S3-compatible server's `<Message>` is whatever it sends.
 */
export const MAX_KEPT_TEXT = 10_000;
const CUT_MARK = "... (truncated)";

/** Text cut to `MAX_KEPT_TEXT` characters, the cut marked, never inside a surrogate pair. */
export function keptText(text: string): string {
	if (text.length <= MAX_KEPT_TEXT) return text;
	let end = MAX_KEPT_TEXT - CUT_MARK.length;
	if ((text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
	return text.slice(0, end) + CUT_MARK;
}
/** Runs a schedule makes due at once, should many be missed. */
const CATCH_UP = 24;

/** How an export's runs are listed: PostHog's two orderings, each with its own window, in epoch ms. */
export interface RunsQuery {
	limit?: number;
	statuses?: readonly string[];
	/** When the runs were made. */
	after?: number;
	before?: number;
	/** Their intervals. */
	start?: number;
	end?: number;
	ordering?: "created_at" | "-created_at" | "data_interval_start" | "-data_interval_start";
}

interface RunRow {
	id: string;
	export_id: string;
	status: string;
	records_completed: number | null;
	records_failed: number | null;
	bytes_exported: number | null;
	latest_error: string | null;
	data_interval_start: number | null;
	data_interval_end: number;
	records_total_count: number | null;
	backfill_id: string | null;
	created_at: number;
	finished_at: number | null;
	last_updated_at: number;
	[column: string]: SqlStorageValue;
}

interface BackfillRow {
	id: string;
	export_id: string;
	status: string;
	start_at: number | null;
	end_at: number | null;
	next_start: number | null;
	total_records_count: number | null;
	adjusted_start_at: number | null;
	created_at: number;
	finished_at: number | null;
	last_updated_at: number;
	[column: string]: SqlStorageValue;
}

const runOf = (row: RunRow): Run => ({
	id: row.id,
	batch_export_id: row.export_id,
	status: row.status as RunStatus,
	records_completed: row.records_completed,
	records_failed: row.records_failed,
	bytes_exported: row.bytes_exported,
	latest_error: row.latest_error,
	data_interval_start: row.data_interval_start,
	data_interval_end: row.data_interval_end,
	records_total_count: row.records_total_count,
	backfill_id: row.backfill_id,
	created_at: row.created_at,
	finished_at: row.finished_at,
	last_updated_at: row.last_updated_at,
});

const backfillOf = (row: BackfillRow): Backfill => ({
	id: row.id,
	batch_export_id: row.export_id,
	status: row.status as Backfill["status"],
	start_at: row.start_at,
	end_at: row.end_at,
	total_records_count: row.total_records_count,
	adjusted_start_at: row.adjusted_start_at,
	created_at: row.created_at,
	finished_at: row.finished_at,
	last_updated_at: row.last_updated_at,
});

/** The schedule an export keeps. */
export function scheduleOf(exported: BatchExport): Schedule {
	return {
		interval: exported.interval,
		timezone: exported.timezone,
		offsetHour:
			exported.interval_offset === null ? 0 : Math.floor(exported.interval_offset / 3600) % 24,
		offsetDay:
			exported.interval === "week" && exported.interval_offset !== null
				? Math.floor(exported.interval_offset / 86_400)
				: 0,
		startAt: exported.start_at,
		endAt: exported.end_at,
	};
}

/** The object's tables and what is done with them. */
export class BatchExportsState {
	readonly sql: Sql;

	constructor(sql: Sql) {
		this.sql = sql;
		for (const statement of SCHEMA.split(";")
			.map((part) => part.trim())
			.filter(Boolean))
			sql.exec(statement);
	}

	// ---- Exports --------------------------------------------------------

	list(): BatchExport[] {
		return this.sql
			.exec<{ doc: string }>("SELECT doc FROM exports ORDER BY created_at DESC, id")
			.toArray()
			.map((row) => JSON.parse(row.doc) as BatchExport);
	}

	get(id: string): BatchExport | null {
		const row = this.sql
			.exec<{ doc: string }>("SELECT doc FROM exports WHERE id = ?", id)
			.toArray()[0];
		return row ? (JSON.parse(row.doc) as BatchExport) : null;
	}

	/**
	 * Keeps an export, new or changed. A new one, or one unpaused, is scheduled
	 * from now: its first run is the first interval end after it; or from
	 * `resumeFrom`, where a backfill that caught up hands it on.
	 */
	put(exported: BatchExport, now: number, resumeFrom?: number): void {
		const current = this.get(exported.id);
		const resume =
			!current || (current.paused && !exported.paused) || scheduleChanged(current, exported);
		this.sql.exec(
			`INSERT INTO exports (id, doc, watermark, created_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET doc = excluded.doc, watermark = CASE WHEN ? THEN excluded.watermark ELSE exports.watermark END`,
			exported.id,
			JSON.stringify(exported),
			resumeFrom ?? now,
			exported.created_at,
			resume ? 1 : 0,
		);
	}

	/** Where an export's schedule is: the end of its last run made, or where it resumed. */
	watermark(exportId: string): number | null {
		return (
			this.sql
				.exec<{ watermark: number | null }>("SELECT watermark FROM exports WHERE id = ?", exportId)
				.toArray()[0]?.watermark ?? null
		);
	}

	// ---- The schedule ---------------------------------------------------

	/**
	 * The runs due by now (`now` past each interval end and its settling),
	 * made `Starting`, oldest first; each export's watermark moved past them.
	 */
	due(now: number, newId: () => string): Run[] {
		const made: Run[] = [];
		for (const exported of this.list()) {
			if (exported.paused || exported.deleted) continue;
			const watermark =
				this.sql
					.exec<{ watermark: number | null }>(
						"SELECT watermark FROM exports WHERE id = ?",
						exported.id,
					)
					.toArray()[0]?.watermark ?? now;
			const ends = dueRuns(scheduleOf(exported), watermark, now - SETTLE_MS, CATCH_UP);
			for (const end of ends) {
				const run = this.createRun(exported, end, null, now, newId);
				if (run) made.push(run);
			}
			if (ends.length > 0)
				this.sql.exec("UPDATE exports SET watermark = ? WHERE id = ?", ends.at(-1), exported.id);
		}
		return made;
	}

	/** When the next run is due across the project's exports, settling included; null for none. */
	nextDue(): number | null {
		let next: number | null = null;
		for (const exported of this.list()) {
			if (exported.paused || exported.deleted) continue;
			const watermark = this.sql
				.exec<{ watermark: number | null }>(
					"SELECT watermark FROM exports WHERE id = ?",
					exported.id,
				)
				.toArray()[0]?.watermark;
			if (watermark === null || watermark === undefined) continue;
			const end = dueRuns(scheduleOf(exported), watermark, Number.MAX_SAFE_INTEGER, 1)[0];
			if (end === undefined) continue;
			const at = end + SETTLE_MS;
			if (next === null || at < next) next = at;
		}
		return next;
	}

	// ---- Runs -----------------------------------------------------------

	/** A run of one interval, `Starting`; null where the interval already has one. */
	createRun(
		exported: BatchExport,
		end: number,
		backfillId: string | null,
		now: number,
		newId: () => string,
		start?: number | null,
	): Run | null {
		const id = newId();
		const windowStart = start === undefined ? end - intervalMs(exported.interval) : start;
		const exists = this.sql
			.exec<{ id: string }>(
				"SELECT id FROM runs WHERE export_id = ? AND data_interval_end = ? AND ifnull(backfill_id, '') = ?",
				exported.id,
				end,
				backfillId ?? "",
			)
			.toArray()[0];
		if (exists) return null;
		this.sql.exec(
			`INSERT INTO runs (id, export_id, status, data_interval_start, data_interval_end, backfill_id, created_at, last_updated_at)
			 VALUES (?, ?, 'Starting', ?, ?, ?, ?, ?)`,
			id,
			exported.id,
			windowStart,
			end,
			backfillId,
			now,
			now,
		);
		return this.run(id);
	}

	run(id: string): Run | null {
		const row = this.sql.exec<RunRow>("SELECT * FROM runs WHERE id = ?", id).toArray()[0];
		return row ? runOf(row) : null;
	}

	/**
	 * An export's runs, newest made first, or ordered by when their intervals
	 * start; `after` and `before` bound when they were made, `start` and `end`
	 * their intervals, every bound inclusive.
	 */
	runs(exportId: string, options: RunsQuery = {}): Run[] {
		const where = ["export_id = ?"];
		const bindings: unknown[] = [exportId];
		if (options.statuses?.length) {
			where.push("status IN (SELECT value FROM json_each(?))");
			bindings.push(JSON.stringify(options.statuses));
		}
		const bounds: [number | undefined, string][] = [
			[options.after, "created_at >= ?"],
			[options.before, "created_at <= ?"],
			[options.start, "data_interval_start >= ?"],
			[options.end, "data_interval_end <= ?"],
		];
		for (const [bound, condition] of bounds) {
			if (bound === undefined) continue;
			where.push(condition);
			bindings.push(bound);
		}
		const ordering = options.ordering ?? "-created_at";
		const column = ordering.replace(/^-/, "");
		const direction = ordering.startsWith("-") ? "DESC" : "ASC";
		return this.sql
			.exec<RunRow>(
				`SELECT * FROM runs WHERE ${where.join(" AND ")} ORDER BY ${column} ${direction}, id ${direction} LIMIT ?`,
				...bindings,
				options.limit ?? 100,
			)
			.toArray()
			.map(runOf);
	}

	/** A run's status, and what it did, where it ended. */
	updateRun(
		id: string,
		change: Partial<
			Pick<
				Run,
				| "status"
				| "records_completed"
				| "records_failed"
				| "bytes_exported"
				| "latest_error"
				| "records_total_count"
			>
		>,
		now: number,
	): Run | null {
		const current = this.run(id);
		if (!current) return null;
		const next = { ...current, ...change };
		const finished = ["Completed", "Failed", "FailedRetryable", "Cancelled"].includes(next.status);
		this.sql.exec(
			`UPDATE runs SET status = ?, records_completed = ?, records_failed = ?, bytes_exported = ?, latest_error = ?,
			 records_total_count = ?, finished_at = ?, last_updated_at = ? WHERE id = ?`,
			next.status,
			next.records_completed,
			next.records_failed,
			next.bytes_exported,
			// NUL bytes stripped, as PostHog strips them before saving; and cut.
			next.latest_error === null ? null : keptText(next.latest_error.replaceAll("\u0000", "")),
			next.records_total_count,
			finished ? (current.finished_at ?? now) : null,
			now,
			id,
		);
		return this.run(id);
	}

	// ---- Backfills ------------------------------------------------------

	createBackfill(
		exportId: string,
		startAt: number | null,
		endAt: number | null,
		now: number,
		id: string,
	): Backfill {
		this.sql.exec(
			`INSERT INTO backfills (id, export_id, status, start_at, end_at, next_start, created_at, last_updated_at)
			 VALUES (?, ?, 'Running', ?, ?, ?, ?, ?)`,
			id,
			exportId,
			startAt,
			endAt,
			startAt,
			now,
			now,
		);
		return this.backfill(id) as Backfill;
	}

	backfill(id: string): Backfill | null {
		const row = this.sql.exec<BackfillRow>("SELECT * FROM backfills WHERE id = ?", id).toArray()[0];
		return row ? backfillOf(row) : null;
	}

	backfills(exportId: string, limit = 50): Backfill[] {
		return this.sql
			.exec<BackfillRow>(
				"SELECT * FROM backfills WHERE export_id = ? ORDER BY created_at DESC, id DESC LIMIT ?",
				exportId,
				limit,
			)
			.toArray()
			.map(backfillOf);
	}

	/** Backfills running, the project's: PostHog's limit counts a team's. */
	runningBackfills(): number {
		return (
			this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM backfills WHERE status IN ('Starting', 'Running')",
				)
				.toArray()[0]?.n ?? 0
		);
	}

	setBackfill(
		id: string,
		change: Partial<
			Pick<BackfillRow, "status" | "next_start" | "total_records_count" | "adjusted_start_at">
		>,
		now: number,
	): void {
		const sets = Object.keys(change).map((key) => `${key} = ?`);
		const finished = change.status && ["Completed", "Failed", "Cancelled"].includes(change.status);
		this.sql.exec(
			`UPDATE backfills SET ${[...sets, "last_updated_at = ?", ...(finished ? ["finished_at = ?"] : [])].join(", ")} WHERE id = ?`,
			...Object.values(change),
			now,
			...(finished ? [now] : []),
			id,
		);
	}

	/** A backfill's runs, for its progress. */
	backfillRuns(id: string): Run[] {
		return this.sql
			.exec<RunRow>("SELECT * FROM runs WHERE backfill_id = ? ORDER BY data_interval_end", id)
			.toArray()
			.map(runOf);
	}

	// ---- Logs -----------------------------------------------------------

	log(exportId: string, instanceId: string, level: string, message: string, now: number): void {
		this.sql.exec(
			"INSERT INTO logs (export_id, instance_id, timestamp, level, message) VALUES (?, ?, ?, ?, ?)",
			exportId,
			instanceId,
			now,
			level,
			keptText(message),
		);
	}

	logs(
		exportId: string,
		query: {
			limit: number;
			after: number;
			before?: number;
			levels?: string[];
			search?: string;
			instanceId?: string;
		},
	) {
		const where = ["export_id = ?", "timestamp > ?"];
		const bindings: unknown[] = [exportId, query.after];
		if (query.before !== undefined) {
			where.push("timestamp < ?");
			bindings.push(query.before);
		}
		if (query.instanceId) {
			where.push("instance_id = ?");
			bindings.push(query.instanceId);
		}
		if (query.search) {
			const search = containsText("message", query.search);
			where.push(search.sql);
			bindings.push(search.value);
		}
		if (query.levels?.length) {
			where.push("upper(level) IN (SELECT value FROM json_each(?))");
			bindings.push(JSON.stringify(query.levels.map((level) => level.toUpperCase())));
		}
		return this.sql
			.exec<{ instance_id: string; timestamp: number; level: string; message: string }>(
				`SELECT instance_id, timestamp, level, message FROM logs WHERE ${where.join(" AND ")} ORDER BY timestamp DESC, rowid DESC LIMIT ?`,
				...bindings,
				query.limit,
			)
			.toArray()
			.map((row) => ({
				log_source_id: exportId,
				instance_id: row.instance_id,
				timestamp: new Date(row.timestamp).toISOString(),
				level: row.level.toUpperCase(),
				message: row.message,
			}));
	}

	// ---- Integrations -----------------------------------------------------

	integrations(kind?: string): Integration[] {
		return this.sql
			.exec<{ id: number; doc: string }>(
				`SELECT id, doc FROM integrations${kind ? " WHERE kind = ?" : ""} ORDER BY id`,
				...(kind ? [kind] : []),
			)
			.toArray()
			.map((row) => ({ ...(JSON.parse(row.doc) as Omit<Integration, "id">), id: row.id }));
	}

	integration(id: number): Integration | null {
		const row = this.sql
			.exec<{ id: number; doc: string }>("SELECT id, doc FROM integrations WHERE id = ?", id)
			.toArray()[0];
		return row ? { ...(JSON.parse(row.doc) as Omit<Integration, "id">), id: row.id } : null;
	}

	nameTaken(kind: string, name: string): boolean {
		return (
			this.sql
				.exec<{ id: number }>("SELECT id FROM integrations WHERE kind = ? AND name = ?", kind, name)
				.toArray().length > 0
		);
	}

	addIntegration(integration: Omit<Integration, "id">): Integration {
		this.sql.exec(
			"INSERT INTO integrations (kind, name, doc) VALUES (?, ?, ?)",
			integration.kind,
			integration.config.name,
			JSON.stringify(integration),
		);
		const id = this.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").toArray()[0]
			?.id as number;
		return { ...integration, id };
	}

	/** Deleted, unless an export not deleted names it: the names of the exports that do. */
	deleteIntegration(id: number): { deleted: boolean; usedBy: string[] } {
		const usedBy = this.list()
			.filter((exported) => !exported.deleted && exported.destination.integration === id)
			.map((exported) => exported.name || exported.id);
		if (usedBy.length > 0) return { deleted: false, usedBy };
		this.sql.exec("DELETE FROM integrations WHERE id = ?", id);
		return { deleted: true, usedBy };
	}

	prune(now: number): void {
		this.sql.exec("DELETE FROM logs WHERE timestamp < ?", now - LOG_RETENTION_MS);
	}
}

/** Whether a change moves when the export runs: its interval, zone, offset or bounds. */
function scheduleChanged(before: BatchExport, after: BatchExport): boolean {
	return (
		before.interval !== after.interval ||
		before.timezone !== after.timezone ||
		before.interval_offset !== after.interval_offset ||
		before.start_at !== after.start_at ||
		before.end_at !== after.end_at
	);
}
