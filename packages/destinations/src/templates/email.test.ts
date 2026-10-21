/**
 * PostHog's email template tests
 * (`nodejs/src/cdp/templates/_destinations/email/email.template.test.ts` at
 * `0899a94`): the run suspends on `sendEmail` with the message rendered, its
 * `invocation.queueParameters` here `invocation.email`. PostHog's templates
 * are Liquid (`{{ person.name }}`) and its sender an integration's id;
 * here they are Hog's (`{person.name}`) and an address. Then plovent's own:
 * the run resumed by what the Email Service answered, and the template's
 * rules — recipients written into the destination, the sender's domain —
 * held when it sends.
 */

import { describe, expect, it } from "vitest";
import type { EmailSender, OutgoingEmail } from "../email.ts";
import { executeEmail, runInvocation } from "../executor.ts";
import type { Invocation } from "../types.ts";
import { template } from "./email.ts";
import { TemplateTester } from "./harness.fixture.ts";

const message = (overrides: Record<string, unknown> = {}) => ({
	to: { email: "team@example.com", name: "" },
	from: {},
	subject: "PostHog Notification",
	text: "Hello",
	html: "",
	...overrides,
});

/** A binding that keeps what it was given and answers as told. */
function sender(answers: (() => Promise<{ messageId: string }>)[] = []) {
	const sent: OutgoingEmail[] = [];
	const binding: EmailSender & { sent: OutgoingEmail[] } = {
		from: { email: "alerts@example.com", name: "Plovent" },
		sent,
		send: async (outgoing) => {
			sent.push(outgoing);
			const answer = answers.shift();
			return answer ? answer() : { messageId: `<${sent.length}@example.com>` };
		},
	};
	return binding;
}

const failure = (code: string, text = "refused") =>
	Object.assign(new Error(text), { code }) as Error & { code: string };

describe("email template", () => {
	const tester = new TemplateTester(template);

	it("should invoke the function", () => {
		const response = tester.invoke(
			{
				email: {
					to: { email: "{person.properties.email}", name: "{person.name}" },
					from: { email: "alerts@example.com" },
					subject: "PostHog Notification",
					text: "",
					html: "",
				},
				debug: false,
			},
			{ event: { properties: { $lib_version: "1.0.0" } } },
		);

		expect(response.error).toBeUndefined();
		expect(response.finished).toEqual(false);
		expect(response.invocation.email).toEqual({
			from: { email: "alerts@example.com" },
			html: "",
			subject: "PostHog Notification",
			text: "",
			to: { email: "example@posthog.com", name: "person-name" },
		});
	});

	it("should pass cc and bcc strings through to queue parameters", () => {
		const response = tester.invoke(
			{
				email: {
					to: { email: "to@example.com", name: "" },
					from: { email: "alerts@example.com" },
					cc: "cc1@example.com, cc2@example.com",
					bcc: "bcc@example.com",
					subject: "Test",
					text: "",
					html: "",
				},
				debug: false,
			},
			{},
		);

		expect(response.error).toBeUndefined();
		expect(response.invocation.email).toMatchObject({
			cc: "cc1@example.com, cc2@example.com",
			bcc: "bcc@example.com",
		});
	});
});

