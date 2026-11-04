import { createFileRoute } from "@tanstack/react-router";

import {
	DOMAIN_SCOPES,
	INSTALL_SCOPES,
	SIGN_IN_SCOPES,
	TRAFFIC_SCOPES,
	TAG_SCOPES,
	TOKEN_SCOPES,
} from "../../../features/start/cloudflare.ts";
import { domainOf } from "../../../features/start/installer/capture.ts";
import { RENEW_SCOPE } from "../../../features/start/installer/oauth.ts";
import { LOCATIONS } from "../../../features/start/journey.ts";
import { challengeOf, randomToken } from "../../../features/start/seal.ts";
import { cloudflareOf, type PendingInstall, startTrip } from "../../../features/start/session.ts";

/**
 * Off to Cloudflare's consent, with state and a PKCE verifier kept sealed.
 * Signing in asks to read; `?account=&name=&location=`, sent by Install,
 * asks for all installing takes, its tokens' included, and the callback
 * starts it; `?account=&tokens=<install>`, from an install waiting on its
 * tokens, or `?account=&retry=<install>`, from one that failed, asks for the
 * same, and the callback carries the install on; `?account=&remove=<install>`
 * asks for the same, to remove what a stopped install made;
 * `?account=&update=<deployment>` asks for the same, to update it; and
 * `?account=&uninstall=<deployment>&confirm=<its name, typed>[&data=1]`, to
 * remove it, its data too where asked: not without its name typed, asking
 * besides for the zone scopes, to take any route serving its capture; and
 * `?account=&serve=<deployment>&domain=<domain>`, to serve its capture from
 * one of the account's domains: Workers Admin and the zone scopes only.
 */
export const Route = createFileRoute("/auth/cloudflare/")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const url = new URL(request.url);
				const set = cloudflareOf();
				if (!set) return Response.redirect(`${url.origin}/start?error=unavailable`, 302);
				const install = pendingOf(url.searchParams);
				const carry = carryOf(url.searchParams);
				const update = updateOf(url.searchParams);
				const uninstall = uninstallOf(url.searchParams);
				const serve = serveOf(url.searchParams);
				if (serve === "no-domain")
					return Response.redirect(
						`${url.origin}/start/${encodeURIComponent(url.searchParams.get("account") ?? "")}?error=no-domain`,
						302,
					);
				if (uninstall === "unconfirmed")
					return Response.redirect(
						`${url.origin}/start/${encodeURIComponent(url.searchParams.get("account") ?? "")}?error=unconfirmed`,
						302,
					);
				const state = randomToken();
				const verifier = randomToken();
				await startTrip(
					{
						state,
						verifier,
						...(install ? { install } : {}),
						...(carry ? { carry } : {}),
						...(update ? { update } : {}),
						...(uninstall ? { uninstall } : {}),
						...(serve ? { serve } : {}),
					},
					set.secret,
				);
				const location = set.cloudflare.authorizeUrl({
					state,
					challenge: await challengeOf(verifier),
					redirectUri: `${url.origin}/auth/cloudflare/callback`,
					// All an install takes, at once, so it never stops halfway to ask. An install's may
					// renew, so it never stops to ask again either; signing in's may not.
					scopes: serve
						? [
								...new Set([
									...SIGN_IN_SCOPES,
									...TRAFFIC_SCOPES,
									INSTALL_SCOPES[0],
									...DOMAIN_SCOPES,
								]),
							]
						: carry || install || update || uninstall
							? [
									...new Set([
										...SIGN_IN_SCOPES,
										...TRAFFIC_SCOPES,
										...INSTALL_SCOPES,
										...TAG_SCOPES,
										...TOKEN_SCOPES,
										...(uninstall ? DOMAIN_SCOPES : []),
										RENEW_SCOPE,
									]),
								]
							: [...SIGN_IN_SCOPES, ...TRAFFIC_SCOPES],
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

/** The deployment to remove, its name typed to confirm it, or none; "unconfirmed" where it wasn't typed. */
function uninstallOf(params: URLSearchParams) {
	const accountId = params.get("account");
	const name = params.get("uninstall");
	if (!accountId || !name) return undefined;
	if (params.get("confirm")?.trim() !== name) return "unconfirmed" as const;
	return { accountId, name, data: params.get("data") === "1" };
}

/** The deployment whose capture to serve from a domain; "no-domain" where what was typed isn't one. */
function serveOf(params: URLSearchParams) {
	const accountId = params.get("account");
	const name = params.get("serve");
	if (!accountId || !name) return undefined;
	const domain = domainOf(params.get("domain") ?? "");
	return domain ? { accountId, name, domain } : ("no-domain" as const);
}

/** The deployment to update, or none: the callback checks it's there. */
function updateOf(params: URLSearchParams) {
	const accountId = params.get("account");
	const name = params.get("update");
	return accountId && name ? { accountId, name } : undefined;
}

/** The stopped install to carry on, or to remove, or none. */
function carryOf(params: URLSearchParams) {
	const accountId = params.get("account");
	const tokens = params.get("tokens");
	const remove = params.get("remove");
	const installId = tokens ?? remove ?? params.get("retry");
	if (!accountId || !installId) return undefined;
	// Removing deletes the tokens it made, so asks for what tokens take, as they did.
	return {
		accountId,
		installId,
		tokens: tokens !== null || remove !== null,
		remove: remove !== null,
	};
}
