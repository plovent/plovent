/**
 * Plovent's `template-devin-session`, its own: the error tracking alerts a
 * coding agent may act on (`agent-alerts.ts`), each starting a Devin
 * session through Devin's v3 API, as Cognition documents it
 * (docs.devin.ai/api-reference, read 2026-10-09):
 * `POST https://api.devin.ai/v3/organizations/{org_id}/sessions` with a
 * service user's bearer key (`cog_…`), the instructions and the report as
 * its `prompt`, and a title and tags.
 *
 * A session has no idempotency key, so a request is sent once, never
 * retried (`'retry': false`): a timeout may hide a session started.
 */

import type { HogFunctionTemplate } from "../types.ts";
import {
	AGENT_ALERT_FILTERS,
	AGENT_DELIVERY_LIMITS,
	AGENT_PROMPT_CODE,
	AGENT_REPORT_CODE,
	DEBUG_INPUT,
	INSTRUCTIONS_INPUT,
} from "./agent-alerts.ts";

export const template: HogFunctionTemplate = {
	free: true,
	status: "beta",
	type: "internal_destination",
	id: "template-devin-session",
	name: "Devin session",
	description:
		"Starts a Devin session on an issue worth its time: spiking, reopened or past its threshold, in the site's own code, ten a day at most",
	category: ["Error tracking", "AI"],
	code_language: "hog",
	code: `${AGENT_REPORT_CODE}${AGENT_PROMPT_CODE}
if (not match(inputs.org_id, '^org-[A-Za-z0-9_-]+$')) {
    throw Error('The organization id is the org-… one in the settings of Devin.')
}
let body := {
    'prompt': f'{inputs.instructions}\\n\\n{report}',
    'title': substring(f'Plovent: {props.name}: {props.description}', 1, 200),
    'tags': ['plovent', 'error-tracking']
}
if (notEmpty(inputs.max_acu_limit)) {
    body['max_acu_limit'] := inputs.max_acu_limit
}
if (notEmpty(inputs.repos)) {
    body['repos'] := inputs.repos
}
let url := f'https://api.devin.ai/v3/organizations/{inputs.org_id}/sessions'

if (inputs.debug) {
    print('Request', url, body)
}

let res := fetch(url, {
    'method': 'POST',
    'headers': {
        'Authorization': f'Bearer {inputs.api_key}',
        'Content-Type': 'application/json'
    },
    'body': body,
    'retry': false
})

if (res.status >= 400) {
    throw Error(f'Starting a Devin session failed with status {res.status}: {res.body}')
}

print(f'Started Devin session {res.body.url}')

if (inputs.debug) {
    print('Response', res.status, res.body)
}
`,
	inputs_schema: [
		{
			key: "org_id",
			type: "string",
			label: "Organization id",
			secret: false,
			required: true,
			description: "Your Devin organization's id, `org-…`.",
			templating: false,
		},
		{
			key: "api_key",
			type: "string",
			label: "API key",
			secret: true,
			required: true,
			description:
				"A service user's key, `cog_…`, with the permission to use Devin sessions; kept sealed.",
			templating: false,
		},
		INSTRUCTIONS_INPUT,
		{
			key: "repos",
			type: "json",
			label: "Repositories",
			secret: false,
			required: false,
			description: "The repositories the session works in, as Devin's API takes them.",
			templating: false,
		},
		{
			key: "max_acu_limit",
			type: "number",
			label: "Most ACUs a session uses",
			secret: false,
			required: false,
			description: "Caps each session's ACUs; your organization's default where empty.",
		},
		DEBUG_INPUT,
	],
	filters: AGENT_ALERT_FILTERS,
	delivery_limits: AGENT_DELIVERY_LIMITS,
	defaults_on_create: true,
};
