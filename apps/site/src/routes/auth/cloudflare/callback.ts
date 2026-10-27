import { createFileRoute } from "@tanstack/react-router";

import {
	CloudflareError,
	InstallRefused,
	mayInstall,
	mayMakeTokens,
	NeedsWorkersPaid,
} from "../../../features/start/cloudflare.ts";
import { branchOf, nameProblem } from "../../../features/start/journey.ts";
import { cloudflareOf, endTrip, sessionOf, startSession } from "../../../features/start/session.ts";

/**
 * Back from Cloudflare: the state checked against the sealed trip, the code
 * traded for a token, and the session started. Back from Install's consent,
 * the install starts here and the browser goes to its progress; back from
 * carrying one on, at its tokens or after a failure, the stopped install
 * carries on with the fresh sign-in; back from removing one, it removes what
 * it made. A sign-in given to an install is the install's, which lets go of
 * it when it stops: the person's own session, where they have one, stays
 * theirs. Every failure lands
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
				const back = (error: string, taken: readonly string[] = []) => {
					if (carry)
						return to(
							`/start/${carry.accountId}/install/${encodeURIComponent(carry.installId)}?error=${error}`,
						);
					if (install)
						return to(
							`/start/${install.accountId}?${new URLSearchParams({
								error,
								name: install.name,
								location: install.location,
								...(taken.length > 0 ? { taken: taken.join(",") } : {}),
							})}`,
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
					const own = await sessionOf(set.secret);
					if ((!install && !carry) || own?.person.id !== person.id)
						await startSession(
							{ person, token: grant.token, canMakeTokens },
							grant.expiresAt,
							set.secret,
						);
					if (carry) {
						// Cloudflare shows the token scope switched off; left so, nothing is made.
						if (carry.tokens && !canMakeTokens) return back("tokens-off");
						if (!canInstall) return back("narrowed");
						if (carry.remove) {
							await set.cloudflare.remove(grant, carry.accountId, carry.installId, person.id);
							return to(`/start/${carry.accountId}/install/${encodeURIComponent(carry.installId)}`);
						}
						const id = await set.cloudflare.carryOn(
							grant,
							carry.accountId,
							carry.installId,
							person.id,
						);
						return to(`/start/${carry.accountId}/install/${encodeURIComponent(id)}`);
					}
					if (!install) return to("/start");
					// Switched off on Cloudflare's screen, the install's permissions weren't granted.
					if (!canInstall) return back("narrowed");
					if (!canMakeTokens) return back("tokens-off");
					const account = (await set.cloudflare.accounts(grant.token)).find(
						(one) => one.id === install.accountId,
					);
					if (
						!account ||
						branchOf(account).kind !== "install" ||
						nameProblem(install.name, account)
					)
						return back("unavailable-install");
					const id = await set.cloudflare.install(grant, account, { ...install, by: person.id });
					return to(`/start/${account.id}/install/${encodeURIComponent(id)}`);
				} catch (error) {
					// Found at the install's first step, before anything was made: the upgrade screen.
					if (error instanceof NeedsWorkersPaid && install)
						return to(`/start/${install.accountId}?needs=workers-paid`);
					// Refused before anything was made, for a reason the form can say.
					if (error instanceof InstallRefused) return back(error.code, error.taken);
					return back(error instanceof CloudflareError ? "refused" : "failed");
				}
			},
		},
	},
});
