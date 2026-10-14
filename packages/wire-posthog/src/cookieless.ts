/**
 * posthog-js's cookieless mode, as it sends it (posthog-js, MIT, (c)
 * PostHog Inc., packages/browser/src/constants.ts at
 * e6598be4d3f4c09c47d4c052987fafd33fc3f59e): every event carries
 * `$cookieless_mode: true`, and the visitor's distinct id is a sentinel the
 * server replaces with a daily hash (`@plovent/cookieless`, API.md §5.46).
 */

import type { WireEvent } from "./types.ts";

/** posthog-js's distinct id for a visitor in cookieless mode, which the server replaces. */
export const COOKIELESS_SENTINEL = "$posthog_cookieless";

/** What posthog-js sets, `true`, on every event it sends in cookieless mode. */
export const COOKIELESS_MODE_PROPERTY = "$cookieless_mode";

/**
 * Whether an event was sent cookieless: its `$cookieless_mode` set to
 * anything truthy, as PostHog's pipeline reads it.
 */
export function isCookieless(wire: WireEvent): boolean {
	const properties = wire.properties;
	return (
		typeof properties === "object" &&
		properties !== null &&
		Boolean((properties as Record<string, unknown>)[COOKIELESS_MODE_PROPERTY])
	);
}
