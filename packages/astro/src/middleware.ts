/**
 * Plovent in an Astro site's own server: `@plovent/worker` around every
 * request it renders. `@plovent/astro` adds it for you (`server: false` leaves
 * it out).
 *
 * Each request's span gets the visitor, by random ids only (`user.id`, their
 * anonymous id, and `session.id`; never their distinct id), and the
 * release, for Cloudflare's Issues and traces; a returning visitor's page is
 * rendered with their flags in its head; and each response names its Ray ID
 * in `Server-Timing`. Prerendered pages are left alone: they are built once,
 * for no one. It reads the build's configuration from `virtual:plovent/server`.
 *
 * The page gets its flags as `Astro.locals.plovent`: `await
 * Astro.locals.plovent.variant(key)` for an experiment's variant, from the
 * page's view (`view()`), the experiments it shows, the same for anyone
 * shown its variants and nothing of the visitor's, which a React island's
 * `<PloventProvider>` takes as it is; so `@plovent/worker` may keep the
 * page and serve it to the next visitor shown the same variants, their own
 * head added. `snapshot()` is the visitor's own, their id and every flag,
 * and a page that reads it is theirs, never kept. Had the first time a
 * page asks, so a page that reads no flag waits for nothing; none on a
 * prerendered page, whose flags give no variant.
 *
 * Generative Slots (API.md §5.52): `handle` is given the build's slot data, so a
 * page's view and variant vector hold only the slot experiments its route
 * can show. A prerendered page is built with each slot's live variants
 * rendered beside it (`<Slot>`), which the build takes out as fragments;
 * it is then served through `@plovent/astro/worker`, which swaps a
 * visitor's variant into it, as Astro serves it without this middleware.
 */

import {
	holdPrerenderSlots,
	type PrerenderVariant,
	releasedOnceRead,
	resolveSlot,
	type SlotDefinition,
	type SlotResult,
} from "@plovent/vite/slots";
import { pageSnapshot } from "@plovent/vite/snapshot";
import {
	type FlagKey,
	type LiteralKey,
	type PloventRequestContext,
	type PloventSnapshot,
	type PloventView,
	type VariantOf,
	variantOf,
	type VariantResult,
} from "@plovent/vite/variants";
import {
	handle,
	type LandingPage,
	landingPage,
	landingPages,
	type PageIndexEntry,
	readSlotManifest,
	type SlotManifest,
} from "@plovent/worker";
import type { MiddlewareHandler } from "astro";
import config, { prerenderSlots, slotData } from "virtual:plovent/server";

/** `Astro.locals.plovent`: the page's view, an experiment's variant in it, and the visitor's own snapshot. */
export interface PloventLocals {
	/**
	 * The page's view: the experiments it shows, the same for anyone shown its
	 * variants, for a React island's `<PloventProvider>`. Null where there is none.
	 */
	view(): Promise<PloventView | null>;
	/**
	 * The visitor's snapshot: what their head is written with, their id and
	 * every flag of theirs. A page that reads it is theirs, which
	 * `@plovent/worker` keeps for no one else. Null where there is none.
	 */
	snapshot(): Promise<PloventSnapshot | null>;
	/**
	 * An experiment's variant and payload, from the view: the visitor's
	 * variant, or its control where they are shown its control's page; no
	 * variant where the view has none (a flag that is no experiment's: read
	 * `snapshot()` for one).
	 */
	variant<const K extends FlagKey>(key: K & LiteralKey<K>): Promise<VariantResult<VariantOf<K>>>;
	/**
	 * A slot (`defineSlot` of `@plovent/astro/slots`) as the page shows it,
	 * from the view: `props`, the code's own (the control's) or a variant's
	 * over them, `locked` ones always the code's, where the variant is the
	 * deployed slot's and passes its schema; else the code's, never reported.
	 * Hand the result to `<Exposure slot={…}>` where the page shows it.
	 */
	slot<P extends object>(definition: SlotDefinition<P>, props: P): Promise<SlotResult<P>>;
	/**
	 * A landing page made without a merge (§5.68), for the landing route
	 * (`src/pages/lp/[slug].astro`, rendered on demand): the live version at
	 * `slug`, or a preview link's where the request carries one for it; else
	 * why not (`missing`, the site's own 404; `unavailable`, a 503).
	 */
	landing(slug: string): Promise<LandingPage>;
	/** The live landing pages, for the site's sitemap; none where they are not had. */
	landingPages(): Promise<readonly PageIndexEntry[]>;
}

/** How a request's landing pages are read: its request, and the deployment's options. */
type PagesReader = {
	readonly request: Request;
	readonly options: Parameters<typeof landingPage>[2];
};

/** `Astro.locals.plovent` over a request's context, or over none. */
export function ploventLocals(
	source: PloventRequestContext | undefined,
	pages?: PagesReader,
): PloventLocals {
	const view = async (): Promise<PloventView | null> => {
		const had = source ? await source.view() : undefined;
		return had ? { experiments: had.experiments } : null;
	};
	return {
		view,
		snapshot: async () => (source ? ((await source.snapshot()) ?? null) : null),
		variant: async (key) => variantOf(await view(), key),
		slot: async (definition, props) => resolveSlot(definition, await view(), props),
		landing: async (slug) =>
			pages
				? landingPage(pages.request, slug, pages.options)
				: { found: false, reason: "missing", status: 404, headers: {} },
		landingPages: async () => (pages ? ((await landingPages(pages.options)) ?? []) : []),
	};
}

let manifest: Promise<SlotManifest | undefined> | undefined;

/** The build's slot data, had once an isolate; undefined where the build wrote none. */
export function slotManifest(): Promise<SlotManifest | undefined> {
	manifest ??= slotData().then(readSlotManifest, () => undefined);
	return manifest;
}

export const onRequest: MiddlewareHandler = async (context, next) => {
	// Typed for sites by `@plovent/astro/client`, which this package's own build does not read.
	const locals = context.locals as { plovent?: PloventLocals };
	if (!config || context.isPrerendered) {
		locals.plovent = ploventLocals(undefined);
		if (!context.isPrerendered || !prerenderSlots) return next();
		// The build's own prerender: each slot's live variants rendered beside the page (`<Slot>`),
		// held while it renders, which goes on as its body streams, and cleared after.
		const release = holdPrerenderSlots(prerenderSlots as Record<string, PrerenderVariant[]>);
		try {
			return releasedOnceRead(await next(), release);
		} catch (error) {
			release();
			throw error;
		}
	}
	const serving = config;
	const slots = await slotManifest();
	return handle(
		context.request,
		(page?: unknown) => {
			locals.plovent = ploventLocals(pageSnapshot(page, context.request, serving), {
				request: context.request,
				options: serving,
			});
			return next();
		},
		slots ? { ...serving, slots } : serving,
	);
};
