/**
 * The person's Cloudflare sign-in, as an install holds it while it runs:
 * renewed before its hour is up, so a slow install never stops to ask for
 * it again, and let go of when the install is done or stops (installs.ts),
 * a day after it was given at the latest. Holding it at all is what lets an
 * install carry on once the tab is closed; the session cookie itself never
 * carries a refresh token.
 */

import { type Client, renew, TokenError, type Tokens } from "./oauth.ts";

/** What a sign-in hands an install. */
export type SignIn = Pick<Tokens, "token" | "expiresAt" | "refreshToken">;

/** A sign-in as an install holds it. */
export interface Held extends SignIn {
	mayMakeTokens: boolean;
	/** When the install lets go of it at the latest, revoking it, however far it got. */
	until: number;
}

/** How long an install may hold a sign-in that renews. */
export const HOLD_MS = 24 * 60 * 60_000;
/** How long before its token lapses a sign-in is renewed. */
const RENEW_BEFORE_MS = 5 * 60_000;

export function held(signIn: SignIn, mayMakeTokens: boolean, now: number): Held {
	return {
		token: signIn.token,
		expiresAt: signIn.expiresAt,
		...(signIn.refreshToken ? { refreshToken: signIn.refreshToken } : {}),
		mayMakeTokens,
		until: signIn.refreshToken ? now + HOLD_MS : signIn.expiresAt,
	};
}

/**
 * The sign-in fit for the next step: as held, renewed where its token is
 * nearly up, or null where it has lapsed and the person must sign in again.
 * Throws a TokenError where Cloudflare couldn't say, to be tried again.
 */
export async function ready(
	sign: Held,
	client: Client | undefined,
	fetcher: typeof fetch,
	now: number,
): Promise<Held | null> {
	if (now >= sign.until) return null;
	if (sign.expiresAt - now > RENEW_BEFORE_MS) return sign;
	if (!sign.refreshToken || !client) return sign.expiresAt > now ? sign : null;
	try {
		const fresh = await renew(client, sign.refreshToken, fetcher, now);
		// The refresh token that went in is spent: only what came back renews again.
		const { refreshToken: _spent, ...rest } = sign;
		return {
			...rest,
			token: fresh.token,
			expiresAt: fresh.expiresAt,
			...(fresh.refreshToken ? { refreshToken: fresh.refreshToken } : {}),
		};
	} catch (error) {
		if (error instanceof TokenError && error.lapsed) return null;
		throw error;
	}
}
