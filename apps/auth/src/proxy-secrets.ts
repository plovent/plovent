/**
 * The app's one write: the project's proxy secrets (API.md §8), which the
 * Install screen lists, issues and revokes, asked of the API as the person.
 *
 * - `GET /v0/tokens` lists them, `POST /v0/tokens` issues one from
 *   `{ "label": "…" }`, and an `expires_at` where it names one (never,
 *   unless it does), sent on as `"scopes": ["capture:proxy"]` and nothing
 *   else, and `DELETE /v0/tokens/{id}` revokes one.
 * - Only for a person whose own scopes hold `token:write` and
 *   `project:write`, what the API asks of anyone issuing one; anyone else
 *   is told so (403 `missing_scope`), no token made, and the app shows how
 *   to issue one with the API instead.
 * - A token of its own for each call: five minutes long, its audience
 *   `/v0/tokens`, `purpose: "proxy_secrets"`, carrying those two scopes and
 *   the person's projects. The API takes it on these three routes alone,
 *   and for proxy secrets alone (`apps/edge-self/src/app-page.ts`): it
 *   lists no other token, issues nothing but `capture:proxy` and revokes
 *   no other token.
 * - From the app's page alone. Its session cookie is same-site, and a
 *   request another site's page makes says so (`Sec-Fetch-Site`); an issue
 *   or a revocation must also carry the deployment's own `Origin`, as the
 *   approval page's decision does, and an issue is JSON, which no form
 *   sends. A person signed in as an API token acts only while it lasts
 *   (`recheckSignedIn`).
 */

import { type Auth, BASE_PATH, tokenFinder } from "./auth.ts";
import type { Env } from "./env.ts";
import { notSetUp } from "./owner-link.ts";
import { parseProjects } from "./projects.ts";
import { APP_WRITES, parseScopes } from "./scopes.ts";
import { recheckSignedIn } from "./token-sign-in.ts";

const TOKEN_SECONDS = 300;
/** A proxy secret's one scope, the only one the app issues. */
const PROXY_SCOPE = "capture:proxy";
/** A token's id, as the API makes one: what a revocation names. */
const TOKEN_ID = /^tok_[0-9a-f]{20}$/;
/** An issue's body, at most: a label is 40 characters. */
const MAX_BODY = 4 * 1024;

/** The audience the token is for: the API's tokens, beside the MCP endpoint. */
export const proxySecretsAudience = (env: Pick<Env, "MCP_RESOURCE">) =>
	new URL("/v0/tokens", env.MCP_RESOURCE).toString();

type User = { id: string; name: string; email: string; scopes?: string; projects?: unknown };

/** Whether a route under `/v0` is one of these: `/tokens`, or `/tokens/{id}`. */
export const isProxySecretsCall = (route: string) =>
	route === "/tokens" || route.startsWith("/tokens/");

const refusal = (status: number, code: string, detail: string, headers = {}) =>
	Response.json(
		{
			type: status === 401 ? "authentication_error" : "permission_denied",
			code,
			detail,
		},
		{ status, headers: { "cache-control": "no-store", ...headers } },
	);

/** Whether the person's own scopes hold what managing proxy secrets needs. */
export const managesProxySecrets = (user: Pick<User, "scopes">) => {
	const held = parseScopes(user.scopes);
	return APP_WRITES.every((scope) => held.includes(scope));
};

/** A token for the person, for managing the project's proxy secrets alone. */
async function proxySecretsToken(env: Env, auth: Auth, user: User): Promise<string> {
	const projects = parseProjects(user.projects);
	const now = Math.floor(Date.now() / 1000);
	const { token } = await auth.api.signJWT({
		body: {
			payload: {
				sub: user.id,
				iss: `${env.AUTH_URL}${BASE_PATH}`,
				aud: proxySecretsAudience(env),
				iat: now,
				exp: now + TOKEN_SECONDS,
				purpose: "proxy_secrets",
				name: user.name,
				scope: APP_WRITES.join(" "),
				...(projects === null ? {} : { projects }),
			},
		},
	});
	return token;
}

