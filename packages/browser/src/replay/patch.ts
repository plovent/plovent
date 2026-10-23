// Portions of this file are derived from getsentry/sentry-javascript
// Copyright (c) 2012 Functional Software, Inc. dba Sentry
// Licensed under the MIT License: https://github.com/getsentry/sentry-javascript/blob/develop/LICENSE

/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/replay/rrweb-plugins/patch.ts,
 * itself copied from rrweb's `patch` (MIT, (c) rrweb contributors).
 *
 * Changed for Plovent: upstream rrweb's own patches mark the original with
 * `__rrweb_original__` and no spliceable layer, so a Plovent wrapper buried
 * under one of them is left in place when restored, as under any wrapper
 * this cannot splice.
 */

// Each call to `patch` installs a "layer" in the wrapper chain. A wrapper calls
// down through its layer's mutable `next` reference rather than closing over the
// original directly, so that any layer can later be spliced out of the chain —
// even when newer wrappers sit on top of it.
//
// Without this, restoring a patch only worked when it was still on top of the
// chain (`source[name] === wrapped`). posthog-js wraps `window.fetch` in two
// independent places (tracing headers and session-recording network capture),
// so restores routinely ran out of order and silently no-op'd. Each leaked
// wrapper stayed in the call path, and repeated start/stop cycles grew the chain
// without bound until a real fetch walked a chain deep enough to overflow the
// call stack ("Maximum call stack size exceeded" from recursive `window.fetch`).
interface PatchLayer {
	next: (...args: any[]) => any;
}

const noop = (): void => {
	//
};

const spliceableLayer = (method: unknown): PatchLayer | undefined => {
	if (typeof method !== "function") {
		return undefined;
	}
	const marked = method as { __posthog_layer__?: PatchLayer; __rrweb_layer__?: PatchLayer };
	return marked.__posthog_layer__ ?? marked.__rrweb_layer__;
};

export function patch(
	source: { [key: string]: any },
	name: string,
	replacement: (...args: unknown[]) => unknown,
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

		// Make sure it's a function first, as we need to attach an empty prototype for `defineProperties` to work
		// otherwise it'll throw "TypeError: Object.defineProperties called on non-object"
		if (typeof wrapped === "function") {
			wrapped.prototype = wrapped.prototype || {};
			Object.defineProperties(wrapped, {
				__posthog_wrapped__: {
					enumerable: false,
					value: true,
				},
				__posthog_layer__: {
					enumerable: false,
					value: layer,
				},
			});
		}

		source[name] = wrapped;

		return () => {
			// If we're still on top, hand back whatever we currently delegate to
			// (lower layers may already have been removed, so this is not necessarily
			// the `original` we captured at install time).
			if (source[name] === wrapped) {
				source[name] = layer.next;
				return;
			}

			// Otherwise newer wrappers sit on top of us. Find the layer directly above us
			// and re-point it past us, removing our wrapper from the call path without
			// disturbing the newer wrappers.
			let current: unknown = source[name];
			let currentLayer = spliceableLayer(current);
			while (currentLayer) {
				if (currentLayer.next === wrapped) {
					currentLayer.next = layer.next;
					return;
				}
				current = currentLayer.next;
				currentLayer = spliceableLayer(current);
			}

			// If we get here we're buried under a wrapper that closed over us directly,
			// or we've already been removed / replaced wholesale. There's nothing safe to
			// do, so leave the chain untouched.
		};
	} catch {
		// This can throw when multiple instrumentation layers try to wrap the same global object,
		// such as XMLHttpRequest, and redefine the same non-configurable wrapper marker.
		return noop;
	}
}
