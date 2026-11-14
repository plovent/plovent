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
 * The page gets the request's snapshot, the visitor's flags as the head has
 * them, as `Astro.locals.plovent`: `await Astro.locals.plovent.variant(key)`
 * for a flag's variant, `snapshot()` for the whole of it, to hand a React
 * island's `<PloventProvider>`. Had the first time a page asks, so a page
 * that reads no flag waits for nothing; none on a prerendered page, whose
 * flags give no variant.
 */

import { pageSnapshot } from "@plovent/vite/snapshot";
import {
	type FlagKey,
	type LiteralKey,
	type PloventRequestContext,
	type PloventSnapshot,
	type VariantOf,
	variantOf,
	type VariantResult,
} from "@plovent/vite/variants";
import { handle } from "@plovent/worker";
import type { MiddlewareHandler } from "astro";
import config from "virtual:plovent/server";

/** `Astro.locals.plovent`: the request's snapshot, and a flag's variant in it. */
export interface PloventLocals {
	/** The request's snapshot: what its head is written with. Null where there is none. */
	snapshot(): Promise<PloventSnapshot | null>;
	/** A flag's variant and payload; no variant where the snapshot has no value for it. */
	variant<const K extends FlagKey>(key: K & LiteralKey<K>): Promise<VariantResult<VariantOf<K>>>;
}

/** `Astro.locals.plovent` over a request's snapshot, or over none. */
export function ploventLocals(source: PloventRequestContext | undefined): PloventLocals {
	const snapshot = async () => (source ? ((await source.snapshot()) ?? null) : null);
	return {
		snapshot,
		variant: async (key) => variantOf(await snapshot(), key),
	};
}

export const onRequest: MiddlewareHandler = (context, next) => {
	// Typed for sites by `@plovent/astro/client`, which this package's own build does not read.
	const locals = context.locals as { plovent?: PloventLocals };
	if (!config || context.isPrerendered) {
		locals.plovent = ploventLocals(undefined);
		return next();
	}
	const serving = config;
	return handle(
		context.request,
		(page?: unknown) => {
			locals.plovent = ploventLocals(pageSnapshot(page, context.request, serving));
			return next();
		},
		serving,
	);
};
