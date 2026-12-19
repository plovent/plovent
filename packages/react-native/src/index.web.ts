/*
 * `@plovent/react-native` on the web, as Expo web runs an app (the package's
 * `browser` export), and where it renders ahead of time (`node`): the
 * browser client, answering as the device's does (web.ts), and the same
 * provider and hooks.
 */

import type { Plovent, PloventOptions } from "./types.ts";
import { createPloventWeb } from "./web.ts";

export type {
	CaptureOptions,
	FlagValue,
	JsonType,
	Plovent,
	PloventFlagsOptions,
	PloventOptions,
	PloventReplayOptions,
} from "./types.ts";
export type { ConsentSetting, PloventConsent } from "./consent.ts";
export type { ErrorCaptureConfig, PloventErrorsOptions } from "./errors.ts";
export type { StorageKind } from "./storage.ts";
export {
	PloventProvider,
	type PloventProviderProps,
	useConsent,
	useFeatureFlag,
	useFeatureFlagEnabled,
	useFeatureFlagPayload,
	usePlovent,
} from "./react.tsx";

/** The app's client, made once at its start. */
export function createPlovent(options: PloventOptions): Plovent {
	return createPloventWeb(options);
}
