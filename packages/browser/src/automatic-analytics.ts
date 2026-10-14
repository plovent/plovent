/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/automatic-analytics.ts.
 */

import { createAnalyticsExtension } from "./analytics-buffer.ts";
import type { AnalyticsExtension } from "./analytics-internal.ts";
import type { AutomaticAnalyticsOptions } from "./analytics-options.ts";

export const analytics = (options: AutomaticAnalyticsOptions): AnalyticsExtension =>
	createAnalyticsExtension(options, async () => {
		const { createAnalyticsDelivery } = await import("./analytics-delivery.ts");
		return createAnalyticsDelivery;
	});
