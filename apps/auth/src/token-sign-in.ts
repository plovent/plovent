/**
 * Two ways in that Better Auth does not have, as one plugin.
 *
 * - **Signing in with an API token.** A person holding a Plovent API
 *   token can authorize an MCP client with it instead of an account: they
 *   are signed in as that token, and may grant no more than it holds
 *   (`coveredBy`), and no `offline_access`, so a grant made this way lasts no
 *   longer than an hour's access token. The token itself is checked by the
 *   deployment's API and never stored. Where it holds `token:write` and
 *   `project:write`, they manage the project's proxy secrets in the app too
 *   (`APP_WRITES`), which no grant carries.
 * - **Accounts, made by an admin.** Sign-up is closed: whoever holds a token
 *   that may manage tokens (`token:write`) makes an account, with an email,
 *   a password, the most it may grant (no scope the token does not hold
 *   itself, as the API issues no token more than its issuer has), and the
 *   projects it acts on: the one the token acts on naming none, as a token
 *   the API issues does, unless it names some within the token's reach.
 *
 * Neither takes `ADMIN_TOKEN`. It is the deployment's break-glass
 * credential (API.md §3.2): it never expires and reaches everything, so it
 * issues scoped tokens with `POST /v0/tokens`, and those sign in and make
 * accounts.
 *
 * Signed in as a token, a person acts on the token's projects, as the token
 * would (API.md §3.2). And only while the token lasts: since nothing of it is
 * kept, the API is asked again, by the token's id, before anything is granted
 * or shown them — at consent, at each token issued and each refresh, at each
 * approval, and at the app's page, each of its calls and the recordings
 * pages (`recheckSignedIn`). A token revoked or expired since, their
 * person goes, and its sessions, grants and refresh tokens with it. And what
 * they hold is what the token holds as the API says then (`capFor`), never
 * only what a sign-in once stored: a cap stored when a token's grants were
 * read otherwise is put right at its next use. Nor do
 * they add a way in of their own, a password or a passkey, which would sign
 * them in when the token no longer does.
 *
 * A sign-in that creates a session also carries on any authorization the
 * person was in the middle of: the MCP plugin sees the session appear.
 */

import type { BetterAuthPlugin } from "better-auth";
import {
	APIError,
	createAuthEndpoint,
	createAuthMiddleware,
	getSessionFromCtx,
} from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import * as z from "zod";
import { describeProjects, keptProjects, PROJECT, within } from "./projects.ts";
import {
	API_SCOPES,
	APP_WRITES,
	appWritesOf,
	coveredBy,
	DECIDE,
	decideOf,
	EDIT_PROPS,
	editPropsOf,
	EVERYTHING,
	FULL,
	NAMEABLE,
	OFFLINE,
	oauthScopes,
} from "./scopes.ts";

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

/** What the API says of a token by its id: its grants, or null where it was revoked or has expired. */
export type TokenFinder = (id: string) => Promise<TokenFound | null>;

/** `ADMIN_TOKEN`'s id, as `GET /v0` names it. */
export const ADMIN_TOKEN_ID = "admin";

/** The email a token's person has: the token's id, never the token. */
const emailOf = (id: string) => `token-${id.toLowerCase()}@tokens.invalid`;

/** The id of the API token a person signed in as, from their email; null for anyone else. */
export function signedInTokenOf(email: string): string | null {
	return /^token-(.+)@tokens\.invalid$/.exec(email)?.[1] ?? null;
}

/**
 * What a person signed in as a token holds, as their cap is stored
 * (`capOf`): of what OAuth offers, what the token covers; full access to
 * grant only where the token has it, never more than it holds; deciding
 * change requests where it holds the approver's scope by name, or
 * everything with full access (API.md §5.45: a limited `*` decides
 * nothing); the app's own writes it holds, for the project's proxy secrets
 * (API.md §8); and everything, marked so, only where the token holds it
 * with full access. `grants` is all of it but the last two: without any, a
 * token signs no one in.
 */
export function capFor(found: Pick<TokenFound, "scopes" | "limited">): {
	grants: string[];
	cap: string;
} {
	const grants = [
		...coveredBy(found.scopes),
		...decideOf(found.scopes, found.limited),
		...(found.limited === false ? [FULL] : []),
	];
	const scopes = [
		...grants,
		...appWritesOf(found.scopes),
		...(found.scopes.includes("*") && found.limited === false ? [EVERYTHING] : []),
	];
	return { grants, cap: scopes.join(" ") };
}

