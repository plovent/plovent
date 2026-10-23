/**
 * Annotations (API.md §5.30): dated notes shown on charts, PostHog's
 * `Annotation` (`products/annotations/backend/models/annotation.py` and
 * `api/annotation.py` at `6e7cc9f`). Each is scoped to an insight (PostHog's
 * `dashboard_item`), a dashboard, the project or the organization, and
 * points at the insight and dashboard it was made from, which this checks in
 * the same transaction as the write: a pointer must name one of the
 * project's, and a soft-deleted one only where the annotation already holds
 * it, "so a guessed ID cannot report back its name".
 *
 * Deleted softly, never purged: `deleted` hides one from everything but the
 * change that brings it back. One scoped to an insight or a dashboard that is
 * itself soft-deleted is hidden from everything, the change included, until
 * the parent is restored; one scoped to the project or the organization is
 * not, since every annotation records where it was made.
 *
 * Two of Plovent's rules on top of PostHog's: a scope defaults to `project`,
 * as PostHog's own modal and facade default it (its model's default,
 * `dashboard_item`, makes an annotation no chart shows); and an insight or a
 * dashboard scope needs its pointer, which PostHog does not check.
 */

import type { DashboardsState } from "./dashboards.ts";
import type { InsightsState } from "./insights.ts";
import type { Writer } from "./object.ts";
import { type Outcome, refuse, written } from "./refusals.ts";
import type { Sql, Transact } from "./sql.ts";

/** The annotations' table, as the fourth migration makes it. */
export const ANNOTATION_TABLES: readonly string[] = [
	`CREATE TABLE annotations (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		content TEXT,
		date_marker INTEGER,
		scope TEXT NOT NULL,
		insight_id INTEGER,
		dashboard_id INTEGER,
		emoji TEXT,
		creation_type TEXT NOT NULL DEFAULT 'USR',
		hidden_in_user_interface INTEGER,
		deleted INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER,
		created_by TEXT,
		updated_at INTEGER NOT NULL
	)`,
	"CREATE INDEX annotations_by_date ON annotations (deleted, date_marker DESC, id DESC)",
];

/**
 * PostHog's `Annotation.Scope`: `dashboard_item` is an insight's (labelled
 * "insight"); `recording` is retired, refused on write and found by no list.
 */
export const ANNOTATION_SCOPES = [
	"dashboard_item",
	"dashboard",
	"project",
	"organization",
	"recording",
] as const;
export type AnnotationScope = (typeof ANNOTATION_SCOPES)[number];

/** PostHog's `CreationType`: by a person, or by a bot or a deploy (`GIT`). */
export const CREATION_TYPES = ["USR", "GIT"] as const;
export type CreationType = (typeof CREATION_TYPES)[number];

export interface StoredAnnotation {
	id: number;
	content: string | null;
	/** When it happened, epoch ms; null puts it on no chart. */
	date_marker: number | null;
	scope: AnnotationScope;
	/** PostHog's `dashboard_item`: the insight it was made from, or is scoped to. */
	insight_id: number | null;
	dashboard_id: number | null;
	emoji: string | null;
	creation_type: CreationType;
	hidden_in_user_interface: boolean | null;
	deleted: boolean;
	/** Epoch ms. */
	created_at: number | null;
	/** The token's id, or `oauth:<id>`. */
	created_by: string | null;
	updated_at: number;
	/** The insight's, read whether or not it is deleted, as PostHog reads them. */
	insight_short_id: string | null;
	insight_name: string | null;
	insight_derived_name: string | null;
	dashboard_name: string | null;
}

/** What an annotation is written with. */
export interface AnnotationFields {
	content: string | null;
	date_marker: number | null;
	scope: AnnotationScope;
	insight_id: number | null;
	dashboard_id: number | null;
	emoji: string | null;
	creation_type: CreationType;
	hidden_in_user_interface: boolean | null;
	deleted: boolean;
}

