/**
 * Cloudflare's OAuth token endpoint, as signing in and an install use it:
 * trading a code for a token, renewing a token by its refresh token, and
 * revoking a refresh token, which takes the tokens it made with it. Each
 * call carries the client's secret by HTTP Basic. Cloudflare rotates a
 * refresh token each time it is used, and a used one ends the whole chain,
 * so what a renewal hands back replaces what went in.
 */

export const DASH = "https://dash.cloudflare.com";

/** Asked for beside an install's scopes, so an install can renew its token (never at sign-in). */
export const RENEW_SCOPE = "offline_access";

/** How long a token lasts at most, whatever Cloudflare allows: Cloudflare's own hour. */
const TOKEN_MS = 60 * 60_000;

export interface Client {
	clientId: string;
	clientSecret: string;
}

/** What the token endpoint hands over. */
export interface Tokens {
	token: string;
	/** Ms since the epoch. */
	expiresAt: number;
	/** Present where `offline_access` was granted. */
	refreshToken?: string;
	scopes: string[];
}

/** Why the token endpoint said no: lapsed or revoked where `lapsed`, otherwise maybe for now. */
export class TokenError extends Error {
	readonly lapsed: boolean;

	constructor(message: string, lapsed: boolean) {
		super(message);
		this.lapsed = lapsed;
	}
}

type Fetch = typeof fetch;

async function post(client: Client, path: string, body: Record<string, string>, fetcher: Fetch) {
	try {
		return await fetcher(`${DASH}${path}`, {
			method: "POST",
			headers: {
				Authorization: `Basic ${btoa(`${client.clientId}:${client.clientSecret}`)}`,
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
			},
			body: new URLSearchParams(body),
		});
	} catch {
		throw new TokenError("Cloudflare couldn't be reached", false);
	}
}

/** The refusals under 500 that are for now, as a busy 5xx is: none of them judged the token. */
const FOR_NOW: ReadonlySet<number> = new Set([408, 425, 429]);

/** A grant from the token endpoint, its token's life capped at an hour. */
export async function tokensFrom(
	client: Client,
	body: Record<string, string>,
	fetcher: Fetch,
	now: number,
): Promise<Tokens> {
	const response = await post(client, "/oauth2/token", body, fetcher);
	const json = (await response.json().catch(() => null)) as {
		access_token?: string;
		expires_in?: number;
		refresh_token?: string;
		scope?: string;
	} | null;
	if (!response.ok || !json?.access_token)
		// OAuth's 400 (invalid_grant) and 401: the refresh token is spent, revoked or lapsed. Busy
		// (5xx), rate limited (429) or too slow or early to be taken (408, 425) says nothing of the
		// token, which a request Cloudflare never took has not spent: maybe for now, asked again.
		throw new TokenError(
			"Cloudflare didn't hand over a token",
			response.status < 500 && !FOR_NOW.has(response.status),
		);
	return {
		token: json.access_token,
		expiresAt: now + Math.min((json.expires_in ?? 3600) * 1000, TOKEN_MS),
		...(json.refresh_token ? { refreshToken: json.refresh_token } : {}),
		scopes: (json.scope ?? "").split(" ").filter(Boolean),
	};
}

/** A fresh token for a refresh token, and the refresh token that replaces it. */
export const renew = (client: Client, refreshToken: string, fetcher: Fetch, now: number) =>
	tokensFrom(client, { grant_type: "refresh_token", refresh_token: refreshToken }, fetcher, now);

/**
 * Revokes a refresh token, and the tokens made from it; or, where a grant
 * has none, its token alone (`hint`). Whether Cloudflare agreed.
 */
export async function revoke(
	client: Client,
	token: string,
	fetcher: Fetch,
	hint: "refresh_token" | "access_token" = "refresh_token",
) {
	try {
		const response = await post(
			client,
			"/oauth2/revoke",
			{ token, token_type_hint: hint },
			fetcher,
		);
		return response.ok;
	} catch {
		return false;
	}
}
