/**
 * Plovent's Slack destination (API.md §5.25): a message posted to a channel's
 * incoming webhook, in the shape of PostHog's `template-slack`
 * (`nodejs/src/cdp/templates/_destinations/slack/slack.template.ts` at
 * `91bf421`, MIT): Block Kit `blocks`, and `text`, what a notification
 * shows and the message where blocks are not shown. PostHog's posts with
 * `chat.postMessage` through its own Slack app, by OAuth; an incoming
 * webhook needs no app of Plovent's, only one the person makes in their own
 * workspace, and posts to the one channel it was added to. So PostHog's
 * workspace and channel, its bot name and emoji (which an incoming webhook
 * of a Slack app ignores), its threads, updates and attachments are not
 * here.
 *
 * The webhook's URL is its credential: a secret input, sealed with the
 * function's other secrets and never read back, unlike Discord's and
 * Teams', which PostHog keeps plain. Only `https://hooks.slack.com/services/…`
 * is posted to. Slack refuses a whole message whose header block is past
 * 150 characters or whose section block's text is past 3,000: each is cut
 * there, ending `…`, so a long breach or error still arrives (read
 * 2026-12-15 from Slack's Block Kit reference).
 */

import type { HogFunctionTemplate } from "../types.ts";

/** The template's id: an alert's Slack destinations are made from it. */
export const SLACK_WEBHOOK_TEMPLATE_ID = "template-slack-webhook";

export const template: HogFunctionTemplate = {
	status: "stable",
	free: true,
	type: "destination",
	id: SLACK_WEBHOOK_TEMPLATE_ID,
	name: "Slack",
	description: "Sends a message to a Slack channel through an incoming webhook",
	icon_url: "/static/services/slack.png",
	category: ["Customer Success"],
	code_language: "hog",
	code: `if (not match(inputs.webhookUrl, '^https://hooks[.]slack[.]com/services/[A-Za-z0-9_/-]+$')) {
    throw Error('Invalid URL. The URL should match the format: https://hooks.slack.com/services/...')
}

// Slack refuses the whole message where a header's text is past 150 characters, or a section's past 3,000.
let blocks := [];
for (let block in inputs.blocks ?? []) {
    let most := block.type == 'header' ? 150 : (block.type == 'section' ? 3000 : 0);
    if (most > 0 and typeof(block.text) == 'object' and length(block.text.text ?? '') > most) {
        block.text.text := concat(substring(block.text.text, 1, most - 1), '…');
    }
    blocks := arrayPushBack(blocks, block);
}

let body := {
    'text': inputs.text
};

if (not empty(blocks)) {
    body['blocks'] := blocks;
}

let res := fetch(inputs.webhookUrl, {
    'body': body,
    'method': 'POST',
    'headers': {
        'Content-Type': 'application/json'
    }
});

if (res.status >= 400) {
    throw Error(f'Failed to post message to Slack: {res.status}: {res.body}');
}`,
	inputs_schema: [
		{
			key: "webhookUrl",
			type: "string",
			label: "Webhook URL",
			description:
				"An incoming webhook's URL, https://hooks.slack.com/services/…: make a Slack app in your workspace, turn on Incoming Webhooks, add a webhook to the channel and copy its URL (see https://api.slack.com/messaging/webhooks)",
			secret: true,
			required: true,
		},
		{
			key: "blocks",
			type: "json",
			label: "Blocks",
			description: "(see https://api.slack.com/block-kit/building)",
			default: [
				{
					text: {
						text: "*{person.name}* triggered event: '{event.event}'",
						type: "mrkdwn",
					},
					type: "section",
				},
			],
			secret: false,
			required: false,
		},
		{
			key: "text",
			type: "string",
			label: "Plain text message",
			description:
				"What a notification shows, and the message where blocks are not given or not shown",
			default: "*{person.name}* triggered event: '{event.event}'",
			secret: false,
			required: false,
		},
	],
};
