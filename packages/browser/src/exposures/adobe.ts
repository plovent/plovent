/*
 * Adobe: each exposure pushed to the Adobe Client Data Layer
 * (`window.adobeDataLayer`, made where the page has none, as Adobe's own
 * snippet does), for a rule in Adobe's Tags to send to Analytics (an eVar
 * and an event) or Experience Platform. Its own: `event`
 * `experiment-viewed`, and `experiment` with the flag (`id`), the variant
 * (`variant`) and Plovent's id of the experiment (`ploventId`).
 */

import type { ExposureDestination } from "./index.ts";
import { dataLayer, type RecipeOptions } from "./recipe.ts";

export interface AdobeOptions extends RecipeOptions {
	/** The data layer's event. Default `experiment-viewed`. */
	readonly event?: string | undefined;
}

/** Exposures pushed to the Adobe Client Data Layer. */
export const adobe = (options: AdobeOptions = {}): ExposureDestination => ({
	name: options.name ?? "adobe",
	consent: options.consent,
	onExposure: (experiment, variant, exposure) => {
		dataLayer("adobeDataLayer").push({
			event: options.event ?? "experiment-viewed",
			experiment: {
				id: experiment,
				variant,
				...(exposure.experimentId === undefined ? {} : { ploventId: exposure.experimentId }),
			},
		});
	},
});
