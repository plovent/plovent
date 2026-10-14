/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/analytics.ts.
 */

import { createAnalyticsExtension } from "./analytics-buffer.ts";
import { createAnalyticsDelivery } from "./analytics-delivery.ts";
import type { AnalyticsOptions } from "./analytics-options.ts";
import type { Extension } from "./common/index.ts";

export type { AnalyticsOptions } from "./analytics-options.ts";

/** Creates analytics with its buffer and Capture V1 delivery statically included. */
export const analytics = (options: AnalyticsOptions = {}): Extension =>
	createAnalyticsExtension(options, undefined, createAnalyticsDelivery);
