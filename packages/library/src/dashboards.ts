/**
 * Dashboards, their tiles and the texts on them (API.md §5.28), as PostHog
 * keeps them (`products/dashboards/backend/models/` at `6e7cc9f`): a tile
 * joins a dashboard to exactly one insight or text, carrying its layout,
 * color and filter overrides; a soft-deleted tile still holds its place, one
 * per dashboard and insight or text, so moving and copying revive or remove
 * a hidden twin rather than make a second (`dashboard_tile.py`).
 */

import { inParts } from "@plovent/schema";
import type { InsightTile } from "./insights.ts";
import { marks, parsed, type Sql } from "./sql.ts";

/** The dashboards' tables, as the second migration makes them. */
export const DASHBOARD_TABLES: readonly string[] = [
	`CREATE TABLE dashboards (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		name TEXT,
		description TEXT NOT NULL DEFAULT '',
		pinned INTEGER NOT NULL DEFAULT 0,
		filters TEXT NOT NULL DEFAULT '{}',
		tags TEXT NOT NULL DEFAULT '[]',
		creation_mode TEXT NOT NULL DEFAULT 'default',
		deleted INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		created_by TEXT NOT NULL,
		updated_at INTEGER NOT NULL
	)`,
	`CREATE TABLE texts (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		body TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		created_by TEXT NOT NULL,
		last_modified_at INTEGER NOT NULL,
		last_modified_by TEXT
	)`,
	`CREATE TABLE tiles (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		dashboard_id INTEGER NOT NULL,
		insight_id INTEGER,
		text_id INTEGER,
		layouts TEXT NOT NULL DEFAULT '{}',
		color TEXT,
		filters_overrides TEXT NOT NULL DEFAULT '{}',
		show_description INTEGER,
		transparent_background INTEGER,
		deleted INTEGER NOT NULL DEFAULT 0,
		CHECK ((insight_id IS NULL) <> (text_id IS NULL))
	)`,
	"CREATE UNIQUE INDEX tiles_insight ON tiles (dashboard_id, insight_id) WHERE insight_id IS NOT NULL",
	"CREATE UNIQUE INDEX tiles_text ON tiles (dashboard_id, text_id) WHERE text_id IS NOT NULL",
	"CREATE INDEX tiles_by_insight ON tiles (insight_id) WHERE insight_id IS NOT NULL",
];

/** PostHog's `creation_mode`: made, or duplicated from another (`use_dashboard`). */
export type CreationMode = "default" | "duplicate";

export interface StoredDashboard {
	id: number;
	name: string | null;
	description: string;
	pinned: boolean;
	/** Its filters over every insight on it: a partial question (API.md §5.28), as checked. */
	filters: Record<string, unknown>;
	tags: string[];
	creation_mode: CreationMode;
	deleted: boolean;
	created_at: number;
	created_by: string;
	/**
	 * Whether a limited credential made it (API.md §5.45): theirs to change
	 * then, where one a person made is asked of a person.
	 */
	agent_made: boolean;
	updated_at: number;
}

export type DashboardRecord = Omit<StoredDashboard, "id">;

/** A tile's box at one breakpoint, as react-grid-layout places it. */
export interface Box {
	x?: number;
	y?: number;
	w?: number;
	h?: number;
}

/** A tile's boxes, at `sm` (12 columns) and `xs` (one). */
export interface Layouts {
	sm?: Box;
	xs?: Box;
}

export interface StoredTile {
	id: number;
	dashboard_id: number;
	insight_id: number | null;
	text_id: number | null;
	layouts: Layouts;
	color: string | null;
	/** The tile's own filters, over its dashboard's: a partial question, as checked. */
	filters_overrides: Record<string, unknown>;
	show_description: boolean | null;
	transparent_background: boolean | null;
	deleted: boolean;
}

/** What a tile shows, the rest of it its own. */
export type TileDisplay = Pick<
	StoredTile,
	"layouts" | "color" | "filters_overrides" | "show_description" | "transparent_background"
>;

export interface StoredText {
	id: number;
	body: string;
	created_at: number;
	created_by: string;
	last_modified_at: number;
	last_modified_by: string | null;
}

/** What a dashboard search ranks one by. */
export interface DashboardSearchRow {
	id: number;
	name: string | null;
	description: string;
	tags: string[];
	pinned: boolean;
}

