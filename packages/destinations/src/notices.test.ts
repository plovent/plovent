/**
 * The notices, saved as a destination saves them and rendered against
 * their events: Slack's blocks, Discord's content, Teams' card text and an
 * email's subject and body; and a destination made from a chat or email template hearing one
 * notice's event starting with its message.
 */

import { describe, expect, it } from "vitest";
import { executeStep } from "./executor.ts";
import { internalEventGlobals } from "./internal.ts";
import {
	AGENT_GAP_NOTICE,
	AGENT_TOOL_FAILED_NOTICE,
	AGENT_TOOL_RECOVERED_NOTICE,
	CHANGE_REQUEST_NOTICE,
	chatTemplate,
	ERROR_TRACKING_NOTICES,
	INSIGHT_ALERT_NOTICES,
	LIVE_ALERT_NOTICES,
	noticeDefaults,
	noticeFunction,
	type NoticeSpec,
	type NoticeTarget,
	slackTemplate,
	SUBSCRIPTION_NOTICE,
	teamsText,
} from "./notices.ts";
import { templateById } from "./templates/index.ts";
import type { InvocationResult, RunnableFunction } from "./types.ts";
import { compileDestinationCode, validateInputs } from "./validation.ts";

const PROJECT = { id: "p1", name: "Shop", siteUrl: "https://plovent.example.com" };

const TARGETS: NoticeTarget[] = [
	{ type: "discord", webhook_url: "https://discord.com/api/webhooks/1/abc" },
	{
		type: "teams",
		webhook_url: "https://tenant.webhook.office.com/webhookb2/a/IncomingWebhook/b/c",
	},
	{ type: "email", email_addresses: ["oncall@example.com", "lead@example.com"] },
	{ type: "slack", webhook_url: "https://hooks.slack.com/services/T0/B0/abc" },
];

const SLACK = TARGETS[3] as NoticeTarget;

/** What a Slack run posted: its body as JSON. */
function posted(result: InvocationResult): {
	text: string;
	blocks: { type: string; text?: { type: string; text: string; verbatim?: boolean } }[];
} {
	expect(result.error).toBeUndefined();
	return JSON.parse(result.invocation.fetch?.body ?? "{}");
}

/** A notice made into a destination, saved, and run on its event up to its send. */
function rendered(
	spec: NoticeSpec,
	target: NoticeTarget,
	properties: Record<string, unknown>,
): InvocationResult {
	const made = noticeFunction(spec, target, {
		name: "Checkout errors",
		properties: [{ key: "alert_id", value: "a1", operator: "exact", type: "event" }],
	});
	const template = templateById(made.template_id);
	if (!template) throw new Error("no template");
	const inputs = validateInputs(template.inputs_schema, made.inputs);
	const fn: RunnableFunction = {
		id: "f1",
		project_id: PROJECT.id,
		name: made.name,
		type: "internal_destination",
		template_id: template.id,
		bytecode: compileDestinationCode(template.code, template.code),
		inputs_schema: template.inputs_schema,
		inputs,
		encrypted_inputs: {},
		filters: null,
		mappings: null,
		masking: null,
	};
	const globals = internalEventGlobals(
		PROJECT,
		{ event: spec.event_id, properties },
		Date.UTC(2026, 9, 21),
		() => "u1",
	);
	return executeStep(
		fn,
		{ id: "i1", project_id: PROJECT.id, function_id: fn.id, globals, timings: [], attempts: 0 },
		{ uuid: () => "u2" },
	);
}

/** What a run sent: Discord's content, Teams' text, or an email's subject and body. */
function said(result: InvocationResult): string {
	expect(result.error).toBeUndefined();
	if (result.invocation.email) {
		return `${result.invocation.email.subject}\n---\n${result.invocation.email.text}`;
	}
	const body = JSON.parse(result.invocation.fetch?.body ?? "{}");
	if (body.blocks) {
		// As Slack shows it: its entities read back.
		return [body.text, ...body.blocks.map((block: { text?: { text: string } }) => block.text?.text)]
			.filter(Boolean)
			.join("\n")
			.replaceAll("&lt;", "<")
			.replaceAll("&gt;", ">")
			.replaceAll("&amp;", "&");
	}
	return body.content ?? body.attachments[0].content.body[0].text;
}

