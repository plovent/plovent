/**
 * Share links (API.md §5.47): PostHog's `SharingConfiguration`, one an
 * insight or a dashboard, its `enabled` switch, its unguessable
 * `access_token`, its settings and its passwords
 * (`posthog/models/sharing_configuration.py`, `share_password.py` and
 * `posthog/api/sharing.py` at `0899a94`). Kept in the library object beside
 * what it shares, so deleting an insight or a dashboard disables its share
 * in the same transaction.
 *
 * Where PostHog differs: rotating a token replaces it in place, where
 * PostHog makes a new configuration and lets the old token work five more
 * minutes (`SHARING_TOKEN_GRACE_PERIOD_SECONDS`); here an old token stops at
 * once, within the minute a location keeps what a token resolves to. A
 * password's unlocking is a session kept here, its token's hash only, where
 * PostHog signs a JWT: a password removed, a token rotated or a share
 * disabled ends every session it opened.
 */

import { type Outcome, refuse, written } from "./refusals.ts";
import { parsed, type Sql, type Transact } from "./sql.ts";

export type ShareKind = "insight" | "dashboard";

/**
 * PostHog's `SharingConfigurationSettings`, its names: how the shared page
 * draws, which the API keeps and answers; `detailed` and `hideExtraDetails`
 * also decide what the shared answer carries (API.md §5.47).
 */
export interface ShareSettings {
	whitelabel?: boolean;
	theme?: "light" | "dark" | "system";
	noHeader?: boolean;
	legend?: boolean;
	detailed?: boolean;
	hideExtraDetails?: boolean;
	/** A recording's: kept as PostHog keeps it, though recordings are not shared here. */
	showInspector?: boolean;
}

export interface StoredShare {
	id: number;
	kind: ShareKind;
	/** The insight's id or the dashboard's. */
	object: number;
	access_token: string;
	enabled: boolean;
	/** Null until set, as PostHog's is. */
	settings: ShareSettings | null;
	password_required: boolean;
	created_at: number;
	created_by: string;
	updated_at: number;
}

/** A password, as listed: never its hash. */
export interface SharePasswordView {
	id: number;
	note: string;
	created_at: number;
	created_by: string;
}

/** A share as its owner reads it: none where it was never written. */
export interface ShareView {
	share: StoredShare | null;
	passwords: SharePasswordView[];
}

/** A share written: as it was, and as it is. */
export interface ShareChanged {
	before: StoredShare | null;
	after: StoredShare;
	passwords: SharePasswordView[];
}

export interface ShareChange {
	enabled?: boolean;
	/** Replaced whole, as PostHog's serializer sets the field. */
	settings?: ShareSettings | null;
	password_required?: boolean;
}

/** The most passwords one share keeps: each is a hash an unlock may have to check. */
export const MAX_SHARE_PASSWORDS = 10;

/** How long an unlocked share stays unlocked: PostHog's JWT's 24 hours. */
export const SHARE_SESSION_MS = 24 * 60 * 60 * 1000;

export const SHARING_TABLES = [
	`CREATE TABLE sharing (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		kind TEXT NOT NULL,
		object INTEGER NOT NULL,
		access_token TEXT NOT NULL UNIQUE,
		enabled INTEGER NOT NULL,
		settings TEXT NOT NULL,
		password_required INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		created_by TEXT NOT NULL,
		updated_at INTEGER NOT NULL,
		UNIQUE (kind, object)
	)`,
	`CREATE TABLE share_passwords (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		share_id INTEGER NOT NULL,
		hash TEXT NOT NULL,
		note TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		created_by TEXT NOT NULL
	)`,
	"CREATE INDEX share_passwords_share ON share_passwords (share_id)",
	`CREATE TABLE share_sessions (
		hash TEXT PRIMARY KEY,
		share_id INTEGER NOT NULL,
		password_id INTEGER NOT NULL,
		expires_at INTEGER NOT NULL
	)`,
	"CREATE INDEX share_sessions_share ON share_sessions (share_id)",
];

interface ShareRow extends Record<string, SqlStorageValue> {
	id: number;
	kind: string;
	object: number;
	access_token: string;
	enabled: number;
	settings: string;
	password_required: number;
	created_at: number;
	created_by: string;
	updated_at: number;
}

const shareOf = (row: ShareRow): StoredShare => ({
	id: row.id,
	kind: row.kind as ShareKind,
	object: row.object,
	access_token: row.access_token,
	enabled: row.enabled === 1,
	settings: parsed<ShareSettings | null>(row.settings, null),
	password_required: row.password_required === 1,
	created_at: row.created_at,
	created_by: row.created_by,
	updated_at: row.updated_at,
});

