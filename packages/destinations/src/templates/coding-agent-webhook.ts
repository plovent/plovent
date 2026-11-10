/**
 * Plovent's `template-coding-agent-webhook`, its own: the error tracking
 * alerts a coding agent may act on (`agent-alerts.ts`), each posted as a
 * JSON report to any endpoint that starts one. Signed per Standard Webhooks
 * where a secret is set; a failure is tried again as PostHog's webhook's
 * is. The report's `delivery_id` is the same however often one alert is
 * sent, by a retry or the queue delivering it again, and so is a signed
 * request's `webhook-id` (`msg_` and the delivery's id): a receiver dedupes
 * on either, to start one session, not two.
 */

import type { HogFunctionTemplate } from "../types.ts";
import {
	AGENT_ALERT_FILTERS,
	AGENT_DELIVERY_LIMITS,
	AGENT_REPORT_CODE,
	DEBUG_INPUT,
} from "./agent-alerts.ts";

export const template: HogFunctionTemplate = {
	free: true,
	status: "beta",
	type: "internal_destination",
	id: "template-coding-agent-webhook",
	name: "Coding agent webhook",
	description:
		"Hands a coding agent an issue worth its time: spiking, reopened or past its threshold, in the site's own code, ten a day at most",
	icon_url: "/static/services/webhook.svg",
	category: ["Error tracking", "AI"],
	code_language: "hog",
	code: `${AGENT_REPORT_CODE}
let headers := {'Content-Type': 'application/json'}
if (notEmpty(inputs.authorization)) {
    headers['Authorization'] := inputs.authorization
}
let payload := {
    'method': 'POST',
    'headers': headers,
    'body': alert
}
if (notEmpty(inputs.signing_secret)) {
    payload['standard_webhooks'] := {
        'secret_input': 'signing_secret',
        'webhook_id': f'msg_{alert.delivery_id}'
    }
}

if (inputs.debug) {
    print('Request', inputs.url, alert)
}

let res := fetch(inputs.url, payload)

if (res.status >= 400) {
    throw Error(f'The agent webhook failed with status {res.status}: {res.body}')
}

if (inputs.debug) {
    print('Response', res.status, res.body)
}
`,
	inputs_schema: [
		{
			key: "url",
			type: "string",
			label: "Webhook URL",
			secret: false,
			required: true,
			description: "Where the report is posted: an endpoint that starts a coding agent's session.",
		},
		{
			key: "authorization",
			type: "string",
			label: "Authorization header",
			secret: true,
			required: false,
			description: "Sent as the `Authorization` header, e.g. `Bearer <token>`; kept sealed.",
			templating: false,
		},
		{
			key: "signing_secret",
			type: "string",
			label: "Signing secret",
			secret: true,
			required: false,
			description:
				"Signs each request following the [Standard Webhooks](https://www.standardwebhooks.com) spec.",
		},
		DEBUG_INPUT,
	],
	filters: AGENT_ALERT_FILTERS,
	delivery_limits: AGENT_DELIVERY_LIMITS,
	defaults_on_create: true,
};
