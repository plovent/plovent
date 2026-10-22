import { createFileRoute } from "@tanstack/react-router";

import { INSTALL_SCOPES, SIGN_IN_SCOPES } from "../../../features/start/cloudflare.ts";
import { LOCATIONS } from "../../../features/start/journey.ts";
import { challengeOf, randomToken } from "../../../features/start/seal.ts";
import { cloudflareOf, type PendingInstall, startTrip } from "../../../features/start/session.ts";

/**
 * Off to Cloudflare's consent, with state and a PKCE verifier kept sealed.
 * Signing in asks to read; `?account=&name=&location=`, sent by Install,
 * asks for what installing takes as well, and the callback starts it.
 */
export const Route = createFileRoute("/auth/cloudflare/")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const url = new URL(request.url);
				const set = cloudflareOf();
				if (!set) return Response.redirect(`${url.origin}/start?error=unavailable`, 302);
				const install = pendingOf(url.searchParams);
				const state = randomToken();
				const verifier = randomToken();
				await startTrip({ state, verifier, ...(install ? { install } : {}) }, set.secret);
				const location = set.cloudflare.authorizeUrl({
					state,
					challenge: await challengeOf(verifier),
					redirectUri: `${url.origin}/auth/cloudflare/callback`,
					scopes: install ? [...SIGN_IN_SCOPES, ...INSTALL_SCOPES] : SIGN_IN_SCOPES,
				});
				return new Response(null, { status: 302, headers: { Location: location } });
			},
		},
	},
});

/** The install Install asked for, or none: the callback checks it again before starting it. */
function pendingOf(params: URLSearchParams): PendingInstall | undefined {
	const accountId = params.get("account");
	const name = params.get("name");
	const location = LOCATIONS.find((one) => one.id === params.get("location"))?.id;
	if (!accountId || !name || !location) return undefined;
	return { accountId, name, location };
}
