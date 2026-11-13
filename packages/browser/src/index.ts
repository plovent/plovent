/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/index.ts.
 *
 * Changed for Plovent: the web context (web/web.ts) is installed by
 * default, as posthog-js has it; and delivery is part of the client rather
 * than loaded on the first event (automatic-analytics.ts says why).
 */

import { isAnalyticsExtension } from "./analytics-internal.ts";
import { analytics } from "./automatic-analytics.ts";
import { createPostHogCore } from "./posthog.ts";
import type { PostHog, PostHogOptions } from "./types.ts";
import { WebAnalytics, webAnalytics } from "./web/web.ts";

/**
 * Creates a browser client with first-party analytics delivery, there from
 * setup, and the web context installed.
 */
export const createPostHog = async (options: PostHogOptions): Promise<PostHog> => {
	const extensions = [...(options?.extensions ?? [])];
	let loadingError: unknown;
	// The web context, ahead of the configured extensions so that their
	// properties win over its own. The core still captures the initial
	// pageview; this adds a single-page app's navigation.
	if (!extensions.some((extension) => extension.name === WebAnalytics)) {
		let web: PostHogOptions["web"] = {};
		let capturePageview: PostHogOptions["capturePageview"];
		let capturePageleave: PostHogOptions["capturePageleave"];
		let storage: PostHogOptions["storage"];
		try {
			web = options?.web ?? web;
			capturePageview = options?.capturePageview;
			capturePageleave = options?.capturePageleave;
			storage = options?.storage;
		} catch {
			// Unavailable configuration uses defaults.
		}
		if (web !== false) {
			try {
				extensions.unshift(
					webAnalytics({
						...web,
						...(capturePageview === undefined ? {} : { capturePageview }),
						...(capturePageleave === undefined ? {} : { capturePageleave }),
						// A client told to keep nothing in storage keeps nothing in sessionStorage either.
						...(storage === false && web.sessionStorage === undefined
							? { sessionStorage: false }
							: {}),
					}),
				);
			} catch (error) {
				loadingError = error;
			}
		}
	}
	if (!extensions.some(isAnalyticsExtension)) {
		let configuration: PostHogOptions["analytics"] = {};
		try {
			configuration = options?.analytics ?? configuration;
		} catch {
			// Unavailable configuration uses defaults.
		}
		if (configuration !== false) {
			try {
				extensions.unshift(analytics(configuration));
			} catch (error) {
				loadingError = error;
			}
		}
	}
	const client = await createPostHogCore(options, extensions);
	if (loadingError) {
		client.logger.error("Automatic analytics loading failed", loadingError);
	}
	return client;
};

export type {
	AnalyticsConfiguration,
	AnalyticsOptions,
	ApiResponse,
	AutomaticAnalyticsOptions,
	BrowserClient,
	BrowserFetch,
	BrowserNavigator,
	BootstrapOption,
	CaptureMode,
	CaptureOptions,
	CaptureOutcome,
	CaptureOutcomeStatus,
	CapturePageview,
	CaptureSummary,
	ConsentChoice,
	ConsentSetting,
	ConsentStatus,
	CookielessMode,
	CorePostHogOptions,
	Disposable,
	EventPropertyContext,
	Extension,
	GroupInfo,
	IdentifyInfo,
	LoadStrategy,
	NewSessionInfo,
	NewSessionReason,
	OptInOptions,
	PersonProfiles,
	PostHog,
	PrivacySignal,
	PostHogOptions,
	RemoteConfig,
	SendRequestInit,
	SessionContext,
	StorageLike,
	WebContextOptions,
} from "./types.ts";
export { version } from "./version.ts";
export { CONSENT_OPEN_ATTRIBUTE, consentBanner } from "./consent-banner.ts";
export type { ConsentOptions, ConsentPosition, ConsentText } from "./consent-options.ts";