export interface DashboardFilter {
	pinned?: boolean;
	creation_mode?: CreationMode;
	/** Any of these tags. */
	tags?: readonly string[];
	/** Only these, as a search has found them. */
	ids?: readonly number[];
}

interface DashboardRow extends Record<string, SqlStorageValue> {
	id: number;
	name: string | null;
	description: string;
	pinned: number;
	filters: string;
	tags: string;
	creation_mode: string;
	deleted: number;
	created_at: number;
	created_by: string;
	agent_made: number;
	updated_at: number;
}

interface TileRow extends Record<string, SqlStorageValue> {
	id: number;
	dashboard_id: number;
	insight_id: number | null;
	text_id: number | null;
	layouts: string;
	color: string | null;
	filters_overrides: string;
	show_description: number | null;
	transparent_background: number | null;
	deleted: number;
}

interface TextRow extends Record<string, SqlStorageValue> {
	id: number;
	body: string;
	created_at: number;
	created_by: string;
	last_modified_at: number;
	last_modified_by: string | null;
}

const flag = (value: number | null): boolean | null => (value === null ? null : value === 1);
const bit = (value: boolean | null | undefined): number | null =>
	value === null || value === undefined ? null : value ? 1 : 0;

const dashboardOf = (row: DashboardRow): StoredDashboard => ({
	id: row.id,
	name: row.name,
	description: row.description,
	pinned: row.pinned === 1,
	filters: parsed(row.filters, {}),
	tags: parsed(row.tags, []),
	creation_mode: row.creation_mode as CreationMode,
	deleted: row.deleted === 1,
	created_at: row.created_at,
	created_by: row.created_by,
	agent_made: row.agent_made === 1,
	updated_at: row.updated_at,
});

const tileOf = (row: TileRow): StoredTile => ({
	id: row.id,
	dashboard_id: row.dashboard_id,
	insight_id: row.insight_id,
	text_id: row.text_id,
	layouts: parsed(row.layouts, {}),
	color: row.color,
	filters_overrides: parsed(row.filters_overrides, {}),
	show_description: flag(row.show_description),
	transparent_background: flag(row.transparent_background),
	deleted: row.deleted === 1,
});

const textOf = (row: TextRow): StoredText => ({ ...row });

/** A dashboard list's order, PostHog's: pinned first, then by name, then by id. */
const LISTED = "pinned DESC, (name IS NULL), name COLLATE NOCASE, name, id";

export class DashboardsState {
	readonly sql: Sql;

	constructor(sql: Sql) {
		this.sql = sql;
	}

	private lastId(): number {
		return this.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").toArray()[0]
			?.id as number;
	}

	// ---- Dashboards ----------------------------------------------------------

