/**
 * PostHog's `template-discord` destination template
 * (`products/cdp/backend/templates/discord/template_discord.py` at `0899a94`, MIT),
 * as PostHog ships it: a message posted to a channel's incoming webhook.
 *
 * The webhook's URL is its credential, as every incoming webhook's is. PostHog
 * keeps it a plain input, and so does this: what a person reads of it — a
 * receipt, an alert's destinations — is cut to its host.
 */

import type { HogFunctionTemplate } from "../types.ts";

export const template: HogFunctionTemplate = {
	status: "stable",
	free: true,
	type: "destination",
	id: "template-discord",
	name: "Discord",
	description: "Sends a message to a discord channel",
	icon_url: "/static/services/discord.png",
	category: ["Customer Success"],
	code_language: "hog",
	code: `if (not match(inputs.webhookUrl, '^https://discord.com/api/webhooks/.*')) {
    throw Error('Invalid URL. The URL should match the format: https://discord.com/api/webhooks/...')
}

let allowedParse := [];
if (inputs.allowedMentions == 'roles_users') {
    allowedParse := ['roles', 'users'];
} else if (inputs.allowedMentions == 'everyone') {
    allowedParse := ['everyone', 'roles', 'users'];
}

let res := fetch(inputs.webhookUrl, {
    'body': {
        'content': inputs.content,
        'allowed_mentions': {
            'parse': allowedParse
        }
    },
    'method': 'POST',
    'headers': {
        'Content-Type': 'application/json'
    }
});

if (res.status >= 400) {
    throw Error(f'Failed to post message to Discord: {res.status}: {res.body}');
}`,
	inputs_schema: [
		{
			key: "webhookUrl",
			type: "string",
			label: "Webhook URL",
			description:
				"See this page on how to generate a Webhook URL: https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks",
			secret: false,
			required: true,
		},
		{
			key: "content",
			type: "string",
			label: "Content",
			description:
				"(see https://support.discord.com/hc/en-us/articles/210298617-Markdown-Text-101-Chat-Formatting-Bold-Italic-Underline)",
			default: "**{person.name}** triggered event: '{event.event}'",
			secret: false,
			required: true,
		},
		{
			key: "allowedMentions",
			type: "choice",
			label: "Allowed mentions",
			description:
				"Control which mentions in the message actually ping people. By default mentions are shown as text and nobody is pinged, which avoids accidental pings from event data. Enable roles and users to ping @roles and @users, or allow @everyone / @here too.",
			choices: [
				{ label: "None (mentions shown as text, nobody is pinged)", value: "none" },
				{ label: "Roles and users (@role and @user mentions ping)", value: "roles_users" },
				{
					label: "Everyone, roles and users (also allows @everyone and @here)",
					value: "everyone",
				},
			],
			default: "none",
			secret: false,
			required: true,
		},
	],
};
