/**
 * Notebooks (API.md §5.31): PostHog's `Notebook`
 * (`products/notebooks/backend/models.py` and
 * `presentation/views/notebook.py` at `6e7cc9f`), its core: a markdown
 * document with component tags, saved at versions.
 *
 * - **A save names the version it was made from.** At the stored version it
 *   is kept, at the next; behind it, it is refused with the changes it
 *   missed, each a single span of UTF-16 offsets that turns one version's
 *   markdown into the next's, so a client can fold them in and save again,
 *   as PostHog's `collab/markdown_save` answers its 409. Where a version
 *   between has no change kept — too big to keep, or older than a day, or
 *   past the 5,000 kept — it is refused as stale, PostHog's 410, and the
 *   client reads the notebook again.
 * - **What it refers to** is read from its tags on every save
 *   (`markdown.ts`), which `contains` filters by.
 * - **Search** is PostgreSQL's English full-text search over the title and
 *   the markdown, as PostHog's `title__search` and `text_content__search`
 *   (`english.ts`), its lexemes kept in FTS5.
 * - **Revisions**, where PostHog's history is its activity log: one kept
 *   for each stretch of saves by one token within ten minutes, its last
 *   state; at most 50 a notebook, none older than 90 days.
 */

import { rowBytes, SQL_LIMITS, uuidT } from "@plovent/schema";
import { ftsDocument, ftsQuery } from "./english.ts";
import {
	applyUtf16TextChanges,
	buildMarkdownUpdateDiff,
	markdownCrc,
	type NotebookReference,
	notebookNodes,
	notebookReferences,
	type TextChange,
} from "./markdown.ts";
import type { Writer } from "./object.ts";
import { type Outcome, refuse, written } from "./refusals.ts";
import { parsed, type Sql, type Transact } from "./sql.ts";

/** The notebooks' tables, as the fifth migration makes them. */
export const NOTEBOOK_TABLES: readonly string[] = [
	`CREATE TABLE notebooks (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		id TEXT NOT NULL UNIQUE,
		short_id TEXT NOT NULL UNIQUE,
		title TEXT,
		markdown TEXT NOT NULL DEFAULT '',
		version INTEGER NOT NULL DEFAULT 0,
		deleted INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		created_by TEXT,
		last_modified_at INTEGER NOT NULL,
		last_modified_by TEXT
	)`,
	"CREATE INDEX notebooks_by_modified ON notebooks (deleted, last_modified_at DESC, seq DESC)",
	`CREATE TABLE notebook_refs (
		notebook INTEGER NOT NULL,
		type TEXT NOT NULL,
		ref TEXT,
		tag TEXT NOT NULL,
		group_type_index INTEGER
	)`,
	"CREATE INDEX notebook_refs_by_ref ON notebook_refs (type, ref)",
	"CREATE INDEX notebook_refs_by_notebook ON notebook_refs (notebook)",
	`CREATE TABLE notebook_updates (
		notebook INTEGER NOT NULL,
		version INTEGER NOT NULL,
		diff TEXT,
		base_crc INTEGER,
		by TEXT,
		at INTEGER NOT NULL,
		UNIQUE (notebook, version)
	)`,
	`CREATE TABLE notebook_revisions (
		notebook INTEGER NOT NULL,
		version INTEGER NOT NULL,
		title TEXT,
		markdown TEXT NOT NULL,
		by TEXT,
		started_at INTEGER NOT NULL,
		at INTEGER NOT NULL,
		UNIQUE (notebook, version)
	)`,
	"CREATE VIRTUAL TABLE notebook_search USING fts5(title, text_content)",
];

/** The most markdown a notebook holds, in UTF-8 bytes: 1 MiB. */
export const MAX_MARKDOWN_BYTES = 1024 * 1024;

/** How long the changes a 409 replays are kept: PostHog's `STREAM_TTL_SECONDS`, a day. */
export const UPDATES_KEPT_MS = 86_400_000;
/** How many are kept a notebook: PostHog's `STREAM_MAX_LENGTH`. */
export const UPDATES_KEPT = 5000;

/** A stretch of one token's saves that one revision keeps. */
export const REVISION_STRETCH_MS = 10 * 60_000;
/** The revisions kept a notebook, and for how long. */
export const REVISIONS_KEPT = 50;
export const REVISIONS_KEPT_MS = 90 * 86_400_000;

