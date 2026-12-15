/**
 * The destination templates Plovent ships: PostHog's that need nothing but
 * `fetch` (and Clearbit, `postHogCapture`), as PostHog ships them, Discord's
 * and Microsoft Teams' incoming webhooks among them. Slack's own, to an
 * incoming webhook, in PostHog's Slack template's shape (`slack-webhook.ts`),
 * where PostHog's posts through its own OAuth app. PostHog's
 * email, sent through Cloudflare's Email Service to the destination's own
 * recipients (`email.ts`). And Plovent's own internal destinations for coding agents
 * (`agent-alerts.ts`): a webhook, and Claude Code routines, Devin and
 * Cursor, whose trigger APIs are documented. And Plovent's own experiment
 * exposure forwarding to Segment, Amplitude and Mixpanel
 * (`exposure-forwarding.ts`), each in the shape the tool's experiment
 * analysis reads. And Plovent's own conversions to ad platforms (Meta,
 * Google Ads, OpenAI, Microsoft Advertising), sent natively in batches
 * (`../conversions/`).
 */

import type { HogFunctionTemplate } from "../types.ts";
import { template as brevo } from "./brevo.ts";
import { template as claudeCodeRoutine } from "./claude-code-routine.ts";
import { template as clearbit } from "./clearbit.ts";
import { template as codingAgentWebhook } from "./coding-agent-webhook.ts";
import { template as cursorAgent } from "./cursor-agent.ts";
import { template as customerio } from "./customerio.ts";
import { template as devinSession } from "./devin-session.ts";
import { template as discord } from "./discord.ts";
import { template as email } from "./email.ts";
import { template as june } from "./june.ts";
import { template as klaviyoEvent } from "./klaviyo-event.ts";
import { template as klaviyoUser } from "./klaviyo-user.ts";
import { template as knock } from "./knock.ts";
import { template as kudositySms } from "./kudosity-sms.ts";
import { template as loops } from "./loops.ts";
import { template as loopsEvent } from "./loops-event.ts";
import { template as make } from "./make.ts";
import { template as microsoftTeams } from "./microsoft-teams.ts";
import { template as pagerduty } from "./pagerduty.ts";
import { template as slackWebhook } from "./slack-webhook.ts";
import { template as posthogReplicator } from "./posthog-replicator.ts";
import { template as webhook } from "./webhook.ts";
import { template as zapier } from "./zapier.ts";
import { template as segmentExposure } from "./segment-exposure.ts";
import { template as amplitudeExposure } from "./amplitude-exposure.ts";
import { template as mixpanelExposure } from "./mixpanel-exposure.ts";
import { CONVERSION_TEMPLATES } from "../conversions/templates.ts";

export const TEMPLATES: readonly HogFunctionTemplate[] = [
	webhook,
	zapier,
	make,
	posthogReplicator,
	brevo,
	customerio,
	june,
	klaviyoEvent,
	klaviyoUser,
	loops,
	loopsEvent,
	pagerduty,
	kudositySms,
	knock,
	clearbit,
	slackWebhook,
	discord,
	microsoftTeams,
	email,
	codingAgentWebhook,
	claudeCodeRoutine,
	devinSession,
	cursorAgent,
	segmentExposure,
	amplitudeExposure,
	mixpanelExposure,
	...CONVERSION_TEMPLATES,
];

const BY_ID = new Map(TEMPLATES.map((template) => [template.id, template]));

export function templateById(id: string): HogFunctionTemplate | undefined {
	return BY_ID.get(id);
}
