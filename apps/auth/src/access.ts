/**
 * Cloudflare Access, for the people it lets in, decides who they are and
 * what they may do (API.md §9):
 * - Their scopes follow the IdP groups Access passes on: `ACCESS_SCOPES` for
 *   everyone it lets in, and `ACCESS_GROUP_SCOPES` per group. They are set
 *   again each time Access vouches for the person, at sign-in and at refresh.
 * - Every refresh asks Access again, with Access's own refresh token. Access
 *   checks the person against its policy before it answers, so someone its
 *   policy no longer lets in loses access within the hour a token lasts.
 * - Access is authoritative for anyone it lets in: an account that signs in
 *   through it takes its scopes from Access from then on.
 * - Their projects, in a deployment of several (API.md §3.2), follow IdP
 *   groups the same way: `ACCESS_PROJECTS` for everyone it lets in, and
 *   `ACCESS_GROUP_PROJECTS` per group; set at sign-in and at every refresh.
 * - They sign in through Access, and only through it, while it is set up
 *   (`accessConfigured`): a password or a passkey the account has signs it
 *   in no more, none is added, and no sign-in link is emailed it. Only the
 *   link `ADMIN_TOKEN` makes still lets one in, once: the break-glass, for
 *   an Access that is broken, as turning Access off in the Worker's config
 *   is. Either is whoever runs the deployment's to do.
 * - Their sessions last `ACCESS_SESSION_MS` from sign-in, twelve hours, and
 *   are never kept longer by their use, as other accounts' are: then they go
 *   back through Access, which is where a removal takes effect. Someone
 *   Access lets in no more keeps a session they have until then, and their
 *   assistants what they were granted until its next refresh asks Access.
 */

import { getCurrentAuthContext, tryGetCurrentAuthEndpointContext } from "@better-auth/core/context";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { decodeJwt } from "jose";
import type { Env } from "./env.ts";
import { keptProjects, PROJECT } from "./projects.ts";
import { CAP_SCOPES, EVERYTHING, NAMEABLE, OFFLINE, oauthScopes, parseScopes } from "./scopes.ts";

export const ACCESS_PROVIDER = "cloudflare-access";

/** Whether Cloudflare Access is set up as a way in. */
export const accessConfigured = (env: Env): boolean =>
	Boolean(env.ACCESS_DISCOVERY_URL && env.ACCESS_CLIENT_ID && env.ACCESS_CLIENT_SECRET);

