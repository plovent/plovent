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
 * The page's view and the visitor's snapshot go to the render in its
 * context (`serverContext.plovent`), each had the first time something
 * asks: `ploventContext` from `@plovent/vite/react`, in the root route's
 * `beforeLoad`, puts the view in the router's context, which dehydrates it
 * with the page, for `<PloventProvider>`, `useVariant`, `<Experiment>` and
 * loaders' `getVariant`. The view is the experiments the page shows, the
 * same for anyone shown its variants, so `@plovent/worker` may keep a page
 * rendered from it alone and serve it to the next visitor shown them; a
 * render that reads the snapshot (`ploventContext`'s `flags`) makes the page
 * the visitor's, kept for no one else.
 *
 * The bootstrap is an inline script. Where the page's Content-Security-Policy
 * is set by a middleware outside this one, as a nonce's usually is, that
 * middleware passes the nonce on as `next({ context: { nonce } })`, and the
 * script runs under it; a policy already on the response names its own.
 *
 * Generative Slots (B2): the build's slot data (`slotData()` of
 * `virtual:plovent/server`) gives `handle` the catalogue's route map, so a
 * page's view and variant vector hold only the slot experiments its route
 * can show, and the fragments of the prerendered pages' slot variants: a
 * prerendered route with slots, which the Worker runs first for, is had
 * from the static assets with each slot's variant swapped in, not
 * rendered. The build's own prerender, a request naming the build
 * (`x-plovent-prerender`), renders each slot's live variants beside the
 * page, for the build to take out as their fragments; never a visitor's.
 *
 * A page that the bootstrap is written into gets a new body. TanStack Start
 * cancels a middleware's response it does not recognise as the page's own:
 * up to 1.168 it is told (`transferResponseBodyOwnership`); from 1.169 it
 * tells by the page's body being read, and exports no such function.
 *
 * Markdown at `<path>.md`, and `llms.txt` counted, need the Worker's own
 * fetch handler, which runs before Start's router: `ploventFetch` wraps it
 * (`@plovent/worker`'s `serveForAgents`), in the site's server entry.
 *
 * ```ts
 * // src/server.ts
 * import handler from "@tanstack/react-start/server-entry";
 * import { ploventFetch } from "@plovent/vite/tanstack-start";
 *
 * export default { fetch: ploventFetch((request) => handler.fetch(request)) };
 * ```
 */

import {
	handle,
	type LandingPage,
	landingPage as readLandingPage,
	landingPages as readLandingPages,
	type PageIndexEntry,
	readSlotManifest,
	serveForAgents,
	type SlotManifest,
} from "@plovent/worker";
import * as start from "@tanstack/react-start/server";
import config, { prerenderSlots, slotData } from "virtual:plovent/server";
import { PRERENDER_HEADER } from "./prerender.ts";
import { holdPrerenderSlots, type PrerenderVariant, releasedOnceRead } from "./slots.ts";
import { pageSnapshot } from "./snapshot.ts";
import type { PloventRequestContext } from "./variants.ts";

export type { PloventRequestContext } from "./variants.ts";
export { type LandingPage, landingSitemap, type PageIndexEntry } from "@plovent/worker";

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
 * `@plovent/worker`'s `handle` around the rest of the request, and the
 * page's view and the visitor's snapshot in its context, as `plovent`.
 */
export async function ploventRequest<Result extends { response: Response }>({
	request,
	pathname,
	next,
	context,
}: {
	request: Request;
	/** The request's path, as TanStack Start gives it. */
	pathname?: string;
	next: (options?: { context: { plovent: PloventRequestContext } }) => Promise<Result> | Result;
	/** What middleware outside this one passed on: `nonce`, the page's CSP nonce, where it made one. */
	context?: unknown;
}): Promise<Result> {
	if (!config) {
		return next();
	}
	// The build's own prerender: the page built for no one, each slot's live variants beside it.
	if (
		prerenderSlots &&
		config.buildId &&
		request.headers.get(PRERENDER_HEADER) === config.buildId
	) {
		// Held while the page renders, which goes on as its body streams, and cleared after.
		const release = holdPrerenderSlots(prerenderSlots as Record<string, PrerenderVariant[]>);
		try {
			const result = await next();
			const read = releasedOnceRead(result.response, release);
			return {
				...result,
				response:
					derive && result.response.body && read.body ? derive(result.response, read) : read,
			};
		} catch (error) {
			release();
			throw error;
		}
	}
	const options = config;
	const slots = await slotManifest();
	let result: Result | undefined;
	const response = await handle(
		request,
		async (page?: unknown) => {
			const plovent = pageSnapshot(page, request, options);
			result = await next({ context: { plovent } });
			return result.response;
		},
		{
			...config,
			...(derive ? { derive } : {}),
			nonce: nonceOf(context),
			...(slots ? { slots } : {}),
		},
	);
	if (result) return { ...result, response };
	// A page kept by its variants, served without the rest of the request (`next` not called): a
	// result as Start's own, the request's and the context it was given, with that page.
	const served = {
		request,
		pathname: pathname ?? new URL(request.url).pathname,
		context: context ?? {},
		response,
	};
	return served as unknown as Result;
}

let manifest: Promise<SlotManifest | undefined> | undefined;

/** The build's slot data, had once an isolate; undefined where the build wrote none. */
function slotManifest(): Promise<SlotManifest | undefined> {
	manifest ??= slotData().then(readSlotManifest, () => undefined);
	return manifest;
}

/** The CSP nonce an outer middleware put in the request's context, where it is a string. */
function nonceOf(context: unknown): string | undefined {
	const nonce = (context as { nonce?: unknown } | null | undefined)?.nonce;
	return typeof nonce === "string" && nonce !== "" ? nonce : undefined;
}

/**
 * The Worker's fetch handler with what agents ask of the site that a
 * middleware cannot answer (`@plovent/worker`'s `serveForAgents`): a
 * page's Markdown at `<path>.md`, Markdown by `Accept` where the request
 * middleware did not make it, a `Link` to it on each page, and `llms.txt`
 * counted. `handler` as it is where `virtual:plovent/server` is null.
 */
export function ploventFetch<Rest extends unknown[]>(
	handler: (request: Request, ...rest: Rest) => Response | Promise<Response>,
): (request: Request, ...rest: Rest) => Promise<Response> {
	return async (request, ...rest) => {
		if (!config) return handler(request, ...rest);
		return serveForAgents(request, (asked) => handler(asked, ...rest), config);
	};
}

/**
 * A landing page made without a merge (§5.68), for the landing route's
 * loader, on the server: the live version at `slug`, or a preview link's
 * where the request carries one for it; else why not (`missing`, the site's
 * own 404; `unavailable`, a 503). Read from the deployment as the local
 * flags feed is, through the Worker's binding or its flags token.
 *
 * ```ts
 * const loadPage = createServerFn({ method: "GET" })
 *   .validator((slug: string) => slug)
 *   .handler(({ data }) => landingPage(getRequest(), data));
 * ```
 */
export async function landingPage(request: Request, slug: string): Promise<LandingPage> {
	if (!config) {
		return { found: false, reason: "missing", status: 404, headers: {} };
	}
	return readLandingPage(request, slug, config);
}

/** The live landing pages, for the site's sitemap (`landingSitemap` of `@plovent/worker`); none where they are not had. */
export async function landingPages(): Promise<readonly PageIndexEntry[]> {
	if (!config) return [];
	return (await readLandingPages(config)) ?? [];
}
