/**
 * Forms, from the site's own address (API.md §5.65): a page's plain HTML
 * form, `<form method="post" action="/_p/f/contact">`,
 * checked here and handed to the deployment, which keeps it in the
 * customer's account and tells the form's destinations.
 *
 * - **Without script**: the form posts, and the visitor is sent on (303) to
 *   its `_next` field's path on the site, else the form's `redirect`, else the
 *   confirmation page for a built form or the original page for a hand-written
 *   form. **With it**: a `fetch` asking for JSON (`Accept:
 *   application/json`, or a JSON body) is answered `{ok, id}`, and the page
 *   says what it likes.
 * - **Honeypot**: `_gotcha`, a field a person never sees (Formspree's and
 *   Basin's name), filled in only by a bot. Its submission is kept as spam,
 *   apart, and answered as any other, so a bot learns nothing.
 * - **Turnstile**, where the Worker has the widget's secret
 *   (`forms.turnstileSecret`, else `env.TURNSTILE_SECRET_KEY`): its token
 *   (`cf-turnstile-response`) checked by siteverify, with the visitor's
 *   address and an idempotency key, its hostname held to the site's. A token
 *   lasts 300 seconds and is good once; the submission's id is made from it,
 *   so the same token sent again is the same submission, a duplicate, even
 *   where siteverify has not yet seen it redeemed. A form without a token, or
 *   with one refused, is spam (`turnstile`); a `fetch` is told
 *   `turnstile_failed`, for its page to reset the widget.
 * - **Agents** post to `/_p/f/<form>/agent`: no Turnstile, which an agent
 *   cannot solve; a tighter rate at the deployment; marked `agent: true`, and
 *   Cloudflare's check of its Web Bot Auth signature passed on.
 * - **The rate** is held at the deployment, where each submission is
 *   counted in the same object that keeps it: per address and form, and per
 *   form. A sender over it is answered 429 and nothing is kept.
 * - **`form_submitted`**, the event a conversion metric counts, is recorded
 *   here as the visitor's own (their distinct id where it may be read, else
 *   cookieless, never for one who said no), with the form's id, its field
 *   names and the experiments' variants they were in, and none of its
 *   values: spam and agents' submissions make none.
 */

import { oneSite } from "@plovent/browser/page-view";
import { boundedBytes } from "./bounded.ts";

/** Where forms are posted, below the first-party path: `/_p/f/<form>`. */
export const FORMS_PATH = "/f";

/** The honeypot field: filled in, the submission is spam. */
export const HONEYPOT_FIELD = "_gotcha";

/** Where a submission without script is sent after, a path on the site: `<input type="hidden" name="_next" value="/thanks">`. */
export const NEXT_FIELD = "_next";

/** The field Turnstile's widget writes its token into. */
export const TURNSTILE_FIELD = "cf-turnstile-response";

/** Turnstile's siteverify (developers.cloudflare.com/turnstile/get-started/server-side-validation, read 2026-11-18). */
export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** The longest token siteverify takes. */
export const TURNSTILE_TOKEN_MAX = 2048;

/** The most bytes of a form's body read: a submission keeps 64 KiB of values at most. */
export const FORM_BODY_MAX = 256 * 1024;

/** The event a person's submission is recorded as. */
export const FORM_SUBMITTED = "form_submitted";

/** The library its `$lib` names. */
export const FORMS_LIBRARY = "plovent-forms";

/** A form's id, as the deployment takes one. */
const FORM_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

export interface FormsOptions {
	/** Turnstile's secret key for the site's widget: `env.TURNSTILE_SECRET_KEY` unless given. Without one, no token is checked. */
	turnstileSecret?: string | undefined;
	/** What siteverify is asked with: the global `fetch` unless given. */
	siteverify?: typeof fetch | undefined;
}

/** What `index.ts` gives a form: its way to the deployment, and the visitor. */
export interface FormIo {
	/** The submission handed to the deployment; undefined where nothing reaches it. */
	intake(body: Record<string, unknown>): Promise<Response> | undefined;
	/** `form_submitted` sent as the visitor's capture is. */
	capture(event: Record<string, unknown>): Promise<void>;
	/** The visitor, as their page's capture would name them; whether they said no. */
	visitor(): Promise<{ distinctId?: string; sessionId?: string; saysNo: boolean }>;
	/** The experiments' variants they were in, on the page they sent it from, where decided here. */
	variants(): Promise<Record<string, string>>;
	/** Turnstile's secret, from `env`, where `FormsOptions` gives none. */
	turnstileSecret: string | undefined;
	waitUntil(task: Promise<unknown>): void;
}

