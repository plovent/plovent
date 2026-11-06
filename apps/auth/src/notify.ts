/**
 * Emailing a person about their own account, through Cloudflare's Email
 * Service: the `send_email` binding `EMAIL`, and `EMAIL_FROM`, the address
 * it sends from on a domain onboarded to Email Sending, read as the
 * deployment's Worker reads its own (`apps/edge-self/src/email.ts`). Both,
 * or no email: nothing is sent, and whoever asked is told so.
 *
 * Only ever to the account's own address, about something done to it: a
 * recovery link made for it (`owner-link.ts`).
 */

export interface MailEnv {
	/** Cloudflare's Email Service: a `send_email` binding. */
	EMAIL?: SendEmail;
	/** Who emails are from: `alerts@example.com`, or `Plovent <alerts@example.com>`. */
	EMAIL_FROM?: string;
}

/** Sends one plain-text email to one address: whether it was sent. */
export type Mailer = (to: string, subject: string, text: string) => Promise<boolean>;

const ADDRESS = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

/** `EMAIL_FROM` read: an address, with a display name before it in angle brackets or not. */
function senderOf(value: string | undefined): { email: string; name: string } | null {
	const text = value?.trim() ?? "";
	const named = /^(.*?)\s*<([^<>]+)>$/.exec(text);
	const email = (named ? named[2] : text)?.trim() ?? "";
	if (!ADDRESS.test(email)) return null;
	const name = (named?.[1] ?? "")
		.trim()
		.replace(/^"(.*)"$/, "$1")
		// oxlint-disable-next-line no-control-regex -- control characters are what it removes
		.replace(/[\x00-\x1F\x7F"<>\\]/g, "")
		.trim();
	return { email, name };
}

/** The Worker's mailer, or null where email is off. */
export function mailerOf(env: MailEnv): Mailer | null {
	const binding = env.EMAIL;
	const from = senderOf(env.EMAIL_FROM);
	if (!binding || !from) return null;
	return async (to, subject, text) => {
		try {
			await binding.send({ from, to: [to], subject, text } as unknown as EmailMessageBuilder);
			return true;
		} catch (error) {
			console.error(`plovent: an email about an account was not sent: ${String(error)}`);
			return false;
		}
	};
}