/** What an issue names, its label and when it expires, alone: anything else asked for is refused. */
function issueOf(body: unknown): { label: string; expires_at?: string } | Response {
	if (!body || typeof body !== "object" || Array.isArray(body))
		return refusal(400, "invalid_value", 'Send `{ "label": "…" }`');
	const { label, scopes, expires_at, ...rest } = body as Record<string, unknown>;
	if (Object.keys(rest).length > 0)
		return refusal(
			400,
			"invalid_value",
			`The app issues proxy secrets alone, named by their label and when they expire: not ${Object.keys(
				rest,
			)
				.map((key) => `\`${key}\``)
				.join(", ")}`,
		);
	if (
		scopes !== undefined &&
		!(Array.isArray(scopes) && scopes.length === 1 && scopes[0] === PROXY_SCOPE)
	)
		return refusal(
			400,
			"invalid_value",
			"The app issues proxy secrets alone, `capture:proxy`: issue any other token with the API",
		);
	if (typeof label !== "string" || label.trim() === "")
		return refusal(400, "invalid_value", "Name the proxy it is for, as its label");
	// The API says whether it is a time to come (§8); never, where it names none.
	if (expires_at === undefined || expires_at === null) return { label: label.trim() };
	if (typeof expires_at !== "string" || Number.isNaN(Date.parse(expires_at)))
		return refusal(400, "invalid_value", "`expires_at` is a time, or left out for never");
	return { label: label.trim(), expires_at };
}

/** One of the app's proxy-secret calls, asked of the API as the person. */
export async function proxySecrets(
	request: Request,
	env: Env,
	auth: Auth,
	route: string,
): Promise<Response> {
	const id = route.slice("/tokens/".length);
	const methods = route === "/tokens" ? ["GET", "POST"] : TOKEN_ID.test(id) ? ["DELETE"] : [];
	if (methods.length === 0) return refusal(404, "not_found", "The app asks nothing here");
	if (!methods.includes(request.method)) {
		return new Response(null, { status: 405, headers: { allow: methods.join(", ") } });
	}
	// The page's own calls, not another site's: what the browser says of where they came from.
	const site = request.headers.get("sec-fetch-site");
	if (site !== null && site !== "same-origin") {
		return refusal(403, "refused", "Only the app's own page asks here");
	}
	// A change says the deployment's own origin, as the approval page's decision does.
	if (request.method !== "GET" && request.headers.get("origin") !== new URL(env.AUTH_URL).origin) {
		return refusal(403, "refused", "Only the app's own page changes proxy secrets");
	}
	if (
		request.method === "POST" &&
		!request.headers.get("content-type")?.startsWith("application/json")
	) {
		return refusal(415, "unsupported_media_type", "A proxy secret is asked for as JSON");
	}
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) return refusal(401, "not_signed_in", "Sign in again");
	if (await notSetUp(await auth.$context, session.user)) {
		return refusal(
			403,
			"not_set_up",
			"Finish setting up your sign-in first, at /account: a passkey or a password, and recovery codes",
		);
	}
	const user = session.user as User;
	const signedIn = await recheckSignedIn(
		await auth.$context,
		user,
		env.TOKENS ? tokenFinder(env.TOKENS) : null,
	);
	if (signedIn === "gone") {
		return refusal(
			401,
			"not_signed_in",
			"The API token you signed in with was revoked or has expired: sign in again",
		);
	}
	if (signedIn === "unknown") {
		return refusal(
			503,
			"temporarily_unavailable",
			"The API token you signed in with could not be checked: try again shortly",
			{ "retry-after": "5" },
		);
	}
	if (!managesProxySecrets(user)) {
		return refusal(
			403,
			"missing_scope",
			"Managing proxy secrets needs `token:write` and `project:write`, which your account does not hold",
		);
	}
	let body: string | undefined;
	if (request.method === "POST") {
		const text = await request.text();
		if (text.length > MAX_BODY) return refusal(413, "too_large", "That is too long for a label");
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return refusal(400, "invalid_json", "That is not JSON");
		}
		const issue = issueOf(parsed);
		if (issue instanceof Response) return issue;
		body = JSON.stringify({ ...issue, scopes: [PROXY_SCOPE] });
	}
	const headers = new Headers({
		authorization: `Bearer ${await proxySecretsToken(env, auth, user)}`,
	});
	const project = request.headers.get("x-plovent-project");
	if (project) headers.set("x-plovent-project", project);
	if (body !== undefined) headers.set("content-type", "application/json");
	const answer = await env.API.fetch(`https://api.internal/v0${route}`, {
		method: request.method,
		headers,
		body,
	});
	// The API's answer, its body and type, and nothing it would set on another origin.
	return new Response(answer.body, {
		status: answer.status,
		headers: {
			...(answer.headers.has("content-type")
				? { "content-type": answer.headers.get("content-type") ?? "" }
				: {}),
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
		},
	});
}