describe("email template, sent", () => {
	const tester = new TemplateTester(template);
	const invocation = (): Invocation => {
		// Without its inputs, which the run builds from the function's.
		const { inputs: _inputs, ...globals } = tester.createGlobals();
		return {
			id: "invocation-id",
			project_id: "1",
			function_id: "hog-function-id",
			globals,
			timings: [],
			attempts: 0,
		};
	};
	const run = (email: Record<string, unknown>, deps: Parameters<typeof runInvocation>[2]) =>
		runInvocation(tester.runnable({ email }), invocation(), deps);

	it("sends through the binding, from the deployment's sender, and finishes", async () => {
		const binding = sender();
		const result = await run(
			message({
				to: { email: "team@example.com", name: "The team" },
				cc: "cc@example.com",
				subject: "Alert {event.event}\nfiring",
				html: "<html><body><p>Hi</p></body></html>",
				preheader: "Preview",
			}),
			{ fetch: async () => new Response(), email: binding },
		);

		expect(result.error).toBeUndefined();
		expect(result.finished).toBe(true);
		expect(binding.sent).toEqual([
			{
				from: { email: "alerts@example.com", name: "Plovent" },
				to: [{ email: "team@example.com", name: "The team" }],
				cc: ["cc@example.com"],
				subject: "Alert event-name firing",
				text: "Hello",
				html: expect.stringMatching(
					/^<html><body><span style="display:none[^>]*>Preview<\/span><p>Hi/,
				),
				headers: { "Auto-Submitted": "auto-generated" },
			},
		]);
		expect(result.logs.map((log) => log.message)).toContain(
			"Email sent to 2 recipients, message <1@example.com>.",
		);
	});

	it("fails, saying so, where email is not set up", async () => {
		const result = await run(message(), { fetch: async () => new Response() });

		expect(result.error).toContain("Email failed to send: Email is not set up on this deployment");
		expect(result.error).toContain("EMAIL_FROM");
	});

	it("sends to no address the destination does not name, whatever its templates render", async () => {
		const binding = sender();
		const result = await run(message({ to: { email: "{person.properties.email}" } }), {
			fetch: async () => new Response(),
			email: binding,
		});

		expect(binding.sent).toEqual([]);
		expect(result.error).toContain(
			'"example@posthog.com" is not an address written into this destination',
		);
	});

	it("holds a sender override to the sender's domain", async () => {
		const binding = sender();
		const elsewhere = await run(message({ from: { email: "ceo@elsewhere.com" } }), {
			fetch: async () => new Response(),
			email: binding,
		});
		expect(elsewhere.error).toContain(
			'"ceo@elsewhere.com" is not on example.com, the domain EMAIL_FROM names',
		);

		const ours = await run(message({ from: { email: "Billing@Example.com", name: 'A "B" <c>' } }), {
			fetch: async () => new Response(),
			email: binding,
		});
		expect(ours.error).toBeUndefined();
		expect(binding.sent.at(-1)?.from).toEqual({ email: "Billing@Example.com", name: "A B c" });
	});

	it("tries a rate limit again after its backoff, and a refusal not at all", async () => {
		const binding = sender([
			() => Promise.reject(failure("E_RATE_LIMIT_EXCEEDED")),
			() => Promise.resolve({ messageId: "<later@example.com>" }),
		]);
		const waits: number[] = [];
		const retried = await run(message(), {
			fetch: async () => new Response(),
			email: binding,
			random: () => 0,
			wait: async (ms) => {
				waits.push(ms);
			},
		});
		expect(retried.error).toBeUndefined();
		expect(binding.sent).toHaveLength(2);
		expect(waits).toHaveLength(1);

		const refused = sender([
			() => Promise.reject(failure("E_SENDER_NOT_VERIFIED", "not onboarded")),
		]);
		const once = await run(message(), { fetch: async () => new Response(), email: refused });
		expect(refused.sent).toHaveLength(1);
		expect(once.error).toBe("Email failed to send: E_SENDER_NOT_VERIFIED: not onboarded");
	});

	it("mocks sendEmail in a test invocation, logging what it was asked", async () => {
		const binding = sender();
		const result = await run(message(), {
			fetch: async () => new Response(),
			email: binding,
			mockFetch: true,
		});

		expect(result.error).toBeUndefined();
		expect(binding.sent).toEqual([]);
		expect(result.logs[0]?.message).toBe("Async function 'sendEmail' was mocked with arguments:");
	});

	it("resumes the run with what the binding answered", async () => {
		const fn = tester.runnable({ email: message() });
		const suspended = tester.invoke({ email: message() });
		const resumed = await executeEmail(fn, suspended.invocation, { email: sender() });

		expect(resumed.execResult).toEqual({ success: true });
		expect(resumed.invocation.email).toBeUndefined();
	});
});
