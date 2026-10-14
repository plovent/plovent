/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/core.ts.
 */

import { createPostHogCore } from "./posthog.ts";
import type { CorePostHogOptions, PostHog } from "./types.ts";

/** Creates a buffer-only client unless analytics delivery is supplied through `extensions`. */
export const createPostHog = async (options: CorePostHogOptions): Promise<PostHog> =>
	createPostHogCore(options);

export type {
	AnalyticsOptions,
	ApiResponse,
	BrowserClient,
	BrowserFetch,
	BrowserNavigator,
	BootstrapOption,
	CaptureMode,
	CaptureOptions,
	CaptureOutcome,
	CaptureOutcomeStatus,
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
	NewSessionInfo,
	NewSessionReason,
	OptInOptions,
	PersonProfiles,
	PostHog,
	PrivacySignal,
	RemoteConfig,
	SendRequestInit,
	SessionContext,
	StorageLike,
} from "./types.ts";
export { version } from "./version.ts";
export { CONSENT_OPEN_ATTRIBUTE, consentBanner } from "./consent-banner.ts";
