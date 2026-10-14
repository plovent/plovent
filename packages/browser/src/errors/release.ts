/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/release.ts.
 *
 * Changed for plovent: the release id is read from `_ploventReleaseId`,
 * which `@plovent/vite` injects, then from posthog-cli's `_posthogReleaseId`.
 */

/**
 * Read the release id injected into the bundle.
 *
 * The build prepends a small IIFE to each entry chunk that sets the global to
 * the release row's id (a string, first write wins so the first loaded chunk
 * pins the release for the runtime). The library sends it on `$exception`
 * events as `$release_id`, so the server finds the release by its id. Returns
 * `undefined` when nothing was injected or the value is malformed.
 */
export function getInjectedReleaseId(): string | undefined {
	const scope = globalThis as { _ploventReleaseId?: unknown; _posthogReleaseId?: unknown };
	for (const injected of [scope._ploventReleaseId, scope._posthogReleaseId]) {
		if (typeof injected === "string" && injected.length > 0) {
			return injected;
		}
	}
	return undefined;
}
