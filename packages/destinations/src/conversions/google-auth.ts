/**
 * An access token for Google's Data Manager API from the customer's own
 * service account's key, by OAuth 2.0's JWT bearer grant (RFC 7523, as
 * Google's server-to-server guide has it): a JWT naming the account, the
 * `https://www.googleapis.com/auth/datamanager` scope and Google's token
 * endpoint, signed RS256 with the key's private key, exchanged at
 * `https://oauth2.googleapis.com/token` for an hour's token. Kept in the
 * isolate until five minutes before it expires, by the account and a hash
 * of its key, so a key replaced is a token asked again.
 *
 * The token endpoint is always Google's own, never the key file's
 * `token_uri`, so a key written by anyone else sends its signed assertion
 * nowhere else. Service accounts need no OAuth app verification; the
 * account's email is granted access in Google Ads and holds Service Usage
 * Consumer on its project ([set up access](https://developers.google.com/data-manager/api/get-started/set-up-access)).
 */

import { attemptFetch, type Fetcher } from "../fetch.ts";
import { sha256Hex } from "./normalize.ts";
import { isObject, parsed } from "./platform.ts";

export const DATA_MANAGER_SCOPE = "https://www.googleapis.com/auth/datamanager";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

export interface ServiceAccountKey {
	client_email: string;
	private_key: string;
}

/** A service account's key as the destination keeps it: the JSON Google gives, as text or as an object. */
export function serviceAccountKeyOf(value: unknown): ServiceAccountKey | string {
	let key: unknown = value;
	if (typeof value === "string") {
		try {
			key = JSON.parse(value) as unknown;
		} catch {
			return "`service_account_key` is the JSON key file Google gives for a service account";
		}
	}
	if (
		!isObject(key) ||
		typeof key.client_email !== "string" ||
		typeof key.private_key !== "string" ||
		!key.private_key.includes("PRIVATE KEY")
	)
		return "`service_account_key` holds `client_email` and `private_key`: the JSON key file Google gives";
	return { client_email: key.client_email, private_key: key.private_key };
}

const base64Url = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
const encoded = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)));

/** A PEM's PKCS #8 bytes. */
function pemBytes(pem: string): Uint8Array {
	const body = pem
		.replace(/-----BEGIN [^-]+-----/, "")
		.replace(/-----END [^-]+-----/, "")
		.replace(/\\n/g, "")
		.replace(/\s+/g, "");
	return Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
}

/** The signed assertion the token endpoint takes. */
export async function signedAssertion(key: ServiceAccountKey, nowMs: number): Promise<string> {
	const iat = Math.floor(nowMs / 1000);
	const unsigned = `${encoded({ alg: "RS256", typ: "JWT" })}.${encoded({
		iss: key.client_email,
		scope: DATA_MANAGER_SCOPE,
		aud: GOOGLE_TOKEN_URL,
		iat,
		exp: iat + 3600,
	})}`;
	const signing = await crypto.subtle.importKey(
		"pkcs8",
		pemBytes(key.private_key),
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"RSASSA-PKCS1-v1_5",
		signing,
		new TextEncoder().encode(unsigned),
	);
	return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}

const tokens = new Map<string, { token: string; until: number }>();

/** Forgets every token kept: for tests. */
export function forgetGoogleTokens(): void {
	tokens.clear();
}

/** An access token for the key, or why there is none. */
export async function googleAccessToken(
	key: ServiceAccountKey,
	deps: { fetch: Fetcher; now: () => number },
): Promise<{ token: string } | { error: string }> {
	const cacheKey = `${key.client_email}\u0000${await sha256Hex(key.private_key)}`;
	const kept = tokens.get(cacheKey);
	if (kept && kept.until > deps.now()) return { token: kept.token };
	let assertion: string;
	try {
		assertion = await signedAssertion(key, deps.now());
	} catch (error) {
		return {
			error: `the service account's private key cannot sign: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const fetched = await attemptFetch(deps.fetch, {
		url: GOOGLE_TOKEN_URL,
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
			assertion,
		}).toString(),
	});
	const body = parsed(fetched.text);
	if (fetched.status !== 200 || !isObject(body) || typeof body.access_token !== "string") {
		const why = isObject(body)
			? String(body.error_description ?? body.error ?? "")
			: (fetched.error?.message ?? "");
		return {
			error: `Google refused the service account (${fetched.status ?? "no answer"}): ${why}`,
		};
	}
	const seconds = typeof body.expires_in === "number" ? body.expires_in : 3600;
	tokens.set(cacheKey, { token: body.access_token, until: deps.now() + (seconds - 300) * 1000 });
	return { token: body.access_token };
}
