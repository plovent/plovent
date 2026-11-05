/**
 * The owner's way in: an account for the person who installed the
 * deployment, and a link that signs them in to it once.
 *
 * - `POST /api/auth/owner-link` makes the account, holding everything, with
 *   no password, and a link to `/welcome`, good for one sign-in within
 *   fifteen minutes. The install's done screen asks it with `ADMIN_TOKEN`
 *   when the person opens their dashboard. `ADMIN_TOKEN` makes nothing else
 *   here, and this only while no one can sign in by a password, a passkey
 *   or Access: the deployment's first account. A token with full access
 *   may make one at any time. Asked again for the same address, it gives a
 *   new link while the account is still unclaimed, so an install that asks
 *   twice still has one; never for an account someone has a way into.
 * - `POST /api/auth/sign-in/owner-link` spends the link's code: once, the
 *   first to ask, signed in. The code rides in the link's fragment, so no
 *   server, log or referrer sees it but this Worker's page.
 * - `POST /api/auth/password` gives a person signed in without one a
 *   password, as the welcome page asks them to, beside a passkey: a link
 *   signs in once, and they need a way back.
 * - `GET /api/auth/agents` says how many agents the person signed in has
 *   let act for them, by consenting at `/consent`, for the app's first steps
 *   to tick connecting one.
 * - `GET /api/auth/ways-in` says whether the person signed in has one, for
 *   the app to warn them while they don't.
 */

import type { AuthContext, BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import * as z from "zod";

import { ACCESS_PROVIDER } from "./access.ts";
import { keptProjects } from "./projects.ts";
import { appWritesOf, coveredBy, FULL, OFFLINE } from "./scopes.ts";
import { ADMIN_TOKEN_ID, signedInTokenOf, type TokenFound } from "./token-sign-in.ts";

/** How long a link signs in for. */
export const LINK_MS = 15 * 60_000;
const IDENTIFIER = "owner-link:";

const b64url = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");

/** What a code is kept by: its hash, so the table holds nothing that signs in. */
async function identifierOf(code: string) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
	return `${IDENTIFIER}${b64url(new Uint8Array(digest))}`;
}

/** Better Auth's adapter, as far as reading a person's ways in goes. */
interface Reader {
	adapter: {
		findMany<T>(input: {
			model: string;
			where: Array<{ field: string; value: string }>;
		}): Promise<T[]>;
		count(input: {
			model: string;
			where: Array<{ field: string; value: string }>;
		}): Promise<number>;
	};
}

/** A person's ways in of their own: a password, Access, passkeys. */
export async function waysIn({ adapter }: Reader, userId: string) {
	const accounts = await adapter.findMany<{ providerId: string }>({
		model: "account",
		where: [{ field: "userId", value: userId }],
	});
	const has = (provider: string) => accounts.some((account) => account.providerId === provider);
	const passkeys = await adapter.count({
		model: "passkey",
		where: [{ field: "userId", value: userId }],
	});
	return { password: has("credential"), access: has(ACCESS_PROVIDER), passkeys };
}

/** Where someone without a way in of their own is held until they add one. */
export const ADD_WAY_IN = "/account";

/**
 * Whether a person signed in has no way back in of their own yet: signed in
 * by the owner's link, with no password, passkey or Access added since. They
 * are held at `ADD_WAY_IN` until they add one, so a link that signs in once
 * never leaves an account no one can sign in to again. A person signed in as
 * an API token signs in again with the token.
 */
export async function withoutWayIn(
	context: Reader,
	user: { id: string; email: string },
): Promise<boolean> {
	if (signedInTokenOf(user.email) !== null) return false;
	const ways = await waysIn(context, user.id);
	return !ways.password && !ways.access && ways.passkeys === 0;
}

/** Whether a person, or anyone, has a way in of their own: a password, Access or a passkey. */
async function claimed({ adapter }: AuthContext, userId?: string): Promise<boolean> {
	const byUser = userId ? [{ field: "userId", value: userId }] : [];
	const ways = await adapter.count({
		model: "account",
		where: [
			...byUser,
			{ field: "providerId", operator: "in", value: ["credential", ACCESS_PROVIDER] },
		],
	});
	if (ways > 0) return true;
	return (await adapter.count({ model: "passkey", where: byUser })) > 0;
}

