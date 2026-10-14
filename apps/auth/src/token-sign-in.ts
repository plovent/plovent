/**
 * Two ways in that Better Auth does not have, as one plugin.
 *
 * - **Signing in with an API token.** A person holding a plovent API
 *   token can authorize an MCP client with it instead of an account: they
 *   are signed in as that token, and may grant no more than it holds
 *   (`coveredBy`), and no `offline_access`, so a grant made this way lasts no
 *   longer than an hour's access token. The token itself is checked by the
 *   deployment's API and never stored.
 * - **Accounts, made by an admin.** Sign-up is closed: whoever holds a token
 *   that may manage tokens (`token:write`) makes an account, with an email,
 *   a password, the most it may grant, and the projects it acts on: the
 *   one the token acts on naming none, as a token the API issues does,
 *   unless it names some within the token's reach.
 *
 * Signed in as a token, a person acts on the token's projects, as the token
 * would (API.md §3.2).
 *
 * A sign-in that creates a session also carries on any authorization the
 * person was in the middle of: the MCP plugin sees the session appear.
 */

import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import * as z from "zod";
import { describeProjects, keptProjects, PROJECT, within } from "./projects.ts";
import { coveredBy, FULL, NAMEABLE, OFFLINE, oauthScopes } from "./scopes.ts";

/** What the API says of a token: its id, its label, its grants and its projects. Null if it is not one. */
export interface TokenFound {
	id: string;
	label: string;
	scopes: string[];
	/** The projects it acts on, `["*"]` for every one. */
	projects?: string[];
	/** The project a request with it acts on, naming none: the default, if it reaches it, else its first. */
	project?: string;
	/**
	 * Whether the project's limits hold it (API.md §3.2): limited unless the
	 * API says otherwise, so a token without full access never gives it.
	 */
	limited?: boolean;
}

export function tokenSignIn(
	check: (token: string) => Promise<TokenFound | null>,
): BetterAuthPlugin {
	return {
		id: "plovent-token-sign-in",
		endpoints: {
			signInApiToken: createAuthEndpoint(
				"/sign-in/api-token",
				{
					method: "POST",
					body: z.object({
						token: z.string().min(1).max(512),
						oauth_query: z.string().optional(),
					}),
				},
				async (ctx) => {
					const found = await check(ctx.body.token);
					if (!found) {
						throw new APIError("UNAUTHORIZED", {
							message: "That is not a token this deployment issued, or it was revoked.",
						});
					}
					// Full access to grant only where the token has it: never more than it holds.
					const scopes = [...coveredBy(found.scopes), ...(found.limited === false ? [FULL] : [])];
					if (scopes.length === 0) {
						throw new APIError("FORBIDDEN", { message: "That token may not read anything." });
					}
					const adapter = ctx.context.internalAdapter;
					// One person per token, found again by it: the token's id, never the token.
					const email = `token-${found.id.toLowerCase()}@tokens.invalid`;
					const known = await adapter.findUserByEmail(email);
					const fields = {
						name: `API token “${found.label}”`,
						scopes: scopes.join(" "),
						...(found.projects ? { projects: keptProjects(found.projects) } : {}),
					};
					const user = known
						? await adapter.updateUser(known.user.id, fields)
						: await adapter.createUser(
								{ email, emailVerified: true, ...fields },
								{ method: "api-token" },
							);
					const session = await adapter.createSession(user.id);
					await setSessionCookie(ctx, { session, user });
					return ctx.json({ user: { id: user.id, name: user.name } });
				},
			),
			createAccount: createAuthEndpoint(
				"/accounts",
				{
					method: "POST",
					body: z.object({
						token: z.string().min(1).max(512),
						email: z.string().email().max(254),
						name: z.string().min(1).max(200),
						password: z.string().min(12).max(256),
						// Scopes, or presets that stand for them: `viewer`, `analyst` and the rest.
						scopes: z.array(z.string().min(1).max(64)).min(1).max(100),
						projects: z.array(z.string().regex(PROJECT)).min(1).max(100).optional(),
					}),
				},
				async (ctx) => {
					const found = await check(ctx.body.token);
					if (!found || !(found.scopes.includes("*") || found.scopes.includes("token:write"))) {
						throw new APIError("FORBIDDEN", {
							message: "Making an account needs a token that may manage tokens (`token:write`).",
						});
					}
					// Presets as the reads they cover: OAuth grants nothing else. Each covers some.
					const { scopes, unknown } = oauthScopes(ctx.body.scopes);
					if (unknown.length > 0) {
						throw new APIError("BAD_REQUEST", {
							message: `${unknown.join(", ")}: not one of ${NAMEABLE}.`,
						});
					}
					// Full access is given only by a token that has it (API.md §3.2).
					if (scopes.includes(FULL) && found.limited !== false) {
						throw new APIError("FORBIDDEN", {
							message:
								"That token is limited, so cannot give full access: name a template without it, or use a token with full access.",
						});
					}
					// Never beyond the maker's: its own projects, or any where it acts on every one.
					// Named none, one: the project the maker's token acts on naming none, as the
					// API issues a token for the request's project. Not all the maker's.
					const own = found.projects ?? null;
					const projects = ctx.body.projects ?? (found.project ? [found.project] : null);
					if (ctx.body.projects !== undefined && !within(own ?? [], ctx.body.projects)) {
						throw new APIError("FORBIDDEN", {
							message: `That token acts on ${describeProjects(own)}, so cannot give ${describeProjects(ctx.body.projects)}.`,
						});
					}
					const adapter = ctx.context.internalAdapter;
					const email = ctx.body.email.toLowerCase();
					if (await adapter.findUserByEmail(email)) {
						throw new APIError("CONFLICT", {
							message: "There is already an account with that email.",
						});
					}
					const user = await adapter.createUser(
						{
							email,
							name: ctx.body.name,
							emailVerified: true,
							// An account may also hold a refresh token.
							scopes: [...scopes, OFFLINE].join(" "),
							...(projects === null ? {} : { projects: keptProjects(projects) }),
						},
						{ method: "admin" },
					);
					await adapter.linkAccount({
						userId: user.id,
						providerId: "credential",
						accountId: user.id,
						password: await ctx.context.password.hash(ctx.body.password),
					});
					return ctx.json({ user: { id: user.id, email: user.email, name: user.name } });
				},
			),
		},
	};
}
