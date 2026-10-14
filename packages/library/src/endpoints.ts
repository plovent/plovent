/**
 * Endpoints (API.md §5.36): PostHog's saved queries an app runs, its
 * `Endpoint` and `EndpointVersion` (`products/endpoints/backend/models.py`,
 * `logic/crud.py` at `938cae8f0d`). An endpoint is a name and a numbered
 * history of versions, each holding a copy of one query — a question of a
 * saved kind, or SQL — and how its runs are served: their freshness, their
 * budget, whether it may run. Kept beside the insights an endpoint is often
 * copied from, so that copying one is the same transaction as the write.
 *
 * PostHog's version rules: a query that differs from the latest version's,
 * compared as JSON with its keys sorted, makes the next version, which takes
 * the one before's description, freshness and budget; the same query makes
 * none. Versions are never changed but for those settings, and are kept when
 * their endpoint is deleted, softly. A live name is unique, as PostHog's
 * create checks it, and here the database too.
 *
 * Beside them, what runs leave: each hour's counts a version and a token ran
 * up, kept 90 days, as destinations keep their metrics; and the runs that
 * failed or were refused, kept 7 days and 1,000 an endpoint, as PostHog keeps
 * a log of every run. Neither holds a run's values.
 */

import { uuidT } from "@plovent/schema";
import type { InsightsState } from "./insights.ts";
import type { Writer } from "./object.ts";
import { type Outcome, refuse, written } from "./refusals.ts";
import { parsed, type Sql, type Transact } from "./sql.ts";

/** PostHog's `DATA_FRESHNESS_BUCKETS`: how long a run's answer is served from the cache, in seconds. */
export const DATA_FRESHNESS_SECONDS = [900, 1800, 3600, 21600, 43200, 86400, 604800] as const;

/** PostHog's `DEFAULT_DATA_FRESHNESS_SECONDS`: a day. */
export const DEFAULT_DATA_FRESHNESS_SECONDS = 86_400;

/** PostHog's `ENDPOINT_NAME_REGEX`: a letter, then letters, digits, `-` and `_`, 128 at most. */
export const ENDPOINT_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/;

/**
 * PostHog's run durations' buckets (`metrics.py`'s
 * `ENDPOINT_EXECUTION_DURATION_SECONDS`), as upper bounds in milliseconds,
 * the last unbounded: a run is counted in the first it is within.
 */
export const DURATION_BUCKETS_MS = [
	10,
	25,
	50,
	100,
	250,
	500,
	1_000,
	2_500,
	5_000,
	10_000,
	20_000,
	45_000,
	90_000,
	180_000,
	300_000,
	Number.POSITIVE_INFINITY,
] as const;

/** How long runs' hourly counts are kept: 90 days, as destinations' metrics. */
export const USAGE_RETENTION_MS = 90 * 24 * 3_600_000;

/** How long a failed or refused run is kept: 7 days, PostHog's logs' default reach. */
export const FAILURE_RETENTION_MS = 7 * 24 * 3_600_000;

/** How many failed or refused runs an endpoint keeps, the newest. */
export const FAILURES_KEPT = 1_000;

const HOUR_MS = 3_600_000;

const BUCKET_COLUMNS = DURATION_BUCKETS_MS.map((_, i) => `b${i}`);

