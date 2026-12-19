/*
 * What the recorder (recorder.ts) takes from `@plovent/browser`'s session
 * replay, from that package's source: its reading of remote config, its
 * sampling, triggers, trigger groups and strategies, and its sending to `/s/`, ported from
 * posthog-js (MIT, (c) PostHog Inc.). The build bundles this module and those
 * parts into one file (scripts/build.mjs), so the package installs nothing of
 * `@plovent/browser`, and the client it runs in (`@plovent/react-native`)
 * carries none of it.
 */

export type {
	Client,
	DeepReadonly,
	ExtensionToken,
	RemoteConfigResult,
} from "@plovent/browser/src/common/index.ts";
export type { FeatureFlags } from "@plovent/browser/src/flags/index.ts";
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
	PERSON_PROPERTIES_KEY,
	registerForSession,
	SESSION_RECORDING_START_REASON,
	sessionProperties,
	trackPersonProperties,
} from "@plovent/browser/src/replay/session-props.ts";
export {
	type RecordingStrategy,
	SAMPLE_RATE_KEY,
	SAMPLED_KEY,
	V1RecordingStrategy,
} from "@plovent/browser/src/replay/strategies.ts";
export {
	type OwnProperties,
	V2TriggerGroupStrategy,
} from "@plovent/browser/src/replay/trigger-group-strategy.ts";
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
export type { Disposable, Extension } from "@plovent/browser/src/types.ts";
