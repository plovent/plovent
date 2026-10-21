/**
 * Insights: saved questions (API.md §5.28), PostHog's `Insight`
 * (`products/product_analytics/backend/models/insight.py` at `6e7cc9f`), its
 * definition a plovent question rather than a PostHog query node. Kept as
 * PostHog keeps them: a project's own id and an eight-character `short_id`,
 * `deleted` never purged, `last_modified_at` moving only for what changes the
 * insight (`MATERIAL_INSIGHT_FIELDS`).
 *
 * Beside each insight, the actions its question names (`insight_actions`),
 * written with the question, which `GET /v0/actions/{id}/references` reads
 * where PostHog scans every insight's JSON for them.
 */

import { inParts } from "@plovent/schema";
import { marks, parsed, type Sql } from "./sql.ts";

/** The insights' tables, as the first migration makes them. */
export const INSIGHT_TABLES: readonly string[] = [
	`CREATE TABLE insights (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		short_id TEXT NOT NULL UNIQUE,
		name TEXT,
		derived_name TEXT,
		description TEXT,
		kind TEXT NOT NULL,
		question TEXT NOT NULL,
		display TEXT,
		favorited INTEGER NOT NULL DEFAULT 0,
		tags TEXT NOT NULL DEFAULT '[]',
		deleted INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		created_by TEXT NOT NULL,
		last_modified_at INTEGER NOT NULL,
		last_modified_by TEXT NOT NULL,
		updated_at INTEGER NOT NULL
	)`,
	"CREATE INDEX insights_by_modified ON insights (last_modified_at DESC, id DESC) WHERE deleted = 0",
	`CREATE TABLE insight_actions (
		action_id INTEGER NOT NULL,
		insight_id INTEGER NOT NULL,
		PRIMARY KEY (action_id, insight_id)
	) WITHOUT ROWID`,
	"CREATE INDEX insight_actions_by_insight ON insight_actions (insight_id)",
];

/** A tile an insight is on, of a dashboard not deleted: PostHog's `dashboard_tiles`. */
export interface InsightTile {
	id: number;
	dashboard_id: number;
}

export interface StoredInsight {
	id: number;
	/** Eight characters of `[A-Za-z0-9]`, as PostHog's `generate_short_id`; unique in the project. */
	short_id: string;
	name: string | null;
	/** What a client derived from the question to show when there is no name; never computed here. */
	derived_name: string | null;
	description: string | null;
	/** The question, as written, with the version it was written for: `"v": 1`. */
	question: Record<string, unknown>;
	/** How a client draws it: kept as written, never read here. */
	display: Record<string, unknown> | null;
	favorited: boolean;
	/** As PostHog's `tagify` keeps them: trimmed, lower case, each once, sorted. */
	tags: string[];
	deleted: boolean;
	/** Epoch ms. */
	created_at: number;
	/** The token's id, or `oauth:<id>`. */
	created_by: string;
	/**
	 * Whether a limited credential made it (API.md §5.45): theirs to change
	 * then, where one a person made is asked of a person.
	 */
	agent_made: boolean;
	last_modified_at: number;
	last_modified_by: string;
	/** Any write. */
	updated_at: number;
	/** Its live tiles on live dashboards, by id. */
	dashboard_tiles: InsightTile[];
}

/** What an insight is written with: everything but what is derived from it. */
export type InsightRecord = Omit<StoredInsight, "id" | "dashboard_tiles">;

/** What a search ranks an insight by, and orders it by after. */
export interface InsightSearchRow {
	id: number;
	name: string | null;
	derived_name: string | null;
	description: string | null;
	tags: string[];
	created_at: number;
	last_modified_at: number;
	updated_at: number;
}

/** What an insight may be ordered by, PostHog's `order`. */
export const INSIGHT_ORDERS = [
	"id",
	"name",
	"created_at",
	"last_modified_at",
	"updated_at",
] as const;
export type InsightOrder = (typeof INSIGHT_ORDERS)[number];