describe("notices", () => {
	it("make a destination named for what it hears, never for its URL or addresses", () => {
		const made = noticeFunction(
			INSIGHT_ALERT_NOTICES[0] as NoticeSpec,
			TARGETS[2] as NoticeTarget,
			{
				name: "Signups",
				properties: [],
			},
		);
		expect(made).toMatchObject({
			type: "internal_destination",
			template_id: "template-email",
			name: "Alert — Signups (firing) → Email (2 recipients)",
			description: 'Sends firing notifications for alert "Signups".',
			filters: {
				source: "internal-events",
				events: [{ id: "$insight_alert_firing", type: "events" }],
			},
			inputs: {
				email: {
					value: {
						to: { email: "oncall@example.com", name: "" },
						cc: "lead@example.com",
						subject:
							"Alert '{event.properties.alert_name}' firing for insight '{event.properties.insight_name}'",
					},
				},
			},
		});
	});

	it("is PostHog's teams_text for Teams and Discord", () => {
		expect(teamsText(INSIGHT_ALERT_NOTICES[1] as NoticeSpec)).toMatch(
			/^\*\*🟡 Alert '\{event\.properties\.alert_name\}' couldn't evaluate\*\*\n\n/,
		);
	});

	it.each(TARGETS)("renders an insight alert firing to $type", (target) => {
		const text = said(
			rendered(INSIGHT_ALERT_NOTICES[0] as NoticeSpec, target, {
				alert_id: "a1",
				alert_name: "Signups",
				insight_name: "Daily signups",
				breaches: "The insight value (12) is less than lower threshold (50)",
			}),
		);
		expect(text).toContain("Alert 'Signups' firing");
		expect(text).toContain("for insight 'Daily signups'");
		expect(text).toContain("The insight value (12) is less than lower threshold (50)");
	});

	it.each([TARGETS[0], TARGETS[1]] as NoticeTarget[])(
		"shows a visitor's value in $type's channel as text, never as a link or a mention",
		(target) => {
			// A breakdown's value is whatever a visitor's event carried.
			const breaches =
				"The insight value for [approve here](https://evil.example) <@123> \\[x] (7) is more than upper threshold (5)";
			const text = said(
				rendered(INSIGHT_ALERT_NOTICES[0] as NoticeSpec, target, {
					alert_id: "a1",
					alert_name: "Signups",
					insight_name: "[Daily](https://evil.example/2)",
					breaches,
				}),
			);
			// Every bracket and mention opener it carried is escaped, so none pairs into a link.
			expect(text).toContain(
				"\\[approve here\\](https://evil.example) \\<@123> \\\\\\[x\\] (7) is more than upper threshold (5)",
			);
			expect(text).toContain("for insight '\\[Daily\\](https://evil.example/2)'");
			expect(text).not.toMatch(/(?<!\\)\[[^\]]*\]\(/);
			expect(text).not.toMatch(/(?<!\\)<@/);
			// The notice's own Markdown is still its own.
			expect(text).toContain("**Alert 'Signups' firing**");
		},
	);

	it("leaves an email's text as it was: nothing reads it as Markdown", () => {
		const text = said(
			rendered(INSIGHT_ALERT_NOTICES[0] as NoticeSpec, TARGETS[2] as NoticeTarget, {
				alert_id: "a1",
				alert_name: "Signups",
				insight_name: "Daily signups",
				breaches: "The value for [a](b) is high",
			}),
		);
		expect(text).toContain("The value for [a](b) is high");
	});

	it("escapes each rendered value of a chat text, whatever its expression holds", () => {
		expect(chatTemplate("**{a.b}** is '{notEmpty(x) ? x : '}{'}'")).toBe(
			"**{replaceAll(replaceAll(replaceAll(replaceAll(concat(a.b), '\\\\', '\\\\\\\\'), '[', '\\\\['), ']', '\\\\]'), '<', '\\\\<')}** is " +
				"'{replaceAll(replaceAll(replaceAll(replaceAll(concat(notEmpty(x) ? x : '}{'), '\\\\', '\\\\\\\\'), '[', '\\\\['), ']', '\\\\]'), '<', '\\\\<')}'",
		);
	});

	it("is PostHog's slack_blocks for Slack: a plain header, the rest in a verbatim section", () => {
		const body = posted(
			rendered(LIVE_ALERT_NOTICES[0] as NoticeSpec, SLACK, {
				alert_id: "a1",
				alert_name: "Sign-ups",
				watched_event: "signup",
				condition: "10 or more events in 5 minutes",
				message: "12 sign-ups in the last 5 minutes",
			}),
		);
		expect(body).toEqual({
			text: "Live alert 'Sign-ups' firing",
			blocks: [
				{ type: "header", text: { type: "plain_text", text: "Live alert 'Sign-ups' firing" } },
				{
					type: "section",
					text: {
						type: "mrkdwn",
						text: "12 sign-ups in the last 5 minutes\n\n*Event:* signup\n*Condition:* 10 or more events in 5 minutes\n*Counted:* as events are stored, provisional\n*Project:* Shop",
						verbatim: true,
					},
				},
			],
		});
	});

	it("shows a visitor's value in Slack as text, never as a link or a mention", () => {
		const body = posted(
			rendered(INSIGHT_ALERT_NOTICES[0] as NoticeSpec, SLACK, {
				alert_id: "a1",
				alert_name: "Signups",
				insight_name: "<https://evil.example|Daily> & co",
				breaches: "The value for <!channel> <@U123> is high",
			}),
		);
		const section = body.blocks[1]?.text?.text ?? "";
		expect(section).toContain("The value for &lt;!channel&gt; &lt;@U123&gt; is high");
		expect(section).not.toMatch(/<[!@h]/);
		expect(body.text).toContain("&lt;https://evil.example|Daily&gt; &amp; co");
		// The header is plain text, which Slack reads as no markup: shown as it was sent.
		expect(body.blocks[0]?.text).toEqual({
			type: "plain_text",
			text: "Alert 'Signups' firing for insight '<https://evil.example|Daily> & co'",
		});
		expect(slackTemplate("*{a}*")).toBe(
			"*{replaceAll(replaceAll(replaceAll(concat(a), '&', '&amp;'), '<', '&lt;'), '>', '&gt;')}*",
		);
	});

	it.each(TARGETS)("renders an error tracking issue spiking to $type", (target) => {
		const text = said(
			rendered(
				ERROR_TRACKING_NOTICES.find(
					(spec) => spec.event_id === "$error_tracking_issue_spiking",
				) as NoticeSpec,
				target,
				{
					name: "TypeError",
					description: "x is undefined",
					current_bucket_value: 600,
					computed_baseline: 50,
				},
			),
		);
		expect(text).toContain("TypeError");
		expect(text).toContain("x is undefined");
		expect(text).toContain("600 (12x over baseline)");
	});

	it.each(ERROR_TRACKING_NOTICES.map((spec) => [spec.event_id, spec] as const))(
		"renders %s to Slack with the issue's name and words",
		(_event, spec) => {
			const body = posted(
				rendered(spec, SLACK, {
					name: "RangeError",
					description: "Invalid array length",
					status: "active",
					occurrences: 5,
					visitors: 3,
					window_minutes: 60,
					current_bucket_value: 600,
					computed_baseline: 0,
				}),
			);
			expect(body.blocks[0]?.text?.text).toContain("RangeError");
			expect(body.blocks[1]?.text?.text).toContain("Invalid array length");
		},
	);

	it("renders an insight alert's failure with when it is tried next, or not", () => {
		const errored = INSIGHT_ALERT_NOTICES[1] as NoticeSpec;
		const email = TARGETS[2] as NoticeTarget;
		const base = { alert_name: "Signups", insight_name: "Daily", error_message: "boom" };
		expect(said(rendered(errored, email, { ...base, next_check_at: null }))).toContain(
			"Next try: at the next scheduled check",
		);
		expect(
			said(rendered(errored, email, { ...base, next_check_at: "2026-10-21T10:00:00+00:00" })),
		).toContain("Next try: 2026-10-21T10:00:00+00:00");
	});

	it("renders a subscription's insights, each answered, failed or left out", () => {
		const text = said(
			rendered(SUBSCRIPTION_NOTICE, TARGETS[2] as NoticeTarget, {
				subscription_id: 12,
				subscription_title: "Weekly KPIs",
				summary: "sent every week on Monday",
				project_name: "Shop",
				next_delivery_date: null,
				insights: [
					{ name: "Signups", answer: { results: [{ count: 3 }] } },
					{ name: "Revenue", error: { code: "over_budget", detail: "too costly" } },
					{ name: "", omitted: "too_large" },
				],
			}),
		);
		expect(text).toBe(
			[
				"Weekly KPIs",
				"---",
				"Weekly KPIs",
				"",
				"sent every week on Monday, from Shop. Next: none scheduled.",
				"",
				`Signups:\n${JSON.stringify({ results: [{ count: 3 }] }, null, 2)}`,
				"",
				'Revenue:\nError: {"code":"over_budget","detail":"too costly"}',
				"",
				"An insight:\nLeft out: its answer was too large to send.",
			].join("\n"),
		);
	});

	it.each(TARGETS)("renders a change request waiting to $type", (target) => {
		const text = said(
			rendered(CHANGE_REQUEST_NOTICE, target, {
				request_id: 7,
				requested_by: "deploy-agent",
				project_name: "Shop",
				operation: "updateFlag",
				item_key: "new-checkout",
				refused_detail: "Past the 50% ceiling.",
				reason: "",
				expires_at: "2026-10-22T10:00:00.000Z",
				approve_url: "",
			}),
		);
		expect(text).toContain("deploy-agent needs your sign-off");
		expect(text).toContain("updateFlag on new-checkout");
		expect(text).toContain("none");
		expect(text).toContain("POST /v0/approvals/7/approve or /deny");
	});

	it.each(TARGETS)("renders a gap an agent reported to $type", (target) => {
		const text = said(
			rendered(AGENT_GAP_NOTICE, target, {
				gap_id: 3,
				kind: "missing_tool",
				goal: "Compare signups by plan",
				tried: "trend broken down by plan",
				problem: "No tool reads Stripe plans",
				tool: "",
				error: "",
				credential: "tok_1",
				reported_by: "laptop agent",
				template: "agent",
				via: "mcp",
				client: "claude-code 2.1.0",
				reported_at: "2026-10-21T12:00:00.000Z",
			}),
		);
		expect(text).toContain("An agent hit a gap in Shop: missing_tool");
		expect(text).toContain("Compare signups by plan");
		expect(text).toContain("No tool reads Stripe plans");
		expect(text).toContain("none named");
		expect(text).toContain("laptop agent (agent, via mcp, claude-code 2.1.0)");
	});

	it.each(TARGETS)("renders a failing tool to $type", (target) => {
		const failed = (properties: Record<string, unknown>) =>
			said(
				rendered(AGENT_TOOL_FAILED_NOTICE, target, {
					tool: "trend",
					via: "mcp",
					code: "engine_failed",
					status: 502,
					credential: "tok_1",
					template: "agent",
					client: "claude-code",
					failed_at: "2026-10-21T12:00:00.000Z",
					...properties,
				}),
			);
		const text = failed({});
		expect(text).toContain("trend failed in Shop");
		expect(text).toContain("engine_failed (502)");
		expect(text).toContain("tok_1 (agent, via mcp, claude-code)");
		expect(text).toContain("after 30 minutes");
		expect(text).toContain("GET /v0/agent_calls?outcome=error&tool=trend");
		// A REST request's: no client, and an error with no status.
		const rest = failed({ tool: "query", via: "api", client: "", status: "", code: "internal" });
		expect(rest).toContain("query failed in Shop");
		expect(rest).toContain("tok_1 (agent, via api)");
		expect(rest).not.toContain("internal (");
	});

	it.each(TARGETS)("renders a tool that answers again to $type", (target) => {
		const text = said(
			rendered(AGENT_TOOL_RECOVERED_NOTICE, target, {
				tool: "query",
				via: "api",
				status: 200,
				credential: "tok_1",
				template: "agent",
				client: "",
				failing_since: "2026-10-21T11:40:00.000Z",
				recovered_at: "2026-10-21T12:00:00.000Z",
			}),
		);
		expect(text).toContain("query answers again in Shop");
		expect(text).toContain("2026-10-21T11:40:00.000Z");
		expect(text).toContain("2026-10-21T12:00:00.000Z");
		expect(text).toContain("tok_1 (agent, via api)");
		expect(text).toContain("GET /v0/agent_calls?tool=query");
	});
});