/** The endpoints' tables, as the seventh migration makes them. */
export const ENDPOINT_TABLES: readonly string[] = [
	`CREATE TABLE endpoints (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		id TEXT NOT NULL UNIQUE,
		name TEXT NOT NULL,
		is_active INTEGER NOT NULL DEFAULT 1,
		current_version INTEGER NOT NULL DEFAULT 1,
		derived_from_insight TEXT,
		tags TEXT NOT NULL DEFAULT '[]',
		deleted INTEGER NOT NULL DEFAULT 0,
		deleted_at INTEGER,
		created_at INTEGER NOT NULL,
		created_by TEXT NOT NULL,
		updated_at INTEGER NOT NULL,
		last_executed_at INTEGER,
		revision INTEGER NOT NULL DEFAULT 0
	)`,
	"CREATE UNIQUE INDEX endpoints_live_name ON endpoints (name) WHERE deleted = 0",
	`CREATE TABLE endpoint_versions (
		endpoint TEXT NOT NULL,
		version INTEGER NOT NULL,
		query TEXT NOT NULL,
		description TEXT NOT NULL DEFAULT '',
		data_freshness_seconds INTEGER NOT NULL,
		max_bytes INTEGER,
		is_active INTEGER NOT NULL DEFAULT 1,
		created_at INTEGER NOT NULL,
		created_by TEXT NOT NULL,
		updated_at INTEGER NOT NULL,
		last_executed_at INTEGER,
		PRIMARY KEY (endpoint, version)
	) WITHOUT ROWID`,
	`CREATE TABLE endpoint_usage (
		endpoint TEXT NOT NULL,
		version INTEGER NOT NULL,
		token TEXT NOT NULL,
		hour INTEGER NOT NULL,
		calls INTEGER NOT NULL DEFAULT 0,
		cached INTEGER NOT NULL DEFAULT 0,
		errors INTEGER NOT NULL DEFAULT 0,
		scanned_bytes INTEGER NOT NULL DEFAULT 0,
		billed_bytes INTEGER NOT NULL DEFAULT 0,
		cost_usd REAL NOT NULL DEFAULT 0,
		ms INTEGER NOT NULL DEFAULT 0,
		${BUCKET_COLUMNS.map((column) => `${column} INTEGER NOT NULL DEFAULT 0`).join(",\n\t\t")},
		PRIMARY KEY (endpoint, version, token, hour)
	) WITHOUT ROWID`,
	"CREATE INDEX endpoint_usage_by_hour ON endpoint_usage (hour)",
	`CREATE TABLE endpoint_failures (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		endpoint TEXT NOT NULL,
		version INTEGER,
		execution_id TEXT NOT NULL,
		token TEXT NOT NULL,
		at INTEGER NOT NULL,
		status INTEGER NOT NULL,
		code TEXT NOT NULL,
		message TEXT NOT NULL
	)`,
	"CREATE INDEX endpoint_failures_by_endpoint ON endpoint_failures (endpoint, at)",
	"CREATE INDEX endpoint_failures_by_time ON endpoint_failures (at)",
];

export interface StoredEndpoint {
	/** A time-ordered UUID. */
	id: string;
	name: string;
	is_active: boolean;
	current_version: number;
	/** Where it was copied from: an insight's short id, kept as sent. */
	derived_from_insight: string | null;
	/** As PostHog's `tagify` keeps them: trimmed, lower case, each once, sorted. */
	tags: string[];
	deleted: boolean;
	deleted_at: number | null;
	created_at: number;
	/** The token's id, or `oauth:<id>`. */
	created_by: string;
	updated_at: number;
	/** When any of its versions last ran: exact. */
	last_executed_at: number | null;
	/** How many versions it has. */
	versions_count: number;
	/** One more at every change to it or its versions: what a copy of it kept elsewhere is checked by. */
	revision: number;
}

export interface StoredEndpointVersion {
	version: number;
	/** The query, as written: a question with its `v`, or `{"kind": "sql", …}`. */
	query: Record<string, unknown>;
	description: string;
	data_freshness_seconds: number;
	/** The most one run may read, in bytes; null for the deployment's own limit. */
	max_bytes: number | null;
	is_active: boolean;
	created_at: number;
	created_by: string;
	updated_at: number;
	last_executed_at: number | null;
}

/** An endpoint, and one of its versions. */
export interface EndpointView {
	endpoint: StoredEndpoint;
	version: StoredEndpointVersion;
}

export interface NewEndpoint extends Writer {
	name: string;
	/** Its query; null to copy the question of the insight `derived_from_insight` names. */
	query: Record<string, unknown> | null;
	description: string;
	is_active: boolean;
	data_freshness_seconds: number;
	max_bytes: number | null;
	derived_from_insight: string | null;
	tags: string[];
}

/** A change: each field sent, and only those. */
export interface EndpointChange extends Writer {
	query?: Record<string, unknown>;
	description?: string;
	is_active?: boolean;
	/** Null for the default, a day. */
	data_freshness_seconds?: number | null;
	/** Null for the deployment's own limit. */
	max_bytes?: number | null;
	tags?: string[];
	/** A version the change targets, PostHog's `?version=N`: its settings, never its query. */
	version?: number;
}

