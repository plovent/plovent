/**
 * The auth Worker's own question about API tokens (API.md §9), as the
 * `Tokens` entrypoint answers it: whether the token a person signed in with
 * is still live, asked by its id at consent, at each token issued and each
 * refresh, since the auth Worker keeps no copy of the token. Only a Worker on
 * this account can hold a binding to the entrypoint.
 *
 * `GET /<id>` answers the token's id, label, scopes, projects and limits,
 * or 404 where it was revoked, has expired or never was: asked of the token
 * object itself, never a location's cached copy, so a revocation is seen at
 * once. Nothing else, and never a token's hash.
 */

import type { TokenStore } from "@plovent/api";

/** An issued token's id, as `newTokenId` makes them. */
const TOKEN_ID = /^tok_[0-9a-f]{1,64}$/;

const gone = () => Response.json({ error: "no such token" }, { status: 404 });

/** The answer to one question: `store` the token object, `defaultProject` the deployment's. */
export async function tokenCheck(
	request: Request,
	store: TokenStore | undefined,
	defaultProject: string,
	now: number,
): Promise<Response> {
	const id = new URL(request.url).pathname.slice(1);
	if (request.method !== "GET" || !TOKEN_ID.test(id) || !store) return gone();
	const found = await store.find(id, now);
	if (!found) return gone();
	return Response.json({
		id: found.id,
		label: found.label,
		scopes: found.scopes,
		// One issued before tokens had projects acts on the default (§3.2).
		projects: found.projects ?? [defaultProject],
		limited: found.limited,
	});
}