/**
 * A new access token: PostHog's `secrets.token_urlsafe(22)`, 22 random bytes
 * as URL-safe base64, 30 characters.
 */
export function newShareToken(bytes = 22): string {
	const random = crypto.getRandomValues(new Uint8Array(bytes));
	let text = "";
	for (const byte of random) text += String.fromCharCode(byte);
	return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** What a write to the share of something gone answers: as its own read would. */
const missing = (kind: ShareKind, object: number) =>
	refuse(404, "not_found", `there is no ${kind} with the id ${object}`);

/** The shares of a project's insights and dashboards, over the library object's SQL. */
export class Sharing {
	private readonly sql: Sql;
	private readonly transact: Transact;

	constructor(sql: Sql, transact: Transact) {
		this.sql = sql;
		this.transact = transact;
	}

	private row(kind: ShareKind, object: number): StoredShare | null {
		const row = this.sql
			.exec<ShareRow>("SELECT * FROM sharing WHERE kind = ? AND object = ?", kind, object)
			.toArray()[0];
		return row ? shareOf(row) : null;
	}

	private passwordsOf(shareId: number): SharePasswordView[] {
		return this.sql
			.exec<{ id: number; note: string; created_at: number; created_by: string }>(
				"SELECT id, note, created_at, created_by FROM share_passwords WHERE share_id = ? ORDER BY created_at DESC, id DESC",
				shareId,
			)
			.toArray()
			.map((row) => ({ ...row }));
	}

	/** Every session a share opened, ended: its token rotated, it disabled, its passwords off. */
	private endSessions(shareId: number): void {
		this.sql.exec("DELETE FROM share_sessions WHERE share_id = ?", shareId);
	}

	/** A share as its owner reads it. */
	get(kind: ShareKind, object: number): ShareView {
		const share = this.row(kind, object);
		return { share, passwords: share ? this.passwordsOf(share.id) : [] };
	}

	/** A share made, as PostHog stores one only once it is written: a new token, and what the write sends. */
	private make(
		kind: ShareKind,
		object: number,
		change: ShareChange,
		by: { by: string; now: number },
	): void {
		this.sql.exec(
			`INSERT INTO sharing (kind, object, access_token, enabled, settings, password_required,
			 created_at, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			kind,
			object,
			newShareToken(),
			change.enabled ? 1 : 0,
			JSON.stringify(change.settings ?? null),
			change.password_required ? 1 : 0,
			by.now,
			by.by,
			by.now,
		);
	}

	/**
	 * A share changed, made where there was none. Whether what it shares is
	 * there, `live`, is the library's to say, read in the same transaction:
	 * a deleted insight or dashboard is 404, as PostHog's is.
	 */
	change(
		kind: ShareKind,
		object: number,
		change: ShareChange,
		by: { by: string; now: number },
		live: () => boolean,
	): Outcome<ShareChanged> {
		return written(this.transact, () => {
			if (!live()) throw missing(kind, object);
			const before = this.row(kind, object);
			if (!before) {
				this.make(kind, object, change, by);
			} else {
				const next = {
					enabled: change.enabled ?? before.enabled,
					settings: change.settings === undefined ? before.settings : change.settings,
					password_required: change.password_required ?? before.password_required,
				};
				this.sql.exec(
					"UPDATE sharing SET enabled = ?, settings = ?, password_required = ?, updated_at = ? WHERE id = ?",
					next.enabled ? 1 : 0,
					JSON.stringify(next.settings),
					next.password_required ? 1 : 0,
					by.now,
					before.id,
				);
				// Off, or its password asked no more or asked again: whoever unlocked it unlocks it again.
				if (!next.enabled || next.password_required !== before.password_required)
					this.endSessions(before.id);
			}
			const after = this.row(kind, object) as StoredShare;
			return { before, after, passwords: this.passwordsOf(after.id) };
		});
	}

	/**
	 * A new access token, PostHog's `refresh`: the old one stops at once, and
	 * every session it opened with it. A share never written is made, off, as
	 * PostHog's rotation of an unsaved configuration saves one.
	 */
	rotate(
		kind: ShareKind,
		object: number,
		by: { by: string; now: number },
		live: () => boolean,
	): Outcome<ShareChanged> {
		return written(this.transact, () => {
			if (!live()) throw missing(kind, object);
			const before = this.row(kind, object);
			if (!before) {
				this.make(kind, object, {}, by);
				const after = this.row(kind, object) as StoredShare;
				return { before, after, passwords: [] };
			}
			this.sql.exec(
				"UPDATE sharing SET access_token = ?, updated_at = ? WHERE id = ?",
				newShareToken(),
				by.now,
				before.id,
			);
			this.endSessions(before.id);
			const after = this.row(kind, object) as StoredShare;
			return { before, after, passwords: this.passwordsOf(after.id) };
		});
	}

	/**
	 * A password added, its hash only: PostHog's `create_password`, refused
	 * until the share asks for one, as PostHog refuses it.
	 */
	addPassword(
		kind: ShareKind,
		object: number,
		password: { hash: string; note: string },
		by: { by: string; now: number },
		live: () => boolean,
	): Outcome<{ password: SharePasswordView; share: StoredShare }> {
		return written(this.transact, () => {
			if (!live()) throw missing(kind, object);
			const share = this.row(kind, object);
			if (!share?.password_required)
				throw refuse(
					400,
					"password_not_required",
					"Password protection must be enabled before creating passwords",
					"password_required",
				);
			const count = this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM share_passwords WHERE share_id = ?",
					share.id,
				)
				.toArray()[0]?.n;
			if ((count ?? 0) >= MAX_SHARE_PASSWORDS)
				throw refuse(
					400,
					"limit_exceeded",
					`A share keeps at most ${MAX_SHARE_PASSWORDS} passwords: remove one first`,
				);
			this.sql.exec(
				`INSERT INTO share_passwords (share_id, hash, note, created_at, created_by)
				 VALUES (?, ?, ?, ?, ?)`,
				share.id,
				password.hash,
				password.note,
				by.now,
				by.by,
			);
			const id = this.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").toArray()[0]
				?.id as number;
			return {
				password: { id, note: password.note, created_at: by.now, created_by: by.by },
				share,
			};
		});
	}

	/** A password taken off, and every session it opened ended. False for none on this share. */
	removePassword(kind: ShareKind, object: number, id: number): boolean {
		return this.transact(() => {
			const share = this.row(kind, object);
			if (!share) return false;
			const found = this.sql
				.exec<{ id: number }>(
					"SELECT id FROM share_passwords WHERE id = ? AND share_id = ?",
					id,
					share.id,
				)
				.toArray()[0];
			if (!found) return false;
			this.sql.exec("DELETE FROM share_passwords WHERE id = ?", id);
			this.sql.exec("DELETE FROM share_sessions WHERE password_id = ?", id);
			return true;
		});
	}

	/** The share a token names, on or off: the caller decides what an off one is. */
	byToken(token: string): StoredShare | null {
		const row = this.sql
			.exec<ShareRow>("SELECT * FROM sharing WHERE access_token = ?", token)
			.toArray()[0];
		return row ? shareOf(row) : null;
	}

	/** A share's passwords' hashes, for an unlock to check against. */
	hashes(shareId: number): Array<{ id: number; hash: string }> {
		return this.sql
			.exec<{ id: number; hash: string }>(
				"SELECT id, hash FROM share_passwords WHERE share_id = ? ORDER BY id",
				shareId,
			)
			.toArray()
			.map((row) => ({ ...row }));
	}

	/**
	 * A session opened by a password that matched, kept by its token's hash;
	 * false where the share or the password went in between. Lapsed sessions
	 * are dropped as one is opened.
	 */
	openSession(
		token: string,
		passwordId: number,
		sessionHash: string,
		now: number,
	): { expires_at: number } | null {
		return this.transact(() => {
			const share = this.byToken(token);
			if (!share?.enabled || !share.password_required) return null;
			const password = this.sql
				.exec<{ id: number }>(
					"SELECT id FROM share_passwords WHERE id = ? AND share_id = ?",
					passwordId,
					share.id,
				)
				.toArray()[0];
			if (!password) return null;
			this.sql.exec("DELETE FROM share_sessions WHERE expires_at <= ?", now);
			const expires = now + SHARE_SESSION_MS;
			this.sql.exec(
				"INSERT INTO share_sessions (hash, share_id, password_id, expires_at) VALUES (?, ?, ?, ?)",
				sessionHash,
				share.id,
				passwordId,
				expires,
			);
			return { expires_at: expires };
		});
	}

	/** Whether a session unlocks this share now. */
	unlocks(shareId: number, sessionHash: string, now: number): boolean {
		return (
			this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM share_sessions WHERE hash = ? AND share_id = ? AND expires_at > ?",
					sessionHash,
					shareId,
					now,
				)
				.toArray()[0]?.n === 1
		);
	}

	/**
	 * What deleting an insight or a dashboard does to its share: turned off,
	 * its sessions ended. Bringing the object back leaves it off: a link
	 * comes back only by being turned on again.
	 */
	disable(kind: ShareKind, objects: readonly number[], now: number): void {
		for (const object of objects) {
			const share = this.row(kind, object);
			if (!share?.enabled) continue;
			this.sql.exec("UPDATE sharing SET enabled = 0, updated_at = ? WHERE id = ?", now, share.id);
			this.endSessions(share.id);
		}
	}
}
