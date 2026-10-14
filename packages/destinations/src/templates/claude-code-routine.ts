/**
 * Plovent's `template-claude-code-routine`, its own: the error tracking
 * alerts a coding agent may act on (`agent-alerts.ts`), each firing a Claude
 * Code routine through its API trigger, as Anthropic documents it
 * (code.claude.com/docs/en/routines, platform.claude.com/docs/en/api/claude-code/routines-fire,
 * read 2026-10-09): `POST /v1/claude_code/routines/{routine_id}/fire` with
 * the routine's bearer token, `anthropic-version: 2023-06-01`, and the
 * report as `text`, at most 65,536 characters.
 *
 * The routine's saved prompt says what to do: Claude Code hands it `text`
 * as untrusted data in a `<routine-fire-payload>` block, to be acted on only
 * where the prompt says so. A fire has no idempotency key, so it is sent
 * once, never retried (`'retry': false`): a timeout may hide a session
 * started. A routine takes 30 fires an hour, an account 100.
 */

import type { HogFunctionTemplate } from "../types.ts";
import {
	AGENT_ALERT_FILTERS,
	AGENT_DELIVERY_LIMITS,
	AGENT_PROMPT_CODE,
	AGENT_REPORT_CODE,
	DEBUG_INPUT,
} from "./agent-alerts.ts";

export const template: HogFunctionTemplate = {
	free: true,
	status: "beta",
	type: "internal_destination",
	id: "template-claude-code-routine",
	name: "Claude Code routine",
	description:
		"Fires a Claude Code routine with an issue worth its time: spiking, reopened or past its threshold, in the site's own code, ten a day at most",
	category: ["Error tracking", "AI"],
	code_language: "hog",
	code: `${AGENT_REPORT_CODE}${AGENT_PROMPT_CODE}
if (not match(inputs.routine_id, '^trig_[A-Za-z0-9_-]+$')) {
    throw Error('The routine id is the trig_… part of the URL its API trigger shows.')
}
let url := f'https://api.anthropic.com/v1/claude_code/routines/{inputs.routine_id}/fire'

if (inputs.debug) {
    print('Request', url, report)
}

let res := fetch(url, {
    'method': 'POST',
    'headers': {
        'Authorization': f'Bearer {inputs.token}',
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'experimental-cc-routine-2026-04-01',
        'Content-Type': 'application/json'
    },
    'body': {'text': substring(report, 1, 65536)},
    'retry': false
})

if (res.status >= 400) {
    throw Error(f'Firing the routine failed with status {res.status}: {res.body}')
}

print(f'Started Claude Code session {res.body.claude_code_session_url}')

if (inputs.debug) {
    print('Response', res.status, res.body)
}
`,
	inputs_schema: [
		{
			key: "routine_id",
			type: "string",
			label: "Routine id",
			secret: false,
			required: true,
			description:
				"The `trig_…` id in the URL the routine's API trigger shows, at claude.ai/code/routines.",
			templating: false,
		},
		{
			key: "token",
			type: "string",
			label: "Token",
			secret: true,
			required: true,
			description:
				"The routine's bearer token, `sk-ant-oat01-…`, shown once when generated; kept sealed. It can fire this routine only.",
			templating: false,
		},
		DEBUG_INPUT,
	],
	filters: AGENT_ALERT_FILTERS,
	delivery_limits: AGENT_DELIVERY_LIMITS,
	defaults_on_create: true,
};
