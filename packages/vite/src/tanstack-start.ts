/**
 * plovent in a TanStack Start site's own server: `@plovent/worker` around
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
 * A page that the bootstrap is written into gets a new body, which it tells
 * TanStack Start is the page's own (`transferResponseBodyOwnership`): Start
 * cancels a middleware's response it does not recognise.
 */

import { handle } from "@plovent/worker";
import { transferResponseBodyOwnership } from "@tanstack/react-start/server";
import config from "virtual:plovent/server";

/**
 * A request middleware's server function, for `createMiddleware().server()`:
 * `@plovent/worker`'s `handle` around the rest of the request.
 */
export async function ploventRequest<Result extends { response: Response }>({
	request,
	next,
}: {
	request: Request;
	next: () => Promise<Result> | Result;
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
		{ ...config, derive: transferResponseBodyOwnership },
	);
	return { ...(result as Result), response };
}
