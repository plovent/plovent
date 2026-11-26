/**
 * Who is asking, and whether they may.
 *
 * Two kinds of token. `ADMIN_TOKEN` is a secret: every scope, the first token
 * a deployment has, and the one that issues the rest. It is the deployment's
 * break-glass credential (API.md §3.2): it never expires and reaches
 * everything, so it issues scoped tokens and is otherwise kept put away.
 * Issued tokens start `prc_` and live, hashed, in the token object
 * (`tokens.ts`). A proxy secret (`prx_`, `capture:proxy`) lives there too,
 * but is no token here: the API refuses it, and capture alone reads it
 * (`verifyProxySecret`).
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
import { type Grant, grants, legacyAccessOf, PROXY_SCOPE, type Scope } from "./scopes.ts";
import {
	EVERY_PROJECT,
	hashOf,
	PROXY_SECRET_PREFIX,
	TOKEN_PREFIX,
	type TokenRecord,
	type TokenStore,
} from "./tokens.ts";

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
	/**
	 * A person in the app managing their project's proxy secrets (API.md §8),
	 * through the token the auth Worker makes them for it: it lists, issues
	 * and revokes proxy secrets, and asks nothing else, whatever its scopes.
	 */
	proxySecretsOnly?: boolean;
	/**
	 * The API token a person signed in to the app as (API.md §9), by its id,
	 * as the auth Worker's token for the app's changes and for approvals
	 * says: the person is that token's holder, so whoever it stands for, they
	 * stand for, and a request the token asked is not theirs to decide
	 * (§5.45, `approver_must_differ`). Absent for anyone signed in another way.
	 */
	signedInAs?: string;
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

const PROXY_SECRET_REFUSED =
	"this is a proxy secret: it lets a site's own proxy pass on its visitors' addresses with capture (`x-plovent-proxy`), and authorizes no API call";

export async function authenticate(request: Request, options: AuthOptions): Promise<Caller> {
	const header = request.headers.get("authorization") ?? "";
	const given = header.slice(0, 7).toLowerCase() === "bearer " ? header.slice(7).trim() : "";
	if (given === "") throw unauthorized(ASK);
	if (authorized(request, options.adminToken)) return ADMIN;
	if (given.startsWith(PROXY_SECRET_PREFIX)) throw unauthorized(PROXY_SECRET_REFUSED);
	if (!given.startsWith(TOKEN_PREFIX) || !options.store)
		throw unauthorized("this token is not one this deployment issued");

	const record = await verified(await hashOf(given), options.store, options.cache, options.now);
	if (!record)
		throw unauthorized(
			"this token is not one this deployment issued, or it was revoked or has expired",
		);
	// Never a proxy secret's, whatever its prefix: it holds no API scope.
	if (record.scopes.includes(PROXY_SCOPE)) throw unauthorized(PROXY_SECRET_REFUSED);
	return callerOf(record);
}

/** A token's record by its hash: this location's copy, kept a minute, else the object's. */
async function verified(
	hash: string,
	store: TokenStore,
	cache: Cache | undefined,
	now: number,
): Promise<TokenRecord | null> {
	const cached = await readCached(cache, hash);
	if (cached && (cached.expires_at === null || cached.expires_at > now)) return cached;
	const record = await store.verify(hash, now);
	if (record) await writeCached(cache, hash, record);
	return record;
}

/** What a live proxy secret is: its id and label, and the one project it is for. */
export interface ProxySecret {
	id: string;
	label: string;
	project: string;
}

/**
 * The proxy secret `x-plovent-proxy` carried (API.md §5.46), where it is a
 * live one: issued with `capture:proxy` alone, for one project, and neither
 * revoked nor expired. Null for anything else. Kept as tokens are, a minute
 * in the location's cache; and one refused is remembered as refused there
 * for a minute too, so a proxy sending a wrong secret with every visitor's
 * request does not ask the one token object each time. A random secret
 * never becomes valid later, so remembering a refusal turns nothing away
 * that would have passed. Throws where the object could not be asked.
 */
export async function verifyProxySecret(
	secret: string,
	options: { store?: TokenStore | undefined; cache?: Cache | undefined; now: number },
): Promise<ProxySecret | null> {
	if (!options.store || !PROXY_SECRET.test(secret)) return null;
	const hash = await hashOf(secret);
	if (await refusedHere(options.cache, hash)) return null;
	const record = await verified(hash, options.store, options.cache, options.now);
	const project = record?.projects?.length === 1 ? record.projects[0] : undefined;
	if (
		!record ||
		record.scopes.length !== 1 ||
		record.scopes[0] !== PROXY_SCOPE ||
		project === undefined ||
		project === EVERY_PROJECT
	) {
		await refuseHere(options.cache, hash);
		return null;
	}
	return { id: record.id, label: record.label, project };
}

/** A proxy secret as `newSecret` makes one: its prefix and 32 bytes, base64url. */
const PROXY_SECRET = new RegExp(`^${PROXY_SECRET_PREFIX}[A-Za-z0-9_-]{43}$`);

function refusedKey(hash: string): Request {
	return new Request(`https://tokens.plovent.invalid/refused/${hash}`);
}

async function refusedHere(cache: Cache | undefined, hash: string): Promise<boolean> {
	if (!cache) return false;
	try {
		return (await cache.match(refusedKey(hash))) !== undefined;
	} catch {
		return false;
	}
}

async function refuseHere(cache: Cache | undefined, hash: string): Promise<void> {
	await cache
		?.put(
			refusedKey(hash),
			new Response("refused", { headers: { "cache-control": `max-age=${TOKEN_CACHE_SECONDS}` } }),
		)
		.catch(() => undefined);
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
