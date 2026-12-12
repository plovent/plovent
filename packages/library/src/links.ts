/**
 * Campaign links (API.md §5.71): a short key that redirects to a
 * destination, with the campaign tags it adds on the way. Kept by the
 * project's library object, one row a link.
 *
 * A key never changes once made, and a link is never deleted: a printed or
 * posted address must go on working. `archived` only leaves one out of the
 * lists; it still redirects.
 *
 * What a field may hold is the API's to check (`packages/api/src/links.ts`).
 * Here: a key is one link's, and a list is paged newest first.
 */

import type { Writer } from "./object.ts";
import { type Outcome, refuse, written } from "./refusals.ts";
import type { Sql, Transact } from "./sql.ts";

/** The links' table, as migration 22 makes it. */
export const LINK_TABLES: readonly string[] = [
	`CREATE TABLE links (
		id TEXT PRIMARY KEY,
		key TEXT NOT NULL,
		url TEXT NOT NULL,
		utm_source TEXT,
		utm_medium TEXT,
		utm_campaign TEXT,
		utm_term TEXT,
		utm_content TEXT,
		note TEXT,
		archived INTEGER NOT NULL DEFAULT 0,
		agent_made INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		created_by TEXT NOT NULL,
		updated_at INTEGER NOT NULL,
		updated_by TEXT NOT NULL
	)`,
	"CREATE UNIQUE INDEX links_by_key ON links (key)",
	"CREATE INDEX links_by_made ON links (created_at DESC, id DESC)",
];

/** The campaign tags a link adds to its destination. */
export const LINK_TAGS = [
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
] as const;
export type LinkTag = (typeof LINK_TAGS)[number];

/** How many links a project keeps: a new one past it is refused. */
export const MAX_LINKS = 10_000;

/** What a link is changed by: everything but its id and its key. */
export interface LinkFields extends Record<LinkTag, string | null> {
	url: string;
	note: string | null;
	archived: boolean;
}

export interface StoredLink extends LinkFields {
	id: string;
	key: string;
	/** A limited credential made it: theirs to change (API.md §5.45). */
	agent_made: boolean;
	/** Epoch ms. */
	created_at: number;
	/** The token's id, or `oauth:<id>`. */
	created_by: string;
	updated_at: number;
	updated_by: string;
}

/** A link to make: its id and key are the API's, made before the write. */
export type NewLink = Omit<LinkFields, "archived"> & { id: string; key: string } & Writer;

/** A change: each field sent, and only those. */
export type LinkChange = Partial<LinkFields> & Writer;

export type LinkOutcome = Outcome<{ link: StoredLink }>;
/** A change's outcome: the link as it is, and as it was. */
export type LinkChanged = Outcome<{ link: StoredLink; before: StoredLink }>;

/** Where a list resumes: after this link, newest first. */
export interface LinkAfter {
	created_at: number;
	id: string;
}

export interface LinkQuery {
	/** Archived ones too. */
	archived?: boolean;
	/** Text its key, destination or note holds, in any case. */
	search?: string;
	after?: LinkAfter;
	limit: number;
}

interface LinkRow extends Record<string, SqlStorageValue> {
	id: string;
	key: string;
	url: string;
	utm_source: string | null;
	utm_medium: string | null;
	utm_campaign: string | null;
	utm_term: string | null;
	utm_content: string | null;
	note: string | null;
	archived: number;
	agent_made: number;
	created_at: number;
	created_by: string;
	updated_at: number;
	updated_by: string;
}

const linkOf = (row: LinkRow): StoredLink => ({
	id: row.id,
	key: row.key,
	url: row.url,
	utm_source: row.utm_source,
	utm_medium: row.utm_medium,
	utm_campaign: row.utm_campaign,
	utm_term: row.utm_term,
	utm_content: row.utm_content,
	note: row.note,
	archived: row.archived === 1,
	agent_made: row.agent_made === 1,
	created_at: row.created_at,
	created_by: row.created_by,
	updated_at: row.updated_at,
	updated_by: row.updated_by,
});

