/*
 * Ported from PostHog (Apache-2.0, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser/src/extensions/replay/rrweb-plugins/patch.ts,
 * itself copied from rrweb (MIT) and derived in part from
 * getsentry/sentry-javascript (MIT, (c) 2012 Functional Software, Inc. dba
 * Sentry).
 *
 * Changed for Plovent: the wrapper is marked `__plovent_wrapped__`
 * rather than `__posthog_wrapped__`, so that posthog-js on the same page, which
 * skips a history method already carrying its marker, still wraps its own.
 * Layers from posthog-js and rrweb are still recognized when splicing. A
 * patch made with `marked` false carries its layer but not the mark, so the
 * web context's history page views, which skip a method already marked,
 * still wrap over a method patched so (flags/links-follow.ts).
 */

import { isFunction } from "./helpers.ts";

// Each call to `patch` installs a "layer" in the wrapper chain. A wrapper calls
// down through its layer's mutable `next` reference rather than closing over the
// original directly, so that any layer can later be spliced out of the chain —
// even when newer wrappers sit on top of it.
interface PatchLayer {
	next: (...args: any[]) => any;
}

const noop = (): void => {};

const spliceableLayer = (method: unknown): PatchLayer | undefined => {
	if (!isFunction(method)) {
		return undefined;
	}
	return ((method as any).__plovent_layer__ ??
		(method as any).__posthog_layer__ ??
		(method as any).__rrweb_layer__) as PatchLayer | undefined;
};

export function patch(
	source: { [key: string]: any },
	name: string,
	replacement: (...args: unknown[]) => unknown,
	marked = true,
): () => void {
	try {
		if (!(name in source)) {
			return noop;
		}

		const original = source[name] as (...args: any[]) => any;

		const layer: PatchLayer = {
			next: original,
		};

		// The wrapper receives this stable delegate instead of `original`, so the
		// function it actually calls can be re-pointed when a lower layer is removed.
		const callNext = function (this: unknown, ...args: unknown[]) {
			return layer.next.apply(this, args);
		};

		const wrapped = replacement(callNext);

		// A function needs a prototype for `defineProperties` to work.
		if (isFunction(wrapped)) {
			wrapped.prototype = wrapped.prototype || {};
			Object.defineProperties(wrapped, {
				...(marked && { __plovent_wrapped__: { enumerable: false, value: true } }),
				__plovent_layer__: {
					enumerable: false,
					value: layer,
				},
			});
		}

		source[name] = wrapped;

		return () => {
			// Still on top: hand back whatever we currently delegate to.
			if (source[name] === wrapped) {
				source[name] = layer.next;
				return;
			}

			// Newer wrappers sit on top of us. Find the layer directly above us
			// and re-point it past us.
			let current: any = source[name];
			let currentLayer = spliceableLayer(current);
			while (currentLayer) {
				if (currentLayer.next === wrapped) {
					currentLayer.next = layer.next;
					return;
				}
				current = currentLayer.next;
				currentLayer = spliceableLayer(current);
			}

			// Buried under a wrapper that closed over us directly, or already
			// removed: leave the chain untouched.
		};
	} catch {
		return noop;
	}
}