/** What a change answers: the endpoint, and the version it targeted, made or left current. */
export interface EndpointChanged extends EndpointView {
	/** Whether a version was named: then the version is shown, not the endpoint. */
	targeted: boolean;
}

export interface EndpointFilter {
	is_active?: boolean;
	/** Any of these makers. */
	created_by?: readonly string[];
	/** Any of these tags. */
	tags?: readonly string[];
	limit: number;
	offset: number;
}

/** What one run leaves: its hour's counts, its endpoint's and version's last run, a failure's record. */
export interface RunRecord {
	/** The endpoint's id. */
	endpoint: string;
	/** Its version, where the run got as far as one. */
	version: number | null;
	/** The token's id. */
	token: string;
	/** When it ran, epoch ms. */
	at: number;
	/**
	 * `answered` and `cached` answered it, from the engine or the endpoint's
	 * cache; `failed`, the engine did not; `refused`, it was never asked.
	 */
	outcome: "answered" | "cached" | "failed" | "refused";
	ms: number;
	scanned_bytes: number;
	billed_bytes: number;
	cost_usd: number;
	/** A failed or refused run's record: what was said, never what was asked. */
	failure?: { execution_id: string; status: number; code: string; message: string };
}

/** Which runs' counts a usage read takes, and how they are split. */
export interface UsageQuery {
	/** Hours from this one, epoch ms, inclusive. */
	from: number;
	/** Hours before this one, exclusive. */
	to: number;
	/** Only the endpoints of these names, live or deleted. */
	names?: readonly string[];
	/** What each row is split by besides its hour. */
	by: "endpoint" | "version" | "token" | null;
}

export interface UsageRow {
	hour: number;
	/** The endpoint's id and name, split by endpoint or version. */
	endpoint: string | null;
	name: string | null;
	/** Split by version. */
	version: number | null;
	/** Split by token. */
	token: string | null;
	calls: number;
	cached: number;
	errors: number;
	scanned_bytes: number;
	billed_bytes: number;
	cost_usd: number;
	ms: number;
	/** Runs in each of `DURATION_BUCKETS_MS`. */
	buckets: number[];
}

export interface FailureQuery {
	limit: number;
	/** Epoch ms, exclusive. */
	after: number;
	before?: number;
	/** PostHog's levels, upper case: every run kept here is an `ERROR`. */
	levels?: readonly string[];
	/** In its message, any case. */
	search?: string;
	/** A run's `execution_id`. */
	instanceId?: string;
}

export interface StoredFailure {
	endpoint: string;
	version: number | null;
	execution_id: string;
	token: string;
	at: number;
	status: number;
	code: string;
	message: string;
}

interface EndpointRow extends Record<string, SqlStorageValue> {
	id: string;
	name: string;
	is_active: number;
	current_version: number;
	derived_from_insight: string | null;
	tags: string;
	deleted: number;
	deleted_at: number | null;
	created_at: number;
	created_by: string;
	updated_at: number;
	last_executed_at: number | null;
	versions_count: number;
	revision: number;
}

interface VersionRow extends Record<string, SqlStorageValue> {
	version: number;
	query: string;
	description: string;
	data_freshness_seconds: number;
	max_bytes: number | null;
	is_active: number;
	created_at: number;
	created_by: string;
	updated_at: number;
	last_executed_at: number | null;
}

const endpointOf = (row: EndpointRow): StoredEndpoint => ({
	id: row.id,
	name: row.name,
	is_active: row.is_active === 1,
	current_version: row.current_version,
	derived_from_insight: row.derived_from_insight,
	tags: parsed(row.tags, []),
	deleted: row.deleted === 1,
	deleted_at: row.deleted_at,
	created_at: row.created_at,
	created_by: row.created_by,
	updated_at: row.updated_at,
	last_executed_at: row.last_executed_at,
	versions_count: row.versions_count,
	revision: row.revision,
});

const versionOf = (row: VersionRow): StoredEndpointVersion => ({
	version: row.version,
	query: parsed(row.query, {}),
	description: row.description,
	data_freshness_seconds: row.data_freshness_seconds,
	max_bytes: row.max_bytes,
	is_active: row.is_active === 1,
	created_at: row.created_at,
	created_by: row.created_by,
	updated_at: row.updated_at,
	last_executed_at: row.last_executed_at,
});

