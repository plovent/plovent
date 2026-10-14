/**
 * The full entrypoint as the ported @posthog/browser tests expect it: the test
 * defaults of ./core.ts, and no web context, which those tests predate. The
 * web context is tested on its own, in tests/web/.
 */

import { createPostHog as createFull } from "../../src/index.ts";
import type { PostHogOptions as ClientOptions, PostHog } from "../../src/types.ts";
import { testDefaults } from "./core.ts";

export * from "../../src/index.ts";
export { type CorePostHogOptions, TEST_API_HOST } from "./core.ts";

/** The client's options, with the test host filled in when a test gives none. */
export type PostHogOptions = Omit<ClientOptions, "apiHost"> & { apiHost?: string };

export const createPostHog = (options: PostHogOptions): Promise<PostHog> =>
	createFull(testDefaults(options, { web: false }));
