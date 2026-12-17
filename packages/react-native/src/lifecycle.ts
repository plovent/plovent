/*
 * The app's life, as posthog-react-native 5.x captures it
 * (`captureAppLifecycleEvents` in its posthog-rn.ts): `Application
 * Installed` the first time the client runs, `Application Updated` when the
 * build differs from the last one seen, with `previous_version` and
 * `previous_build`; `Application Opened` at launch, with `from_background:
 * false` and the URL it was opened with, and again with `from_background:
 * true` each time it comes back; `Application Backgrounded` when it goes. A
 * launch in the background (a background fetch, headless JS) captures its
 * opening when it first comes to the foreground. Plovent captures them unless
 * told not to, where posthog-react-native captures them only when told to.
 *
 * Whether captured or not, the app going to the background writes what the
 * client keeps and sends what is queued, as the app may not run again.
 */

import type { Disposable } from "./core.ts";
import type { DeviceStore } from "./storage.ts";

export interface AppStateLike {
	readonly currentState: string | null | undefined;
	addEventListener(type: "change", listener: (state: string) => void): { remove(): void };
}

export interface LifecycleOptions {
	capture: (event: string, properties?: Record<string, unknown>) => void;
	store: DeviceStore;
	appState: AppStateLike;
	/** The app's version and build, from `appProperties`. */
	version: string | undefined;
	build: string | undefined;
	/** Whether to capture the events; the background's writes and sends happen either way. */
	events: boolean;
	initialUrl: () => Promise<string | null | undefined>;
	/** Runs when the app goes to the background. */
	onBackground: () => void;
	/** Runs when the app comes back. */
	onForeground: () => void;
	warn: (message: string, error?: unknown) => void;
}

const INSTALLED_BUILD = "installed_build";
const INSTALLED_VERSION = "installed_version";

export async function trackLifecycle(options: LifecycleOptions): Promise<Disposable> {
	const { capture, store, appState, version, build, events } = options;
	if (events) {
		if (store.kind === "memory") {
			options.warn(
				"With nothing kept on the device, Application Installed and Application Updated are not captured.",
			);
		} else if (build) {
			const previousBuild = store.getItem(INSTALLED_BUILD);
			const previousVersion = store.getItem(INSTALLED_VERSION);
			if (previousBuild === null) {
				capture("Application Installed");
			} else if (previousBuild !== build) {
				capture("Application Updated", {
					...(previousVersion === null ? {} : { previous_version: previousVersion }),
					previous_build: previousBuild,
				});
			}
			store.setItem(INSTALLED_BUILD, build);
			if (version) store.setItem(INSTALLED_VERSION, version);
			else store.removeItem(INSTALLED_VERSION);
		}
	}
	let url: string | null | undefined;
	if (events) {
		try {
			url = await options.initialUrl();
		} catch (error) {
			options.warn("The URL the app was opened with could not be read.", error);
		}
	}
	const launch = { from_background: false, ...(url ? { url } : {}) };
	let background = appState.currentState === "background";
	let launchPending = background;
	if (events && !launchPending) capture("Application Opened", launch);
	const subscription = appState.addEventListener("change", (state) => {
		if (state === "active" && background) {
			background = false;
			if (events) {
				if (launchPending) capture("Application Opened", launch);
				else capture("Application Opened", { from_background: true });
			}
			launchPending = false;
			options.onForeground();
		} else if (state === "background" && !background) {
			background = true;
			if (events) capture("Application Backgrounded");
			options.onBackground();
		}
	});
	return { dispose: () => subscription.remove() };
}
