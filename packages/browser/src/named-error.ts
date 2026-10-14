/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/named-error.ts.
 */

/**
 * Sets `error.name` in a way that also holds on pages where a browser extension has made
 * `Error.prototype.name` non-writable, where a plain `error.name = ...` throws in strict mode.
 * An own property on the instance shadows the prototype property. The descriptor matches what
 * a plain assignment produces, so the error is unchanged everywhere else.
 */
export const defineErrorName = (error: Error, name: string): void => {
	try {
		Object.defineProperty(error, "name", {
			value: name,
			writable: true,
			enumerable: true,
			configurable: true,
		});
	} catch {
		// a page hostile enough to harden `Error.prototype` can also patch `Object.defineProperty`
	}
};
