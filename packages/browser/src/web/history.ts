/*
 * Ported from PostHog (Apache-2.0, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser/src/extensions/history-autocapture.ts.
 *
 * Changed for plovent: `stop()` also unwraps `pushState` and
 * `replaceState`, so a client that has shut down no longer sits in the page's
 * history calls.
 */

import type { Logger } from "../common/index.ts";
import { globals } from "./globals.ts";
import { addEventListener, isObject } from "./helpers.ts";
import { patch } from "./patch.ts";

/** Which parts of the URL, when they change, make a new pageview. */
export interface CapturePageviewOptions {
	path?: boolean;
	search?: boolean;
	hash?: boolean;
}

export type CapturePageview = boolean | "history_change" | CapturePageviewOptions;

/** What history autocapture reads from its client. */
export interface HistoryAutocaptureHost {
	capture(event: string, properties?: Record<string, unknown> | null): void;
	config: {
		capture_pageview?: CapturePageview | undefined;
		disable_capture_url_hashes?: boolean | undefined;
	};
	logger?: Logger | undefined;
}

type HistoryLocation = Pick<Location, "pathname" | "search" | "hash">;

/**
 * Captures pageviews when selected URL components change through the history API, browser back/forward navigation,
 * or hash navigation.
 */
export class HistoryAutocapture {
	private _instance: HistoryAutocaptureHost;
	private _popstateListener: (() => void) | undefined;
	private _hashchangeListener: (() => void) | undefined;
	private _unpatch: Array<() => void> = [];
	private _lastLocation: HistoryLocation | undefined;

	constructor(instance: HistoryAutocaptureHost) {
		this._instance = instance;
		this._lastLocation = this._getCurrentLocation();
	}

	public get isEnabled(): boolean {
		const options = this._getCaptureOptions();
		return !!(options.path || options.search || this._shouldCaptureHashChanges(options));
	}

	public startIfEnabled(): void {
		if (this.isEnabled) {
			this._instance.logger?.info("History API monitoring enabled, starting...");
			this.monitorHistoryChanges();
		}
	}

	public startIfEnabledOrStop(): void {
		this.stop();
		this._lastLocation = this._getCurrentLocation();
		this.startIfEnabled();
	}

	public stop(): void {
		if (this._popstateListener) {
			this._popstateListener();
		}
		this._popstateListener = undefined;

		if (this._hashchangeListener) {
			this._hashchangeListener();
		}
		this._hashchangeListener = undefined;

		for (const unpatch of this._unpatch.splice(0)) {
			unpatch();
		}

		this._instance.logger?.info("History API monitoring stopped");
	}

	public monitorHistoryChanges(): void {
		const window = globals.window;
		if (!window?.history) {
			return;
		}

		this._patchHistoryMethod("pushState");
		this._patchHistoryMethod("replaceState");

		this._setupPopstateListener();
		if (this._shouldCaptureHashChanges()) {
			this._setupHashchangeListener();
		}
	}

	private _patchHistoryMethod(method: "pushState" | "replaceState"): void {
		const window = globals.window;
		if (!window || (window.history[method] as any)?.__plovent_wrapped__) {
			return;
		}

		// Old fashioned, we could also use arrow functions but the closure for a patch is more reliable
		const self = this;
		this._unpatch.push(
			patch(window.history, method, (originalMethod) => {
				return function patchedHistoryMethod(
					this: History,
					state: any,
					title: string,
					url?: string | URL | null,
				): void {
					(originalMethod as (state: any, title: string, url?: string | URL | null) => void).call(
						this,
						state,
						title,
						url,
					);
					self._capturePageview(method);
				};
			}),
		);
	}

	private _getCurrentLocation(): HistoryLocation | undefined {
		const location = globals.window?.location;

		if (!location?.pathname) {
			return;
		}

		return {
			pathname: location.pathname,
			search: location.search,
			hash: location.hash,
		};
	}

	private _getCaptureOptions(): CapturePageviewOptions {
		const capturePageview = this._instance.config.capture_pageview;

		if (capturePageview === "history_change") {
			return { path: true };
		}

		return isObject(capturePageview) ? capturePageview : {};
	}

	private _shouldCaptureHashChanges(
		options: CapturePageviewOptions = this._getCaptureOptions(),
	): boolean {
		return !!options.hash && !this._instance.config.disable_capture_url_hashes;
	}

	private _hasLocationChanged(currentLocation: HistoryLocation): boolean {
		const options = this._getCaptureOptions();
		const lastLocation = this._lastLocation;

		return !!(
			lastLocation &&
			((options.path && currentLocation.pathname !== lastLocation.pathname) ||
				(options.search && currentLocation.search !== lastLocation.search) ||
				(this._shouldCaptureHashChanges(options) && currentLocation.hash !== lastLocation.hash))
		);
	}

	private _capturePageview(
		navigationType: "pushState" | "replaceState" | "popstate" | "hashchange",
	): void {
		try {
			const currentLocation = this._getCurrentLocation();

			if (!currentLocation) {
				return;
			}

			if (this._hasLocationChanged(currentLocation)) {
				this._instance.capture("$pageview", { navigation_type: navigationType });
			}

			this._lastLocation = currentLocation;
		} catch (error) {
			this._instance.logger?.error(`Error capturing ${navigationType} pageview`, error);
		}
	}

	private _setupPopstateListener(): void {
		if (this._popstateListener) {
			return;
		}

		const handler = () => {
			this._capturePageview("popstate");
		};

		const window = globals.window;
		addEventListener(window, "popstate", handler);
		this._popstateListener = () => {
			window?.removeEventListener("popstate", handler);
		};
	}

	private _setupHashchangeListener(): void {
		if (this._hashchangeListener) {
			return;
		}

		const handler = () => {
			this._capturePageview("hashchange");
		};

		const window = globals.window;
		addEventListener(window, "hashchange", handler);
		this._hashchangeListener = () => {
			window?.removeEventListener("hashchange", handler);
		};
	}
}
