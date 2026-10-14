/**
 * PostHog's `template-posthog-replicator` destination template
 * (`posthog/cdp/templates/posthog/template_posthog.py` at `6e7cc9f`, MIT), as PostHog ships it.
 */

import type { HogFunctionTemplate } from "../types.ts";

export const template: HogFunctionTemplate = {
	id: "template-posthog-replicator",
	name: "PostHog",
	description: "Send a copy of the incoming data in realtime to another PostHog instance",
	type: "destination",
	status: "stable",
	free: false,
	category: ["Custom", "Analytics"],
	icon_url: "/static/posthog-icon.svg",
	code_language: "hog",
	code: `let host := inputs.host
let token := inputs.token
let include_all_properties := inputs.include_all_properties
let propertyOverrides := inputs.properties
let properties := include_all_properties ? event.properties : {}

for (let key, value in propertyOverrides) {
    properties[key] := value
}

fetch(f'{host}/e', {
    'method': 'POST',
    'headers': {
        'Content-Type': 'application/json'
    },
    'body': {
        'token': token,
        'event': event.event,
        'timestamp': event.timestamp,
        'distinct_id': event.distinct_id,
        'elements_chain': event.elements_chain,
        'properties': properties
    }
})`,
	inputs_schema: [
		{
			key: "host",
			type: "string",
			label: "PostHog host",
			description:
				"For cloud accounts this is either https://us.i.posthog.com or https://eu.i.posthog.com",
			default: "https://us.i.posthog.com",
			secret: false,
			required: true,
		},
		{
			key: "token",
			type: "string",
			label: "PostHog API key",
			secret: false,
			required: true,
		},
		{
			key: "include_all_properties",
			type: "boolean",
			label: "Include all properties by default",
			description:
				"If set, all event properties will be included in the payload. Individual properties can be overridden below.",
			default: true,
			secret: false,
			required: true,
		},
		{
			key: "properties",
			type: "dictionary",
			label: "Property overrides",
			description: "Provided values will override the event properties.",
			default: {},
			secret: false,
			required: false,
		},
	],
};