/** Which insights a list asks for: every one of these holds. */
export interface InsightFilter {
	favorited?: boolean;
	/** Any of these tags. */
	tags?: readonly string[];
	/** Any of these makers. */
	created_by?: readonly string[];
	/** Any of these question kinds. */
	kinds?: readonly string[];
	short_id?: string;
	/** Only these, as a dashboard filter or a search has found them. */
	ids?: readonly number[];
	/** Epoch ms, exclusive, as PostHog's `__gt` and `__lt`. */
	modified_after?: number;
	modified_before?: number;
	created_after?: number;
	created_before?: number;
}

export interface InsightPageQuery extends InsightFilter {
	order: { field: InsightOrder; descending: boolean };
	limit: number;
	offset: number;
}

interface InsightRow extends Record<string, SqlStorageValue> {
	id: number;
	short_id: string;
	name: string | null;
	derived_name: string | null;
	description: string | null;
	kind: string;
	question: string;
	display: string | null;
	favorited: number;
	tags: string;
	deleted: number;
	created_at: number;
	created_by: string;
	agent_made: number;
	last_modified_at: number;
	last_modified_by: string;
	updated_at: number;
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** PostHog's `generate_short_id`: eight characters of `[A-Za-z0-9]`, each drawn evenly. */
export function newShortId(): string {
	const out: string[] = [];
	const bytes = new Uint8Array(16);
	while (out.length < 8) {
		crypto.getRandomValues(bytes);
		// 248 is the largest multiple of 62 a byte holds: what is past it would favour the first letters.
		for (const byte of bytes)
			if (byte < 248 && out.length < 8) out.push(ALPHABET[byte % 62] as string);
	}
	return out.join("");
}

/** A question's kind, kept beside it for lists to filter on. */
const kindOf = (question: Record<string, unknown>): string =>
	typeof question.kind === "string" ? question.kind : "";

const insightOf = (row: InsightRow, tiles: InsightTile[] = []): StoredInsight => ({
	id: row.id,
	short_id: row.short_id,
	name: row.name,
	derived_name: row.derived_name,
	description: row.description,
	question: parsed(row.question, {}),
	display: parsed(row.display, null),
	favorited: row.favorited === 1,
	tags: parsed(row.tags, []),
	deleted: row.deleted === 1,
	created_at: row.created_at,
	created_by: row.created_by,
	agent_made: row.agent_made === 1,
	last_modified_at: row.last_modified_at,
	last_modified_by: row.last_modified_by,
	updated_at: row.updated_at,
	dashboard_tiles: tiles,
});

/** An order's SQL: names without regard to case, then as written, a name null after any; ties by id. */
function orderBy({ field, descending }: InsightPageQuery["order"]): string {
	const direction = descending ? "DESC" : "ASC";
	if (field === "name")
		return `(name IS NULL) ${direction}, name COLLATE NOCASE ${direction}, name ${direction}, id ${direction}`;
	return field === "id" ? `id ${direction}` : `${field} ${direction}, id ${direction}`;
}

export class InsightsState {
	readonly sql: Sql;

	constructor(sql: Sql) {
		this.sql = sql;
	}

