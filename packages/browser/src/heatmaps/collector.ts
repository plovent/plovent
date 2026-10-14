/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/heatmaps.ts (`Heatmaps`): where the
 * page's visitors click, rage click, dead click and rest the mouse, kept
 * per page and sent every five seconds as `$$heatmap` events, which plovent
 * keeps as points of the `heatmaps` table, never as events (API.md §5.17).
 *
 * Changed for plovent:
 * - This is the part `heatmaps()` loads with a dynamic import, once heatmaps
 *   are on (index.ts), and it reads its settings and captures through a host
 *   the extension makes from the client, instead of posthog-js's instance.
 * - What is buffered is flushed as the page goes away on `pagehide` (or
 *   `unload`), in the capture phase at the window, so the `$$heatmap` is
 *   admitted before the client hands its queue to the browser. posthog-js
 *   listens for `beforeunload`, which fires on fewer page exits and can
 *   keep a page out of the back-forward cache.
 * - Dead clicks' points come from the page's one dead-click detector, shared
 *   with dead clicks' events (`shareDeadClicksDetector`), imported when
 *   heatmaps start (../dead-clicks/detector.ts), as posthog-js loads its
 *   script.
 * - Scroll depth needs nothing here: each page view's deepest scroll goes
 *   with the next `$pageview` or `$pageleave` (`$prev_pageview_max_scroll`,
 *   ../web/page-view.ts), which plovent reads as a `scrolldepth` point.
 */

import {
	getEventTarget,
	getParentElement,
	shouldCaptureRageclick,
} from "../dom/autocapture-utils.ts";
import { isElementInToolbar, isElementNode, isTag } from "../dom/element-utils.ts";
import { RageClick, rageclickConfig } from "../dom/rageclick.ts";
import type {
	DeadClickCandidate,
	Properties,
	RageclickConfig,
	RageclickOptions,
} from "../dom/types.ts";
import { MASKED, PERSONAL_DATA_CAMPAIGN_PARAMS } from "../web/event-properties.ts";
import { globals } from "../web/globals.ts";
import { addEventListener, includes, isNumber, isObject, stripUrlHash } from "../web/helpers.ts";
import { maskQueryParams } from "../web/request-utils.ts";
import { ScrollManager } from "../web/scroll-manager.ts";

const DEFAULT_FLUSH_INTERVAL = 5000;

/** posthog-js's `HeatmapConfig`. */
export interface HeatmapConfig {
	/** How often to send what is buffered. Default 5000. */
	flush_interval_milliseconds?: number | undefined;
}

/** What the collector reads and captures through: posthog-js's instance, as far as heatmaps read one. */
export interface HeatmapsHost {
	readonly config: {
		readonly capture_heatmaps?: boolean | HeatmapConfig | undefined;
		/** As `heatmaps()` takes it; unset, posthog-js's newest defaults. */
		readonly rageclick?: boolean | RageclickOptions | undefined;
		readonly disable_capture_url_hashes?: boolean | undefined;
		readonly mask_personal_data_properties?: boolean | undefined;
		readonly custom_personal_data_properties?: string[] | undefined;
		readonly scroll_root_selector?: string | string[] | undefined;
	};
	/** Whether heatmaps are on: as the options say, else as the project does. */
	isEnabled(): boolean;
	capture(event: string, properties: Properties): void;
}

type HeatmapEventBuffer =
	| {
			[key: string]: Properties[];
	  }
	| undefined;

/** Heatmaps' subscription to the page's dead-click detector: its points, never its events. */
interface DeadClickPoints {
	dispose(): void;
}

function elementOrParentPositionMatches(
	el: Element | null,
	matches: string[],
	breakOnElement?: Element,
): boolean {
	let curEl: Element | null | false = el;

	while (curEl && isElementNode(curEl) && !isTag(curEl, "body")) {
		if (curEl === breakOnElement) {
			return false;
		}

		let position: string | undefined;
		try {
			position = (curEl.ownerDocument?.defaultView ?? globals.window)?.getComputedStyle(
				curEl,
			).position;
		} catch {
			return false;
		}

		if (position !== undefined && includes(matches, position)) {
			return true;
		}

		curEl = getParentElement(curEl);
	}

	return false;
}

