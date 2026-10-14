/**
 * The MCP endpoint as an OAuth protected resource (API.md §9): what an MCP
 * client needs to sign a person in instead of holding an API token.
 *
 * - It publishes its protected resource metadata (RFC 9728), naming the
 *   authorization server, at the address the spec derives from its URL.
 * - A request without a token is answered 401 with a challenge pointing
 *   there, so a client can start the authorization flow on its own.
 * - It checks what that server issues — JWTs bound to this endpoint — against
 *   the server's published keys: signature, issuer, audience and expiry. The
 *   token is never handed on; the API is called in-process with the caller it
 *   stands for.
 *
 * An API token is taken as before: OAuth is a second way in.
 */

import { createLocalJWKSet, type JSONWebKeySet, type JWTPayload, jwtVerify } from "jose";

export interface OAuthResource {
	/** This endpoint's canonical URL: every token's audience. */
	resource: string;
	/** The authorization server's issuer. */
	issuer: string;
	/** The server's published key set. */
	keys: () => Promise<JSONWebKeySet>;
	/** What it may grant, for the metadata. */
	scopes: readonly string[];
}

/** Where a resource's metadata lives: RFC 9728 inserts its path after the well-known name. */
export const metadataPath = (resource: string): string =>
	`/.well-known/oauth-protected-resource${new URL(resource).pathname.replace(/\/$/, "")}`;

/** The protected resource metadata (RFC 9728). */
export function protectedResourceMetadata(oauth: OAuthResource): Record<string, unknown> {
	return {
		resource: oauth.resource,
		authorization_servers: [oauth.issuer],
		scopes_supported: oauth.scopes,
		bearer_methods_supported: ["header"],
		resource_name: "plovent",
	};
}

/** The challenge a 401 carries (RFC 6750 and RFC 9728): where to learn how to get a token. */
export function challenge(oauth: OAuthResource, error?: "invalid_token"): string {
	const metadata = new URL(metadataPath(oauth.resource), oauth.resource).toString();
	// The reads the tools need: a client asks for what the challenge names, and the person grants what their cap allows.
	const scope = oauth.scopes.filter((name) => name !== "offline_access").join(" ");
	return `Bearer ${error ? `error="${error}", ` : ""}resource_metadata="${metadata}", scope="${scope}"`;
}

/** A JWT's three parts: how a token from the authorization server looks, where an API token does not. */
export const looksLikeJwt = (token: string): boolean => /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token);

/** Signature algorithms a key set may use here: asymmetric only. */
const ALGORITHMS = ["EdDSA", "Ed25519", "ES256", "ES384", "ES512", "RS256", "PS256"];

/** The token's claims if the server issued it for this endpoint and it still holds; null if not. */
export async function verifyAccessToken(
	token: string,
	oauth: OAuthResource,
): Promise<JWTPayload | null> {
	try {
		const keys = createLocalJWKSet(await oauth.keys());
		const { payload } = await jwtVerify(token, keys, {
			issuer: oauth.issuer,
			audience: oauth.resource,
			algorithms: ALGORITHMS,
		});
		return payload;
	} catch {
		return null;
	}
}
