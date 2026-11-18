/**
 * Plovent's own: each experiment exposure to Segment as its A/B testing
 * spec's `Experiment Viewed` (`experiment_id`, `experiment_name`,
 * `variation_id`, `variation_name`, each a string), through Segment's HTTP
 * Tracking API (`POST /v1/track`, the source's write key as Basic auth's
 * user). The event's uuid is its `messageId`. What an exposure is:
 * `exposure-forwarding.ts`.
 */

import type { HogFunctionTemplate } from "../types.ts";
import { EXPOSURE_FILTERS, EXPOSURE_PRELUDE, INCLUDE_COOKIELESS } from "./exposure-forwarding.ts";

export const template: HogFunctionTemplate = {
	id: "template-segment-exposure",
	name: "Segment: experiment exposures",
	description: "Send each experiment exposure to Segment as Experiment Viewed",
	type: "destination",
	status: "beta",
	free: false,
	category: ["Analytics"],
	icon_url: "/static/services/segment.png",
	code_language: "hog",
	code: `${EXPOSURE_PRELUDE}
let body := {
    'event': 'Experiment Viewed',
    'properties': {
        'experiment_id': experiment_id,
        'experiment_name': experiment,
        'variation_id': variant,
        'variation_name': variant
    },
    'timestamp': event.timestamp,
    'messageId': event.uuid
}
if (identified) {
    body.userId := event.distinct_id
    if (not empty(event.properties.$anon_distinct_id)) body.anonymousId := event.properties.$anon_distinct_id
} else {
    body.anonymousId := event.distinct_id
}

let res := fetch(f'https://{inputs.region}/v1/track', {
    'method': 'POST',
    'headers': {
        'Authorization': f'Basic {base64Encode(f'{inputs.write_key}:')}',
        'Content-Type': 'application/json'
    },
    'body': body
})

if (res.status >= 400) {
    throw Error(f'Error from Segment (status {res.status}): {res.body}')
}`,
	inputs_schema: [
		{
			key: "write_key",
			type: "string",
			label: "Write key",
			description: "The write key of a Segment HTTP API source.",
			secret: true,
			required: true,
		},
		{
			key: "region",
			type: "choice",
			label: "Region",
			choices: [
				{ value: "api.segment.io", label: "US (api.segment.io)" },
				{ value: "events.eu1.segmentapis.com", label: "EU (events.eu1.segmentapis.com)" },
			],
			default: "api.segment.io",
			secret: false,
			required: true,
		},
		INCLUDE_COOKIELESS,
	],
	filters: EXPOSURE_FILTERS,
	defaults_on_create: true,
};
