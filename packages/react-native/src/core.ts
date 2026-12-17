/*
 * The parts of `@plovent/browser`'s client that a host with no page puts
 * together, from that package's source: its core (identity, sessions,
 * groups, consent, remote config), its event delivery over Capture V1, and
 * its feature flags from `/flags`.
 * The build bundles this module and those parts into one file
 * (scripts/build.mjs), with this package's `version.ts` in place of the
 * browser's and events measured in JavaScript (`sized-blob.ts`), so nothing
 * of `@plovent/browser`'s own bundles changes, and nothing of it is loaded
 * on a device beyond what this takes.
 */

export type { AnalyticsMessage, CaptureHost } from "@plovent/browser/src/analytics-internal.ts";
export type { AnalyticsDeliveryFactory } from "@plovent/browser/src/analytics-internal.ts";
export type { EventBuffer } from "@plovent/browser/src/event-buffer.ts";
export type {
	CaptureOptions,
	CorePostHogOptions,
	Disposable,
	Extension,
	PostHog,
	StorageLike,
} from "@plovent/browser/src/types.ts";
export { createAnalyticsExtension } from "@plovent/browser/src/analytics-buffer.ts";
export { createAnalyticsDelivery } from "@plovent/browser/src/analytics-delivery.ts";
export { type FeatureFlags, type FlagsOptions, flags } from "@plovent/browser/src/flags/index.ts";
export { createPostHogCore } from "@plovent/browser/src/posthog.ts";
export { LIBRARY_NAME, version } from "@plovent/browser/src/version.ts";
