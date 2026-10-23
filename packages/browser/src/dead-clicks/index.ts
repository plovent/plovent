/*
 * Dead clicks for `@plovent/browser`: a click that changes nothing, captured
 * as `$dead_click` with the element it landed on, as web analytics'
 * frustration metrics count them; and a touch swipe that changes nothing, as
 * `$dead_swipe`.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: posthog-js
 * packages/browser/src/extensions/dead-clicks-autocapture.ts
 * (`DeadClicksAutocapture`), and its detector (detector.ts).
 *
 * Changed for Plovent:
 * - The detector is loaded with a dynamic import, and only while dead clicks
 *   are on, so a page that leaves them off never downloads it.
 * - The page has one detector, which dead clicks and heatmaps share
 *   (`shareDeadClicksDetector`): one mutation observer and one set of
 *   listeners for the clicks both read. Dead clicks' thresholds are the ones it
 *   runs with.
 * - What the project's remote config said (`captureDeadClicks`) is kept in
 *   the extension's own storage, so the next page starts as this one left
 *   off.
 * - `enabled` decides alone where it is set. posthog-js also turns dead
 *   clicks on for any `capture_dead_clicks` object; here the thresholds can be
 *   tuned while the project still decides.
 */

import type {
	Client,
	DeepReadonly,
	Disposable,
	Extension,
	ExtensionToken,
	RemoteConfigResult,
} from "../common/index.ts";
import type { DeadClicksAutoCaptureConfig } from "../dom/types.ts";

/** posthog-js's `capture_dead_clicks` settings, in camel case. */
export interface DeadClicksOptions {
	/**
	 * Capture dead clicks whatever the project says (`true`), or never
	 * (`false`). Unset, the project decides in its remote config
	 * (`captureDeadClicks`, Plovent's `CAPTURE_DEAD_CLICKS`).
	 */
	enabled?: boolean | undefined;
	/** Not dead if a scroll follows within this. Default 100. */
	scrollThresholdMs?: number | undefined;
	/** Not dead if a selection changes within this, either side. 0 turns that off. Default 100. */
	selectionChangeThresholdMs?: number | undefined;
	/** Not dead if the DOM changes within this. Default 2500. */
	mutationThresholdMs?: number | undefined;
	/** Count clicks with ctrl, shift, alt or meta held. Default false. */
	captureClicksWithModifierKeys?: boolean | undefined;
	/** Also capture touch swipes that change nothing, as `$dead_swipe`. Default true. */
	captureDeadSwipes?: boolean | undefined;
	/** How far a touch must move to be a swipe. Default 30. */
	swipeThresholdPx?: number | undefined;
	/** At most this many dead swipes a page load. Default 10. */
	maxDeadSwipesPerPageLoad?: number | undefined;
	/**
	 * CSS selectors not to count dead clicks on. Unset, `.ph-no-deadclick`,
	 * `.ph-no-capture`, `.plovent-no-deadclick` and `.plovent-no-capture`.
	 */
	cssSelectorIgnorelist?: string[] | undefined;
	/** Element attributes never to capture with a dead click. */
	elementAttributeIgnorelist?: string[] | undefined;
	/** Capture no element attributes. */
	maskAllElementAttributes?: boolean | undefined;
	/** Capture no element text. */
	maskAllText?: boolean | undefined;
	/** Leave the `#hash` out of captured links. */
	disableCaptureUrlHashes?: boolean | undefined;
}

export interface DeadClicks extends Extension {
	/** Whether dead clicks are being captured now. */
	readonly isEnabled: boolean;
	/** Resolves true once the detector has loaded; false where it could not, or nothing asked for it yet. */
	ready(): Promise<boolean>;
}

/** The installed dead-clicks extension, resolved without importing its implementation. */
export const DeadClicksExtension = "deadClicks" as ExtensionToken<DeadClicks>;

/** What a project's remote config last said of dead clicks, kept across pages: posthog-js's key. */
export const DEAD_CLICKS_ENABLED_SERVER_SIDE = "$dead_clicks_enabled_server_side";

const importDetector = () => import("./detector.ts");

