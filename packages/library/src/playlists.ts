/**
 * Session recording playlists (API.md §5.32, REPLAY.md §5), PostHog's
 * `SessionRecordingPlaylist` and its items
 * (`posthog/session_recordings/models/` and
 * `session_recording_playlist_api.py` at `6e7cc9f`): a collection, the
 * recordings pinned to it by hand, or a saved filter, a `recordings`
 * question kept under a name.
 *
 * Beside them, PostHog's synthetic collections, the same for every project
 * and stored nowhere: of PostHog's six, only "Frustration signals"
 * (`synthetic-frustrated`), whose sessions the API asks for and this keeps
 * an hour. The others wait for users, comments, sharing and exports.
 *
 * Deleted softly, never purged, as PostHog's are. A pin is kept with what
 * pinning learned of its recording, when it started and when it expires,
 * where it could: a collection's count leaves out pins known to have
 * expired, and its recordings are looked for over the pins' days.
 */

import { inParts } from "@plovent/schema";
import { newShortId } from "./insights.ts";
import type { Writer } from "./object.ts";
import { pgUpper } from "./annotations.ts";
import { type Outcome, refuse, written } from "./refusals.ts";
import { marks, parsed, type Sql, type Transact } from "./sql.ts";

/** The playlists' tables, as the sixth migration makes them. */
export const PLAYLIST_TABLES: readonly string[] = [
	`CREATE TABLE playlists (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		short_id TEXT NOT NULL UNIQUE,
		name TEXT,
		derived_name TEXT,
		name_key TEXT NOT NULL DEFAULT '',
		description TEXT NOT NULL DEFAULT '',
		pinned INTEGER NOT NULL DEFAULT 0,
		deleted INTEGER NOT NULL DEFAULT 0,
		type TEXT NOT NULL,
		filters TEXT NOT NULL DEFAULT '{}',
		created_at INTEGER NOT NULL,
		created_by TEXT,
		last_modified_at INTEGER NOT NULL,
		last_modified_by TEXT
	)`,
	"CREATE INDEX playlists_by_modified ON playlists (deleted, last_modified_at DESC, id)",
	`CREATE TABLE playlist_items (
		playlist_id INTEGER NOT NULL,
		session_id TEXT NOT NULL,
		pinned_at INTEGER NOT NULL,
		start_time INTEGER,
		expires_at INTEGER,
		PRIMARY KEY (playlist_id, session_id)
	) WITHOUT ROWID`,
	"CREATE INDEX playlist_items_by_session ON playlist_items (session_id)",
	`CREATE TABLE synthetic_sessions (
		short_id TEXT PRIMARY KEY,
		session_ids TEXT NOT NULL,
		computed_at INTEGER NOT NULL
	) WITHOUT ROWID`,
];

/** PostHog's `PlaylistType`: required on create, fixed after. */
export const PLAYLIST_TYPES = ["collection", "filters"] as const;
export type PlaylistType = (typeof PLAYLIST_TYPES)[number];

/** A synthetic collection: PostHog's `SyntheticPlaylistDefinition`, less how it is computed. */
export interface SyntheticPlaylist {
	/** Negative, as PostHog's. */
	id: number;
	short_id: string;
	name: string;
	description: string;
}

/** The synthetic collections plovent has, in PostHog's order. */
export const SYNTHETIC_PLAYLISTS: readonly SyntheticPlaylist[] = [
	{
		id: -7,
		short_id: "synthetic-frustrated",
		name: "Frustration signals",
		description: "Sessions with rage clicks or errors in the last 7 days",
	},
];

/** How long a synthetic collection's sessions are kept: PostHog's `CACHE_TTL`, an hour. */
export const SYNTHETIC_TTL_MS = 3_600_000;

/** PostHog's `SYNTHETIC_PLAYLIST_ADD_ERROR`. */
export const SYNTHETIC_PLAYLIST_ADD_ERROR =
	"This is a built-in collection, so you can't add recordings to it. Create your own collection to save recordings.";

export interface StoredPlaylist {
	id: number;
	short_id: string;
	name: string | null;
	derived_name: string | null;
	description: string;
	pinned: boolean;
	deleted: boolean;
	type: PlaylistType;
	/** A saved filter's question; `{}` for a collection. */
	filters: Record<string, unknown>;
	/** Epoch ms; null for a synthetic one. */
	created_at: number | null;
	/** The token's id, or `oauth:<id>`. */
	created_by: string | null;
	last_modified_at: number | null;
	last_modified_by: string | null;
	is_synthetic: boolean;
	/** Its pins not known to have expired; 0 for a synthetic one, whose sessions the API counts. */
	pin_count: number;
}

