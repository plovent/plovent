/**
 * Getting back in: what a person who lost their passkey or forgot their
 * password signs in with, so no account is left that no one can open again.
 *
 * - `POST /api/auth/recovery-codes` makes the person signed in ten codes,
 *   shown once, each signing in once; making them again spends the old.
 *   Kept by their hash alone, so the table holds nothing that signs in.
 * - `POST /api/auth/sign-in/recovery-code` signs in with an email and one of
 *   its codes, spending it.
 * - `POST /api/auth/recovery-link` (`owner-link.ts`) gives an account a link
 *   that signs in once, as the owner's does, for a person who lost their
 *   codes too.
 *
 * Either way in leaves the session recovering for fifteen minutes
 * (`RECOVERING_MS`), in which `POST /api/auth/password` replaces the
 * password forgotten and signs out the account's other sessions.
 */

import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import * as z from "zod";

import { signedInTokenOf } from "./token-sign-in.ts";

/** How many codes are made at once. */
export const CODES = 10;
/** How long a session signed in to recover may replace the password forgotten. */
export const RECOVERING_MS = 15 * 60_000;
/** A code's letters: Crockford's base32, lowercase, with no i, l, o or u to misread. */
const LETTERS = "0123456789abcdefghjkmnpqrstvwxyz";

const b64url = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");

/** A code as it is kept: lowercase, its dashes and spaces gone. */
const normal = (code: string) => code.toLowerCase().replace(/[\s-]/g, "");

/** Where a person's codes are kept: their id, and each code's hash after it. */
const codesOf = (userId: string) => `recovery-code:${userId}:`;

async function codeIdentifier(userId: string, code: string) {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(`${userId}:${normal(code)}`),
	);
	return `${codesOf(userId)}${b64url(new Uint8Array(digest))}`;
}

/** What marks a session signed in to recover, until `RECOVERING_MS` has passed. */
export const recoveringOf = (sessionId: string) => `recovering:${sessionId}`;

/** One code: ten letters, as two groups of five, fifty bits from the random source. */
function newCode() {
	const bytes = crypto.getRandomValues(new Uint8Array(10));
	const letters = [...bytes].map((byte) => LETTERS[byte % 32]).join("");
	return `${letters.slice(0, 5)}-${letters.slice(5)}`;
}

/** Better Auth's adapter, as far as counting a person's codes goes. */
interface Counter {
	adapter: {
		count(input: {
			model: string;
			where: Array<{ field: string; value: string; operator?: "starts_with" }>;
		}): Promise<number>;
	};
}

/** How many of a person's recovery codes are left unspent. */
export function recoveryCodesLeft({ adapter }: Counter, userId: string): Promise<number> {
	return adapter.count({
		model: "verification",
		where: [{ field: "identifier", operator: "starts_with", value: codesOf(userId) }],
	});
}

/** A recovery code that signs in no one: one message, saying nothing of whether the account exists. */
const refused = () =>
	new APIError("UNAUTHORIZED", {
		message: "That email and recovery code don't match. Each code signs in once.",
	});

export function recovery(): BetterAuthPlugin {
	return {
		id: "plovent-recovery",
		endpoints: {
			makeRecoveryCodes: createAuthEndpoint("/recovery-codes", { method: "POST" }, async (ctx) => {
				const session = await getSessionFromCtx(ctx);
				if (!session) throw new APIError("UNAUTHORIZED", { message: "Sign in first." });
				// People signed in as a token are the token's, and sign in only as it.
				if (signedInTokenOf(session.user.email) !== null) {
					throw new APIError("FORBIDDEN", {
						message: "Signed in as an API token, you sign in with the token.",
					});
				}
				const { adapter } = ctx.context;
				await adapter.deleteMany({
					model: "verification",
					where: [
						{ field: "identifier", operator: "starts_with", value: codesOf(session.user.id) },
					],
				});
				const codes = Array.from({ length: CODES }, newCode);
				// Kept until spent, or made again.
				const expiresAt = new Date(Date.now() + 100 * 365 * 24 * 3600_000);
				for (const code of codes) {
					await ctx.context.internalAdapter.createVerificationValue({
						identifier: await codeIdentifier(session.user.id, code),
						value: session.user.id,
						expiresAt,
					});
				}
				return ctx.json({ codes });
			}),
			signInRecoveryCode: createAuthEndpoint(
				"/sign-in/recovery-code",
				{
					method: "POST",
					body: z.object({
						email: z.string().email().max(254),
						code: z.string().min(10).max(32),
					}),
				},
				async (ctx) => {
					const adapter = ctx.context.internalAdapter;
					const known = await adapter.findUserByEmail(ctx.body.email.toLowerCase());
					if (!known || signedInTokenOf(known.user.email) !== null) throw refused();
					const spent = await adapter.consumeVerificationValue(
						await codeIdentifier(known.user.id, ctx.body.code),
					);
					if (spent?.value !== known.user.id) throw refused();
					const session = await adapter.createSession(known.user.id);
					await markRecovering(ctx.context, session.id, known.user.id);
					await setSessionCookie(ctx, { session, user: known.user });
					return ctx.json({ user: { id: known.user.id, name: known.user.name } });
				},
			),
		},
	};
}

/** Better Auth's internal adapter, as far as marking a session recovering goes. */
interface Marker {
	internalAdapter: {
		createVerificationValue(data: {
			identifier: string;
			value: string;
			expiresAt: Date;
		}): Promise<unknown>;
	};
}

/** Marks a session signed in to recover: it may replace the password for `RECOVERING_MS`. */
export async function markRecovering(context: Marker, sessionId: string, userId: string) {
	await context.internalAdapter.createVerificationValue({
		identifier: recoveringOf(sessionId),
		value: userId,
		expiresAt: new Date(Date.now() + RECOVERING_MS),
	});
}