export type NewAnnotation = Omit<AnnotationFields, "deleted"> & Writer;

/** A change: each field sent, and only those. `null` clears where a field may be null. */
export type AnnotationChange = Partial<AnnotationFields> & Writer;

export type AnnotationOutcome = Outcome<{ annotation: StoredAnnotation }>;

/** Where a list resumes: after this annotation, in `-date_marker, -id` order. */
export interface AnnotationAfter {
	date_marker: number | null;
	id: number;
}

/**
 * Which annotations a list asks for. Every one of these holds; `terms`,
 * DRF's split of PostHog's `search`, must each be in the content.
 */
export interface AnnotationQuery {
	scope?: AnnotationScope;
	/** `date_marker` at or after, epoch ms. */
	from?: number;
	/** `date_marker` at or before, epoch ms. */
	to?: number;
	/** `true`: only those hidden; `false`: those shown or unset. */
	hidden?: boolean;
	terms?: readonly string[];
	/**
	 * Those PostHog's chart overlay would draw on an insight's chart, by its
	 * id or short id; with `dashboard`, as it is drawn on that dashboard.
	 */
	overlay?: { insight: string; dashboard?: number };
	after?: AnnotationAfter;
	limit: number;
}

interface AnnotationRow extends Record<string, SqlStorageValue> {
	id: number;
	content: string | null;
	date_marker: number | null;
	scope: string;
	insight_id: number | null;
	dashboard_id: number | null;
	emoji: string | null;
	creation_type: string;
	hidden_in_user_interface: number | null;
	deleted: number;
	created_at: number | null;
	created_by: string | null;
	updated_at: number;
	insight_short_id: string | null;
	insight_name: string | null;
	insight_derived_name: string | null;
	dashboard_name: string | null;
}

const annotationOf = (row: AnnotationRow): StoredAnnotation => ({
	id: row.id,
	content: row.content,
	date_marker: row.date_marker,
	scope: row.scope as AnnotationScope,
	insight_id: row.insight_id,
	dashboard_id: row.dashboard_id,
	emoji: row.emoji,
	creation_type: row.creation_type as CreationType,
	hidden_in_user_interface:
		row.hidden_in_user_interface === null ? null : row.hidden_in_user_interface === 1,
	deleted: row.deleted === 1,
	created_at: row.created_at,
	created_by: row.created_by,
	updated_at: row.updated_at,
	insight_short_id: row.insight_short_id,
	insight_name: row.insight_name,
	insight_derived_name: row.insight_derived_name,
	dashboard_name: row.dashboard_name,
});

/** An annotation with its insight's and dashboard's names. */
const SELECT = `SELECT a.*, i.short_id AS insight_short_id, i.name AS insight_name,
		i.derived_name AS insight_derived_name, d.name AS dashboard_name
	FROM annotations a
	LEFT JOIN insights i ON i.id = a.insight_id
	LEFT JOIN dashboards d ON d.id = a.dashboard_id`;

/**
 * PostHog's `safely_get_queryset`: one scoped to a soft-deleted insight or
 * dashboard is hidden from every action. A pointer to nothing hides nothing.
 */
const PARENT_LIVE = `NOT (a.scope = 'dashboard_item' AND coalesce(i.deleted, 0) = 1)
	AND NOT (a.scope = 'dashboard' AND coalesce(d.deleted, 0) = 1)`;

/** PostHog's order, `-date_marker, -id`: PostgreSQL puts a null first in a descending sort. */
const ORDER = "(a.date_marker IS NULL) DESC, a.date_marker DESC, a.id DESC";

/** Rows read a time while a search filters them. */
const BATCH = 200;

/**
 * Upper case a character at a time, as PostgreSQL's `upper()` under a UTF-8
 * locale maps each with `towupper`: a character whose upper case is more
 * than one (`ß`) is left as it is.
 */
export function pgUpper(text: string): string {
	let out = "";
	for (const char of text) {
		const upper = char.toUpperCase();
		out += [...upper].length === 1 ? upper : char;
	}
	return out;
}

