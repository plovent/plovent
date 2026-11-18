/*
 * Amplitude, as Amplitude Experiment counts an exposure
 * (amplitude.com/docs/feature-experiment/under-the-hood/event-tracking,
 * read 2026-11-18): `$exposure`, which Amplitude ingests as
 * `[Experiment] Exposure` and which sets the user property
 * `[Experiment] <flag_key>` to the variant, with `flag_key` (the flag),
 * `variant` (its key) and `experiment_key` (Plovent's id of the experiment,
 * which tells one run on a flag from another). Through `amplitude.track`,
 * the page's Browser SDK (`window.amplitude`, which its snippet makes at
 * once) unless an instance is given.
 */

import type { ExposureDestination } from "./index.ts";
import { method, page, type RecipeOptions, whenReady } from "./recipe.ts";

export interface AmplitudeOptions extends RecipeOptions {
	/** The Amplitude instance; the page's `window.amplitude` where none is given. */
	readonly client?: { track(event: string, properties?: Record<string, unknown>): unknown };
}

/** Exposures as Amplitude's `$exposure`. */
export const amplitude = (options: AmplitudeOptions = {}): ExposureDestination => ({
	name: options.name ?? "amplitude",
	consent: options.consent,
	onExposure: (experiment, variant, exposure) => {
		whenReady(
			() => method(options.client ?? page().amplitude, "track"),
			(client) =>
				void client.track("$exposure", {
					flag_key: experiment,
					variant,
					...(exposure.experimentId === undefined
						? {}
						: { experiment_key: String(exposure.experimentId) }),
				}),
		);
	},
});