/** PostHog's `generate_short_id`, which a notebook's is unless one is sent. */
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function newShortId(): string {
	const out: string[] = [];
	const bytes = new Uint8Array(16);
	while (out.length < 8) {
		crypto.getRandomValues(bytes);
		for (const byte of bytes)
			if (byte < 248 && out.length < 8) out.push(ALPHABET[byte % 62] as string);
	}
	return out.join("");
}

/** A notebook as a list shows it: PostHog's `NotebookMinimalSerializer`, less access levels. */
export interface NotebookSummary {
	/** A time-ordered UUID, as PostHog's. */
	id: string;
	short_id: string;
	title: string | null;
	deleted: boolean;
	/** Epoch ms. */
	created_at: number;
	/** The token's id, or `oauth:<id>`. */
	created_by: string | null;
	last_modified_at: number;
	last_modified_by: string | null;
}

export interface StoredNotebook extends NotebookSummary {
	markdown: string;
	version: number;
	references: NotebookReference[];
}

/** A change a save missed: PostHog's `MarkdownUpdateEntry`, `by` for its `client_id`. */
export interface NotebookUpdate {
	version: number;
	diff: TextChange[];
	base_crc: number;
	by: string | null;
}

/**
 * What search keeps of a notebook's markdown: `ftsDocument`'s tokens, in
 * the order PostgreSQL sorts a tsvector's lexemes, as many as fit `budget`
 * bytes. A megabyte of distinct words can make more than one row of a
 * Durable Object holds, its index row with it — a lexeme past ASCII, or
 * starting with x, is written in hex, and a hyphenated word adds its parts —
 * so the save keeps the notebook whole and its index what fits. PostgreSQL
 * refuses a tsvector over 1 MiB, failing PostHog's whole search.
 */
export function searchedText(markdown: string, budget: number): string {
	const all = ftsDocument(markdown);
	// Tokens are ASCII, a character a byte, one space between each.
	if (all.length <= budget) return all;
	const cut = all.lastIndexOf(" ", budget);
	return cut < 0 ? "" : all.slice(0, cut);
}

export interface NewNotebook extends Writer {
	title: string | null;
	markdown: string;
	/** Sent, rather than made: PostHog takes one on create. */
	short_id?: string;
}

/** A change: the fields sent. `markdown` needs the `version` it was made from. */
export interface NotebookChange extends Writer {
	title?: string | null;
	markdown?: string;
	version?: number;
	deleted?: boolean;
}

export interface NotebookRevision {
	version: number;
	title: string | null;
	/** Left out of a list of them. */
	markdown?: string;
	by: string | null;
	/** When the stretch of saves it keeps began, and when it ended: epoch ms. */
	started_at: number;
	at: number;
}

/** What a list may be ordered by: PostHog's `order`, its fields a list shows. */
export const NOTEBOOK_ORDERS = ["created_at", "last_modified_at", "title"] as const;
export type NotebookOrder = (typeof NOTEBOOK_ORDERS)[number];

/** Where a list resumes: after the notebook with this key in the order, and this place. */
export interface NotebookAfter {
	key: number | string | null;
	seq: number;
}

export interface NotebookQuery {
	/** PostgreSQL's `plainto_tsquery`, of the title or the markdown. */
	search?: string;
	/** PostHog's `contains`, as sent. */
	contains?: string;
	/** Made by any of these tokens. */
	created_by?: readonly string[];
	last_modified_by?: readonly string[];
	/** Last changed after or before, epoch ms, exclusive, as PostHog's `date_from` and `date_to`. */
	modified_after?: number;
	modified_before?: number;
	order: { field: NotebookOrder; descending: boolean };
	after?: NotebookAfter;
	limit: number;
}

interface NotebookRow extends Record<string, SqlStorageValue> {
	seq: number;
	id: string;
	short_id: string;
	title: string | null;
	markdown: string;
	version: number;
	deleted: number;
	created_at: number;
	created_by: string | null;
	last_modified_at: number;
	last_modified_by: string | null;
}

const summaryOf = (row: NotebookRow): NotebookSummary => ({
	id: row.id,
	short_id: row.short_id,
	title: row.title,
	deleted: row.deleted === 1,
	created_at: row.created_at,
	created_by: row.created_by,
	last_modified_at: row.last_modified_at,
	last_modified_by: row.last_modified_by,
});

