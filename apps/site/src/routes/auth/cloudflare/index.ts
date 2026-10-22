import { createFileRoute } from "@tanstack/react-router";

import { challengeOf, randomToken } from "../../../features/start/seal.ts";
import { cloudflareOf, startTrip } from "../../../features/start/session.ts";

/** "Sign in with Cloudflare": off to Cloudflare's consent, with state and a PKCE verifier kept sealed. */
export const Route = createFileRoute("/auth/cloudflare/")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const origin = new URL(request.url).origin;
				const set = cloudflareOf();
				if (!set) return Response.redirect(`${origin}/start?error=unavailable`, 302);
				const state = randomToken();
				const verifier = randomToken();
				await startTrip({ state, verifier }, set.secret);
				const url = set.cloudflare.authorizeUrl({
					state,
					challenge: await challengeOf(verifier),
					redirectUri: `${origin}/auth/cloudflare/callback`,
				});
				return new Response(null, { status: 302, headers: { Location: url } });
			},
		},
	},
});
