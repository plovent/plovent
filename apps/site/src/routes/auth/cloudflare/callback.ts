import { createFileRoute } from "@tanstack/react-router";

import {
	CloudflareError,
	mayInstall,
	mayMakeTokens,
	NeedsWorkersPaid,
} from "../../../features/start/cloudflare.ts";
import { branchOf, nameProblem } from "../../../features/start/journey.ts";
import { cloudflareOf, endTrip, startSession } from "../../../features/start/session.ts";

/**
 * Back from Cloudflare: the state checked against the sealed trip, the code
 * traded for a token, and the session started. Back from Install's consent,
 * the install starts here and the browser goes to its progress; back from
 * carrying one on, at its tokens or after a failure, the stopped install
 * carries on with the fresh sign-in. Every failure lands
 * on a page with a reason it can say, an install's form as it was left.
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
				const install = trip?.install;
				const carry = trip?.carry;
				// Back where the person came from, with why, and an install's form as they left it.
				const back = (error: string) => {
					if (carry)
						return to(
							`/start/${carry.accountId}/install/${encodeURIComponent(carry.installId)}?error=${error}`,
						);
					if (install)
						return to(
							`/start/${install.accountId}?${new URLSearchParams({ error, name: install.name, location: install.location })}`,
						);
					return to(`/start?error=${error}`);
				};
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
					const canInstall = mayInstall(grant.scopes);
					const canMakeTokens = mayMakeTokens(grant.scopes);
					await startSession(
						{ person, token: grant.token, canMakeTokens },
						grant.expiresAt,
						set.secret,
					);
					if (carry) {
						// Cloudflare shows the token scope switched off; left so, nothing is made.
						if (carry.tokens && !canMakeTokens) return back("tokens-off");
						if (!canInstall) return back("narrowed");
						const id = await set.cloudflare.carryOn(grant, carry.accountId, carry.installId);
						return to(`/start/${carry.accountId}/install/${encodeURIComponent(id)}`);
					}
					if (!install) return to("/start");
					// Switched off on Cloudflare's screen, the install's permissions weren't granted.
					if (!canInstall) return back("narrowed");
					const account = (await set.cloudflare.accounts(grant.token)).find(
						(one) => one.id === install.accountId,
					);
					if (
						!account ||
						branchOf(account).kind !== "install" ||
						nameProblem(install.name, account)
					)
						return back("unavailable-install");
					const id = await set.cloudflare.install(grant, account, install);
					return to(`/start/${account.id}/install/${encodeURIComponent(id)}`);
				} catch (error) {
					// Found at the install's first step, before anything was made: the upgrade screen.
					if (error instanceof NeedsWorkersPaid && install)
						return to(`/start/${install.accountId}?needs=workers-paid`);
					return back(error instanceof CloudflareError ? "refused" : "failed");
				}
			},
		},
	},
});
