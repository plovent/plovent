/*
 * Google Analytics 4, as Google's guide for testing partners has it
 * (developers.google.com/analytics/devguides/collection/ga4/integration,
 * read 2026-11-18): `experience_impression` with `exp_variant_string`,
 * `TOOL_ID-EXPERIENCE_ID-VARIANT_ID`, here `PLOVENT-<flag>-<variant>`, sent
 * when the visitor is shown the variant. Register `exp_variant_string` as a
 * custom dimension to break reports down by it. Through `gtag`, or where
 * the page has none yet, through the data layer as `gtag`'s own snippet
 * queues a call, which gtag.js reads once it loads.
 */

import type { ExposureDestination } from "./index.ts";
import { dataLayer, page, type RecipeOptions } from "./recipe.ts";

export interface Ga4Options extends RecipeOptions {
	/** `exp_variant_string`'s tool id. Default `PLOVENT`. */
	readonly prefix?: string | undefined;
	/** The GA4 property's measurement id, where the page's tag sends to several (`send_to`). */
	readonly sendTo?: string | undefined;
}

type Gtag = (...args: unknown[]) => void;

/** Exposures as GA4's `experience_impression`. */
export const ga4 = (options: Ga4Options = {}): ExposureDestination => ({
	name: options.name ?? "ga4",
	consent: options.consent,
	onExposure: (experiment, variant) => {
		const own = page().gtag;
		const gtag: Gtag =
			typeof own === "function"
				? (own as Gtag)
				: function (this: unknown) {
						// gtag.js reads its queue's calls as `arguments` objects, never arrays.
						// oxlint-disable-next-line prefer-rest-params
						dataLayer("dataLayer").push(arguments);
					};
		gtag("event", "experience_impression", {
			exp_variant_string: `${options.prefix ?? "PLOVENT"}-${experiment}-${variant}`,
			...(options.sendTo ? { send_to: options.sendTo } : {}),
		});
	},
});
