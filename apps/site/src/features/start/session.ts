/**
 * The server's side of signing in: which Cloudflare to ask, and the two
 * sealed cookies, one carrying OAuth's state and PKCE verifier across the
 * trip to Cloudflare and back, one the session itself. Only the server
 * imports this.
 */

import { getCookie, setCookie, deleteCookie } from "@tanstack/react-start/server";
import { env } from "cloudflare:workers";

import { type Cloudflare, fakeCloudflare } from "./cloudflare.ts";
import { cloudflareApi, type Installer } from "./cloudflare-api.ts";
import type { Location, Person } from "./journey.ts";
import { challengeOf, randomToken, seal, unseal } from "./seal.ts";
import type { Served } from "./trip.ts";

const SESSION = "plovent_session";
const TRIP = "plovent_oauth";
/** How long the trip to Cloudflare and back may take. */
const TRIP_MS = 10 * 60 * 1000;

/** Signs the stand-in's cookies in `vite dev`, where there is no secret. */
const DEV_SECRET = "plovent-site-dev-only";

/** What the session cookie holds: who signed in, and the token signing in gave, which reads only. */
export interface Session {
	person: Person;
	token: string;
}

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
	carry?: { accountId: string; installId: string; tokens: boolean; remove?: boolean };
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

export async function startSession(session: Session, expiresAt: number, secret: string) {
	setCookie(SESSION, await seal(session, secret, expiresAt), cookie(expiresAt - Date.now()));
}

export async function sessionOf(secret: string): Promise<Session | null> {
	return unseal<Session>(getCookie(SESSION), secret);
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