/** PostHog's `depluralize`: "…ies" is "…y", and a last "s" goes. */
export function depluralize(text: string): string | null {
	if (!text) return null;
	if (text.endsWith("ies")) return `${text.slice(0, -3)}y`;
	if (text.endsWith("s")) return text.slice(0, -1);
	return text;
}

/** Python's `int()` of a query value, as its decimal text; null where it is not one. */
export function pythonInt(text: string): string | null {
	const match = /^[\s]*([+-]?)(\d+(?:_\d+)*)[\s]*$/.exec(text);
	if (!match) return null;
	const digits = (match[2] as string).replaceAll("_", "").replace(/^0+(?=\d)/, "");
	return match[1] === "-" && digits !== "0" ? `-${digits}` : digits;
}

/** One of `contains`' pairs: the node types it names, and what of them. */
export interface ContainsPair {
	types: readonly string[];
	/** `true`: one of them; `false`: none; else one whose id is this. */
	value: true | false | string;
}

/**
 * PostHog's `contains` (`_filter_list_request`): pairs split on spaces and
 * commas, each `target[:value]`, the target made singular and matched as a
 * node type. `query` is a saved insight's too: PostHog's `<Insight>` is a
 * `ph-query` node holding one.
 */
export function containsPairs(text: string): ContainsPair[] {
	const pairs: ContainsPair[] = [];
	for (const pair of text.replaceAll(",", " ").split(" ")) {
		const [first = "", second] = pair.split(":");
		const target = depluralize(first);
		if (!target) continue;
		const types = target === "query" ? ["query", "insight"] : [target];
		const value =
			second === undefined || second === "true"
				? true
				: second === "false"
					? false
					: (pythonInt(second) ?? second);
		pairs.push({ types, value });
	}
	return pairs;
}

/**
 * The SQL every pair holds a notebook to, the pairs bound as one JSON array
 * however many `contains` names. A pair fails a notebook where whether it
 * has such a node is not what the pair asks: one of its types for `true`,
 * none for `false`, and for an id one of its types with that id. Departure:
 * the id must be on a node of that type, where PostHog's two containments
 * let any top-level node carry it.
 */
const CONTAINS_SQL = `NOT EXISTS (
	SELECT 1 FROM json_each(?) AS pair
	WHERE (json_type(pair.value, '$.value') = 'false') = EXISTS (
		SELECT 1 FROM notebook_refs r
		WHERE r.notebook = notebooks.seq
			AND r.type IN (SELECT value FROM json_each(pair.value, '$.types'))
			AND (json_type(pair.value, '$.value') IN ('true', 'false')
				OR r.ref = json_extract(pair.value, '$.value'))))`;

/** An order's SQL: a title null last ascending, first descending, as PostgreSQL's; ties by place. */
function orderSql({ field, descending }: NotebookQuery["order"]): string {
	const direction = descending ? "DESC" : "ASC";
	if (field === "title")
		return `(title IS NULL) ${direction}, title ${direction}, seq ${direction}`;
	return `${field} ${direction}, seq ${direction}`;
}

/** The rows after a list's last, in its order. */
function afterSql(
	{ field, descending }: NotebookQuery["order"],
	after: NotebookAfter,
): { sql: string; bindings: unknown[] } {
	const past = descending ? "<" : ">";
	if (field !== "title" || after.key !== null) {
		const key = field === "title" ? "title" : field;
		const tie = `(${key} ${past} ? OR (${key} = ? AND seq ${past} ?))`;
		if (field !== "title") return { sql: tie, bindings: [after.key, after.key, after.seq] };
		// A titled one: the titled after it, and every untitled one when they come last.
		return {
			sql: descending ? `(title IS NOT NULL AND ${tie})` : `(title IS NULL OR ${tie})`,
			bindings: [after.key, after.key, after.seq],
		};
	}
	// An untitled one: those after it among the untitled, and every titled one when they come last.
	return {
		sql: descending
			? `((title IS NULL AND seq < ?) OR title IS NOT NULL)`
			: `(title IS NULL AND seq > ?)`,
		bindings: [after.seq],
	};
}

export class Notebooks {
	private readonly sql: Sql;
	private readonly transact: Transact;

