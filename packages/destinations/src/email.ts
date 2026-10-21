/**
 * Email, sent through Cloudflare's Email Service (its Workers binding,
 * `send_email`): what `sendEmail(…)` asks, checked when a destination is
 * saved and again when it sends, and the message the binding is given.
 * PostHog's `sendEmail` async function and its email service
 * (`nodejs/src/cdp/async-functions/send-email.ts`,
 * `nodejs/src/cdp/services/messaging/email.service.ts` and
 * `helpers/preheader.ts` at `0899a94`, MIT): the message's shape, its
 * subject cleaned of control characters, its preheader hidden at the top of
 * its HTML, a sender override held to the sender's domain, and the
 * `Auto-Submitted` header.
 *
 * One rule of plovent's own: an email goes only to addresses written into
 * the destination. A recipient is never a template, so no event, person or
 * visitor chooses who is emailed, and at send time every recipient must be
 * one the destination's stored inputs name, whatever its templates rendered.
 */

import type { RunnableFunction } from "./types.ts";

/** What the binding sends, Cloudflare's `EmailMessageBuilder` as far as plovent uses it. */
export interface OutgoingEmail {
	from: { email: string; name: string } | string;
	to: ({ email: string; name: string } | string)[];
	cc?: string[];
	bcc?: string[];
	replyTo?: string;
	subject: string;
	text?: string;
	html?: string;
	headers: Record<string, string>;
}

/**
 * The deployment's Email Service binding and its sender, `EMAIL_FROM`: an
 * address on a domain onboarded to Email Sending. Without both, email is off.
 */
export interface EmailSender {
	from: { email: string; name: string };
	/** The binding's `send`: a message id, or a thrown error with a `code` (`E_…`). */
	send(message: OutgoingEmail): Promise<{ messageId: string }>;
}

/** What `sendEmail(…)` was called with, rendered: PostHog's email queue parameters. */
export interface EmailRequest {
	to: { email: string; name?: string };
	from?: { email?: string; name?: string };
	replyTo?: string;
	cc?: string;
	bcc?: string;
	subject: string;
	preheader?: string;
	text?: string;
	html?: string;
}

/** What says email is off, in words a person acts on. */
export const EMAIL_NOT_CONFIGURED =
	"Email is not set up on this deployment: it needs Cloudflare Email Service's binding, EMAIL (a send_email binding), and EMAIL_FROM, a sender address on a domain onboarded to Email Sending.";

/** Cloudflare's limit on to, cc and bcc together. */
export const MAX_EMAIL_RECIPIENTS = 50;
/** Cloudflare's limit on a subject, RFC 5322's line. */
export const MAX_EMAIL_SUBJECT = 998;

/**
 * An address, stricter than RFC 5322 as PostHog's sender override is: one
 * `@`, a dotted domain, and none of the characters that would smuggle a
 * second address or break out of a header (`FROM_OVERRIDE_EMAIL_REGEX`).
 */
