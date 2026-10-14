/**
 * A project's views (API.md §5.37), PostHog's saved queries and their
 * lineage (`products/data_modeling/backend` at `938cae8f0d`, MIT), kept in
 * the imports object beside the synced tables they read, so that a view's
 * name is checked against those tables in the same transaction it is taken.
 *
 * - **`views`**: each view as a document, PostHog's `DataWarehouseSavedQuery`
 *   — its SQL, revision, columns, target, and the materialized table it
 *   points at — with the state PostHog keeps on its node (`last_run`,
 *   suspension and its reset).
 * - **`view_edges`**: the lineage, one graph a project (no DAGs): an edge
 *   from each thing a view reads to the view. A node is a view by its id, a
 *   synced table `table:<name>`, or a built-in table or view
 *   `posthog:<name>` (`events`, `persons`, `groups`, `exchange_rate`, the
 *   revenue views).
 * - **`view_jobs`**: each run of a view, PostHog's `DataModelingJob`.
 * - **`view_logs`**: what runs logged, by view, kept 30 days as syncs' are.
 * - **`view_generations`**: materialized tables no view reads any more,
 *   each dropped, files and all, once its hour is up.
 */

import { containsText } from "@plovent/schema";
import { keptText } from "./kept-text.ts";
import { LOG_RETENTION_MS, type Sql } from "./store.ts";

/** The namespace materialized views' tables live in. */
export const MODELS_NAMESPACE = "models";

/** A node id for a synced table, and for a built-in one. */
export const tableNode = (name: string) => `table:${name}`;
export const posthogNode = (name: string) => `posthog:${name}`;

/** PostHog's job statuses (`DataModelingJobStatus`). */
export type ModelJobStatus = "Running" | "Completed" | "Failed" | "Cancelled" | "Skipped";

/** The statuses a job ends in: none of them is ever changed for another (`succeed_materialization`). */
export const TERMINAL_MODEL_JOB_STATUSES: ReadonlySet<ModelJobStatus> = new Set([
	"Completed",
	"Failed",
	"Cancelled",
	"Skipped",
]);

/**
 * A setting as a view keeps it, free-form: a value, or a list of names —
 * flat, so that it crosses the object's RPC as it is.
 */
export type SettingValue = string | number | boolean | null | string[];

/** A view's query, as kept: plovent SQL (API.md §6) with its own window. */
export interface ViewQuery {
	kind: "sql";
	query: string;
	window?: { from?: string | number; to?: string | number };
	timezone?: string;
}

/** A column of a view: its name, and its type as SQL answers it (`string`, `integer`, …). */
export interface ViewColumn {
	name: string;
	type: string;
}

/** The table a materialized view is read from, once a run has written one. */
export interface ViewTable {
	namespace: string;
	/** `view_<id hex>_g<generation>`. */
	table: string;
	generation: number;
	/** Its columns, as the run wrote them: each an Iceberg type. */
	columns: Array<{ name: string; type: string }>;
	rows: number;
	bytes: number;
	/** The query revision it was written from. */
	revision: string;
	materialized_at: number;
}

/** What PostHog keeps on a view's node after each run (`update_node_system_properties`). */
export interface LastRun {
	at: number;
	status: ModelJobStatus;
	job_id: string;
	rows?: number;
	duration_seconds?: number;
	error: string | null;
}

/** A view suspended after repeated failures (`node_suspension.py`). */
export interface Suspension {
	at: number;
	reason: string;
	job_id: string;
	/** The query it failed on: an edit to another clears the suspension. */
	query_fingerprint: string | null;
}

