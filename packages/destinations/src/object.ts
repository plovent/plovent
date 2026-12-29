/**
 * What running a project's destinations leaves behind, in one Durable
 * Object per project: each function's health (`watcher.ts`), the masking
 * counters (`masking.ts`) and what each counted invocation was answered, so a
 * batch the queue delivers again is answered the same, its logs and its metrics, which PostHog keeps in
 * Redis and in ClickHouse's `log_entries` and `app_metrics2`. Logs and
 * metrics are kept 90 days, metrics in hours. And Plovent's own: the
 * deliveries a function with delivery limits made, kept as long as its
 * limits look back; and the coding agents' alerts sent, kept as long as
 * the queue may deliver a batch again.
 *
 * The logs are the one table here that what is logged decides the size of,
 * and the object holds ten gigabytes, the bookkeeping above with them. So
 * they are held (`LOG_LIMITS`), as each report is written: of a function's
 * routine lines, `debug` and `info`, the newest ten thousand are kept; every
 * warning and error is, its 90 days; and the table holds a gigabyte at
 * most, past which the function that holds the most gives up its oldest,
 * routine lines before warnings and errors. A function that fails on every
 * run, at any length, costs itself its own history and no one else's. The
 * metrics count every run whatever is kept of its lines.
 *
 * What the table holds is kept in `log_sizes`, a function's bytes, so the
 * limit asks nothing of the table. What is cut is found by the logs' own
 * indexes, never by what was kept: a function's routine lines are counted
 * through their index before any is cut, and the lines past their days are
 * found a function at a time from the functions the index has, listed or
 * not. An object that kept logs before they were held reads them through
 * once, a piece a call, where it has got to kept between calls
 * (`log_count`); and it reads them through again where the sizes cannot be
 * the lines': lines after the last it left, written by a version that
 * keeps no sizes (one put back, then this one again), or a function with
 * lines and not a line's bytes. A call counts and deletes no more than its
 * work, in statements and in bytes, and what it leaves the alarm goes on
 * with a second later, the logs alone.
 *
 * The queue's consumer calls it twice a batch: `admit`, for the states and
 * the masking counts before it runs anything, and `report`, after; and,
 * between them, `reserve` where a function to run has delivery limits,
 * and `sent` and `markSent` around a coding agent's alerts.
 */

import { containsText, objectSql } from "@plovent/schema";
import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import { keptLogMessage } from "./logs.ts";
import { allowedExecutions } from "./masking.ts";
import type { DeliveryLimits, LogLevel, MetricKind, Timing } from "./types.ts";
import { MAX_DELIVERY_PERIOD_HOURS } from "./validation.ts";
import {
	DEFAULT_WATCHER_CONFIG,
	type StateChange,
	Watcher,
	type WatcherConfig,
	type WatcherFunctionState,
	type WatcherRecord,
	type WatcherState,
	type WatcherStore,
} from "./watcher.ts";

/** How long logs and metrics are kept. */
export const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/**
 * How long an invocation sent is remembered: as long as its message can come
 * back, so no delivery of it again outlives the mark. Its queue keeps a
 * message 4 days and the dead-letter queue 14; then the deployment keeps it
 * dead and queues it again for 90 days at most (`MAX_DEAD_LETTER_DAYS`).
 */
