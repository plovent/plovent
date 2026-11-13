/**
 * Issued tokens: one per client, each with its own scopes, each revocable on
 * its own. API.md §8.
 *
 * ## What is kept
 *
 * A token's SHA-256 hash, never the token: it is shown once, when issued, and
 * the Worker hashes it before the object sees it. That is how PostHog keeps
 * its personal API keys. With the hash go a label, the scopes, a masked form
 * to recognise it by, who issued it, the projects it acts on, the template it
 * was issued from and whether the project's limits hold it, and when it was
 * made, last used and expires. `last_used_at` is written at most once an
 * hour, so a busy token is not a write per request.
 *
 * One object for the deployment: a read-modify-write per issue or revoke, and
 * a lookup per first use in a location — `auth.ts` caches the answer for a
 * minute.
 *
 * ## What a revocation takes
 *
 * A token goes with every token it issued, and every token those issued,
 * down the line: what it handed out is no more trusted than it is. So
 * revoking a leaked token also ends the tokens someone made with it.
 *
 * But not the proxy secrets among them (`capture:proxy`, API.md §8): each
 * is set once on a proxy's host, where nothing would say it had gone but
 * its visitors run together, so it goes only when revoked by its own id.
 * It issues nothing, so nothing goes with it either.
 */

import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import { objectSql } from "@plovent/schema";
import { type Access, type Grant, legacyAccessOf, PROXY_SCOPE } from "./scopes.ts";

/** The one object. */
export const TOKENS_OBJECT = "tokens";

/** Every issued token starts with this, so a leaked one is recognisable. */
export const TOKEN_PREFIX = "prc_";

/**
 * Every proxy secret (`capture:proxy`, API.md §8) starts with this instead:
 * a leaked one is recognisable as one, and the API refuses it unread.
 */
export const PROXY_SECRET_PREFIX = "prx_";

const HOUR_MS = 3_600_000;

/**
 * How long a token lasts when its issuer names no `expires_at`: 90 days.
 * Long enough that a token a server or CI holds is renewed four times a year,
 * not every week; short enough that one left in a shell's history, a CI log
 * or an agent's transcript stops working within the quarter. A token that
 * must never stop says `expires_at: null`, and is revoked when it is done.
 */
export const DEFAULT_TOKEN_LIFETIME_MS = 90 * 24 * HOUR_MS;

export interface TokenRecord {
	id: string;
	label: string;
	scopes: Grant[];
	/** The prefix and last four characters: enough to recognise it by. */
	mask: string;
	created_at: number;
	/** Who issued it: a token id, or `admin` for `ADMIN_TOKEN`. */
	created_by: string;
	last_used_at: number | null;
	expires_at: number | null;
	/**
	 * The projects it acts on, or `["*"]` for every one the deployment has.
	 * Absent on a token issued before tokens had any: it acts on the default.
	 */
	projects?: string[];
	/** The template it was issued from: a preset's name, or `custom` (API.md §3.2). */
	template: string;
	/**
	 * Whether the project's rollout limits and guardrail rollback hold what it
	 * changes of flags and experiments (API.md §5.45): unless it was issued
	 * with full access.
	 */
	limited: boolean;
}

/** Every project, as a token's `projects` name it. */
export const EVERY_PROJECT = "*";

export interface NewToken {
	id: string;
	hash: string;
	label: string;
	scopes: Grant[];
	mask: string;
	created_by: string;
	expires_at: number | null;
	projects: string[];
	template: string;
	limited: boolean;
}

/** Whether a token is a proxy secret: `capture:proxy`, which it holds alone (API.md §8). */
export const isProxySecret = (token: Pick<TokenRecord, "scopes">): boolean =>
	token.scopes.includes(PROXY_SCOPE);

/** What a revocation took: the token, and every token it issued, down the line. */
export interface Revoked {
	/** The revoked token's hash, so a cached copy can be dropped. */
	hash: string;
	/**
	 * The tokens it issued, and those they issued, revoked with it: each one's
	 * id and hash. Never a proxy secret, which outlives its issuer.
	 */
	minted: Array<{ id: string; hash: string }>;
}

