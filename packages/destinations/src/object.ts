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

const SCHEMA = `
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

	constructor(
		sql: Sql,
		now: () => number = Date.now,
		config: WatcherConfig = DEFAULT_WATCHER_CONFIG,
	) {
		this.sql = sql;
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
		for (const log of report.logs) {
			this.sql.exec(
				"INSERT INTO logs (function_id, instance_id, timestamp, level, message) VALUES (?, ?, ?, ?, ?)",
				log.functionId,
				log.instanceId,
				log.timestamp,
				log.level,
				// Every line, however it was made, no longer than one `sanitizeLogMessage` leaves.
				keptLogMessage(log.message),
			);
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

	/**
	 * Logs and metrics past their 90 days, masking counters past their window,
	 * and deliveries past the longest any limit looks back, dropped.
	 */
	prune(now: number): void {
		const cutoff = now - RETENTION_MS;
		this.sql.exec("DELETE FROM logs WHERE timestamp < ?", cutoff);
		this.sql.exec("DELETE FROM metrics WHERE hour < ?", Math.floor(cutoff / HOUR_MS) * HOUR_MS);
		this.sql.exec("DELETE FROM masks WHERE expires_at <= ?", now);
		this.sql.exec("DELETE FROM mask_admitted WHERE expires_at <= ?", now);
		this.sql.exec("DELETE FROM deliveries WHERE at <= ?", now - MAX_LOOK_BACK_MS);
		this.sql.exec("DELETE FROM sent WHERE at <= ?", now - SENT_KEPT_MS);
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

	private tables(): DestinationsState {
		this.state ??= new DestinationsState(
			objectSql(this.ctx.storage.sql, this.env) as unknown as Sql,
		);
		return this.state;
	}

	private async pruneLater(): Promise<void> {
		if ((await this.ctx.storage.getAlarm()) === null)
			await this.ctx.storage.setAlarm(Date.now() + PRUNE_EVERY_MS);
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
		const changes = this.tables().report(report);
		await this.pruneLater();
		return changes;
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
		this.tables().prune(Date.now());
		await this.ctx.storage.setAlarm(Date.now() + PRUNE_EVERY_MS);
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
