/**
 * Plovent's own: each experiment exposure to Mixpanel as Mixpanel
 * Experiments reads one from a third-party flag system, `$experiment_started`
 * with `Experiment name` and `Variant name`, both strings, through the
 * ingestion API's `POST /track` with the project's token: the event's
 * distinct id, its time in milliseconds (`/track` takes the last 5 days),
 * and its uuid as `$insert_id`, which Mixpanel dedupes by. What an exposure
 * is: `exposure-forwarding.ts`.
 */

import type { HogFunctionTemplate } from "../types.ts";
import { EXPOSURE_FILTERS, EXPOSURE_PRELUDE, INCLUDE_COOKIELESS } from "./exposure-forwarding.ts";

export const template: HogFunctionTemplate = {
	id: "template-mixpanel-exposure",
	name: "Mixpanel: experiment exposures",
	description: "Send each experiment exposure to Mixpanel as $experiment_started",
	type: "destination",
	status: "beta",
	free: false,
	category: ["Analytics"],
	icon_url: "/static/services/mixpanel.png",
	code_language: "hog",
	code: `${EXPOSURE_PRELUDE}
let res := fetch(f'https://{inputs.region}/track', {
    'method': 'POST',
    'headers': {
        'Content-Type': 'application/json',
        'Accept': 'text/plain'
    },
    'body': [{
        'event': '$experiment_started',
        'properties': {
            'token': inputs.token,
            'distinct_id': event.distinct_id,
            'time': toUnixTimestampMilli(toDateTime(event.timestamp)),
            '$insert_id': event.uuid,
            'Experiment name': experiment,
            'Variant name': variant
        }
    }]
})

if (res.status >= 400) {
    throw Error(f'Error from Mixpanel (status {res.status}): {res.body}')
}`,
	inputs_schema: [
		{
			key: "token",
			type: "string",
			label: "Project token",
			description: "The Mixpanel project's token.",
			secret: true,
			required: true,
		},
		{
			key: "region",
			type: "choice",
			label: "Data residency",
			choices: [
				{ value: "api.mixpanel.com", label: "US (api.mixpanel.com)" },
				{ value: "api-eu.mixpanel.com", label: "EU (api-eu.mixpanel.com)" },
				{ value: "api-in.mixpanel.com", label: "India (api-in.mixpanel.com)" },
			],
			default: "api.mixpanel.com",
			secret: false,
			required: true,
		},
		INCLUDE_COOKIELESS,
	],
	filters: EXPOSURE_FILTERS,
	defaults_on_create: true,
};
