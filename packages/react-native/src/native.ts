/*
 * The client's host on a device: React Native's own modules, and the
 * optional ones the app has (optional.ts). The only module that imports
 * `react-native`, so the rest is tested in Node with a stand-in.
 */

import { AppState, Dimensions, Linking, Platform } from "react-native";
import type { Host } from "./client.ts";
import type { ErrorUtilsLike, HermesLike } from "./errors.ts";
import { optionalModules, optionalRecorder } from "./optional.ts";
import { recorderOf } from "./recorder.ts";

/** React Native's error handler and Hermes's own, on the global object where the app has them. */
interface NativeGlobals {
	ErrorUtils?: ErrorUtilsLike;
	HermesInternal?: HermesLike;
}

const globalsOf = (scope: NativeGlobals): Pick<Host, "errorUtils" | "hermes"> => ({
	...(scope.ErrorUtils ? { errorUtils: scope.ErrorUtils } : {}),
	...(scope.HermesInternal ? { hermes: scope.HermesInternal } : {}),
});

/** `@plovent/react-native-replay`'s recorder, its native module on Expo's global, where the app has it. */
const replayOf = (scope: unknown): Pick<Host, "replay"> => {
	const replay = recorderOf(optionalRecorder(), scope);
	return replay ? { replay } : {};
};

export function nativeHost(): Host {
	return {
		platform: Platform,
		appState: AppState,
		// iOS's screen is the outer display, whatever the app's window; Android's window
		// can leave out the system bars. As posthog-react-native measures.
		dimensions: () => Dimensions.get(Platform.OS === "ios" ? "window" : "screen"),
		initialUrl: () => Linking.getInitialURL(),
		modules: optionalModules(),
		...globalsOf(globalThis as NativeGlobals),
		...replayOf(globalThis),
	};
}
