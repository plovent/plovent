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
 *   signs in once, and they need a way back. Only by a session begun within
 *   the day, as a passkey is registered (Better Auth's `freshAge`; 403,
 *   "Session is not fresh"): a session stolen and stale plants no way in,
 *   and its person signs in again first. A person signed in to recover,
 *   by an emailed link or a recovery link, replaces the one they forgot for
 *   `RECOVERING_MS`, and their other sessions end, and with them what their
 *   assistants were granted: their consents and OAuth tokens, which a
 *   refresh would otherwise renew without a session.
 * - `POST /api/auth/recovery-link` gives an account a new link of the same
 *   kind, for a person who lost their passkey or password where the Worker
 *   has no email, or can't read theirs: asked with `ADMIN_TOKEN` alone, the deployment's
 *   break-glass credential, by whoever runs it. No other token, full access
 *   or not, since the session it signs in may replace the password and sign
 *   out the account's other sessions. Where email is set up (`notify.ts`)
 *   the link goes to the account's own address alone, and whoever asked is
 *   told only that it was sent: `ADMIN_TOKEN` leaked takes over no account
 *   by itself. A link not sent is spent, never handed back instead. Where
 *   email is off, the link is the answer, so a deployment without it can
 *   still let someone back in. Either way the account page says when the
 *   last was made, for thirty days, and it is logged as an error, a Workers
 *   Issue. The account's scopes and projects stay as they were.
 * - `POST /api/auth/sign-in/email-link` emails a person who asks, by their
 *   address, a link of the same kind: a forgotten password or a lost
 *   passkey's way back, from the sign-in page, with no one else's help. Only
 *   to the account's own address, so asking for one takes over nothing. The
 *   answer is the same whether the account exists or not, and as soon: an
 *   account's link is made and sent after it, the request waiting on that
 *   alone (`later`). One is sent an account a minute at most, besides
 *   `/sign-in/*`'s rate limit, and none where the Worker has no email.
 * - An account Cloudflare Access let in, while Access is set up (`access`),
 *   signs in through Access alone: it is emailed no link, answered as an
 *   address with no account is, and sets or replaces no password. A
 *   recovery link signs it in still, once, the session twelve hours at most
 *   as all its sessions are, with no way in to add after (`through_access`,
 *   for the welcome page): the break-glass, for an Access that is broken.
 * - `GET /api/auth/agents` says how many agents the person signed in has
 *   let act for them, by consenting at `/consent`, for the app's first steps
 *   to tick connecting one.
 * - `GET /api/auth/ways-in` says whether the person signed in has one, for
 *   the app to warn them while they don't.
 */

import type { AuthContext, BetterAuthPlugin } from "better-auth";
import {
	APIError,
	createAuthEndpoint,
	freshSessionMiddleware,
	getSessionFromCtx,
	sensitiveSessionMiddleware,
} from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import * as z from "zod";

