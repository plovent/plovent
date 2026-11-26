/**
 * What the session cookie holds, and for how long: who signed in, and the
 * token signing in gave, which reads only and lasts an hour. The two lapse
 * apart. The token is what Cloudflare is asked with (the accounts, their
 * traffic); who the person is, is all a run's own screen asks: its progress,
 * and once it is done its admin token, shown once to the person who began it
 * (installs.ts). So a run that outlasts the hour, or begins late in it, is
 * still its beginner's to watch: while they watch a run of theirs the cookie
 * stays for as long as that run may hold the sign-in Cloudflare gave it
 * (`Install.yoursUntil`, a day at most), its token no use past its hour.
 * Pure: session.ts seals it.
 */

import { HOLD_MS } from "./installer/grant.ts";
import type { Person } from "./journey.ts";

export interface Session {
	person: Person;
	/** The token signing in gave, which reads only; empty once Cloudflare no longer takes it. */
	token: string;
	/** When the token lapses. None in a cookie sealed before the two lapsed apart: with the cookie. */
	tokenExpiresAt?: number;
	/** When the cookie lapses, and the person is no longer known. None in such a cookie, as above. */
	until?: number;
}

/** Whether the session's token may still be put to Cloudflare. */
export const signedIn = (session: Session, now: number) =>
	session.token !== "" && (session.tokenExpiresAt === undefined || session.tokenExpiresAt > now);

/** When the cookie lapses: as it says, else with its token. */
export const untilOf = (session: Session) => session.until ?? session.tokenExpiresAt ?? 0;

/**
 * The session signing in starts: the person and their token, for the token's
 * hour; longer where the same person is known longer already, for a run of
 * theirs (`watching`), which signing in again does not cut short.
 */
export function afterSignIn(
	signIn: { person: Person; token: string; expiresAt: number },
	before: Session | null,
): Session {
	const known = before && before.person.id === signIn.person.id ? untilOf(before) : 0;
	return {
		person: signIn.person,
		token: signIn.token,
		tokenExpiresAt: signIn.expiresAt,
		until: Math.max(signIn.expiresAt, known),
	};
}

/**
 * The session of someone reading a run of their own (`yoursUntil`, which
 * its object says only to the person who began it): known until then, a
 * day from now at most, where that is longer than the cookie lasts; null
 * where it lasts as long already, so the cookie is sealed again once a run
 * and not at each read. The token and its hour stay as they were: the run's
 * sign-in is the run's, and never the session's.
 */
export function watching(
	session: Session,
	yoursUntil: number | undefined,
	now: number,
): Session | null {
	if (yoursUntil === undefined || yoursUntil <= now) return null;
	const until = Math.min(yoursUntil, now + HOLD_MS);
	return until > untilOf(session) ? { ...session, until } : null;
}

/**
 * The session once Cloudflare no longer takes its token, as after a run let
 * go of its sign-in: the person still known until the cookie lapses, with no
 * token; or null where nothing of it is left to keep.
 */
export function withoutToken(session: Session, now: number): Session | null {
	if (session.until === undefined || session.until <= now) return null;
	return { person: session.person, token: "", tokenExpiresAt: 0, until: session.until };
}