interface FormRoute {
	form: string;
	agent: boolean;
	sent: boolean;
}

/** A form's submission, agent or confirmation path. */
export function formAsked(request: Request, base: string): FormRoute | undefined {
	const { pathname } = new URL(request.url);
	const prefix = `${base}${FORMS_PATH}/`;
	if (!pathname.startsWith(prefix)) return undefined;
	const [form = "", rest, ...more] = pathname.slice(prefix.length).split("/");
	if (more.length > 0 || (rest !== undefined && rest !== "agent" && rest !== "sent"))
		return undefined;
	return { form, agent: rest === "agent", sent: rest === "sent" };
}

/** Whether the sender asked for JSON: a page's `fetch`, not a form's navigation. */
export function wantsJson(request: Request): boolean {
	if (request.headers.get("sec-fetch-mode") === "navigate") return false;
	const type = request.headers.get("content-type") ?? "";
	if (/^application\/json\b/iu.test(type)) return true;
	return /\bapplication\/json\b/iu.test(request.headers.get("accept") ?? "");
}

type Fields = Record<string, string | string[]>;

const add = (fields: Fields, name: string, value: string) => {
	const kept = fields[name];
	fields[name] =
		kept === undefined ? value : Array.isArray(kept) ? [...kept, value] : [kept, value];
};

/**
 * A form's fields, by name, as its body carries them: URL-encoded,
 * multipart (a file is no field, named in `files`) or a JSON object of text
 * or lists of text. Undefined for a body that is none of these, or too large.
 */
export async function fieldsOf(
	request: Request,
): Promise<{ fields: Fields; files: string[] } | "too_large" | undefined> {
	const type = (request.headers.get("content-type") ?? "").toLowerCase();
	const bytes = await boundedBytes(request, FORM_BODY_MAX);
	if (!bytes) return "too_large";
	const fields: Fields = {};
	const files: string[] = [];
	if (type.startsWith("application/x-www-form-urlencoded")) {
		for (const [name, value] of new URLSearchParams(new TextDecoder().decode(bytes)))
			add(fields, name, value);
		return { fields, files };
	}
	if (type.startsWith("multipart/form-data")) {
		let form: FormData;
		try {
			form = await new Response(bytes, { headers: { "content-type": type } }).formData();
		} catch {
			return undefined;
		}
		for (const [name, value] of form) {
			if (typeof value === "string") add(fields, name, value);
			else files.push(name);
		}
		return { fields, files };
	}
	if (type.startsWith("application/json")) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(new TextDecoder().decode(bytes));
		} catch {
			return undefined;
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		for (const [name, value] of Object.entries(parsed)) {
			if (typeof value === "string") fields[name] = value;
			else if (typeof value === "number" || typeof value === "boolean")
				fields[name] = String(value);
			else if (Array.isArray(value) && value.every((one) => typeof one === "string"))
				fields[name] = value as string[];
			else return undefined;
		}
		return { fields, files };
	}
	return undefined;
}