/** Where tokens are kept: the Durable Object in a deployment, a Map in a test. */
export interface TokenStore {
	/**
	 * Keeps a new token; null where a token issued it (`created_by`) that is
	 * no longer there or has expired. Asked here, where a revocation lands at
	 * once, since a location's copy of a revoked token still answers for a
	 * minute (`auth.ts`): what it issued then, no revocation would take.
	 */
	issue(token: NewToken, now: number): Promise<TokenRecord | null>;
	list(): Promise<TokenRecord[]>;
	/**
	 * Revokes the token and every token it issued, down the line, but the proxy
	 * secrets among those; null if there was none.
	 */
	revoke(id: string): Promise<Revoked | null>;
	/** The token with this hash, if it exists and has not expired. */
	verify(hash: string, now: number): Promise<TokenRecord | null>;
	/**
	 * The token with this id, if it exists and has not expired: what the auth
	 * Worker asks of a token a person signed in with, which it keeps no copy of.
	 */
	find(id: string, now: number): Promise<TokenRecord | null>;
	/** Bytes this token's questions read in the hour starting at `hour`, epoch ms. */
	used(id: string, hour: number): Promise<number>;
	/** Adds bytes read to this token's hour. */
	charge(id: string, hour: number, bytes: number): Promise<void>;
}

/** The hour an instant falls in, as its start: what usage is kept by. */
export function hourOf(at: number): number {
	return Math.floor(at / HOUR_MS) * HOUR_MS;
}

/** A new token, or proxy secret with its own prefix: the prefix and 32 random bytes, base64url. */
export function newSecret(prefix: string = TOKEN_PREFIX): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return `${prefix}${base64url(bytes)}`;
}

/** Every issued token's id starts with this: what tells a token that issued another from `admin` or a person. */
const TOKEN_ID_PREFIX = "tok_";

export function newTokenId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(10));
	return `${TOKEN_ID_PREFIX}${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Its prefix, `prc_` or `prx_`, and its last four characters. */
export function maskOf(secret: string): string {
	return `${secret.slice(0, TOKEN_PREFIX.length)}…${secret.slice(-4)}`;
}

export async function hashOf(secret: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

interface TokenRow extends Record<string, SqlStorageValue> {
	id: string;
	hash: string;
	label: string;
	scopes: string;
	mask: string;
	created_at: number;
	created_by: string;
	last_used_at: number | null;
	expires_at: number | null;
	projects: string | null;
	template: string | null;
	limited: number | null;
}

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS tokens (
		id           TEXT PRIMARY KEY,
		hash         TEXT NOT NULL UNIQUE,
		label        TEXT NOT NULL,
		-- JSON array.
		scopes       TEXT NOT NULL,
		mask         TEXT NOT NULL,
		created_at   INTEGER NOT NULL,
		created_by   TEXT NOT NULL,
		last_used_at INTEGER,
		expires_at   INTEGER,
		-- JSON array of projects' ids, or ["*"]; NULL where issued before tokens had any.
		projects     TEXT,
		-- The template it was issued from, and 1 where the project's limits hold it
		-- (API.md §3.2, §5.45); NULL for both where issued before templates.
		template     TEXT,
		limited      INTEGER
	);
	-- Bytes read per token per hour, for the hourly budget. Two days kept.
	CREATE TABLE IF NOT EXISTS usage (
		token_id TEXT NOT NULL,
		hour     INTEGER NOT NULL,
		bytes    INTEGER NOT NULL,
		PRIMARY KEY (token_id, hour)
	);
`;

/** Added after the first deployments: `CREATE TABLE IF NOT EXISTS` does not add it to theirs. */
const PROJECTS_COLUMN = "ALTER TABLE tokens ADD COLUMN projects TEXT";
/** Added with templates (2026-10-08), the same way. */
const TEMPLATE_COLUMN = "ALTER TABLE tokens ADD COLUMN template TEXT";
const LIMITED_COLUMN = "ALTER TABLE tokens ADD COLUMN limited INTEGER";

/** A row's template and limits: as kept, or read from its scopes where it was issued before them. */
function accessOfRow(row: TokenRow): Access {
	return row.template === null
		? legacyAccessOf(JSON.parse(row.scopes) as string[])
		: { template: row.template, limited: row.limited !== 0 };
}

/** How long usage is kept: long enough to look back on, no longer. */
const USAGE_KEPT_MS = 48 * HOUR_MS;

function recordOf(row: TokenRow): TokenRecord {
	return {
		id: row.id,
		label: row.label,
		scopes: JSON.parse(row.scopes) as Grant[],
		mask: row.mask,
		created_at: row.created_at,
		created_by: row.created_by,
		last_used_at: row.last_used_at,
		expires_at: row.expires_at,
		...(row.projects === null ? {} : { projects: JSON.parse(row.projects) as string[] }),
		...accessOfRow(row),
	};
}

export class TokenDO extends DurableObject implements TokenStore {
	private ready = false;
	private held: SqlStorage | null = null;

