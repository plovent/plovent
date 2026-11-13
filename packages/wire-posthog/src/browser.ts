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

/** The most of a user agent that is read: what posthog-js and Plovent's browser client send of one. */
const MAX_USER_AGENT_LENGTH = 1_000;

/**
 * A user agent as it is read, by whatever reads one: whole up to 1,000
 * characters, and cut there as posthog-js and Plovent's browser client cut
 * one before they send it, its first 997 and `...`. A browser's is a few
 * hundred. What a client sends past that is whatever it cared to, megabytes
 * of it, and the patterns a user agent is read by start again at each name
 * they find in it: its length squared, over a minute of a Worker's time for
 * a megabyte. Cut the clients' way, a request's `User-Agent` reads as the
 * `$raw_user_agent` its page sent, and nothing reads the cut as its end.
 */
export function cutUserAgent(userAgent: string): string {
	return userAgent.length > MAX_USER_AGENT_LENGTH
		? `${userAgent.slice(0, MAX_USER_AGENT_LENGTH - 3)}...`
		: userAgent;
}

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
		// Named from no more of it than a client sends: the event keeps what it sent.
		const named = userAgentProperties(cutUserAgent(agent), isRecord(hints) ? hints : {}, {
			width: properties.$screen_width,
			height: properties.$screen_height,
		});
		for (const [key, value] of Object.entries(named)) {
			if (out[key] === undefined) out[key] = value;
		}
	}
	return { ...wire, properties: out };
}
