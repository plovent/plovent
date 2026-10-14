/*
 * The browser globals the web context reads, looked up on every access rather
 * than captured when the module loads — so the client works when loaded
 * before a document exists, and tests can replace any of them.
 *
 * posthog-js reads the same globals through
 * packages/browser-common/src/utils/globals.ts (MIT, (c) PostHog Inc.).
 */

const read = <T>(get: () => T): T | undefined => {
	try {
		return get();
	} catch {
		return undefined;
	}
};

export const globals = {
	get window(): (Window & typeof globalThis) | undefined {
		return read(() => (typeof window === "undefined" ? undefined : window));
	},
	get document(): Document | undefined {
		return read(() => globalThis.document);
	},
	get location(): Location | undefined {
		return read(() => globalThis.location);
	},
	get navigator(): Navigator | undefined {
		return read(() => globalThis.navigator);
	},
	get userAgent(): string | undefined {
		return read(() => globalThis.navigator?.userAgent);
	},
};
