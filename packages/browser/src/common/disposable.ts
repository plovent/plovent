/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-common/src/disposable.ts.
 */

/** A resource handle with idempotent, best-effort cleanup. */
export interface Disposable {
	/** Release resources owned by this object. */
	dispose(): void;
}

/** Invokes teardown at most once without awaiting Promise results. */
export function createDisposable(dispose: () => void): Disposable {
	let active = true;
	return {
		dispose: () => {
			if (active) {
				active = false;
				const result = dispose() as unknown;
				if (result && typeof (result as PromiseLike<void>).then === "function") {
					void (result as PromiseLike<void>).then(undefined, () => {});
				}
			}
		},
	};
}