export interface NewPlaylist extends Writer {
	name: string | null;
	derived_name: string | null;
	description: string;
	pinned: boolean;
	type: PlaylistType;
	filters: Record<string, unknown>;
}

/** A change: the fields sent, and only those. `type` is never changed. */
export interface PlaylistChange extends Writer {
	name?: string | null;
	derived_name?: string | null;
	description?: string;
	pinned?: boolean;
	deleted?: boolean;
	filters?: Record<string, unknown>;
}

/** What pinning learned of a recording: when it started and expires, where it could. */
export interface Pin {
	session_id: string;
	start_time: number | null;
	expires_at: number | null;
}

/** What a collection's recordings are looked for by: each pin, and what is known of it. */
export type PinnedItem = Pin & { pinned_at: number };

/** What a list may be ordered by: PostHog's `SUPPORTED_PLAYLIST_ORDER_FIELDS`. */
export const PLAYLIST_ORDERS = ["last_modified_at", "created_at", "name"] as const;
export type PlaylistOrder = (typeof PLAYLIST_ORDERS)[number];

/**
 * Where a list resumes: after the playlist with this key in the order —
 * a time, a lower-cased name, or null for a synthetic one in a time order —
 * synthetic or not, and this id (a synthetic one's place among them).
 */
export interface PlaylistAfter {
	key: number | string | null;
	synthetic: boolean;
	id: number;
}

/** Which playlists a list asks for: PostHog's `_filter_request` and `_filter_synthetic_playlists`. */
export interface PlaylistQuery {
	type?: PlaylistType;
	collection_type?: "synthetic" | "custom";
	pinned?: boolean;
	/** Made by any of these tokens. */
	created_by?: readonly string[];
	/** Last changed after, epoch ms, exclusive. */
	modified_after?: number;
	/** Last changed before, epoch ms, exclusive. */
	modified_before?: number;
	search?: string;
	/** Collections pinning this session. */
	session_recording_id?: string;
	order: { field: PlaylistOrder; descending: boolean };
	after?: PlaylistAfter;
	limit: number;
	/** When it is asked: what has expired by then is not counted. */
	now: number;
}

interface PlaylistRow extends Record<string, SqlStorageValue> {
	id: number;
	short_id: string;
	name: string | null;
	derived_name: string | null;
	name_key: string;
	description: string;
	pinned: number;
	deleted: number;
	type: string;
	filters: string;
	created_at: number;
	created_by: string | null;
	last_modified_at: number;
	last_modified_by: string | null;
}

/** PostHog's `playlist_name_sort_key`: the name, else the derived name, lower-cased. */
export const nameKey = (name: string | null, derivedName: string | null): string =>
	(name || derivedName || "").toLowerCase();

const playlistOf = (row: PlaylistRow, pinCount = 0): StoredPlaylist => ({
	id: row.id,
	short_id: row.short_id,
	name: row.name,
	derived_name: row.derived_name,
	description: row.description,
	pinned: row.pinned === 1,
	deleted: row.deleted === 1,
	type: row.type as PlaylistType,
	filters: parsed(row.filters, {}),
	created_at: row.created_at,
	created_by: row.created_by,
	last_modified_at: row.last_modified_at,
	last_modified_by: row.last_modified_by,
	is_synthetic: false,
	pin_count: pinCount,
});

/** A synthetic collection as PostHog answers one: no filters, no makers, no times. */
export const syntheticPlaylistOf = (synthetic: SyntheticPlaylist): StoredPlaylist => ({
	id: synthetic.id,
	short_id: synthetic.short_id,
	name: synthetic.name,
	derived_name: null,
	description: synthetic.description,
	pinned: false,
	deleted: false,
	type: "collection",
	filters: {},
	created_at: null,
	created_by: null,
	last_modified_at: null,
	last_modified_by: null,
	is_synthetic: true,
	pin_count: 0,
});

export const syntheticOf = (shortId: string): SyntheticPlaylist | undefined =>
	SYNTHETIC_PLAYLISTS.find((one) => one.short_id === shortId);

/** An entry of the merged order: a playlist of the project's, or a synthetic one. */
interface Ranked {
	key: number | string | null;
	synthetic: boolean;
	id: number;
}

