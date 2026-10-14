/**
 * PostHog's `template-klaviyo-event` destination template
 * (`posthog/cdp/templates/klaviyo/template_klaviyo.py` at `6e7cc9f`, MIT), as PostHog ships it.
 */

import type { HogFunctionTemplate } from "../types.ts";

export const template: HogFunctionTemplate = {
	id: "template-klaviyo-event",
	name: "Klaviyo",
	description: "Send events to Klaviyo",
	type: "destination",
	status: "stable",
	free: false,
	category: ["Email Marketing"],
	icon_url: "/static/services/klaviyo.png",
	code_language: "hog",
	code: `if (empty(inputs.externalId) and empty(inputs.email)) {
    print('Email or External ID has to be set. Skipping...')
    return
}

let body := {
    'data': {
        'type': 'event',
        'attributes': {
            'properties': {},
            'metric': {
                'data': {
                    'type': 'metric',
                    'attributes': {
                        'name': event.event
                    }
                }
            },
            'profile': {
                'data': {
                    'type': 'profile',
                    'attributes': {}
                }
            }
        }
    }
}

if (not empty(inputs.email)) body.data.attributes.profile.data.attributes.email := inputs.email
if (not empty(inputs.externalId)) body.data.attributes.profile.data.attributes.external_id := inputs.externalId

if (inputs.include_all_properties) {
    for (let key, value in event.properties) {
        if (not empty(value) and not key like '$%') {
            body.data.attributes.properties[key] := value
        }
    }
}

for (let key, value in inputs.attributes) {
    if (not empty(value)) {
        body.data.attributes.properties[key] := value
    }
}

let res := fetch('https://a.klaviyo.com/api/events', {
    'method': 'POST',
    'headers': {
        'Authorization': f'Klaviyo-API-Key {inputs.apiKey}',
        'revision': '2024-10-15',
        'Content-Type': 'application/json'
    },
    'body': body
})


if (res.status >= 400) {
    throw Error(f'Error from a.klaviyo.com api: {res.status}: {res.body}');
}`,
	inputs_schema: [
		{
			key: "apiKey",
			type: "string",
			label: "Klaviyo Private API Key",
			description:
				"You can create a Private API Key in the account settings (https://www.klaviyo.com/settings/account/api-keys)",
			secret: true,
			required: true,
		},
		{
			key: "email",
			type: "string",
			label: "User Email",
			description:
				"Where to find the email for the contact to be created. You can use the filters section to filter out unwanted emails or internal users.",
			default: "{person.properties.email}",
			secret: false,
			required: true,
		},
		{
			key: "externalId",
			type: "string",
			label: "External ID",
			description:
				"A unique identifier used to associate Klaviyo profiles with profiles in an external system",
			default: "{person.id}",
			secret: false,
			required: true,
		},
		{
			key: "include_all_properties",
			type: "boolean",
			label: "Include all event properties as event attributes",
			description:
				"If set, all event properties will be included as attributes. Individual attributes can be overridden below.",
			default: false,
			secret: false,
			required: true,
		},
		{
			key: "attributes",
			type: "dictionary",
			label: "Attributes",
			description: "Map of event attributes and their values.",
			default: {
				price: "{event.properties.price}",
				currency: "{event.properties.currency}",
			},
			secret: false,
			required: false,
		},
	],
	filters: {
		events: [],
		actions: [],
		filter_test_accounts: true,
	},
};
