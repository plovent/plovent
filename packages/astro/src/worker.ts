/**
 * `@plovent/astro/worker`: an Astro site's Worker entry, Astro's own
 * (`@astrojs/cloudflare/handler`) with Plovent in front of its prerendered
 * pages that render a slot (Generative Slots, the internal plan's B2).
 *
 * ```jsonc
 * // wrangler.jsonc
 * { "main": "@plovent/astro/worker" }
 * ```
 *
 * Astro serves a prerendered page from the Worker's static assets, without
 * its middleware, so nothing of a visitor's could reach it. The build
 * renders each slot's live variants on such a page into fragments
 * (`<Slot>`), runs the Worker first for it (`run_worker_first`), and this
 * entry has the page from the static assets through `@plovent/worker`,
 * which swaps the fragment of the visitor's variant into each slot and
 * writes the same value into the page's bootstrap, the visitor's flags with
 * it. Every other request is Astro's, its middleware Plovent's as before.
 * A site with an entry of its own wraps its handler the same way:
 * `ploventFetch(handler)`.
 */

import { handle as astro } from "@astrojs/cloudflare/handler";
import { handle, prerenderedPage } from "@plovent/worker";
import config from "virtual:plovent/server";
import { slotManifest } from "./middleware.ts";

/** A Worker's fetch handler, as Astro's is. */
type Handler = (
	request: Request,
	env: Record<string, unknown>,
	context: ExecutionContext,
) => Response | Promise<Response>;

/**
 * `handler` with Plovent in front of the prerendered pages whose slots the
 * build rendered fragments for: each had from the static assets, its
 * slots' variants swapped in. Every other request is `handler`'s.
 */
export function ploventFetch(handler: Handler): Handler {
	return async (request, env, context) => {
		if (config && request.method === "GET") {
			const slots = await slotManifest();
			if (slots && prerenderedPage(slots, new URL(request.url).pathname)) {
				return handle(request, () => handler(request, env, context), {
					...config,
					slots,
					env,
					waitUntil: (promise) => context.waitUntil(promise),
				});
			}
		}
		return handler(request, env, context);
	};
}

export const fetch: Handler = ploventFetch(astro as unknown as Handler);

export default { fetch };
