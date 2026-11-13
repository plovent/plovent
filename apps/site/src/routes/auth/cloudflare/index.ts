import { createFileRoute } from "@tanstack/react-router";

import { cloudflareOf, tripTo } from "../../../features/start/session.ts";
import { asksForMore, scopesOf } from "../../../features/start/trip.ts";

/**
 * Off to Cloudflare's consent to sign in, with state and a PKCE verifier kept
 * sealed: signing in asks to read, and may not renew. A link does no more
 * than that. Installing, carrying a stopped install on or removing what it
 * made, updating a deployment, removing one and serving its capture from a
 * domain each begin from the person's own session instead
 * (features/start/server.ts), which names them in the trip. The parameters
 * that once began those from a link here (`?account=&name=&location=`,
 * `&tokens=`, `&retry=`, `&remove=`, `&update=`, `&uninstall=&confirm=`,
 * `&serve=&domain=`) are refused: a page elsewhere could send someone to such
 * a link, and Cloudflare's consent says nothing of what it would do.
 */
export const Route = createFileRoute("/auth/cloudflare/")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const url = new URL(request.url);
				const set = cloudflareOf();
				if (!set) return Response.redirect(`${url.origin}/start?error=unavailable`, 302);
				if (asksForMore(url.searchParams)) {
					// Back to where it is asked from their session: the account's screen, or the list of them.
					const account = url.searchParams.get("account");
					return Response.redirect(
						`${url.origin}/start${account ? `/${encodeURIComponent(account)}` : ""}?error=expired`,
						302,
					);
				}
				return new Response(null, {
					status: 302,
					headers: { Location: await tripTo(set, url.origin, scopesOf()) },
				});
			},
		},
	},
});
