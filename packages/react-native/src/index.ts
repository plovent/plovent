/*
 * `@plovent/react-native` on a device: the client, and the provider and hook
 * that give it to React.
 */

import { createPloventWith, type Plovent, type PloventOptions } from "./client.ts";
import { nativeHost } from "./native.ts";

export type {
	CaptureOptions,
	FlagValue,
	JsonType,
	Plovent,
	PloventFlagsOptions,
	PloventOptions,
} from "./client.ts";
export type { ErrorCaptureConfig, PloventErrorsOptions } from "./errors.ts";
export type { StorageKind } from "./storage.ts";
export {
	PloventProvider,
	type PloventProviderProps,
	useFeatureFlag,
	useFeatureFlagEnabled,
	useFeatureFlagPayload,
	usePlovent,
} from "./react.tsx";

/** The app's client, made once at its start. */
export function createPlovent(options: PloventOptions): Plovent {
	return createPloventWith(options, nativeHost());
}
