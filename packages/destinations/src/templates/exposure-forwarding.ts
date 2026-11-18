/**
 * What Plovent's exposure-forwarding templates share, its own (the internal
 * plan's F8; API.md §5.60): which events are
 * exposures, and how a visitor is named to the tool.
 *
 * PostHog ships no such templates: its Segment, Amplitude and Mixpanel
 * destinations are Segment's action destinations run in its Node service
 * (`nodejs/src/cdp/segment/segment-templates.ts`), which forward events as
 * they are, not an experiment's exposure in the shape each tool's
 * experiment analysis reads. These need nothing but `fetch`.
 *
 * An exposure is a `$feature_flag_called` naming the variant an experiment
 * split the visitor into (`$feature_flag_variant`, which Plovent's SDKs
 * send, or `$feature_flag_variant_key`, which posthog-node sends under the
 * Rules v2 contract, `packages/node/src/flag-events.ts` at posthog-js
 * `dc70646`), its reason code the split's where it names one: what
 * `@plovent/browser/exposures` hears, so a bot, a cookieless visitor or the
 * global holdout shown the control, a cut arm's control, a holdout and a
 * plain flag are none. One counted cookieless, before a yes where consent is
 * asked (`$cookieless_mode`), is not forwarded unless the destination says
 * so (`include_cookieless`): its id is Plovent's daily hash, which another
 * tool can join to nothing, and sending it shares a visitor who has not
 * said yes. Plovent's SDKs report an exposure once a visitor, flag, value
 * and feed a day; Amplitude and Mixpanel are each sent the event's uuid,
 * which they dedupe by.
 */

import type { HogFunctionFilters, InputSchema } from "../types.ts";

/**
 * A function made from one hears only `$feature_flag_called` naming a
 * variant, either way the prelude reads one: `$feature_flag_variant`, or
 * posthog-node's `$feature_flag_variant_key`.
 */
export const EXPOSURE_FILTERS: HogFunctionFilters = {
	source: "events",
	events: [{ id: "$feature_flag_called", name: "$feature_flag_called", type: "events", order: 0 }],
	properties: [
		{
			type: "OR",
			values: [
				{ key: "$feature_flag_variant", operator: "is_set", type: "event" },
				{ key: "$feature_flag_variant_key", operator: "is_set", type: "event" },
			],
		},
	],
};

/**
 * The Hog that returns early from anything but an exposure Plovent counts,
 * and from one counted cookieless unless the destination takes them; and
 * names the visitor: `identified` where the event is an identified person's
 * (`$is_identified`, or a distinct id that is not the device's).
 */
export const EXPOSURE_PRELUDE = `if (event.event != '$feature_flag_called') {
    return
}
let experiment := event.properties.$feature_flag
let variant := event.properties.$feature_flag_variant
if (empty(variant)) {
    variant := event.properties.$feature_flag_variant_key
}
let code := event.properties.$feature_flag_reason_code
if (empty(experiment) or empty(variant) or (not empty(code) and code != 'experiment_split')) {
    print('Not an experiment exposure. Skipping...')
    return
}
if (event.properties.$cookieless_mode and not inputs.include_cookieless) {
    print('Counted cookieless, before consent. Skipping...')
    return
}
let identified := event.properties.$is_identified or (not empty(event.properties.$device_id) and event.properties.$device_id != event.distinct_id)
let experiment_id := experiment
if (not empty(event.properties.$feature_flag_experiment_id)) {
    experiment_id := toString(event.properties.$feature_flag_experiment_id)
}
`;

/** Whether a destination forwards exposures counted cookieless, before consent. */
export const INCLUDE_COOKIELESS: InputSchema = {
	key: "include_cookieless",
	type: "boolean",
	label: "Forward exposures counted before consent",
	description:
		"Exposures of visitors counted cookieless, before a yes where consent is asked, carry Plovent's daily hash as their id, which the tool can join to nothing; sending them shares a visitor who has not said yes. Off by default.",
	default: false,
	secret: false,
	required: false,
};