/** `ACCESS_GROUP_SCOPES`: each group's scopes, from `{"group": "scope scope"}`. */
export function groupScopes(env: Pick<Env, "ACCESS_GROUP_SCOPES">): Map<string, string[]> {
	const out = new Map<string, string[]>();
	if (!env.ACCESS_GROUP_SCOPES) return out;
	const wrong = (why: string) =>
		new Error(`ACCESS_GROUP_SCOPES ${why}. Give it as {"group": "query:read event:read", ...}`);
	let parsed: unknown;
	try {
		parsed = JSON.parse(env.ACCESS_GROUP_SCOPES);
	} catch {
		throw wrong("is not JSON");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		throw wrong("is not an object");
	for (const [group, scopes] of Object.entries(parsed)) {
		const listed =
			typeof scopes === "string"
				? parseScopes(scopes)
				: Array.isArray(scopes) && scopes.every((s) => typeof s === "string")
					? (scopes as string[])
					: null;
		if (!listed) throw wrong(`gives "${group}" something other than scopes`);
		// A preset gives the reads it covers: `analyst`, the four OAuth offers.
		const { scopes: covered, unknown } = oauthScopes(listed);
		if (unknown.length > 0)
			throw wrong(`gives "${group}" ${unknown.join(", ")}, not among ${NAMEABLE}`);
		out.set(group, covered);
	}
	return out;
}

/**
 * A group as Access names it: a name, or for some IdPs an object with a name
 * and an id. Either may be what `ACCESS_GROUP_SCOPES` names it by.
 */
const namesOf = (group: unknown): string[] =>
	typeof group === "string"
		? [group]
		: group && typeof group === "object"
			? [(group as { name?: unknown }).name, (group as { id?: unknown }).id].filter(
					(n): n is string => typeof n === "string",
				)
			: [];

/**
 * What someone Access lets in may grant, space-separated: `ACCESS_SCOPES`,
 * their groups' scopes, and `offline_access`, since every refresh asks Access
 * again.
 */
export function accessScopes(env: Env, groups: unknown): string {
	const byGroup = groupScopes(env);
	const theirs = (Array.isArray(groups) ? groups : []).flatMap(namesOf);
	const granted = new Set([
		...oauthScopes(parseScopes(env.ACCESS_SCOPES ?? "query:read")).scopes,
		...theirs.flatMap((group) => byGroup.get(group) ?? []),
		OFFLINE,
	]);
	// Everything, marked so (`capOf`), only where `ACCESS_SCOPES` or a group of theirs names it:
	// never for what their groups come to together.
	return [
		...CAP_SCOPES.filter((scope) => granted.has(scope)),
		...(granted.has(EVERYTHING) ? [EVERYTHING] : []),
	].join(" ");
}

interface StoredAccount {
	id: string;
	userId: string;
	providerId: string;
	accountId: string;
	idToken?: string | null;
	refreshToken?: string | null;
	refreshTokenExpiresAt?: Date | null;
	updatedAt: Date | string;
}

type Context = Awaited<ReturnType<typeof getCurrentAuthContext>>;

/**
 * Access has just vouched for someone at sign-in, and Better Auth stored its
 * tokens: their scopes, from the groups its ID token names. The token was
 * verified against Access's keys before it was stored.
 */
export async function onAccessSignIn(env: Env, account: StoredAccount | null, ctx: Context | null) {
	if (!ctx || ctx.path !== "/callback/:id" || account?.providerId !== ACCESS_PROVIDER) return;
	const { groups } = account.idToken ? decodeJwt(account.idToken) : { groups: undefined };
	await ctx.context.internalAdapter.updateUser(account.userId, {
		scopes: accessScopes(env, groups),
		projects: accessProjects(env, groups),
	});
}

/** Project ids, space-separated or listed, each checked: `what` names where they came from. */
function projectList(value: unknown, what: string): string[] {
	const listed =
		typeof value === "string"
			? value.split(/\s+/).filter(Boolean)
			: Array.isArray(value) && value.every((id) => typeof id === "string")
				? (value as string[])
				: null;
	if (!listed) throw new Error(`${what} gives something other than projects' ids`);
	const wrong = listed.filter((id) => !PROJECT.test(id));
	if (wrong.length > 0)
		throw new Error(`${what} gives ${wrong.join(", ")}, which no project is called`);
	return listed;
}

/** `ACCESS_GROUP_PROJECTS`: each group's projects, from `{"group": "site-a site-b"}`. */
export function groupProjects(env: Pick<Env, "ACCESS_GROUP_PROJECTS">): Map<string, string[]> {
	const out = new Map<string, string[]>();
	if (!env.ACCESS_GROUP_PROJECTS) return out;
	const hint = 'Give it as {"group": "site-a site-b", ...}';
	let parsed: unknown;
	try {
		parsed = JSON.parse(env.ACCESS_GROUP_PROJECTS);
	} catch {
		throw new Error(`ACCESS_GROUP_PROJECTS is not JSON. ${hint}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		throw new Error(`ACCESS_GROUP_PROJECTS is not an object. ${hint}`);
	for (const [group, projects] of Object.entries(parsed))
		out.set(group, projectList(projects, `ACCESS_GROUP_PROJECTS's "${group}"`));
	return out;
}

/**
 * What someone Access lets in acts on, space-separated: `ACCESS_PROJECTS`,
 * then their groups' projects. With neither set, null: the deployment's
 * default project alone, as a token the API issues without naming any.
 * With groups given projects and `ACCESS_PROJECTS` unset, their groups'
 * alone, which may be none.
 */
export function accessProjects(env: Env, groups: unknown): string | null {
	const byGroup = groupProjects(env);
	if (env.ACCESS_PROJECTS === undefined && byGroup.size === 0) return null;
	const everyone =
		env.ACCESS_PROJECTS === undefined ? [] : projectList(env.ACCESS_PROJECTS, "ACCESS_PROJECTS");
	const theirs = (Array.isArray(groups) ? groups : [])
		.flatMap(namesOf)
		.flatMap((group) => byGroup.get(group) ?? []);
	return keptProjects([...everyone, ...theirs]);
}

const refused = (why: string) =>
	new APIError("BAD_REQUEST", {
		error: "invalid_grant",
		error_description: `${why}: sign in again`,
	});
const unavailable = (why: string) =>
	new APIError("SERVICE_UNAVAILABLE", {
		error: "temporarily_unavailable",
		error_description: `${why}: try again shortly`,
	});

/**
 * Before a refresh is honoured, for someone Access let in: ask Access again,
 * with its refresh token, and take their scopes from the groups it names now.
 * Thrown, the refresh fails before its refresh token is spent, so a client
 * can try again once Access answers.
 */
export async function recheckAccess(env: Env, userId: string): Promise<void> {
	const { context } = await getCurrentAuthContext();
	const find = async () =>
		(await context.internalAdapter.findAccounts(userId)).find(
			(a) => a.providerId === ACCESS_PROVIDER,
		) as StoredAccount | undefined;
	const account = await find();
	// Someone Access never let in: their scopes are their own.
	if (!account) return;
	if (!accessConfigured(env)) throw refused("Cloudflare Access is no longer set up here");
	if (!account.refreshToken)
		throw refused(
			"Cloudflare Access gave no refresh token when this person signed in (its application needs refresh tokens on)",
		);
	const provider = context.socialProviders.find((p) => p.id === ACCESS_PROVIDER);
	if (!provider?.refreshAccessToken) throw unavailable("Cloudflare Access could not be reached");
	let tokens: Awaited<ReturnType<NonNullable<typeof provider.refreshAccessToken>>>;
	try {
		tokens = await provider.refreshAccessToken(account.refreshToken);
	} catch (error) {
		const status = (error as { status?: number }).status ?? 0;
		if (status < 400 || status >= 500) throw unavailable("Cloudflare Access could not be reached");
		// Another refresh of this person's may have just spent the same token of
		// Access's, and kept the one Access gave back: then Access has been asked.
		if ((await find())?.refreshToken !== account.refreshToken) return;
		throw refused("Cloudflare Access no longer lets this person in");
	}
	// Kept at once: Access has spent the token it was given, whatever happens next.
	await context.internalAdapter.updateAccount(account.id, {
		accessToken: tokens.accessToken,
		refreshToken: tokens.refreshToken ?? account.refreshToken,
		accessTokenExpiresAt: tokens.accessTokenExpiresAt,
		refreshTokenExpiresAt: tokens.refreshTokenExpiresAt ?? account.refreshTokenExpiresAt,
		...(tokens.idToken ? { idToken: tokens.idToken } : {}),
	});
	const info = await provider.getUserInfo({ accessToken: tokens.accessToken }).catch(() => null);
	if (!info) throw unavailable("Cloudflare Access did not say who this is");
	const claims = (info.data ?? {}) as { sub?: unknown; groups?: unknown };
	if (String(claims.sub ?? info.user.id) !== account.accountId)
		throw refused("Cloudflare Access answered for someone else");
	await context.internalAdapter.updateUser(userId, {
		scopes: accessScopes(env, claims.groups),
		projects: accessProjects(env, claims.groups),
	});
}

/**
 * How long a session of an account Access let in lasts, from its sign-in:
 * twelve hours, and never longer for being used, as other accounts'
 * sessions are (seven days from their last day of use). Then the person
 * goes back through Access.
 */
export const ACCESS_SESSION_MS = 12 * 60 * 60_000;

/** What someone Access let in is told of any other way in. */
export const THROUGH_ACCESS = "Let in by Cloudflare Access, you sign in through Access.";

/** Whether Access let an account in: it holds Access's link. */
const linked = async (context: Context["context"], userId: string): Promise<boolean> =>
	(await context.internalAdapter.findAccounts(userId)).some(
		(account) => account.providerId === ACCESS_PROVIDER,
	);

/**
 * A session about to be made, where Access is set up. For an account Access
 * let in: only by Access's own sign-in, or by a link that signs in once
 * (`/sign-in/owner-link`: `ADMIN_TOKEN`'s recovery link, the break-glass),
 * and to last `ACCESS_SESSION_MS`. A password or a passkey it has, from
 * before Access first let it in, signs it in no more: refused here, once
 * the password or the passkey has been checked. An account Access never let
 * in is left as it is.
 */
export async function onSessionMade(
	env: Env,
	session: { userId: string; createdAt?: Date | string },
	ctx: Context | null,
) {
	if (!ctx || !accessConfigured(env)) return;
	if (ctx.path !== "/callback/:id" || ctx.params?.id !== ACCESS_PROVIDER) {
		if (!(await linked(ctx.context, session.userId))) return;
		if (ctx.path !== "/sign-in/owner-link") {
			throw new APIError("FORBIDDEN", { message: THROUGH_ACCESS });
		}
	}
	const began = new Date(session.createdAt ?? Date.now()).getTime();
	return { data: { expiresAt: new Date(began + ACCESS_SESSION_MS) } };
}

/**
 * A session about to be kept longer for being used, as Better Auth keeps
 * one (`get-session`, the session it read in the request's context). One
 * made to end at its cap ends then, however it is used. One of an account
 * Access let in that was made without the cap, before its account was
 * Access's or before this rule, ends at its cap from here on: at once,
 * where that is past. Any other is kept as ever.
 */
export async function onSessionKept(
	env: Env,
	change: { expiresAt?: Date | string },
	ctx: Context | null,
) {
	const kept = ctx?.context.session?.session;
	if (!ctx || !kept || change.expiresAt === undefined) return;
	const cap = new Date(kept.createdAt).getTime() + ACCESS_SESSION_MS;
	const ends = new Date(kept.expiresAt).getTime();
	if (ends > cap && !(accessConfigured(env) && (await linked(ctx.context, kept.userId)))) return;
	return { data: { expiresAt: new Date(Math.min(ends, cap)) } };
}

/** The routes that give an account a way in of its own: a passkey registered, a password changed. */
const OWN_WAYS_IN = new Set([
	"/passkey/generate-register-options",
	"/passkey/verify-registration",
	"/change-password",
]);

/**
 * No way in of its own for an account Access let in, where Access is set
 * up: no passkey is registered, and no password changed (none is set or
 * replaced either, nor a sign-in link emailed: `owner-link.ts`). It would
 * sign them in where Access no longer does.
 *
 * And a session that ends at its cap is never due to be kept on. Better
 * Auth keeps a session on once `updateAge` has passed since it last was,
 * which it reckons back from the session's end (`get-session`): by that a
 * capped one, ending sooner than it expects, would be due at every read,
 * and each read would write its row, to no end (`onSessionKept` holds its
 * end whatever is written). So `updateAge`, read for the session the
 * request has just read, is as long as a session lasts where that one is
 * capped: not due before it ends. For any other it is as configured.
 */
export function throughAccessOnly(): BetterAuthPlugin {
	return {
		id: "plovent-through-access-only",
		init(context) {
			const { updateAge, expiresIn } = context.sessionConfig;
			return {
				context: {
					sessionConfig: {
						...context.sessionConfig,
						get updateAge() {
							const read = tryGetCurrentAuthEndpointContext()?.context.session?.session;
							if (!read) return updateAge;
							const cap = new Date(read.createdAt).getTime() + ACCESS_SESSION_MS;
							return new Date(read.expiresAt).getTime() <= cap ? expiresIn : updateAge;
						},
					},
				},
			};
		},
		hooks: {
			before: [
				{
					matcher: (ctx) => OWN_WAYS_IN.has(ctx.path ?? ""),
					handler: createAuthMiddleware(async (ctx) => {
						const session = await getSessionFromCtx(ctx);
						if (session && (await linked(ctx.context, session.user.id))) {
							throw new APIError("FORBIDDEN", { message: THROUGH_ACCESS });
						}
					}),
				},
			],
		},
	};
}
