/**
 * What Plovent's internal events say to a person, in a chat channel or an
 * email: PostHog's `EventKindSpec` and the message builders its alert
 * destinations share (`products/alerts_platform/backend/facade/contracts.py`
 * and `products/alerts/backend/logic/destination_configs.py` at `0899a94`,
 * MIT): a header, lines, labelled details and links, written once and
 * rendered for each kind of destination — `teams_text` for Microsoft Teams
 * and, as PostHog's `DiscordDestination` does, for Discord; PostHog's
 * `slack_blocks` (at `91bf421`) for Slack, a header block, the lines and
 * details in a section, and the links as buttons; and for email, PostHog's
 * alert platform email (`delivery/email.py`), its headline the subject and
 * its details the body. Every string is a Hog template, rendered against the
 * event when it is sent.
 *
 * The notices: an insight alert firing,
 * PostHog's `insight-alert-firing` sub-template
 * (`frontend/src/scenes/hog-functions/sub-templates/sub-templates.ts`), and
 * its failure and auto-disable, which PostHog emails its owners
 * (`posthog/templates/email/alert_check_failed_to_evaluate.html`,
 * `alert_disabled.html`); and Plovent's own, a subscription's delivery,
 * a change request waiting for a person, after PostHog's approval email
 * (`posthog/templates/email/approval_requested.html`), a gap an agent
 * reported, and a live alert firing, resolving and stopping; and an error
 * tracking issue made, reopened and spiking, in PostHog's error tracking
 * sub-templates' words (`sub-templates.ts` at `91bf421`), and past its
 * threshold, Plovent's.
 *
 * Where it differs: PostHog's links point into its app, which Plovent does
 * not have, so a notice links only where Plovent serves a page — a change
 * request's approval page. Email is text, never HTML: what an event carries
 * is never markup in an inbox. Nor in a channel: Discord and Teams read a
 * message as Markdown, so each value their texts render is escaped
 * (`chatTemplate`), and a visitor's `[label](url)` is shown, not linked;
 * Slack reads `<…>` as a link or a mention, so each value its blocks render
 * has `&`, `<` and `>` as entities (`slackTemplate`), and its section is
 * `verbatim`, so a bare URL is not made a link either.
 *
 * A destination made from Slack's, Discord's, Teams' or email's template that hears
 * exactly one of these events, its message not given, starts with the
 * notice's, as PostHog's sub-templates fill a destination made in its app
 * (`noticeDefaults`).
 */

import { addressList } from "./email.ts";
import {
	AGENT_GAP_REPORTED,
	AGENT_TOOL_FAILED,
	AGENT_TOOL_RECOVERED,
	CHANGE_REQUEST_CREATED,
	ERROR_TRACKING_ISSUE_CREATED,
	ERROR_TRACKING_ISSUE_REOPENED,
	ERROR_TRACKING_ISSUE_SPIKING,
	ERROR_TRACKING_ISSUE_THRESHOLD,
	CHANGE_REQUEST_DECIDED,
	INSIGHT_ALERT_AUTO_DISABLED,
	INSIGHT_ALERT_ERRORED,
	INSIGHT_ALERT_FIRING,
	internalEventIds,
	LIVE_ALERT_ERRORED,
	LIVE_ALERT_FIRING,
	LIVE_ALERT_RESOLVED,
	FINDINGS_DIGEST,
	FORM_SUBMISSION,
	SUBSCRIPTION_DELIVERED,
} from "./internal.ts";
import { EMAIL_TEMPLATE_ID } from "./templates/email.ts";
import { SLACK_WEBHOOK_TEMPLATE_ID } from "./templates/slack-webhook.ts";

/** A link a notice ends with: `AlertDestinationAction`. */
export interface NoticeAction {
	url: string;
	label: string;
}