	insert(record: DashboardRecord): number {
		this.sql.exec(
			`INSERT INTO dashboards (name, description, pinned, filters, tags, creation_mode, deleted,
				created_at, created_by, agent_made, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			record.name,
			record.description,
			record.pinned ? 1 : 0,
			JSON.stringify(record.filters),
			JSON.stringify(record.tags),
			record.creation_mode,
			record.deleted ? 1 : 0,
			record.created_at,
			record.created_by,
			record.agent_made ? 1 : 0,
			record.updated_at,
		);
		return this.lastId();
	}

	update(id: number, record: DashboardRecord): void {
		this.sql.exec(
			`UPDATE dashboards SET name = ?, description = ?, pinned = ?, filters = ?, tags = ?,
				deleted = ?, updated_at = ? WHERE id = ?`,
			record.name,
			record.description,
			record.pinned ? 1 : 0,
			JSON.stringify(record.filters),
			JSON.stringify(record.tags),
			record.deleted ? 1 : 0,
			record.updated_at,
			id,
		);
	}

	/** One dashboard; a deleted one only where asked. */
	get(id: number, includeDeleted = false): StoredDashboard | null {
		const row = this.sql
			.exec<DashboardRow>(
				`SELECT * FROM dashboards WHERE id = ?${includeDeleted ? "" : " AND deleted = 0"}`,
				id,
			)
			.toArray()[0];
		return row ? dashboardOf(row) : null;
	}

	/** These dashboards, not deleted, in the order asked. */
	byIds(ids: readonly number[]): StoredDashboard[] {
		const rows = inParts(ids).flatMap((part) =>
			this.sql
				.exec<DashboardRow>(
					`SELECT * FROM dashboards WHERE deleted = 0 AND id IN (${marks(part)})`,
					...part,
				)
				.toArray(),
		);
		const byId = new Map(rows.map((row) => [row.id, dashboardOf(row)]));
		return ids.flatMap((id) => byId.get(id) ?? []);
	}

	/** A list's filter, each list bound as one JSON array: one query, however long the lists. */
	private where(filter: DashboardFilter): { sql: string; bindings: unknown[] } {
		const where = ["deleted = 0"];
		const bindings: unknown[] = [];
		if (filter.pinned !== undefined) {
			where.push("pinned = ?");
			bindings.push(filter.pinned ? 1 : 0);
		}
		if (filter.creation_mode !== undefined) {
			where.push("creation_mode = ?");
			bindings.push(filter.creation_mode);
		}
		if (filter.tags?.length) {
			where.push(
				"EXISTS (SELECT 1 FROM json_each(dashboards.tags) AS tag WHERE tag.value IN (SELECT value FROM json_each(?)))",
			);
			bindings.push(JSON.stringify(filter.tags));
		}
		if (filter.ids) {
			if (filter.ids.length === 0) where.push("0");
			else {
				where.push("id IN (SELECT value FROM json_each(?))");
				bindings.push(JSON.stringify(filter.ids));
			}
		}
		return { sql: where.join(" AND "), bindings };
	}

	/** A page of the dashboards a list asks for, in PostHog's order, and whether there are more. */
	page(
		filter: DashboardFilter,
		limit: number,
		offset: number,
	): { dashboards: StoredDashboard[]; has_more: boolean } {
		const { sql, bindings } = this.where(filter);
		const rows = this.sql
			.exec<DashboardRow>(
				`SELECT * FROM dashboards WHERE ${sql} ORDER BY ${LISTED} LIMIT ? OFFSET ?`,
				...bindings,
				limit + 1,
				offset,
			)
			.toArray();
		return { dashboards: rows.slice(0, limit).map(dashboardOf), has_more: rows.length > limit };
	}

	/** Every dashboard a list asks for, as a search ranks them. */
	searchRows(filter: DashboardFilter): DashboardSearchRow[] {
		const { sql, bindings } = this.where(filter);
		return this.sql
			.exec<{ id: number; name: string | null; description: string; tags: string; pinned: number }>(
				`SELECT id, name, description, tags, pinned FROM dashboards WHERE ${sql}`,
				...bindings,
			)
			.toArray()
			.map((row) => ({ ...row, tags: parsed<string[]>(row.tags, []), pinned: row.pinned === 1 }));
	}

	// ---- Tiles ---------------------------------------------------------------

	insertTile(tile: Omit<StoredTile, "id">): number {
		this.sql.exec(
			`INSERT INTO tiles (dashboard_id, insight_id, text_id, layouts, color, filters_overrides,
				show_description, transparent_background, deleted)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			tile.dashboard_id,
			tile.insight_id,
			tile.text_id,
			JSON.stringify(tile.layouts),
			tile.color,
			JSON.stringify(tile.filters_overrides),
			bit(tile.show_description),
			bit(tile.transparent_background),
			tile.deleted ? 1 : 0,
		);
		return this.lastId();
	}

	/** A tile written as it now is: everything but what it joins. */
	putTile(tile: StoredTile): void {
		this.sql.exec(
			`UPDATE tiles SET dashboard_id = ?, layouts = ?, color = ?, filters_overrides = ?,
				show_description = ?, transparent_background = ?, deleted = ? WHERE id = ?`,
			tile.dashboard_id,
			JSON.stringify(tile.layouts),
			tile.color,
			JSON.stringify(tile.filters_overrides),
			bit(tile.show_description),
			bit(tile.transparent_background),
			tile.deleted ? 1 : 0,
			tile.id,
		);
	}

	removeTile(id: number): void {
		this.sql.exec("DELETE FROM tiles WHERE id = ?", id);
	}

	tile(id: number): StoredTile | null {
		const row = this.sql.exec<TileRow>("SELECT * FROM tiles WHERE id = ?", id).toArray()[0];
		return row ? tileOf(row) : null;
	}

	/** A dashboard's tiles, deleted ones too where asked, by id. */
	tilesOf(dashboardId: number, includeDeleted = false): StoredTile[] {
		return this.sql
			.exec<TileRow>(
				`SELECT * FROM tiles WHERE dashboard_id = ?${includeDeleted ? "" : " AND deleted = 0"} ORDER BY id`,
				dashboardId,
			)
			.toArray()
			.map(tileOf);
	}

