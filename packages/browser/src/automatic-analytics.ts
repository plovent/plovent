/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/automatic-analytics.ts.
 *
 * Changed for Plovent: the delivery is part of the client, attached as the
 * client starts. Upstream imports it on the first admitted event
 * (`import("./analytics-delivery")`), and nothing can be sent until it is
 * there: it is the delivery that sends, and the delivery that sends what is
 * left as the page is hidden. Imported, a visit shorter than the import lost
 * its events; ones held to hear whether consent is required, released as the
 * page hid, found no sender; and a load that failed left the page with none,
 * since Chromium asks for a module that failed no second time in a document.
 * So no import stands between an event and the network.
 *
 * It is attached as upstream attaches an eager load, whatever `load` says:
 * once every extension is set up, so that the listener that sends what is
 * left as the page hides is still the last of them. An extension that
 * captures as the page hides (the web context's `$pageleave`) counts on
 * that. It waits on no network: it is there before the client is ready, and
 * so before the page's own view is captured.
 */

import { createAnalyticsExtension } from "./analytics-buffer.ts";
import { createAnalyticsDelivery } from "./analytics-delivery.ts";
import type { AnalyticsExtension } from "./analytics-internal.ts";
import type { AutomaticAnalyticsOptions } from "./analytics-options.ts";

/** The delivery, in the same file as the client. */
const delivery = () => Promise.resolve(createAnalyticsDelivery);

export const analytics = (options: AutomaticAnalyticsOptions): AnalyticsExtension =>
	createAnalyticsExtension(
		{
			// Read where upstream reads them, a configuration that cannot be read its defaults.
			get flushAt() {
				return options.flushAt;
			},
			get flushInterval() {
				return options.flushInterval;
			},
			load: "eager",
		} as AutomaticAnalyticsOptions,
		delivery,
	);
