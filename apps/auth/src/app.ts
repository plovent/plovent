/**
 * The app (`apps/app`), served at this Worker's root to a person signed in,
 * and its calls to the deployment's API asked as them.
 *
 * - The page: the app's one `index.html`, from this Worker's assets, at `/`
 *   and every path the Worker has no page of its own at (`isAppPath`), with
 *   the host's meta tags filled (where the deployment is, and where to sign
 *   in again). Its script, styles and fonts are assets under `/static/`,
 *   served without the Worker. Anyone not signed in is sent to sign in and
 *   back.
 * - `GET /v0`, `POST /v0/query`, reading flags, experiments and an issue's
 *   diagnosis are its
 *   calls (`APP_READS`, `@plovent/api/app-calls`), passed to the API as the person, as the recordings pages'
 *   are (`recordings.ts`): a token of its own for each call, five minutes
 *   long, its audience `/v0`, `purpose: "app"`, carrying the person's reads
 *   and projects. The API takes it on those routes and nowhere else. The
 *   page never holds a token: its session cookie, same-site, is its sign-in.
 * - A person signed in as an API token has the page and its calls only
 *   while the token lasts (`recheckSignedIn`): revoked or expired since,
 *   the page sends them to sign in again and a call is refused (401
 *   `not_signed_in`); the API unable to say, a call is refused for now (503).
 *   Anyone else is asked nothing more.
 * - Its writes have tokens of their own: the project's proxy secrets at
 *   `/v0/tokens`, for a person whose scopes allow it (`proxy-secrets.ts`),
 *   and an issue's status, severity and diagnosis and a flag's on or off
 *   (`changes.ts`), which the page offers where its `plovent-changes` meta
 *   tag names the scope.
 */

import { APP_READS, callAt } from "@plovent/api/app-calls";
import { READ_SCOPES } from "@plovent/api/scopes";

import { type Auth, BASE_PATH, tokenFinder } from "./auth.ts";
import type { Env } from "./env.ts";
import { SET_UP, notSetUp } from "./owner-link.ts";
import { parseProjects } from "./projects.ts";
import { change, changesOf, isChangeCall } from "./changes.ts";
import { isProxySecretsCall, proxySecrets } from "./proxy-secrets.ts";
import { capOf } from "./scopes.ts";
import { recheckSignedIn } from "./token-sign-in.ts";

const TOKEN_SECONDS = 300;
/** Where the app's calls go: this origin's `/v0`, where the app asks by default. */
export const APP_API = "/v0";
/** A question's body, at most: the API's own limit is larger, a question far smaller. */
const MAX_BODY = 64 * 1024;

/**
 * The page's CSP: its own scripts, styles and fonts; inline styles, as its
 * charts and lists set custom properties on elements; calls to this origin
 * alone; framed by nothing. Images from any `https:` address too, as a
 * recorded site's icon is that site's own, which the Worker does not know;
 * asked with no referrer, and no way out the frames below are not already.
 * It frames the project's site in the props
 * editor (API.md §5.67): any `https:` page (or this machine's), whose
 * hosts the Worker does not know; a framed page is another origin's, which
 * reads nothing of this one's and is heard only by its own messages, and
 * the site's Worker lets this origin alone frame it, for a session the API
 * made.
 */
const CSP = [
	"default-src 'self'",
	"script-src 'self'",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: https:",
	"font-src 'self'",
	"connect-src 'self'",
	"frame-src https: http://localhost:* http://127.0.0.1:*",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'self'",
	"frame-ancestors 'none'",
].join("; ");

/** The audience the app's token is for: the API, beside the MCP endpoint. */
export const appAudience = (env: Pick<Env, "MCP_RESOURCE">) =>
	new URL("/v0", env.MCP_RESOURCE).toString();

type User = { id: string; name: string; scopes?: string; projects?: unknown };

/** The person's reads: what of their cap the app may ask with. */
const readsOf = (user: User) =>
	capOf(user.scopes).filter((scope) => (READ_SCOPES as readonly string[]).includes(scope));

/** A token for the person, for the app's calls alone. */
async function appToken(env: Env, auth: Auth, user: User): Promise<string> {
	const projects = parseProjects(user.projects);
	const now = Math.floor(Date.now() / 1000);
	const { token } = await auth.api.signJWT({
		body: {
			payload: {
				sub: user.id,
				iss: `${env.AUTH_URL}${BASE_PATH}`,
				aud: appAudience(env),
				iat: now,
				exp: now + TOKEN_SECONDS,
				purpose: "app",
				name: user.name,
				scope: readsOf(user).join(" "),
				...(projects === null ? {} : { projects }),
			},
		},
	});
	return token;
}

const refusal = (detail: string, status: number, headers: Record<string, string> = {}) =>
	Response.json(
		{
			type: "authentication_error",
			code:
				status === 401 ? "not_signed_in" : status === 503 ? "temporarily_unavailable" : "refused",
			detail,
		},
		{ status, headers: { "cache-control": "no-store", ...headers } },
	);

/** Whether the page names its meta tag `name`. */
const meta = (name: string, content: string): HTMLRewriterElementContentHandlers => ({
	element(element) {
		if (element.getAttribute("name") === name) element.setAttribute("content", content);
	},
});

/** One of the app's calls: `/v0` and under it. */
export const isAppCall = (pathname: string) =>
	pathname === APP_API || pathname.startsWith(`${APP_API}/`);

