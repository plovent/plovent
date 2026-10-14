/**
 * PostHog's `template-loops` destination template
 * (`posthog/cdp/templates/loops/template_loops.py` at `6e7cc9f`, MIT), as PostHog ships it.
 */

import type { HogFunctionTemplate } from "../types.ts";

export const template: HogFunctionTemplate = {
	id: "template-loops",
	name: "Loops",
	description: "Update contacts in Loops.so",
	type: "destination",
	status: "stable",
	free: false,
	category: ["Email Marketing"],
	icon_url: "/static/services/loops.png",
	code_language: "hog",
	code: `if (empty(inputs.email)) {
    print('No email set. Skipping...')
    return
}

let payload := {
    'email': inputs.email,
    'userId': person.id,
}

if (inputs.include_all_properties) {
    for (let key, value in person.properties) {
        if (not empty(value) and not key like '$%') {
            payload[key] := value
        }
    }
}

for (let key, value in inputs.properties) {
    if (not empty(value)) {
        payload[key] := value
    }
}

let res := fetch('https://app.loops.so/api/v1/contacts/update', {
    'method': 'POST',
    'headers': {
        'Content-Type': 'application/json',
        'Authorization': f'Bearer {inputs.apiKey}',
    },
    'body': payload
})

if (res.status >= 400) {
    throw Error(f'Error from app.loops.so (status {res.status}): {res.body}')
}`,
	inputs_schema: [
		{
			key: "apiKey",
			type: "string",
			label: "Loops API Key",
			description: "Loops API Key",
			default: "",
			secret: true,
			required: true,
		},
		{
			key: "email",
			type: "string",
			label: "Email of the user",
			description: "Where to find the email of the user.",
			default: "{person.properties.email}",
			secret: false,
			required: true,
		},
		{
			key: "include_all_properties",
			type: "boolean",
			label: "Include all properties as attributes",
			description:
				"If set, all person properties will be included. Individual attributes can be overridden below.",
			default: false,
			secret: false,
			required: true,
		},
		{
			key: "properties",
			type: "dictionary",
			label: "Property mapping",
			description:
				"Map of Loops.so properties and their values. You can use the filters section to filter out unwanted events.",
			default: {
				firstName: "{person.properties.firstname}",
				lastName: "{person.properties.lastname}",
			},
			secret: false,
			required: false,
		},
	],
	filters: {
		events: [
			{
				id: "$identify",
				name: "$identify",
				type: "events",
				order: 0,
			},
			{
				id: "$set",
				name: "$set",
				type: "events",
				order: 1,
			},
		],
		actions: [],
		filter_test_accounts: true,
	},
};