function isValidMouseEvent(e: unknown): e is MouseEvent {
	return (
		isObject(e) &&
		"clientX" in e &&
		"clientY" in e &&
		isNumber((e as MouseEvent).clientX) &&
		isNumber((e as MouseEvent).clientY)
	);
}

function shouldPoll(document: Document | undefined): boolean {
	return document?.visibilityState === "visible";
}

export class HeatmapCollector {
	rageclicks: RageClick;
	readonly scrollManager: ScrollManager;
	/** The rage click setting, resolved from the host's. */
	readonly rageclick: boolean | RageclickConfig;

	_initialized = false;
	_mouseMoveTimeout: ReturnType<typeof setTimeout> | undefined;

	private _buffer: HeatmapEventBuffer;
	private _flushInterval: ReturnType<typeof setInterval> | null = null;
	private _deadClicks: DeadClickPoints | undefined;
	private _deadClicksGeneration = 0;
	private _onClickHandler: ((e: Event) => void) | undefined;
	private _onMouseMoveHandler: ((e: Event) => void) | undefined;
	private _flushHandler: (() => void) | undefined;
	private _teardownEvent: "pagehide" | "unload" = "pagehide";
	private _onVisibilityChange_handler: (() => void) | undefined;

	constructor(readonly host: HeatmapsHost) {
		this.rageclick = rageclickConfig(host.config.rageclick);
		this.rageclicks = new RageClick(this.rageclick);
		this.scrollManager = new ScrollManager({
			get config() {
				return { scroll_root_selector: host.config.scroll_root_selector };
			},
		});
	}

	private get _config() {
		return this.host.config;
	}

	public get flushIntervalMilliseconds(): number {
		let flushInterval = DEFAULT_FLUSH_INTERVAL;
		const configured = this._config.capture_heatmaps;
		if (isObject(configured) && (configured as HeatmapConfig).flush_interval_milliseconds) {
			flushInterval = (configured as HeatmapConfig).flush_interval_milliseconds as number;
		}
		return flushInterval;
	}

	public get isEnabled(): boolean {
		return this.host.isEnabled();
	}

	public startIfEnabled(): void {
		if (this.isEnabled) {
			// only once, however often this is asked
			if (this._initialized) {
				return;
			}
			this._setupListeners();
			this._onVisibilityChange();
		} else {
			clearInterval(this._flushInterval ?? undefined);
			this._flushInterval = null;
			this._removeListeners();
			this.getAndClearBuffer();
		}
	}

	public stop(): void {
		clearInterval(this._flushInterval ?? undefined);
		this._flushInterval = null;
		this._removeListeners();
		this.getAndClearBuffer();
	}

	public getAndClearBuffer(): HeatmapEventBuffer {
		const buffer = this._buffer;
		this._buffer = undefined;
		return buffer;
	}

	private _onDeadClick(click: DeadClickCandidate): void {
		// heatmaps only plots click coordinates; this also rejects swipe candidates (never
		// expected on this path), since a swipe's TouchEvent has no clientX/clientY
		if (!isValidMouseEvent(click.originalEvent)) {
			return;
		}
		this._onClick(click.originalEvent, "deadclick");
	}

	private _onVisibilityChange(): void {
		// always clear the interval just in case
		if (this._flushInterval) {
			clearInterval(this._flushInterval);
		}

		this._flushInterval = shouldPoll(globals.document)
			? setInterval(this._flush.bind(this), this.flushIntervalMilliseconds)
			: null;
	}

	/** The dead-click detector, for its points: loaded with heatmaps, as posthog-js loads its script. */
	private _startDeadClicks(document: Document): void {
		const asked = ++this._deadClicksGeneration;
		void import("../dead-clicks/detector.ts")
			.then((module) => {
				if (!this._initialized || asked !== this._deadClicksGeneration) {
					return;
				}
				// The page's one detector, which dead clicks share: heatmaps take its points, never
				// its events, and only plot click points, so never ask for swipes.
				this._deadClicks = module.shareDeadClicksDetector(document, {
					swipes: false,
					onDeadClick: (click) => this._onDeadClick(click),
				});
			})
			.catch(() => {
				// without the detector, heatmaps keep their clicks and mouse moves
			});
	}

