/*
 * The web context: what posthog-js adds to a website's events, as an
 * extension of this client.
 *
 * - Every event carries the page, device and browser context of posthog-js's
 *   `getEventProperties`, the tab's campaign parameters, search keyword and
 *   referrer, the session's entry URL and referrer as `$session_entry_*`, and
 *   the current pageview's id. The browser, system and device are named by
 *   the deployment, from `$raw_user_agent` and the page's `$browser_hints`.
 * - A `$pageview` also carries the page's `title` and `$prev_pageview_*`:
 *   the previous page's path, how long it was viewed and how far it was
 *   scrolled.
 * - With `capturePageview: 'history_change'`, a single-page app's navigation
 *   is a `$pageview`, as posthog-js has it.
 * - When the page is hidden for good, `$pageleave` records the last page's
 *   duration and scroll — admitted before the analytics lane hands its queue
 *   to the browser on the way out.
 *
 * The parts are ported from posthog-js (see each file); this file only wires
 * them together, in the order posthog-js's `capture()` runs them.
 *
 * While the client captures cookieless (`client.cookieless`), the tab's
 * properties are kept in memory, no click-id cookie is read, and no
 * `$session_entry_*` is sent, as posthog-js has no session persistence or
 * session properties then; on a no, what the tab kept is removed.
 */

import type { Client, EventPropertyContext, Extension, ExtensionToken } from "../common/index.ts";
import { createId } from "../id.ts";
import type { StorageLike } from "../types.ts";
import { getEventProperties } from "./event-properties.ts";
import { globals } from "./globals.ts";
import { type CapturePageview, HistoryAutocapture } from "./history.ts";
import {
	PageViewManager,
	type SessionChangeReason,
	type SessionIdChangedCallback,
} from "./page-view.ts";
import { ScrollManager } from "./scroll-manager.ts";
import { CLIENT_SESSION_PROPS, SessionPropsManager } from "./session-props.ts";
import { TabSession } from "./tab-session.ts";

/** How the web context reads a page, as posthog-js's config of the same names has it. */
export interface WebContextOptions {
	/** Keep the campaign parameters of the last URL that had any, for the rest of the tab. Defaults to `true`. */
	saveCampaignParams?: boolean;
	/** Keep the tab's first referrer. Defaults to `true`. */
	saveReferrer?: boolean;
	/** More query parameters to treat as campaign parameters. */
	customCampaignParams?: string[];
	/** Replace the value of click ids (`gclid`, `fbclid` and the rest) with `<masked>` in URLs and properties. */
	maskPersonalDataProperties?: boolean;
	/** More query parameters to mask, with `maskPersonalDataProperties`. */
	customPersonalDataProperties?: string[];
	/** Leave the `#hash` out of URLs. */
	disableCaptureUrlHashes?: boolean;
	/** Leave out `$prev_pageview_*` scroll properties. */
	disableScrollProperties?: boolean;
	/** The element whose scrolling counts, when it is not the document. */
	scrollRootSelector?: string | string[];
	/** Where the tab's campaign parameters and referrer are kept. Defaults to `sessionStorage`; `false` keeps them in memory. */
	sessionStorage?: StorageLike | false;
}

export interface WebAnalyticsOptions extends WebContextOptions {
	/** Which navigations are a `$pageview`, as the client option of the same name. Defaults to `'history_change'`. */
	capturePageview?: CapturePageview;
	/** Capture `$pageleave`. Defaults to `'if_capture_pageview'`. */
	capturePageleave?: boolean | "if_capture_pageview";
}

export type WebAnalyticsExtension = Extension;

export const WebAnalytics = "web" as ExtensionToken<WebAnalyticsExtension>;

const getSessionStorage = (): StorageLike | undefined => {
	try {
		return globalThis.sessionStorage;
	} catch {
		return undefined;
	}
};

/** A session change as posthog-js's session manager reports it. */
const changeReason = (reason: EventPropertyContext["newSessionReason"]): SessionChangeReason => ({
	noSessionId: reason === "reset",
	activityTimeout: reason === "idleTimeout",
	sessionPastMaximumLength: reason === "maxLength",
	// A session this tab did not start: another tab rotated it first.
	...(reason === undefined ? { crossTabAdoption: true } : {}),
});

