/*
 * Google Tag Manager: each exposure pushed to the data layer, for a tag the
 * site configures (a GA4 event, an ads audience). Its own: `event`
 * `experiment_viewed`, with `experiment_id` (the flag), `variant_id` and
 * `exp_variant_string` as the GA4 recipe sends it, so a GA4 event tag can
 * forward it as `experience_impression` unchanged.
 */

import type { ExposureDestination } from "./index.ts";
import { dataLayer, type RecipeOptions } from "./recipe.ts";

export interface GtmOptions extends RecipeOptions {
	/** The data layer's event. Default `experiment_viewed`. */
	readonly event?: string | undefined;
	/** The data layer's global, where the container was renamed. Default `dataLayer`. */
	readonly dataLayer?: string | undefined;
}

/** Exposures pushed to Google Tag Manager's data layer. */
export const gtm = (options: GtmOptions = {}): ExposureDestination => ({
	name: options.name ?? "gtm",
	consent: options.consent,
	onExposure: (experiment, variant) => {
		dataLayer(options.dataLayer ?? "dataLayer").push({
			event: options.event ?? "experiment_viewed",
			experiment_id: experiment,
			variant_id: variant,
			exp_variant_string: `PLOVENT-${experiment}-${variant}`,
		});
	},
});
