/**
 * PostHog's `template-email` destination template
 * (`nodejs/src/cdp/templates/_destinations/email/email.template.ts` at `0899a94`, MIT):
 * its code as PostHog ships it, `sendEmail(inputs.email)`, and its one
 * `native_email` input, the message. Sent here through Cloudflare's Email
 * Service, from the deployment's sender (`EMAIL_FROM`), by the executor
 * (`email.ts`).
 *
 * Where it differs from PostHog's:
 * - **Recipients are the project's own.** PostHog's default sends to
 *   `{{ person.properties.email }}`; here `to`, `cc` and `bcc` are addresses
 *   written into the destination, never a template, so nothing an event
 *   carries chooses who is emailed (`checkEmailMessage`). Email is for the
 *   project's own people: alerts, subscriptions, change requests.
 * - **The sender is the deployment's.** PostHog picks a verified domain's
 *   integration; here `from` may name another address, and a name, only on
 *   `EMAIL_FROM`'s domain, which the deployment has onboarded.
 * - **Hog templates**, as the other templates render, not Liquid.
 * - **Offered, not hidden**: PostHog hides it behind its workflows; here it
 *   is a destination like any other, made with a delivery limit of 100 a day
 *   unless one is set.
 */

import type { HogFunctionTemplate } from "../types.ts";

export const EMAIL_TEMPLATE_ID = "template-email";

export const template: HogFunctionTemplate = {
	free: false,
	status: "beta",
	type: "destination",
	id: EMAIL_TEMPLATE_ID,
	name: "Email",
	description:
		"Sends an email through Cloudflare's Email Service, to addresses written into the destination. Needs the deployment's EMAIL binding and EMAIL_FROM sender.",
	icon_url: "/static/posthog-icon.svg",
	category: ["Custom"],
	code: `
    let res := sendEmail(inputs.email)

    if (not res.success) {
        throw Error(f'Email failed to send: {res.error}')
    }
    `,
	code_language: "hog",
	inputs_schema: [
		{
			type: "native_email",
			key: "email",
			label: "Email message",
			required: true,
			default: {
				to: { email: "", name: "" },
				from: { email: "", name: "" },
				replyTo: "",
				cc: "",
				bcc: "",
				subject: "",
				preheader: "",
				text: "",
				html: "",
			},
			secret: false,
			description:
				"The email message to send. Its recipients (to, cc and bcc, comma-separated) are addresses, never templates; its subject and bodies may be.",
			templating: "hog",
		},
	],
	delivery_limits: { per_day: 100, per_subject: null },
	defaults_on_create: true,
};