const ADDRESS = /^[^\s@"<>,;{}]+@[^\s@"<>,;{}]+\.[^\s@"<>,;{}]+$/;

export const isEmailAddress = (value: string): boolean => ADDRESS.test(value);

/** A comma-separated list's entries, trimmed, empty ones dropped (`parseAddressList`). */
export function addressList(value: unknown): string[] {
	if (typeof value !== "string") return [];
	return value
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

/** Control characters out, line breaks as spaces: no header injection (`sanitizeEmailSubject`). */
export function sanitizeEmailSubject(subject: string): string {
	return (
		subject
			// oxlint-disable-next-line no-control-regex -- control characters are what it removes
			.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
			.replace(/[\r\n]+/g, " ")
			.trim()
	);
}

/** A display name with nothing that ends a quoted phrase or starts an address (`sanitizeFromName`). */
const sanitizeName = (name: string): string =>
	// oxlint-disable-next-line no-control-regex -- control characters are what it removes
	name.replace(/[\x00-\x1F\x7F"<>\\]/g, "").trim();

const BODY_OPEN_TAG = /<body\b[^>]*>/i;

/**
 * The preheader, hidden, as the first text in the body, where inboxes take
 * their preview from; before everything in HTML without a body tag
 * (`maybeAddPreheaderToEmail`).
 */
export function withPreheader(html: string, preheader?: string): string {
	if (!preheader) return html;
	const hidden = `<span style="display:none !important;visibility:hidden;mso-hide:all;font-size:1px;color:#ffffff;line-height:1px;max-height:0px;max-width:0px;opacity:0;overflow:hidden;">${preheader}</span>`;
	const open = BODY_OPEN_TAG.exec(html);
	if (!open) return hidden + html;
	const at = open.index + open[0].length;
	return html.slice(0, at) + hidden + html.slice(at);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const optionalString = (value: unknown, field: string): string | undefined => {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error(`The email's ${field} must be text.`);
	return value;
};

/** `sendEmail(…)`'s argument, rendered, read as PostHog's schema reads it; throws where it is not one. */
export function emailRequest(arg: unknown): EmailRequest {
	if (!isObject(arg)) throw new Error("sendEmail takes the email message, an object.");
	const to = arg.to;
	if (!isObject(to) || typeof to.email !== "string") {
		throw new Error("The email's to must be an object with an email address.");
	}
	if (typeof arg.subject !== "string") throw new Error("The email's subject must be text.");
	const request: EmailRequest = {
		to: { email: to.email, ...(typeof to.name === "string" ? { name: to.name } : {}) },
		subject: arg.subject,
	};
	if (isObject(arg.from)) {
		const from: EmailRequest["from"] = {};
		const email = optionalString(arg.from.email, "from address");
		const name = optionalString(arg.from.name, "from name");
		if (email !== undefined) from.email = email;
		if (name !== undefined) from.name = name;
		request.from = from;
	}
	for (const key of ["replyTo", "cc", "bcc", "preheader", "text", "html"] as const) {
		const value = optionalString(arg[key], key);
		if (value !== undefined) request[key] = value;
	}
	return request;
}

/**
 * A `native_email` input's value as a destination is saved with it: its
 * recipients addresses, never templates, at most 50 of them; any sender
 * override an address too. Throws the first problem, in words a person reads.
 */
export function checkEmailMessage(value: unknown): void {
	if (!isObject(value)) throw new Error("The email message must be an object.");
	const to = isObject(value.to) ? value.to.email : undefined;
	if (typeof to !== "string" || to.trim() === "") {
		throw new Error("The email needs a recipient: an address in to.email.");
	}
	const recipients = [
		["to.email", [to.trim()]],
		["cc", addressList(value.cc)],
		["bcc", addressList(value.bcc)],
	] as const;
	let count = 0;
	for (const [field, addresses] of recipients) {
		for (const address of addresses) {
			if (address.includes("{")) {
				throw new Error(
					`The email's ${field} is a template: recipients must be addresses written here, so that nothing an event carries chooses who is emailed.`,
				);
			}
			if (!isEmailAddress(address)) {
				throw new Error(`The email's ${field} has "${address}", which is not an email address.`);
			}
			count++;
		}
	}
	if (count > MAX_EMAIL_RECIPIENTS) {
		throw new Error(
			`The email has ${count} recipients: Cloudflare's Email Service sends to at most ${MAX_EMAIL_RECIPIENTS}, to, cc and bcc together.`,
		);
	}
	const from = isObject(value.from) ? value.from.email : undefined;
	if (typeof from === "string" && from.trim() !== "" && !isEmailAddress(from.trim())) {
		throw new Error(
			`The email's from.email has "${from}", which is not an email address on the deployment's sending domain.`,
		);
	}
}

/** The recipients a destination's stored inputs name: what an email may go to. */
export function configuredRecipients(
	fn: Pick<RunnableFunction, "inputs_schema" | "inputs" | "encrypted_inputs" | "mappings">,
): Set<string> {
	const allowed = new Set<string>();
	const keys = fn.inputs_schema
		.filter((item) => item.type === "native_email")
		.map((item) => item.key);
	const sources = [fn.inputs, fn.encrypted_inputs, ...(fn.mappings ?? []).map((m) => m.inputs)];
	for (const inputs of sources) {
		for (const key of keys) {
			const value = inputs?.[key]?.value;
			if (!isObject(value)) continue;
			const to = isObject(value.to) && typeof value.to.email === "string" ? [value.to.email] : [];
			for (const address of [...to, ...addressList(value.cc), ...addressList(value.bcc)]) {
				const trimmed = address.trim();
				if (isEmailAddress(trimmed)) allowed.add(trimmed.toLowerCase());
			}
		}
	}
	return allowed;
}

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

/**
 * The message the binding is given, or why none is: off without a sender; a
 * recipient the destination does not name; a sender override off the
 * sender's domain; no subject, or no body.
 */
export function composeEmail(
	fn: Pick<RunnableFunction, "inputs_schema" | "inputs" | "encrypted_inputs" | "mappings">,
	request: EmailRequest,
	sender: Pick<EmailSender, "from"> | null,
): { message: OutgoingEmail; recipients: number } | { error: string } {
	if (!sender) return { error: EMAIL_NOT_CONFIGURED };
	const to = request.to.email.trim();
	const cc = addressList(request.cc);
	const bcc = addressList(request.bcc);
	const everyone = [to, ...cc, ...bcc];
	if (to === "") return { error: "The email has no recipient." };
	const allowed = configuredRecipients(fn);
	for (const address of everyone) {
		if (!isEmailAddress(address) || !allowed.has(address.toLowerCase())) {
			return {
				error: `The email was not sent: "${address}" is not an address written into this destination, and an email goes only to those.`,
			};
		}
	}
	if (everyone.length > MAX_EMAIL_RECIPIENTS) {
		return {
			error: `The email has ${everyone.length} recipients: Cloudflare's Email Service sends to at most ${MAX_EMAIL_RECIPIENTS}.`,
		};
	}

	let fromEmail = sender.from.email;
	const override = request.from?.email?.trim() ?? "";
	if (override !== "") {
		if (!isEmailAddress(override) || domainOf(override) !== domainOf(sender.from.email)) {
			return {
				error: `The email's sender "${override}" is not on ${domainOf(sender.from.email)}, the domain EMAIL_FROM names: an email is sent only from that domain.`,
			};
		}
		fromEmail = override;
	}
	const fromName = sanitizeName(request.from?.name ?? "") || sender.from.name;

	const subject = sanitizeEmailSubject(request.subject);
	if (subject === "") return { error: "The email has no subject." };
	const text = request.text?.trim() ? request.text : undefined;
	const html = request.html?.trim() ? withPreheader(request.html, request.preheader) : undefined;
	if (!text && !html) return { error: "The email has no body: give it text, HTML or both." };

	let replyTo: string | undefined;
	const replies = addressList(request.replyTo);
	if (replies.length > 0) {
		const [first] = replies as [string];
		if (replies.length > 1 || !isEmailAddress(first)) {
			return { error: "The email's replyTo must be one email address." };
		}
		replyTo = first;
	}

	const toName = sanitizeName(request.to.name ?? "");
	const message: OutgoingEmail = {
		from: fromName ? { email: fromEmail, name: fromName } : fromEmail,
		to: [toName ? { email: to, name: toName } : to],
		subject: subject.slice(0, MAX_EMAIL_SUBJECT),
		// An automated message, as PostHog marks its own: auto-replies stay quiet.
		headers: { "Auto-Submitted": "auto-generated" },
		...(cc.length > 0 ? { cc } : {}),
		...(bcc.length > 0 ? { bcc } : {}),
		...(replyTo ? { replyTo } : {}),
		...(text ? { text } : {}),
		...(html ? { html } : {}),
	};
	return { message, recipients: everyone.length };
}

/**
 * The binding's error codes worth another try: its rate limit, its own
 * failure, and a delivery that failed on the way. The rest — a payload it
 * refuses, a sender not onboarded, a recipient suppressed, the day's quota —
 * will fail the same way again.
 */
const RETRIABLE_EMAIL_CODES = new Set([
	"E_RATE_LIMIT_EXCEEDED",
	"E_INTERNAL_SERVER_ERROR",
	"E_DELIVERY_FAILED",
]);

/** A send's failure: its code where the binding gave one, whether to try again, and in words. */
export function emailFailure(error: unknown): {
	code: string | null;
	retriable: boolean;
	detail: string;
} {
	const code =
		isObject(error) && typeof error.code === "string"
			? error.code
			: error instanceof Error && typeof (error as Error & { code?: unknown }).code === "string"
				? ((error as Error & { code: string }).code as string)
				: null;
	const message = error instanceof Error ? error.message : String(error);
	return {
		code,
		retriable: code === null || RETRIABLE_EMAIL_CODES.has(code),
		detail: code ? `${code}: ${message}` : message,
	};
}