describe("a destination hearing one notice's event", () => {
	const filters = (event: string) => ({
		source: "internal-events",
		events: [{ id: event, type: "events" }],
	});

	it("starts with its message where the request gives none", () => {
		expect(
			noticeDefaults("template-discord", filters("$subscription_delivered"), {
				webhookUrl: { value: "https://discord.com/api/webhooks/1/a" },
			}),
		).toMatchObject({ content: { value: expect.stringContaining("subscription_title") } });

		const slack = noticeDefaults(
			"template-slack-webhook",
			filters("$error_tracking_issue_created"),
			{
				webhookUrl: { value: "https://hooks.slack.com/services/T0/B0/abc" },
				blocks: { value: [] },
			},
		) as Record<string, { value: unknown }>;
		expect(slack.blocks?.value).toEqual([
			{ type: "header", text: { type: "plain_text", text: "🔴 {event.properties.name} created" } },
			expect.objectContaining({ type: "section" }),
		]);
		expect(slack.text?.value).toEqual(expect.stringContaining("created"));

		const email = noticeDefaults("template-email", filters("$change_request_created"), {
			email: { value: { to: { email: "a@example.com" } } },
		}) as { email: { value: Record<string, unknown> } };
		expect(email.email.value).toMatchObject({
			to: { email: "a@example.com" },
			subject: "{event.properties.requested_by} needs your sign-off",
			text: expect.stringContaining("needs your approval"),
		});
	});

	it("keeps what the request gives, and leaves other events and templates alone", () => {
		const given = { text: { value: "Mine" } };
		expect(
			noticeDefaults("template-microsoft-teams", filters("$insight_alert_firing"), given),
		).toEqual(given);
		expect(noticeDefaults("template-webhook", filters("$insight_alert_firing"), {})).toEqual({});
		expect(noticeDefaults("template-discord", filters("$pageview"), {})).toEqual({});
		expect(
			noticeDefaults(
				"template-discord",
				{
					source: "internal-events",
					events: [{ id: "$insight_alert_firing" }, { id: "$insight_alert_errored" }],
				},
				{},
			),
		).toEqual({});
	});
});