	/** The tile, deleted or not, that puts this insight or text on the dashboard. */
	tileFor(
		dashboardId: number,
		content: { insight_id: number | null; text_id: number | null },
	): StoredTile | null {
		const row = this.sql
			.exec<TileRow>(
				content.insight_id !== null
					? "SELECT * FROM tiles WHERE dashboard_id = ? AND insight_id = ?"
					: "SELECT * FROM tiles WHERE dashboard_id = ? AND text_id = ?",
				dashboardId,
				content.insight_id ?? content.text_id,
			)
			.toArray()[0];
		return row ? tileOf(row) : null;
	}

	/** Each insight's live tiles on live dashboards: what its `dashboard_tiles` lists. */
	liveTilesOf(insightIds: readonly number[]): Map<number, InsightTile[]> {
		const out = new Map<number, InsightTile[]>();
		// An insight's tiles are all in its part's answer, in order.
		const rows = inParts(insightIds).flatMap((part) =>
			this.sql
				.exec<{ id: number; dashboard_id: number; insight_id: number }>(
					`SELECT tiles.id, tiles.dashboard_id, tiles.insight_id FROM tiles
					 JOIN dashboards ON dashboards.id = tiles.dashboard_id
					 WHERE tiles.insight_id IN (${marks(part)}) AND tiles.deleted = 0 AND dashboards.deleted = 0
					 ORDER BY tiles.id`,
					...part,
				)
				.toArray(),
		);
		for (const row of rows) {
			const tiles = out.get(row.insight_id) ?? [];
			tiles.push({ id: row.id, dashboard_id: row.dashboard_id });
			out.set(row.insight_id, tiles);
		}
		return out;
	}

	/** The insights with a live tile on every one of these dashboards, each live: one count, so one query. */
	insightsOnAll(dashboardIds: readonly number[]): number[] {
		const wanted = [...new Set(dashboardIds)];
		return this.sql
			.exec<{ insight_id: number }>(
				`SELECT tiles.insight_id FROM tiles JOIN dashboards ON dashboards.id = tiles.dashboard_id
				 WHERE tiles.insight_id IS NOT NULL AND tiles.deleted = 0 AND dashboards.deleted = 0
					AND tiles.dashboard_id IN (SELECT value FROM json_each(?))
				 GROUP BY tiles.insight_id HAVING count(DISTINCT tiles.dashboard_id) = ?`,
				JSON.stringify(wanted),
				wanted.length,
			)
			.toArray()
			.map((row) => row.insight_id);
	}

	/** Every tile of these insights, deleted or not, in one order across them all. */
	tilesOfInsights(insightIds: readonly number[]): StoredTile[] {
		if (insightIds.length === 0) return [];
		return this.sql
			.exec<TileRow>(
				"SELECT * FROM tiles WHERE insight_id IN (SELECT value FROM json_each(?)) ORDER BY id",
				JSON.stringify(insightIds),
			)
			.toArray()
			.map(tileOf);
	}

	// ---- Texts ---------------------------------------------------------------

	insertText(text: Omit<StoredText, "id">): number {
		this.sql.exec(
			`INSERT INTO texts (body, created_at, created_by, last_modified_at, last_modified_by)
			 VALUES (?, ?, ?, ?, ?)`,
			text.body,
			text.created_at,
			text.created_by,
			text.last_modified_at,
			text.last_modified_by,
		);
		return this.lastId();
	}

	putText(text: StoredText): void {
		this.sql.exec(
			"UPDATE texts SET body = ?, last_modified_at = ?, last_modified_by = ? WHERE id = ?",
			text.body,
			text.last_modified_at,
			text.last_modified_by,
			text.id,
		);
	}

	text(id: number): StoredText | null {
		const row = this.sql.exec<TextRow>("SELECT * FROM texts WHERE id = ?", id).toArray()[0];
		return row ? textOf(row) : null;
	}

	texts(ids: readonly number[]): Map<number, StoredText> {
		return new Map(
			inParts(ids).flatMap((part) =>
				this.sql
					.exec<TextRow>(`SELECT * FROM texts WHERE id IN (${marks(part)})`, ...part)
					.toArray()
					.map((row) => [row.id, textOf(row)] as const),
			),
		);
	}
}
