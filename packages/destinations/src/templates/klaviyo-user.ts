/**
 * PostHog's `template-klaviyo-user` destination template
 * (`posthog/cdp/templates/klaviyo/template_klaviyo.py` at `6e7cc9f`, MIT), as PostHog ships it.
 */

import type { HogFunctionTemplate } from "../types.ts";

export const template: HogFunctionTemplate = {
	id: "template-klaviyo-user",
	name: "Klaviyo",
	description: "Updates a contact in Klaviyo",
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
        'type': 'profile',
        'attributes': {
            'location': {},
            'properties': {},
        }
    }
}

if (not empty(person.properties.$geoip_latitude)) body.data.attributes.location.latitude := person.properties.$geoip_latitude
if (not empty(person.properties.$geoip_longitude)) body.data.attributes.location.longitude := person.properties.$geoip_longitude
if (not empty(person.properties.$geoip_city_name)) body.data.attributes.location.city := person.properties.$geoip_city_name
if (not empty(person.properties.$geoip_country_name)) body.data.attributes.location.country := person.properties.$geoip_country_name
if (not empty(person.properties.$geoip_continent_code)) body.data.attributes.location.region := person.properties.$geoip_continent_code
if (not empty(person.properties.$geoip_postal_code)) body.data.attributes.location.zip := person.properties.$geoip_postal_code
if (not empty(person.properties.$geoip_time_zone)) body.data.attributes.location.timezone := person.properties.$geoip_time_zone

if (not empty(inputs.email)) body.data.attributes.email := inputs.email
if (not empty(inputs.externalId)) body.data.attributes.external_id := inputs.externalId

if (inputs.include_all_properties) {
    for (let key, value in person.properties) {
        if (not empty(value) and not key like '$%') {
            body.data.attributes.properties[key] := value
        }
    }
}

for (let key, value in inputs.customProperties) {
    if (not empty(value)) {
        body.data.attributes.properties[key] := value
    }
}

print(f'Upserting profile with email={not empty(inputs.email)} external_id={not empty(inputs.externalId)}')

let res := fetch('https://a.klaviyo.com/api/profile-import', {
    'method': 'POST',
    'headers': {
        'Authorization': f'Klaviyo-API-Key {inputs.apiKey}',
        'revision': '2024-10-15',
        'Content-Type': 'application/json'
    },
    'body': body
})

if (res.status >= 400) {
    print(f'Error response: status={res.status}')
    throw Error(f'Error from a.klaviyo.com api: {res.status}');
}

let action := res.status == 201 ? 'Created' : 'Updated'
let profileId := res.body.data.id
print(f'{action} profile successfully: id={profileId}')`,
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
			label: "Include all person properties as custom properties",
			description:
				"If set, all event properties will be included as attributes. Individual attributes can be overridden below. For identify events the Person properties will be used.",
			default: false,
			secret: false,
			required: true,
		},
		{
			key: "customProperties",
			type: "dictionary",
			label: "Custom properties",
			description: "Map of Custom properties and their values.",
			default: {
				first_name: "{person.properties.firstname}",
				last_name: "{person.properties.lastname}",
				title: "{person.properties.title}",
				organization: "{person.properties.organization}",
				phone_number: "{person.properties.phone}",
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
				order: 0,
			},
		],
		actions: [],
		filter_test_accounts: true,
	},
};
