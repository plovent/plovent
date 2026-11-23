/**
 * Every response leaves through one middleware that sets the CSP and the rest
 * of the security headers, so nothing ships without them.
 *
 * The CSP is nonce-based: a fresh nonce per request, handed to the router
 * (router.tsx), which stamps it on the scripts and styles it renders. A
 * per-request nonce means these pages are rendered per request, not cached or
 * prerendered. In development the policy only reports, since Vite's dev
 * server injects scripts of its own.
 */

import { ploventRequest } from "@plovent/vite/tanstack-start";
import plovent from "virtual:plovent/server";
import { isRedirect } from "@tanstack/react-router";
import { createMiddleware, createStart } from "@tanstack/react-start";

/** The deployment's origin, as the build names it (PLOVENT_HOST); none where it names none. */
const deployment = plovent?.host ? new URL(plovent.host).origin : "";

const policy = (nonce: string) =>
	[
		"default-src 'self'",
		`script-src 'nonce-${nonce}' 'strict-dynamic'`,
		`style-src 'self' 'nonce-${nonce}'`,
		// CSS custom properties set in style attributes (entrance delays, the roll's progress).
		"style-src-attr 'unsafe-inline'",
		// The glass's displacement maps are data: images, drawn in the page.
		"img-src 'self' data: blob:",
		"font-src 'self'",
		// The logo's worker uses approximate IP location and current weather;
		// Plovent's client sends its events to the deployment the build names.
		[
			"connect-src 'self' https://get.geojs.io https://api.open-meteo.com",
			deployment,
			"https://challenges.cloudflare.com",
		]
			.filter(Boolean)
			.join(" "),
		// Turnstile, the feedback form's bot check: its script comes in through the
		// page's own (strict-dynamic) and runs in a frame of its own.
		"frame-src https://challenges.cloudflare.com",
		"worker-src 'self'",
		"object-src 'none'",
		"base-uri 'none'",
		"frame-ancestors 'none'",
	].join("; ");

const securityHeaders = createMiddleware().server(async ({ next }) => {
	const nonce = crypto.randomUUID();
	const result = await next({ context: { nonce } });
	// A redirect is set on in place: a copy would lose what TanStack Start reads
	// from it to tell a server function's caller where to go.
	const redirecting = isRedirect(result.response);
	const headers = redirecting ? result.response.headers : new Headers(result.response.headers);
	headers.set(
		import.meta.env.DEV ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy",
		policy(nonce),
	);
	// No `preload` yet: that is a one-way commitment, made deliberately later.
	headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
	headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
	// Not plain same-origin, which breaks sign-in and payment popups.
	headers.set("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
	// Legacy cover beside frame-ancestors; left off in development, where the
	// policy only reports, so the page can be framed to check it at phone widths.
	if (!import.meta.env.DEV) headers.set("X-Frame-Options", "DENY");
	if (redirecting) return result;
	return {
		...result,
		response: new Response(result.response.body, {
			status: result.response.status,
			statusText: result.response.statusText,
			headers,
		}),
	};
});

export const startInstance = createStart(() => ({
	// Plovent's inside the security headers, which pass it the nonce for its
	// one inline script: each request's span gets the visitor's random ids for
	// Cloudflare's Issues and traces, a returning visitor's page gets their
	// flags, and the response its Ray ID.
	requestMiddleware: [securityHeaders, createMiddleware().server(ploventRequest)],
}));