/** Better Auth's internal adapter and adapter, as far as forgetting a person goes, and keeping their cap. */
interface Adapters {
	internalAdapter: {
		deleteUser(userId: string): Promise<unknown>;
		updateUser(userId: string, data: { scopes: string }): Promise<unknown>;
	};
	adapter: {
		deleteMany(input: {
			model: string;
			where: Array<{ field: string; value: string }>;
		}): Promise<unknown>;
	};
}

/**
 * Whether the person is still signed in: anyone not signed in as an API token
 * is; one signed in as a token, while the API still has it. `gone` for one
 * revoked or expired since, and for `ADMIN_TOKEN`, which signs in no more:
 * their person is deleted, and with it their sessions, OAuth grants and
 * refresh tokens. `unknown` where the API could not say, or this Worker
 * cannot ask it: nothing is deleted, and nothing granted until it can.
 *
 * Live, their cap is the token's as the API just said it (`capFor`), as a
 * sign-in now would store it: where the one stored differs, it is stored
 * again, and `user` given it, so whoever reads their cap after asking here
 * reads what the token holds now. A cap is stored at sign-in and a session
 * lasts; one stored while a limited `*` was read as deciding change
 * requests (until 2026-11-25) would otherwise decide until they signed in
 * again.
 */
export async function recheckSignedIn(
	context: Adapters,
	user: { id: string; email: string; scopes?: string | null | undefined },
	find: TokenFinder | null,
): Promise<"live" | "gone" | "unknown"> {
	const id = signedInTokenOf(user.email);
	if (id === null) return "live";
	let found: TokenFound | null = null;
	if (id !== ADMIN_TOKEN_ID) {
		if (!find) return "unknown";
		try {
			found = await find(id);
		} catch {
			return "unknown";
		}
	}
	if (found) {
		const { cap } = capFor(found);
		if (user.scopes !== cap) {
			await context.internalAdapter.updateUser(user.id, { scopes: cap });
			user.scopes = cap;
		}
		return "live";
	}
	for (const model of ["oauthRefreshToken", "oauthAccessToken", "oauthConsent"]) {
		await context.adapter.deleteMany({ model, where: [{ field: "userId", value: user.id }] });
	}
	await context.internalAdapter.deleteUser(user.id);
	return "gone";
}

/** A recheck that did not find the person still signed in, as the OAuth endpoints refuse it. */
export function refusalOf(recheck: "gone" | "unknown"): APIError {
	return recheck === "gone"
		? new APIError("BAD_REQUEST", {
				error: "invalid_grant",
				error_description:
					"the API token this person signed in with was revoked or has expired: sign in again",
				message: "The API token you signed in with was revoked or has expired. Sign in again.",
			})
		: new APIError("SERVICE_UNAVAILABLE", {
				error: "temporarily_unavailable",
				error_description:
					"the API token this person signed in with could not be checked: try again shortly",
				message: "The API token you signed in with could not be checked. Try again shortly.",
			});
}