export const SENT_KEPT_MS = (4 + 14 + 90) * 24 * HOUR_MS;
const PRUNE_EVERY_MS = 24 * HOUR_MS;
/** How soon the alarm goes on where a report or a run of it left logs to count or delete. */
const PRUNE_AGAIN_MS = 1_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS slack_workspaces (
 id INTEGER PRIMARY KEY, team TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS slack_channels (
 fingerprint TEXT PRIMARY KEY, workspace INTEGER NOT NULL, channel TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS watcher (
	id TEXT PRIMARY KEY,
	pool REAL,
	ts INTEGER,
	expires_at INTEGER,
	state INTEGER,
	locked_until INTEGER
);
CREATE TABLE IF NOT EXISTS masks (
	function_id TEXT NOT NULL,
	hash TEXT NOT NULL,
	count INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	PRIMARY KEY (function_id, hash)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS mask_admitted (
	function_id TEXT NOT NULL,
	invocation_id TEXT NOT NULL,
	allowed INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	PRIMARY KEY (function_id, invocation_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS mask_admitted_by_expiry ON mask_admitted (expires_at);
CREATE TABLE IF NOT EXISTS logs (
	function_id TEXT NOT NULL,
	instance_id TEXT NOT NULL,
	timestamp INTEGER NOT NULL,
	level TEXT NOT NULL,
	message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS logs_by_function ON logs (function_id, timestamp);
CREATE INDEX IF NOT EXISTS logs_routine ON logs (function_id, timestamp) WHERE level IN ('debug', 'info');
CREATE TABLE IF NOT EXISTS log_sizes (
	function_id TEXT PRIMARY KEY,
	routine INTEGER NOT NULL,
	bytes INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS log_count (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	through INTEGER NOT NULL,
	upto INTEGER NOT NULL,
	last INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS metrics (
	function_id TEXT NOT NULL,
	hour INTEGER NOT NULL,
	kind TEXT NOT NULL,
	name TEXT NOT NULL,
	count INTEGER NOT NULL,
	PRIMARY KEY (function_id, hour, kind, name)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS deliveries (
	function_id TEXT NOT NULL,
	invocation_id TEXT NOT NULL,
	subject TEXT NOT NULL,
	at INTEGER NOT NULL,
	PRIMARY KEY (function_id, invocation_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS deliveries_by_time ON deliveries (function_id, at);
CREATE INDEX IF NOT EXISTS deliveries_by_subject ON deliveries (function_id, subject, at);
CREATE TABLE IF NOT EXISTS sent (
	function_id TEXT NOT NULL,
	invocation_id TEXT NOT NULL,
	at INTEGER NOT NULL,
	PRIMARY KEY (function_id, invocation_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sent_by_time ON sent (at);
`;

const DAY_MS = 24 * HOUR_MS;

/** What the logs are held to (the module's note): Plovent's own, PostHog's being a table in ClickHouse. */
export interface LogLimits {
	/** A function's routine lines kept, `debug` and `info`: its newest. */
	routine: number;
	/** How many more it may write before they are counted and cut back to that, so not every report cuts. */
	slack: number;
	/** The most the table holds, in bytes: each line's text as UTF-8, and `LOG_ROW_BYTES` for the rest of its row. */
	bytes: number;
	/** The rows one statement deletes. */
	chunk: number;
	/** The statements' worth of rows one report deletes, and ten times that an alarm. */
	chunks: number;
	/** The bytes of lines one report deletes, a statement's over at most, and ten times that an alarm. */
	work: number;
	/** The bytes of lines one report reads of a count of the table (`countLogs`), and ten times that an alarm. */
	count: number;
}

export const LOG_LIMITS: LogLimits = {
	routine: 10_000,
	slack: 1_000,
	bytes: 1024 ** 3,
	chunk: 1_000,
	chunks: 20,
	// A statement's worth of lines as long as a line may be.
	work: 32 * 1024 ** 2,
	count: 4 * 1024 ** 2,
};

/** What a log row takes beside its message: its ids, time and level, and its place in two indexes. */
export const LOG_ROW_BYTES = 200;

/**
 * The lines a count's first statement reads in a call, before it knows what
 * a line takes: 6 MB where every one is as long as a line may be. And the
 * most any statement of it reads, which it groups by function.
 */
const COUNT_FIRST = 200;
const COUNT_MOST = 20_000;

/** Where a count of the table's lines has got to (`log_count`). */
interface Count {
	/** The last line read of those there when it began. */
	through: number;
	/** The last of those: every line after it was counted as it was written. */
	upto: number;
	/** The table's last line as this left it: a line after it was written by a version that keeps no sizes. */
	last: number;
}

/** What a call may still delete of the logs. */
interface Work {
	statements: number;
	bytes: number;
}

const spent = (work: Work) => work.statements <= 0 || work.bytes <= 0;

/**
 * A function's oldest lines and each one's bytes: its routine lines alone,
 * by their own index, or those before a time, by the function's; never the
 * table read through.
 */
export const oldestLogs = (routine: boolean, before: boolean): string =>
	`SELECT rowid AS id, length(CAST(message AS BLOB)) AS bytes FROM logs
	 WHERE function_id = ?${routine ? " AND level IN ('debug', 'info')" : ""}${
			before ? " AND timestamp < ?" : ""
		}
	 ORDER BY timestamp, rowid LIMIT ?`;

const encoder = new TextEncoder();

/** The part of a Durable Object's SQL this reads and writes, which `node:sqlite` can stand in for. */
export interface Sql {
	exec<T extends Record<string, SqlStorageValue>>(
		query: string,
		...bindings: unknown[]
	): { toArray(): T[] };
}

export interface LogRow {
	functionId: string;
	instanceId: string;
	/** Epoch ms. */
	timestamp: number;
	level: LogLevel;
	message: string;
}

export interface MetricRow {
	functionId: string;
	kind: MetricKind;
	name: string;
	count: number;
	/** Epoch ms: counted in its hour. */
	timestamp: number;
}

export interface AdmitRequest {
	/** The functions whose states are asked for. */
	states: string[];
	/**
	 * Masking counters to add to: each `increment` invocations of `hash` seen,
	 * counted for `ttl` seconds. Where it names them (`invocations`, their ids,
	 * the same on the queue's retries, in order), each is counted once however
	 * often its batch is delivered, and answered as it was the first time
	 * (`Admitted.allowed`), by the masking's `threshold`.
	 */
	masks: {
		functionId: string;
		hash: string;
		ttl: number;
		increment: number;
		threshold?: number | null;
		invocations?: string[];
	}[];
}

export interface Admitted {
	/** Each function's state, a forced one read as what it forces. */
	states: Record<string, WatcherFunctionState>;
	/** Each mask's count after this batch's, in the request's order. */
	counts: number[];
	/** Whether each of a mask's `invocations` may run, in their order; none for a mask that named none. */
	allowed?: boolean[][];
}

/** A delivery asked for: an invocation about to run, of a function with delivery limits. */
export interface DeliveryAsk {
	functionId: string;
	/** The invocation's id, the same on the queue's retries, so a retry is not counted twice. */
	invocationId: string;
	/** What `per_subject` counts by: the event's `distinct_id`. */
	subject: string;
	limits: DeliveryLimits;
}

/** An invocation, by its function and its id (the same on the queue's retries). */
export interface InvocationKey {
	functionId: string;
	invocationId: string;
}

/** Why a delivery was held back: the limit it met. */
export type DeliveryRefusal = "per_day" | "per_subject";

export interface Reserved {
	/** Each ask's answer, in order: null where it may run, the limit it met where not. */
	refusals: (DeliveryRefusal | null)[];
}

export interface Report {
	/** Runs finished or not, for each function's health. */
	results: { functionId: string; finished: boolean; timings: Timing[] }[];
	logs: LogRow[];
	metrics: MetricRow[];
}

export interface LogQuery {
	limit: number;
	/** Epoch ms, exclusive. */
	after: number;
	before?: number;
	levels?: string[];
	search?: string;
	instanceId?: string;
}

export interface LogEntryJson {
	log_source_id: string;
	instance_id: string;
	timestamp: string;
	level: string;
	message: string;
}

export interface MetricsQuery {
	/** Epoch ms, inclusive. */
	after?: number;
	before?: number;
	breakdownBy: "kind" | "name";
	names?: string[];
	kinds?: string[];
}

/** The rows each metric's hour holds, by what it breaks down by. */
export interface MetricHour {
	hour: number;
	breakdown: string;
	count: number;
}

class SqlWatcherStore implements WatcherStore {
	readonly sql: Sql;
	constructor(sql: Sql) {
		this.sql = sql;
	}

	get(id: string): WatcherRecord | undefined {
		const row = this.sql
			.exec<{
				pool: number | null;
				ts: number | null;
				expires_at: number | null;
				state: number | null;
				locked_until: number | null;
			}>("SELECT pool, ts, expires_at, state, locked_until FROM watcher WHERE id = ?", id)
			.toArray()[0];
		if (!row) return undefined;
		return {
			pool: row.pool,
			ts: row.ts,
			expiresAt: row.expires_at,
			state: row.state as WatcherState | null,
			lockedUntil: row.locked_until,
		};
	}

	put(id: string, record: WatcherRecord): void {
		this.sql.exec(
			`INSERT INTO watcher (id, pool, ts, expires_at, state, locked_until) VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET pool = excluded.pool, ts = excluded.ts, expires_at = excluded.expires_at,
			 state = excluded.state, locked_until = excluded.locked_until`,
			id,
			record.pool,
			record.ts,
			record.expiresAt,
			record.state,
			record.lockedUntil,
		);
	}

	ids(): string[] {
		return this.sql
			.exec<{ id: string }>("SELECT id FROM watcher WHERE state IS NOT NULL ORDER BY id")
			.toArray()
			.map((row) => row.id);
	}
}

/** The object's tables and what is done with them, over any SQL that runs SQLite. */
export class DestinationsState {
	readonly sql: Sql;
	readonly watcher: Watcher;
	private readonly limits: LogLimits;
	/** The bytes the logs hold, as `log_sizes` sums them: read once, then kept as they change. */
	private logBytes: number | null = null;
	/** Where the count of the table's lines is (`countState`), as `log_count` keeps it: read once. */
	private counting: Count | null = null;
	/** Whether the last report or prune left logs to count or delete: what its alarm goes on with. */
	private behind = false;
	/** Whether the last prune went through every function's lines past their days. */
	private aged = true;

	constructor(
		sql: Sql,
		now: () => number = Date.now,
		config: WatcherConfig = DEFAULT_WATCHER_CONFIG,
		limits: Partial<LogLimits> = {},
	) {
		this.sql = sql;
		this.limits = { ...LOG_LIMITS, ...limits };
		for (const statement of SCHEMA.split(";")
			.map((part) => part.trim())
			.filter(Boolean))
			sql.exec(statement);
		this.watcher = new Watcher(new SqlWatcherStore(sql), config, now);
	}

	admit(request: AdmitRequest, now: number): Admitted {
		const allowed: boolean[][] = [];
		const counts = request.masks.map((mask) => {
			const { functionId, hash, ttl, increment, invocations } = mask;
			const row = this.sql
				.exec<{ count: number; expires_at: number }>(
					"SELECT count, expires_at FROM masks WHERE function_id = ? AND hash = ?",
					functionId,
					hash,
				)
				.toArray()[0];
			// A counter lives from its first count for its TTL, as a key with `EXPIRE NX`.
			const live = row && now < row.expires_at;
			const expiresAt = live ? row.expires_at : now + ttl * 1000;
			// An invocation counted before, its batch delivered again: its answer then, and no
			// count now. Counted again it would be past the first of its window, and masked.
			const answers = new Map<string, boolean | null>();
			for (const id of invocations ?? []) {
				if (!answers.has(id)) answers.set(id, this.admittedBefore(functionId, id, now));
			}
			const fresh = invocations
				? [...answers.values()].filter((answer) => answer === null).length
				: increment;
			const count = (live ? row.count : 0) + fresh;
			this.sql.exec(
				`INSERT INTO masks (function_id, hash, count, expires_at) VALUES (?, ?, ?, ?)
				 ON CONFLICT (function_id, hash) DO UPDATE SET count = excluded.count, expires_at = excluded.expires_at`,
				functionId,
				hash,
				count,
				expiresAt,
			);
			// The new ones' answers, the first of them allowed, kept as long as their counter.
			let left = allowedExecutions(count, fresh, mask.threshold ?? null);
			for (const [id, answer] of answers) {
				if (answer !== null) continue;
				const may = left-- > 0;
				answers.set(id, may);
				this.sql.exec(
					`INSERT INTO mask_admitted (function_id, invocation_id, allowed, expires_at) VALUES (?, ?, ?, ?)
					 ON CONFLICT (function_id, invocation_id) DO UPDATE SET allowed = excluded.allowed, expires_at = excluded.expires_at`,
					functionId,
					id,
					may ? 1 : 0,
					expiresAt,
				);
			}
			allowed.push((invocations ?? []).map((id) => answers.get(id) === true));
			return count;
		});
		return { states: this.watcher.effectiveStates(request.states), counts, allowed };
	}

	/** Whether an invocation was allowed when its mask counted it, while that counter lives; null where it was not counted. */
	private admittedBefore(functionId: string, invocationId: string, now: number): boolean | null {
		const row = this.sql
			.exec<{ allowed: number }>(
				"SELECT allowed FROM mask_admitted WHERE function_id = ? AND invocation_id = ? AND expires_at > ?",
				functionId,
				invocationId,
				now,
			)
			.toArray()[0];
		return row ? row.allowed === 1 : null;
	}

	/**
	 * Deliveries reserved in order, each counted once whatever its retries:
	 * one already reserved may run again; another, only where neither limit
	 * is met over the 24 hours, or the subject's period, before `now`.
	 * Synchronous in the object, so no two consumers both take the last.
	 */
	reserve(asks: readonly DeliveryAsk[], now: number): Reserved {
		const pruned = new Set<string>();
		const refusals = asks.map((ask): DeliveryRefusal | null => {
			if (!pruned.has(ask.functionId)) {
				pruned.add(ask.functionId);
				this.sql.exec(
					"DELETE FROM deliveries WHERE function_id = ? AND at <= ?",
					ask.functionId,
					now - lookBack(ask.limits),
				);
			}
			const kept = this.sql
				.exec(
					"SELECT 1 AS kept FROM deliveries WHERE function_id = ? AND invocation_id = ?",
					ask.functionId,
					ask.invocationId,
				)
				.toArray();
			if (kept.length > 0) return null;
			const { per_day: perDay, per_subject: perSubject } = ask.limits;
			if (perDay !== null && this.counted(ask.functionId, now - DAY_MS) >= perDay) return "per_day";
			if (
				perSubject !== null &&
				this.counted(ask.functionId, now - perSubject.period_hours * HOUR_MS, ask.subject) >=
					perSubject.count
			)
				return "per_subject";
			this.sql.exec(
				"INSERT INTO deliveries (function_id, invocation_id, subject, at) VALUES (?, ?, ?, ?)",
				ask.functionId,
				ask.invocationId,
				ask.subject,
				now,
			);
			return null;
		});
		return { refusals };
	}

	/** Whether each invocation was sent before, in order (`markSent`). */
	sent(keys: readonly InvocationKey[]): boolean[] {
		return keys.map(
			({ functionId, invocationId }) =>
				this.sql
					.exec(
						"SELECT 1 AS sent FROM sent WHERE function_id = ? AND invocation_id = ?",
						functionId,
						invocationId,
					)
					.toArray().length > 0,
		);
	}

	/** Invocations sent, remembered so a batch delivered again does not send them twice. */
	markSent(keys: readonly InvocationKey[], now: number): void {
		for (const { functionId, invocationId } of keys)
			this.sql.exec(
				"INSERT OR IGNORE INTO sent (function_id, invocation_id, at) VALUES (?, ?, ?)",
				functionId,
				invocationId,
				now,
			);
	}

	/** A function's deliveries after `since`, of one subject where given. */
	private counted(functionId: string, since: number, subject?: string): number {
		const row = this.sql
			.exec<{ n: number }>(
				subject === undefined
					? "SELECT COUNT(*) AS n FROM deliveries WHERE function_id = ? AND at > ?"
					: "SELECT COUNT(*) AS n FROM deliveries WHERE function_id = ? AND subject = ? AND at > ?",
				...(subject === undefined ? [functionId, since] : [functionId, subject, since]),
			)
			.toArray()[0];
		return row?.n ?? 0;
	}

	report(report: Report): StateChange[] {
		const added = new Map<string, { routine: number; bytes: number }>();
		// Before any is added: the lines there are held against where they were left.
		if (report.logs.length > 0) this.checkLines();
		for (const log of report.logs) {
			// Every line, however it was made, no longer than one `sanitizeLogMessage` leaves.
			const message = keptLogMessage(log.message);
			this.sql.exec(
				"INSERT INTO logs (function_id, instance_id, timestamp, level, message) VALUES (?, ?, ?, ?, ?)",
				log.functionId,
				log.instanceId,
				log.timestamp,
				log.level,
				message,
			);
			const sum = added.get(log.functionId) ?? { routine: 0, bytes: 0 };
			if (log.level === "debug" || log.level === "info") sum.routine++;
			sum.bytes += encoder.encode(message).length + LOG_ROW_BYTES;
			added.set(log.functionId, sum);
		}
		if (added.size > 0) {
			for (const [functionId, sum] of added) this.sized(functionId, sum.routine, sum.bytes);
			// A count read on a piece, and these functions held to their limits. What is left is the
			// alarm's: the logs past what this deletes, and the functions whose lines the count read.
			const count = this.countState();
			const reading = count.through < count.upto;
			this.countLogs(this.limits.count);
			const held = this.holdLogs([...added.keys()], this.work(1));
			const counted = this.ended();
			this.behind = !held || !counted || reading;
		}
		for (const metric of report.metrics) {
			if (metric.count === 0) continue;
			this.sql.exec(
				`INSERT INTO metrics (function_id, hour, kind, name, count) VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT (function_id, hour, kind, name) DO UPDATE SET count = count + excluded.count`,
				metric.functionId,
				Math.floor(metric.timestamp / HOUR_MS) * HOUR_MS,
				metric.kind,
				metric.name,
				metric.count,
			);
		}
		return report.results.length > 0 ? this.watcher.observeResults(report.results) : [];
	}

	// The only copy of the webhook credential is the function's sealed input.
	// This project-local index lets another alert reuse a connected channel.
	registerSlack(team: string, channel: string, fingerprint: string): number {
		this.sql.exec("INSERT OR IGNORE INTO slack_workspaces(team) VALUES (?)", team);
		const [row] = this.sql
			.exec<{ id: number }>("SELECT id FROM slack_workspaces WHERE team=?", team)
			.toArray();
		if (!row) throw new Error("Could not register Slack workspace");
		this.sql.exec(
			"INSERT OR REPLACE INTO slack_channels(fingerprint,workspace,channel) VALUES (?,?,?)",
			fingerprint,
			row.id,
			channel,
		);
		return row.id;
	}
	slackChannels(fingerprints: string[]) {
		return this.sql
			.exec<{ fingerprint: string; workspace: number; channel: string }>(
				"SELECT fingerprint,workspace,channel FROM slack_channels WHERE fingerprint IN (SELECT value FROM json_each(?))",
				JSON.stringify(fingerprints),
			)
			.toArray();
	}

	/** Functions' states as kept, forced ones as forced (`getPersistedStates`). */
	statuses(ids: string[]): Record<string, WatcherFunctionState> {
		return this.watcher.persistedStates(ids);
	}

	/** Sets a function's state by hand, held for the lock's length (`forceStateChange`). */
	setStatus(id: string, state: WatcherState): WatcherFunctionState {
		this.watcher.setStates([[id, state]]);
		return this.watcher.persistedState(id);
	}

	/** A function's logs, newest first (`fetch_log_entries`). */
	logs(functionId: string, query: LogQuery): LogEntryJson[] {
		const where = ["function_id = ?", "timestamp > ?"];
		const bindings: unknown[] = [functionId, query.after];
		if (query.before !== undefined) {
			where.push("timestamp < ?");
			bindings.push(query.before);
		}
		if (query.instanceId) {
			where.push("instance_id = ?");
			bindings.push(query.instanceId);
		}
		if (query.search) {
			// ILIKE: case-insensitive, `%` and `_` as patterns while they fit SQLite's.
			const search = containsText("message", query.search);
			where.push(search.sql);
			bindings.push(search.value);
		}
		if (query.levels && query.levels.length > 0) {
			where.push("upper(level) IN (SELECT value FROM json_each(?))");
			bindings.push(JSON.stringify(query.levels.map((level) => level.toUpperCase())));
		}
		return this.sql
			.exec<{ instance_id: string; timestamp: number; level: string; message: string }>(
				`SELECT instance_id, timestamp, level, message FROM logs WHERE ${where.join(" AND ")}
				 ORDER BY timestamp DESC, rowid DESC LIMIT ?`,
				...bindings,
				query.limit,
			)
			.toArray()
			.map((row) => ({
				log_source_id: functionId,
				instance_id: row.instance_id,
				timestamp: new Date(row.timestamp).toISOString(),
				level: row.level.toUpperCase(),
				message: row.message,
			}));
	}

	/** A function's metrics by hour, broken down by kind or name. */
	metrics(functionId: string, query: MetricsQuery): MetricHour[] {
		const where = ["function_id = ?"];
		const bindings: unknown[] = [functionId];
		if (query.after !== undefined) {
			where.push("hour >= ?");
			bindings.push(Math.floor(query.after / HOUR_MS) * HOUR_MS);
		}
		if (query.before !== undefined) {
			where.push("hour <= ?");
			bindings.push(query.before);
		}
		if (query.names && query.names.length > 0) {
			where.push("name IN (SELECT value FROM json_each(?))");
			bindings.push(JSON.stringify(query.names));
		}
		if (query.kinds && query.kinds.length > 0) {
			where.push("kind IN (SELECT value FROM json_each(?))");
			bindings.push(JSON.stringify(query.kinds));
		}
		const column = query.breakdownBy === "name" ? "name" : "kind";
		return this.sql
			.exec<{ hour: number; breakdown: string; count: number }>(
				`SELECT hour, ${column} AS breakdown, SUM(count) AS count FROM metrics WHERE ${where.join(" AND ")}
				 GROUP BY hour, ${column} ORDER BY hour`,
				...bindings,
			)
			.toArray();
	}

	/** The table's last line. */
	private lastLine(): number {
		const row = this.sql
			.exec<{ id: number }>("SELECT COALESCE(MAX(rowid), 0) AS id FROM logs")
			.toArray()[0];
		return row?.id ?? 0;
	}

	private keepCount(count: Count): Count {
		this.sql.exec(
			"INSERT OR REPLACE INTO log_count (id, through, upto, last) VALUES (1, ?, ?, ?)",
			count.through,
			count.upto,
			count.last,
		);
		return (this.counting = count);
	}

	/**
	 * Every line counted again, from the first: the sizes emptied, the lines
	 * there now to be read through in pieces (`countLogs`), and those written
	 * from now on counted as they are.
	 */
	private recount(): Count {
		const end = this.lastLine();
		this.sql.exec("DELETE FROM log_sizes");
		this.logBytes = null;
		return this.keepCount({ through: 0, upto: end, last: end });
	}

	/** Where the count is, read once: an object whose lines were never counted counts them. */
	private countState(): Count {
		if (this.counting) return this.counting;
		const kept = this.sql
			.exec<{ through: number; upto: number; last: number }>(
				"SELECT through, upto, last FROM log_count WHERE id = 1",
			)
			.toArray()[0];
		if (!kept) return this.recount();
		return (this.counting = { through: kept.through, upto: kept.upto, last: kept.last });
	}

	/**
	 * Before lines are written or deleted, the table held against where this
	 * left it: lines after its last were written by a version that keeps no
	 * sizes (one put back, then this one again), and every line is counted
	 * again.
	 */
	private checkLines(): void {
		const end = this.lastLine();
		if (end > this.countState().last) this.recount();
		else this.ended(end);
	}

	/**
	 * After lines were written or deleted: where the table ends now is kept,
	 * and a count ends there at the latest, so that no line written after is
	 * read as one there before (a new line takes the number after the last
	 * there is). Whether every line is counted.
	 */
	private ended(end = this.lastLine()): boolean {
		const count = this.countState();
		const upto = Math.min(count.upto, end);
		const through = Math.min(count.through, upto);
		if (end !== count.last || upto !== count.upto || through !== count.through) {
			this.keepCount({ through, upto, last: end });
		}
		return through >= upto;
	}

	/**
	 * A count read on, `bytes` of lines at most and a statement's over, in
	 * the order they were written: each function's bytes added to its sizes,
	 * and its routine lines to those to be counted through their index
	 * (`holdLogs`). Where it has got to is kept with what it added, so a call
	 * that fails, or an object put to sleep, starts no count over. A statement
	 * reads as many lines as what is left takes, by what the last ones took.
	 */
	private countLogs(bytes: number): void {
		let count = this.countState();
		let left = bytes;
		for (let rows = COUNT_FIRST; rows > 0 && count.through < count.upto;) {
			const sums = this.sql
				.exec<{ function_id: string; routine: number; bytes: number; lines: number; last: number }>(
					`SELECT function_id, SUM(routine) AS routine, SUM(bytes) AS bytes, COUNT(*) AS lines,
					 MAX(id) AS last FROM (
					 SELECT rowid AS id, function_id, level IN ('debug', 'info') AS routine,
					 length(CAST(message AS BLOB)) + ${LOG_ROW_BYTES} AS bytes FROM logs
					 WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?) GROUP BY function_id`,
					count.through,
					count.upto,
					rows,
				)
				.toArray();
			let lines = 0;
			let read = 0;
			let last = count.through;
			for (const sum of sums) {
				this.sized(sum.function_id, sum.routine, sum.bytes);
				lines += sum.lines;
				read += sum.bytes;
				last = Math.max(last, sum.last);
			}
			// Fewer than were asked for: there are no more.
			count = this.keepCount({ ...count, through: lines < rows ? count.upto : last });
			left -= read;
			rows = lines > 0 && left > 0 ? Math.min(COUNT_MOST, Math.floor((left * lines) / read)) : 0;
		}
	}

	/** The bytes the logs hold. */
	private heldBytes(): number {
		if (this.logBytes === null) {
			const row = this.sql
				.exec<{ bytes: number }>("SELECT COALESCE(SUM(bytes), 0) AS bytes FROM log_sizes")
				.toArray()[0];
			this.logBytes = row?.bytes ?? 0;
		}
		return this.logBytes;
	}

	/**
	 * A function holds so many more bytes; and wrote so many more routine
	 * lines since they were last counted through their index (`holdLogs`),
	 * which is all that number is.
	 */
	private sized(functionId: string, routine: number, bytes: number): void {
		const held = this.heldBytes();
		this.sql.exec(
			`INSERT INTO log_sizes (function_id, routine, bytes) VALUES (?, ?, ?)
			 ON CONFLICT (function_id) DO UPDATE SET
			 routine = routine + excluded.routine, bytes = bytes + excluded.bytes`,
			functionId,
			routine,
			bytes,
		);
		this.logBytes = held + bytes;
	}

	/** A function holds so many fewer bytes, its lines deleted: never fewer than none. */
	private unsized(functionId: string, bytes: number): void {
		const held = this.heldBytes();
		const row = this.sql
			.exec<{ bytes: number }>("SELECT bytes FROM log_sizes WHERE function_id = ?", functionId)
			.toArray()[0];
		if (!row) return;
		const less = Math.min(row.bytes, bytes);
		this.sql.exec(
			"UPDATE log_sizes SET bytes = ? WHERE function_id = ?",
			row.bytes - less,
			functionId,
		);
		this.logBytes = held - less;
	}

	/** What a report may delete of the logs, or `times` that. */
	private work(times: number): Work {
		return { statements: this.limits.chunks * times, bytes: this.limits.work * times };
	}

	/**
	 * A statement's worth of a function's oldest lines deleted, `most` at
	 * most: its routine lines alone (`routine`), those from before `before`,
	 * or any. What was counted of them is taken off its sizes, and all of
	 * them off the call's work. How many went.
	 */
	private dropLogs(
		functionId: string,
		which: { routine?: boolean; before?: number },
		work: Work,
		most = this.limits.chunk,
	): number {
		const rows = this.sql
			.exec<{ id: number; bytes: number }>(
				oldestLogs(which.routine === true, which.before !== undefined),
				functionId,
				...(which.before === undefined ? [] : [which.before]),
				Math.min(most, this.limits.chunk),
			)
			.toArray();
		if (rows.length === 0) return 0;
		this.sql.exec(
			"DELETE FROM logs WHERE rowid IN (SELECT value FROM json_each(?))",
			JSON.stringify(rows.map((row) => row.id)),
		);
		const count = this.countState();
		let bytes = 0;
		let counted = 0;
		for (const row of rows) {
			bytes += row.bytes + LOG_ROW_BYTES;
			// A line a count has yet to read was never added to the sizes.
			if (row.id <= count.through || row.id > count.upto) counted += row.bytes + LOG_ROW_BYTES;
		}
		if (counted > 0) this.unsized(functionId, counted);
		work.statements--;
		work.bytes -= bytes;
		return rows.length;
	}

	/**
	 * The logs held to their limits, within the call's work. Each of
	 * `functions` that wrote more than the slack since its routine lines were
	 * counted (every one that did, where none is given; and each of them
	 * whatever it wrote, where `every`, a day's check) has them counted
	 * through their index, so that nothing is cut on a number that was only
	 * kept, and the oldest past what it keeps cut. Then the table to its
	 * bytes, once every line is counted: the function that holds the most
	 * gives up its oldest, routine lines before warnings and errors. Whether
	 * the logs are within their limits: where not, the rest is the alarm's.
	 */
	private holdLogs(functions: readonly string[] | null, work: Work, every = false): boolean {
		const { routine: kept, slack, bytes, chunk } = this.limits;
		const written = new Map(
			this.sql
				.exec<{ function_id: string; routine: number }>(
					"SELECT function_id, routine FROM log_sizes WHERE routine > ? ORDER BY function_id",
					every ? -1 : slack,
				)
				.toArray()
				.map((row) => [row.function_id, row.routine]),
		);
		let within = true;
		for (const functionId of functions ?? written.keys()) {
			if (!every && !written.has(functionId)) continue;
			// No more counted than this call could cut: the rest is the next one's.
			const lines =
				this.sql
					.exec<{ n: number }>(
						`SELECT COUNT(*) AS n FROM (SELECT 1 FROM logs
						 WHERE function_id = ? AND level IN ('debug', 'info') LIMIT ?)`,
						functionId,
						kept + Math.max(0, work.statements) * chunk + 1,
					)
					.toArray()[0]?.n ?? 0;
			let over = lines - kept;
			while (over > 0 && !spent(work)) {
				const dropped = this.dropLogs(functionId, { routine: true }, work, over);
				over = dropped === 0 ? 0 : over - dropped;
			}
			if (over > 0) {
				within = false;
				// More than this call could cut: the next counts them again, whatever it wrote.
				const short = slack + 1 - (written.get(functionId) ?? 0);
				if (short > 0) this.sized(functionId, short, 0);
			}
			// Its newest kept and no more: counted again once it has written the slack more.
			else if (written.get(functionId)) {
				this.sql.exec("UPDATE log_sizes SET routine = 0 WHERE function_id = ?", functionId);
			}
		}
		if (!within) return false;
		// What the table holds is known once every line is counted: until then nothing is cut for it.
		const count = this.countState();
		if (count.through < count.upto) return false;
		if (this.heldBytes() <= bytes) return true;
		// Cut back a twentieth under, so that a table at its limit does not cut on every report.
		const target = bytes - Math.floor(bytes / 20);
		while (this.heldBytes() > target) {
			if (spent(work)) return false;
			const most = this.sql
				.exec<{ function_id: string }>(
					"SELECT function_id FROM log_sizes ORDER BY bytes DESC LIMIT 1",
				)
				.toArray()[0];
			if (!most) break;
			const dropped =
				this.dropLogs(most.function_id, { routine: true }, work) ||
				this.dropLogs(most.function_id, {}, work);
			if (dropped === 0) {
				// It has no line left to give up: its sizes were more than its lines.
				this.sql.exec("DELETE FROM log_sizes WHERE function_id = ?", most.function_id);
				this.logBytes = null;
			}
		}
		return true;
	}

	/** The functions that have lines, by the logs' own index: a seek each, whatever `log_sizes` lists. */
	private loggingFunctions(): string[] {
		const functions: string[] = [];
		const first = "SELECT MIN(function_id) AS id FROM logs";
		const next = (after?: string) =>
			(after === undefined
				? this.sql.exec<{ id: string | null }>(first)
				: this.sql.exec<{ id: string | null }>(`${first} WHERE function_id > ?`, after)
			).toArray()[0]?.id ?? null;
		for (let id = next(); id !== null; id = next(id)) functions.push(id);
		return functions;
	}

	/**
	 * The sizes held against the functions that have lines, once every line
	 * is counted: a function listed that has none is forgotten, and no other
	 * is; and where one has lines and is not listed, or not with the bytes of
	 * a line, the sizes are not these lines', and every line is counted again.
	 */
	private rightSizes(functions: readonly string[]): void {
		const listed = new Map(
			this.sql
				.exec<{ function_id: string; bytes: number }>("SELECT function_id, bytes FROM log_sizes")
				.toArray()
				.map((row) => [row.function_id, row.bytes]),
		);
		for (const functionId of functions) {
			if ((listed.get(functionId) ?? 0) < LOG_ROW_BYTES) {
				this.recount();
				return;
			}
			listed.delete(functionId);
		}
		for (const functionId of listed.keys()) {
			this.sql.exec("DELETE FROM log_sizes WHERE function_id = ?", functionId);
		}
		if (listed.size > 0) this.logBytes = null;
	}

	/**
	 * Logs and metrics past their 90 days, masking counters past their window,
	 * and deliveries past the longest any limit looks back, dropped; and the
	 * logs held to their limits (`LOG_LIMITS`). The logs go a function at a
	 * time, by the functions their index has and the lines it finds past
	 * their days, so what is read is what is deleted, never the whole table,
	 * and nothing depends on what `log_sizes` lists. False where there was
	 * more to count or delete than one run does: asked again soon, with
	 * `logsOnly`, it goes on with that and leaves the other tables, which the
	 * run before went through.
	 */
	prune(now: number, logsOnly = false): boolean {
		const cutoff = now - RETENTION_MS;
		const work = this.work(10);
		this.checkLines();
		this.countLogs(this.limits.count * 10);
		if (!logsOnly || !this.aged) {
			this.aged = true;
			for (const functionId of this.loggingFunctions()) {
				let dropped = this.limits.chunk;
				while (dropped === this.limits.chunk && !spent(work)) {
					dropped = this.dropLogs(functionId, { before: cutoff }, work);
				}
				// A statement's worth went and the work with it: there may be more.
				if (dropped === this.limits.chunk) {
					this.aged = false;
					break;
				}
			}
		}
		// Once a day, of the functions that have lines still: the sizes held against them, and each
		// one's routine lines counted whatever it wrote.
		const functions = logsOnly ? null : this.loggingFunctions();
		if (functions && this.ended()) this.rightSizes(functions);
		const held = this.holdLogs(functions, work, !logsOnly);
		const counted = this.ended();
		this.behind = !held || !this.aged || !counted;
		if (logsOnly) return !this.behind;
		this.sql.exec("DELETE FROM metrics WHERE hour < ?", Math.floor(cutoff / HOUR_MS) * HOUR_MS);
		this.sql.exec("DELETE FROM masks WHERE expires_at <= ?", now);
		this.sql.exec("DELETE FROM mask_admitted WHERE expires_at <= ?", now);
		this.sql.exec("DELETE FROM deliveries WHERE at <= ?", now - MAX_LOOK_BACK_MS);
		this.sql.exec("DELETE FROM sent WHERE at <= ?", now - SENT_KEPT_MS);
		return !this.behind;
	}

	/** Whether the last report or prune left logs to count or delete: its alarm goes on with them. */
	logsBehind(): boolean {
		return this.behind;
	}

	/** What is kept in memory of the logs forgotten, after a write of them that was undone: read again. */
	forget(): void {
		this.logBytes = null;
		this.counting = null;
		this.aged = false;
	}
}

/** The longest a function's limits look back: a day, or its subject's period where longer. */
const lookBack = (limits: DeliveryLimits) =>
	Math.max(DAY_MS, (limits.per_subject?.period_hours ?? 0) * HOUR_MS);

/** The longest any limit looks back. */
const MAX_LOOK_BACK_MS = MAX_DELIVERY_PERIOD_HOURS * HOUR_MS;

/** A project's destinations' object. */
export class DestinationsDO<Env = Cloudflare.Env> extends DurableObject<Env> {
	private state: DestinationsState | null = null;
	/** When this instance last pruned everything: an alarm sooner than a day after goes on with the logs alone. */
	private pruned = 0;

	private tables(): DestinationsState {
		this.state ??= new DestinationsState(
			objectSql(this.ctx.storage.sql, this.env) as unknown as Sql,
		);
		return this.state;
	}

	/**
	 * A write of the logs with what is counted of them, all of it or none:
	 * where it is undone, what the state kept of them in memory is read again.
	 */
	private whole<T>(state: DestinationsState, write: () => T): T {
		try {
			return this.ctx.storage.transactionSync(write);
		} catch (error) {
			state.forget();
			throw error;
		}
	}

	/** The alarm set a day on where none is; or, where a report left logs to count or delete, at once. */
	private async pruneLater(soon = false): Promise<void> {
		const set = await this.ctx.storage.getAlarm();
		const at = Date.now() + (soon ? PRUNE_AGAIN_MS : PRUNE_EVERY_MS);
		if (set === null || (soon && set > at)) await this.ctx.storage.setAlarm(at);
	}

	async admit(request: AdmitRequest): Promise<Admitted> {
		return this.tables().admit(request, Date.now());
	}

	async reserve(asks: DeliveryAsk[]): Promise<Reserved> {
		const reserved = this.tables().reserve(asks, Date.now());
		await this.pruneLater();
		return reserved;
	}

	async sent(keys: InvocationKey[]): Promise<boolean[]> {
		return this.tables().sent(keys);
	}

	async markSent(keys: InvocationKey[]): Promise<void> {
		this.tables().markSent(keys, Date.now());
		await this.pruneLater();
	}

	async report(report: Report): Promise<StateChange[]> {
		const state = this.tables();
		const changes = this.whole(state, () => state.report(report));
		// What a report left of the logs to count or delete, the alarm goes on with.
		await this.pruneLater(state.logsBehind());
		return changes;
	}

	async registerSlack(team: string, channel: string, fingerprint: string) {
		return this.tables().registerSlack(team, channel, fingerprint);
	}
	async slackChannels(keys: string[]) {
		return this.tables().slackChannels(keys);
	}
	async statuses(ids: string[]): Promise<Record<string, WatcherFunctionState>> {
		return this.tables().statuses(ids);
	}

	async setStatus(id: string, state: WatcherState): Promise<WatcherFunctionState> {
		return this.tables().setStatus(id, state);
	}

	async logs(functionId: string, query: LogQuery): Promise<LogEntryJson[]> {
		return this.tables().logs(functionId, query);
	}

	async metrics(functionId: string, query: MetricsQuery): Promise<MetricHour[]> {
		return this.tables().metrics(functionId, query);
	}

	override async alarm(): Promise<void> {
		const state = this.tables();
		const now = Date.now();
		// Everything once a day, and first in an instance. Sooner than that it was set to go on with
		// the logs a report or the last run left, and leaves the other tables.
		const logsOnly = now - this.pruned < PRUNE_EVERY_MS;
		const done = this.whole(state, () => state.prune(now, logsOnly));
		if (!logsOnly) this.pruned = now;
		await this.ctx.storage.setAlarm(done ? this.pruned + PRUNE_EVERY_MS : now + PRUNE_AGAIN_MS);
	}

	// Safe to run again where the runtime cannot tell a call arrived: reads;
	// `reserve`, an invocation reserved before answered as reserved, counted
	// once; `markSent`, an invocation marked once; and `setStatus`, a state
	// set as given. Not `admit` or `report`, which add to counters, logs and
	// buckets.
	static {
		retryable(
			this.prototype.reserve,
			this.prototype.sent,
			this.prototype.markSent,
			this.prototype.statuses,
			this.prototype.setStatus,
			this.prototype.logs,
			this.prototype.metrics,
		);
	}
}

/** What the API and the consumer ask of a project's destinations' object. */
export interface DestinationsObject {
	registerSlack?(team: string, channel: string, fingerprint: string): Promise<number>;
	slackChannels?(
		keys: string[],
	): Promise<{ fingerprint: string; workspace: number; channel: string }[]>;
	admit(request: AdmitRequest): Promise<Admitted>;
	/** Deliveries of functions with delivery limits, reserved or refused (`DestinationsState.reserve`). */
	reserve(asks: DeliveryAsk[]): Promise<Reserved>;
	/** Whether each invocation was sent before (`DestinationsState.sent`). */
	sent(keys: InvocationKey[]): Promise<boolean[]>;
	/** Invocations sent, remembered (`DestinationsState.markSent`). */
	markSent(keys: InvocationKey[]): Promise<void>;
	report(report: Report): Promise<StateChange[]>;
	statuses(ids: string[]): Promise<Record<string, WatcherFunctionState>>;
	setStatus(id: string, state: WatcherState): Promise<WatcherFunctionState>;
	logs(functionId: string, query: LogQuery): Promise<LogEntryJson[]>;
	metrics(functionId: string, query: MetricsQuery): Promise<MetricHour[]>;
}

/** A project's destinations' object, by its project. */
export function objectDestinations(
	namespace: DurableObjectNamespace<DestinationsDO>,
	project: string,
): DestinationsObject {
	const stub = () => namespace.getByName(`destinations:${project}`);
	return {
		registerSlack: async (team, channel, key) => stub().registerSlack(team, channel, key),
		slackChannels: async (keys) => stub().slackChannels(keys),
		admit: async (request) => (await stub().admit(request)) as Admitted,
		reserve: async (asks) => (await stub().reserve(asks)) as Reserved,
		sent: async (keys) => (await stub().sent(keys)) as boolean[],
		markSent: async (keys) => {
			await stub().markSent(keys);
		},
		report: async (report) => (await stub().report(report)) as StateChange[],
		statuses: async (ids) => (await stub().statuses(ids)) as Record<string, WatcherFunctionState>,
		setStatus: async (id, state) => (await stub().setStatus(id, state)) as WatcherFunctionState,
		logs: async (functionId, query) => (await stub().logs(functionId, query)) as LogEntryJson[],
		metrics: async (functionId, query) => (await stub().metrics(functionId, query)) as MetricHour[],
	};
}

/** The same over SQL given, in the process: for tests, on `node:sqlite`. */
export class SqlDestinations implements DestinationsObject {
	readonly state: DestinationsState;
	readonly now: () => number;

	constructor(sql: Sql, now: () => number = Date.now) {
		this.now = now;
		this.state = new DestinationsState(sql, now);
	}

	async admit(request: AdmitRequest) {
		return this.state.admit(request, this.now());
	}
	async reserve(asks: DeliveryAsk[]) {
		return this.state.reserve(asks, this.now());
	}
	async sent(keys: InvocationKey[]) {
		return this.state.sent(keys);
	}
	async markSent(keys: InvocationKey[]) {
		this.state.markSent(keys, this.now());
	}
	async report(report: Report) {
		return this.state.report(report);
	}
	async registerSlack(team: string, channel: string, fingerprint: string) {
		return this.state.registerSlack(team, channel, fingerprint);
	}
	async slackChannels(keys: string[]) {
		return this.state.slackChannels(keys);
	}
	async statuses(ids: string[]) {
		return this.state.statuses(ids);
	}
	async setStatus(id: string, state: WatcherState) {
		return this.state.setStatus(id, state);
	}
	async logs(functionId: string, query: LogQuery) {
		return this.state.logs(functionId, query);
	}
	async metrics(functionId: string, query: MetricsQuery) {
		return this.state.metrics(functionId, query);
	}
}