/** JSON with every object's keys sorted: PostHog's `has_query_changed` compares queries so. */
export function canonicalJson(value: unknown): string {
	const sorted = (node: unknown): unknown => {
		if (Array.isArray(node)) return node.map(sorted);
		if (node === null || typeof node !== "object") return node;
		return Object.fromEntries(
			Object.keys(node)
				.sort()
				.map((key) => [key, sorted((node as Record<string, unknown>)[key])]),
		);
	};
	return JSON.stringify(sorted(value));
}

/** The bucket a run of `ms` milliseconds is counted in. */
export const bucketOf = (ms: number): number =>
	DURATION_BUCKETS_MS.findIndex((bound) => ms <= bound);

const ENDPOINT_SELECT = `SELECT e.*, (SELECT count(*) FROM endpoint_versions v WHERE v.endpoint = e.id) AS versions_count
	FROM endpoints e`;

const noVersion = (version: number) =>
	refuse(400, "invalid_value", `Version ${version} not found for this endpoint.`, "version");

/**
 * The endpoints' writes and reads, over the object's SQL: each write one
 * transaction, an insight's question copied in the same one.
 */
export class Endpoints {
	private readonly sql: Sql;
	private readonly transact: Transact;
	private readonly insights: InsightsState;

	constructor(sql: Sql, transact: Transact, insights: InsightsState) {
		this.sql = sql;
		this.transact = transact;
		this.insights = insights;
	}

	/** A live endpoint, by name. */
	private live(name: string): StoredEndpoint | null {
		const row = this.sql
			.exec<EndpointRow>(`${ENDPOINT_SELECT} WHERE e.name = ? AND e.deleted = 0`, name)
			.toArray()[0];
		return row ? endpointOf(row) : null;
	}

	private versionRow(endpoint: string, version: number): StoredEndpointVersion | null {
		const row = this.sql
			.exec<VersionRow>(
				"SELECT * FROM endpoint_versions WHERE endpoint = ? AND version = ?",
				endpoint,
				version,
			)
			.toArray()[0];
		return row ? versionOf(row) : null;
	}

