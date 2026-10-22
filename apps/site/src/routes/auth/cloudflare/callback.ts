import { createFileRoute } from "@tanstack/react-router";

import { cloudflareOf, endTrip, startSession } from "../../../features/start/session.ts";

/**
 * Back from Cloudflare: the state checked against the sealed trip, the code
 * traded for a token, and the session started. Every failure lands on /start
 * with a reason it can say.
 */
export const Route = createFileRoute("/auth/cloudflare/callback")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const url = new URL(request.url);
				const back = (error?: string) =>
					new Response(null, {
						status: 302,
						headers: { Location: `${url.origin}/start${error ? `?error=${error}` : ""}` },
					});
				const set = cloudflareOf();
				if (!set) return back("unavailable");
				const trip = await endTrip(set.secret);
				const code = url.searchParams.get("code");
				if (url.searchParams.get("error")) return back("declined");
				if (!trip || !code || url.searchParams.get("state") !== trip.state) return back("expired");
				try {
					const grant = await set.cloudflare.exchange({
						code,
						verifier: trip.verifier,
						redirectUri: `${url.origin}/auth/cloudflare/callback`,
					});
					const person = await set.cloudflare.person(grant.token);
					await startSession({ person, token: grant.token }, grant.expiresAt, set.secret);
					return back();
				} catch {
					return back("failed");
				}
			},
		},
	},
});