/** `text` as a LIKE pattern that holds it anywhere, its own `%`, `_` and `\` literal. */
const holding = (text: string) => `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

/** The links' writes and reads, over the object's SQL: each write one transaction. */
export class Links {
	private readonly sql: Sql;
	private readonly transact: Transact;

	constructor(sql: Sql, transact: Transact) {
		this.sql = sql;
		this.transact = transact;
	}

	get(id: string): StoredLink | null {
		const row = this.sql.exec<LinkRow>("SELECT * FROM links WHERE id = ?", id).toArray()[0];
		return row ? linkOf(row) : null;
	}

	/** The link a key redirects, archived or not. */
	byKey(key: string): StoredLink | null {
		const row = this.sql.exec<LinkRow>("SELECT * FROM links WHERE key = ?", key).toArray()[0];
		return row ? linkOf(row) : null;
	}

	/** A link made. Refused where its key is another's (409 `key_taken`), or the project is full. */
	create(input: NewLink): LinkOutcome {
		return written(this.transact, () => {
			if (this.byKey(input.key)) {
				throw refuse(
					409,
					"key_taken",
					`A link with the key \`${input.key}\` exists: a key is one link's, and never another's later`,
					"key",
				);
			}
			const kept =
				this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM links").toArray()[0]?.n ?? 0;
			if (kept >= MAX_LINKS) {
				throw refuse(
					409,
					"too_many_links",
					`A project keeps ${MAX_LINKS.toLocaleString("en")} links at most`,
				);
			}
			this.sql.exec(
				`INSERT INTO links (id, key, url, utm_source, utm_medium, utm_campaign, utm_term,
					utm_content, note, archived, agent_made, created_at, created_by, updated_at, updated_by)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
				input.id,
				input.key,
				input.url,
				input.utm_source,
				input.utm_medium,
				input.utm_campaign,
				input.utm_term,
				input.utm_content,
				input.note,
				input.agent === true ? 1 : 0,
				input.now,
				input.by,
				input.now,
				input.by,
			);
			return { link: this.get(input.id) as StoredLink };
		});
	}

	/** A link changed: the fields sent, over what it has. Null for no such link. */
	update(id: string, change: LinkChange): LinkChanged | null {
		return written(this.transact, () => {
			const before = this.get(id);
			if (!before) return null;
			const { by, now, agent: _agent, ...sent } = change;
			const next: LinkFields = {
				url: before.url,
				utm_source: before.utm_source,
				utm_medium: before.utm_medium,
				utm_campaign: before.utm_campaign,
				utm_term: before.utm_term,
				utm_content: before.utm_content,
				note: before.note,
				archived: before.archived,
				...Object.fromEntries(Object.entries(sent).filter(([, value]) => value !== undefined)),
			};
			this.sql.exec(
				`UPDATE links SET url = ?, utm_source = ?, utm_medium = ?, utm_campaign = ?,
					utm_term = ?, utm_content = ?, note = ?, archived = ?, updated_at = ?, updated_by = ?
				 WHERE id = ?`,
				next.url,
				next.utm_source,
				next.utm_medium,
				next.utm_campaign,
				next.utm_term,
				next.utm_content,
				next.note,
				next.archived ? 1 : 0,
				now,
				by,
				id,
			);
			return { link: this.get(id) as StoredLink, before };
		});
	}

	/** A page of links, newest first, and whether there are more. */
	list(query: LinkQuery): { links: StoredLink[]; has_more: boolean } {
		const where: string[] = [];
		const bindings: unknown[] = [];
		if (!query.archived) where.push("archived = 0");
		if (query.search) {
			const pattern = holding(query.search);
			where.push(
				"(key LIKE ? ESCAPE '\\' OR url LIKE ? ESCAPE '\\' OR coalesce(note, '') LIKE ? ESCAPE '\\')",
			);
			bindings.push(pattern, pattern, pattern);
		}
		if (query.after) {
			where.push("(created_at < ? OR (created_at = ? AND id < ?))");
			bindings.push(query.after.created_at, query.after.created_at, query.after.id);
		}
		const rows = this.sql
			.exec<LinkRow>(
				`SELECT * FROM links${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
				 ORDER BY created_at DESC, id DESC LIMIT ?`,
				...bindings,
				query.limit + 1,
			)
			.toArray();
		return { links: rows.slice(0, query.limit).map(linkOf), has_more: rows.length > query.limit };
	}
}
