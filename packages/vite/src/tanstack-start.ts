/**
 * Plovent in a TanStack Start site's own server: `@plovent/worker` around
 * every request, as a request middleware.
 *
 * ```ts
 * // src/start.ts
 * import { createMiddleware, createStart } from "@tanstack/react-start";
 * import { ploventRequest } from "@plovent/vite/tanstack-start";
 *
 * export const startInstance = createStart(() => ({
 *   requestMiddleware: [createMiddleware().server(ploventRequest)],
 * }));
 * ```
 *
 * Each request's span gets the visitor, by random ids only (`user.id`, their
 * anonymous id, and `session.id`; never their distinct id), and the
 * release, for Cloudflare's Issues and traces; a returning visitor's page is
 * rendered with their flags in its head; and each response names its Ray ID
 * in `Server-Timing`. It reads the build's configuration from
 * `virtual:plovent/server`, which `@plovent/vite`'s plugin serves, and does
 * nothing where that is null.
 *
 * The bootstrap is an inline script. Where the page's Content-Security-Policy
 * is set by a middleware outside this one, as a nonce's usually is, that
 * middleware passes the nonce on as `next({ context: { nonce } })`, and the
 * script runs under it; a policy already on the response names its own.
 *
 * A page that the bootstrap is written into gets a new body. TanStack Start
 * cancels a middleware's response it does not recognise as the page's own:
 * up to 1.168 it is told (`transferResponseBodyOwnership`); from 1.169 it
 * tells by the page's body being read, and exports no such function.
 */

import { handle } from "@plovent/worker";
import * as start from "@tanstack/react-start/server";
import config from "virtual:plovent/server";

/**
 * TanStack Start's `transferResponseBodyOwnership`, where this one has it.
 * Read from the module as a whole: a name a later Start no longer exports,
 * imported by itself, would fail the site's server as it loads.
 */
const derive = ((): ((source: Response, derived: Response) => Response) | undefined => {
	const exported: object = start;
	if (!("transferResponseBodyOwnership" in exported)) return undefined;
	const given = exported.transferResponseBodyOwnership;
	return typeof given === "function"
		? (source, derived) => given(source, derived) as Response
		: undefined;
})();

/**
 * A request middleware's server function, for `createMiddleware().server()`:
 * `@plovent/worker`'s `handle` around the rest of the request.
 */
export async function ploventRequest<Result extends { response: Response }>({
	request,
	next,
	context,
}: {
	request: Request;
	next: () => Promise<Result> | Result;
	/** What middleware outside this one passed on: `nonce`, the page's CSP nonce, where it made one. */
	context?: unknown;
}): Promise<Result> {
	if (!config) {
		return next();
	}
	let result: Result | undefined;
	const response = await handle(
		request,
		async () => {
			result = await next();
			return result.response;
		},
		{ ...config, ...(derive ? { derive } : {}), nonce: nonceOf(context) },
	);
	return { ...(result as Result), response };
}

/** The CSP nonce an outer middleware put in the request's context, where it is a string. */
function nonceOf(context: unknown): string | undefined {
	const nonce = (context as { nonce?: unknown } | null | undefined)?.nonce;
	return typeof nonce === "string" && nonce !== "" ? nonce : undefined;
}
