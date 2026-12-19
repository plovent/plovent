/*
 * Version 2's trigger groups on a page: a part of the recorder of its own
 * (parts.ts), loaded only where remote config sends trigger groups, so that a
 * project without them never downloads it. What decides them is
 * trigger-group-strategy.ts, ported from posthog-js; this adds the page.
 *
 * Changed for Plovent: a condition on the browser, system or device
 * (`$browser`, `$os`, `$device_type` and the rest), which this client's events
 * leave to the deployment to name, is matched against this page's
 * (`pageProperties`, the strategy's `ownProperties`), worked out here only
 * where one asks.
 */

import { getBrowserHints } from "../web/event-properties.ts";
import { globals } from "../web/globals.ts";
import { userAgentProperties } from "../web/user-agent-properties.ts";

export * from "./trigger-group-strategy.ts";

/** The browser, system and device the deployment will name this page's events with. */
export function pageProperties(): Record<string, unknown> {
	const userAgent = globals.userAgent;
	const screen = globals.window?.screen;
	return userAgent
		? userAgentProperties(userAgent, getBrowserHints() ?? {}, {
				width: screen?.width,
				height: screen?.height,
			})
		: {};
}
