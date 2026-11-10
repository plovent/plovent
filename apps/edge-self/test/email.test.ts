/**
 * Email destinations through the Email Service binding in workerd
 * (miniflare's `send_email`, which checks a message as the binding does and
 * keeps it): `EMAIL_FROM` read, email off without the binding or a sender,
 * and a destination's run sending its message through the binding — an
 * insight alert's notice to the destination's own recipients — or failing, saying
 * so, where the binding refuses a recipient.
 */

import {
	compileDestinationCode,
	type EmailSender,
	type Invocation,
	internalEventGlobals,
	INSIGHT_ALERT_NOTICES,
	type NoticeSpec,
	noticeFunction,
	type RunnableFunction,
	runInvocation,
	templateById,
	validateInputs,
} from "@plovent/destinations";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { emailSenderOf, senderOf } from "../src/email.ts";

const FIRING = INSIGHT_ALERT_NOTICES[0] as NoticeSpec;

/** An insight alert's email destination, saved as the API saves it. */
function destination(addresses: string[]): RunnableFunction {
	const made = noticeFunction(
		FIRING,
		{ type: "email", email_addresses: addresses },
		{ name: "Signups", properties: [] },
	);
	const template = templateById(made.template_id);
	if (!template) throw new Error("no email template");
	return {
		id: "f1",
		project_id: "p1",
		name: made.name,
		type: "internal_destination",
		template_id: template.id,
		bytecode: compileDestinationCode(template.code, template.code),
		inputs_schema: template.inputs_schema,
		inputs: validateInputs(template.inputs_schema, made.inputs),
		encrypted_inputs: {},
		filters: null,
		mappings: null,
		masking: null,
	};
}

/** The alert firing, as the internal event reaches a destination. */
function firing(): Invocation {
	const globals = internalEventGlobals(
		{ id: "p1", name: "Shop", siteUrl: "https://plovent.example.com" },
		{
			event: FIRING.event_id,
			properties: {
				alert_name: "Signups",
				insight_name: "Daily signups",
				breaches: "The insight value (12) is less than lower threshold (50)",
			},
		},
		Date.UTC(2026, 9, 21),
		() => "u1",
	);
	return { id: "i1", project_id: "p1", function_id: "f1", globals, timings: [], attempts: 0 };
}

const run = (fn: RunnableFunction, email: EmailSender | undefined) =>
	runInvocation(fn, firing(), {
		fetch: async () => new Response(),
		...(email ? { email } : {}),
		maxFetchRetries: 1,
		wait: async () => {},
	});

describe("EMAIL_FROM", () => {
	it.each([
		["alerts@example.com", { email: "alerts@example.com", name: "" }],
		["Plovent <alerts@example.com>", { email: "alerts@example.com", name: "Plovent" }],
		[
			'"Plovent Alerts" <alerts@example.com>',
			{ email: "alerts@example.com", name: "Plovent Alerts" },
		],
		["  alerts@example.com  ", { email: "alerts@example.com", name: "" }],
		["alerts", null],
		["Plovent <>", null],
		["", null],
		[undefined, null],
	])("reads %j", (value, expected) => {
		expect(senderOf(value)).toEqual(expected);
	});

	it("is needed beside the binding, or email is off", () => {
		expect(emailSenderOf({ EMAIL: env.EMAIL })).toBeUndefined();
		expect(emailSenderOf({ EMAIL_FROM: "alerts@example.com" })).toBeUndefined();
		expect(emailSenderOf({ EMAIL: env.EMAIL, EMAIL_FROM: "alerts@example.com" })?.from).toEqual({
			email: "alerts@example.com",
			name: "",
		});
	});
});

describe("an email destination, through the binding", () => {
	it("sends its notice to its own recipients, and finishes", async () => {
		const email = emailSenderOf({ EMAIL: env.EMAIL, EMAIL_FROM: "Plovent <alerts@example.com>" });
		const result = await run(destination(["oncall@example.com", "lead@example.com"]), email);

		expect(result.error).toBeUndefined();
		expect(result.finished).toBe(true);
		const sent = result.logs.find((log) => log.message.startsWith("Email sent"));
		expect(sent?.message).toMatch(/^Email sent to 2 recipients, message <.+@example\.com>\.$/);
	});

	it("fails, saying so, where the binding refuses a recipient", async () => {
		const email = emailSenderOf({
			EMAIL: env.EMAIL_TO_ONCALL,
			EMAIL_FROM: "alerts@example.com",
		});
		const allowed = await run(destination(["oncall@example.com"]), email);
		expect(allowed.error).toBeUndefined();

		const refused = await run(destination(["someone@example.com"]), email);
		expect(refused.error).toContain("Email failed to send");
		expect(refused.error).toContain("someone@example.com not allowed");
	});

	it("fails, saying email is not set up, without a sender", async () => {
		const result = await run(destination(["oncall@example.com"]), undefined);
		expect(result.error).toContain("Email is not set up on this deployment");
	});
});
