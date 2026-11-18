/**
 * Plovent's own: each experiment exposure to Amplitude as Amplitude
 * Experiment counts one, `$exposure` (ingested as `[Experiment] Exposure`,
 * which sets the user property `[Experiment] <flag_key>` to the variant),
 * with `flag_key`, `variant` and `experiment_key` (Plovent's id of the
 * experiment, which tells one run on a flag from another), through the HTTP
 * V2 API (`POST /2/httpapi`): an identified person as `user_id`, the device
 * as `device_id`, the time in milliseconds, and the event's uuid as
 * `insert_id`, which Amplitude dedupes by for 7 days. What an exposure is:
 * `exposure-forwarding.ts`.
 */

import type { HogFunctionTemplate } from "../types.ts";
import { EXPOSURE_FILTERS, EXPOSURE_PRELUDE, INCLUDE_COOKIELESS } from "./exposure-forwarding.ts";

export const template: HogFunctionTemplate = {
	id: "template-amplitude-exposure",
	name: "Amplitude: experiment exposures",
	description: "Send each experiment exposure to Amplitude as $exposure",
	type: "destination",
	status: "beta",
	free: false,
	category: ["Analytics"],
	icon_url: "/static/services/amplitude.png",
	code_language: "hog",
	code: `${EXPOSURE_PRELUDE}
let exposure := {
    'event_type': '$exposure',
    'event_properties': {
        'flag_key': experiment,
        'variant': variant,
        'experiment_key': experiment_id
    },
    'time': toUnixTimestampMilli(toDateTime(event.timestamp)),
    'insert_id': event.uuid
}
if (identified) {
    exposure.user_id := event.distinct_id
}
if (not empty(event.properties.$device_id)) {
    exposure.device_id := event.properties.$device_id
} else if (not identified) {
    exposure.device_id := event.distinct_id
}

let res := fetch(f'https://{inputs.region}/2/httpapi', {
    'method': 'POST',
    'headers': {
        'Content-Type': 'application/json'
    },
    'body': {
        'api_key': inputs.api_key,
        'events': [exposure]
    }
})

if (res.status >= 400) {
    throw Error(f'Error from Amplitude (status {res.status}): {res.body}')
}`,
	inputs_schema: [
		{
			key: "api_key",
			type: "string",
			label: "API key",
			description: "The Amplitude project's API key.",
			secret: true,
			required: true,
		},
		{
			key: "region",
			type: "choice",
			label: "Region",
			choices: [
				{ value: "api2.amplitude.com", label: "US (api2.amplitude.com)" },
				{ value: "api.eu.amplitude.com", label: "EU (api.eu.amplitude.com)" },
			],
			default: "api2.amplitude.com",
			secret: false,
			required: true,
		},
		INCLUDE_COOKIELESS,
	],
	filters: EXPOSURE_FILTERS,
	defaults_on_create: true,
};