export interface StoredView {
	/** A UUIDT, as PostHog's. Its node's id too. */
	id: string;
	name: string;
	deleted: boolean;
	deleted_at: number | null;
	/** The name it had, once deleted: its name is then free again. */
	deleted_name: string | null;
	query: ViewQuery;
	/** Moves when the query does: what a change of the query must name (`edited_history_id`). */
	query_revision: string;
	description: string | null;
	columns: ViewColumn[];
	/** Its target, PostHog's `sync_frequency`: `15min` … `30day`, or null. */
	sync_frequency: string | null;
	/**
	 * The phase its tier is pinned to, minutes past Monday 00:00 UTC, or none:
	 * PostHog's schedule anchor (`tiers.ts`). Absent on a view never anchored.
	 */
	anchor_minutes?: number | null;
	/** The most a run of it may read, in bytes: `QUERY_MAX_BYTES` at most. */
	max_bytes: number | null;
	/** Incremental settings and progress (§5.37): null until incremental runs are built. */
	incremental: { [key: string]: SettingValue } | null;
	incremental_state: { [key: string]: SettingValue } | null;
	is_materialized: boolean;
	table: ViewTable | null;
	/** The newest generation a run has begun, which the next takes the number after. */
	generation: number;
	/** `Modified` on an edit not yet materialized, `Cancelled` by `cancel`: the two PostHog still writes. */
	status: "Modified" | "Cancelled" | null;
	last_run: LastRun | null;
	suspended: Suspension | null;
	/** When a suspension was last cleared, and by what: failures before it no longer count. */
	suspension_reset: { at: number; by: string } | null;
	/**
	 * Erasures its table owes a rebuild for (§5.37): when the first was, the
	 * last, and when the alarm last started a rebuild of it. Until rebuilt it
	 * is read inline, over events the erasures have already hidden; a run
	 * begun after the last pays the debt.
	 */
	owes_rebuild: { since: number; last: number; started: number | null } | null;
	/** PostHog's lineage marker: something it reads is gone. */
	lineage_issue: "unresolved" | null;
	origin: "data_warehouse";
	created_by: string | null;
	created_at: number;
	updated_at: number;
}

/** What a run read, cost and was held to. */
export interface JobCost {
	/** The estimate made before it ran, from the tables' manifests. */
	estimate: { bytes: number; billed_bytes: number; cost_usd: number; files: number } | null;
	scanned_bytes: number;
	billed_bytes: number;
	cost_usd: number;
}

/** A run of a view, PostHog's `DataModelingJob`. */
export interface ModelJob extends JobCost {
	id: string;
	view_id: string;
	status: ModelJobStatus;
	run_mode: "full_refresh" | "incremental" | null;
	full_refresh_reason: string | null;
	rows_materialized: number;
	error: string | null;
	/** The run's Workflow instance. */
	workflow_id: string | null;
	/** What started it: a person's request, or the object itself. */
	trigger: "manual" | "schedule" | "erasure";
	/** The token that asked for it, on a manual run: whose hour it is held to. */
	manually_triggered_by: string | null;
	created_by: string | null;
	created_at: number;
	updated_at: number;
	last_run_at: number;
	/** The generation the run writes, where it writes one. */
	generation: number | null;
}

