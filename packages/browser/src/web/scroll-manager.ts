/*
 * Ported from PostHog (Apache-2.0, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser/src/scroll-manager.ts.
 *
 * Changed for plovent: measuring can be stopped, for when the client
 * shuts down.
 */

import { globals } from "./globals.ts";
import { addEventListener, isArray } from "./helpers.ts";

export interface ScrollContext {
	// scroll is how far down the page the user has scrolled,
	// content is how far down the page the user can view content
	// (e.g. if the page is 1000 tall, but the user's screen is only 500 tall,
	// and they don't scroll at all, then scroll is 0 and content is 500)
	maxScrollHeight?: number;
	maxScrollY?: number;
	lastScrollY?: number;
	maxContentHeight?: number;
	maxContentY?: number;
	lastContentY?: number;
}

/** What the scroll manager reads from its client. */
export interface ScrollManagerHost {
	config: { scroll_root_selector?: string | string[] | undefined };
}

/** Tracks scroll events and keeps the current page's scroll context. */
export class ScrollManager {
	private _context: ScrollContext | undefined;
	private _measuring = false;

	constructor(private _instance: ScrollManagerHost) {}

	private get _scrollRoot() {
		return this._instance.config.scroll_root_selector;
	}

	getContext(): ScrollContext | undefined {
		return this._context;
	}

	resetContext(): ScrollContext | undefined {
		const ctx = this._context;
		this._context = undefined;

		// update the scroll properties for the new page, but wait until the next tick
		// of the event loop
		setTimeout(this._updateScrollData, 0);

		return ctx;
	}

	private _updateScrollData = () => {
		if (!this._context) {
			this._context = {};
		}

		const el = this.scrollElement();

		const scrollY = this.scrollY();
		const scrollHeight = el ? Math.max(0, el.scrollHeight - el.clientHeight) : 0;
		const contentY = scrollY + (el?.clientHeight || 0);
		const contentHeight = el?.scrollHeight || 0;

		this._context.lastScrollY = Math.ceil(scrollY);
		this._context.maxScrollY = Math.max(scrollY, this._context.maxScrollY ?? 0);
		this._context.maxScrollHeight = Math.max(scrollHeight, this._context.maxScrollHeight ?? 0);

		this._context.lastContentY = contentY;
		this._context.maxContentY = Math.max(contentY, this._context.maxContentY ?? 0);
		this._context.maxContentHeight = Math.max(contentHeight, this._context.maxContentHeight ?? 0);
	};

	// `capture: true` is required to get scroll events for other scrollable elements
	// on the page, not just the window
	// see https://developer.mozilla.org/en-US/docs/Web/API/EventTarget/addEventListener#usecapture
	startMeasuringScrollPosition() {
		const window = globals.window;
		if (this._measuring || !window) {
			return;
		}
		this._measuring = true;
		addEventListener(window, "scroll", this._updateScrollData, { capture: true });
		addEventListener(window, "scrollend", this._updateScrollData, { capture: true });
		addEventListener(window, "resize", this._updateScrollData);
	}

	stopMeasuringScrollPosition() {
		const window = globals.window;
		if (!this._measuring || !window) {
			return;
		}
		this._measuring = false;
		window.removeEventListener("scroll", this._updateScrollData, { capture: true });
		window.removeEventListener("scrollend", this._updateScrollData, { capture: true });
		window.removeEventListener("resize", this._updateScrollData);
	}

	public scrollElement(): Element | undefined {
		const window = globals.window;
		if (this._scrollRoot) {
			const selectors = isArray(this._scrollRoot) ? this._scrollRoot : [this._scrollRoot];
			for (const selector of selectors) {
				const element = window?.document?.querySelector(selector);
				if (element) {
					return element;
				}
			}
			return undefined;
		}
		return window?.document?.documentElement;
	}

	private _scrollPosition(axis: "x" | "y"): number {
		const elementKey = axis === "y" ? "scrollTop" : "scrollLeft";
		if (this._scrollRoot) {
			const element = this.scrollElement();
			return element?.[elementKey] || 0;
		}

		const window = globals.window;
		if (!window) {
			return 0;
		}
		return axis === "y"
			? window.scrollY || window.pageYOffset || window.document?.documentElement?.scrollTop || 0
			: window.scrollX || window.pageXOffset || window.document?.documentElement?.scrollLeft || 0;
	}

	public scrollY(): number {
		return this._scrollPosition("y");
	}

	public scrollX(): number {
		return this._scrollPosition("x");
	}
}
