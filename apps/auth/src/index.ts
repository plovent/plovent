/**
 * The auth Worker: the authorization server MCP clients send people to
 * (API.md §9). Optional — a deployment without it takes API tokens alone.
 *
 * `/api/auth/*` is Better Auth; the pages are `pages.ts`; and the server's
 * metadata is published where RFC 8414 puts it for an issuer with a path,
 * `/.well-known/oauth-authorization-server/api/auth`, and at the root for
 * clients that look there.
 */

import { authFor, BASE_PATH } from "./auth.ts";
import type { Env } from "./env.ts";
import { approvalPage, decide } from "./approvals.ts";
import { account, consent, setup, signIn } from "./pages.ts";
import { recordings } from "./recordings.ts";

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
	});

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const auth = authFor(env);
		const path = url.pathname;
		if (
			path === "/.well-known/oauth-authorization-server" ||
			path === `/.well-known/oauth-authorization-server${BASE_PATH}`
		) {
			return json(await auth.api.getOAuthServerConfig({ headers: request.headers }));
		}
		if (path === BASE_PATH || path.startsWith(`${BASE_PATH}/`)) return auth.handler(request);
		// A change request's decision, posted from its approval page (API.md §5.45).
		if (path === "/approve" && request.method === "POST") return decide(request, env, auth);
		if (request.method !== "GET")
			return new Response(null, { status: 405, headers: { allow: "GET" } });
		// A session recording, its player's data, and the project's recordings (API.md §9).
		if (path === "/recordings" || path.startsWith("/recordings/")) {
			return recordings(request, env, auth);
		}
		switch (path) {
			case "/":
				return Response.redirect(new URL("/account", url).toString(), 302);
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
			default:
				return new Response("Not found", { status: 404 });
		}
	},
} satisfies ExportedHandler<Env>;
