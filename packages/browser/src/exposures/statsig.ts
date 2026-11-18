/*
 * Statsig: a custom event, `logEvent`, with the experiment as its value and
 * the experiment and variant as its metadata, for a metric or an analysis
 * in Statsig to read. Statsig has no event for another tool's exposures
 * (docs.statsig.com/client/javascript-sdk, read 2026-11-18). Through the
 * client given, else the page's `window.Statsig.instance()`
 * (`@statsig/js-client`'s script tag).
 */

import type { ExposureDestination } from "./index.ts";
import { method, page, type RecipeOptions, whenReady } from "./recipe.ts";

export interface StatsigOptions extends RecipeOptions {
	/** The Statsig client; the page's `window.Statsig.instance()` where none is given. */
	readonly client?: { logEvent(event: Record<string, unknown>): unknown };
	/** The event's name. Default `experiment_viewed`. */
	readonly event?: string | undefined;
}

/** Exposures as a Statsig custom event. */
export const statsig = (options: StatsigOptions = {}): ExposureDestination => ({
	name: options.name ?? "statsig",
	consent: options.consent,
	onExposure: (experiment, variant, exposure) => {
		whenReady(
			() =>
				method(
					options.client ?? method(page().Statsig, "instance")?.instance() ?? undefined,
					"logEvent",
				),
			(client) =>
				void client.logEvent({
					eventName: options.event ?? "experiment_viewed",
					value: experiment,
					metadata: {
						experiment,
						variant,
						...(exposure.experimentId === undefined
							? {}
							: { experiment_id: String(exposure.experimentId) }),
					},
				}),
		);
	},
});
