/**
 * A project's imports in one Durable Object's SQLite: its sources, their
 * schemas, each schema's syncs and logs, and the tables they fill, as
 * PostHog's Postgres rows keep them (`records.ts`); and what PostHog keeps
 * in Temporal: each schema's schedule, made when its sync settings are,
 * and when it next runs.
 */

import { containsText, type RowOverflow, rowOverflow } from "@plovent/schema";
import type { SyncSchedule } from "./schedule.ts";
import type { JobStatus } from "./types.ts";
import { keptText } from "./kept-text.ts";
import type { WarehouseJob, WarehouseSchema, WarehouseSource, WarehouseTable } from "./records.ts";

/** Room a source's row keeps beside what it is checked with: a status or a flag changed after. */
const SOURCE_ROOM = 16_000;

/**
 * Whether a source's row, as `putSource` writes it, would pass what one row
 * of the imports object holds: null where it fits, else its size and its
 * largest field's. Its webhook's signing secrets are added to, each kept a
 * day past the next, and its inputs merged from many writes, so no one
 * request's body bounds its whole.
 */
export function sourceTooLarge(source: WarehouseSource): RowOverflow | null {
	return rowOverflow(
		[source.id, source.deleted ? 1 : 0, JSON.stringify(source)],
		source,
		SOURCE_ROOM,
	);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sources (
	id TEXT PRIMARY KEY,
	deleted INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS schemas (
	id TEXT PRIMARY KEY,
	source_id TEXT NOT NULL,
	deleted INTEGER NOT NULL,
	schedule TEXT,
	next_run_at INTEGER,
	doc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS schemas_by_source ON schemas (source_id);
CREATE INDEX IF NOT EXISTS schemas_by_next_run ON schemas (next_run_at);
CREATE TABLE IF NOT EXISTS jobs (
	id TEXT PRIMARY KEY,
	source_id TEXT NOT NULL,
	schema_id TEXT NOT NULL,
	status TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_by_source ON jobs (source_id, created_at);
CREATE INDEX IF NOT EXISTS jobs_by_schema ON jobs (schema_id, status);
CREATE TABLE IF NOT EXISTS tables (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	deleted INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tables_by_name ON tables (name, deleted);
CREATE TABLE IF NOT EXISTS logs (
	schema_id TEXT NOT NULL,
	instance_id TEXT NOT NULL,
	timestamp INTEGER NOT NULL,
	level TEXT NOT NULL,
	message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS logs_by_schema ON logs (schema_id, timestamp);
CREATE TABLE IF NOT EXISTS webhook_pending (
	schema_id TEXT NOT NULL,
	object_id TEXT NOT NULL,
	generation INTEGER NOT NULL,
	first_at INTEGER NOT NULL,
	last_at INTEGER NOT NULL,
	PRIMARY KEY (schema_id, object_id)
);
CREATE TABLE IF NOT EXISTS webhook_counts (
	source_id TEXT NOT NULL,
	hour INTEGER NOT NULL,
	received INTEGER NOT NULL DEFAULT 0,
	dropped INTEGER NOT NULL DEFAULT 0,
	skipped INTEGER NOT NULL DEFAULT 0,
	rejected INTEGER NOT NULL DEFAULT 0,
	last_received_at INTEGER,
	PRIMARY KEY (source_id, hour)
);
`;

/** An object delivered and not yet read back: its id, and how many deliveries have named it. */
export interface PendingObject {
	object_id: string;
	generation: number;
}

/** A source's deliveries, counted: noted, dropped for want of a secret, skipped, and refused. */
export interface DeliveryCounts {
	received: number;
	dropped: number;
	skipped: number;
	rejected: number;
}

const HOUR_MS = 60 * 60 * 1000;

/** The SQL a Durable Object runs, which `node:sqlite` can stand in for. */
export interface Sql {
	exec<T extends Record<string, SqlStorageValue>>(
		query: string,
		...bindings: unknown[]
	): { toArray(): T[] };
}

/** Logs are kept 30 days. */
export const LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** The statuses a job ends in, which nothing changes after (`jobs.py`'s terminal set). */
export const TERMINAL_JOB_STATUSES: ReadonlySet<JobStatus> = new Set([
	"Completed",
	"Failed",
	"BillingLimitReached",
	"BillingLimitTooLow",
]);

const parse = <T>(row: { doc: string } | undefined): T | null =>
	row ? (JSON.parse(row.doc) as T) : null;

export class WarehouseState {
	readonly sql: Sql;

	constructor(sql: Sql) {
		this.sql = sql;
		for (const statement of SCHEMA.split(";")
			.map((s) => s.trim())
			.filter(Boolean))
			this.sql.exec(statement);
	}

	// ---- Sources ---------------------------------------------------------

	sources(includeDeleted = false): WarehouseSource[] {
		return this.sql
			.exec<{ doc: string }>(`SELECT doc FROM sources${includeDeleted ? "" : " WHERE deleted = 0"}`)
			.toArray()
			.map((row) => JSON.parse(row.doc) as WarehouseSource)
			.sort((a, b) => b.created_at - a.created_at);
	}

	source(id: string): WarehouseSource | null {
		return parse(
			this.sql.exec<{ doc: string }>("SELECT doc FROM sources WHERE id = ?", id).toArray()[0],
		);
	}

	/** Kept as given: the API checks it first (`sourceTooLarge`). */
	putSource(source: WarehouseSource): WarehouseSource {
		this.sql.exec(
			"INSERT INTO sources (id, deleted, doc) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET deleted = excluded.deleted, doc = excluded.doc",
			source.id,
			source.deleted ? 1 : 0,
			JSON.stringify(source),
		);
		return source;
	}

	// ---- Schemas ---------------------------------------------------------

	schemas(sourceId?: string, includeDeleted = false): WarehouseSchema[] {
		const where = [
			...(sourceId ? ["source_id = ?"] : []),
			...(includeDeleted ? [] : ["deleted = 0"]),
		];
		return this.sql
			.exec<{ doc: string }>(
				`SELECT doc FROM schemas${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`,
				...(sourceId ? [sourceId] : []),
			)
			.toArray()
			.map((row) => JSON.parse(row.doc) as WarehouseSchema)
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	schema(id: string): WarehouseSchema | null {
		return parse(
			this.sql.exec<{ doc: string }>("SELECT doc FROM schemas WHERE id = ?", id).toArray()[0],
		);
	}

	putSchema(schema: WarehouseSchema): WarehouseSchema {
		this.sql.exec(
			`INSERT INTO schemas (id, source_id, deleted, doc) VALUES (?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET deleted = excluded.deleted, doc = excluded.doc`,
			schema.id,
			schema.source_id,
			schema.deleted ? 1 : 0,
			JSON.stringify(schema),
		);
		return schema;
	}

	/** A schema's schedule and its next run; both null to stop it. */
	setSchedule(id: string, schedule: SyncSchedule | null, nextRunAt: number | null): void {
		this.sql.exec(
			"UPDATE schemas SET schedule = ?, next_run_at = ? WHERE id = ?",
			schedule === null ? null : JSON.stringify(schedule),
			nextRunAt,
			id,
		);
	}

	scheduleOf(id: string): { schedule: SyncSchedule | null; nextRunAt: number | null } {
		const row = this.sql
			.exec<{ schedule: string | null; next_run_at: number | null }>(
				"SELECT schedule, next_run_at FROM schemas WHERE id = ?",
				id,
			)
			.toArray()[0];
		return {
			schedule: row?.schedule ? (JSON.parse(row.schedule) as SyncSchedule) : null,
			nextRunAt: row?.next_run_at ?? null,
		};
	}

	/** Schemas whose next run is at or before `now`. */
	due(now: number): Array<{ id: string; schedule: SyncSchedule }> {
		return this.sql
			.exec<{ id: string; schedule: string }>(
				"SELECT id, schedule FROM schemas WHERE deleted = 0 AND next_run_at IS NOT NULL AND next_run_at <= ? AND schedule IS NOT NULL ORDER BY next_run_at",
				now,
			)
			.toArray()
			.map((row) => ({ id: row.id, schedule: JSON.parse(row.schedule) as SyncSchedule }));
	}

	/** When the soonest schema runs next, or null when none is scheduled. */
	nextDue(): number | null {
		const row = this.sql
			.exec<{ at: number | null }>(
				"SELECT min(next_run_at) AS at FROM schemas WHERE deleted = 0 AND schedule IS NOT NULL",
			)
			.toArray()[0];
		return row?.at ?? null;
	}

	// ---- Jobs ------------------------------------------------------------

	createJob(job: WarehouseJob): WarehouseJob {
		this.sql.exec(
			"INSERT INTO jobs (id, source_id, schema_id, status, created_at, doc) VALUES (?, ?, ?, ?, ?, ?)",
			job.id,
			job.source_id,
			job.schema_id,
			job.status,
			job.created_at,
			JSON.stringify(job),
		);
		return job;
	}

	job(id: string): WarehouseJob | null {
		return parse(
			this.sql.exec<{ doc: string }>("SELECT doc FROM jobs WHERE id = ?", id).toArray()[0],
		);
	}

	/**
	 * A job changed. A terminal status is absorbing: once a job has ended, a
	 * different ending is refused (`update_external_data_job`), and null comes back.
	 */
	updateJob(id: string, change: Partial<Omit<WarehouseJob, "id">>): WarehouseJob | null {
		const job = this.job(id);
		if (!job) return null;
		if (
			TERMINAL_JOB_STATUSES.has(job.status) &&
			change.status !== undefined &&
			change.status !== job.status
		)
			return null;
		const next = { ...job, ...change };
		this.sql.exec(
			"UPDATE jobs SET status = ?, doc = ? WHERE id = ?",
			next.status,
			JSON.stringify(next),
			id,
		);
		return next;
	}

	/** A schema's running job, if any: its runs never overlap. */
	runningJob(schemaId: string): WarehouseJob | null {
		return parse(
			this.sql
				.exec<{ doc: string }>(
					"SELECT doc FROM jobs WHERE schema_id = ? AND status = 'Running' ORDER BY created_at DESC LIMIT 1",
					schemaId,
				)
				.toArray()[0],
		);
	}

	/** A source's jobs, newest first: at most `limit`, made in `[after, before)`, of these schemas. */
	jobs(
		sourceId: string,
		query: { after?: number; before?: number; schemas?: string[]; limit?: number } = {},
	): WarehouseJob[] {
		const where = ["source_id = ?"];
		const bindings: unknown[] = [sourceId];
		if (query.after !== undefined) {
			where.push("created_at >= ?");
			bindings.push(query.after);
		}
		if (query.before !== undefined) {
			where.push("created_at < ?");
			bindings.push(query.before);
		}
		if (query.schemas?.length) {
			where.push("schema_id IN (SELECT value FROM json_each(?))");
			bindings.push(JSON.stringify(query.schemas));
		}
		return this.sql
			.exec<{ doc: string }>(
				`SELECT doc FROM jobs WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`,
				...bindings,
				query.limit ?? 50,
			)
			.toArray()
			.map((row) => JSON.parse(row.doc) as WarehouseJob);
	}

	/** The schema's newest job that completed: what `last_run_at` reads. */
	lastCompletedJob(sourceId: string): WarehouseJob | null {
		return parse(
			this.sql
				.exec<{ doc: string }>(
					"SELECT doc FROM jobs WHERE source_id = ? AND status = 'Completed' ORDER BY created_at DESC LIMIT 1",
					sourceId,
				)
				.toArray()[0],
		);
	}

	// ---- Tables ----------------------------------------------------------

	tables(includeDeleted = false): WarehouseTable[] {
		return this.sql
			.exec<{ doc: string }>(`SELECT doc FROM tables${includeDeleted ? "" : " WHERE deleted = 0"}`)
			.toArray()
			.map((row) => JSON.parse(row.doc) as WarehouseTable)
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	table(id: string): WarehouseTable | null {
		return parse(
			this.sql.exec<{ doc: string }>("SELECT doc FROM tables WHERE id = ?", id).toArray()[0],
		);
	}

	tableNamed(name: string): WarehouseTable | null {
		return parse(
			this.sql
				.exec<{ doc: string }>("SELECT doc FROM tables WHERE name = ? AND deleted = 0", name)
				.toArray()[0],
		);
	}

	putTable(table: WarehouseTable): WarehouseTable {
		this.sql.exec(
			"INSERT INTO tables (id, name, deleted, doc) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, deleted = excluded.deleted, doc = excluded.doc",
			table.id,
			table.name,
			table.deleted ? 1 : 0,
			JSON.stringify(table),
		);
		return table;
	}

	// ---- Logs ------------------------------------------------------------

	log(schemaId: string, instanceId: string, level: string, message: string, now: number): void {
		this.sql.exec(
			"INSERT INTO logs (schema_id, instance_id, timestamp, level, message) VALUES (?, ?, ?, ?, ?)",
			schemaId,
			instanceId,
			now,
			level.toUpperCase(),
			keptText(message),
		);
	}

	logs(
		schemaId: string,
		query: {
			limit: number;
			after: number;
			before?: number;
			levels?: string[];
			search?: string;
			instanceId?: string;
		},
	) {
		const where = ["schema_id = ?", "timestamp > ?"];
		const bindings: unknown[] = [schemaId, query.after];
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
			where.push("level IN (SELECT value FROM json_each(?))");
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
				log_source_id: schemaId,
				instance_id: row.instance_id,
				timestamp: new Date(row.timestamp).toISOString(),
				level: row.level,
				message: row.message,
			}));
	}

	/** Logs past their 30 days, gone; and webhooks' counts, kept as long. */
	prune(now: number): void {
		this.sql.exec("DELETE FROM logs WHERE timestamp < ?", now - LOG_RETENTION_MS);
		this.sql.exec(
			"DELETE FROM webhook_counts WHERE hour < ?",
			Math.floor((now - LOG_RETENTION_MS) / HOUR_MS),
		);
	}

	// ---- Webhooks: what was delivered and is still to read ---------------

	/**
	 * An object marked pending in each table, once however many deliveries
	 * name it: a delivery of one already pending moves its generation on, so
	 * a drain that claimed it before leaves it for the next.
	 */
	notePending(schemaIds: readonly string[], objectId: string, now: number): void {
		for (const schemaId of schemaIds) {
			this.sql.exec(
				`INSERT INTO webhook_pending (schema_id, object_id, generation, first_at, last_at) VALUES (?, ?, 1, ?, ?)
				 ON CONFLICT (schema_id, object_id) DO UPDATE SET generation = generation + 1, last_at = excluded.last_at`,
				schemaId,
				objectId,
				now,
				now,
			);
		}
	}

	/** Up to `limit` of a table's pending objects after `after`, in id order, each at its generation now. */
	claimPending(schemaId: string, after: string | null, limit: number): PendingObject[] {
		return this.sql
			.exec<{ object_id: string; generation: number }>(
				"SELECT object_id, generation FROM webhook_pending WHERE schema_id = ? AND object_id > ? ORDER BY object_id LIMIT ?",
				schemaId,
				after ?? "",
				limit,
			)
			.toArray()
			.map((row) => ({ object_id: row.object_id, generation: Number(row.generation) }));
	}

	/** Claimed objects read and committed: each settled, but one delivered again since its claim. */
	settlePending(schemaId: string, claimed: readonly PendingObject[]): void {
		for (const one of claimed) {
			this.sql.exec(
				"DELETE FROM webhook_pending WHERE schema_id = ? AND object_id = ? AND generation = ?",
				schemaId,
				one.object_id,
				one.generation,
			);
		}
	}

	/** A table's objects last delivered before `before`, settled: a full read begun after read them after their changes. */
	settlePendingBefore(schemaId: string, before: number): void {
		this.sql.exec(
			"DELETE FROM webhook_pending WHERE schema_id = ? AND last_at < ?",
			schemaId,
			before,
		);
	}

	/** A table's pending objects dropped: it no longer syncs by webhook. */
	dropPending(schemaId: string): void {
		this.sql.exec("DELETE FROM webhook_pending WHERE schema_id = ?", schemaId);
	}

	/** How many objects each table has pending, by schema id; a table with none is left out. */
	pendingCounts(): Record<string, number> {
		return Object.fromEntries(
			this.sql
				.exec<{ schema_id: string; n: number }>(
					"SELECT schema_id, count(*) AS n FROM webhook_pending GROUP BY schema_id",
				)
				.toArray()
				.map((row) => [row.schema_id, Number(row.n)]),
		);
	}

	/** Whether a table has anything pending. */
	hasPending(schemaId: string): boolean {
		return (
			this.sql
				.exec<{ one: number }>(
					"SELECT 1 AS one FROM webhook_pending WHERE schema_id = ? LIMIT 1",
					schemaId,
				)
				.toArray().length > 0
		);
	}

	/** A source's running drain, if any: one at a time, so its reads stay within Stripe's limits. */
	runningDrain(sourceId: string): WarehouseJob | null {
		return (
			this.sql
				.exec<{ doc: string }>(
					"SELECT doc FROM jobs WHERE source_id = ? AND status = 'Running'",
					sourceId,
				)
				.toArray()
				.map((row) => JSON.parse(row.doc) as WarehouseJob)
				.find((job) => job.drain === true) ?? null
		);
	}

	/** Deliveries counted in the hour of `at`; `received` ones also mark when the last arrived. */
	countDeliveries(sourceId: string, at: number, counts: Partial<DeliveryCounts>): void {
		const received = counts.received ?? 0;
		const dropped = counts.dropped ?? 0;
		const skipped = counts.skipped ?? 0;
		const rejected = counts.rejected ?? 0;
		if (received + dropped + skipped + rejected === 0) return;
		this.sql.exec(
			`INSERT INTO webhook_counts (source_id, hour, received, dropped, skipped, rejected, last_received_at) VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (source_id, hour) DO UPDATE SET
				received = received + excluded.received,
				dropped = dropped + excluded.dropped,
				skipped = skipped + excluded.skipped,
				rejected = rejected + excluded.rejected,
				last_received_at = coalesce(max(last_received_at, excluded.last_received_at), last_received_at, excluded.last_received_at)`,
			sourceId,
			Math.floor(at / HOUR_MS),
			received,
			dropped,
			skipped,
			rejected,
			received > 0 ? at : null,
		);
	}

	/** A source's deliveries counted since `since`, by the hour, and when the last one noted arrived. */
	deliveries(
		sourceId: string,
		since: number,
	): DeliveryCounts & { last_received_at: number | null } {
		const row = this.sql
			.exec<{
				received: number | null;
				dropped: number | null;
				skipped: number | null;
				rejected: number | null;
			}>(
				"SELECT sum(received) AS received, sum(dropped) AS dropped, sum(skipped) AS skipped, sum(rejected) AS rejected FROM webhook_counts WHERE source_id = ? AND hour >= ?",
				sourceId,
				Math.floor(since / HOUR_MS),
			)
			.toArray()[0];
		const last = this.sql
			.exec<{ at: number | null }>(
				"SELECT max(last_received_at) AS at FROM webhook_counts WHERE source_id = ?",
				sourceId,
			)
			.toArray()[0];
		return {
			received: Number(row?.received ?? 0),
			dropped: Number(row?.dropped ?? 0),
			skipped: Number(row?.skipped ?? 0),
			rejected: Number(row?.rejected ?? 0),
			last_received_at: last?.at ?? null,
		};
	}
}
