/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/analytics-options.ts.
 */

/** Scheduling options shared by automatic and explicitly composed analytics delivery. */
export interface AnalyticsOptions {
	/** Number of queued events that triggers delivery. Defaults to 20; clamped to the V1 limit of 100. */
	flushAt?: number;
	/** Maximum delay in milliseconds before queued events are delivered. Defaults to 3000; 0 disables it. */
	flushInterval?: number;
}

export type LoadStrategy = "lazy" | "eager";

/** Automatic analytics configured by the default package entrypoint. */
export interface AutomaticAnalyticsOptions extends AnalyticsOptions {
	/**
	 * Upstream's choice of when delivery loads: after the first admitted
	 * event, or while the client initializes. Plovent's delivery is part of
	 * the client, attached as it is set up, so this chooses nothing; it is
	 * taken so that options written for upstream still are.
	 */
	load?: LoadStrategy;
}

export type AnalyticsConfiguration = false | AutomaticAnalyticsOptions;
