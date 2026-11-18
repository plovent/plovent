/*
 * Heap: a custom event, `heap.track`, named and shaped as Segment's
 * `Experiment Viewed` (`experiment_id`, `experiment_name`, `variation_id`,
 * `variation_name`), so one name serves a site that sends to both. Heap
 * names no exposure event of its own. Through the page's `window.heap`, which
 * Heap's snippet makes at once, unless one is given.
 */

import type { ExposureDestination } from "./index.ts";
import { method, page, type RecipeOptions, viewed, whenReady } from "./recipe.ts";

export interface HeapOptions extends RecipeOptions {
	/** Heap; the page's `window.heap` where none is given. */
	readonly client?: { track(event: string, properties?: Record<string, unknown>): unknown };
}

/** Exposures as a Heap `Experiment Viewed` event. */
export const heap = (options: HeapOptions = {}): ExposureDestination => ({
	name: options.name ?? "heap",
	consent: options.consent,
	onExposure: (_experiment, _variant, exposure) => {
		whenReady(
			() => method(options.client ?? page().heap, "track"),
			(client) => void client.track("Experiment Viewed", viewed(exposure)),
		);
	},
});