/** Keys compared: a null one, a synthetic collection's time, is later than any. */
function compareKeys(a: number | string | null, b: number | string | null): number {
	if (a === null || b === null) return (a === null ? 1 : 0) - (b === null ? 1 : 0);
	if (typeof a === "number" && typeof b === "number") return a - b;
	const x = String(a);
	const y = String(b);
	return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * PostHog's merged order (`_order_playlists`, `_synthetic_global_ranks`): by
 * the key, either way; a synthetic collection before a playlist of the same
 * key, and in its own order among them; playlists of the same key by id,
 * ascending either way, as `order_by(order, "id")` orders them.
 */
function compareRanked(a: Ranked, b: Ranked, descending: boolean): number {
	const keys = compareKeys(a.key, b.key);
	if (keys !== 0) return descending ? -keys : keys;
	if (a.synthetic !== b.synthetic) return a.synthetic ? -1 : 1;
	return a.id - b.id;
}

export class Playlists {
	private readonly sql: Sql;
	private readonly transact: Transact;

	constructor(sql: Sql, transact: Transact) {
		this.sql = sql;
		this.transact = transact;
	}

	private freeShortId(): string {
		for (;;) {
			const id = newShortId();
			if (!this.sql.exec("SELECT 1 AS one FROM playlists WHERE short_id = ?", id).toArray()[0])
				return id;
		}
	}

	/** Its pins not known to have expired by `now`. */
	private pinCounts(ids: readonly number[], now: number): Map<number, number> {
		return new Map(
			inParts(ids, 1).flatMap((part) =>
				this.sql
					.exec<{ playlist_id: number; n: number }>(
						`SELECT playlist_id, count(*) AS n FROM playlist_items
						 WHERE playlist_id IN (${marks(part)}) AND (expires_at IS NULL OR expires_at >= ?)
						 GROUP BY playlist_id`,
						...part,
						now,
					)
					.toArray()
					.map((row) => [row.playlist_id, row.n] as const),
			),
		);
	}

	private row(shortId: string, includeDeleted: boolean): PlaylistRow | undefined {
		return this.sql
			.exec<PlaylistRow>(
				`SELECT * FROM playlists WHERE short_id = ?${includeDeleted ? "" : " AND deleted = 0"}`,
				shortId,
			)
			.toArray()[0];
	}

	create(input: NewPlaylist): StoredPlaylist {
		return this.transact(() => {
			const shortId = this.freeShortId();
			this.sql.exec(
				`INSERT INTO playlists (short_id, name, derived_name, name_key, description, pinned, deleted,
					type, filters, created_at, created_by, last_modified_at, last_modified_by)
				 VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
				shortId,
				input.name,
				input.derived_name,
				nameKey(input.name, input.derived_name),
				input.description,
				input.pinned ? 1 : 0,
				input.type,
				JSON.stringify(input.filters),
				input.now,
				input.by,
				input.now,
				input.by,
			);
			return playlistOf(this.row(shortId, true) as PlaylistRow);
		});
	}

	/** One playlist, or a synthetic collection, by short id; a deleted one is not there. */
	get(shortId: string, now: number): StoredPlaylist | null {
		const synthetic = syntheticOf(shortId);
		if (synthetic) return syntheticPlaylistOf(synthetic);
		const row = this.row(shortId, false);
		return row ? playlistOf(row, this.pinCounts([row.id], now).get(row.id) ?? 0) : null;
	}

	/**
	 * A playlist changed, PostHog's `update`: a deleted one is found, so that
	 * `deleted: false` brings it back; `last_modified_at` and `_by` move when
	 * its name, description or filters are sent. A collection takes no
	 * filters, and a saved filter's cannot be emptied; left out, they are kept.
	 * Null for no such playlist.
	 */
	update(shortId: string, change: PlaylistChange): Outcome<{ playlist: StoredPlaylist }> | null {
		if (syntheticOf(shortId)) {
			return {
				refused: {
					status: 400,
					code: "invalid_input",
					detail: "Cannot update synthetic playlists",
				},
			};
		}
		return written(this.transact, () => {
			const row = this.row(shortId, true);
			if (!row) return null;
			const filters = change.filters;
			if (row.type === "collection" && filters !== undefined && Object.keys(filters).length > 0)
				throw refuse(400, "invalid_input", "You cannot update a collection to add filters");
			if (row.type === "filters" && filters !== undefined && Object.keys(filters).length === 0)
				throw refuse(
					400,
					"invalid_input",
					"You cannot remove all filters when updating a saved filter",
				);
			const material =
				change.name !== undefined || change.description !== undefined || filters !== undefined;
			const name = change.name !== undefined ? change.name : row.name;
			const derivedName =
				change.derived_name !== undefined ? change.derived_name : row.derived_name;
			this.sql.exec(
				`UPDATE playlists SET name = ?, derived_name = ?, name_key = ?, description = ?, pinned = ?,
					deleted = ?, filters = ?, last_modified_at = ?, last_modified_by = ?
				 WHERE id = ?`,
				name,
				derivedName,
				nameKey(name, derivedName),
				change.description ?? row.description,
				change.pinned === undefined ? row.pinned : change.pinned ? 1 : 0,
				change.deleted === undefined ? row.deleted : change.deleted ? 1 : 0,
				filters === undefined ? row.filters : JSON.stringify(filters),
				material ? change.now : row.last_modified_at,
				material ? change.by : row.last_modified_by,
				row.id,
			);
			const after = this.row(shortId, true) as PlaylistRow;
			return {
				playlist: playlistOf(after, this.pinCounts([after.id], change.now).get(after.id) ?? 0),
			};
		});
	}

	/**
	 * Recordings pinned to a collection, PostHog's `get_or_create`: one
	 * pinned already is left as it is. How many were new. Refused for a
	 * saved filter, and a synthetic collection; null for no such playlist.
	 */
	pin(shortId: string, pins: readonly Pin[], now: number): Outcome<{ added: number }> | null {
		if (syntheticOf(shortId))
			return {
				refused: { status: 400, code: "invalid_input", detail: SYNTHETIC_PLAYLIST_ADD_ERROR },
			};
		return written(this.transact, () => {
			const row = this.row(shortId, false);
			if (!row) return null;
			if (row.type === "filters")
				throw refuse(
					400,
					"invalid_input",
					"Cannot add recordings to a playlist that is type 'filters'.",
				);
			let added = 0;
			for (const pin of pins) {
				const before = this.sql
					.exec(
						"SELECT 1 AS one FROM playlist_items WHERE playlist_id = ? AND session_id = ?",
						row.id,
						pin.session_id,
					)
					.toArray()[0];
				if (before) continue;
				this.sql.exec(
					`INSERT INTO playlist_items (playlist_id, session_id, pinned_at, start_time, expires_at)
					 VALUES (?, ?, ?, ?, ?)`,
					row.id,
					pin.session_id,
					now,
					pin.start_time,
					pin.expires_at,
				);
				added++;
			}
			return { added };
		});
	}

	/**
	 * Recordings taken off a collection: how many were pinned. One not pinned
	 * is no error. `single`, the one-recording `DELETE`, is refused for a
	 * synthetic collection, as PostHog refuses it; the bulk one finds nothing
	 * there, as PostHog's finds nothing. Null for no such playlist.
	 */
	unpin(
		shortId: string,
		sessionIds: readonly string[],
		single: boolean,
	): Outcome<{ deleted: number }> | null {
		if (syntheticOf(shortId)) {
			return single
				? { refused: { status: 400, code: "invalid_input", detail: SYNTHETIC_PLAYLIST_ADD_ERROR } }
				: { deleted: 0 };
		}
		return written(this.transact, () => {
			const row = this.row(shortId, false);
			if (!row) return null;
			let deleted = 0;
			for (const sessionId of new Set(sessionIds)) {
				const found = this.sql
					.exec(
						"SELECT 1 AS one FROM playlist_items WHERE playlist_id = ? AND session_id = ?",
						row.id,
						sessionId,
					)
					.toArray()[0];
				if (!found) continue;
				this.sql.exec(
					"DELETE FROM playlist_items WHERE playlist_id = ? AND session_id = ?",
					row.id,
					sessionId,
				);
				deleted++;
			}
			return { deleted };
		});
	}

	/** A collection's pins, newest first, as PostHog orders them; null for no such playlist. */
	pins(shortId: string): PinnedItem[] | null {
		const row = this.row(shortId, false);
		if (!row) return null;
		return this.sql
			.exec<{
				session_id: string;
				pinned_at: number;
				start_time: number | null;
				expires_at: number | null;
			}>(
				`SELECT session_id, pinned_at, start_time, expires_at FROM playlist_items
				 WHERE playlist_id = ? ORDER BY pinned_at DESC, session_id`,
				row.id,
			)
			.toArray()
			.map((item) => ({ ...item }));
	}

	/** A synthetic collection's sessions, kept within the hour; null when there are none that fresh. */
	syntheticSessions(shortId: string, now: number): string[] | null {
		const row = this.sql
			.exec<{ session_ids: string; computed_at: number }>(
				"SELECT session_ids, computed_at FROM synthetic_sessions WHERE short_id = ?",
				shortId,
			)
			.toArray()[0];
		if (!row || now - row.computed_at >= SYNTHETIC_TTL_MS || row.computed_at > now) return null;
		return parsed<string[]>(row.session_ids, []);
	}

	keepSyntheticSessions(shortId: string, sessionIds: readonly string[], now: number): void {
		this.sql.exec(
			`INSERT INTO synthetic_sessions (short_id, session_ids, computed_at) VALUES (?, ?, ?)
			 ON CONFLICT (short_id) DO UPDATE SET session_ids = excluded.session_ids, computed_at = excluded.computed_at`,
			shortId,
			JSON.stringify(sessionIds),
			now,
		);
	}

	/**
	 * A page of the project's playlists merged with the synthetic ones, as
	 * PostHog's `list` merges them: each filtered by the list's parameters
	 * as PostHog filters each, and ordered together. With whether there are
	 * more, and where the next page starts.
	 */
	list(query: PlaylistQuery): {
		playlists: StoredPlaylist[];
		has_more: boolean;
		next: PlaylistAfter | null;
	} {
		const where = ["deleted = 0"];
		const bindings: unknown[] = [];
		const add = (clause: string, ...values: unknown[]) => {
			where.push(clause);
			bindings.push(...values);
		};
		if (query.type !== undefined) add("type = ?", query.type);
		if (query.collection_type === "synthetic") add("0");
		if (query.pinned) add("pinned = 1");
		if (query.created_by) {
			if (query.created_by.length)
				add("created_by IN (SELECT value FROM json_each(?))", JSON.stringify(query.created_by));
			else add("0");
		}
		if (query.modified_after !== undefined) add("last_modified_at > ?", query.modified_after);
		if (query.modified_before !== undefined) add("last_modified_at < ?", query.modified_before);
		if (query.session_recording_id !== undefined)
			add(
				"EXISTS (SELECT 1 FROM playlist_items WHERE playlist_items.playlist_id = playlists.id AND playlist_items.session_id = ?)",
				query.session_recording_id,
			);
		const keys = this.sql
			.exec<{
				id: number;
				name: string | null;
				derived_name: string | null;
				name_key: string;
				created_at: number;
				last_modified_at: number;
			}>(
				`SELECT id, name, derived_name, name_key, created_at, last_modified_at FROM playlists
				 WHERE ${where.join(" AND ")}`,
				...bindings,
			)
			.toArray();
		const { field, descending } = query.order;
		// PostHog's `name__icontains` or `derived_name__icontains`.
		const term = query.search === undefined ? null : pgUpper(query.search);
		const own: Ranked[] = keys
			.filter(
				(row) =>
					term === null ||
					(row.name !== null && pgUpper(row.name).includes(term)) ||
					(row.derived_name !== null && pgUpper(row.derived_name).includes(term)),
			)
			.map((row) => ({
				key: field === "name" ? row.name_key : row[field],
				synthetic: false,
				id: row.id,
			}));
		const lowered = query.search?.toLowerCase();
		const synthetic: Ranked[] =
			query.type === "filters" ||
			query.collection_type === "custom" ||
			query.pinned ||
			query.created_by !== undefined
				? []
				: SYNTHETIC_PLAYLISTS.flatMap((one, index) =>
						lowered === undefined ||
						one.name.toLowerCase().includes(lowered) ||
						one.description.toLowerCase().includes(lowered)
							? [
									{
										key: field === "name" ? nameKey(one.name, null) : null,
										synthetic: true,
										id: index,
									},
								]
							: [],
					);
		const all = [...synthetic, ...own].sort((a, b) => compareRanked(a, b, descending));
		const after = query.after;
		const rest = after ? all.filter((one) => compareRanked(one, after, descending) > 0) : all;
		const page = rest.slice(0, query.limit);
		const ids = page.filter((one) => !one.synthetic).map((one) => one.id);
		const rows = new Map(
			inParts(ids).flatMap((part) =>
				this.sql
					.exec<PlaylistRow>(`SELECT * FROM playlists WHERE id IN (${marks(part)})`, ...part)
					.toArray()
					.map((row) => [row.id, row] as const),
			),
		);
		const counts = this.pinCounts(ids, query.now);
		const playlists = page.map((one) =>
			one.synthetic
				? syntheticPlaylistOf(SYNTHETIC_PLAYLISTS[one.id] as SyntheticPlaylist)
				: playlistOf(rows.get(one.id) as PlaylistRow, counts.get(one.id) ?? 0),
		);
		const last = page.at(-1);
		const hasMore = rest.length > query.limit;
		return {
			playlists,
			has_more: hasMore,
			next: hasMore && last ? { key: last.key, synthetic: last.synthetic, id: last.id } : null,
		};
	}
}