	constructor(sql: Sql, transact: Transact) {
		this.sql = sql;
		this.transact = transact;
	}

	private row(shortId: string, includeDeleted: boolean): NotebookRow | undefined {
		return this.sql
			.exec<NotebookRow>(
				`SELECT * FROM notebooks WHERE short_id = ?${includeDeleted ? "" : " AND deleted = 0"}`,
				shortId,
			)
			.toArray()[0];
	}

	private notebookOf(row: NotebookRow): StoredNotebook {
		return {
			...summaryOf(row),
			markdown: row.markdown,
			version: row.version,
			references: notebookReferences(row.markdown),
		};
	}

	/**
	 * What `contains` finds it by — every tag PostHog renders, content tags
	 * too, as PostHog's type filter finds an image — and what search reads,
	 * from its title and markdown as they now are.
	 */
	private index(seq: number, title: string | null, markdown: string): void {
		this.sql.exec("DELETE FROM notebook_refs WHERE notebook = ?", seq);
		for (const reference of notebookNodes(markdown))
			this.sql.exec(
				"INSERT INTO notebook_refs (notebook, type, ref, tag, group_type_index) VALUES (?, ?, ?, ?, ?)",
				seq,
				reference.type,
				reference.id,
				reference.tag,
				reference.group_type_index ?? null,
			);
		this.sql.exec("DELETE FROM notebook_search WHERE rowid = ?", seq);
		// PostHog's search reads `text_content`, which mirrors the markdown, tags and all.
		const titled = ftsDocument(title ?? "");
		this.sql.exec(
			"INSERT INTO notebook_search (rowid, title, text_content) VALUES (?, ?, ?)",
			seq,
			titled,
			searchedText(markdown, SQL_LIMITS.rowBytes - rowBytes(seq, titled, "")),
		);
	}

