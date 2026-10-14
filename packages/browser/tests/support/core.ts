/**
 * The delivery-free entrypoint as the ported @posthog/browser tests expect it.
 * Those tests were written for a client with a default host, no person
 * profiles and no default remote config request, so each client they create
 * gets a test host, `personProfiles: 'always'` and no remote config loader
 * unless the test says otherwise. The behaviour of all three is tested on its
 * own, in tests/plovent.spec.ts.
 */

import { createPostHog as createCore } from "../../src/core.ts";
import type { CorePostHogOptions as ClientOptions, PostHog } from "../../src/types.ts";

export * from "../../src/core.ts";

export const TEST_API_HOST = "https://ingest.example.com";

/** The client's options, with the test host filled in when a test gives none. */
export type CorePostHogOptions = Omit<ClientOptions, "apiHost"> & { apiHost?: string };
export type TestOptions = CorePostHogOptions;

const TEST_DEFAULTS: Record<PropertyKey, unknown> = {
	apiHost: TEST_API_HOST,
	personProfiles: "always",
	remoteConfigLoader: false,
};

/**
 * The test's own options, with defaults for what it leaves out. A proxy rather
 * than a copy: some tests pass accessor-backed or frozen configuration and
 * check exactly when the client reads it.
 */
export const testDefaults = <T extends object>(
	options: T,
	more: Record<PropertyKey, unknown> = {},
) => {
	// Tests of untyped callers pass no object at all; the client must cope.
	if (typeof options !== "object" || options === null) {
		return options as T & { apiHost: string };
	}
	const defaults = { ...TEST_DEFAULTS, ...more };
	return new Proxy(options, {
		get(target, key) {
			if (!Reflect.has(target, key) && Object.hasOwn(defaults, key)) {
				return defaults[key];
			}
			return Reflect.get(target, key);
		},
	}) as T & { apiHost: string };
};

export const createPostHog = (options: TestOptions): Promise<PostHog> =>
	createCore(testDefaults(options));
