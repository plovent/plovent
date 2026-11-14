/**
 * `@plovent/vite/snapshot`: a request's snapshot, for the site's own server
 * to render with: what `@plovent/worker` writes into the page's head, as a
 * value. `@plovent/vite/tanstack-start`'s `ploventRequest` and
 * `@plovent/astro`'s middleware hand it to the render, asked for the first
 * time something renders a variant, so a page that renders none waits for
 * nothing.
 *
 * Where `@plovent/worker`'s `handle` gives its handler the page's snapshot
 * (`next(page)`), that is it. Else it is had as `handle` has the page's: the
 * visitor's consent, then the visitor, then their flags (`bootstrapFor`),
 * decided by the Worker from its local flags feed where it keeps one, else
 * asked of `/flags` within the bootstrap's time.
 */

import {
	bootstrapFor,
	consentOf,
	deploymentFetch,
	visitorOf,
	type WorkerOptions,
} from "@plovent/worker";
import {
	type PloventRequestContext,
	type PloventSnapshot,
	type PloventView,
	viewOf,
} from "./variants.ts";

/** What `@plovent/browser`'s `bootstrapScript` writes: `window.__PLOVENT_BOOTSTRAP__=<JSON>;`. */
const SCRIPT_START = "window.__PLOVENT_BOOTSTRAP__=";

/**
 * The value a bootstrap script leaves, or undefined where it is not one.
 * The script escapes `<`, U+2028 and U+2029 as `\uXXXX` within its strings,
 * which JSON reads back as they were.
 */
export function bootstrapValue(script: string): PloventSnapshot | undefined {
	if (!script.startsWith(SCRIPT_START) || !script.endsWith(";")) return undefined;
	try {
		const value: unknown = JSON.parse(script.slice(SCRIPT_START.length, -1));
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as PloventSnapshot)
			: undefined;
	} catch {
		return undefined;
	}
}

/** The request's snapshot, or undefined where there is none to be had. Never throws. */
export async function snapshotOf(
	request: Request,
	options: WorkerOptions,
): Promise<PloventSnapshot | undefined> {
	try {
		if (options.bootstrap === false || !options.host) return undefined;
		let consent: Awaited<ReturnType<typeof consentOf>> | undefined;
		if (options.consent !== false) {
			// Asked through the service binding, where one is named, as `handle` asks it.
			const fetch = await deploymentFetch(options).catch(() => undefined);
			consent = await consentOf(request, fetch ? { ...options, fetch } : options, {
				ask: true,
			}).catch(() => undefined);
		}
		// A no, the visitor's or their browser's, names no one.
		const visitor =
			consent?.choice === "denied"
				? undefined
				: visitorOf(request, options.projectToken, Date.now(), {
						cookies: consent ? consent.mayRead : true,
					});
		const script = await bootstrapFor(visitor, options, consent, (request as { cf?: unknown }).cf);
		return script === undefined ? undefined : bootstrapValue(script);
	} catch {
		return undefined;
	}
}

/**
 * The request's snapshot, had once, the first time it is asked for, and
 * the page's view of it (`viewOf`): what the site's server puts in the
 * request's context for its render where `@plovent/worker`'s `handle` gave
 * it none, which keeps no page then.
 */
export function requestSnapshot(request: Request, options: WorkerOptions): PloventRequestContext {
	let had: Promise<PloventSnapshot | undefined> | undefined;
	const snapshot = () => (had ??= snapshotOf(request, options));
	return { snapshot, view: async () => viewOf(await snapshot()) };
}

/**
 * The page's view and snapshot as `handle` gives them its handler, where
 * it gives them (`next(page)`: `page.view()`, which leaves the page one
 * `@plovent/worker` may keep for the next visitor shown its variants, and
 * `page.snapshot()`, the very value the visitor's head is written with,
 * which makes it theirs). Else had here, as `snapshotOf` has it.
 */
export function pageSnapshot(
	page: unknown,
	request: Request,
	options: WorkerOptions,
): PloventRequestContext {
	const given = page as { snapshot?: unknown; view?: unknown } | null | undefined;
	if (given && typeof given.snapshot === "function") {
		const snapshot = given.snapshot as () => Promise<PloventSnapshot | undefined>;
		const view =
			typeof given.view === "function"
				? (given.view as () => Promise<PloventView | undefined>)
				: undefined;
		return {
			snapshot: () => snapshot.call(given),
			// A Worker before the view: the snapshot's, which makes the page the visitor's.
			view: view ? () => view.call(given) : async () => viewOf(await snapshot.call(given)),
		};
	}
	return requestSnapshot(request, options);
}