const hex = (bytes: ArrayBuffer) =>
	[...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** A UUID (version 8) made from text: the same text, the same id. */
export async function uuidFrom(text: string): Promise<string> {
	const digest = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
	const variant = ((Number.parseInt(digest[16] as string, 16) & 0x3) | 0x8).toString(16);
	return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

/**
 * A submission's id: from its Turnstile token, which is good once, so the
 * same token is the same submission; else from the sender's
 * `Idempotency-Key`; else new.
 */
export async function submissionId(
	projectToken: string,
	form: string,
	token: string | undefined,
	request: Request,
): Promise<string> {
	if (token) return uuidFrom(`turnstile\0${projectToken}\0${form}\0${token}`);
	const key = request.headers.get("idempotency-key")?.trim();
	if (key && key.length <= 200) return uuidFrom(`key\0${projectToken}\0${form}\0${key}`);
	return crypto.randomUUID();
}

/** What Turnstile said of a token. */
export interface TurnstileVerdict {
	turnstile: "passed" | "failed" | "missing" | "unchecked";
	errors?: string[];
}

/**
 * A Turnstile token checked: siteverify asked with the secret, the token,
 * the visitor's address and the submission's id as its idempotency key, so
 * asking again after a failed request is the same check; tried twice. Passed
 * only where siteverify says so and the challenge was solved on this site.
 * Where siteverify cannot be had, `unchecked`: the honeypot and the rate
 * still hold, and a form that requires Turnstile counts it spam.
 */
export async function verifyTurnstile(
	token: string | undefined,
	options: { secret: string; address: string | null; idempotencyKey: string; host: string },
	send: typeof fetch = globalThis.fetch,
): Promise<TurnstileVerdict> {
	if (token === undefined || token === "") return { turnstile: "missing" };
	if (token.length > TURNSTILE_TOKEN_MAX)
		return { turnstile: "failed", errors: ["invalid-input-response"] };
	const body = {
		secret: options.secret,
		response: token,
		idempotency_key: options.idempotencyKey,
		...(options.address ? { remoteip: options.address } : {}),
	};
	for (let attempt = 1; attempt <= 2; attempt++) {
		let answer: { success?: unknown; hostname?: unknown; "error-codes"?: unknown };
		try {
			const response = await send(SITEVERIFY_URL, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			if (response.status >= 500) throw new Error(`siteverify answered ${response.status}`);
			answer = (await response.json()) as typeof answer;
		} catch {
			continue;
		}
		const errors = Array.isArray(answer["error-codes"])
			? answer["error-codes"].filter((code): code is string => typeof code === "string")
			: [];
		// Its own failure, or the site's secret: no verdict on the visitor.
		if (errors.includes("internal-error")) continue;
		if (errors.some((code) => code.includes("secret"))) return { turnstile: "unchecked", errors };
		if (answer.success !== true) return { turnstile: "failed", errors };
		if (typeof answer.hostname !== "string" || !oneSite(answer.hostname, options.host))
			return { turnstile: "failed", errors: ["hostname-mismatch"] };
		return { turnstile: "passed" };
	}
	return { turnstile: "unchecked", errors: ["siteverify-unavailable"] };
}

/** A path on the site, never another site: `/thanks`. */
const sitePath = (value: string): boolean =>
	/^\/(?![/\\])[^\s]*$/u.test(value) && value.length <= 2_000;

/**
 * A path on the site as a `Location` carries it: percent-encoded as a URL
 * writes it, so `/café` or `/お礼` is a header a response can hold, never a
 * value that throws after the submission was kept. None where what a URL
 * makes of it starts with two slashes, as `/.//evil.example` does once its
 * dot segment is gone: a browser reads that `Location` as another host.
 */
function asLocation(path: string): string | undefined {
	const base = "https://site.invalid";
	if (!URL.canParse(path, base)) return undefined;
	const url = new URL(path, base);
	if (url.origin !== base || url.pathname.startsWith("//")) return undefined;
	return `${url.pathname}${url.search}${url.hash}`;
}

/** An explicit destination, with the page's choice taking precedence. */
function nextOf(next: string | undefined, redirect: string | null): string | undefined {
	for (const path of [next, redirect]) {
		const location = path && sitePath(path) ? asLocation(path) : undefined;
		if (location) return location;
	}
	return undefined;
}

/** The page the form came from, falling back to the site's home page. */
function backTo(request: Request): string {
	const referer = request.headers.get("referer");
	if (referer && URL.canParse(referer)) {
		const page = new URL(referer);
		if (page.host === new URL(request.url).host) {
			// Its path as a browser reads it alone: `https://site.example//evil.example` came from the site, and names another.
			const location = asLocation(`${page.pathname}${page.search}`);
			if (location) return location;
		}
	}
	return "/";
}

/** The result of a form posted without script, with a way back to the site. */
function resultPage(
	status: number,
	message: string,
	back: string,
	headers: Record<string, string> = {},
) {
	const escape = (text: string) =>
		text
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;")
			.replaceAll('"', "&quot;");
	const title = status === 200 ? escape(message) : "Not sent";
	return new Response(
		`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<main style="margin:18vh auto;padding:0 1.5rem;max-width:32rem;font:1rem/1.5 system-ui,sans-serif">
<h1 style="font-size:1.75rem;line-height:1.2;letter-spacing:-.025em">${title}</h1>
${status === 200 ? "" : `<p>${escape(message)}</p>`}
<a href="${escape(back)}">Go back</a>
</main>
</html>`,
		{
			status,
			headers: {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store",
				...headers,
			},
		},
	);
}

const MESSAGES: Record<number, string> = {
	400: "The form could not be read.",
	403: "This form does not take this submission.",
	404: "This form is not taking submissions.",
	413: "The form sent too much.",
	429: "Too many submissions from here. Try again in a few minutes.",
	503: "The form could not be sent just now. Try again in a moment.",
};

/** A refusal, as the sender asked: JSON for a `fetch`, a page for a form. */
function refusal(
	request: Request,
	json: boolean,
	status: number,
	code: string,
	headers: Record<string, string> = {},
): Response {
	const message =
		code === "form_changed"
			? "This form has changed. Your answers were not saved. Reload the form and try again."
			: code === "required_answer" || code === "invalid_answer"
				? "Check your answers and fill in all required fields before sending."
				: (MESSAGES[status] ?? (MESSAGES[503] as string));
	if (json)
		return Response.json(
			{ ok: false, error: code, detail: message },
			{ status, headers: { "cache-control": "no-store", ...headers } },
		);
	return resultPage(status, message, backTo(request), headers);
}

/** Of the visitor's flags as decided here, each an experiment split them in, at its variant's key. */
export function variantKeysOf(flags: Record<string, unknown>): Record<string, string> {
	const keys: Record<string, string> = {};
	for (const [key, record] of Object.entries(flags)) {
		const variant = (record as { metadata?: { variant_key?: unknown } } | null)?.metadata
			?.variant_key;
		if (typeof variant === "string" && variant !== "") keys[key] = variant;
	}
	return keys;
}

/**
 * A form posted to the site's own address (`<base>/f/<form>`, or
 * `/f/<form>/agent`): read, its honeypot and Turnstile token checked, handed
 * to the deployment, and answered as the sender asked. A person's
 * submission, not spam, is recorded as `form_submitted` behind the answer.
 */
export async function submitForm(
	request: Request,
	asked: FormRoute,
	options: { projectToken: string; forms?: FormsOptions | undefined },
	io: FormIo,
	at: number = Date.now(),
): Promise<Response> {
	const json = wantsJson(request);
	const allow = asked.sent ? "GET" : "POST";
	if (request.method !== allow) return new Response(null, { status: 405, headers: { allow } });
	if (!FORM_ID.test(asked.form)) return refusal(request, json, 404, "unknown_form");
	if (asked.sent) {
		const response = await io
			.intake({
				api_key: options.projectToken,
				form: asked.form,
				read_confirmation: true,
			})
			?.catch(() => undefined);
		const body = response?.ok
			? ((await response.json().catch(() => null)) as { message?: unknown } | null)
			: null;
		const message = typeof body?.message === "string" ? body.message.trim() : "";
		return resultPage(200, message || "Thanks, we got it", backTo(request));
	}
	const host = new URL(request.url).host;
	// A form of another site's posting here is none of this site's: by its `Origin`, and where
	// that says nothing, by what the browser says of the page, which no page can change. A page
	// makes its own `Origin` null with a sandboxed frame or `Referrer-Policy: no-referrer`, and
	// the site's own form posts null under that policy too, so null alone refuses no one.
	const origin = request.headers.get("origin");
	const unsaid = origin === null || origin === "" || origin === "null";
	if (
		unsaid
			? request.headers.get("sec-fetch-site") === "cross-site"
			: !URL.canParse(origin) || !oneSite(new URL(origin).host, host)
	)
		return refusal(request, json, 403, "cross_site");
	const read = await fieldsOf(request);
	if (read === "too_large") return refusal(request, json, 413, "too_large");
	if (!read) return refusal(request, json, 400, "unreadable");
	const { fields } = read;
	const single = (name: string) => {
		const value = fields[name];
		return Array.isArray(value) ? value[0] : value;
	};
	const honeypot = (single(HONEYPOT_FIELD) ?? "").trim() !== "";
	const token = asked.agent ? undefined : single(TURNSTILE_FIELD)?.trim() || undefined;
	const id = await submissionId(options.projectToken, asked.form, token, request);
	const address = request.headers.get("cf-connecting-ip");
	const secret = options.forms?.turnstileSecret ?? io.turnstileSecret;
	const verdict: TurnstileVerdict =
		asked.agent || !secret
			? { turnstile: "unchecked" }
			: await verifyTurnstile(
					token,
					{ secret, address, idempotencyKey: id, host },
					options.forms?.siteverify,
				);
	const cf = (request as { cf?: { botManagement?: { signedAgent?: unknown }; country?: unknown } })
		.cf;
	const visitor = await io
		.visitor()
		.catch(() => ({ saysNo: false }) as Awaited<ReturnType<FormIo["visitor"]>>);
	const next = single(NEXT_FIELD);
	const kept: Fields = {};
	for (const [name, value] of Object.entries(fields)) {
		if (name.startsWith("_") || name === TURNSTILE_FIELD) continue;
		kept[name] = value;
	}
	const referer = request.headers.get("referer");
	const page =
		referer && URL.canParse(referer) && oneSite(new URL(referer).host, host) ? referer : undefined;
	const handed = io.intake({
		api_key: options.projectToken,
		form: asked.form,
		id,
		agent: asked.agent,
		fields: kept,
		checks: {
			honeypot,
			turnstile: verdict.turnstile,
			...(verdict.errors ? { turnstile_errors: verdict.errors } : {}),
			...(asked.agent && cf?.botManagement?.signedAgent === true ? { signed_agent: true } : {}),
		},
		visitor: {
			...(visitor.distinctId ? { distinct_id: visitor.distinctId } : {}),
			...(address ? { address } : {}),
			...(typeof cf?.country === "string" ? { country: cf.country } : {}),
		},
		page: page ? { url: page } : {},
	});
	if (!handed) return refusal(request, json, 503, "no_deployment");
	let answered: Response;
	try {
		answered = await handed;
	} catch {
		return refusal(request, json, 503, "unavailable");
	}
	if (!answered.ok) {
		const said = (await answered.json().catch(() => null)) as { code?: unknown } | null;
		const code = typeof said?.code === "string" ? said.code : "refused";
		const retry = answered.headers.get("retry-after");
		const status = [400, 403, 404, 413, 429].includes(answered.status) ? answered.status : 503;
		return refusal(request, json, status, code, retry ? { "retry-after": retry } : {});
	}
	const answer = (await answered.json()) as {
		status: "accepted" | "duplicate" | "spam";
		id: string;
		spam?: string;
		record: boolean;
		confirmation?: boolean;
		redirect: string | null;
		form_name: string;
		fields: string[];
	};
	if (answer.record && !visitor.saysNo) {
		io.waitUntil(
			(async () => {
				const variants = await io.variants().catch(() => ({}));
				await io.capture({
					event: FORM_SUBMITTED,
					uuid: answer.id,
					timestamp: new Date(at).toISOString(),
					...(visitor.distinctId ? { distinct_id: visitor.distinctId } : {}),
					properties: {
						form_id: asked.form,
						form_name: answer.form_name,
						$form_fields: answer.fields,
						$form_submission_id: answer.id,
						...(page ? { $current_url: page } : {}),
						...(visitor.sessionId ? { $session_id: visitor.sessionId } : {}),
						...(Object.keys(variants).length > 0 ? { $feature_variants: variants } : {}),
						$lib: FORMS_LIBRARY,
						$process_person_profile: false,
					},
				});
			})().catch(() => undefined),
		);
	}
	const turnstileRefused = answer.spam === "turnstile";
	// A failed check can be retried. Other spam is answered as sent.
	if (turnstileRefused && (json || answer.confirmation)) {
		const detail = "The check did not pass. Please try again.";
		if (!json) return resultPage(403, detail, backTo(request));
		return Response.json(
			{ ok: false, error: "turnstile_failed", detail },
			{ status: 403, headers: { "cache-control": "no-store" } },
		);
	}
	if (json) {
		return Response.json({ ok: true, id: answer.id }, { headers: { "cache-control": "no-store" } });
	}
	// A fresh GET lets the visitor reload the confirmation without posting twice.
	const location =
		nextOf(next, answer.redirect) ??
		(answer.confirmation ? `./${asked.form}/sent` : backTo(request));
	return new Response(null, {
		status: 303,
		headers: { location, "cache-control": "no-store" },
	});
}