/** Everything one internal event says in a notification: PostHog's `EventKindSpec`, less its webhook body. */
export interface NoticeSpec {
	event_id: string;
	/** How a destination's name and description call it: firing, resolved, delivered. */
	display_kind: string;
	header: string;
	details: readonly (readonly [label: string, value: string])[];
	/** What its destinations' names start with, PostHog's `product_label`. */
	product_label: string;
	intro_lines?: readonly string[];
	actions?: readonly NoticeAction[];
	/** PostHog's sub-template's own Discord and Teams texts, where it writes them rather than `teams_text`'s. */
	discord?: string;
	teams?: string;
}

/** The message destinations, by the kind a request names: their templates. */
export const NOTICE_TEMPLATES = {
	slack: SLACK_WEBHOOK_TEMPLATE_ID,
	discord: "template-discord",
	teams: "template-microsoft-teams",
	email: EMAIL_TEMPLATE_ID,
} as const;

export type NoticeKind = keyof typeof NOTICE_TEMPLATES;

/** Where a notice goes: a chat channel's incoming webhook, or the project's own addresses. */
export type NoticeTarget =
	| { type: "slack" | "discord" | "teams"; webhook_url: string }
	| { type: "email"; email_addresses: readonly string[] };

/** PostHog's `teams_text`: the header in bold, the lines, the details, the links. */
export function teamsText(spec: NoticeSpec): string {
	const parts = [`**${spec.header}**`, ...(spec.intro_lines ?? [])];
	if (spec.details.length > 0) {
		parts.push(spec.details.map(([label, value]) => `**${label}:** ${value}`).join("\n\n"));
	}
	if (spec.actions?.length) {
		parts.push(spec.actions.map((action) => `[${action.label}](${action.url})`).join(" · "));
	}
	return parts.join("\n\n");
}

/** PostHog's `slack_body`: the lines, then each detail as `*label:* value`, a line each. */
export function slackBody(spec: NoticeSpec): string {
	const parts: string[] = [];
	if (spec.intro_lines?.length) parts.push(spec.intro_lines.join("\n"));
	if (spec.details.length > 0) {
		parts.push(spec.details.map(([label, value]) => `*${label}:* ${value}`).join("\n"));
	}
	return parts.join("\n\n");
}

/**
 * PostHog's `slack_blocks`: the header as plain text, which Slack reads as
 * no markup; the body in a section, its values escaped (`slackTemplate`) and
 * `verbatim`; and the links as buttons after a divider, where it has any.
 * PostHog's context block, empty for an alert, is left out: Slack refuses an
 * empty one.
 */
export function slackBlocks(spec: NoticeSpec): Record<string, unknown>[] {
	const body = slackBody(spec);
	return [
		{ type: "header", text: { type: "plain_text", text: spec.header } },
		...(body === ""
			? []
			: [{ type: "section", text: { type: "mrkdwn", text: slackTemplate(body), verbatim: true } }]),
		...(spec.actions?.length
			? [
					{ type: "divider" },
					{
						type: "actions",
						elements: spec.actions.map((action) => ({
							url: action.url,
							text: { text: action.label, type: "plain_text" },
							type: "button",
						})),
					},
				]
			: []),
	];
}

/** An email's body, as text: the headline, the lines, each detail on its own, the links. */
export function emailText(spec: NoticeSpec): string {
	const parts = [spec.header, ...(spec.intro_lines ?? [])];
	if (spec.details.length > 0) {
		parts.push(spec.details.map(([label, value]) => `${label}: ${value}`).join("\n"));
	}
	if (spec.actions?.length) {
		parts.push(spec.actions.map((action) => `${action.label}: ${action.url}`).join("\n"));
	}
	return parts.join("\n\n");
}

/** An email message for the addresses: the first to, the rest copied; the notice its subject and body. */
export function emailMessage(spec: NoticeSpec, addresses: readonly string[]) {
	const [to = "", ...rest] = addresses;
	return {
		to: { email: to, name: "" },
		...(rest.length > 0 ? { cc: rest.join(", ") } : {}),
		subject: spec.header,
		text: emailText(spec),
	};
}

