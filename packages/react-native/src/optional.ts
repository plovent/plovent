/*
 * The modules the client uses where the app has them, and goes without
 * where it does not. Each is a `require` inside a `try`, which Metro bundles
 * when the module is installed and leaves to fail, caught, when it is not,
 * as posthog-react-native loads the same modules. Written out one by one, as
 * Metro sees a `require` as optional only where it sits in the `try` itself.
 */

import type { AppModules } from "./app.ts";
import type { AsyncStorageLike, ExpoFileSystemLike } from "./storage.ts";

declare const require: (id: string) => unknown;

export interface OptionalModules extends AppModules {
	fileSystem?: ExpoFileSystemLike | undefined;
	asyncStorage?: AsyncStorageLike | undefined;
}

export function optionalModules(): OptionalModules {
	const modules: OptionalModules = {};
	try {
		modules.fileSystem = require("expo-file-system") as ExpoFileSystemLike;
	} catch {
		// Not installed: AsyncStorage, else memory.
	}
	try {
		modules.asyncStorage = (
			require("@react-native-async-storage/async-storage") as { default: AsyncStorageLike }
		).default;
	} catch {
		// Not installed.
	}
	try {
		modules.application = require("expo-application") as AppModules["application"];
	} catch {
		// Not installed: no app name, id, version or build.
	}
	try {
		modules.device = require("expo-device") as AppModules["device"];
	} catch {
		// Not installed: the OS from React Native's Platform, and no device model.
	}
	try {
		modules.localization = require("expo-localization") as AppModules["localization"];
	} catch {
		// Not installed: no locale, and the runtime's time zone.
	}
	return modules;
}

/** `@plovent/react-native-replay`'s JavaScript, where the app has the package (recorder.ts). */
export function optionalRecorder(): unknown {
	try {
		return require("@plovent/react-native-replay");
	} catch {
		// Not installed: nothing is recorded.
		return undefined;
	}
}