	/**
	 * A revision kept of a save: the stretch of saves its token began within
	 * ten minutes carried on, else a new one; then the oldest past 50, and
	 * those past 90 days, let go.
	 */
	private keepRevision(
		seq: number,
		version: number,
		title: string | null,
		markdown: string,
		by: Writer,
	): void {
		const last = this.sql
			.exec<{ rowid: number; by: string | null; started_at: number }>(
				"SELECT rowid, by, started_at FROM notebook_revisions WHERE notebook = ? ORDER BY version DESC LIMIT 1",
				seq,
			)
			.toArray()[0];
		if (last && last.by === by.by && by.now - last.started_at < REVISION_STRETCH_MS) {
			this.sql.exec(
				"UPDATE notebook_revisions SET version = ?, title = ?, markdown = ?, at = ? WHERE rowid = ?",
				version,
				title,
				markdown,
				by.now,
				last.rowid,
			);
		} else {
			this.sql.exec(
				`INSERT INTO notebook_revisions (notebook, version, title, markdown, by, started_at, at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
				seq,
				version,
				title,
				markdown,
				by.by,
				by.now,
				by.now,
			);
		}
		this.sql.exec(
			`DELETE FROM notebook_revisions WHERE notebook = ? AND version NOT IN (
				SELECT version FROM notebook_revisions WHERE notebook = ? ORDER BY version DESC LIMIT ?
			) OR (notebook = ? AND at < ? AND version < ?)`,
			seq,
			seq,
			REVISIONS_KEPT,
			seq,
			by.now - REVISIONS_KEPT_MS,
			version,
		);
	}

	/** The change a save made, kept for a day for the saves behind it; then what is past keeping let go. */
	private keepUpdate(
		seq: number,
		version: number,
		before: string,
		after: string,
		by: Writer,
	): void {
		// The same markdown saved again changes nothing a client cannot replay.
		const diff =
			before === after
				? { changes: [], base_crc: markdownCrc(before) }
				: buildMarkdownUpdateDiff(before, after);
		this.sql.exec(
			"INSERT INTO notebook_updates (notebook, version, diff, base_crc, by, at) VALUES (?, ?, ?, ?, ?, ?)",
			seq,
			version,
			diff ? JSON.stringify(diff.changes) : null,
			diff ? diff.base_crc : null,
			by.by,
			by.now,
		);
		this.sql.exec(
			`DELETE FROM notebook_updates WHERE notebook = ? AND (at < ? OR version <= ?)`,
			seq,
			by.now - UPDATES_KEPT_MS,
			version - UPDATES_KEPT,
		);
	}

	/**
	 * PostHog's `fetch_missed_markdown_updates`: the changes after `seen` up
	 * to `current`, in order, or null when any cannot be replayed, or `seen`
	 * is not behind.
	 */
	private missed(seq: number, seen: number, current: number): NotebookUpdate[] | null {
		if (current <= seen) return null;
		const rows = this.sql
			.exec<{ version: number; diff: string | null; base_crc: number | null; by: string | null }>(
				`SELECT version, diff, base_crc, by FROM notebook_updates
				 WHERE notebook = ? AND version > ? AND version <= ? ORDER BY version`,
				seq,
				seen,
				current,
			)
			.toArray();
		if (rows.length !== current - seen) return null;
		const updates: NotebookUpdate[] = [];
		for (const [i, row] of rows.entries()) {
			if (row.version !== seen + i + 1 || row.diff === null || row.base_crc === null) return null;
			updates.push({
				version: row.version,
				diff: parsed<TextChange[]>(row.diff, []),
				base_crc: row.base_crc,
				by: row.by,
			});
		}
		return updates;
	}

	/**
	 * A notebook made, PostHog's `create`: its markdown as sent, at version
	 * 0. A short id sent must be free, where PostHog's database refuses it.
	 */
	create(input: NewNotebook): Outcome<{ notebook: StoredNotebook }> {
		return written(this.transact, () => {
			let shortId = input.short_id;
			if (shortId !== undefined) {
				if (this.row(shortId, true))
					throw refuse(400, "unique", "A notebook with this short_id already exists.", "short_id");
			} else {
				do shortId = newShortId();
				while (this.row(shortId, true));
			}
			this.sql.exec(
				`INSERT INTO notebooks (id, short_id, title, markdown, version, deleted, created_at, created_by,
					last_modified_at, last_modified_by)
				 VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
				uuidT(input.now),
				shortId,
				input.title,
				input.markdown,
				input.now,
				input.by,
				input.now,
				input.by,
			);
			const row = this.row(shortId, true) as NotebookRow;
			this.index(row.seq, row.title, row.markdown);
			this.keepRevision(row.seq, 0, row.title, row.markdown, input);
			return { notebook: this.notebookOf(row) };
		});
	}

	/** One notebook, by short id, with its markdown and what it refers to; a deleted one is not there. */
	get(shortId: string): StoredNotebook | null {
		const row = this.row(shortId, false);
		return row ? this.notebookOf(row) : null;
	}

	/**
	 * A notebook changed, PostHog's `update` and `markdown_save` in one: any
	 * change moves `last_modified_at` and `_by`; `markdown` is kept only at
	 * the version it was made from, the version then one more, else refused
	 * with what the save missed (409) or as stale (410). A deleted one is
	 * found, so that `deleted: false` brings it back. Null for no such
	 * notebook.
	 */
	update(shortId: string, change: NotebookChange): Outcome<{ notebook: StoredNotebook }> | null {
		return written(this.transact, () => {
			const row = this.row(shortId, true);
			if (!row) return null;
			let version = row.version;
			let markdown = row.markdown;
			const title = change.title === undefined ? row.title : change.title;
			if (change.markdown !== undefined) {
				const seen = change.version ?? -1;
				if (seen !== row.version) {
					const updates = this.missed(row.seq, seen, row.version);
					if (!updates)
						throw refuse(
							410,
							"conflict_stale",
							"Someone else edited the Notebook, and what changed since your version is no longer kept: read it again, then save",
							"version",
							{ version: row.version },
						);
					throw refuse(409, "conflict", "Someone else edited the Notebook", "version", {
						version: row.version,
						updates,
					});
				}
				version = row.version + 1;
				markdown = change.markdown;
				this.keepUpdate(row.seq, version, row.markdown, markdown, change);
			}
			const changed =
				change.title !== undefined || change.markdown !== undefined || change.deleted !== undefined;
			this.sql.exec(
				`UPDATE notebooks SET title = ?, markdown = ?, version = ?, deleted = ?, last_modified_at = ?,
					last_modified_by = ?
				 WHERE seq = ?`,
				title,
				markdown,
				version,
				change.deleted === undefined ? row.deleted : change.deleted ? 1 : 0,
				changed ? change.now : row.last_modified_at,
				changed ? change.by : row.last_modified_by,
				row.seq,
			);
			if (change.title !== undefined || change.markdown !== undefined)
				this.index(row.seq, title, markdown);
			if (change.markdown !== undefined)
				this.keepRevision(row.seq, version, title, markdown, change);
			return { notebook: this.notebookOf(this.row(shortId, true) as NotebookRow) };
		});
	}

	/** A page of notebooks not deleted, in the order asked, with where the next page starts, if there is one. */
	list(query: NotebookQuery): { notebooks: NotebookSummary[]; next: NotebookAfter | null } {
		const where = ["deleted = 0"];
		const bindings: unknown[] = [];
		const add = (clause: string, ...values: unknown[]) => {
			where.push(clause);
			bindings.push(...values);
		};
		if (query.search !== undefined) {
			const match = ftsQuery(query.search, ["title", "text_content"]);
			// A query of nothing but stop words matches nothing, as `plainto_tsquery`'s empty query.
			if (match === undefined) add("0");
			else add("seq IN (SELECT rowid FROM notebook_search WHERE notebook_search MATCH ?)", match);
		}
		if (query.contains !== undefined) {
			const pairs = containsPairs(query.contains);
			if (pairs.length) add(CONTAINS_SQL, JSON.stringify(pairs));
		}
		if (query.created_by) {
			if (query.created_by.length)
				add("created_by IN (SELECT value FROM json_each(?))", JSON.stringify(query.created_by));
			else add("0");
		}
		if (query.last_modified_by) {
			if (query.last_modified_by.length)
				add(
					"last_modified_by IN (SELECT value FROM json_each(?))",
					JSON.stringify(query.last_modified_by),
				);
			else add("0");
		}
		if (query.modified_after !== undefined) add("last_modified_at > ?", query.modified_after);
		if (query.modified_before !== undefined) add("last_modified_at < ?", query.modified_before);
		if (query.after) {
			const { sql, bindings: values } = afterSql(query.order, query.after);
			add(sql, ...values);
		}
		const rows = this.sql
			.exec<NotebookRow>(
				`SELECT seq, id, short_id, title, '' AS markdown, version, deleted, created_at, created_by,
					last_modified_at, last_modified_by
				 FROM notebooks WHERE ${where.join(" AND ")} ORDER BY ${orderSql(query.order)} LIMIT ?`,
				...bindings,
				query.limit + 1,
			)
			.toArray();
		const page = rows.slice(0, query.limit);
		const last = page.at(-1);
		return {
			notebooks: page.map(summaryOf),
			next:
				rows.length > query.limit && last
					? { key: last[query.order.field] as number | string | null, seq: last.seq }
					: null,
		};
	}

	/** A notebook's revisions, the newest first, without their markdown; null for no such notebook. */
	revisions(shortId: string): NotebookRevision[] | null {
		const row = this.row(shortId, false);
		if (!row) return null;
		return this.sql
			.exec<{
				version: number;
				title: string | null;
				by: string | null;
				started_at: number;
				at: number;
			}>(
				`SELECT version, title, by, started_at, at FROM notebook_revisions
				 WHERE notebook = ? ORDER BY version DESC`,
				row.seq,
			)
			.toArray()
			.map((one) => ({ ...one }));
	}

	/** One revision, with its markdown; null for no such notebook or revision. */
	revision(shortId: string, version: number): NotebookRevision | null {
		const row = this.row(shortId, false);
		if (!row) return null;
		const found = this.sql
			.exec<{
				version: number;
				title: string | null;
				markdown: string;
				by: string | null;
				started_at: number;
				at: number;
			}>(
				`SELECT version, title, markdown, by, started_at, at FROM notebook_revisions
				 WHERE notebook = ? AND version = ?`,
				row.seq,
				version,
			)
			.toArray()[0];
		return found ? { ...found } : null;
	}
}

/** Folds the changes a 409 answered into the markdown they start from: what a client does with them. */
export function replayed(markdown: string, updates: readonly NotebookUpdate[]): string | null {
	let text: string | null = markdown;
	for (const update of updates) {
		if (text === null || markdownCrc(text) !== update.base_crc) return null;
		text = applyUtf16TextChanges(text, update.diff);
	}
	return text;
}
