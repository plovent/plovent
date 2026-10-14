/**
 * The one-script build's entry (`plovent-browser.min.js`, scripts/build.mjs),
 * which sets `window.plovent`: the client, and errors, flags, session replay,
 * autocapture, heatmaps, dead clicks, tracing headers and the identity cookie
 * as extensions whose code loads from
 * beside the script when a page installs them, so that a page pays for none
 * of them until it does.
 *
 * Each extension here is a stand-in that, as the client sets it up, imports
 * the extension's own module from beside the script (`plovent-errors.min.mjs`,
 * `plovent-flags.min.mjs`, `plovent-replay.min.mjs`,
 * `plovent-autocapture.min.mjs`, `plovent-heatmaps.min.mjs`,
 * `plovent-dead-clicks.min.mjs`, `plovent-tracing.min.mjs`,
 * `plovent-cookie.min.mjs`), and from then on is that extension:
 * `createPostHog` resolves once it has. A classic script's `import()`
 * resolves against the script's own URL, so they load from wherever it did.
 * Before then, what must never throw does not: `captureException` waits for
 * errors to load, a flag reads as not loaded, replay reads as waiting, and
 * autocapture, heatmaps and dead clicks as off.
 */

import type { BrowserClient } from "./browser-client.ts";
import type { Autocapture, AutocaptureOptions } from "./autocapture/index.ts";
import type { Client, Disposable, Extension } from "./common/index.ts";
import type { DeadClicks, DeadClicksOptions } from "./dead-clicks/index.ts";
import type { Errors, ErrorsOptions } from "./errors/index.ts";
import type { FeatureFlags, FlagsCallback, FlagsOptions } from "./flags/index.ts";
import type { Heatmaps, HeatmapsOptions } from "./heatmaps/index.ts";
import type { IdentityCookieExtension, IdentityCookieOptions } from "./cookie/index.ts";
import type { SessionReplayExtension, SessionReplayOptions } from "./replay/index.ts";
import type { TracingHeaders, TracingHeadersOptions } from "./tracing/index.ts";

export { createPostHog, version } from "./index.ts";
// The consent banner, from `plovent-consent.min.mjs` once a visitor is asked or opens their choices.
export { CONSENT_OPEN_ATTRIBUTE, consentBanner } from "./consent-banner.ts";

/** The extensions' names, as `getExtension` takes them. */
export const ErrorsExtension = "errors";
export const FeatureFlagsExtension = "featureFlags";
export const SessionReplay = "session-replay";
export const AutocaptureExtension = "autocapture";
export const HeatmapsExtension = "heatmaps";
export const DeadClicksExtension = "deadClicks";
export const TracingHeadersExtension = "tracingHeaders";
export const IdentityCookie = "identityCookie";

/**
 * A stand-in for an extension whose module loads from beside the script as
 * the client sets it up. Until then, `before` answers, and what it queued with
 * `later` runs on the extension once it has loaded.
 */
function beside<E extends Extension>(
	name: string,
	load: () => Promise<E>,
	before: (later: (action: (extension: E) => void) => void) => Partial<E>,
): E {
	let inner: E | undefined;
	let disposed = false;
	const queued: Array<(extension: E) => void> = [];
	const early = before((action) => {
		if (inner) {
			action(inner);
		} else {
			queued.push(action);
		}
	});
	const own: Extension = {
		name,
		setup: async (client: Client) => {
			const extension = await load();
			if (disposed) {
				return;
			}
			await extension.setup(client as BrowserClient);
			inner = extension;
			for (const action of queued.splice(0)) {
				try {
					action(extension);
				} catch {
					// what was asked of it early must not stop the rest
				}
			}
		},
		dispose: () => {
			disposed = true;
			queued.length = 0;
			inner?.dispose?.();
		},
	};
	return new Proxy(own, {
		get(target, property, receiver) {
			if (property in target) {
				return Reflect.get(target, property, receiver);
			}
			const source: object = inner ?? early;
			const value = Reflect.get(source, property);
			return typeof value === "function" ? value.bind(source) : value;
		},
		has(target, property) {
			return property in target || property in (inner ?? early);
		},
	}) as unknown as E;
}

