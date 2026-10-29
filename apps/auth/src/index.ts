/**
 * The auth Worker: where people sign in and use the app, and the
 * authorization server MCP clients send them to (API.md §9). Every
 * deployment has one, at the deployment's own address (`AUTH_URL`): the
 * deployment's Worker hands it a person's pages through its binding
 * (`apps/edge-self/src/app-page.ts`), and this Worker's own address sends
 * people there.
 *
 * `/api/auth/*` is Better Auth; the pages are `pages.ts`, the app `app.ts`; and the server's
 * metadata is published where RFC 8414 puts it for an issuer with a path,
 * `/.well-known/oauth-authorization-server/api/auth`, and at the root for
 * clients that look there.
 */

import { app, isAppCall, isAppPath } from "./app.ts";
import { authFor, BASE_PATH } from "./auth.ts";
import type { Env } from "./env.ts";
import { approvalPage, decide } from "./approvals.ts";
import { account, consent, setup, signIn, welcome } from "./pages.ts";
import { recordings } from "./recordings.ts";

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
	});

/** The app's stylesheet, as its page names it: read once an isolate. */
let stylesheet: Promise<string | null> | undefined;

function stylesheetOf(env: Env, url: URL): Promise<string | null> {
	stylesheet ??= env.ASSETS.fetch(new URL("/", url))
		.then(async (response) => {
			const html = await response.text();
			return /<link rel="stylesheet"[^>]*href="(\/_app\/[^"]+\.css)"/.exec(html)?.[1] ?? null;
		})
		.catch(() => {
			stylesheet = undefined;
			return null;
		});
	return stylesheet;
}

/**
 * This Worker's pages (`pages.ts`), dressed as the app: its stylesheet,
 * where its own `<meta name="plovent-page">` stands, for the app's colours
 * and type.
 */
async function dressed(response: Response, env: Env, url: URL): Promise<Response> {
	if (!response.headers.get("content-type")?.startsWith("text/html")) return response;
	const href = await stylesheetOf(env, url);
	if (!href) return response;
	return new HTMLRewriter()
		.on('meta[name="plovent-page"]', {
			element(element) {
				element.replace(`<link rel="stylesheet" href="${href}">`, { html: true });
			},
		})
		.transform(response);
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		return dressed(await route(request, env, url), env, url);
	},
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, url: URL): Promise<Response> {
	const home = new URL(env.AUTH_URL);
	// Asked at this Worker's own address: the deployment's, the one people use.
	if (url.origin !== home.origin) {
		return Response.redirect(new URL(url.pathname + url.search, home).toString(), 308);
	}
	const path = url.pathname;
	// The app's files and the player's, asked through the binding, which comes to the code first.
	if (path.startsWith("/_app/") || path.startsWith("/assets/") || path === "/mark.png") {
		return env.ASSETS.fetch(request);
	}
	const auth = authFor(env);
	if (
		path === "/.well-known/oauth-authorization-server" ||
		path === `/.well-known/oauth-authorization-server${BASE_PATH}`
	) {
		return json(await auth.api.getOAuthServerConfig({ headers: request.headers }));
	}
	if (path === BASE_PATH || path.startsWith(`${BASE_PATH}/`)) return auth.handler(request);
	// A change request's decision, posted from its approval page (API.md §5.45).
	if (path === "/approve" && request.method === "POST") return decide(request, env, auth);
	// The app's calls to the API, as the person.
	if (isAppCall(path)) return app(request, env, auth);
	if (request.method !== "GET")
		return new Response(null, { status: 405, headers: { allow: "GET" } });
	// A session recording, its player's data, and the project's recordings (API.md §9).
	if (path === "/recordings" || path.startsWith("/recordings/")) {
		return recordings(request, env, auth);
	}
	switch (path) {
		case "/sign-in":
			return signIn(env);
		case "/consent":
			return consent(request, env, auth);
		case "/account":
			return account(request, auth);
		case "/setup":
			return setup();
		case "/approve":
			return approvalPage(request, env, auth);
		case "/welcome":
			return welcome();
		default:
			// The app, at every path that is none of the Worker's own pages.
			return isAppPath(path) ? app(request, env, auth) : new Response("Not found", { status: 404 });
	}
}