/** A Hog string literal. */
const hogString = (text: string) => `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

/** What a chat channel's Markdown makes a link or a mention of, each escaped with a backslash; the backslash first. */
const CHAT_ESCAPED = ["\\", "[", "]", "<"] as const;

/**
 * A Hog expression's text as a chat channel shows it, not as it reads it.
 * Discord and Teams read a message as Markdown, and what an event carries is
 * whatever a visitor sent — a breakdown's value, an answer's rows, an error's
 * words — so `[approve here](https://evil.example)` would be a link in the
 * team's channel, and `<@id>` a mention. A backslash before `[`, `]`, `<`
 * and a backslash leaves each the character it is; a client that does not
 * read the escape shows it, and still makes no link of it.
 */
function chatText(expression: string): string {
	let text = `concat(${expression})`;
	for (const char of CHAT_ESCAPED) {
		text = `replaceAll(${text}, ${hogString(char)}, ${hogString(`\\${char}`)})`;
	}
	return text;
}

/**
 * A Hog expression's text as Slack shows it, not as it reads it: Slack's
 * mrkdwn makes a link or a mention of `<…>` (`<https://evil.example|approve
 * here>`, `<!channel>`), so `&`, `<` and `>` become entities, `&` first, as
 * Slack's formatting guide asks and PostHog's sub-templates escape.
 */
function slackText(expression: string): string {
	return `replaceAll(replaceAll(replaceAll(concat(${expression}), '&', '&amp;'), '<', '&lt;'), '>', '&gt;')`;
}

/**
 * A notice's text for a chat channel: each `{…}` it renders escaped
 * (`chatText`), the Markdown the notice itself writes left as it is.
 */
export function chatTemplate(template: string): string {
	return escapedTemplate(template, chatText);
}

/**
 * A notice's text for Slack's mrkdwn: each `{…}` it renders escaped
 * (`slackText`), the formatting the notice itself writes left as it is.
 */
export function slackTemplate(template: string): string {
	return escapedTemplate(template, slackText);
}

/** `template` with each `{…}` it renders passed through `escape`, the rest left as it is. */
function escapedTemplate(template: string, escape: (expression: string) => string): string {
	let out = "";
	for (let at = 0; at < template.length;) {
		if (template[at] !== "{") {
			out += template[at++];
			continue;
		}
		// To its closing brace: past any nested, and any inside a quoted string.
		let depth = 0;
		let quote = "";
		let end = at;
		for (; end < template.length; end++) {
			const char = template[end] as string;
			if (quote !== "") {
				if (char === "\\") end++;
				else if (char === quote) quote = "";
			} else if (char === "'") quote = char;
			else if (char === "{") depth++;
			else if (char === "}" && --depth === 0) break;
		}
		out += `{${escape(template.slice(at + 1, end))}}`;
		at = end + 1;
	}
	return out;
}

/** A destination's inputs for one notice: its message, and where it goes. */
export function noticeInputs(
	spec: NoticeSpec,
	target: NoticeTarget,
): Record<string, { value: unknown }> {
	if (target.type === "email")
		return { email: { value: emailMessage(spec, target.email_addresses) } };
	if (target.type === "slack") {
		return {
			webhookUrl: { value: target.webhook_url },
			blocks: { value: slackBlocks(spec) },
			text: { value: slackTemplate(spec.header) },
		};
	}
	if (target.type === "discord") {
		return {
			webhookUrl: { value: target.webhook_url },
			content: { value: chatTemplate(spec.discord ?? teamsText(spec)) },
		};
	}
	return {
		webhookUrl: { value: target.webhook_url },
		text: { value: chatTemplate(spec.teams ?? teamsText(spec)) },
	};
}

/** How a destination's name calls where it goes: never a URL, which is its credential, nor an address. */
export function noticeTargetName(target: NoticeTarget): string {
	if (target.type !== "email") {
		return target.type === "slack"
			? "Slack"
			: target.type === "discord"
				? "Discord"
				: "Microsoft Teams";
	}
	const count = target.email_addresses.length;
	return count === 1 ? "Email" : `Email (${count} recipients)`;
}

/** A function's name, at most 400 characters, as PostHog's `clip_hog_function_name` cuts it. */
export function clipFunctionName(name: string): string {
	const characters = Array.from(name);
	return characters.length <= 400 ? name : `${characters.slice(0, 399).join("")}…`;
}

/**
 * One `internal_destination` for one notice, `build_alert_destination_config`:
 * named "<product> — <name> (<kind>) → <where>", hearing the notice's event
 * where the filters' properties match.
 */
export function noticeFunction(
	spec: NoticeSpec,
	target: NoticeTarget,
	about: { name: string; properties: unknown[] },
) {
	const product = spec.product_label.charAt(0).toUpperCase() + spec.product_label.slice(1);
	return {
		type: "internal_destination" as const,
		enabled: true as const,
		filters: {
			source: "internal-events",
			events: [{ id: spec.event_id, type: "events" }],
			properties: about.properties,
		},
		name: clipFunctionName(
			`${product} — ${about.name} (${spec.display_kind}) → ${noticeTargetName(target)}`,
		),
		description: `Sends ${spec.display_kind} notifications for ${spec.product_label} "${about.name}".`,
		template_id: NOTICE_TEMPLATES[target.type],
		inputs: noticeInputs(spec, target),
	};
}

// ---------------------------------------------------------------------------
// The notices.

const INSIGHT_ALERT = "alert";

/**
 * An insight alert firing, PostHog's sub-template's words less its links;
 * and its check failing and its turning off, which PostHog emails its
 * owners, in its emails' words.
 */
export const INSIGHT_ALERT_NOTICES: readonly NoticeSpec[] = [
	{
		event_id: INSIGHT_ALERT_FIRING,
		display_kind: "firing",
		header:
			"Alert '{event.properties.alert_name}' firing for insight '{event.properties.insight_name}'",
		intro_lines: ["{event.properties.breaches}"],
		details: [["Project", "{project.name}"]],
		product_label: INSIGHT_ALERT,
		discord:
			"**Alert '{event.properties.alert_name}' firing** for insight '{event.properties.insight_name}'\n{event.properties.breaches}",
		teams:
			"**Alert '{event.properties.alert_name}' firing** for insight '{event.properties.insight_name}'\n\n{event.properties.breaches}",
	},
	{
		event_id: INSIGHT_ALERT_ERRORED,
		display_kind: "errored",
		header: "🟡 Alert '{event.properties.alert_name}' couldn't evaluate",
		intro_lines: [
			"Plovent could not evaluate this alert. This can happen when the insight or alert settings need attention, or when Plovent has a temporary problem.",
		],
		details: [
			["Insight", "{event.properties.insight_name}"],
			["Error", "{event.properties.error_message}"],
			[
				"Next try",
				"{notEmpty(event.properties.next_check_at) ? event.properties.next_check_at : 'at the next scheduled check'}",
			],
		],
		product_label: INSIGHT_ALERT,
	},
	{
		event_id: INSIGHT_ALERT_AUTO_DISABLED,
		display_kind: "auto-disabled",
		header: "⚠️ Alert '{event.properties.alert_name}' was automatically disabled",
		intro_lines: [
			"Its configuration is no longer valid. To resume monitoring, fix the issue below and enable the alert again.",
		],
		details: [
			["Insight", "{event.properties.insight_name}"],
			["Error", "{event.properties.error_message}"],
		],
		product_label: INSIGHT_ALERT,
	},
];

const LIVE_ALERT = "live alert";

/**
 * A live alert (API.md §5.29): its condition holding, with what it counted
 * or the new values it saw; its condition no longer holding; and its
 * stopping judging. Plovent's own words. Each says its counts are
 * provisional: counted as events are stored, before the table commits them.
 */
export const LIVE_ALERT_NOTICES: readonly NoticeSpec[] = [
	{
		event_id: LIVE_ALERT_FIRING,
		display_kind: "firing",
		header: "Live alert '{event.properties.alert_name}' firing",
		intro_lines: ["{event.properties.message}"],
		details: [
			["Event", "{event.properties.watched_event}"],
			["Condition", "{event.properties.condition}"],
			["Counted", "as events are stored, provisional"],
			["Project", "{project.name}"],
		],
		product_label: LIVE_ALERT,
	},
	{
		event_id: LIVE_ALERT_RESOLVED,
		display_kind: "resolved",
		header: "Live alert '{event.properties.alert_name}' resolved",
		intro_lines: ["{event.properties.message}"],
		details: [
			["Event", "{event.properties.watched_event}"],
			["Condition", "{event.properties.condition}"],
			["Project", "{project.name}"],
		],
		product_label: LIVE_ALERT,
	},
	{
		event_id: LIVE_ALERT_ERRORED,
		display_kind: "errored",
		header: "🟡 Live alert '{event.properties.alert_name}' stopped judging",
		intro_lines: ["Plovent stopped judging this live alert. Change it, or delete it."],
		details: [
			["Event", "{event.properties.watched_event}"],
			["Error", "{event.properties.error_message}"],
			["Project", "{project.name}"],
		],
		product_label: LIVE_ALERT,
	},
];

const ISSUE = "issue";

/** An issue's description, cut to 1,000 characters as PostHog's spiking sub-template cuts it. */
const ISSUE_DESCRIPTION = "{substring(concat(event.properties.description), 1, 1000)}";

/** A spike's count against its baseline, PostHog's sub-template's words. */
const SPIKE_COUNT =
	"{event.properties.current_bucket_value} ({event.properties.computed_baseline > 0 ? concat(round(event.properties.current_bucket_value / event.properties.computed_baseline), 'x over baseline') : 'no baseline yet'})";

/**
 * An error tracking issue made, reopened and spiking (API.md §5.22), in
 * PostHog's sub-templates' words less their links into its app; and past
 * its threshold, Plovent's own. The issue's name and description are what
 * the exception said, a visitor's text: escaped in every channel.
 */
export const ERROR_TRACKING_NOTICES: readonly NoticeSpec[] = [
	{
		event_id: ERROR_TRACKING_ISSUE_CREATED,
		display_kind: "created",
		header: "🔴 {event.properties.name} created",
		intro_lines: [ISSUE_DESCRIPTION],
		details: [
			["Status", "{event.properties.status}"],
			["Project", "{project.name}"],
		],
		product_label: ISSUE,
		discord: "**🔴 {event.properties.name} created:** {event.properties.description}",
		teams: "**🔴 {event.properties.name} created:** {event.properties.description}",
	},
	{
		event_id: ERROR_TRACKING_ISSUE_REOPENED,
		display_kind: "reopened",
		header: "🔄 {event.properties.name} reopened",
		intro_lines: [ISSUE_DESCRIPTION],
		details: [
			["Status", "{event.properties.status}"],
			["Project", "{project.name}"],
		],
		product_label: ISSUE,
		discord: "**🔄 {event.properties.name} reopened:** {event.properties.description}",
		teams: "**🔄 {event.properties.name} reopened:** {event.properties.description}",
	},
	{
		event_id: ERROR_TRACKING_ISSUE_SPIKING,
		display_kind: "spiking",
		header: "📈 Issue spiking: {event.properties.name}",
		intro_lines: [ISSUE_DESCRIPTION],
		details: [
			["Exceptions in last 5 minutes", SPIKE_COUNT],
			["Project", "{project.name}"],
		],
		product_label: ISSUE,
		discord: `**📈 Issue spiking**\n\n\`\`\`\n{event.properties.name}: ${ISSUE_DESCRIPTION}\n\`\`\`\n**Exceptions in last 5 minutes:** ${SPIKE_COUNT}\n**Project:** {project.name}`,
		teams: `**📈 Issue spiking: {event.properties.name}:** {event.properties.description}\n**Exceptions in last 5 minutes:** ${SPIKE_COUNT}`,
	},
	{
		event_id: ERROR_TRACKING_ISSUE_THRESHOLD,
		display_kind: "past its threshold",
		header: "⚠️ {event.properties.name} past its threshold",
		intro_lines: [ISSUE_DESCRIPTION],
		details: [
			[
				"Occurrences",
				"{event.properties.occurrences}, from {event.properties.visitors} visitors, within {event.properties.window_minutes} minutes",
			],
			["Project", "{project.name}"],
		],
		product_label: ISSUE,
	},
];

/**
 * A subscription delivered: its title and schedule, and each insight in
 * order — its answer as JSON, or why it has none. PostHog sends an image of
 * each; its text summary of an answer (`build_results_summary`) is not
 * ported, so this is the data as asked.
 */
export const SUBSCRIPTION_NOTICE: NoticeSpec = {
	event_id: SUBSCRIPTION_DELIVERED,
	display_kind: "delivered",
	header: "{event.properties.subscription_title}",
	intro_lines: [
		"{event.properties.summary}, from {event.properties.project_name}. Next: {notEmpty(event.properties.next_delivery_date) ? event.properties.next_delivery_date : 'none scheduled'}.",
		"{arrayStringConcat(arrayMap(insight -> concat(empty(insight.name) ? 'An insight' : insight.name, ':\\n', notEmpty(insight.error) ? concat('Error: ', jsonStringify(insight.error)) : (notEmpty(insight.omitted) ? 'Left out: its answer was too large to send.' : jsonStringify(insight.answer, 2))), event.properties.insights), '\\n\\n')}",
	],
	details: [],
	product_label: "subscription",
};

/**
 * The week's findings digest (API.md §5.58): its prose, the model's or
 * Plovent's templates (never a number a model wrote), and where to read
 * the findings whole. Sent where an email destination hears it.
 */
export const FINDINGS_NOTICE: NoticeSpec = {
	event_id: FINDINGS_DIGEST,
	display_kind: "digest",
	header: "This week's findings in {project.name}",
	intro_lines: [
		"{event.properties.prose}",
		"{event.properties.findings_count} finding(s) of {event.properties.tested} tested, the last week against the same weekdays of the {event.properties.baseline_weeks} weeks before.",
	],
	details: [
		["Window", "{event.properties.window_from} to {event.properties.window_to}"],
		[
			"Read it whole",
			"{concat('GET /v0/findings/', event.properties.digest_id)}, or the findings tool",
		],
	],
	product_label: "findings digest",
};

/**
 * A change request waiting for a person (API.md §5.45): who asks, what, why
 * it was refused, and where to decide it. PostHog's approval email, its
 * words, with the request's details.
 */
export const CHANGE_REQUEST_NOTICE: NoticeSpec = {
	event_id: CHANGE_REQUEST_CREATED,
	display_kind: "waiting",
	header: "{event.properties.requested_by} needs your sign-off",
	intro_lines: [
		"{event.properties.requested_by} wants to make a change in {project.name} and needs your approval before it goes live.",
	],
	details: [
		["Change", "{event.properties.operation} on {event.properties.item_key}"],
		["Refused because", "{event.properties.refused_detail}"],
		["Reason given", "{notEmpty(event.properties.reason) ? event.properties.reason : 'none'}"],
		["Checks", "{notEmpty(event.properties.checks) ? event.properties.checks : 'none run'}"],
		[
			"Preview",
			"{notEmpty(event.properties.preview_url) ? event.properties.preview_url : 'none made'}",
		],
		["Expires", "{event.properties.expires_at}"],
		[
			"Review changes",
			"{notEmpty(event.properties.approve_url) ? event.properties.approve_url : concat('POST /v0/approvals/', toString(event.properties.request_id), '/approve or /deny')}",
		],
	],
	product_label: "change request",
};

/**
 * A change request decided (API.md §5.45): approved and made, approved and
 * not made, or denied, by whom, and what they said. Plovent's own.
 */
export const CHANGE_REQUEST_DECIDED_NOTICE: NoticeSpec = {
	event_id: CHANGE_REQUEST_DECIDED,
	display_kind: "decided",
	header:
		"{event.properties.decided_by} {event.properties.decision == 'denied' ? 'denied' : 'approved'} a change by {event.properties.requested_by}",
	intro_lines: [
		"{event.properties.decision == 'applied' ? concat('Made in ', project.name, '.') : (event.properties.decision == 'denied' ? concat('Nothing changed in ', project.name, '.') : concat('Approved, and not made in ', project.name, ': ', event.properties.outcome))}",
	],
	details: [
		["Change", "{event.properties.operation} on {event.properties.item_key}"],
		["Decision", "{event.properties.decision}"],
		["Note", "{notEmpty(event.properties.note) ? event.properties.note : 'none'}"],
		["Request", "{concat('GET /v0/approvals/', toString(event.properties.request_id))}"],
	],
	product_label: "change request",
};

/**
 * A gap an agent reported (API.md §5.48): what it was doing, what it tried
 * and what went wrong, in its words, and who reported it. What an agent
 * writes is data to a person, never markup: Discord's and Teams' texts quote
 * it as sent.
 */
export const AGENT_GAP_NOTICE: NoticeSpec = {
	event_id: AGENT_GAP_REPORTED,
	display_kind: "reported",
	header: "An agent hit a gap in {project.name}: {event.properties.kind}",
	details: [
		["Trying to", "{event.properties.goal}"],
		["Tried", "{event.properties.tried}"],
		["What went wrong", "{event.properties.problem}"],
		["Tool", "{notEmpty(event.properties.tool) ? event.properties.tool : 'none named'}"],
		["Error", "{notEmpty(event.properties.error) ? event.properties.error : 'none given'}"],
		[
			"Reported by",
			"{event.properties.reported_by} ({event.properties.template}, via {event.properties.via}{notEmpty(event.properties.client) ? concat(', ', event.properties.client) : ''})",
		],
		["Every gap", "GET /v0/agent_gaps, or the agent_gaps tool"],
	],
	product_label: "agent gap",
};

/**
 * A tool agents call started failing (API.md §5.48): which, how, and whose
 * call it was, after PostHog's "A tool call failed" sub-template, whose
 * words say the tool, the server and the client. Told once a tool, then
 * again after 30 minutes.
 */
export const AGENT_TOOL_FAILED_NOTICE: NoticeSpec = {
	event_id: AGENT_TOOL_FAILED,
	display_kind: "failing",
	header: "{event.properties.tool} failed in {project.name}",
	details: [
		[
			"Error",
			"{event.properties.code}{notEmpty(event.properties.status) ? concat(' (', toString(event.properties.status), ')') : ''}",
		],
		[
			"Called by",
			"{event.properties.credential} ({event.properties.template}, via {event.properties.via}{notEmpty(event.properties.client) ? concat(', ', event.properties.client) : ''})",
		],
		["At", "{event.properties.failed_at}"],
		["Told again", "after 30 minutes, where it still fails"],
		[
			"Every call",
			"{concat('GET /v0/agent_calls?outcome=error&tool=', event.properties.tool)}, or the agent_calls tool",
		],
	],
	product_label: "failing tool",
};

/**
 * A tool told failing answered again (API.md §5.48): which, the call that
 * answered and whose it was, and since when it had been failing. Told once
 * for each failure told.
 */
export const AGENT_TOOL_RECOVERED_NOTICE: NoticeSpec = {
	event_id: AGENT_TOOL_RECOVERED,
	display_kind: "recovered",
	header: "{event.properties.tool} answers again in {project.name}",
	details: [
		["Failing since", "{event.properties.failing_since}"],
		["Answered at", "{event.properties.recovered_at}"],
		[
			"Called by",
			"{event.properties.credential} ({event.properties.template}, via {event.properties.via}{notEmpty(event.properties.client) ? concat(', ', event.properties.client) : ''})",
		],
		[
			"Every call",
			"{concat('GET /v0/agent_calls?tool=', event.properties.tool)}, or the agent_calls tool",
		],
	],
	product_label: "failing tool",
};

/**
 * A form submitted on the project's site (API.md §5.65): its fields as text,
 * one `name: value` a line, which only a destination the forms API made
 * hears (`FORM_SUBMISSION` is reserved), and where it was sent from. Spam is
 * never told.
 */
export const FORM_SUBMISSION_NOTICE: NoticeSpec = {
	event_id: FORM_SUBMISSION,
	display_kind: "submission",
	header: "New submission to {event.properties.form_name}",
	intro_lines: ["{event.properties.fields_text}"],
	details: [
		["Form", "{event.properties.form_id}"],
		["Sent by", "{event.properties.submitted_by}"],
		["Page", "{event.properties.page_url}"],
		["Submission", "{event.properties.submission_id}"],
	],
	product_label: "form",
};

const NOTICES: ReadonlyMap<string, NoticeSpec> = new Map(
	[
		...INSIGHT_ALERT_NOTICES,
		...LIVE_ALERT_NOTICES,
		...ERROR_TRACKING_NOTICES,
		SUBSCRIPTION_NOTICE,
		FINDINGS_NOTICE,
		CHANGE_REQUEST_NOTICE,
		CHANGE_REQUEST_DECIDED_NOTICE,
		AGENT_GAP_NOTICE,
		AGENT_TOOL_FAILED_NOTICE,
		AGENT_TOOL_RECOVERED_NOTICE,
		FORM_SUBMISSION_NOTICE,
	].map((spec) => [spec.event_id, spec]),
);

/** The notice for an internal event, where it has one. */
export const noticeFor = (event: string): NoticeSpec | undefined => NOTICES.get(event);

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const blank = (value: unknown) =>
	value === undefined ||
	value === null ||
	value === "" ||
	(Array.isArray(value) && value.length === 0);

/**
 * A new destination's inputs with a notice's message where it gives none:
 * one made from Slack's, Discord's, Teams' or email's template whose filters name
 * exactly one internal event with a notice. Its recipients and webhook are
 * the request's alone.
 */
export function noticeDefaults(templateId: string, filters: unknown, inputs: unknown): unknown {
	const kind = (Object.keys(NOTICE_TEMPLATES) as NoticeKind[]).find(
		(one) => NOTICE_TEMPLATES[one] === templateId,
	);
	const events = internalEventIds(filters);
	if (!kind || !events || events.length !== 1 || !isObject(inputs)) return inputs;
	const spec = noticeFor(events[0] as string);
	if (!spec) return inputs;
	const filled: Record<string, unknown> = { ...inputs };
	const given = (key: string) =>
		isObject(inputs[key]) ? (inputs[key] as { value?: unknown }).value : undefined;
	if (kind === "email") {
		const value = given("email");
		if (!isObject(value)) return inputs;
		const message = emailMessage(spec, []);
		filled.email = {
			...(inputs.email as object),
			value: {
				...value,
				subject: blank(value.subject) ? message.subject : value.subject,
				text: blank(value.text) && blank(value.html) ? message.text : value.text,
			},
		};
		return filled;
	}
	const keys = kind === "slack" ? ["blocks", "text"] : [kind === "discord" ? "content" : "text"];
	const notice = noticeInputs(spec, { type: kind, webhook_url: "" });
	for (const key of keys) {
		if (blank(given(key))) filled[key] = { value: notice[key]?.value };
	}
	return filled;
}

/** An email destination's recipients, as a read of it shows them: to, then cc, in order. */
export function emailAddressesOf(value: unknown): string[] {
	if (!isObject(value)) return [];
	const to = isObject(value.to) && typeof value.to.email === "string" ? [value.to.email] : [];
	return [...to, ...addressList(value.cc)].map((address) => address.trim()).filter(Boolean);
}