	private insertVersion(endpoint: string, version: StoredEndpointVersion): void {
		this.sql.exec(
			`INSERT INTO endpoint_versions (endpoint, version, query, description, data_freshness_seconds,
				max_bytes, is_active, created_at, created_by, updated_at, last_executed_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			endpoint,
			version.version,
			JSON.stringify(version.query),
			version.description,
			version.data_freshness_seconds,
			version.max_bytes,
			version.is_active ? 1 : 0,
			version.created_at,
			version.created_by,
			version.updated_at,
			version.last_executed_at,
		);
	}

	/**
	 * An endpoint made, with its first version, PostHog's `create`: its name
	 * free among the live ones; its query as sent, or the question of the
	 * insight it is derived from, copied now.
	 */
	create(input: NewEndpoint): Outcome<EndpointView> {
		return written(this.transact, () => {
			if (this.live(input.name)) {
				throw refuse(
					400,
					"invalid_value",
					"An endpoint with this name already exists for this team.",
					"name",
				);
			}
			let query = input.query;
			let derived = input.derived_from_insight;
			if (query === null) {
				const insight = derived === null ? null : this.insights.find(derived);
				if (!insight) {
					throw refuse(
						400,
						"invalid_value",
						`there is no insight with the id or short id ${derived}`,
						"derived_from_insight",
					);
				}
				query = insight.question;
				derived = insight.short_id;
			}
			const id = uuidT(input.now);
			this.sql.exec(
				`INSERT INTO endpoints (id, name, is_active, current_version, derived_from_insight, tags,
					deleted, created_at, created_by, updated_at)
				 VALUES (?, ?, ?, 1, ?, ?, 0, ?, ?, ?)`,
				id,
				input.name,
				input.is_active ? 1 : 0,
				derived,
				JSON.stringify(input.tags),
				input.now,
				input.by,
				input.now,
			);
			this.insertVersion(id, {
				version: 1,
				query,
				description: input.description,
				data_freshness_seconds: input.data_freshness_seconds,
				max_bytes: input.max_bytes,
				is_active: true,
				created_at: input.now,
				created_by: input.by,
				updated_at: input.now,
				last_executed_at: null,
			});
			return this.read(input.name) as EndpointView;
		});
	}

	/**
	 * A live endpoint and one of its versions, the current unless named:
	 * `version` null where the endpoint has no such version.
	 */
	read(
		name: string,
		version?: number,
	): { endpoint: StoredEndpoint; version: StoredEndpointVersion | null } | null {
		const endpoint = this.live(name);
		if (!endpoint) return null;
		return {
			endpoint,
			version: this.versionRow(endpoint.id, version ?? endpoint.current_version),
		};
	}

	/** A page of live endpoints, by name, each with its current version. */
	list(filter: EndpointFilter): { endpoints: EndpointView[]; has_more: boolean } {
		const where = ["e.deleted = 0"];
		const bindings: unknown[] = [];
		if (filter.is_active !== undefined) {
			where.push("e.is_active = ?");
			bindings.push(filter.is_active ? 1 : 0);
		}
		if (filter.created_by?.length) {
			where.push("e.created_by IN (SELECT value FROM json_each(?))");
			bindings.push(JSON.stringify(filter.created_by));
		}
		if (filter.tags?.length) {
			where.push(
				"EXISTS (SELECT 1 FROM json_each(e.tags) AS tag WHERE tag.value IN (SELECT value FROM json_each(?)))",
			);
			bindings.push(JSON.stringify(filter.tags));
		}
		const rows = this.sql
			.exec<EndpointRow>(
				`${ENDPOINT_SELECT} WHERE ${where.join(" AND ")} ORDER BY e.name LIMIT ? OFFSET ?`,
				...bindings,
				filter.limit + 1,
				filter.offset,
			)
			.toArray();
		return {
			endpoints: rows.slice(0, filter.limit).map((row) => {
				const endpoint = endpointOf(row);
				return {
					endpoint,
					version: this.versionRow(endpoint.id, endpoint.current_version) as StoredEndpointVersion,
				};
			}),
			has_more: rows.length > filter.limit,
		};
	}

	/** A live endpoint's versions, the newest first, a page at a time. */
	versions(
		name: string,
		limit: number,
		offset: number,
	): { endpoint: StoredEndpoint; versions: StoredEndpointVersion[]; has_more: boolean } | null {
		const endpoint = this.live(name);
		if (!endpoint) return null;
		const rows = this.sql
			.exec<VersionRow>(
				"SELECT * FROM endpoint_versions WHERE endpoint = ? ORDER BY version DESC LIMIT ? OFFSET ?",
				endpoint.id,
				limit + 1,
				offset,
			)
			.toArray();
		return {
			endpoint,
			versions: rows.slice(0, limit).map(versionOf),
			has_more: rows.length > limit,
		};
	}

	/**
	 * An endpoint changed, PostHog's `update`: a version named is found, and
	 * its query is not changed; the endpoint's activation, unless a version is
	 * named; a query unlike the latest version's makes the next, which takes
	 * that one's settings; then the settings sent, on the version named, made
	 * or current; then its tags. Null for no such endpoint.
	 */
	update(name: string, change: EndpointChange): Outcome<EndpointChanged> | null {
		const outcome = written(this.transact, () => {
			const endpoint = this.live(name);
			if (!endpoint) return null;
			const targeted = change.version !== undefined;
			let target = this.versionRow(endpoint.id, change.version ?? endpoint.current_version);
			if (!target) throw noVersion(change.version as number);
			if (targeted && change.query !== undefined) {
				throw refuse(
					400,
					"invalid_value",
					"Cannot change query when targeting a specific version. Query changes create a new version.",
					"query",
				);
			}
			let current = endpoint.current_version;
			if (change.query !== undefined) {
				const latest = this.versionRow(
					endpoint.id,
					endpoint.current_version,
				) as StoredEndpointVersion;
				if (canonicalJson(latest.query) !== canonicalJson(change.query)) {
					current += 1;
					target = {
						version: current,
						query: change.query,
						description: latest.description,
						data_freshness_seconds: latest.data_freshness_seconds,
						max_bytes: latest.max_bytes,
						is_active: true,
						created_at: change.now,
						created_by: change.by,
						updated_at: change.now,
						last_executed_at: null,
					};
					this.insertVersion(endpoint.id, target);
				}
			}
			const settings = {
				...(change.description !== undefined ? { description: change.description } : {}),
				...(change.data_freshness_seconds !== undefined
					? {
							data_freshness_seconds:
								change.data_freshness_seconds ?? DEFAULT_DATA_FRESHNESS_SECONDS,
						}
					: {}),
				...(change.max_bytes !== undefined ? { max_bytes: change.max_bytes } : {}),
				...(targeted && change.is_active !== undefined ? { is_active: change.is_active } : {}),
			};
			if (Object.keys(settings).length > 0) {
				target = { ...target, ...settings, updated_at: change.now };
				this.sql.exec(
					`UPDATE endpoint_versions SET description = ?, data_freshness_seconds = ?, max_bytes = ?,
						is_active = ?, updated_at = ?
					 WHERE endpoint = ? AND version = ?`,
					target.description,
					target.data_freshness_seconds,
					target.max_bytes,
					target.is_active ? 1 : 0,
					target.updated_at,
					endpoint.id,
					target.version,
				);
			}
			this.sql.exec(
				`UPDATE endpoints SET is_active = ?, current_version = ?, tags = ?, updated_at = ?,
					revision = revision + 1
				 WHERE id = ?`,
				!targeted && change.is_active !== undefined
					? change.is_active
						? 1
						: 0
					: endpoint.is_active
						? 1
						: 0,
				current,
				JSON.stringify(change.tags ?? endpoint.tags),
				change.now,
				endpoint.id,
			);
			return {
				endpoint: this.live(name) as StoredEndpoint,
				version: target,
				targeted,
			};
		});
		return outcome;
	}

	/** An endpoint deleted, softly: its versions kept, its name free again. False for no such endpoint. */
	remove(name: string, now: number): boolean {
		return this.transact(() => {
			const endpoint = this.live(name);
			if (!endpoint) return false;
			this.sql.exec(
				"UPDATE endpoints SET deleted = 1, deleted_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ?",
				now,
				now,
				endpoint.id,
			);
			return true;
		});
	}

	/**
	 * What a run leaves: its hour's counts, unless it was refused before it
	 * was asked; its endpoint's and version's last run, where it was asked;
	 * and a failed or refused run's record. Old counts and records go as new
	 * ones arrive.
	 */
	record(run: RunRecord): void {
		this.transact(() => {
			const asked = run.outcome !== "refused";
			if (asked && run.version !== null) {
				const bucket = bucketOf(run.ms);
				this.sql.exec(
					`INSERT INTO endpoint_usage (endpoint, version, token, hour, calls, cached, errors,
						scanned_bytes, billed_bytes, cost_usd, ms, ${BUCKET_COLUMNS[bucket]})
					 VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 1)
					 ON CONFLICT (endpoint, version, token, hour) DO UPDATE SET
						calls = calls + 1, cached = cached + excluded.cached, errors = errors + excluded.errors,
						scanned_bytes = scanned_bytes + excluded.scanned_bytes,
						billed_bytes = billed_bytes + excluded.billed_bytes,
						cost_usd = cost_usd + excluded.cost_usd, ms = ms + excluded.ms,
						${BUCKET_COLUMNS[bucket]} = ${BUCKET_COLUMNS[bucket]} + 1`,
					run.endpoint,
					run.version,
					run.token,
					Math.floor(run.at / HOUR_MS) * HOUR_MS,
					run.outcome === "cached" ? 1 : 0,
					run.outcome === "failed" ? 1 : 0,
					Math.round(run.scanned_bytes),
					Math.round(run.billed_bytes),
					run.cost_usd,
					Math.round(run.ms),
				);
				this.sql.exec(
					"UPDATE endpoints SET last_executed_at = ? WHERE id = ?",
					run.at,
					run.endpoint,
				);
				this.sql.exec(
					"UPDATE endpoint_versions SET last_executed_at = ? WHERE endpoint = ? AND version = ?",
					run.at,
					run.endpoint,
					run.version,
				);
			}
			if (run.failure) {
				this.sql.exec(
					`INSERT INTO endpoint_failures (endpoint, version, execution_id, token, at, status, code, message)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
					run.endpoint,
					run.version,
					run.failure.execution_id,
					run.token,
					run.at,
					run.failure.status,
					run.failure.code,
					run.failure.message,
				);
				this.sql.exec(
					`DELETE FROM endpoint_failures WHERE endpoint = ? AND seq NOT IN
						(SELECT seq FROM endpoint_failures WHERE endpoint = ? ORDER BY seq DESC LIMIT ?)`,
					run.endpoint,
					run.endpoint,
					FAILURES_KEPT,
				);
			}
			this.sql.exec("DELETE FROM endpoint_usage WHERE hour < ?", run.at - USAGE_RETENTION_MS);
			this.sql.exec("DELETE FROM endpoint_failures WHERE at < ?", run.at - FAILURE_RETENTION_MS);
		});
	}

	/** Runs' counts by hour, split as asked, over the hours `from` to `to`. */
	usage(query: UsageQuery): UsageRow[] {
		const keys =
			query.by === "endpoint"
				? ["u.endpoint", "e.name"]
				: query.by === "version"
					? ["u.endpoint", "e.name", "u.version"]
					: query.by === "token"
						? ["u.token"]
						: [];
		const where = ["u.hour >= ?", "u.hour < ?"];
		const bindings: unknown[] = [query.from, query.to];
		if (query.names?.length) {
			where.push("e.name IN (SELECT value FROM json_each(?))");
			bindings.push(JSON.stringify(query.names));
		}
		const rows = this.sql
			.exec<Record<string, SqlStorageValue>>(
				`SELECT u.hour AS hour,
					${query.by === "endpoint" || query.by === "version" ? "u.endpoint AS endpoint, e.name AS name," : ""}
					${query.by === "version" ? "u.version AS version," : ""}
					${query.by === "token" ? "u.token AS token," : ""}
					sum(u.calls) AS calls, sum(u.cached) AS cached, sum(u.errors) AS errors,
					sum(u.scanned_bytes) AS scanned_bytes, sum(u.billed_bytes) AS billed_bytes,
					sum(u.cost_usd) AS cost_usd, sum(u.ms) AS ms,
					${BUCKET_COLUMNS.map((column) => `sum(u.${column}) AS ${column}`).join(", ")}
				 FROM endpoint_usage u JOIN endpoints e ON e.id = u.endpoint
				 WHERE ${where.join(" AND ")}
				 GROUP BY ${["u.hour", ...keys].join(", ")}
				 ORDER BY ${["u.hour", ...keys].join(", ")}`,
				...bindings,
			)
			.toArray();
		return rows.map((row) => ({
			hour: Number(row.hour),
			endpoint: typeof row.endpoint === "string" ? row.endpoint : null,
			name: typeof row.name === "string" ? row.name : null,
			version: typeof row.version === "number" ? row.version : null,
			token: typeof row.token === "string" ? row.token : null,
			calls: Number(row.calls),
			cached: Number(row.cached),
			errors: Number(row.errors),
			scanned_bytes: Number(row.scanned_bytes),
			billed_bytes: Number(row.billed_bytes),
			cost_usd: Number(row.cost_usd),
			ms: Number(row.ms),
			buckets: BUCKET_COLUMNS.map((column) => Number(row[column])),
		}));
	}

	/** A live endpoint's failed and refused runs, the newest first. Null for no such endpoint. */
	failures(name: string, query: FailureQuery): StoredFailure[] | null {
		const endpoint = this.live(name);
		if (!endpoint) return null;
		if (query.levels && !query.levels.includes("ERROR")) return [];
		const where = ["endpoint = ?", "at > ?"];
		const bindings: unknown[] = [endpoint.id, query.after];
		if (query.before !== undefined) {
			where.push("at < ?");
			bindings.push(query.before);
		}
		if (query.search) {
			where.push("instr(lower(message), lower(?)) > 0");
			bindings.push(query.search);
		}
		if (query.instanceId) {
			where.push("execution_id = ?");
			bindings.push(query.instanceId);
		}
		return this.sql
			.exec<StoredFailure & Record<string, SqlStorageValue>>(
				`SELECT endpoint, version, execution_id, token, at, status, code, message FROM endpoint_failures
				 WHERE ${where.join(" AND ")} ORDER BY at DESC, seq DESC LIMIT ?`,
				...bindings,
				query.limit,
			)
			.toArray()
			.map((row) => ({ ...row }));
	}
}