	private _setupListeners(): void {
		const window = globals.window;
		const document = globals.document;
		if (!window || !document) {
			return;
		}

		this._flushHandler = this._flush.bind(this);
		this._teardownEvent = "onpagehide" in window ? "pagehide" : "unload";
		// Capture phase at the window itself: capturing listeners run before the client's own
		// teardown listener hands its queue to a keepalive request, so the points go with it.
		window.addEventListener(this._teardownEvent, this._flushHandler, { capture: true });

		this._onClickHandler = (e) => this._onClick((e || (window as any)?.event) as MouseEvent);
		addEventListener(document, "click", this._onClickHandler, { capture: true });

		this._onMouseMoveHandler = (e) =>
			this._onMouseMove((e || (window as any)?.event) as MouseEvent);
		addEventListener(document, "mousemove", this._onMouseMoveHandler, { capture: true });

		this._initialized = true;

		this._startDeadClicks(document);

		this._onVisibilityChange_handler = this._onVisibilityChange.bind(this);
		addEventListener(document, "visibilitychange", this._onVisibilityChange_handler);
	}

	private _removeListeners(): void {
		const window = globals.window;
		const document = globals.document;
		this._deadClicksGeneration++;
		this._deadClicks?.dispose();
		this._deadClicks = undefined;
		clearTimeout(this._mouseMoveTimeout);
		this._initialized = false;
		if (!window || !document) {
			return;
		}

		if (this._flushHandler) {
			window.removeEventListener(this._teardownEvent, this._flushHandler, { capture: true });
		}

		if (this._onClickHandler) {
			document.removeEventListener("click", this._onClickHandler, { capture: true });
		}

		if (this._onMouseMoveHandler) {
			document.removeEventListener("mousemove", this._onMouseMoveHandler, { capture: true });
		}

		if (this._onVisibilityChange_handler) {
			document.removeEventListener("visibilitychange", this._onVisibilityChange_handler);
		}
	}

	private _getProperties(e: MouseEvent, type: string): Properties {
		// A fixed (or sticky) target is placed in the viewport, not on the scrolled page.
		const scrollY = this.scrollManager.scrollY();
		const scrollX = this.scrollManager.scrollX();
		const scrollElement = this.scrollManager.scrollElement();

		const isFixedOrSticky = elementOrParentPositionMatches(
			getEventTarget(e),
			["fixed", "sticky"],
			scrollElement,
		);

		return {
			x: e.clientX + (isFixedOrSticky ? 0 : scrollX),
			y: e.clientY + (isFixedOrSticky ? 0 : scrollY),
			target_fixed: isFixedOrSticky,
			type,
		};
	}

	private _onClick(e: MouseEvent, type: string = "click"): void {
		if (isElementInToolbar(e.target) || !isValidMouseEvent(e)) {
			return;
		}

		const properties = this._getProperties(e, type);

		if (
			this.rageclicks?.isRageClick(e.clientX, e.clientY, new Date().getTime()) &&
			shouldCaptureRageclick(getEventTarget(e), this.rageclick)
		) {
			this._capture({
				...properties,
				type: "rageclick",
			});
		}

		this._capture(properties);
	}

	private _onMouseMove(e: Event): void {
		if (isElementInToolbar(e.target) || !isValidMouseEvent(e)) {
			return;
		}

		clearTimeout(this._mouseMoveTimeout);

		this._mouseMoveTimeout = setTimeout(() => {
			this._capture(this._getProperties(e as MouseEvent, "mousemove"));
		}, 500);
	}

	private _capture(properties: Properties): void {
		const window = globals.window;
		if (!window) {
			return;
		}

		const href = this._config.disable_capture_url_hashes
			? stripUrlHash(window.location.href)
			: window.location.href;

		// mask url query params
		const paramsToMask = this._config.mask_personal_data_properties
			? [...PERSONAL_DATA_CAMPAIGN_PARAMS, ...(this._config.custom_personal_data_properties || [])]
			: [];

		const url = maskQueryParams(href, paramsToMask, MASKED);

		this._buffer = this._buffer || {};

		if (!this._buffer[url]) {
			this._buffer[url] = [];
		}

		this._buffer[url].push(properties);
	}

	private _flush(): void {
		const buffer = this._buffer;
		if (!buffer || Object.keys(buffer).length === 0) {
			return;
		}

		this.host.capture("$$heatmap", {
			$heatmap_data: this.getAndClearBuffer(),
		});
	}
}

/** The collector, made as `heatmaps()` loads it. */
export const createHeatmapCollector = (host: HeatmapsHost): HeatmapCollector =>
	new HeatmapCollector(host);
