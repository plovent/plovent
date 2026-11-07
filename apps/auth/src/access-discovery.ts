/**
 * Cloudflare Access's discovery document, kept as data in the isolate. Each
 * request builds its own Better Auth (`authFor`), and Better Auth, given a
 * provider's discovery URL, fetches the document as it is built: every
 * request to the auth Worker asked Access first, whether it signed anyone in
 * or not. So the request reads the document as the isolate keeps it, and
 * Better Auth is given what is in it: Access's endpoints, and the person's
 * profile from an ID token checked here, against Access's JWKS, its issuer,
 * this deployment as its audience and its expiry, as Better Auth checks one
 * when it does the discovery itself. Its JWKS is fetched at sign-in alone.
 *
 * What is kept is the document, never a promise, so no request waits on
 * another's I/O. Kept an hour; where Access could not be asked, the next
 * request asks again after half a minute, and Access is left out of the
 * requests between.
 */

import { createRemoteJWKSet, jwtVerify } from "jose";

const KEPT_MS = 60 * 60_000;
const RETRY_MS = 30_000;

/** What of Access's discovery document a sign-in needs, its URLs absolute. */
export interface AccessDiscovery {
	issuer: string;
	authorization_endpoint: string;
	token_endpoint: string;
	userinfo_endpoint?: string;
	end_session_endpoint?: string;
	jwks_uri: string;
	id_token_signing_alg_values_supported?: string[];
}

let kept: { url: string; doc: AccessDiscovery | null; until: number } | null = null;

/** Access's discovery document at `url`, or null where Access could not be asked. */
export async function accessDiscovery(
	url: string,
	now = Date.now(),
): Promise<AccessDiscovery | null> {
	if (kept?.url !== url || now >= kept.until) {
		const doc = await fetchDocument(url);
		kept = { url, doc, until: now + (doc ? KEPT_MS : RETRY_MS) };
	}
	return kept.doc;
}

/** Forgets the kept document: for tests. */
export function forgetAccessDiscovery(): void {
	kept = null;
}

async function fetchDocument(url: string): Promise<AccessDiscovery | null> {
	try {
		const response = await fetch(url, { headers: { accept: "application/json" } });
		if (!response.ok) throw new Error(`Access answered ${response.status}`);
		const doc = (await response.json()) as Record<string, unknown>;
		const at = (key: string, required: boolean): string | undefined => {
			const value = doc?.[key];
			if (typeof value === "string" && value) return new URL(value, url).href;
			if (required) throw new Error(`it has no ${key}`);
			return undefined;
		};
		const issuer = doc?.issuer;
		if (typeof issuer !== "string" || !URL.canParse(issuer)) throw new Error("it has no issuer");
		const algs = doc.id_token_signing_alg_values_supported;
		const userinfo = at("userinfo_endpoint", false);
		const endSession = at("end_session_endpoint", false);
		return {
			issuer,
			authorization_endpoint: at("authorization_endpoint", true) as string,
			token_endpoint: at("token_endpoint", true) as string,
			jwks_uri: at("jwks_uri", true) as string,
			...(userinfo ? { userinfo_endpoint: userinfo } : {}),
			...(endSession ? { end_session_endpoint: endSession } : {}),
			...(Array.isArray(algs) && algs.every((a) => typeof a === "string")
				? { id_token_signing_alg_values_supported: algs as string[] }
				: {}),
		};
	} catch (error) {
		console.error(`plovent: Cloudflare Access's discovery document was not read: ${String(error)}`);
		return null;
	}
}

type Profile = { sub?: string; email?: string; [claim: string]: unknown };

/**
 * The person Access names: from its ID token, once checked, where it gives
 * one naming an email; otherwise from its userinfo endpoint, for the person
 * the ID token named if there was one (a refresh asks with an access token
 * alone). Null where an ID token fails the check: no one is signed in.
 */
export function accessProfile(doc: AccessDiscovery, clientId: string) {
	const jwks = createRemoteJWKSet(new URL(doc.jwks_uri));
	const profileOf = (claims: Profile, sub: string, email: string) => ({
		...claims,
		id: sub,
		email,
		emailVerified: claims.email_verified === true,
		image: typeof claims.picture === "string" ? claims.picture : undefined,
		name: typeof claims.name === "string" ? claims.name : "",
	});
	return async (tokens: { idToken?: string; accessToken?: string }) => {
		let named: Profile | null = null;
		if (tokens.idToken) {
			try {
				({ payload: named } = await jwtVerify<Profile>(tokens.idToken, jwks, {
					issuer: doc.issuer,
					audience: clientId,
					...(doc.id_token_signing_alg_values_supported?.length
						? { algorithms: doc.id_token_signing_alg_values_supported }
						: {}),
				}));
			} catch (error) {
				console.error(`plovent: an ID token from Cloudflare Access was refused: ${String(error)}`);
				return null;
			}
			if (named.sub && named.email) return profileOf(named, named.sub, named.email);
		}
		if (!doc.userinfo_endpoint || !tokens.accessToken) return null;
		const response = await fetch(doc.userinfo_endpoint, {
			headers: { authorization: `Bearer ${tokens.accessToken}` },
		});
		if (!response.ok) return null;
		const info = (await response.json()) as Profile;
		if (!info.sub || !info.email) return null;
		// The person the ID token named, and no one else.
		if (named && info.sub !== named.sub) return null;
		return profileOf(info, info.sub, info.email);
	};
}
