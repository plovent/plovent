/*
 * The client on the web, as Expo web runs an app: `@plovent/browser`'s own,
 * which captures the pages it is shown, their leaves and what a browser
 * says, keeps what it keeps in the browser's cookie and local storage, and
 * sends its events as `plovent-browser`, as it does on any site, with its
 * flags and errors, and its consent: with `consent`, a visitor who has not
 * answered is counted without cookies, as on any site. It answers as the
 * device's client does (facade.ts), so an app's code is the same on both.
 *
 * Where there is no window, as when Expo renders the app's pages ahead of
 * time or a test runs in Node, it is a client that sends nothing.
 */

import { createPostHog, version as browserVersion } from "@plovent/browser";
import { errors as browserErrors, type ErrorsOptions } from "@plovent/browser/errors";
import { flags } from "@plovent/browser/flags";
import { consentSettingOf, fromBrowser, UNKNOWN_CONSENT } from "./consent.ts";
import type { ErrorCaptureConfig } from "./errors.ts";
import { facade } from "./facade.ts";
import type { Plovent, PloventOptions } from "./types.ts";

const LIBRARY = Object.freeze({ name: "plovent-browser", version: browserVersion });

/** The device's names for which errors are captured, as the browser's errors name them. */
const browserCapture = (
	capture: boolean | ErrorCaptureConfig,
): NonNullable<ErrorsOptions["capture"]> =>
	typeof capture === "object" && capture !== null
		? {
				unhandledErrors: capture.uncaughtExceptions !== false,
				unhandledRejections: capture.unhandledRejections !== false,
				consoleErrors: capture.console === true,
			}
		: capture;

/** A client that sends nothing: where there is no window to send from. */
const inert = (): Plovent => ({
	ready: async () => {},
	startSessionRecording: () => {},
	stopSessionRecording: () => {},
	isSessionReplayActive: () => false,
	capture: () => {},
	screen: () => {},
	identify: async () => {},
	group: async () => {},
	reset: () => {},
	optIn: () => {},
	optOut: () => {},
	hasOptedOut: () => false,
	getConsent: () => UNKNOWN_CONSENT,
	onConsent: () => () => {},
	flush: async () => {},
	shutdown: async () => {},
	captureException: () => {},
	getFeatureFlag: () => undefined,
	isFeatureEnabled: () => undefined,
	getFeatureFlagPayload: () => undefined,
	getFeatureFlags: () => ({}),
	onFeatureFlags: () => () => {},
	reloadFeatureFlags: async () => {},
	distinctId: undefined,
	sessionId: undefined,
	storage: undefined,
	capturesPages: true,
	library: LIBRARY,
});

export function createPloventWeb(
	options: PloventOptions,
	scope: { window?: unknown } = globalThis,
): Plovent {
	if (scope.window === undefined) return inert();
	const consent = consentSettingOf(options);
	const warn = (message: string, error?: unknown) => {
		if (options.debug)
			console.warn(`[Plovent] ${message}`, ...(error === undefined ? [] : [error]));
	};
	return facade(
		async () => {
			const featureFlags = options.flags === false ? undefined : flags({ ...options.flags });
			const errors =
				options.errors === false
					? undefined
					: browserErrors({
							...(options.errors?.capture === undefined
								? {}
								: { capture: browserCapture(options.errors.capture) }),
							...(options.errors?.rateLimiterBucketSize === undefined
								? {}
								: { rateLimiterBucketSize: options.errors.rateLimiterBucketSize }),
							...(options.errors?.rateLimiterRefillRate === undefined
								? {}
								: { rateLimiterRefillRate: options.errors.rateLimiterRefillRate }),
						});
			const core = await createPostHog({
				projectToken: options.projectToken,
				apiHost: options.apiHost,
				...(options.flagsHost === undefined ? {} : { flagsHost: options.flagsHost }),
				...(options.storage === "memory" ? { storage: false as const } : {}),
				...(options.personProfiles ? { personProfiles: options.personProfiles } : {}),
				...(consent ? { consent } : {}),
				...(options.optOutByDefault ? { optOutByDefault: true } : {}),
				...(options.debug ? { debug: true } : {}),
				extensions: [...(featureFlags ? [featureFlags] : []), ...(errors ? [errors] : [])],
			});
			let screenName: string | undefined;
			core.registerDynamicEventProperties(() =>
				screenName === undefined ? {} : { $screen_name: screenName },
			);
			return {
				core,
				featureFlags,
				captureException: (error, properties) => errors?.captureException(error, properties),
				persist: async () => {},
				stop: () => {},
				storage: "browser",
				setScreen: (name) => {
					screenName = name;
				},
				optIn: () => core.optIn(),
				optOut: () => core.optOut(),
				consent: () => fromBrowser(core.getConsent()),
				onConsent: (listener) => core.onConsent((status) => listener(fromBrowser(status))),
			};
		},
		{ library: LIBRARY, capturesPages: true, warn },
	);
}