export function tokenSignIn(
	check: (token: string) => Promise<TokenFound | null>,
	find: TokenFinder | null,
): BetterAuthPlugin {
	return {
		id: "plovent-token-sign-in",
		// Consent, accepted, by a person signed in as a token: only while the token lasts.
		hooks: {
			before: [
				{
					matcher: (ctx) => ctx.path === "/oauth2/consent",
					handler: createAuthMiddleware(async (ctx) => {
						if ((ctx.body as { accept?: unknown } | undefined)?.accept !== true) return;
						const session = await getSessionFromCtx(ctx);
						if (!session) return;
						const recheck = await recheckSignedIn(ctx.context, session.user, find);
						if (recheck !== "live") throw refusalOf(recheck);
					}),
				},
				// A passkey, registered by a person signed in as a token: none, as no password is
				// (`owner-link.ts`). It would sign them in after the token is revoked or has expired.
				{
					matcher: (ctx) =>
						ctx.path === "/passkey/generate-register-options" ||
						ctx.path === "/passkey/verify-registration",
					handler: createAuthMiddleware(async (ctx) => {
						const session = await getSessionFromCtx(ctx);
						if (session && signedInTokenOf(session.user.email) !== null) {
							throw new APIError("FORBIDDEN", {
								message: "Signed in as an API token, you sign in with the token.",
							});
						}
					}),
				},
			],
		},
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
					if (found.id === ADMIN_TOKEN_ID) throw breakGlass("sign in");
					// Nothing could ask after it later, so nothing would end it.
					if (!find) {
						throw new APIError("SERVICE_UNAVAILABLE", {
							message:
								"Signing in with an API token needs this Worker's TOKENS binding, to ask the API again whether the token lasts. Sign in another way.",
						});
					}
					// What the token holds, and no more (`capFor`): asked again at each use after.
					const { grants, cap } = capFor(found);
					if (grants.length === 0) {
						throw new APIError("FORBIDDEN", { message: "That token may not read anything." });
					}
					const adapter = ctx.context.internalAdapter;
					// One person per token, found again by it: the token's id, never the token.
					const email = emailOf(found.id);
					const known = await adapter.findUserByEmail(email);
					const fields = {
						name: `API token “${found.label}”`,
						scopes: cap,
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
					if (found?.id === ADMIN_TOKEN_ID) throw breakGlass("make accounts");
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
					// Everything is given only by a token that holds it: named (`admin`), it is every
					// scope there is and will be, erasure among them (`capOf`).
					if (scopes.includes(EVERYTHING) && !found.scopes.includes("*")) {
						throw new APIError("FORBIDDEN", {
							message:
								"That token does not hold everything, so cannot give it: name the scopes it holds.",
						});
					}
					// Nor the app's own writes by one without them: managing the project's proxy secrets.
					const lacking = APP_WRITES.filter(
						(scope) => scopes.includes(scope) && !appWritesOf(found.scopes).includes(scope),
					);
					if (lacking.length > 0) {
						throw new APIError("FORBIDDEN", {
							message: `That token does not hold ${lacking.join(" or ")}, so cannot give it.`,
						});
					}
					// Nor deciding change requests by one that does not hold it (API.md §5.45): by name,
					// or `*` with full access, as the API reads it.
					if (scopes.includes(DECIDE) && decideOf(found.scopes, found.limited).length === 0) {
						throw new APIError("FORBIDDEN", {
							message: `That token does not hold ${DECIDE}, so cannot give it.`,
						});
					}
					// Nor by a limited one that does: the account is another person than its maker, whom
					// nothing links to it, so it would decide what its maker asked (`approver_must_differ`).
					if (scopes.includes(DECIDE) && found.limited !== false) {
						throw new APIError("FORBIDDEN", {
							message: `That token is limited, so cannot make an account that decides change requests (${DECIDE}): the account would decide what the token itself asked. Use a token with full access.`,
						});
					}
					// Nor the props editor by one that does not hold it (API.md §5.67).
					if (scopes.includes(EDIT_PROPS) && editPropsOf(found.scopes).length === 0) {
						throw new APIError("FORBIDDEN", {
							message: `That token does not hold ${EDIT_PROPS}, so cannot give it.`,
						});
					}
					// Nor any other scope by one without it, as the API issues no token more than its
					// issuer has (`POST /v0/tokens`): a write holds its read, and `*` everything.
					const held: readonly string[] = coveredBy(found.scopes);
					const beyond = scopes.filter(
						(scope) => (API_SCOPES as readonly string[]).includes(scope) && !held.includes(scope),
					);
					if (beyond.length > 0) {
						throw new APIError("FORBIDDEN", {
							message: `That token does not hold ${beyond.join(", ")}, so cannot give ${beyond.length === 1 ? "it" : "them"}.`,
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
					// A token's person is found by such an address: an account under one would be taken for it.
					if (signedInTokenOf(email) !== null) {
						throw new APIError("BAD_REQUEST", {
							message: "That address is kept for people signed in as API tokens.",
						});
					}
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

/** `ADMIN_TOKEN`, refused: what to use instead. */
function breakGlass(what: string): APIError {
	return new APIError("FORBIDDEN", {
		message: `ADMIN_TOKEN is the deployment's break-glass credential, and does not ${what} here. Issue yourself a token with it (POST /v0/tokens; "scopes": ["admin"] holds everything, and "token:write" makes accounts, of what the token holds itself), and use that.`,
	});
}
