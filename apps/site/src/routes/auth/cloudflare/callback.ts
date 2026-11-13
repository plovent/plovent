import { createFileRoute } from "@tanstack/react-router";

import {
	cloudflareOf,
	endTrip,
	sealServed,
	startSession,
} from "../../../features/start/session.ts";
import { backFrom, land } from "../../../features/start/trip.ts";
import { reportError } from "../../../lib/report.ts";

/**
 * Back from Cloudflare: the state checked against the sealed trip, then the
 * trip's end met (features/start/trip.ts's `land`): the code traded for a
 * token, and signing in's session started, or the run the person began from
 * their session set going, the browser sent to its progress. A sign-in given
 * to a run is the run's, which lets go of it when it stops: it never becomes
 * the session's, which stays as it was. Every failure lands on a page with a
 * reason it can say, an install's form as it was left.
 */
export const Route = createFileRoute("/auth/cloudflare/callback")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const url = new URL(request.url);
				const to = (path: string) =>
					new Response(null, { status: 302, headers: { Location: `${url.origin}${path}` } });
				const set = cloudflareOf();
				if (!set) return to("/start?error=unavailable");
				const trip = await endTrip(set.secret);
				const code = url.searchParams.get("code");
				if (url.searchParams.get("error")) return to(backFrom(trip, "declined"));
				if (!trip || !code || url.searchParams.get("state") !== trip.state)
					return to(backFrom(trip, "expired"));
				const landing = await land(
					set.cloudflare,
					trip,
					code,
					`${url.origin}/auth/cloudflare/callback`,
					reportError,
				);
				if (landing.session)
					await startSession(
						{ person: landing.session.person, token: landing.session.token },
						landing.session.expiresAt,
						set.secret,
					);
				// Said in the address, sealed, so the account's screen shows only what was served.
				if (landing.served)
					return to(
						`${landing.to}?${new URLSearchParams({
							served: await sealServed(landing.served, set.secret),
						})}`,
					);
				return to(landing.to);
			},
		},
	},
});