/** Exception capture, from `plovent-errors.min.mjs`. */
export const errors = (options?: ErrorsOptions): Errors =>
	beside<Errors>(
		ErrorsExtension,
		async () => (await import("./errors/index.ts")).errors(options),
		(later) => ({
			captureException: (error, properties) =>
				later((extension) => extension.captureException(error, properties)),
			sendExceptionEvent: (properties) =>
				later((extension) => extension.sendExceptionEvent(properties)),
			isCapturing: false,
			ready: () =>
				new Promise<boolean>((resolve) =>
					later((extension) => void extension.ready().then(resolve)),
				),
		}),
	);

/** Feature flags, from `plovent-flags.min.mjs`. */
export const flags = (options?: FlagsOptions): FeatureFlags =>
	beside<FeatureFlags>(
		FeatureFlagsExtension,
		async () => (await import("./flags/index.ts")).flags(options),
		(later) => ({
			getFeatureFlag: () => undefined,
			getFeatureFlagValue: () => undefined,
			isFeatureEnabled: ((_key: string, read?: { defaultValue?: boolean }) =>
				read?.defaultValue) as FeatureFlags["isFeatureEnabled"],
			getFeatureFlagPayload: () => undefined,
			getAllFeatureFlags: () => [],
			hasLoadedFlags: false,
			onFeatureFlags: (callback: FlagsCallback): Disposable => {
				let subscription: Disposable | undefined;
				let disposed = false;
				later((extension) => {
					if (!disposed) {
						subscription = extension.onFeatureFlags(callback);
					}
				});
				return {
					dispose: () => {
						disposed = true;
						subscription?.dispose();
					},
				};
			},
		}),
	);

/** Session replay, from `plovent-replay.min.mjs`; its recorder and parts load from beside it in turn. */
export const sessionReplay = (options?: SessionReplayOptions): SessionReplayExtension =>
	beside<SessionReplayExtension>(
		SessionReplay,
		async () => (await import("./replay/index.ts")).sessionReplay(options),
		(later) => ({
			status: "awaiting_config",
			started: false,
			startRecording: (overrides) => later((extension) => extension.startRecording(overrides)),
			stopRecording: () => later((extension) => extension.stopRecording()),
			addCustomEvent: () => false,
		}),
	);

/** Autocapture and rage clicks, from `plovent-autocapture.min.mjs`; what captures loads from beside it in turn. */
export const autocapture = (options?: AutocaptureOptions): Autocapture =>
	beside<Autocapture>(
		AutocaptureExtension,
		async () => (await import("./autocapture/index.ts")).autocapture(options),
		() => ({ isEnabled: false, ready: () => Promise.resolve(false) }),
	);

/** Heatmaps, from `plovent-heatmaps.min.mjs`; their collector loads from beside it in turn. */
export const heatmaps = (options?: HeatmapsOptions): Heatmaps =>
	beside<Heatmaps>(
		HeatmapsExtension,
		async () => (await import("./heatmaps/index.ts")).heatmaps(options),
		() => ({ isEnabled: false, ready: () => Promise.resolve(false) }),
	);

/** Dead clicks, from `plovent-dead-clicks.min.mjs`; their detector loads from beside it in turn. */
export const deadClicks = (options?: DeadClicksOptions): DeadClicks =>
	beside<DeadClicks>(
		DeadClicksExtension,
		async () => (await import("./dead-clicks/index.ts")).deadClicks(options),
		() => ({ isEnabled: false, ready: () => Promise.resolve(false) }),
	);

/** The visitor's ids on the page's own requests, from `plovent-tracing.min.mjs`. */
export const tracingHeaders = (options?: TracingHeadersOptions): TracingHeaders =>
	beside<TracingHeaders>(
		TracingHeadersExtension,
		async () => (await import("./tracing/index.ts")).tracingHeaders(options),
		() => ({ hosts: [] }),
	);

/** The identity cookie, from `plovent-cookie.min.mjs`. */
export const identityCookie = (options?: IdentityCookieOptions): IdentityCookieExtension =>
	beside<IdentityCookieExtension>(
		IdentityCookie,
		async () => (await import("./cookie/index.ts")).identityCookie(options),
		() => ({ read: () => undefined }),
	);
