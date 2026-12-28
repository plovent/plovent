/**
 * Error tracking's channels' requests and answers (API.md §5.22,
 * `errordestinations.ts`): Plovent's own, for the OpenAPI document and the
 * app's Alerts page. A request is read by `errordestinations.ts`: these say
 * what it takes.
 */

import * as v from "valibot";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

/** Error tracking's four events. */
export const ErrorEvent = v.picklist([
	"$error_tracking_issue_created",
	"$error_tracking_issue_reopened",
	"$error_tracking_issue_spiking",
	"$error_tracking_issue_threshold",
]);

const KINDS = [
	"slack",
	"discord",
	"teams",
	"email",
	"webhook",
	"coding_agent_webhook",
	"claude_code_routine",
	"devin_session",
	"cursor_agent",
] as const;

export const ErrorDestination = v.object({
	id: describe(v.string(), "Its oldest function's id: what a change, a deletion or a test names"),
	hog_function_ids: describe(
		v.array(v.string()),
		"Its functions: a message channel's one an event, any other's one",
	),
	name: v.string(),
	type: describe(
		v.picklist([...KINDS, "other"]),
		"Slack's, Discord's or Teams' incoming webhook, email, a webhook, a coding agent's preset, or `other`: a function made another way, its inputs changed through `/v0/hog_functions`",
	),
	template_id: v.nullable(v.string()),
	auto_create_pr: v.optional(v.boolean()),
	events: describe(v.array(ErrorEvent), "Which of the four it hears"),
	enabled: describe(v.boolean(), "Whether every one of its functions is on"),
	status: describe(
		v.picklist(["healthy", "degraded", "disabled", "off"]),
		"Its functions' worst: `degraded` or `disabled` where failures have throttled or stopped one, `off` where one is turned off",
	),
	webhook_url: v.optional(
		describe(
			v.string(),
			"Where it posts, cut to its scheme and host: the rest is its credential. A coding agent's service's host",
		),
	),
	email_addresses: v.optional(v.array(v.string())),
});

export const ErrorDestinationList = v.object({ destinations: v.array(ErrorDestination) });

const name = describe(
	v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
	"1 to 200 characters; a message channel's functions carry it with their event's kind",
);
const events = describe(
	v.pipe(v.array(ErrorEvent), v.minLength(1)),
	"Which of the four it hears: all four unless said, a coding agent's never `$error_tracking_issue_created` and its three unless said",
);
const webhookUrl = describe(
	v.string(),
	"Where a webhook, or a Slack, Discord or Teams channel's incoming webhook, posts: Slack's kept a secret",
);
const emailAddresses = describe(
	v.pipe(v.array(v.string()), v.minLength(1), v.maxLength(50)),
	"The project's own addresses an email channel sends to: 1 to 50",
);
const inputs = describe(
	v.record(v.string(), v.union([v.string(), v.boolean()])),
	"A coding agent's preset's inputs, by its template's keys: a token or a key kept a secret, and kept where a change leaves it out",
);

export const ErrorDestinationRequest = v.strictObject({
	type: v.picklist(KINDS),
	name: v.optional(name),
	events: v.optional(events),
	enabled: v.optional(v.boolean()),
	webhook_url: v.optional(webhookUrl),
	email_addresses: v.optional(emailAddresses),
	inputs: v.optional(inputs),
});

export const ErrorDestinationChange = v.strictObject({
	name: v.optional(name),
	events: v.optional(events),
	enabled: v.optional(v.boolean()),
	webhook_url: v.optional(webhookUrl),
	email_addresses: v.optional(emailAddresses),
	inputs: v.optional(inputs),
});

export const ErrorDestinationTest = v.object({
	hog_function_id: v.string(),
	event: ErrorEvent,
	status: describe(
		v.picklist(["success", "error", "skipped"]),
		"Whether it went: `error` with `errors` where its service refused it",
	),
	errors: v.array(v.string()),
});