import { ACCESS_PROVIDER, THROUGH_ACCESS } from "./access.ts";
import type { Mailer } from "./notify.ts";
import { keptProjects } from "./projects.ts";
import { appWritesOf, coveredBy, EVERYTHING, FULL, OFFLINE } from "./scopes.ts";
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
export async function identifierOf(code: string) {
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
export async function waysIn(context: Reader, userId: string) {
	const { adapter } = context;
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

/** A person's ways in, as `waysIn` reads them. */
export type WaysIn = Awaited<ReturnType<typeof waysIn>>;

/** Whether ways in let a person sign in again: Access, a password or a passkey. */
export const setUp = (ways: WaysIn): boolean => ways.access || ways.password || ways.passkeys > 0;

/** Where someone not yet set up is held until they are. */
export const SET_UP = "/account";

/**
 * Whether a person signed in is not set up yet (`setUp`): signed in by the
 * owner's link, with no password, passkey or Access added since. They are held at `SET_UP` until they are, so no
 * account is left that no one can sign in to again. A person signed in as
 * an API token signs in again with the token.
 */
export async function notSetUp(
	context: Reader,
	user: { id: string; email: string },
): Promise<boolean> {
	if (signedInTokenOf(user.email) !== null) return false;
	return !setUp(await waysIn(context, user.id));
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

/** How long a session signed in by a link may replace the password forgotten. */
export const RECOVERING_MS = 15 * 60_000;
/** What marks a session signed in by a link, until `RECOVERING_MS` has passed. */
export const recoveringOf = (sessionId: string) => `recovering:${sessionId}`;

/** Marks a session signed in by a link: it may replace the password for `RECOVERING_MS`. */
async function markRecovering(context: AuthContext, sessionId: string, userId: string) {
	await context.internalAdapter.createVerificationValue({
		identifier: recoveringOf(sessionId),
		value: userId,
		expiresAt: new Date(Date.now() + RECOVERING_MS),
	});
}

/** Where the last recovery link made for an account is noted, its time the value. */
export const recoveryLinkMadeOf = (userId: string) => `recovery-link-made:${userId}`;
/** How long the account page says a recovery link was made. */
const MADE_SHOWN_MS = 30 * 24 * 3600_000;

/** How often an account may be emailed a link it asked for. */
const EMAILED_EVERY_MS = 60_000;
/** Where an account's last link it asked for is noted, till another may be sent. */
const emailedOf = (userId: string) => `email-link-sent:${userId}`;

/** A sign-in link's email to the account it was made for, carrying the link itself. */
function signInLinkEmail(
	origin: string,
	url: string,
	expiresAt: string,
	/** Who asked: the person, from the sign-in page, or whoever runs the deployment. */
	asker: "self" | "admin",
) {
	const host = new URL(origin).host;
	const until = new Intl.DateTimeFormat("en", {
		dateStyle: "medium",
		timeStyle: "short",
		timeZone: "UTC",
	}).format(new Date(expiresAt));
	return {
		subject: `Your sign-in link for ${host}`,
		text: [
			asker === "self"
				? `Here's the link you asked for, to sign in to Plovent on ${host}:`
				: `Whoever runs Plovent on ${host} made you a link to get back into your account:`,
			url,
			`It signs you in once, until ${until} UTC. Then add a passkey, or set a new password, so you can sign in again. Keep it to yourself: whoever opens it is signed in as you.`,
			asker === "self"
				? "If you didn't ask for it, ignore this email: the link works only for whoever reads it, and expires on its own."
				: "If you didn't ask for it, don't open it, and tell whoever runs the deployment: their ADMIN_TOKEN may have leaked, and should be replaced.",
		].join("\n\n"),
	};
}

export function ownerLink(
	check: (token: string) => Promise<TokenFound | null>,
	/** This Worker's own origin, where the link goes. */
	origin: string,
	/** Emails an account about a recovery link made for it; null where email is off. */
	mail: Mailer | null = null,
	/**
	 * Keeps alive what an endpoint does after it has answered: the request's
	 * `waitUntil`. Without one, it is done before the answer.
	 */
	later?: (work: Promise<unknown>) => void,
	/**
	 * Whether Cloudflare Access is set up: then an account it let in signs in
	 * through it alone (`access.ts`), so none is emailed a link, nor sets or
	 * replaces a password. `ADMIN_TOKEN`'s recovery link signs one in still,
	 * once: the break-glass.
	 */
	access = false,
): BetterAuthPlugin {
	/** Whether an account is Access's to sign in: Access is set up, and let it in. */
	const throughAccess = async (adapter: AuthContext["internalAdapter"], userId: string) =>
		access &&
		(await adapter.findAccounts(userId)).some((account) => account.providerId === ACCESS_PROVIDER);
	/** A link that signs a person in once within `LINK_MS`, its code kept by its hash. */
	const linkFor = async (
		adapter: AuthContext["internalAdapter"],
		user: { id: string; email: string; name: string },
	) => {
		const code = b64url(crypto.getRandomValues(new Uint8Array(32)));
		const expires = new Date(Date.now() + LINK_MS);
		await adapter.createVerificationValue({
			identifier: await identifierOf(code),
			value: user.id,
			expiresAt: expires,
		});
		return {
			url: `${origin}/welcome#${code}`,
			expires_at: expires.toISOString(),
			user: { id: user.id, email: user.email, name: user.name },
		};
	};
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
						// Everything, as the token holds it: marked so (`capOf`), with what it is in
						// scopes today, full access and the app's own writes among them, and a
						// refresh token.
						scopes: [
							...coveredBy(found.scopes),
							FULL,
							...appWritesOf(found.scopes),
							EVERYTHING,
							OFFLINE,
						].join(" "),
						...(found.projects ? { projects: keptProjects(found.projects) } : {}),
					};
					const user = known
						? await adapter.updateUser(known.user.id, fields)
						: await adapter.createUser(
								{ email, emailVerified: true, ...fields },
								{ method: "owner" },
							);
					return ctx.json(await linkFor(adapter, user));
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
					// A recovery link's, the owner's alike: whoever opens it may replace a password.
					await markRecovering(ctx.context, session.id, user.id);
					await setSessionCookie(ctx, { session, user });
					// Access's account, let in once by `ADMIN_TOKEN`'s link: it has no way in to add
					// (`through_access`), and goes back through Access when the session ends.
					const through = await throughAccess(ctx.context.internalAdapter, user.id);
					return ctx.json({
						user: { id: user.id, name: user.name },
						...(through ? { through_access: true } : {}),
					});
				},
			),
			createRecoveryLink: createAuthEndpoint(
				"/recovery-link",
				{
					method: "POST",
					body: z.object({
						token: z.string().min(1).max(512),
						email: z.string().email().max(254),
					}),
				},
				async (ctx) => {
					const found = await check(ctx.body.token);
					// Break-glass alone: a token, however much it holds, would take over any account.
					if (found?.id !== ADMIN_TOKEN_ID) {
						throw new APIError("FORBIDDEN", {
							message:
								"A recovery link is ADMIN_TOKEN's alone, the deployment's break-glass credential.",
						});
					}
					const adapter = ctx.context.internalAdapter;
					const known = await adapter.findUserByEmail(ctx.body.email.toLowerCase());
					// A token's person signs in again with the token.
					if (!known || signedInTokenOf(known.user.email) !== null) {
						throw new APIError("NOT_FOUND", { message: "There is no account with that email." });
					}
					const made = await linkFor(adapter, known.user);
					// Noted for the account page, the last one's time.
					await adapter.deleteVerificationByIdentifier(recoveryLinkMadeOf(known.user.id));
					await adapter.createVerificationValue({
						identifier: recoveryLinkMadeOf(known.user.id),
						value: new Date().toISOString(),
						expiresAt: new Date(Date.now() + MADE_SHOWN_MS),
					});
					const logged = (how: string) =>
						console.error(
							`plovent: a recovery link was made with ADMIN_TOKEN for account ${known.user.id}, signing in once until ${made.expires_at}; ${how}`,
						);
					// Email off: the link is the answer, or no one without email gets back in.
					if (!mail) {
						logged("handed to whoever asked, as email is off");
						return ctx.json({ ...made, emailed: false });
					}
					// Email on: to the account's own address alone, so the asker never holds it.
					const email = signInLinkEmail(origin, made.url, made.expires_at, "admin");
					if (!(await mail(known.user.email, email.subject, email.text))) {
						// Spent, never handed back instead: a failed send must not yield the link.
						await adapter.deleteVerificationByIdentifier(
							await identifierOf(made.url.slice(made.url.indexOf("#") + 1)),
						);
						logged("its email not sent, so spent");
						throw new APIError("BAD_GATEWAY", {
							message: "The link couldn't be emailed, so it was cancelled. Try again.",
						});
					}
					logged("emailed to the account");
					return ctx.json({ emailed: true, expires_at: made.expires_at, user: made.user });
				},
			),
			emailSignInLink: createAuthEndpoint(
				"/sign-in/email-link",
				{ method: "POST", body: z.object({ email: z.string().email().max(254) }) },
				async (ctx) => {
					if (!mail) {
						throw new APIError("NOT_FOUND", {
							message:
								"This deployment doesn't send email. Whoever runs it can make you a recovery link.",
						});
					}
					// The same answer either way, so asking says nothing of who has an account.
					const sent = ctx.json({ sent: true });
					const adapter = ctx.context.internalAdapter;
					const known = await adapter.findUserByEmail(ctx.body.email.toLowerCase());
					if (!known || signedInTokenOf(known.user.email) !== null) return sent;
					// And as soon either way: an account's link is made and sent after the answer, so
					// how long the answer took says nothing of who has one either.
					const work = (async () => {
						// Access's account signs in through Access: no link, and the answer no different.
						if (await throughAccess(adapter, known.user.id)) return;
						const last = await adapter.findVerificationValue(emailedOf(known.user.id));
						if (last && new Date(last.expiresAt).getTime() > Date.now()) return;
						await adapter.deleteVerificationByIdentifier(emailedOf(known.user.id));
						await adapter.createVerificationValue({
							identifier: emailedOf(known.user.id),
							value: known.user.id,
							expiresAt: new Date(Date.now() + EMAILED_EVERY_MS),
						});
						const made = await linkFor(adapter, known.user);
						const email = signInLinkEmail(origin, made.url, made.expires_at, "self");
						if (!(await mail(known.user.email, email.subject, email.text))) {
							// Spent: unsent, it signs no one in. Asked again after the minute, another.
							await adapter.deleteVerificationByIdentifier(
								await identifierOf(made.url.slice(made.url.indexOf("#") + 1)),
							);
						}
					})().catch((error: unknown) => {
						console.error(`plovent: a sign-in link asked for was not made: ${String(error)}`);
					});
					if (later) later(work);
					else await work;
					return sent;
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
				// `none`: not set up, as the app warns, whatever is missing.
				return ctx.json({
					password: ways.password,
					access: ways.access,
					passkeys: ways.passkeys,
					none: !setUp(ways),
				});
			}),
			setOwnPassword: createAuthEndpoint(
				"/password",
				{
					method: "POST",
					body: z.object({ password: z.string().min(12).max(256) }),
					// As a passkey is registered, by the same two: only by a session the database
					// still has, begun within the day (Better Auth's `freshAge`), so one stolen
					// and stale plants no way in of its own.
					use: [sensitiveSessionMiddleware, freshSessionMiddleware],
				},
				async (ctx) => {
					const { session } = ctx.context;
					const adapter = ctx.context.internalAdapter;
					// People signed in as a token are the token's, and sign in only as it.
					if (signedInTokenOf(session.user.email) !== null) {
						throw new APIError("FORBIDDEN", {
							message: "Signed in as an API token, you sign in with the token.",
						});
					}
					const accounts = await adapter.findAccounts(session.user.id);
					// Nor has someone Access let in a password to set or replace, where Access is
					// set up: it would sign them in where Access no longer does.
					if (access && accounts.some((account) => account.providerId === ACCESS_PROVIDER)) {
						throw new APIError("FORBIDDEN", { message: THROUGH_ACCESS });
					}
					if (accounts.some((account) => account.providerId === "credential")) {
						// Replaced only by a session signed in to recover, once: the other sessions end.
						const recovering = await adapter.consumeVerificationValue(
							recoveringOf(session.session.id),
						);
						if (recovering?.value !== session.user.id) {
							throw new APIError("CONFLICT", { message: "You have a password already." });
						}
						await adapter.updatePassword(
							session.user.id,
							await ctx.context.password.hash(ctx.body.password),
						);
						const others = (await adapter.listSessions(session.user.id))
							.map((other) => other.token)
							.filter((token) => token !== session.session.token);
						if (others.length > 0) await adapter.deleteSessions(others);
						// And what its assistants were granted, as a token's person's go
						// (`recheckSignedIn`): whoever knew the password may have let one in, and a
						// refresh token needs no session to go on renewing.
						for (const model of ["oauthRefreshToken", "oauthAccessToken", "oauthConsent"]) {
							await ctx.context.adapter.deleteMany({
								model,
								where: [{ field: "userId", value: session.user.id }],
							});
						}
						return ctx.json({ ok: true, replaced: true });
					}
					// A first password spends the recovering mark too: it replaces nothing after.
					await adapter.deleteVerificationByIdentifier(recoveringOf(session.session.id));
					await adapter.linkAccount({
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