export function ownerLink(
	check: (token: string) => Promise<TokenFound | null>,
	/** This Worker's own origin, where the link goes. */
	origin: string,
): BetterAuthPlugin {
	return {
		id: "plovent-owner-link",
		endpoints: {
			createOwnerLink: createAuthEndpoint(
				"/owner-link",
				{
					method: "POST",
					body: z.object({
						token: z.string().min(1).max(512),
						email: z.string().email().max(254),
						name: z.string().min(1).max(200),
					}),
				},
				async (ctx) => {
					const found = await check(ctx.body.token);
					const full = found?.limited === false && found.scopes.includes("*");
					if (!found || !full) {
						throw new APIError("FORBIDDEN", {
							message: "Making the owner's account needs a token with full access.",
						});
					}
					if (found.id === ADMIN_TOKEN_ID && (await claimed(ctx.context))) {
						throw new APIError("FORBIDDEN", {
							message:
								"ADMIN_TOKEN makes only the deployment's first account, and someone can sign in already. Issue yourself a token with it (POST /v0/tokens) and use that.",
						});
					}
					const email = ctx.body.email.toLowerCase();
					if (signedInTokenOf(email) !== null) {
						throw new APIError("BAD_REQUEST", {
							message: "That address is kept for people signed in as API tokens.",
						});
					}
					const adapter = ctx.context.internalAdapter;
					const known = await adapter.findUserByEmail(email);
					if (known && (await claimed(ctx.context, known.user.id))) {
						throw new APIError("CONFLICT", {
							message: "There is already an account with that email, and it has a way in.",
						});
					}
					const fields = {
						name: ctx.body.name,
						// Everything the token holds, the app's own writes among it, full access with
						// it, and a refresh token.
						scopes: [...coveredBy(found.scopes), ...appWritesOf(found.scopes), FULL, OFFLINE].join(
							" ",
						),
						...(found.projects ? { projects: keptProjects(found.projects) } : {}),
					};
					const user = known
						? await adapter.updateUser(known.user.id, fields)
						: await adapter.createUser(
								{ email, emailVerified: true, ...fields },
								{ method: "owner" },
							);
					const code = b64url(crypto.getRandomValues(new Uint8Array(32)));
					const expires = new Date(Date.now() + LINK_MS);
					await adapter.createVerificationValue({
						identifier: await identifierOf(code),
						value: user.id,
						expiresAt: expires,
					});
					return ctx.json({
						url: `${origin}/welcome#${code}`,
						expires_at: expires.toISOString(),
						user: { id: user.id, email: user.email, name: user.name },
					});
				},
			),
			signInOwnerLink: createAuthEndpoint(
				"/sign-in/owner-link",
				{ method: "POST", body: z.object({ code: z.string().min(16).max(128) }) },
				async (ctx) => {
					const spent = await ctx.context.internalAdapter.consumeVerificationValue(
						await identifierOf(ctx.body.code),
					);
					const user = spent ? await ctx.context.internalAdapter.findUserById(spent.value) : null;
					if (!user) {
						throw new APIError("UNAUTHORIZED", {
							message: "This link has been used, or has expired.",
						});
					}
					const session = await ctx.context.internalAdapter.createSession(user.id);
					await setSessionCookie(ctx, { session, user });
					return ctx.json({ user: { id: user.id, name: user.name } });
				},
			),
			ownAgents: createAuthEndpoint("/agents", { method: "GET" }, async (ctx) => {
				const session = await getSessionFromCtx(ctx);
				if (!session) throw new APIError("UNAUTHORIZED", { message: "Sign in first." });
				const connected = await ctx.context.adapter.count({
					model: "oauthConsent",
					where: [{ field: "userId", value: session.user.id }],
				});
				return ctx.json({ connected });
			}),
			ownWaysIn: createAuthEndpoint("/ways-in", { method: "GET" }, async (ctx) => {
				const session = await getSessionFromCtx(ctx);
				if (!session) throw new APIError("UNAUTHORIZED", { message: "Sign in first." });
				// A token's person signs in again with the token.
				if (signedInTokenOf(session.user.email) !== null) return ctx.json({ none: false });
				const ways = await waysIn(ctx.context, session.user.id);
				return ctx.json({ ...ways, none: !ways.password && !ways.access && ways.passkeys === 0 });
			}),
			setOwnPassword: createAuthEndpoint(
				"/password",
				{ method: "POST", body: z.object({ password: z.string().min(12).max(256) }) },
				async (ctx) => {
					const session = await getSessionFromCtx(ctx);
					if (!session) throw new APIError("UNAUTHORIZED", { message: "Sign in first." });
					const accounts = await ctx.context.internalAdapter.findAccounts(session.user.id);
					if (accounts.some((account) => account.providerId === "credential")) {
						throw new APIError("CONFLICT", { message: "You have a password already." });
					}
					// People signed in as a token are the token's, and sign in only as it.
					if (signedInTokenOf(session.user.email) !== null) {
						throw new APIError("FORBIDDEN", {
							message: "Signed in as an API token, you sign in with the token.",
						});
					}
					await ctx.context.internalAdapter.linkAccount({
						userId: session.user.id,
						providerId: "credential",
						accountId: session.user.id,
						password: await ctx.context.password.hash(ctx.body.password),
					});
					return ctx.json({ ok: true });
				},
			),
		},
	};
}
