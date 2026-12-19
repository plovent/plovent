/*
 * `@plovent/react-native-replay`'s JavaScript: what `@plovent/react-native`
 * loads where the app has this package, an optional `require` of it, to
 * record with its native module. Nothing here is for the app to call: the
 * client records whenever the project records.
 */

import {
	DeviceReplay,
	type DeviceReplayGates,
	findReplayModule,
	type PloventReplayOptions,
} from "./recorder.ts";

/**
 * What this JavaScript offers `@plovent/react-native`: a client that speaks
 * another leaves it alone, and records nothing.
 */
export const protocol = 1;

/** Makes the recorder, for the client to run as an extension of its own. */
export type RecorderFactory = (
	options: PloventReplayOptions,
	gates: DeviceReplayGates,
) => DeviceReplay;

/**
 * A recorder for the native module on `scope`'s Expo global, where the app's
 * build has it: none where the app runs without it, in Expo Go for one.
 */
export function recorderFor(scope: unknown): RecorderFactory | undefined {
	const native = findReplayModule(scope);
	return native ? (options, gates) => new DeviceReplay(native, options, gates) : undefined;
}

export {
	DeviceReplay,
	type DeviceReplayGates,
	findReplayModule,
	type NativeReplayOptions,
	type PloventReplayOptions,
	REPLAY_PROTOCOL,
	type ReplayModuleLike,
} from "./recorder.ts";
