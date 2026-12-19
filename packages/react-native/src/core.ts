/*
 * The parts of `@plovent/browser`'s client that a host with no page puts
 * together, from that package's source: its core (identity, sessions,
 * groups, consent, remote config), its event delivery over Capture V1, its
 * feature flags from `/flags`, and what makes an `$exception` of an error
 * (its stack parsers, the chunk ids, the suppression rules and rate limit).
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
export {
	ADVERTISING_SUFFIX,
	type ConsentStatus,
	remoteConsentOf,
} from "@plovent/browser/src/consent.ts";
export type {
	Client,
	DeepReadonly,
	RemoteConfigResult,
} from "@plovent/browser/src/common/index.ts";
export type { RemoteConfig } from "@plovent/browser/src/common/remote-config.ts";
export { BucketedRateLimiter } from "@plovent/browser/src/common/bucketed-rate-limiter.ts";
export {
	ErrorCoercer,
	ErrorEventCoercer,
	ObjectCoercer,
	PrimitiveCoercer,
	PromiseRejectionEventCoercer,
	StringCoercer,
} from "@plovent/browser/src/errors/coercers/index.ts";
export { ErrorPropertiesBuilder } from "@plovent/browser/src/errors/error-properties-builder.ts";
export { ExceptionSender, type SuppressionRule } from "@plovent/browser/src/errors/exceptions.ts";
export {
	chromeStackLineParser,
	createStackParser,
	geckoStackLineParser,
} from "@plovent/browser/src/errors/parsers/index.ts";
export type { EventHint } from "@plovent/browser/src/errors/types.ts";
export { wrapConsoleError } from "@plovent/browser/src/errors/wrapping.ts";
export { type FeatureFlags, type FlagsOptions, flags } from "@plovent/browser/src/flags/index.ts";
export { createPostHogCore } from "@plovent/browser/src/posthog.ts";
export type { ExtensionToken } from "@plovent/browser/src/common/index.ts";
// Session replay's decisions and sending, for the native module's recordings (replay.ts).
export {
	type ReplayConfig,
	resolveReplayConfig,
	type SessionRecordingStatus,
	type StartReason,
} from "@plovent/browser/src/replay/config.ts";
export {
	decodeSamplingDecision,
	encodeSamplingDecision,
} from "@plovent/browser/src/replay/sampling.ts";
export {
	registerForSession,
	SESSION_RECORDING_START_REASON,
	sessionProperties,
} from "@plovent/browser/src/replay/session-props.ts";
export {
	SAMPLE_RATE_KEY,
	SAMPLED_KEY,
	V1RecordingStrategy,
} from "@plovent/browser/src/replay/strategies.ts";
export {
	EVENT_TRIGGER_ACTIVATED_SESSION,
	EventTriggerMatching,
	type FlagVariants,
	LinkedFlagMatching,
	type TriggerHost,
	type TriggerType,
	URL_TRIGGER_ACTIVATED_SESSION,
	URLTriggerMatching,
} from "@plovent/browser/src/replay/triggers.ts";
export { SnapshotSender } from "@plovent/browser/src/replay/upload.ts";
export { LIBRARY_NAME, version } from "@plovent/browser/src/version.ts";
