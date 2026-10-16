/**
 * Who is asking, and whether they may.
 *
 * Two kinds of token. `ADMIN_TOKEN` is a secret: every scope, the first token
 * a deployment has, and the one that issues the rest. It is the deployment's
 * break-glass credential (API.md §3.2): it never expires and reaches
 * everything, so it issues scoped tokens and is otherwise kept put away.
 * Issued tokens start `prc_` and live, hashed, in the token object
 * (`tokens.ts`).
 *
 * A token is read from the `Authorization` header and nowhere else. PostHog
 * also takes one from the body or the query string, which is where tokens end
 * up in logs.
 *
 * ## A minute of cache
 *
 * Asking the one object on every request would put a round trip to wherever
 * it lives in front of every answer. So a verified token is kept in the
 * location's cache for a minute, keyed by its hash, and a revoked one can
 * therefore still work for up to a minute elsewhere. Revoking drops the copy
 * in the location that revoked it. Nothing is cached for a token that failed.
 */

import { authorized } from "@plovent/query";
import { missingScope, unauthorized } from "./errors.ts";
import { type Grant, grants, legacyAccessOf, type Scope } from "./scopes.ts";
import { hashOf, TOKEN_PREFIX, type TokenRecord, type TokenStore } from "./tokens.ts";

export interface Caller {
	/** The token's id, or `admin` for `ADMIN_TOKEN`. */
	id: string;
	label: string;
	scopes: readonly Grant[];
	/**
	 * The projects it acts on, or `["*"]` for every one (`projects.ts`).
	 * Absent for a token issued before tokens had any: the default project.
	 */
	projects?: readonly string[];
	/**
	 * The template its credential was issued from (API.md §3.2): a preset's
	 * name, `custom`, or for an OAuth grant `agent` or `full_access`.
	 */
	template?: string;
	/**
	 * Whether the project's rollout limits and guardrail rollback hold what it
	 * changes of flags and experiments, and it may neither approve change
	 * requests nor change those limits (API.md §5.45). Every credential the
	 * deployment issues says; absent only where code makes a caller itself,
	 * as `ADMIN_TOKEN` is, which has full access.
	 */
	limited?: boolean;
	/**
	 * When its token expires, epoch ms: a token it issues may last no longer.
	 * Absent or null for one that never does, as `ADMIN_TOKEN` never does.
	 */
	expires_at?: number | null;
}

export const ADMIN: Caller = {
	id: "admin",
	label: "ADMIN_TOKEN",
	scopes: ["*"],
	projects: ["*"],
	template: "admin",
	limited: false,
};

/** Whether the project's limits hold this caller (API.md §5.45). */
export const isLimited = (caller: Caller): boolean => caller.limited === true;

export const TOKEN_CACHE_SECONDS = 60;

export interface AuthOptions {
	adminToken: string;
	store?: TokenStore;
	/** The location's cache, for verified tokens. */
	cache?: Cache;
	now: number;
}

const ASK = "send `Authorization: Bearer <token>`: `ADMIN_TOKEN`, or one it issued";

export async function authenticate(request: Request, options: AuthOptions): Promise<Caller> {
	const header = request.headers.get("authorization") ?? "";
	const given = header.slice(0, 7).toLowerCase() === "bearer " ? header.slice(7).trim() : "";
	if (given === "") throw unauthorized(ASK);
	if (authorized(request, options.adminToken)) return ADMIN;
	if (!given.startsWith(TOKEN_PREFIX) || !options.store)
		throw unauthorized("this token is not one this deployment issued");

	const hash = await hashOf(given);
	const cached = await readCached(options.cache, hash);
	if (cached && (cached.expires_at === null || cached.expires_at > options.now))
		return callerOf(cached);
	const record = await options.store.verify(hash, options.now);
	if (!record)
		throw unauthorized(
			"this token is not one this deployment issued, or it was revoked or has expired",
		);
	await writeCached(options.cache, hash, record);
	return callerOf(record);
}

/** Refuses a caller without `scope`. */
export function need(caller: Caller, scope: Scope): void {
	if (!grants(caller.scopes, scope)) throw missingScope(scope);
}

/** Drops this location's copy of a token, when it is revoked here. */
export async function forgetCached(cache: Cache | undefined, hash: string): Promise<void> {
	await cache?.delete(cacheKey(hash)).catch(() => false);
}

function callerOf(record: TokenRecord): Caller {
	return {
		id: record.id,
		label: record.label,
		scopes: record.scopes,
		...(record.projects === undefined ? {} : { projects: record.projects }),
		expires_at: record.expires_at,
		// A copy cached before templates reads as its scopes say: limited unless `*`.
		...(typeof record.template === "string"
			? { template: record.template, limited: record.limited }
			: legacyAccessOf(record.scopes)),
	};
}

function cacheKey(hash: string): Request {
	return new Request(`https://tokens.plovent.invalid/${hash}`);
}

async function readCached(cache: Cache | undefined, hash: string): Promise<TokenRecord | null> {
	if (!cache) return null;
	try {
		const hit = await cache.match(cacheKey(hash));
		return hit ? ((await hit.json()) as TokenRecord) : null;
	} catch {
		return null;
	}
}

async function writeCached(
	cache: Cache | undefined,
	hash: string,
	record: TokenRecord,
): Promise<void> {
	if (!cache) return;
	const response = new Response(JSON.stringify(record), {
		headers: {
			"content-type": "application/json",
			"cache-control": `max-age=${TOKEN_CACHE_SECONDS}`,
		},
	});
	await cache.put(cacheKey(hash), response).catch(() => undefined);
}
