/**
 * The browser, system and device of an event Plovent's browser client sent.
 *
 * The client leaves them to the deployment, so no page carries the detection:
 * it sends `$raw_user_agent`, and what only the page could tell beside it as
 * `$browser_hints`. They are named here as the page would have named them
 * (`@plovent/browser/page-view`'s `userAgentProperties`, the client's own
 * detection), before anything reads the event: cookieless mode, which
 * removes the user agent once it has hashed it, error tracking and the
 * person's copies among them. An event that names its browser, as
 * posthog-js's do, keeps what it says, and the hints are never kept.
 */

import { BROWSER_HINTS, userAgentProperties } from "@plovent/browser/page-view";
import type { WireEvent } from "./types.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The event with its browser, system and device named where its client left them to the server. */
export function withBrowserNamed(wire: WireEvent): WireEvent {
	const properties = wire.properties;
	if (!isRecord(properties)) return wire;
	const hints = properties[BROWSER_HINTS];
	const agent = properties.$raw_user_agent;
	const unnamed = typeof agent === "string" && agent !== "" && properties.$browser === undefined;
	if (hints === undefined && !unnamed) return wire;
	const out: Record<string, unknown> = { ...properties };
	delete out[BROWSER_HINTS];
	if (unnamed) {
		const named = userAgentProperties(agent, isRecord(hints) ? hints : {}, {
			width: properties.$screen_width,
			height: properties.$screen_height,
		});
		for (const [key, value] of Object.entries(named)) {
			if (out[key] === undefined) out[key] = value;
		}
	}
	return { ...wire, properties: out };
}