/** posthog-js's `DeadClicksAutoCaptureConfig`, from the options. */
export function detectorConfigFor(options: DeadClicksOptions): DeadClicksAutoCaptureConfig {
	const config: DeadClicksAutoCaptureConfig = {};
	if (options.scrollThresholdMs !== undefined)
		config.scroll_threshold_ms = options.scrollThresholdMs;
	if (options.selectionChangeThresholdMs !== undefined) {
		config.selection_change_threshold_ms = options.selectionChangeThresholdMs;
	}
	if (options.mutationThresholdMs !== undefined) {
		config.mutation_threshold_ms = options.mutationThresholdMs;
	}
	if (options.captureClicksWithModifierKeys !== undefined) {
		config.capture_clicks_with_modifier_keys = options.captureClicksWithModifierKeys;
	}
	if (options.captureDeadSwipes !== undefined)
		config.capture_dead_swipes = options.captureDeadSwipes;
	if (options.swipeThresholdPx !== undefined) config.swipe_threshold_px = options.swipeThresholdPx;
	if (options.maxDeadSwipesPerPageLoad !== undefined) {
		config.max_dead_swipes_per_page_load = options.maxDeadSwipesPerPageLoad;
	}
	if (options.cssSelectorIgnorelist !== undefined) {
		config.css_selector_ignorelist = options.cssSelectorIgnorelist;
	}
	if (options.elementAttributeIgnorelist !== undefined) {
		config.element_attribute_ignorelist = options.elementAttributeIgnorelist;
	}
	return config;
}

/** Dead clicks and dead swipes, where the options or the project turn them on. */
export const deadClicks = (options: DeadClicksOptions = {}): DeadClicks => {
	const configured: DeadClicksOptions = { ...options };
	let client: Client | undefined;
	let disposed = false;
	let remoteEnabled = false;
	/** This extension's subscription to the page's detector, while dead clicks are captured. */
	let detector: { dispose(): void } | undefined;
	let loading: Promise<boolean> | undefined;
	/** Bumped on every stop, so a load that was asked for before it starts nothing after. */
	let generation = 0;
	const subscriptions: Disposable[] = [];

	const isEnabled = (): boolean => configured.enabled ?? remoteEnabled;

	const stop = (): void => {
		generation++;
		detector?.dispose();
		detector = undefined;
	};

	/** Loads the detector, once, and starts it on the document. */
	const start = (): Promise<boolean> => {
		if (detector) {
			return Promise.resolve(true);
		}
		if (disposed || !client) {
			return Promise.resolve(false);
		}
		const asked = generation;
		loading ??= importDetector()
			.then((module) => {
				loading = undefined;
				const document = globalThis.document as Document | undefined;
				if (disposed || !client || asked !== generation || !isEnabled() || !document) {
					return false;
				}
				const owner = client;
				const host = {
					capture: (
						event: string,
						properties: Record<string, unknown>,
						captureOptions?: { timestamp?: Date },
					) => owner.capture(event, properties, captureOptions),
					config: {
						mask_all_element_attributes: configured.maskAllElementAttributes,
						mask_all_text: configured.maskAllText,
						disable_capture_url_hashes: configured.disableCaptureUrlHashes,
					},
				};
				const config = detectorConfigFor(configured);
				detector = module.shareDeadClicksDetector(document, {
					swipes: config.capture_dead_swipes !== false,
					config,
					onDeadClick: (click, properties) =>
						module.captureDeadClick(host, config.element_attribute_ignorelist, click, properties),
				});
				return true;
			})
			.catch(() => {
				loading = undefined;
				client?.logger.warn("dead clicks could not load their detector: none are captured");
				return false;
			});
		return loading;
	};

	const startIfEnabledOrStop = (): void => {
		if (!disposed && isEnabled()) {
			void start();
		} else {
			stop();
		}
	};

	const onRemoteConfig = (result: DeepReadonly<RemoteConfigResult>): void => {
		if (disposed || !result.ok) {
			// Failure behaves like a response without a captureDeadClicks key.
			return;
		}
		const config = result.config as Readonly<Record<string, unknown>>;
		if (!("captureDeadClicks" in config)) {
			return;
		}
		remoteEnabled = !!config.captureDeadClicks;
		try {
			client?.kv.set(DEAD_CLICKS_ENABLED_SERVER_SIDE, remoteEnabled);
		} catch (error) {
			client?.logger.error("Failed to keep the project's dead clicks setting", error);
		}
		startIfEnabledOrStop();
	};

	return {
		name: DeadClicksExtension,
		get isEnabled() {
			return detector !== undefined;
		},
		setup: async (value: Client) => {
			client = value;
			await value.kv.initialize();
			if (disposed) {
				return;
			}
			remoteEnabled = value.kv.get<boolean>(DEAD_CLICKS_ENABLED_SERVER_SIDE) === true;
			startIfEnabledOrStop();
			subscriptions.push(value.onRemoteConfig(onRemoteConfig));
		},
		ready: () => (detector ? Promise.resolve(true) : (loading ?? Promise.resolve(false))),
		dispose: () => {
			disposed = true;
			subscriptions.splice(0).forEach((subscription) => subscription.dispose());
			stop();
			client = undefined;
		},
	};
};