/** A line of a run's log, as a view's logs read it. */
export interface ViewLogLine {
	log_source_id: string;
	instance_id: string;
	timestamp: string;
	level: string;
	message: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS views (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	deleted INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS views_by_name ON views (name, deleted);
CREATE TABLE IF NOT EXISTS view_edges (
	source TEXT NOT NULL,
	target TEXT NOT NULL,
	PRIMARY KEY (source, target)
);
CREATE INDEX IF NOT EXISTS view_edges_by_target ON view_edges (target);
CREATE TABLE IF NOT EXISTS view_jobs (
	id TEXT PRIMARY KEY,
	view_id TEXT NOT NULL,
	status TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	last_run_at INTEGER NOT NULL,
	workflow_id TEXT,
	doc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS view_jobs_by_view ON view_jobs (view_id, created_at);
CREATE INDEX IF NOT EXISTS view_jobs_by_status ON view_jobs (status, created_at);
CREATE TABLE IF NOT EXISTS view_logs (
	view_id TEXT NOT NULL,
	instance_id TEXT NOT NULL,
	timestamp INTEGER NOT NULL,
	level TEXT NOT NULL,
	message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS view_logs_by_view ON view_logs (view_id, timestamp);
CREATE TABLE IF NOT EXISTS view_generations (
	location TEXT PRIMARY KEY,
	view_id TEXT NOT NULL,
	drop_at INTEGER NOT NULL
);
`;

const parse = <T>(row: { doc: string } | undefined): T | null =>
	row ? (JSON.parse(row.doc) as T) : null;

/** The views, their lineage, runs, logs and old tables, in the object's SQLite. */
export class ViewsState {
	readonly sql: Sql;

	constructor(sql: Sql) {
		this.sql = sql;
		for (const statement of SCHEMA.split(";")
			.map((s) => s.trim())
			.filter(Boolean))
			this.sql.exec(statement);
	}

	// ---- Views -----------------------------------------------------------

	/** The live views, newest first; the deleted too where asked. */
	views(includeDeleted = false): StoredView[] {
		return this.sql
			.exec<{ doc: string }>(`SELECT doc FROM views${includeDeleted ? "" : " WHERE deleted = 0"}`)
			.toArray()
			.map((row) => JSON.parse(row.doc) as StoredView)
			.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1));
	}

	view(id: string): StoredView | null {
		return parse(
			this.sql.exec<{ doc: string }>("SELECT doc FROM views WHERE id = ?", id).toArray()[0],
		);
	}

	/** The live view of a name: names are unique among live views. */
	viewNamed(name: string): StoredView | null {
		return parse(
			this.sql
				.exec<{ doc: string }>("SELECT doc FROM views WHERE name = ? AND deleted = 0", name)
				.toArray()[0],
		);
	}

	putView(view: StoredView): StoredView {
		this.sql.exec(
			"INSERT INTO views (id, name, deleted, doc) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, deleted = excluded.deleted, doc = excluded.doc",
			view.id,
			view.name,
			view.deleted ? 1 : 0,
			JSON.stringify(view),
		);
		return view;
	}

	// ---- Lineage -----------------------------------------------------------

	edges(): Edge[] {
		return this.sql
			.exec<{ source: string; target: string }>(
				"SELECT source, target FROM view_edges ORDER BY target, source",
			)
			.toArray()
			.map((row) => ({ source: row.source, target: row.target }));
	}

	/** What a view reads: its incoming edges' sources. */
	parents(target: string): string[] {
		return this.sql
			.exec<{ source: string }>(
				"SELECT source FROM view_edges WHERE target = ? ORDER BY source",
				target,
			)
			.toArray()
			.map((row) => row.source);
	}

	/** What reads a node directly. */
	children(source: string): string[] {
		return this.sql
			.exec<{ target: string }>(
				"SELECT target FROM view_edges WHERE source = ? ORDER BY target",
				source,
			)
			.toArray()
			.map((row) => row.target);
	}

	/** A view's incoming edges replaced whole, as PostHog's `replace_incoming_edges` does. */
	replaceParents(target: string, sources: readonly string[]): void {
		this.sql.exec("DELETE FROM view_edges WHERE target = ?", target);
		for (const source of new Set(sources)) {
			this.sql.exec(
				"INSERT INTO view_edges (source, target) VALUES (?, ?) ON CONFLICT DO NOTHING",
				source,
				target,
			);
		}
	}

	/** A view's node gone: its incoming edges, and any edge out of it. */
	dropNode(id: string): void {
		this.sql.exec("DELETE FROM view_edges WHERE target = ? OR source = ?", id, id);
	}

	// ---- Jobs ----------------------------------------------------------------

	createJob(job: ModelJob): ModelJob {
		this.sql.exec(
			"INSERT INTO view_jobs (id, view_id, status, created_at, last_run_at, workflow_id, doc) VALUES (?, ?, ?, ?, ?, ?, ?)",
			job.id,
			job.view_id,
			job.status,
			job.created_at,
			job.last_run_at,
			job.workflow_id,
			JSON.stringify(job),
		);
		return job;
	}

	job(id: string): ModelJob | null {
		return parse(
			this.sql.exec<{ doc: string }>("SELECT doc FROM view_jobs WHERE id = ?", id).toArray()[0],
		);
	}

	/**
	 * A job changed. A job that has ended keeps its status, and its error, the
	 * first terminal state a run reached (`fail_materialization`): null comes
	 * back when a change would end it again.
	 */
	updateJob(id: string, change: Partial<Omit<ModelJob, "id" | "view_id">>): ModelJob | null {
		const job = this.job(id);
		if (!job) return null;
		if (TERMINAL_MODEL_JOB_STATUSES.has(job.status) && change.status !== undefined) return null;
		const next = { ...job, ...change };
		this.sql.exec(
			"UPDATE view_jobs SET status = ?, last_run_at = ?, workflow_id = ?, doc = ? WHERE id = ?",
			next.status,
			next.last_run_at,
			next.workflow_id,
			JSON.stringify(next),
			id,
		);
		return next;
	}

	/** Jobs, newest first: a view's, of a status, `[offset, offset + limit)`. */
	jobs(
		query: { viewId?: string; status?: ModelJobStatus; limit?: number; offset?: number } = {},
	): ModelJob[] {
		const where: string[] = [];
		const bindings: unknown[] = [];
		if (query.viewId !== undefined) {
			where.push("view_id = ?");
			bindings.push(query.viewId);
		}
		if (query.status !== undefined) {
			where.push("status = ?");
			bindings.push(query.status);
		}
		return this.sql
			.exec<{ doc: string }>(
				`SELECT doc FROM view_jobs${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
				...bindings,
				query.limit ?? 100,
				query.offset ?? 0,
			)
			.toArray()
			.map((row) => JSON.parse(row.doc) as ModelJob);
	}

	/** How many jobs `jobs` would list without its page. */
	countJobs(query: { viewId?: string; status?: ModelJobStatus } = {}): number {
		const where: string[] = [];
		const bindings: unknown[] = [];
		if (query.viewId !== undefined) {
			where.push("view_id = ?");
			bindings.push(query.viewId);
		}
		if (query.status !== undefined) {
			where.push("status = ?");
			bindings.push(query.status);
		}
		const row = this.sql
			.exec<{ n: number }>(
				`SELECT count(*) AS n FROM view_jobs${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`,
				...bindings,
			)
			.toArray()[0];
		return Number(row?.n ?? 0);
	}

	/** The job whose run serves the view: the newest to have run (`_serving_run`). */
	servingJob(viewId: string): ModelJob | null {
		return parse(
			this.sql
				.exec<{ doc: string }>(
					"SELECT doc FROM view_jobs WHERE view_id = ? ORDER BY last_run_at DESC, created_at DESC, id DESC LIMIT 1",
					viewId,
				)
				.toArray()[0],
		);
	}

	/** Each view's newest job that is not running, newest first (`recent`). */
	recentJobs(): ModelJob[] {
		return this.sql
			.exec<{ doc: string }>(
				`SELECT doc FROM view_jobs j WHERE status <> 'Running' AND id = (
					SELECT id FROM view_jobs k WHERE k.view_id = j.view_id AND k.status <> 'Running'
					ORDER BY k.created_at DESC, k.id DESC LIMIT 1
				) ORDER BY created_at DESC, id DESC`,
			)
			.toArray()
			.map((row) => JSON.parse(row.doc) as ModelJob);
	}

	/** Jobs still running: a view's, or every view's. */
	runningJobs(viewId?: string): ModelJob[] {
		return this.sql
			.exec<{ doc: string }>(
				`SELECT doc FROM view_jobs WHERE status = 'Running'${viewId ? " AND view_id = ?" : ""} ORDER BY created_at DESC, id DESC`,
				...(viewId ? [viewId] : []),
			)
			.toArray()
			.map((row) => JSON.parse(row.doc) as ModelJob);
	}

	/** A view's jobs before one made at `before`, newest first, skips left out. */
	jobsBefore(viewId: string, before: number, limit: number): ModelJob[] {
		return this.sql
			.exec<{ doc: string }>(
				"SELECT doc FROM view_jobs WHERE view_id = ? AND created_at < ? AND status <> 'Skipped' ORDER BY created_at DESC, id DESC LIMIT ?",
				viewId,
				before,
				limit,
			)
			.toArray()
			.map((row) => JSON.parse(row.doc) as ModelJob);
	}

	/** A view's newest jobs made after `since`, skips left out: what a suspension counts. */
	jobsSince(viewId: string, since: number | null, limit: number): ModelJob[] {
		return this.sql
			.exec<{ doc: string }>(
				"SELECT doc FROM view_jobs WHERE view_id = ? AND status <> 'Skipped' AND created_at > ? ORDER BY created_at DESC, id DESC LIMIT ?",
				viewId,
				since ?? -1,
				limit,
			)
			.toArray()
			.map((row) => JSON.parse(row.doc) as ModelJob);
	}

	/**
	 * Bytes the runs made since `since`, but `except` and those `counts` leaves
	 * out, read or are estimated to, whatever started them: what the project's
	 * daily budget counts (§5.37).
	 */
	runBytesSince(
		since: number,
		except?: string,
		counts: (job: ModelJob) => boolean = () => true,
	): number {
		let bytes = 0;
		for (const row of this.sql
			.exec<{ doc: string }>(
				"SELECT doc FROM view_jobs WHERE created_at >= ? AND status <> 'Skipped'",
				since,
			)
			.toArray()) {
			const job = JSON.parse(row.doc) as ModelJob;
			if (job.id === except || !counts(job)) continue;
			bytes += Math.max(job.scanned_bytes, job.estimate?.bytes ?? 0);
		}
		return bytes;
	}

	// ---- Logs ------------------------------------------------------------

	log(viewId: string, instanceId: string, level: string, message: string, now: number): void {
		this.sql.exec(
			"INSERT INTO view_logs (view_id, instance_id, timestamp, level, message) VALUES (?, ?, ?, ?, ?)",
			viewId,
			instanceId,
			now,
			level.toUpperCase(),
			keptText(message),
		);
	}

	logs(
		viewId: string,
		query: {
			limit: number;
			after: number;
			before?: number;
			levels?: string[];
			search?: string;
			instanceId?: string;
		},
	): ViewLogLine[] {
		const where = ["view_id = ?", "timestamp > ?"];
		const bindings: unknown[] = [viewId, query.after];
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
				`SELECT instance_id, timestamp, level, message FROM view_logs WHERE ${where.join(" AND ")} ORDER BY timestamp DESC, rowid DESC LIMIT ?`,
				...bindings,
				query.limit,
			)
			.toArray()
			.map((row) => ({
				log_source_id: viewId,
				instance_id: row.instance_id,
				timestamp: new Date(row.timestamp).toISOString(),
				level: row.level,
				message: row.message,
			}));
	}

	/** Logs past their 30 days, gone. */
	prune(now: number): void {
		this.sql.exec("DELETE FROM view_logs WHERE timestamp < ?", now - LOG_RETENTION_MS);
	}

	// ---- Old tables --------------------------------------------------------

	/** A table no view reads any more, to drop at `at`; the sooner of two. */
	scheduleDrop(location: string, viewId: string, at: number): void {
		this.sql.exec(
			"INSERT INTO view_generations (location, view_id, drop_at) VALUES (?, ?, ?) ON CONFLICT (location) DO UPDATE SET drop_at = min(drop_at, excluded.drop_at)",
			location,
			viewId,
			at,
		);
	}

	/** The tables due to be dropped. */
	dueDrops(now: number): Array<{ location: string; view_id: string }> {
		return this.sql
			.exec<{ location: string; view_id: string }>(
				"SELECT location, view_id FROM view_generations WHERE drop_at <= ? ORDER BY drop_at",
				now,
			)
			.toArray();
	}

	dropped(location: string): void {
		this.sql.exec("DELETE FROM view_generations WHERE location = ?", location);
	}

	/** A drop that failed, or had no catalog to drop from, tried again at `at`. */
	postponeDrop(location: string, at: number): void {
		this.sql.exec("UPDATE view_generations SET drop_at = ? WHERE location = ?", at, location);
	}

	/** When the soonest drop is due; null with none waiting. */
	nextDrop(): number | null {
		const row = this.sql
			.exec<{ at: number | null }>("SELECT min(drop_at) AS at FROM view_generations")
			.toArray()[0];
		return row?.at ?? null;
	}
}

// ---------------------------------------------------------------------------
// The graph.

/** An edge of the lineage: `source` is read by `target`. */
export interface Edge {
	source: string;
	target: string;
}

/**
 * Whether `target` reading `sources` would close a cycle, as PostHog's
 * `Edge.save` refuses one: a source that is the target itself, or one the
 * target already reaches downstream, through the edges but its own incoming.
 */
export function closesCycle(
	edges: readonly Edge[],
	target: string,
	sources: Iterable<string>,
): boolean {
	const others = edges.filter((edge) => edge.target !== target);
	const reached = reach(others, [target], "down", null);
	for (const source of sources) if (source === target || reached.has(source)) return true;
	return false;
}

/**
 * The nodes `start` reaches within `depth` hops — every hop where `depth` is
 * null — the start left out (`_reachable_node_ids`): upstream by edges into
 * the frontier, downstream by edges out of it.
 */
export function reach(
	edges: readonly Edge[],
	start: readonly string[],
	direction: "up" | "down",
	depth: number | null,
): Set<string> {
	const next = new Map<string, string[]>();
	for (const { source, target } of edges) {
		const [from, to] = direction === "up" ? [target, source] : [source, target];
		const list = next.get(from);
		if (list) list.push(to);
		else next.set(from, [to]);
	}
	const begun = new Set(start);
	const reached = new Set<string>();
	let frontier = new Set(start);
	const hops = depth ?? Number.POSITIVE_INFINITY;
	for (let hop = 0; frontier.size > 0 && hop < hops; hop++) {
		const found = new Set<string>();
		for (const node of frontier) {
			for (const neighbour of next.get(node) ?? []) {
				if (!reached.has(neighbour) && !begun.has(neighbour)) found.add(neighbour);
			}
		}
		for (const node of found) reached.add(node);
		frontier = found;
	}
	return reached;
}

/** A run's nodes in an order nothing reads before what it reads: a cycle among them, refused. */
export class CycleError extends Error {
	constructor(nodes: readonly string[]) {
		super(`the views to run read each other in a cycle: ${nodes.join(", ")}`);
		this.name = "CycleError";
	}
}

/**
 * Kahn's levels over `nodes`, by the edges among them (`_dag_execution_levels`):
 * each level reads only from those before it, in the order the nodes were
 * given. An edge from a node outside the set does not hold a node back.
 */
export function executionLevels(nodes: readonly string[], edges: readonly Edge[]): string[][] {
	const set = new Set(nodes);
	const parents = new Map<string, Set<string>>();
	const children = new Map<string, Set<string>>();
	for (const { source, target } of edges) {
		if (!set.has(source) || !set.has(target)) continue;
		(parents.get(target) ?? parents.set(target, new Set()).get(target))?.add(source);
		(children.get(source) ?? children.set(source, new Set()).get(source))?.add(target);
	}
	const waiting = new Map(nodes.map((node) => [node, parents.get(node)?.size ?? 0]));
	const levels: string[][] = [];
	let remaining = [...set];
	while (remaining.length > 0) {
		const level = remaining.filter((node) => waiting.get(node) === 0);
		if (level.length === 0) throw new CycleError(remaining);
		levels.push(level);
		const done = new Set(level);
		remaining = remaining.filter((node) => !done.has(node));
		for (const node of level) {
			for (const child of children.get(node) ?? []) {
				waiting.set(child, (waiting.get(child) ?? 1) - 1);
			}
		}
	}
	return levels;
}

/** Every node downstream of each, through any number of edges (`_get_downstream_lookup`). */
export function downstreamOf(edges: readonly Edge[]): Map<string, Set<string>> {
	const nodes = new Set(edges.flatMap((edge) => [edge.source, edge.target]));
	return new Map([...nodes].map((node) => [node, reach(edges, [node], "down", null)]));
}

/** The table a view's generation is written to: its id without dashes, and the generation. */
export function viewTableName(viewId: string, generation: number): string {
	return `view_${viewId.replaceAll("-", "").toLowerCase()}_g${generation}`;
}
