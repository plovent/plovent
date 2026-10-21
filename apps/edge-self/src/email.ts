/**
 * Email, through Cloudflare's Email Service: the `send_email` binding the
 * deployment binds as `EMAIL`, and `EMAIL_FROM`, the address it sends from,
 * on a domain onboarded to Email Sending (README's "Email"). Both, or email
 * is off: an email destination is not made or turned on, and `GET /v0` says
 * `features.email: false`.
 *
 * The binding is handed the message as its builder takes it
 * (`EmailMessageBuilder`): the destination's own recipients, composed and
 * checked by `@plovent/destinations` before it gets here.
 */

import type { EmailSender, OutgoingEmail } from "@plovent/destinations";
import { isEmailAddress } from "@plovent/destinations";

export interface EmailEnv {
	/** Cloudflare's Email Service: a `send_email` binding. */
	EMAIL?: SendEmail;
	/** Who emails are from: `alerts@example.com`, or `Plovent <alerts@example.com>`. */
	EMAIL_FROM?: string;
}

/** `EMAIL_FROM` read: an address, with a display name before it in angle brackets or not; null where it is neither. */
export function senderOf(value: string | undefined): { email: string; name: string } | null {
	const text = value?.trim() ?? "";
	const named = /^(.*?)\s*<([^<>]+)>$/.exec(text);
	const email = (named ? named[2] : text)?.trim() ?? "";
	if (!isEmailAddress(email)) return null;
	// A quoted name loses its quotes; nothing in it may end the phrase or start an address.
	const name = (named?.[1] ?? "")
		.trim()
		.replace(/^"(.*)"$/, "$1")
		// oxlint-disable-next-line no-control-regex -- control characters are what it removes
		.replace(/[\x00-\x1F\x7F"<>\\]/g, "")
		.trim();
	return { email, name };
}

/** The deployment's sender: the binding and `EMAIL_FROM`, or none, which is email off. */
export function emailSenderOf(env: EmailEnv): EmailSender | undefined {
	const binding = env.EMAIL;
	const from = senderOf(env.EMAIL_FROM);
	if (!binding || !from) return undefined;
	return {
		from,
		send: (message: OutgoingEmail) => binding.send(message as EmailMessageBuilder),
	};
}