	/** Writes a new insight and the actions its question names: its id. */
	insert(record: InsightRecord, actions: readonly number[]): number {
		this.sql.exec(
			`INSERT INTO insights (short_id, name, derived_name, description, kind, question, display,
				favorited, tags, deleted, created_at, created_by, agent_made, last_modified_at, last_modified_by,
				updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			record.short_id,
			record.name,
			record.derived_name,
			record.description,
			kindOf(record.question),
			JSON.stringify(record.question),
			record.display === null ? null : JSON.stringify(record.display),
			record.favorited ? 1 : 0,
			JSON.stringify(record.tags),
			record.deleted ? 1 : 0,
			record.created_at,
			record.created_by,
			record.agent_made ? 1 : 0,
			record.last_modified_at,
			record.last_modified_by,
			record.updated_at,
		);
		const id = this.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").toArray()[0]
			?.id as number;
		this.setActions(id, actions);
		return id;
	}

	/** A short id no insight of the project has. */
	freeShortId(): string {
		for (;;) {
			const id = newShortId();
			if (!this.sql.exec("SELECT 1 AS one FROM insights WHERE short_id = ?", id).toArray()[0])
				return id;
		}
	}

	/** Its fields replaced by these: the whole record, as read and changed. */
	update(id: number, record: InsightRecord): void {
		this.sql.exec(
			`UPDATE insights SET name = ?, derived_name = ?, description = ?, kind = ?, question = ?,
				display = ?, favorited = ?, tags = ?, deleted = ?, last_modified_at = ?, last_modified_by = ?,
				updated_at = ?
			 WHERE id = ?`,
			record.name,
			record.derived_name,
			record.description,
			kindOf(record.question),
			JSON.stringify(record.question),
			record.display === null ? null : JSON.stringify(record.display),
			record.favorited ? 1 : 0,
			JSON.stringify(record.tags),
			record.deleted ? 1 : 0,
			record.last_modified_at,
			record.last_modified_by,
			record.updated_at,
			id,
		);
	}

	/** Deleted or brought back, every one of these at once. */
	setDeleted(ids: readonly number[], deleted: boolean, now: number): void {
		for (const part of inParts(ids, 2))
			this.sql.exec(
				`UPDATE insights SET deleted = ?, updated_at = ? WHERE id IN (${marks(part)})`,
				deleted ? 1 : 0,
				now,
				...part,
			);
	}

	/** The actions an insight's question names, as written last. */
	setActions(id: number, actions: readonly number[]): void {
		this.sql.exec("DELETE FROM insight_actions WHERE insight_id = ?", id);
		for (const action of new Set(actions))
			this.sql.exec(
				"INSERT INTO insight_actions (action_id, insight_id) VALUES (?, ?)",
				action,
				id,
			);
	}

	actionsOf(id: number): number[] {
		return this.sql
			.exec<{ action_id: number }>(
				"SELECT action_id FROM insight_actions WHERE insight_id = ? ORDER BY action_id",
				id,
			)
			.toArray()
			.map((row) => row.action_id);
	}

	/** One insight, by id; a deleted one only where asked. */
	byId(id: number, includeDeleted = false): StoredInsight | null {
		const row = this.sql
			.exec<InsightRow>(
				`SELECT * FROM insights WHERE id = ?${includeDeleted ? "" : " AND deleted = 0"}`,
				id,
			)
			.toArray()[0];
		return row ? insightOf(row) : null;
	}

	/**
	 * One insight, by its id or short id, as PostHog's path takes either
	 * (`resolve_insight_by_id_or_short_id`): digits are tried as the id first,
	 * then as a short id, since a few short ids are digits.
	 */
	find(ref: string, includeDeleted = false): StoredInsight | null {
		const byId = /^[0-9]{1,15}$/.test(ref) ? this.byId(Number(ref), includeDeleted) : null;
		if (byId) return byId;
		const row = this.sql
			.exec<InsightRow>(
				`SELECT * FROM insights WHERE short_id = ?${includeDeleted ? "" : " AND deleted = 0"}`,
				ref,
			)
			.toArray()[0];
		return row ? insightOf(row) : null;
	}

	/** These insights, not deleted, in the order asked. */
	byIds(ids: readonly number[]): StoredInsight[] {
		const rows = inParts(ids).flatMap((part) =>
			this.sql
				.exec<InsightRow>(
					`SELECT * FROM insights WHERE deleted = 0 AND id IN (${marks(part)})`,
					...part,
				)
				.toArray(),
		);
		const byId = new Map(rows.map((row) => [row.id, insightOf(row)]));
		return ids.flatMap((id) => byId.get(id) ?? []);
	}

	/** A list's filter, each list bound as one JSON array: one query, however long the lists. */
	private where(filter: InsightFilter): { sql: string; bindings: unknown[] } {
		const where = ["deleted = 0"];
		const bindings: unknown[] = [];
		const add = (clause: string, ...values: unknown[]) => {
			where.push(clause);
			bindings.push(...values);
		};
		if (filter.favorited !== undefined) add("favorited = ?", filter.favorited ? 1 : 0);
		if (filter.tags?.length)
			add(
				"EXISTS (SELECT 1 FROM json_each(insights.tags) AS tag WHERE tag.value IN (SELECT value FROM json_each(?)))",
				JSON.stringify(filter.tags),
			);
		if (filter.created_by?.length)
			add("created_by IN (SELECT value FROM json_each(?))", JSON.stringify(filter.created_by));
		if (filter.kinds?.length)
			add("kind IN (SELECT value FROM json_each(?))", JSON.stringify(filter.kinds));
		if (filter.short_id !== undefined) add("short_id = ?", filter.short_id);
		if (filter.ids) {
			if (filter.ids.length === 0) add("0");
			else add("id IN (SELECT value FROM json_each(?))", JSON.stringify(filter.ids));
		}
		if (filter.modified_after !== undefined) add("last_modified_at > ?", filter.modified_after);
		if (filter.modified_before !== undefined) add("last_modified_at < ?", filter.modified_before);
		if (filter.created_after !== undefined) add("created_at > ?", filter.created_after);
		if (filter.created_before !== undefined) add("created_at < ?", filter.created_before);
		return { sql: where.join(" AND "), bindings };
	}

	/** A page of the insights a list asks for, and whether there are more after it. */
	page(query: InsightPageQuery): { insights: StoredInsight[]; has_more: boolean } {
		const { sql, bindings } = this.where(query);
		const rows = this.sql
			.exec<InsightRow>(
				`SELECT * FROM insights WHERE ${sql} ORDER BY ${orderBy(query.order)} LIMIT ? OFFSET ?`,
				...bindings,
				query.limit + 1,
				query.offset,
			)
			.toArray();
		return {
			insights: rows.slice(0, query.limit).map((row) => insightOf(row)),
			has_more: rows.length > query.limit,
		};
	}

	/** Every insight a list asks for, as a search ranks them: no question, no paging. */
	searchRows(filter: InsightFilter): InsightSearchRow[] {
		const { sql, bindings } = this.where(filter);
		return this.sql
			.exec<{
				id: number;
				name: string | null;
				derived_name: string | null;
				description: string | null;
				tags: string;
				created_at: number;
				last_modified_at: number;
				updated_at: number;
			}>(
				`SELECT id, name, derived_name, description, tags, created_at, last_modified_at, updated_at
				 FROM insights WHERE ${sql}`,
				...bindings,
			)
			.toArray()
			.map((row) => ({ ...row, tags: parsed<string[]>(row.tags, []) }));
	}

	/** The insights not deleted whose questions name the action, by id. */
	namingAction(actionId: number): StoredInsight[] {
		return this.sql
			.exec<InsightRow>(
				`SELECT insights.* FROM insights JOIN insight_actions ON insight_actions.insight_id = insights.id
				 WHERE insight_actions.action_id = ? AND insights.deleted = 0 ORDER BY insights.id`,
				actionId,
			)
			.toArray()
			.map((row) => insightOf(row));
	}

	/** How many insights not deleted name each action that any names. */
	actionCounts(): Map<number, number> {
		return new Map(
			this.sql
				.exec<{ action_id: number; n: number }>(
					`SELECT insight_actions.action_id, count(*) AS n FROM insight_actions
					 JOIN insights ON insights.id = insight_actions.insight_id
					 WHERE insights.deleted = 0 GROUP BY insight_actions.action_id`,
				)
				.toArray()
				.map((row) => [row.action_id, row.n]),
		);
	}
}
