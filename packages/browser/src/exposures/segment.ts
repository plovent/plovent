/*
 * Segment, as its A/B testing spec has it: `Experiment Viewed`, with
 * `experiment_id`, `experiment_name`, `variation_id` and `variation_name`,
 * each a string. Through `analytics.track`, the page's analytics.js
 * (`window.analytics`, which Segment's snippet makes at once) unless an
 * instance is given (`@segment/analytics-next`'s `AnalyticsBrowser`).
 */

import type { ExposureDestination } from "./index.ts";
import { method, page, type RecipeOptions, viewed, whenReady } from "./recipe.ts";

export interface SegmentOptions extends RecipeOptions {
	/** The analytics instance; the page's `window.analytics` where none is given. */
	readonly analytics?: { track(event: string, properties?: Record<string, unknown>): unknown };
}

/** Exposures as Segment's `Experiment Viewed`. */
export const segment = (options: SegmentOptions = {}): ExposureDestination => ({
	name: options.name ?? "segment",
	consent: options.consent,
	onExposure: (_experiment, _variant, exposure) => {
		whenReady(
			() => method(options.analytics ?? page().analytics, "track"),
			(analytics) => void analytics.track("Experiment Viewed", viewed(exposure)),
		);
	},
});
