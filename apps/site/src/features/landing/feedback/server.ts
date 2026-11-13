/**
 * The feedback form's server side: anything a visitor writes, sent to
 * feedback@plovent.com, which Email Routing forwards to a person.
 *
 * Three guards stand before a message is sent. Turnstile, Cloudflare's bot
 * check, must pass, for this form and on this host; each visitor's address may send a few a minute (the
 * `FEEDBACK_LIMIT` rate limit); and the `FEEDBACK` binding can send only to
 * feedback@plovent.com, from noreply@mail.plovent.com, so the form can't be
 * turned into a relay. A field people don't see catches the simplest bots.
 *
 * Turnstile's keys: the site key is the `TURNSTILE_SITE_KEY` var and the
 * secret the `TURNSTILE_SECRET` secret. On localhost, without them, Cloudflare's
 * test keys stand in, which always pass. Anywhere else without them, the form
 * refuses to send rather than send unguarded.
 */

import { createServerFn } from "@tanstack/react-start";

import {
	FEEDBACK_KINDS,
	type FeedbackKind,
	oneLine,
	passes,
	type Verdict,
} from "../../../lib/feedback.ts";
import { reportError } from "../../../lib/report.ts";

/** What the form sends. `website` is the field people don't see; `token` is Turnstile's. */
export interface FeedbackInput {
	readonly kind: FeedbackKind;
	readonly subject: string;
	readonly message: string;
	readonly reply: string;
	readonly website?: string;
	readonly token: string;
}

export type FeedbackResult =
	| { ok: true }
	| { ok: false; reason: "invalid" | "check" | "busy" | "unavailable" | "failed" };

/** Cloudflare's Turnstile test keys: they always pass, and only stand in on localhost. */
const TEST = {
	siteKey: "1x00000000000000000000AA",
	secret: "1x0000000000000000000000000000000AA",
} as const;

const LIMITS = { subject: 150, message: 4000, reply: 200 } as const;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

/** The bindings' shapes, as the Workers runtime gives them. */
interface SendEmail {
	send(message: {
		to: string;
		from: { email: string; name: string };
		replyTo: string;
		subject: string;
		text: string;
		html: string;
	}): Promise<unknown>;
}
interface RateLimit {
	limit(options: { key: string }): Promise<{ success: boolean }>;
}

const escape = (text: string) => text.replace(/[&<>"']/gu, (c) => `&#${c.charCodeAt(0)};`);

/** The request's own host, and the visitor's address as Cloudflare's edge saw it. */
const requestFacts = async () => {
	const { getRequest } = await import("@tanstack/react-start/server");
	const request = getRequest();
	const host = new URL(request.url).hostname;
	return {
		host,
		local: host === "localhost" || host === "127.0.0.1",
		ip: request.headers.get("cf-connecting-ip") ?? "",
	};
};

/** Turnstile's keys for this request, or null where the form must not send. */
const keys = async () => {
	const { env } = await import("cloudflare:workers");
	const { local } = await requestFacts();
	const siteKey = typeof env.TURNSTILE_SITE_KEY === "string" ? env.TURNSTILE_SITE_KEY : null;
	const secret = typeof env.TURNSTILE_SECRET === "string" ? env.TURNSTILE_SECRET : null;
	if (siteKey && secret) return { siteKey, secret };
	return local ? TEST : null;
};

/** What the dialog needs before it can show its bot check: the site key, or none. */
export const feedbackConfig = createServerFn({ method: "GET" }).handler(async () => {
	const set = await keys();
	return { siteKey: set?.siteKey ?? null };
});

export const sendFeedback = createServerFn({ method: "POST" })
	.validator((input: FeedbackInput) => ({
		kind: String(input?.kind ?? ""),
		subject: oneLine(String(input?.subject ?? "")),
		message: String(input?.message ?? "").trim(),
		reply: String(input?.reply ?? "").trim(),
		website: String(input?.website ?? ""),
		token: String(input?.token ?? ""),
	}))
	.handler(async ({ data }): Promise<FeedbackResult> => {
		// A bot that filled the hidden field is told it worked, and nothing is sent.
		if (data.website) return { ok: true };
		const kind = FEEDBACK_KINDS.find((each) => each.id === data.kind);
		if (
			!kind ||
			!data.subject ||
			data.subject.length > LIMITS.subject ||
			!data.message ||
			data.message.length > LIMITS.message ||
			data.reply.length > LIMITS.reply ||
			!EMAIL.test(data.reply)
		)
			return { ok: false, reason: "invalid" };

		const { env } = await import("cloudflare:workers");
		const set = await keys();
		const binding = env.FEEDBACK as SendEmail | undefined;
		if (!set || !binding) return { ok: false, reason: "unavailable" };
		const { ip, host } = await requestFacts();

		const limit = env.FEEDBACK_LIMIT as RateLimit | undefined;
		if (limit && !(await limit.limit({ key: ip || "unknown" })).success)
			return { ok: false, reason: "busy" };

		const check = new FormData();
		check.set("secret", set.secret);
		check.set("response", data.token);
		if (ip) check.set("remoteip", ip);
		const verdict = (await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
			method: "POST",
			body: check,
		})
			.then((response) => response.json())
			.catch(() => null)) as Verdict | null;
		if (!passes(verdict, host)) return { ok: false, reason: "check" };

		const lines = [
			`Kind: ${kind.label}`,
			`From: ${data.reply}`,
			`Subject: ${data.subject}`,
			"",
			data.message,
		];
		try {
			await binding.send({
				to: "feedback@plovent.com",
				from: { email: "noreply@mail.plovent.com", name: "Plovent site" },
				replyTo: data.reply,
				subject: `[${kind.label}] ${data.subject}`,
				text: lines.join("\n"),
				html: lines.map((line) => `<p>${escape(line) || "&nbsp;"}</p>`).join(""),
			});
			return { ok: true };
		} catch (error) {
			reportError("[feedback] the message could not be sent", error);
			return { ok: false, reason: "failed" };
		}
	});
