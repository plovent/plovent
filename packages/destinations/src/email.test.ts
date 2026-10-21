/**
 * Email's own rules: a destination saved only with recipients written into
 * it, never templates; a message composed only for those, from the
 * deployment's sender's domain; and the binding's failures read by code.
 */

import { describe, expect, it } from "vitest";
import {
	checkEmailMessage,
	composeEmail,
	configuredRecipients,
	EMAIL_NOT_CONFIGURED,
	emailFailure,
	emailRequest,
	sanitizeEmailSubject,
	withPreheader,
} from "./email.ts";
import { template } from "./templates/email.ts";
import type { InputSchema, RunnableFunction } from "./types.ts";
import { DestinationValidationError, validateInputs } from "./validation.ts";

const schema = template.inputs_schema as InputSchema[];

const fnWith = (value: Record<string, unknown>): Parameters<typeof composeEmail>[0] => ({
	inputs_schema: schema,
	inputs: { email: { value } },
	encrypted_inputs: {},
	mappings: null,
});

const SENDER = { from: { email: "alerts@example.com", name: "Plovent" } };

describe("an email destination, saved", () => {
	it("takes addresses", () => {
		expect(() =>
			checkEmailMessage({
				to: { email: "team@example.com" },
				cc: "a@example.com, b@example.org",
				bcc: "",
			}),
		).not.toThrow();
	});

	it.each([
		[{ to: { email: "" } }, "The email needs a recipient"],
		[{ to: { email: "{person.properties.email}" } }, "The email's to.email is a template"],
		[{ to: { email: "a@example.com" }, cc: "{event.properties.email}" }, "cc is a template"],
		[{ to: { email: "a@example.com" }, bcc: "nobody" }, 'bcc has "nobody", which is not'],
		[{ to: { email: "a@example.com, b@example.com" } }, "to.email has"],
		[{ to: { email: "a@example.com" }, from: { email: "x" } }, "from.email has"],
	])("refuses %j", (value, message) => {
		expect(() => checkEmailMessage(value)).toThrow(message);
	});

	it("refuses more than Cloudflare's 50 recipients", () => {
		const cc = Array.from({ length: 50 }, (_, i) => `p${i}@example.com`).join(",");
		expect(() => checkEmailMessage({ to: { email: "a@example.com" }, cc })).toThrow(
			"The email has 51 recipients",
		);
	});

	it("is refused through the inputs, at the email's field", () => {
		const given = {
			email: { value: { to: { email: "{person.properties.email}" }, subject: "Hi", text: "Hi" } },
		};
		let refused: unknown;
		try {
			validateInputs(schema, given);
		} catch (error) {
			refused = error;
		}
		expect(refused).toBeInstanceOf(DestinationValidationError);
		expect((refused as DestinationValidationError).attr).toBe("inputs.email");
	});
});

describe("an email, composed", () => {
	const request = (overrides: Record<string, unknown> = {}) =>
		emailRequest({ to: { email: "team@example.com" }, subject: "Hi", text: "Body", ...overrides });

	it("is off without a sender", () => {
		expect(composeEmail(fnWith({ to: { email: "team@example.com" } }), request(), null)).toEqual({
			error: EMAIL_NOT_CONFIGURED,
		});
	});

	it("goes to the destination's own recipients, in any case", () => {
		const fn = fnWith({ to: { email: "Team@Example.com" }, cc: "cc@example.com" });
		expect(configuredRecipients(fn)).toEqual(new Set(["team@example.com", "cc@example.com"]));
		const composed = composeEmail(fn, request({ cc: "CC@example.com" }), SENDER);
		expect(composed).toMatchObject({ recipients: 2, message: { cc: ["CC@example.com"] } });
	});

	it("names a mapping's recipients too", () => {
		const fn = {
			...fnWith({ to: { email: "team@example.com" } }),
			mappings: [{ inputs: { email: { value: { to: { email: "other@example.com" } } } } }],
		} as Pick<RunnableFunction, "inputs_schema" | "inputs" | "encrypted_inputs" | "mappings">;
		expect(configuredRecipients(fn)).toEqual(new Set(["team@example.com", "other@example.com"]));
	});

	it("refuses a recipient it does not name", () => {
		const composed = composeEmail(
			fnWith({ to: { email: "team@example.com" } }),
			request({ bcc: "visitor@example.net" }),
			SENDER,
		);
		expect(composed).toEqual({
			error:
				'The email was not sent: "visitor@example.net" is not an address written into this destination, and an email goes only to those.',
		});
	});

	it.each([
		[{ subject: "\n\t" }, "The email has no subject."],
		[{ text: " ", html: "" }, "The email has no body: give it text, HTML or both."],
		[{ replyTo: "a@example.com, b@example.com" }, "The email's replyTo must be one email address."],
	])("refuses %j", (overrides, error) => {
		const fn = fnWith({ to: { email: "team@example.com" } });
		expect(composeEmail(fn, request(overrides), SENDER)).toEqual({ error });
	});

	it("reads only what sendEmail can be given", () => {
		expect(() => emailRequest("x")).toThrow("sendEmail takes the email message");
		expect(() => emailRequest({ to: "a@example.com", subject: "x" })).toThrow(
			"to must be an object",
		);
		expect(() => emailRequest({ to: { email: "a@example.com" }, subject: 1 })).toThrow(
			"subject must be text",
		);
	});
});

describe("PostHog's message helpers", () => {
	it("cleans a subject of control characters and line breaks (`sanitizeEmailSubject`)", () => {
		expect(sanitizeEmailSubject("  Hello\r\nworld\u0007 ")).toBe("Hello world");
	});

	it("hides the preheader as the body's first text (`maybeAddPreheaderToEmail`)", () => {
		expect(withPreheader("<p>x</p>")).toBe("<p>x</p>");
		expect(withPreheader("<p>x</p>", "pre")).toMatch(/^<span[^>]*>pre<\/span><p>x<\/p>$/);
		expect(withPreheader('<body class="a"><p>x</p></body>', "pre")).toMatch(
			/^<body class="a"><span[^>]*>pre<\/span><p>x/,
		);
	});
});

describe("the binding's failures", () => {
	it("are read by their code", () => {
		const limited = Object.assign(new Error("slow down"), { code: "E_RATE_LIMIT_EXCEEDED" });
		expect(emailFailure(limited)).toEqual({
			code: "E_RATE_LIMIT_EXCEEDED",
			retriable: true,
			detail: "E_RATE_LIMIT_EXCEEDED: slow down",
		});
		const suppressed = Object.assign(new Error("bounced"), { code: "E_RECIPIENT_SUPPRESSED" });
		expect(emailFailure(suppressed).retriable).toBe(false);
	});
});
