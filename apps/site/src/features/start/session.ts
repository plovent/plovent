/**
 * The server's side of signing in: which Cloudflare to ask, and the two
 * sealed cookies, one carrying OAuth's state and PKCE verifier across the
 * trip to Cloudflare and back, one the session itself (what it holds and
 * how long, session-state.ts). Only the server imports this.
 */

import { getCookie, setCookie, deleteCookie } from "@tanstack/react-start/server";
import { env } from "cloudflare:workers";

import { type Cloudflare, fakeCloudflare } from "./cloudflare.ts";
import { cloudflareApi, type Installer } from "./cloudflare-api.ts";
import type { Location, Person } from "./journey.ts";
import { challengeOf, randomToken, seal, unseal } from "./seal.ts";
import {
	afterSignIn,
	backForRun,
	type Session,
	untilOf,
	watching,
	withoutToken,
} from "./session-state.ts";
import type { Served } from "./trip.ts";

export type { Session };

const SESSION = "plovent_session";
const TRIP = "plovent_oauth";
/** How long the trip to Cloudflare and back may take. */
const TRIP_MS = 10 * 60 * 1000;

/** Signs the stand-in's cookies in `vite dev`, where there is no secret. */
const DEV_SECRET = "plovent-site-dev-only";

/** An install waiting on Cloudflare's second consent, carried there and back. */
export interface PendingInstall {
	accountId: string;
	name: string;
	location: Location;
}

/** What the trip cookie holds. */
export interface Trip {
	state: string;
	verifier: string;
	/**
	 * The person a run was begun by, from their own session (server.ts): the
	 * callback runs it only where Cloudflare signs them in (trip.ts). Signing
	 * in has none.
	 */
	by?: string;
	install?: PendingInstall;
	/**
	 * A stopped install, carried to Cloudflare's consent and back: waiting on
	 * its tokens, failed and tried again, or to have what it made removed.
	 */
	carry?: {
		accountId: string;
		installId: string;
		tokens: boolean;
		remove?: boolean;
		/**
		 * The stopped run is a deployment's removal: its consent asks again for
		 * the zone scopes removing asked, to take any route serving its capture.
		 */
		zones?: boolean;
	};
	/** A deployment to update, by its name: the callback checks it's there before starting. */
	update?: { accountId: string; name: string };
	/** A deployment to remove, its name typed to confirm, and whether its data goes too. */
	uninstall?: { accountId: string; name: string; data: boolean };
	/** A deployment whose capture to serve from one of the account's domains. */
	serve?: { accountId: string; name: string; domain: string };
}

const text = (name: string) => {
	const value = (env as Record<string, unknown>)[name];
	return typeof value === "string" && value !== "" ? value : undefined;
};

/**
 * Cloudflare, or null where sign-in isn't set up. `vite dev` with no OAuth
 * client gets the stand-in, never a deployed site.
 */
export function cloudflareOf(): { cloudflare: Cloudflare; secret: string } | null {
	const clientId = text("CF_OAUTH_CLIENT_ID");
	const clientSecret = text("CF_OAUTH_CLIENT_SECRET");
	const secret = text("SESSION_SECRET");
	// `vite dev` with FAKE_CLOUDFLARE=1 walks the stand-in even where a real client is set up.
	if (import.meta.env.DEV && text("FAKE_CLOUDFLARE") === "1")
		return { cloudflare: fakeCloudflare(), secret: DEV_SECRET };
	if (clientId && clientSecret && secret)
		return {
			cloudflare: cloudflareApi({ clientId, clientSecret, installer: installerOf() }),
			secret,
		};
	if (import.meta.env.DEV) return { cloudflare: fakeCloudflare(), secret: DEV_SECRET };
	return null;
}

/** The installs' Durable Objects, their lists', and the release they install, where set up. */
function installerOf(): Installer | undefined {
	const bound = env as Record<string, unknown>;
	const namespace = bound.INSTALLS as Installer["namespace"] | undefined;
	const lists = bound.INSTALL_LISTS as Installer["lists"] | undefined;
	const release = text("RELEASES_URL");
	return namespace && lists && release ? { namespace, lists, release } : undefined;
}

