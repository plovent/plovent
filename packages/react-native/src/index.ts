/*
 * `@plovent/react-native` on a device: the client, and the provider and hooks
 * that give it to React. On the web, index.web.ts.
 */

import { createPloventWith } from "./client.ts";
import { nativeHost } from "./native.ts";
import type { Plovent, PloventOptions } from "./types.ts";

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
	return createPloventWith(options, nativeHost());
}