/** Django's `icontains` of every term, as DRF's `SearchFilter` ANDs them: null content holds none. */
export function holdsAll(content: string | null, terms: readonly string[]): boolean {
	if (terms.length === 0) return true;
	if (content === null) return false;
	const upper = pgUpper(content);
	return terms.every((term) => upper.includes(pgUpper(term)));
}

export class AnnotationsState {
	readonly sql: Sql;

	constructor(sql: Sql) {
		this.sql = sql;
	}

	insert(fields: AnnotationFields, by: Writer): number {
		this.sql.exec(
			`INSERT INTO annotations (content, date_marker, scope, insight_id, dashboard_id, emoji,
				creation_type, hidden_in_user_interface, deleted, created_at, created_by, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			fields.content,
			fields.date_marker,
			fields.scope,
			fields.insight_id,
			fields.dashboard_id,
			fields.emoji,
			fields.creation_type,
			fields.hidden_in_user_interface === null ? null : fields.hidden_in_user_interface ? 1 : 0,
			fields.deleted ? 1 : 0,
			by.now,
			by.by,
			by.now,
		);
		return this.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").toArray()[0]
			?.id as number;
	}

	/** Its fields replaced by these. */
	update(id: number, fields: AnnotationFields, now: number): void {
		this.sql.exec(
			`UPDATE annotations SET content = ?, date_marker = ?, scope = ?, insight_id = ?,
				dashboard_id = ?, emoji = ?, creation_type = ?, hidden_in_user_interface = ?, deleted = ?,
				updated_at = ?
			 WHERE id = ?`,
			fields.content,
			fields.date_marker,
			fields.scope,
			fields.insight_id,
			fields.dashboard_id,
			fields.emoji,
			fields.creation_type,
			fields.hidden_in_user_interface === null ? null : fields.hidden_in_user_interface ? 1 : 0,
			fields.deleted ? 1 : 0,
			now,
			id,
		);
	}

	/** One annotation, unless its parent hides it; a deleted one only where asked, as a change finds it. */
	get(id: number, includeDeleted = false): StoredAnnotation | null {
		const row = this.sql
			.exec<AnnotationRow>(
				`${SELECT} WHERE a.id = ? AND ${PARENT_LIVE}${includeDeleted ? "" : " AND a.deleted = 0"}`,
				id,
			)
			.toArray()[0];
		return row ? annotationOf(row) : null;
	}

	/**
	 * A page of the annotations a list asks for, PostHog's order, and whether
	 * there are more; `dashboards`, with an overlay, is the dashboards the
	 * chart counts as its own.
	 */
	page(
		query: AnnotationQuery,
		overlay?: { insight: number; dashboards: readonly number[] },
	): { annotations: StoredAnnotation[]; has_more: boolean } {
		const where = ["a.deleted = 0", PARENT_LIVE];
		const bindings: unknown[] = [];
		const add = (clause: string, ...values: unknown[]) => {
			where.push(clause);
			bindings.push(...values);
		};
		if (query.scope !== undefined) add("a.scope = ?", query.scope);
		if (query.from !== undefined) add("a.date_marker >= ?", query.from);
		if (query.to !== undefined) add("a.date_marker <= ?", query.to);
		if (query.hidden === true) add("a.hidden_in_user_interface = 1");
		if (query.hidden === false)
			add("(a.hidden_in_user_interface = 0 OR a.hidden_in_user_interface IS NULL)");
		if (overlay) {
			// `annotationsOverlayLogic`'s `relevantAnnotations`: dated, an insight's
			// only on that insight, a dashboard's on the insight it was made from
			// and on the dashboard, every other scope on every chart.
			add(
				`a.date_marker IS NOT NULL
				AND (a.scope <> 'dashboard_item' OR a.insight_id = ?)
				AND (a.scope <> 'dashboard' OR a.insight_id = ?
					OR a.dashboard_id IN (SELECT value FROM json_each(?)))`,
				overlay.insight,
				overlay.insight,
				JSON.stringify(overlay.dashboards),
			);
		}
		const terms = query.terms ?? [];
		const found: StoredAnnotation[] = [];
		let after = query.after;
		for (;;) {
			const keyset: string[] = [];
			const keys: unknown[] = [];
			if (after) {
				if (after.date_marker === null) {
					keyset.push("((a.date_marker IS NULL AND a.id < ?) OR a.date_marker IS NOT NULL)");
					keys.push(after.id);
				} else {
					keyset.push("(a.date_marker < ? OR (a.date_marker = ? AND a.id < ?))");
					keys.push(after.date_marker, after.date_marker, after.id);
				}
			}
			const want = terms.length ? BATCH : query.limit + 1 - found.length;
			const rows = this.sql
				.exec<AnnotationRow>(
					`${SELECT} WHERE ${[...where, ...keyset].join(" AND ")} ORDER BY ${ORDER} LIMIT ?`,
					...bindings,
					...keys,
					want,
				)
				.toArray();
			for (const row of rows) {
				if (holdsAll(row.content, terms)) found.push(annotationOf(row));
				if (found.length > query.limit) break;
			}
			const last = rows.at(-1);
			if (found.length > query.limit || rows.length < want || !last) break;
			after = { date_marker: last.date_marker, id: last.id };
		}
		return { annotations: found.slice(0, query.limit), has_more: found.length > query.limit };
	}
}

/** The scope a pointer belongs to, and the field it is sent as. */
const POINTERS = {
	dashboard_item: { attr: "dashboard_item", what: "insight" },
	dashboard: { attr: "dashboard_id", what: "dashboard" },
} as const;

/**
 * The annotations' writes and reads, over the object's SQL: each write one
 * transaction, its pointers checked against the insights and dashboards in
 * it.
 */
export class Annotations {
	readonly state: AnnotationsState;
	private readonly transact: Transact;
	private readonly insights: InsightsState;
	private readonly dashboards: DashboardsState;

	constructor(sql: Sql, transact: Transact, insights: InsightsState, dashboards: DashboardsState) {
		this.state = new AnnotationsState(sql);
		this.transact = transact;
		this.insights = insights;
		this.dashboards = dashboards;
	}

	/**
	 * PostHog's `validate_dashboard_item` and `validate`, then Plovent's
	 * pointer rule, over the annotation as it will be: each pointer sent one
	 * of the project's, and soft-deleted only where `current` already holds
	 * it; its own scope's parent not soft-deleted; and that parent named.
	 */
	private check(
		next: AnnotationFields,
		current: StoredAnnotation | null,
		sent: { insight: boolean; dashboard: boolean; scope: boolean },
	): void {
		const insight = next.insight_id === null ? null : this.insights.byId(next.insight_id, true);
		if (
			sent.insight &&
			next.insight_id !== null &&
			(!insight || (insight.deleted && insight.id !== current?.insight_id))
		) {
			throw refuse(
				400,
				"does_not_exist",
				`Invalid pk "${next.insight_id}" - object does not exist.`,
				"dashboard_item",
			);
		}
		const dashboard =
			next.dashboard_id === null ? null : this.dashboards.get(next.dashboard_id, true);
		if (
			sent.dashboard &&
			next.dashboard_id !== null &&
			(!dashboard || (dashboard.deleted && dashboard.id !== current?.dashboard_id))
		) {
			throw refuse(400, "invalid", "Dashboard not found.", "dashboard_id");
		}
		if (next.scope === "dashboard_item" && insight?.deleted) {
			throw refuse(
				400,
				"invalid",
				"This insight is deleted. Restore it, or pick a different scope.",
				"dashboard_item",
			);
		}
		if (next.scope === "dashboard" && dashboard?.deleted) {
			throw refuse(
				400,
				"invalid",
				"This dashboard is deleted. Restore it, or pick a different scope.",
				"dashboard_id",
			);
		}
		// Plovent's rule, where the write says the scope or its pointer: one
		// stored without, as PostHog keeps them, stays editable otherwise.
		const says =
			sent.scope ||
			(next.scope === "dashboard_item" && sent.insight) ||
			(next.scope === "dashboard" && sent.dashboard);
		if (says && (next.scope === "dashboard_item" || next.scope === "dashboard")) {
			const { attr, what } = POINTERS[next.scope];
			const pointer = next.scope === "dashboard_item" ? next.insight_id : next.dashboard_id;
			if (pointer === null) {
				throw refuse(
					400,
					"missing_field",
					`An annotation scoped to a ${what} names it: send \`${attr}\`, the ${what}'s id. To show it on every chart, scope it to the \`project\``,
					attr,
				);
			}
		}
	}

	create(input: NewAnnotation): AnnotationOutcome {
		return written(this.transact, () => {
			const { by, now, ...fields } = input;
			const next: AnnotationFields = { ...fields, deleted: false };
			this.check(next, null, { insight: true, dashboard: true, scope: true });
			const id = this.state.insert(next, { by, now });
			return { annotation: this.state.get(id, true) as StoredAnnotation };
		});
	}

	/**
	 * An annotation changed: the fields sent, over what it has. A deleted one
	 * is found, so that `deleted: false` brings it back; one its parent hides
	 * is not. Null for no such annotation.
	 */
	update(id: number, change: AnnotationChange): AnnotationOutcome | null {
		const outcome = written(this.transact, () => {
			const current = this.state.get(id, true);
			if (!current) return null;
			const { by: _by, now, ...sent } = change;
			const next: AnnotationFields = {
				content: current.content,
				date_marker: current.date_marker,
				scope: current.scope,
				insight_id: current.insight_id,
				dashboard_id: current.dashboard_id,
				emoji: current.emoji,
				creation_type: current.creation_type,
				hidden_in_user_interface: current.hidden_in_user_interface,
				deleted: current.deleted,
				...Object.fromEntries(Object.entries(sent).filter(([, value]) => value !== undefined)),
			};
			this.check(next, current, {
				insight: sent.insight_id !== undefined,
				dashboard: sent.dashboard_id !== undefined,
				scope: sent.scope !== undefined,
			});
			this.state.update(id, next, now);
			return { annotation: this.state.get(id, true) as StoredAnnotation };
		});
		return outcome;
	}

	/** One annotation, not deleted, unless its parent hides it. */
	get(id: number): StoredAnnotation | null {
		return this.state.get(id);
	}

	/**
	 * A page of annotations. With an overlay, its insight must be one of the
	 * project's, not deleted, and its dashboard too: refused at `insight` or
	 * `dashboard` otherwise.
	 */
	list(query: AnnotationQuery): Outcome<{ annotations: StoredAnnotation[]; has_more: boolean }> {
		if (!query.overlay) return this.state.page(query);
		const insight = this.insights.find(query.overlay.insight);
		if (!insight) {
			return {
				refused: {
					status: 400,
					code: "invalid_value",
					detail: `there is no insight with the id or short id ${query.overlay.insight}`,
					attr: "insight",
				},
			};
		}
		const dashboardId = query.overlay.dashboard;
		if (dashboardId !== undefined && !this.dashboards.get(dashboardId)) {
			return {
				refused: {
					status: 400,
					code: "invalid_value",
					detail: `there is no dashboard with the id ${dashboardId}`,
					attr: "dashboard",
				},
			};
		}
		// On a dashboard, that dashboard's; on the insight's own page, every
		// dashboard it has a live tile on (its `dashboard_tiles`).
		const dashboards =
			dashboardId !== undefined
				? [dashboardId]
				: (this.dashboards.liveTilesOf([insight.id]).get(insight.id) ?? []).map(
						(tile) => tile.dashboard_id,
					);
		return this.state.page(query, { insight: insight.id, dashboards });
	}
}