const cookie = (maxAgeMs: number) => ({
	httpOnly: true,
	secure: !import.meta.env.DEV,
	sameSite: "lax" as const,
	path: "/",
	maxAge: Math.floor(maxAgeMs / 1000),
});

export async function startTrip(trip: Trip, secret: string): Promise<void> {
	setCookie(TRIP, await seal(trip, secret, Date.now() + TRIP_MS), cookie(TRIP_MS));
}

/**
 * Starts a trip to Cloudflare's consent, for these scopes: its state and
 * PKCE verifier kept sealed with what it is for, and where to send the
 * browser. Back at this site's own callback.
 */
export async function tripTo(
	set: { cloudflare: Cloudflare; secret: string },
	origin: string,
	scopes: readonly string[],
	intent: Omit<Trip, "state" | "verifier"> = {},
): Promise<string> {
	const state = randomToken();
	const verifier = randomToken();
	await startTrip({ state, verifier, ...intent }, set.secret);
	return set.cloudflare.authorizeUrl({
		state,
		challenge: await challengeOf(verifier),
		redirectUri: `${origin}/auth/cloudflare/callback`,
		scopes,
	});
}

/** The trip, once: its cookie goes as it is read. */
export async function endTrip(secret: string): Promise<Trip | null> {
	const trip = await unseal<Trip>(getCookie(TRIP), secret);
	deleteCookie(TRIP, { path: "/" });
	return trip;
}

/** Seals the session into its cookie, for as long as it says the person is known (session-state.ts). */
async function sealSession(session: Session, secret: string) {
	const until = untilOf(session);
	setCookie(SESSION, await seal(session, secret, until), cookie(until - Date.now()));
}

/**
 * Starts the session of someone who signed in: theirs for their token's
 * hour, `expiresAt`, and longer only where a run of theirs already keeps
 * them known (session-state.ts).
 */
export async function startSession(
	session: Pick<Session, "person" | "token">,
	expiresAt: number,
	secret: string,
) {
	await sealSession(afterSignIn({ ...session, expiresAt }, await sessionOf(secret)), secret);
}

/**
 * Keeps the session for as long as a run its person is reading stays theirs
 * (`Install.yoursUntil`), where that is longer than it lasts: so the run's
 * screen is not lost when their token's hour is up.
 */
export async function keepWatching(
	session: Session,
	yoursUntil: number | undefined,
	secret: string,
): Promise<void> {
	const longer = watching(session, yoursUntil, Date.now());
	if (longer) await sealSession(longer, secret);
}

/**
 * Says who the person is where the cookie no longer does, back from
 * Cloudflare's consent for a run they began (session-state.ts's
 * `backForRun`): Cloudflare has just signed them in, so the run's own screen
 * is theirs to land on though their sign-in's hour ended on the way. No
 * token is kept, and a session still standing stays as it is.
 */
export async function knownForRun(person: Person, secret: string): Promise<void> {
	const known = backForRun(person, await sessionOf(secret), Date.now());
	if (known) await sealSession(known, secret);
}

/**
 * The session: who the person is, while the cookie lasts. Whether its token
 * may still be put to Cloudflare is `signedIn`'s to say (session-state.ts).
 */
export async function sessionOf(secret: string): Promise<Session | null> {
	return unseal<Session>(getCookie(SESSION), secret);
}

/**
 * Cloudflare no longer takes the session's token: it goes from the cookie,
 * and the cookie with it unless the person is known longer, for a run of
 * theirs.
 */
export async function lapseSession(session: Session, secret: string): Promise<void> {
	const left = withoutToken(session, Date.now());
	if (left) await sealSession(left, secret);
	else endSession();
}

export function endSession(): void {
	deleteCookie(SESSION, { path: "/" });
}

/**
 * A deployment's capture just served, as the callback says it to the
 * account's screen in its address: sealed, so only the site can say it, and
 * good as long as a trip.
 */
export const sealServed = (served: Served, secret: string) =>
	seal(served, secret, Date.now() + TRIP_MS);
