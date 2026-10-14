/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/rageclick.ts.
 *
 * A naive rage click: the mouse has not moved further than `thresholdPx` over
 * `clickCount` clicks, with at most `timeoutMs` between them.
 */

import { isObject } from "../web/helpers.ts";
import { DEFAULT_CONTENT_IGNORELIST_WITH_STEPPERS } from "./autocapture-utils.ts";
import type { RageclickConfig, RageclickOptions } from "./types.ts";

const DEFAULT_THRESHOLD_PX = 30;
const DEFAULT_TIMEOUT_MS = 1000;
const DEFAULT_CLICK_COUNT = 3;

export class RageClick {
	clicks: { x: number; y: number; timestamp: number }[];

	thresholdPx: number;
	timeoutMs: number;
	clickCount: number;
	disabled: boolean;

	constructor(rageclickConfig: RageclickConfig | boolean) {
		this.disabled = rageclickConfig === false;
		const conf: RageclickConfig = isObject(rageclickConfig) ? rageclickConfig : {};

		this.thresholdPx = conf.threshold_px || DEFAULT_THRESHOLD_PX;
		this.timeoutMs = conf.timeout_ms || DEFAULT_TIMEOUT_MS;
		this.clickCount = conf.click_count || DEFAULT_CLICK_COUNT;

		this.clicks = [];
	}

	isRageClick(x: number, y: number, timestamp: number): boolean {
		if (this.disabled) {
			return false;
		}

		const lastClick = this.clicks[this.clicks.length - 1];
		if (
			lastClick &&
			Math.abs(x - lastClick.x) + Math.abs(y - lastClick.y) < this.thresholdPx &&
			timestamp - lastClick.timestamp < this.timeoutMs
		) {
			this.clicks.push({ x, y, timestamp });

			if (this.clicks.length === this.clickCount) {
				return true;
			}
		} else {
			this.clicks = [{ x, y, timestamp }];
		}

		return false;
	}
}

/**
 * posthog-js's newest rage click defaults (its `2026-05-30` config defaults):
 * controls labelled as pagers or steppers, and text-editing surfaces, left out.
 */
const DEFAULT_RAGECLICK: RageclickConfig = {
	content_ignorelist: DEFAULT_CONTENT_IGNORELIST_WITH_STEPPERS,
	ignore_text_selection: true,
};

/** The rage click setting from the option: an object adjusts the defaults, as posthog-js merges it. */
export function rageclickConfig(
	option: boolean | RageclickOptions | undefined,
): boolean | RageclickConfig {
	if (option === undefined) {
		return { ...DEFAULT_RAGECLICK };
	}
	if (typeof option === "boolean") {
		return option;
	}
	const given = option;
	const config: RageclickConfig = { ...DEFAULT_RAGECLICK };
	if (given.cssSelectorIgnorelist !== undefined) {
		config.css_selector_ignorelist = given.cssSelectorIgnorelist;
	}
	if (given.contentIgnorelist !== undefined) config.content_ignorelist = given.contentIgnorelist;
	if (given.ignoreTextSelection !== undefined) {
		config.ignore_text_selection = given.ignoreTextSelection;
	}
	if (given.thresholdPx !== undefined) config.threshold_px = given.thresholdPx;
	if (given.clickCount !== undefined) config.click_count = given.clickCount;
	if (given.timeoutMs !== undefined) config.timeout_ms = given.timeoutMs;
	return config;
}