/**
 * A path the app may route, where the Worker has no page: `/`, or segments
 * of letters, digits, `-` and `_`, none a file's name.
 */
export const isAppPath = (pathname: string) =>
	/^\/([A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*\/?)?$/.test(pathname);

/** The app: its page, or one of its calls. */
export async function app(request: Request, env: Env, auth: Auth): Promise<Response> {
	const url = new URL(request.url);
	if (isAppCall(url.pathname)) return call(request, env, auth, url);
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response(null, { status: 405, headers: { allow: "GET" } });
	}
	const session = await auth.api.getSession({ headers: request.headers });
	// Signed in as an API token since revoked: their session went with it, so sign in again.
	// Where the API cannot say, the page is served, which holds nothing: its calls are refused.
	const find = env.TOKENS ? tokenFinder(env.TOKENS) : null;
	if (!session || (await recheckSignedIn(await auth.$context, session.user, find)) === "gone") {
		const next = `${url.pathname}${url.search}`;
		return Response.redirect(
			new URL(`/sign-in?${new URLSearchParams({ next })}`, url).toString(),
			302,
		);
	}
	// Held at their account until they can sign in again, and get back in (`notSetUp`).
	if (await notSetUp(await auth.$context, session.user)) {
		return Response.redirect(new URL(SET_UP, url).toString(), 302);
	}
	// The one page, whatever the route: the app routes in the browser.
	const shell = await env.ASSETS.fetch(new URL("/", url));
	if (!shell.ok) return new Response("The app is not in this build", { status: 404 });
	const page = new HTMLRewriter()
		.on("meta", meta("plovent-deployment", new URL(env.MCP_RESOURCE).origin))
		.on("meta", meta("plovent-sign-in", "/sign-in"))
		.on("meta", meta("plovent-slack", env.SLACK_CLIENT_ID ? "/slack/install" : ""))
		.on("meta", meta("plovent-account", "/account"))
		// What the person may change from the app, so it offers no change they can't make.
		.on("meta", meta("plovent-changes", changesOf(session.user as User).join(" ") || "none"))
		.transform(shell);
	return new Response(page.body, {
		headers: {
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-store",
			"content-security-policy": CSP,
			"referrer-policy": "no-referrer",
			"x-content-type-options": "nosniff",
			"x-frame-options": "DENY",
		},
	});
}

/** The routes the app asks, and how: discovery, the questions, and reading flags and experiments. */

/** One of the page's calls, asked of the API as the person. */
async function call(request: Request, env: Env, auth: Auth, url: URL): Promise<Response> {
	const route = url.pathname.slice(APP_API.length);
	// The one write: the project's proxy secrets, with a token of their own (`proxy-secrets.ts`).
	if (isProxySecretsCall(route)) return proxySecrets(request, env, auth, route);
	// Its changes, an issue's and a flag's, with a token of their own (`changes.ts`).
	if (isChangeCall(request.method, route)) return change(request, env, auth, route);
	// The app's reads (`@plovent/api/app-calls`): any other route is none of the app's.
	// By its method first: `/experiments/estimate` is a question (`POST`) beside an experiment's path.
	const method = (
		callAt(APP_READS, request.method, route) ?? APP_READS.find((read) => read.path.test(route))
	)?.method;
	if (method === undefined) return refusal("The app asks nothing here", 404);
	if (request.method !== method) {
		return new Response(null, { status: 405, headers: { allow: method } });
	}
	// The page's own calls, not another site's: a browser says where a request came from, and a
	// question's JSON body is one no form can send.
	const site = request.headers.get("sec-fetch-site");
	if (site !== null && site !== "same-origin") {
		return refusal("Only the app's own page asks here", 403);
	}
	if (method === "POST" && !request.headers.get("content-type")?.startsWith("application/json")) {
		return refusal("A question is JSON", 415);
	}
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) return refusal("Sign in again", 401);
	if (await notSetUp(await auth.$context, session.user)) {
		return refusal(
			"Finish setting up your sign-in first, at /account: a passkey or a password",
			403,
		);
	}
	// Signed in as an API token: only while the API still has it, as their changes are (`changes.ts`).
	const signedIn = await recheckSignedIn(
		await auth.$context,
		session.user,
		env.TOKENS ? tokenFinder(env.TOKENS) : null,
	);
	if (signedIn === "gone") {
		return refusal(
			"The API token you signed in with was revoked or has expired: sign in again",
			401,
		);
	}
	if (signedIn === "unknown") {
		return refusal(
			"The API token you signed in with could not be checked: try again shortly",
			503,
			{ "retry-after": "5" },
		);
	}
	const headers = new Headers({
		authorization: `Bearer ${await appToken(env, auth, session.user as User)}`,
	});
	const project = request.headers.get("x-plovent-project");
	if (project) headers.set("x-plovent-project", project);
	let body: string | undefined;
	if (method === "POST") {
		body = await request.text();
		if (body.length > MAX_BODY) return refusal("That question is too long", 413);
		headers.set("content-type", "application/json");
	}
	const answer = await env.API.fetch(`https://api.internal/v0${route}${url.search}`, {
		method,
		headers,
		body,
	});
	// The API's answer, its body and type, and nothing it would set on another origin.
	return new Response(answer.body, {
		status: answer.status,
		headers: {
			"content-type": answer.headers.get("content-type") ?? "application/json",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			...(answer.headers.has("retry-after")
				? { "retry-after": answer.headers.get("retry-after") ?? "" }
				: {}),
		},
	});
}
