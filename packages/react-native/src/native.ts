/*
 * The client's host on a device: React Native's own modules, and the
 * optional ones the app has (optional.ts). The only module that imports
 * `react-native`, so the rest is tested in Node with a stand-in.
 */

import { AppState, Dimensions, Linking, Platform } from "react-native";
import type { Host } from "./client.ts";
import { optionalModules } from "./optional.ts";

export function nativeHost(): Host {
	return {
		platform: Platform,
		appState: AppState,
		// iOS's screen is the outer display, whatever the app's window; Android's window
		// can leave out the system bars. As posthog-react-native measures.
		dimensions: () => Dimensions.get(Platform.OS === "ios" ? "window" : "screen"),
		initialUrl: () => Linking.getInitialURL(),
		modules: optionalModules(),
	};
}
