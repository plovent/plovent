/**
 * Plovent's `template-cursor-agent`, its own: the error tracking alerts a
 * coding agent may act on (`agent-alerts.ts`), each launching a Cursor
 * cloud agent through the Cloud Agents API, as Cursor documents it
 * (cursor.com/docs/cloud-agent/api/endpoints, read 2026-10-09):
 * `POST https://api.cursor.com/v1/agents` with an API key as Basic
 * authentication's user, the instructions and the report as `prompt.text`,
 * and the repository to start from.
 *
 * Its `agentId`, `bc-<uuid>`, is made from the delivery, the same on every
 * try: Cursor answers a repeat `409 agent_id_conflict` rather than launch a
 * second agent, which reads here as the agent launched before. Cursor's
 * automations' own webhook triggers are not documented, so are not used.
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
	id: "template-cursor-agent",
	name: "Cursor cloud agent",
	description:
		"Launches a Cursor cloud agent on an issue worth its time: spiking, reopened or past its threshold, in the site's own code, ten a day at most",
	category: ["Error tracking", "AI"],
	code_language: "hog",
	code: `${AGENT_REPORT_CODE}${AGENT_PROMPT_CODE}
let hash := alert.delivery_id
let agentId := f'bc-{substring(hash, 1, 8)}-{substring(hash, 9, 4)}-4{substring(hash, 14, 3)}-a{substring(hash, 18, 3)}-{substring(hash, 21, 12)}'
let repo := {'url': inputs.repository}
if (notEmpty(inputs.ref)) {
    repo['startingRef'] := inputs.ref
}
let body := {
    'prompt': {'text': f'{inputs.instructions}\\n\\n{report}'},
    'name': substring(f'Plovent: {props.name}', 1, 100),
    'repos': [repo],
    'autoCreatePR': inputs.auto_create_pr,
    'agentId': agentId
}
if (notEmpty(inputs.model)) {
    body['model'] := {'id': inputs.model}
}
let credentials := base64Encode(concat(inputs.api_key, ':'))

if (inputs.debug) {
    print('Request', 'https://api.cursor.com/v1/agents', body)
}

let res := fetch('https://api.cursor.com/v1/agents', {
    'method': 'POST',
    'headers': {
        'Authorization': f'Basic {credentials}',
        'Content-Type': 'application/json'
    },
    'body': body
})

if (res.status == 409) {
    print(f'This alert launched agent {agentId} already.')
    return
}
if (res.status >= 400) {
    throw Error(f'Launching a Cursor agent failed with status {res.status}: {res.body}')
}

print(f'Launched Cursor agent {res.body.agent.url}')

if (inputs.debug) {
    print('Response', res.status, res.body)
}
`,
	inputs_schema: [
		{
			key: "api_key",
			type: "string",
			label: "API key",
			secret: true,
			required: true,
			description:
				"A Cursor API key, a user's or a service account's, from the dashboard's API keys; kept sealed.",
			templating: false,
		},
		{
			key: "repository",
			type: "string",
			label: "Repository URL",
			secret: false,
			required: true,
			description: "The repository the agent works in, e.g. `https://github.com/acme/site`.",
			templating: false,
		},
		{
			key: "ref",
			type: "string",
			label: "Starting branch",
			secret: false,
			required: false,
			description:
				"The branch or commit the agent starts from; the repository's default where empty.",
			templating: false,
		},
		INSTRUCTIONS_INPUT,
		{
			key: "auto_create_pr",
			type: "boolean",
			label: "Open a pull request",
			secret: false,
			required: true,
			default: true,
			description: "Opens a pull request when the agent finishes, for a person to review.",
			templating: false,
		},
		{
			key: "model",
			type: "string",
			label: "Model",
			secret: false,
			required: false,
			description: "A model id from Cursor's model list; the default where empty.",
			templating: false,
		},
		{
			key: "non_failure_status_codes",
			type: "non_failure_status_codes",
			label: "Answers that are not failures",
			secret: false,
			required: true,
			hidden: true,
			default: [409],
			description: "409: the agent this delivery launched on an earlier try.",
			templating: false,
		},
		DEBUG_INPUT,
	],
	filters: AGENT_ALERT_FILTERS,
	delivery_limits: AGENT_DELIVERY_LIMITS,
	defaults_on_create: true,
};