	/** The object's SQL, held to Cloudflare's limits where its env sets `SQL_LIMITS_STRICT`. */
	private get sql(): SqlStorage {
		return (this.held ??= objectSql(this.ctx.storage.sql, this.env));
	}

	async issue(token: NewToken, now: number): Promise<TokenRecord | null> {
		this.ensureSchema();
		// The token that issues it, read with the write: revoked or expired, it issues nothing.
		if (token.created_by.startsWith(TOKEN_ID_PREFIX)) {
			const issuer = this.sql
				.exec<{ expires_at: number | null }>(
					"SELECT expires_at FROM tokens WHERE id = ?",
					token.created_by,
				)
				.toArray()[0];
			if (!issuer || (issuer.expires_at !== null && issuer.expires_at <= now)) return null;
		}
		this.sql.exec(
			`INSERT INTO tokens (id, hash, label, scopes, mask, created_at, created_by, expires_at, projects, template, limited)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			token.id,
			token.hash,
			token.label,
			JSON.stringify(token.scopes),
			token.mask,
			now,
			token.created_by,
			token.expires_at,
			JSON.stringify(token.projects),
			token.template,
			token.limited ? 1 : 0,
		);
		return {
			id: token.id,
			label: token.label,
			scopes: token.scopes,
			mask: token.mask,
			created_at: now,
			created_by: token.created_by,
			last_used_at: null,
			expires_at: token.expires_at,
			projects: token.projects,
			template: token.template,
			limited: token.limited,
		};
	}

	async list(): Promise<TokenRecord[]> {
		this.ensureSchema();
		return this.sql
			.exec<TokenRow>("SELECT * FROM tokens ORDER BY created_at, id")
			.toArray()
			.map(recordOf);
	}

	async revoke(id: string): Promise<Revoked | null> {
		this.ensureSchema();
		// The token, and each token issued by one already in the line, but a proxy secret, which
		// outlives its issuer: read, then deleted together.
		const line = `WITH RECURSIVE line(id) AS (
			SELECT id FROM tokens WHERE id = ?
			UNION SELECT tokens.id FROM tokens JOIN line ON tokens.created_by = line.id
				WHERE instr(tokens.scopes, '"${PROXY_SCOPE}"') = 0
		)`;
		const rows = this.sql
			.exec<{ id: string; hash: string }>(
				`${line} SELECT id, hash FROM tokens WHERE id IN (SELECT id FROM line)`,
				id,
			)
			.toArray();
		const own = rows.find((row) => row.id === id);
		if (!own) return null;
		this.sql.exec(`${line} DELETE FROM tokens WHERE id IN (SELECT id FROM line)`, id);
		return {
			hash: own.hash,
			minted: rows.filter((row) => row.id !== id).map((row) => ({ id: row.id, hash: row.hash })),
		};
	}

	async find(id: string, now: number): Promise<TokenRecord | null> {
		this.ensureSchema();
		const row = this.sql.exec<TokenRow>("SELECT * FROM tokens WHERE id = ?", id).toArray()[0];
		if (!row || (row.expires_at !== null && row.expires_at <= now)) return null;
		return recordOf(row);
	}

	async verify(hash: string, now: number): Promise<TokenRecord | null> {
		this.ensureSchema();
		const row = this.sql.exec<TokenRow>("SELECT * FROM tokens WHERE hash = ?", hash).toArray()[0];
		if (!row) return null;
		if (row.expires_at !== null && row.expires_at <= now) return null;
		if (row.last_used_at === null || now - row.last_used_at >= HOUR_MS) {
			this.sql.exec("UPDATE tokens SET last_used_at = ? WHERE id = ?", now, row.id);
			row.last_used_at = now;
		}
		return recordOf(row);
	}

	async used(id: string, hour: number): Promise<number> {
		this.ensureSchema();
		const row = this.sql
			.exec<{ bytes: number }>("SELECT bytes FROM usage WHERE token_id = ? AND hour = ?", id, hour)
			.toArray()[0];
		return row?.bytes ?? 0;
	}

	async charge(id: string, hour: number, bytes: number): Promise<void> {
		this.ensureSchema();
		this.sql.exec(
			`INSERT INTO usage (token_id, hour, bytes) VALUES (?, ?, ?)
			 ON CONFLICT (token_id, hour) DO UPDATE SET bytes = bytes + excluded.bytes`,
			id,
			hour,
			Math.max(0, Math.round(bytes)),
		);
		this.sql.exec("DELETE FROM usage WHERE hour < ?", hour - USAGE_KEPT_MS);
	}

	private ensureSchema(): void {
		if (this.ready) return;
		this.sql.exec(SCHEMA);
		const columns = this.sql.exec<{ name: string }>("PRAGMA table_info(tokens)").toArray();
		if (!columns.some((c) => c.name === "projects")) this.sql.exec(PROJECTS_COLUMN);
		if (!columns.some((c) => c.name === "template")) this.sql.exec(TEMPLATE_COLUMN);
		if (!columns.some((c) => c.name === "limited")) this.sql.exec(LIMITED_COLUMN);
		this.ready = true;
	}

	// Safe to run again where the runtime cannot tell a call arrived: reads,
	// and `verify`, whose only write is the hour's last use, the same again.
	static {
		retryable(this.prototype.list, this.prototype.find, this.prototype.verify, this.prototype.used);
	}
}

/** The deployment's one token object, as a `TokenStore`. */
export function objectTokenStore(namespace: DurableObjectNamespace<TokenDO>): TokenStore {
	const stub = () => namespace.getByName(TOKENS_OBJECT);
	return {
		issue: async (token, now) => (await stub().issue(token, now)) as TokenRecord | null,
		list: async () => (await stub().list()) as TokenRecord[],
		revoke: async (id) => (await stub().revoke(id)) as Revoked | null,
		verify: async (hash, now) => (await stub().verify(hash, now)) as TokenRecord | null,
		find: async (id, now) => (await stub().find(id, now)) as TokenRecord | null,
		used: async (id, hour) => (await stub().used(id, hour)) as number,
		charge: async (id, hour, bytes) => {
			await stub().charge(id, hour, bytes);
		},
	};
}

/** A `TokenStore` in memory, for tests that do not need workerd. */
export class MemoryTokenStore implements TokenStore {
	private readonly tokens = new Map<string, TokenRecord & { hash: string }>();
	private readonly usage = new Map<string, number>();

	async used(id: string, hour: number): Promise<number> {
		return this.usage.get(`${id}/${hour}`) ?? 0;
	}

	async charge(id: string, hour: number, bytes: number): Promise<void> {
		const key = `${id}/${hour}`;
		this.usage.set(key, (this.usage.get(key) ?? 0) + Math.max(0, Math.round(bytes)));
	}

	async issue(token: NewToken, now: number): Promise<TokenRecord | null> {
		if (token.created_by.startsWith(TOKEN_ID_PREFIX)) {
			const issuer = this.tokens.get(token.created_by);
			if (!issuer || (issuer.expires_at !== null && issuer.expires_at <= now)) return null;
		}
		const record = {
			id: token.id,
			label: token.label,
			scopes: token.scopes,
			mask: token.mask,
			created_at: now,
			created_by: token.created_by,
			last_used_at: null,
			expires_at: token.expires_at,
			projects: token.projects,
			template: token.template,
			limited: token.limited,
		};
		this.tokens.set(token.id, { ...record, hash: token.hash });
		return record;
	}

	async list(): Promise<TokenRecord[]> {
		return [...this.tokens.values()].map(withoutHash);
	}

	async revoke(id: string): Promise<Revoked | null> {
		const found = this.tokens.get(id);
		if (!found) return null;
		const line = new Set([id]);
		for (let grew = true; grew;) {
			grew = false;
			for (const token of this.tokens.values()) {
				if (line.has(token.created_by) && !line.has(token.id) && !isProxySecret(token)) {
					line.add(token.id);
					grew = true;
				}
			}
		}
		const minted = [...line]
			.filter((each) => each !== id)
			.map((each) => ({ id: each, hash: (this.tokens.get(each) as { hash: string }).hash }));
		for (const each of line) this.tokens.delete(each);
		return { hash: found.hash, minted };
	}

	async find(id: string, now: number): Promise<TokenRecord | null> {
		const token = this.tokens.get(id);
		if (!token || (token.expires_at !== null && token.expires_at <= now)) return null;
		return withoutHash(token);
	}

	async verify(hash: string, now: number): Promise<TokenRecord | null> {
		for (const token of this.tokens.values()) {
			if (token.hash !== hash) continue;
			if (token.expires_at !== null && token.expires_at <= now) return null;
			if (token.last_used_at === null || now - token.last_used_at >= HOUR_MS)
				token.last_used_at = now;
			return withoutHash(token);
		}
		return null;
	}
}

function withoutHash(token: TokenRecord & { hash: string }): TokenRecord {
	return {
		id: token.id,
		label: token.label,
		scopes: token.scopes,
		mask: token.mask,
		created_at: token.created_at,
		created_by: token.created_by,
		last_used_at: token.last_used_at,
		expires_at: token.expires_at,
		...(token.projects === undefined ? {} : { projects: token.projects }),
		template: token.template,
		limited: token.limited,
	};
}