export const webAnalytics = (options: WebAnalyticsOptions = {}): WebAnalyticsExtension => {
	const capturePageview = options.capturePageview ?? "history_change";
	const capturePageleave = options.capturePageleave ?? "if_capture_pageview";
	const config = {
		capture_pageview: capturePageview,
		disable_capture_url_hashes: options.disableCaptureUrlHashes ?? false,
		disable_scroll_properties: options.disableScrollProperties ?? false,
		scroll_root_selector: options.scrollRootSelector,
		mask_personal_data_properties: options.maskPersonalDataProperties ?? false,
		custom_personal_data_properties: options.customPersonalDataProperties,
	};
	const cleanup: Array<() => void> = [];

	return {
		name: WebAnalytics,
		setup(client: Client) {
			const sessionListeners = new Set<SessionIdChangedCallback>();
			const sessionManager = {
				onSessionId(callback: SessionIdChangedCallback): () => void {
					sessionListeners.add(callback);
					return () => {
						sessionListeners.delete(callback);
					};
				},
			};
			const scrollManager = new ScrollManager({ config });
			const pageViews = new PageViewManager({
				config,
				scrollManager,
				sessionManager,
				logger: client.logger,
			});
			const sessionProps = new SessionPropsManager({ config }, sessionManager, {
				get props() {
					return { [CLIENT_SESSION_PROPS]: client.kv.get(CLIENT_SESSION_PROPS) };
				},
				register(props) {
					client.kv.set(props);
				},
			});
			const tabStorage =
				options.sessionStorage === false
					? undefined
					: (options.sessionStorage ?? getSessionStorage());
			const tab = new TabSession(
				client.cookieless ? undefined : tabStorage,
				`ph_${client.projectToken}_web_session`,
			);
			const tabOptions = {
				saveCampaignParams: options.saveCampaignParams ?? true,
				saveReferrer: options.saveReferrer ?? true,
				customCampaignParams: options.customCampaignParams,
				maskPersonalDataProperties: config.mask_personal_data_properties,
				customPersonalDataProperties: config.custom_personal_data_properties,
			};
			if (client.onConsentChange) {
				const consent = client.onConsentChange(({ cookieless, forget }) => {
					if (forget) tab.forget(tabStorage);
					tab.setStorage(cookieless ? undefined : tabStorage);
				});
				cleanup.push(() => consent.dispose());
			}

			let lastSessionId: string | undefined;
			const registration = client.registerDynamicEventProperties((context) => {
				// What posthog-js's session manager does as it settles the event's session.
				if (context.sessionId !== lastSessionId) {
					const reason =
						lastSessionId === undefined ? undefined : changeReason(context.newSessionReason);
					lastSessionId = context.sessionId;
					if (context.newSessionReason === "reset") {
						tab.clear();
					}
					for (const listener of [...sessionListeners]) {
						listener(context.sessionId, context.windowId, reason);
					}
				}
				// What its capture() does to the tab's session persistence, before building the event.
				const cookieless = client.cookieless === true;
				tab.update(cookieless ? { ...tabOptions, readCookies: false } : tabOptions);

				const properties: Record<string, unknown> = {
					...getEventProperties(
						config.mask_personal_data_properties,
						config.custom_personal_data_properties,
						config.disable_capture_url_hashes,
						// Where consent is asked and not yet given, nothing is read of the device.
						client.cookielessStrict === true,
					),
					...tab.properties(),
					// A cookieless visitor's session is the deployment's: none of its own to enter.
					...(cookieless ? {} : sessionProps.getSessionProps()),
				};
				if (context.event === "$pageview") {
					Object.assign(properties, pageViews.doPageView(context.timestamp, context.uuid));
					const title = globals.document?.title;
					if (title !== undefined) {
						properties.title = title;
					}
				} else if (context.event === "$pageleave") {
					Object.assign(properties, pageViews.doPageLeave(context.timestamp));
				} else {
					Object.assign(properties, pageViews.doEvent());
				}
				return properties;
			});
			cleanup.push(
				() => registration.dispose(),
				() => pageViews.destroy(),
			);

			if (!config.disable_scroll_properties) {
				scrollManager.startMeasuringScrollPosition();
				cleanup.push(() => scrollManager.stopMeasuringScrollPosition());
			}

			const history = new HistoryAutocapture({
				capture: (event, properties) => client.capture(event, properties),
				config,
				logger: client.logger,
			});
			history.startIfEnabled();
			cleanup.push(() => history.stop());

			const pageleave =
				capturePageleave === true ||
				(capturePageleave === "if_capture_pageview" && !!capturePageview);
			const window = globals.window;
			if (pageleave && window) {
				// posthog-js listens for `pagehide`, or `unload` where there is none.
				const teardownEvent = "onpagehide" in window ? "pagehide" : "unload";
				// Capture phase: at the window itself, capturing listeners run
				// before the lane's own teardown listener hands the queue to a
				// keepalive request, so the $pageleave goes with it.
				//
				// And a second chance: Firefox (154) cuts short the first `pagehide`
				// listener of a tab being closed, with no exception to catch, and
				// this one is usually the page's first. A second listener, in the
				// bubble phase and still ahead of the lane's, captures the
				// $pageleave the first did not finish. It goes under the same id,
				// the event's `event_id`, so where the first was cut after queuing
				// it, a question that deduplicates counts it once.
				let leaving: { event: Event; uuid: string; captured: boolean } | undefined;
				const onTeardown = (event: Event): void => {
					leaving = { event, uuid: createId(), captured: false };
					client.capture("$pageleave", null, { uuid: leaving.uuid });
					leaving.captured = true;
				};
				const onTeardownMissed = (event: Event): void => {
					const started = leaving?.event === event ? leaving : undefined;
					if (started?.captured) return;
					client.capture("$pageleave", null, started ? { uuid: started.uuid } : {});
				};
				window.addEventListener(teardownEvent, onTeardown, { capture: true });
				window.addEventListener(teardownEvent, onTeardownMissed);
				cleanup.push(() => {
					window.removeEventListener(teardownEvent, onTeardown, { capture: true });
					window.removeEventListener(teardownEvent, onTeardownMissed);
				});
			}
		},
		dispose() {
			for (const step of cleanup.splice(0).reverse()) {
				try {
					step();
				} catch {
					// Cleanup is best effort.
				}
			}
		},
	};
};
