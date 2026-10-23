/*
 * Heatmaps for `@plovent/browser`: where a page's visitors click, rage
 * click, dead click and rest the mouse, sent every five seconds as
 * `$$heatmap` events, which Plovent keeps as points of its `heatmaps` table
 * and answers the `heatmap` question from (API.md §5.17). Scroll depth comes
 * with every page view already (`$prev_pageview_max_scroll`).
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: posthog-js
 * packages/browser/src/heatmaps.ts, which collector.ts holds.
 *
 * Changed for Plovent: this entry is small, and the collector is loaded with
 * a dynamic import only while heatmaps are on: where the options say so, or
 * else where the project's remote config does (`heatmaps`, Plovent's
 * `HEATMAPS_OPT_IN`). What the project said is kept in the extension's own
 * storage, so the next page starts as this one left off.
 */

import type {
	Client,
	DeepReadonly,
	Disposable,
	Extension,
	ExtensionToken,
	RemoteConfigResult,
} from "../common/index.ts";
import type { RageclickOptions } from "../dom/types.ts";
import type { HeatmapCollector, HeatmapsHost } from "./collector.ts";

/** posthog-js's `capture_heatmaps` and the settings heatmaps read, in camel case. */
export interface HeatmapsOptions {
	/**
	 * Record heatmaps whatever the project says (`true`), or never (`false`).
	 * Unset, the project decides in its remote config (`heatmaps`).
	 */
	enabled?: boolean | undefined;
	/** How often to send what is buffered, in milliseconds. Default 5000. */
	flushIntervalMilliseconds?: number | undefined;
	/**
	 * Rage clicks, as points of their own: on by default, with posthog-js's
	 * newest defaults (pagers, steppers and text-editing surfaces left out);
	 * `false` turns them off; `true` counts every control; an object adjusts
	 * the defaults, as autocapture's does.
	 */
	rageclick?: boolean | RageclickOptions | undefined;
	/** Leave the `#hash` out of the pages points are kept for. */
	disableCaptureUrlHashes?: boolean | undefined;
	/** Replace click ids (`gclid`, `fbclid` and the rest) in the pages' URLs with `<masked>`. */
	maskPersonalDataProperties?: boolean | undefined;
	/** More query parameters to mask, with `maskPersonalDataProperties`. */
	customPersonalDataProperties?: string[] | undefined;
	/** The element whose scrolling counts, when it is not the document. */
	scrollRootSelector?: string | string[] | undefined;
}

export interface Heatmaps extends Extension {
	/** Whether heatmaps are being recorded now. */
	readonly isEnabled: boolean;
	/** Resolves true once the collector has loaded; false where it could not, or nothing asked for it yet. */
	ready(): Promise<boolean>;
}

/** The installed heatmaps extension, resolved without importing its implementation. */
export const HeatmapsExtension = "heatmaps" as ExtensionToken<Heatmaps>;

/** What a project's remote config last said of heatmaps, kept across pages: posthog-js's key. */
export const HEATMAPS_ENABLED_SERVER_SIDE = "$heatmaps_enabled_server_side";

const importCollector = () => import("./collector.ts");

/** Heatmaps, where the options or the project turn them on. */
export const heatmaps = (options: HeatmapsOptions = {}): Heatmaps => {
	const configured: HeatmapsOptions = { ...options };
	let client: Client | undefined;
	let disposed = false;
	let remoteEnabled = false;
	let collector: HeatmapCollector | undefined;
	let loading: Promise<boolean> | undefined;
	const subscriptions: Disposable[] = [];

	const isEnabled = (): boolean => !disposed && (configured.enabled ?? remoteEnabled);

	const host = (owner: Client): HeatmapsHost => ({
		config: {
			capture_heatmaps:
				configured.flushIntervalMilliseconds === undefined
					? true
					: { flush_interval_milliseconds: configured.flushIntervalMilliseconds },
			rageclick: configured.rageclick,
			disable_capture_url_hashes: configured.disableCaptureUrlHashes,
			mask_personal_data_properties: configured.maskPersonalDataProperties,
			custom_personal_data_properties: configured.customPersonalDataProperties,
			scroll_root_selector: configured.scrollRootSelector,
		},
		isEnabled,
		capture: (event, properties) => owner.capture(event, properties),
	});

	/** Loads the collector, once, and starts it where heatmaps are on. */
	const load = (): Promise<boolean> => {
		if (collector) {
			collector.startIfEnabled();
			return Promise.resolve(true);
		}
		if (disposed || !client) {
			return Promise.resolve(false);
		}
		loading ??= importCollector()
			.then((module) => {
				if (disposed || !client) {
					return false;
				}
				collector = module.createHeatmapCollector(host(client));
				collector.startIfEnabled();
				return true;
			})
			.catch(() => {
				loading = undefined;
				client?.logger.warn("heatmaps could not load their collector: none are recorded");
				return false;
			});
		return loading;
	};

	const startIfEnabledOrStop = (): void => {
		if (isEnabled()) {
			void load();
		} else {
			collector?.stop();
		}
	};

	const onRemoteConfig = (result: DeepReadonly<RemoteConfigResult>): void => {
		if (disposed || !result.ok) {
			// Failure behaves like a response without a heatmaps key.
			return;
		}
		const config = result.config as Readonly<Record<string, unknown>>;
		if (!("heatmaps" in config)) {
			return;
		}
		remoteEnabled = !!config.heatmaps;
		try {
			client?.kv.set(HEATMAPS_ENABLED_SERVER_SIDE, remoteEnabled);
		} catch (error) {
			client?.logger.error("Failed to keep the project's heatmaps setting", error);
		}
		startIfEnabledOrStop();
	};

	return {
		name: HeatmapsExtension,
		get isEnabled() {
			return collector?._initialized ?? false;
		},
		setup: async (value: Client) => {
			client = value;
			await value.kv.initialize();
			if (disposed) {
				return;
			}
			remoteEnabled = value.kv.get<boolean>(HEATMAPS_ENABLED_SERVER_SIDE) === true;
			startIfEnabledOrStop();
			subscriptions.push(value.onRemoteConfig(onRemoteConfig));
		},
		ready: () => (collector ? Promise.resolve(true) : (loading ?? Promise.resolve(false))),
		dispose: () => {
			disposed = true;
			subscriptions.splice(0).forEach((subscription) => subscription.dispose());
			collector?.stop();
			collector = undefined;
			client = undefined;
		},
	};
};
