/**
 * Forms (API.md §5.65): a site's own HTML form
 * posted to its own address, `/_p/f/<form>`, checked by its Worker
 * (`@plovent/worker`'s `forms.ts`: honeypot, Turnstile) and handed to the
 * deployment, which holds each sender to its rate, keeps the submission in
 * the customer's own account, sealed, and tells the project's form
 * destinations. Its counterpart in analytics, `form_submitted`, carries no
 * value at all, and is recorded by the site's Worker as the visitor's.
 *
 * Decisions:
 * - **Spam, by signal.** A honeypot hit (`honeypot`), a failed Turnstile
 *   token, or a missing one where the form takes Turnstile (`required`, or
 *   `auto` once a token from its page has passed: a Worker's one secret is
 *   every form's, and a page without the widget sends none), and text
 *   carrying many links or link markup (`content`) are stored, apart, for
 *   `spam_retention_days` (30 unless set), so a person can see what was held
 *   back and mark it not spam; never forwarded, never an event. A sender over
 *   its rate is refused (429) and kept nowhere: storing a flood is what the
 *   rate stops. Netlify drops honeypot hits unseen; here a password manager
 *   filling the honeypot is a person's message found again.
 * - **Agents' submissions** come by a path of their own (`/_p/f/<form>/agent`),
 *   with no Turnstile and a tighter rate, marked `agent: true`; a form takes
 *   them only from agents Cloudflare checked the Web Bot Auth signature of
 *   (`"signed"`, the default), from anyone (`"any"`), or none (`"off"`). The
 *   agents' path is no way around Turnstile: an unsigned agent's is spam
 *   where the form requires Turnstile, and elsewhere kept and never
 *   forwarded, for a person to look at, as anyone can post to that path and
 *   say they are an agent. Whether a signed one is a lead, decided: it is
 *   stored and forwarded, marked, and makes no `form_submitted` event, so no
 *   conversion metric counts it unless a person says so.
 * - **Values encrypted at rest** with `ENCRYPTION_KEY`, bound to the
 *   submission; without the key no form takes a submission. Its email
 *   addresses are kept as keyed hashes for erasure by address.
 * - **Never a card number or SSN**: a field named like one (`cc-number`,
 *   `card_number`, `cvv`, `ssn`, `iban`, `account_number`…) or holding a
 *   Luhn-valid card number or an SSN-shaped value is replaced by
 *   `[redacted]`, and one written inside other text has that run replaced,
 *   before anything is kept or sent, unless the form names the field in
 *   `unredacted_fields`. A form declared `sensitive` (health, financial,
 *   children's data) is refused: Plovent's forms are not built for those
 *   duties, as Coframe's are not.
 * - **Email to verified addresses only**: an address is emailed a
 *   confirmation link (`POST /v0/forms/addresses`), and only one confirmed
 *   may receive a form's submissions.
 * - **Skipped**: Google Sheets (the credential would be a person's Google
 *   account, an OAuth app Plovent does not have); autoresponders (an email
 *   to whoever typed an address into the form, which turns the site into a
 *   sender to strangers).
 */

import {
	type EmailSender,
	FORM_SUBMISSION,
	FORM_SUBMISSION_NOTICE,
	isEmailAddress,
	noticeFunction,
	type InternalEvent,
	sealFormValues,
	type StoredHogFunction,
} from "@plovent/destinations";
import type { SecretBox } from "@plovent/secrets";
import { ApiError, invalid, json, notConfigured, notFound } from "./errors.ts";
import { MAX_SUCCESS_MESSAGE } from "@plovent/schema/forms";
import { layoutFrom, layoutNames } from "./formlayout.ts";
import {
	type FormAddress,
	type FormLimit,
	type FormStore,
	type SpamVerdict,
	type StoredForm,
	type StoredSubmission,
	type SubmissionView,
	submissionBinding,
} from "./formstore.ts";

/** Where a site's Worker hands a submission to the deployment, below `/posthog`. */
export const FORM_INTAKE_PATH = "/posthog/form";

/** A form's id: what its address names, `/_p/f/<id>`. */
export const FORM_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Ids a form may not take: the API's own paths under `/v0/forms`. */
const RESERVED_IDS = new Set(["submissions", "addresses", "export", "erase"]);

/** The most fields a submission keeps, and each one's name and value. */
export const MAX_FIELDS = 50;
export const MAX_FIELD_NAME = 100;
export const MAX_FIELD_VALUE = 10_000;
/** The most bytes of values a submission keeps, all told. */
export const MAX_SUBMISSION_BYTES = 64 * 1024;

export const DEFAULT_RETENTION_DAYS = 90;
export const DEFAULT_SPAM_RETENTION_DAYS = 30;
export const MAX_RETENTION_DAYS = 730;

const DAY_MS = 86_400_000;

/**
 * A visitor's rate, by address and form: ten in ten minutes, enough for a
 * person sending again after a mistake; a form's, from everyone, sixty a
 * minute. An agent's: three in ten minutes from one address, thirty an hour
 * a form. Spam counts toward its sender's own rate and a form's spam of its
 * own, never toward the form's: a bot filling the honeypot from many
 * addresses fills the spam's, and people still send.
 */
export const FORM_LIMITS = {
	visitor: { window_ms: 10 * 60_000, max: 10 },
	form: { window_ms: 60_000, max: 60 },
	agent: { window_ms: 10 * 60_000, max: 3 },
	agents: { window_ms: 3_600_000, max: 30 },
	spam: { window_ms: 60_000, max: 60 },
} as const;

/** What a value redacted reads as. */
export const REDACTED = "[redacted]";

/** Fields the Worker and forms read, never kept: the honeypot, Turnstile's and the redirect. */
const CONTROL_FIELDS = new Set([
	"cf-turnstile-response",
	"g-recaptcha-response",
	"h-captcha-response",
]);

/** What the deployment gives the forms routes and the intake (`apps/edge-self`). */
export interface FormsDeps {
	/** The project's forms object. */
	store(project: string): FormStore;
	/** What seals submissions' values; null where `ENCRYPTION_KEY` is not set, and no form takes any. */
	box: SecretBox | null;
	/** An email address's keyed hash in the project, for erasure by address; null without the key. */
	emailKey: ((project: string, email: string) => Promise<string>) | null;
	/** Hands `$form_submission` to the project's form destinations, queued. */
	internal?: ((project: string, event: InternalEvent) => Promise<unknown>) | undefined;
	/** The Email Service, for an address's confirmation link. */
	email?: EmailSender | undefined;
}

/** Who asks, and of which project. */
export interface FormsAsked {
	deps: FormsDeps | undefined;
	project: string;
	caller: { id: string };
	now: number;
}

function depsOf(asked: { deps: FormsDeps | undefined }): FormsDeps {
	if (!asked.deps) {
		throw notConfigured(
			"forms need the FORMS Durable Object, which this deployment has not bound (API.md §5.65)",
		);
	}
	return asked.deps;
}

function boxOf(deps: FormsDeps): SecretBox {
	if (!deps.box) {
		throw notConfigured(
			"forms keep what people wrote sealed by ENCRYPTION_KEY, which this deployment has not set: `wrangler secret put ENCRYPTION_KEY`",
		);
	}
	return deps.box;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// Definitions.

/** A form as the API answers it. */
export function formJson(
	form: StoredForm,
	counts?: { inbox: number; spam: number; agent: number },
) {
	return {
		id: form.id,
		name: form.name,
		enabled: form.enabled,
		action: `/_p/f/${form.id}`,
		agent_action: form.agents === "off" ? null : `/_p/f/${form.id}/agent`,
		turnstile: form.turnstile,
		// Whether a token from its page has passed: `auto` asks every submission for one from then on.
		turnstile_seen_at:
			typeof form.turnstile_seen_at === "number"
				? new Date(form.turnstile_seen_at).toISOString()
				: null,
		agents: form.agents,
		retention_days: form.retention_days,
		spam_retention_days: form.spam_retention_days,
		redirect: form.redirect,
		success_message: form.success_message ?? null,
		fields: form.fields,
		// One made before layouts has none.
		layout: form.layout ?? null,
		unredacted_fields: form.unredacted_fields,
		created_at: new Date(form.created_at).toISOString(),
		created_by: form.created_by,
		updated_at: new Date(form.updated_at).toISOString(),
		...(counts ? { submissions: counts } : {}),
	};
}

const FORM_KEYS = new Set([
	"id",
	"name",
	"enabled",
	"turnstile",
	"agents",
	"retention_days",
	"spam_retention_days",
	"redirect",
	"success_message",
	"fields",
	"layout",
	"unredacted_fields",
	"sensitive",
	"updated_at",
]);

function days(value: unknown, attr: string): number {
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < 1 ||
		value > MAX_RETENTION_DAYS
	)
		throw invalid("invalid_value", `a whole number of days, 1 to ${MAX_RETENTION_DAYS}`, attr);
	return value;
}

function names(value: unknown, attr: string): string[] {
	if (!Array.isArray(value) || value.length > MAX_FIELDS)
		throw invalid("invalid_value", `a list of at most ${MAX_FIELDS} field names`, attr);
	return value.map((name, at) => {
		if (typeof name !== "string" || !fieldNameOk(name))
			throw invalid(
				"invalid_value",
				"a field's name, 1 to 100 printable characters",
				`${attr}[${at}]`,
			);
		return name;
	});
}

/** A path on the site a form's no-script submission is sent to after: `/thanks`, never another site. */
export function sitePath(value: string): boolean {
	return /^\/(?![/\\])[^\s]*$/u.test(value) && value.length <= 2_000;
}

/** A form's definition from a request: new where `current` is null, else changed. */
export function formFrom(
	body: unknown,
	current: StoredForm | null,
	writer: { by: string; now: number },
): StoredForm {
	if (!isObject(body)) throw invalid("invalid_input", "a form is a JSON object");
	for (const key of Object.keys(body))
		if (!FORM_KEYS.has(key)) throw invalid("unknown_field", `a form has no \`${key}\``, key);
	if (body.sensitive === true) {
		throw new ApiError(422, {
			type: "validation_error",
			code: "sensitive_form",
			detail:
				"Plovent's forms take no health, financial-account or children's data: what such data needs (HIPAA, GLBA, COPPA and the like) is not what they are built for. Collect it with a service made for it.",
			attr: "sensitive",
		});
	}
	const id = current?.id ?? body.id;
	if (typeof id !== "string" || !FORM_ID.test(id) || RESERVED_IDS.has(id))
		throw invalid(
			"invalid_value",
			"a form's id: lower-case letters, digits, `-` and `_`, 1 to 64, not `submissions`, `addresses`, `export` or `erase`",
			"id",
		);
	if (current && body.id !== undefined && body.id !== current.id)
		throw invalid("invalid_value", "a form's id cannot be changed", "id");
	const name = body.name ?? current?.name ?? id;
	if (typeof name !== "string" || name.trim() === "" || name.length > 200)
		throw invalid("invalid_value", "a name, 1 to 200 characters", "name");
	const pick = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
		const value = body[key] ?? (current?.[key as keyof StoredForm] as T | undefined) ?? fallback;
		if (typeof value !== "string" || !allowed.includes(value as T))
			throw invalid(
				"invalid_choice",
				`one of ${allowed.map((one) => `\`${one}\``).join(", ")}`,
				key,
			);
		return value as T;
	};
	const enabled = body.enabled ?? current?.enabled ?? true;
	if (typeof enabled !== "boolean") throw invalid("invalid_value", "true or false", "enabled");
	const redirect = body.redirect === undefined ? (current?.redirect ?? null) : body.redirect;
	if (redirect !== null && (typeof redirect !== "string" || !sitePath(redirect)))
		throw invalid("invalid_value", "a path on the site, such as `/thanks`, or null", "redirect");
	const successMessage =
		body.success_message === undefined ? (current?.success_message ?? null) : body.success_message;
	if (
		successMessage !== null &&
		(typeof successMessage !== "string" || successMessage.trim().length > MAX_SUCCESS_MESSAGE)
	)
		throw invalid(
			"invalid_value",
			`text up to ${MAX_SUCCESS_MESSAGE} characters, or null`,
			"success_message",
		);
	const layout =
		body.layout === undefined
			? (current?.layout ?? null)
			: body.layout === null
				? null
				: layoutFrom(body.layout, fieldNameOk);
	const asked = layout ? layoutNames(layout) : [];
	const fields =
		body.fields === undefined
			? // A layout sent alone is what the form keeps.
				body.layout && layout
				? names(asked, "layout.blocks")
				: (current?.fields ?? null)
			: body.fields === null
				? null
				: names(body.fields, "fields");
	const lost = fields && asked.find((name) => !fields.includes(name));
	if (lost !== undefined && lost !== null)
		throw invalid(
			"invalid_value",
			`the form's layout asks for \`${lost}\`, which \`fields\` would drop: name it, change the layout, or send \`"layout": null\``,
			"fields",
		);
	return {
		id,
		name: name.trim(),
		enabled,
		turnstile: pick("turnstile", ["auto", "required", "off"] as const, "auto"),
		agents: pick("agents", ["any", "signed", "off"] as const, "signed"),
		retention_days:
			body.retention_days === undefined
				? (current?.retention_days ?? DEFAULT_RETENTION_DAYS)
				: days(body.retention_days, "retention_days"),
		spam_retention_days:
			body.spam_retention_days === undefined
				? (current?.spam_retention_days ?? DEFAULT_SPAM_RETENTION_DAYS)
				: days(body.spam_retention_days, "spam_retention_days"),
		redirect,
		success_message: successMessage?.trim() || null,
		fields,
		layout,
		unredacted_fields:
			body.unredacted_fields === undefined
				? (current?.unredacted_fields ?? [])
				: names(body.unredacted_fields, "unredacted_fields"),
		created_at: current?.created_at ?? writer.now,
		created_by: current?.created_by ?? writer.by,
		updated_at: writer.now,
		...(typeof current?.turnstile_seen_at === "number"
			? { turnstile_seen_at: current.turnstile_seen_at }
			: {}),
	};
}

/** Each form's counts, by inbox, spam and agents'. */
async function countsOf(store: FormStore) {
	const counts = new Map<string, { inbox: number; spam: number; agent: number }>();
	for (const row of await store.counts()) {
		const kept = counts.get(row.form) ?? { inbox: 0, spam: 0, agent: 0 };
		if (row.spam) kept.spam += row.count;
		else kept.inbox += row.count;
		if (row.agent) kept.agent += row.count;
		counts.set(row.form, kept);
	}
	return counts;
}

/** `GET /v0/forms`: the project's forms and their counts, and whether submissions can be kept. */
export async function listForms(asked: FormsAsked) {
	const deps = depsOf(asked);
	const store = deps.store(asked.project);
	const [forms, counts] = await Promise.all([store.listForms(), countsOf(store)]);
	return {
		results: forms.map((form) =>
			formJson(form, counts.get(form.id) ?? { inbox: 0, spam: 0, agent: 0 }),
		),
		encryption: deps.box !== null,
		email: deps.email !== undefined,
	};
}

export async function getForm(asked: FormsAsked, id: string) {
	const store = depsOf(asked).store(asked.project);
	const form = await store.getForm(id);
	if (!form) throw notFound(`there is no form \`${id}\``);
	const counts = await countsOf(store);
	return formJson(form, counts.get(id) ?? { inbox: 0, spam: 0, agent: 0 });
}

export async function createForm(asked: FormsAsked, body: unknown) {
	const store = depsOf(asked).store(asked.project);
	const form = formFrom(body, null, { by: asked.caller.id, now: asked.now });
	if (await store.getForm(form.id))
		throw new ApiError(409, {
			type: "invalid_request",
			code: "conflict",
			detail: `there is a form \`${form.id}\` already: PATCH /v0/forms/${form.id} changes it`,
		});
	if (!(await store.putForm(form, null)))
		throw new ApiError(409, {
			type: "invalid_request",
			code: "conflict",
			detail: `the form \`${form.id}\` was made meanwhile`,
		});
	return formJson(form, { inbox: 0, spam: 0, agent: 0 });
}

export async function updateForm(asked: FormsAsked, id: string, body: unknown) {
	const store = depsOf(asked).store(asked.project);
	const current = await store.getForm(id);
	if (!current) throw notFound(`there is no form \`${id}\``);
	const form = formFrom(body, current, { by: asked.caller.id, now: asked.now });
	if (!(await store.putForm(form, current.updated_at)))
		throw new ApiError(409, {
			type: "invalid_request",
			code: "conflict",
			detail: `the form \`${id}\` changed meanwhile: read it again`,
		});
	return formJson(form);
}

/** Deletes a form and every submission it kept; how many. */
export async function deleteForm(asked: FormsAsked, id: string) {
	const store = depsOf(asked).store(asked.project);
	if (!(await store.getForm(id))) throw notFound(`there is no form \`${id}\``);
	return { deleted_submissions: await store.deleteForm(id) };
}

// ---------------------------------------------------------------------------
// The intake: what a site's Worker hands over.

/** What a site's Worker sends (`@plovent/worker`'s `forms.ts`), trusted as the site's own. */
export interface FormWire {
	form: string;
	id: string;
	agent: boolean;
	fields: Record<string, string | string[]>;
	checks: {
		honeypot: boolean;
		turnstile: "passed" | "failed" | "missing" | "unchecked";
		turnstile_errors?: string[];
		signed_agent?: boolean;
	};
	visitor: { distinct_id?: string; address?: string; country?: string };
	page: { url?: string; referrer?: string };
}

/** What the Worker is answered (`FormAnswer`): what it says to the sender, and whether it records the event. */
export interface FormAnswer {
	status: "accepted" | "duplicate" | "spam";
	id: string;
	spam?: SpamVerdict;
	/** Whether the Worker records `form_submitted`: a person's submission, not spam. */
	record: boolean;
	/** Show the built-in confirmation when no destination is set. */
	confirmation: boolean;
	redirect: string | null;
	form_name: string;
	fields: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const fieldNameOk = (name: string): boolean =>
	name.length >= 1 &&
	name.length <= MAX_FIELD_NAME &&
	// oxlint-disable-next-line no-control-regex -- control characters are what it refuses
	!/[\x00-\x1f\x7f]/u.test(name);

/** The wire, read: refused where it is not what the Worker sends. */
export function wireOf(body: unknown): FormWire {
	if (!isObject(body)) throw invalid("invalid_input", "a form submission is a JSON object");
	const { form, id, agent, fields, checks, visitor, page } = body;
	if (typeof form !== "string" || !FORM_ID.test(form))
		throw invalid("invalid_value", "a form's id", "form");
	if (typeof id !== "string" || !UUID.test(id)) throw invalid("invalid_value", "a UUID", "id");
	if (!isObject(fields)) throw invalid("invalid_value", "the fields, by name", "fields");
	if (!isObject(checks)) throw invalid("invalid_value", "the Worker's checks", "checks");
	const turnstile = checks.turnstile;
	if (
		turnstile !== "passed" &&
		turnstile !== "failed" &&
		turnstile !== "missing" &&
		turnstile !== "unchecked"
	)
		throw invalid("invalid_choice", "Turnstile's verdict", "checks.turnstile");
	const text = (value: unknown) =>
		typeof value === "string" && value.length <= 2_000 ? value : undefined;
	const read: FormWire["fields"] = {};
	for (const [name, value] of Object.entries(fields)) {
		if (typeof value === "string") read[name] = value;
		else if (Array.isArray(value) && value.every((one) => typeof one === "string"))
			read[name] = value as string[];
		else
			throw invalid(
				"invalid_value",
				"a field's value is text, or a list of text",
				`fields.${name}`,
			);
	}
	const seen = isObject(visitor) ? visitor : {};
	const at = isObject(page) ? page : {};
	return {
		form,
		id,
		agent: agent === true,
		fields: read,
		checks: {
			honeypot: checks.honeypot === true,
			turnstile,
			...(Array.isArray(checks.turnstile_errors)
				? {
						turnstile_errors: checks.turnstile_errors
							.filter((one): one is string => typeof one === "string")
							.slice(0, 8),
					}
				: {}),
			...(checks.signed_agent === true ? { signed_agent: true } : {}),
		},
		visitor: {
			...(text(seen.distinct_id) ? { distinct_id: text(seen.distinct_id) as string } : {}),
			...(text(seen.address) ? { address: text(seen.address) as string } : {}),
			...(text(seen.country) ? { country: text(seen.country) as string } : {}),
		},
		page: {
			...(text(at.url) ? { url: text(at.url) as string } : {}),
			...(text(at.referrer) ? { referrer: text(at.referrer) as string } : {}),
		},
	};
}

/** A field name that says it holds a card, its code, an SSN or a bank account. */
const SENSITIVE_NAME =
	/\b(?:cc ?(?:number|num|no|cvv|cvc|csc|exp)|card ?(?:number|num|no|cvv|cvc|code)|cardnumber|credit ?card|debit ?card|cvv2?|cvc2?|csc|ssn|social ?security(?: ?number)?|tax ?id|iban|routing ?number|account ?number|bank ?account)\b/u;

/** Whether a field's name says it holds a card number, an SSN or a bank account. */
export function sensitiveName(name: string): boolean {
	return SENSITIVE_NAME.test(
		name
			.toLowerCase()
			.replace(/[_\-.[\]]+/gu, " ")
			.replace(/([a-z])(?=number\b)/gu, "$1 "),
	);
}

/** Whether digits pass Luhn's check. */
function luhn(digits: string): boolean {
	let sum = 0;
	for (let at = 0; at < digits.length; at++) {
		let digit = Number(digits[digits.length - 1 - at]);
		if (at % 2 === 1) {
			digit *= 2;
			if (digit > 9) digit -= 9;
		}
		sum += digit;
	}
	return sum % 10 === 0;
}

/** Whether a value is a card number (13 to 19 digits, spaced or dashed, passing Luhn's) or an SSN (`123-45-6789`). */
export function sensitiveValue(value: string): boolean {
	const trimmed = value.trim();
	if (/^\d{3}-\d{2}-\d{4}$/u.test(trimmed)) return true;
	if (!/^[\d -]+$/u.test(trimmed)) return false;
	const digits = trimmed.replace(/[ -]/gu, "");
	return digits.length >= 13 && digits.length <= 19 && luhn(digits);
}

/** A run of digits, spaced or dashed, that is no part of a longer number or word. */
const DIGIT_RUN = /(?<![\p{L}\p{N}])\d(?:[ -]?\d){12,18}(?![\p{L}\p{N}])/gu;
const SSN_IN_TEXT = /(?<![\p{L}\p{N}-])\d{3}-\d{2}-\d{4}(?![\p{L}\p{N}-])/gu;

/**
 * Text with each card number (a run of 13 to 19 digits, spaced or dashed,
 * passing Luhn's) and SSN (`123-45-6789`) written inside it replaced by
 * `[redacted]`: "my card is 4242 4242 4242 4242, thanks". Null where it
 * holds none.
 */
export function redactedText(value: string): string | null {
	let changed = false;
	const text = value
		.replace(DIGIT_RUN, (run) => {
			if (!luhn(run.replace(/[ -]/gu, ""))) return run;
			changed = true;
			return REDACTED;
		})
		.replace(SSN_IN_TEXT, () => {
			changed = true;
			return REDACTED;
		});
	return changed ? text : null;
}

/** Whether the values read as spam: many links, or link markup a person never types. */
export function contentSpam(values: readonly string[]): boolean {
	const text = values.join("\n");
	if (/\[url=|<a\s+href=|\[link=/iu.test(text)) return true;
	return (text.match(/https?:\/\//giu) ?? []).length > 3;
}

/** Validate the original answers before using the redacted values. */
function validateAnswers(form: StoredForm, fields: FormWire["fields"], dropped: string[]) {
	if (!form.layout) return;
	// A published page can outlive its layout. Never acknowledge a discarded answer.
	for (const name of dropped) {
		const value = fields[name];
		if (value === undefined || (Array.isArray(value) ? value.some(Boolean) : value !== ""))
			throw invalid(
				"form_changed",
				"The form has changed. Reload it before submitting again.",
				"fields",
			);
	}
	for (const block of form.layout.blocks) {
		if (!("name" in block)) continue;
		const value = Object.hasOwn(fields, block.name) ? fields[block.name] : undefined;
		const answers = value === undefined ? [] : Array.isArray(value) ? value : [value];
		const attr = `fields.${block.name}`;
		if (block.required && !answers.some((answer) => answer.trim()))
			throw invalid("required_answer", "This question needs an answer.", attr);
		if (block.type !== "checkboxes" && answers.length > 1)
			throw invalid("invalid_answer", "Send a single answer.", attr);
		for (const answer of answers) {
			if (!answer && !block.required && block.type !== "checkboxes") continue;
			if (
				(block.options && !block.options.includes(answer)) ||
				(block.type === "checkbox" && answer !== "yes") ||
				(block.type === "email" && !isEmailAddress(answer.trim())) ||
				(block.type === "url" && !URL.canParse(answer)) ||
				(block.type === "number" &&
					(!/^-?(?:\d+|\d*\.\d+)(?:[eE][+-]?\d+)?$/.test(answer) ||
						!Number.isFinite(Number(answer)))) ||
				(block.type === "date" &&
					(!/^\d{4}-\d{2}-\d{2}$/.test(answer) ||
						!Number.isFinite(Date.parse(answer)) ||
						new Date(answer).toISOString().slice(0, 10) !== answer))
			)
				throw invalid("invalid_answer", "Check the answer to this question.", attr);
		}
	}
}

/** The values to keep: the form's fields, none of the controls, card numbers and SSNs redacted. */
function keptFields(
	form: StoredForm,
	fields: FormWire["fields"],
): {
	values: Record<string, string | string[]>;
	redacted: string[];
	dropped: string[];
} {
	const values: Record<string, string | string[]> = {};
	const redacted: string[] = [];
	const dropped: string[] = [];
	let bytes = 0;
	const encoder = new TextEncoder();
	for (const [name, value] of Object.entries(fields)) {
		if (name.startsWith("_") || CONTROL_FIELDS.has(name)) continue;
		if (!fieldNameOk(name) || (form.fields !== null && !form.fields.includes(name))) {
			dropped.push(name.slice(0, MAX_FIELD_NAME));
			continue;
		}
		if (Object.keys(values).length >= MAX_FIELDS)
			throw invalid("too_many_fields", `a submission keeps at most ${MAX_FIELDS} fields`, "fields");
		const list = Array.isArray(value) ? value : [value];
		if (list.some((one) => one.length > MAX_FIELD_VALUE))
			throw invalid(
				"field_too_long",
				`a field's value is at most ${MAX_FIELD_VALUE} characters`,
				`fields.${name}`,
			);
		const unredacted = form.unredacted_fields.includes(name);
		const sensitive =
			!unredacted && (sensitiveName(name) || list.some((one) => sensitiveValue(one)));
		// A number written inside other text: that run alone, the rest of what they wrote kept.
		const inText = sensitive || unredacted ? list : list.map((one) => redactedText(one) ?? one);
		const within = !sensitive && !unredacted && inText.some((one, at) => one !== list[at]);
		if (sensitive || within) redacted.push(name);
		const kept = sensitive
			? REDACTED
			: within
				? Array.isArray(value)
					? inText
					: (inText[0] ?? "")
				: value;
		bytes += encoder.encode(JSON.stringify(kept)).byteLength;
		if (bytes > MAX_SUBMISSION_BYTES)
			throw invalid(
				"too_large",
				`a submission keeps at most ${MAX_SUBMISSION_BYTES} bytes`,
				"fields",
			);
		values[name] = kept;
	}
	return { values, redacted, dropped };
}

/** An IPv6 address's eight groups, its dotted IPv4 tail read as two; null for what is none. */
function ipv6Groups(address: string): number[] | null {
	let text = address.toLowerCase();
	const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(text);
	if (dotted) {
		const octets = dotted.slice(1).map(Number) as [number, number, number, number];
		if (octets.some((octet) => octet > 255)) return null;
		text = `${text.slice(0, dotted.index)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
	}
	const halves = text.split("::");
	if (halves.length > 2) return null;
	const part = (half: string | undefined) => (half ? half.split(":") : []);
	const left = part(halves[0]);
	const right = part(halves[1]);
	const missing = 8 - left.length - right.length;
	if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
	const groups = [...left, ...Array.from({ length: Math.max(0, missing) }, () => "0"), ...right];
	if (groups.some((group) => !/^[0-9a-f]{1,4}$/u.test(group))) return null;
	return groups.map((group) => Number.parseInt(group, 16));
}

/**
 * An address as the limits key it: an IPv4 address whole, one written as
 * IPv6 (`::ffff:203.0.113.9`) as the IPv4 address it is, and any other IPv6
 * address by its /48, which a site or a home is given and one machine walks
 * through at will.
 */
export function addressKey(address: string): string {
	const trimmed = address.trim();
	if (!trimmed.includes(":")) return trimmed;
	const groups = ipv6Groups(trimmed);
	if (!groups) return trimmed.toLowerCase();
	const [, , , , , mapped = 0, high = 0, low = 0] = groups;
	if (groups.slice(0, 5).every((group) => group === 0) && mapped === 0xffff)
		return [high >> 8, high & 255, low >> 8, low & 255].join(".");
	return `${groups
		.slice(0, 3)
		.map((group) => group.toString(16))
		.join(":")}::/48`;
}

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The limits a submission is held to: its address's for the form, an
 * agent's tighter; and the form's, or, for spam, the form's spam's, so that
 * spam never holds people back.
 */
async function limitsOf(project: string, wire: FormWire, spam: boolean): Promise<FormLimit[]> {
	const address = wire.visitor.address
		? await sha256Hex(`${project}\0${addressKey(wire.visitor.address)}`)
		: "unknown";
	const shared = spam
		? { key: `spam:${wire.form}`, ...FORM_LIMITS.spam }
		: wire.agent
			? { key: `agents:${wire.form}`, ...FORM_LIMITS.agents }
			: { key: `form:${wire.form}`, ...FORM_LIMITS.form };
	return wire.agent
		? [{ key: `agent:${wire.form}:${address}`, ...FORM_LIMITS.agent }, shared]
		: [{ key: `visitor:${wire.form}:${address}`, ...FORM_LIMITS.visitor }, shared];
}

/** Why a submission is spam, the first signal that says so; null for none. */
export function spamOf(
	form: StoredForm,
	wire: FormWire,
	values: readonly string[],
): SpamVerdict | null {
	if (wire.checks.honeypot) return "honeypot";
	if (!wire.agent) {
		const { turnstile } = wire.checks;
		// A token given and refused is never a person's, whatever the form takes.
		if (turnstile === "failed") return "turnstile";
		// None given: spam where the form requires one, or takes one and its page has sent one that
		// passed; until then `auto` takes none, as the Worker's secret is every form's, widget or not.
		if (
			turnstile === "missing" &&
			(form.turnstile === "required" ||
				(form.turnstile === "auto" && typeof form.turnstile_seen_at === "number"))
		)
			return "turnstile";
		if (turnstile === "unchecked" && form.turnstile === "required") return "turnstile";
	} else if (wire.checks.signed_agent !== true && form.turnstile === "required") {
		// Anyone may post to the agents' path: one no signature names is held to what the form requires.
		return "turnstile";
	}
	return contentSpam(values) ? "content" : null;
}

const flat = (value: string | string[]) => (Array.isArray(value) ? value.join(", ") : value);

/** A submission's values as text, a `name: value` a line, for a notice. */
export function fieldsText(values: Record<string, string | string[]>): string {
	return Object.entries(values)
		.map(([name, value]) => `${name}: ${flat(value)}`)
		.join("\n");
}

const refused = (
	status: number,
	code: string,
	detail: string,
	headers: Record<string, string> = {},
) =>
	new ApiError(
		status,
		{ type: status === 429 ? "throttled_error" : "permission_denied", code, detail },
		headers,
	);

/**
 * A submission the site's Worker handed over (`FORM_INTAKE_PATH`), for the
 * project its token names: held to its form, its rate and its checks, its
 * values sealed and kept, and told to the form's destinations where it is a
 * person's or an agent's and not spam. Answered with what the Worker says to
 * its sender (`FormAnswer`).
 */
export async function takeSubmission(
	deps: FormsDeps,
	project: string,
	body: unknown,
	now: number,
): Promise<Response> {
	try {
		const wire = wireOf(body);
		const store = deps.store(project);
		const form = await store.getForm(wire.form);
		if (!form || !form.enabled)
			throw new ApiError(404, {
				type: "invalid_request",
				code: "unknown_form",
				detail: `there is no form \`${wire.form}\` taking submissions: POST /v0/forms makes one`,
			});
		if (wire.agent && form.agents === "off")
			throw refused(403, "agents_refused", "this form takes no agents' submissions");
		if (wire.agent && form.agents === "signed" && wire.checks.signed_agent !== true)
			throw refused(
				403,
				"signed_agents_only",
				"this form takes submissions only from agents whose Web Bot Auth signature Cloudflare checked",
			);
		const box = boxOf(deps);
		const { values, redacted, dropped } = keptFields(form, wire.fields);
		const texts = Object.values(values).flatMap((value) =>
			Array.isArray(value) ? value : [value],
		);
		const spam = spamOf(form, wire, texts);
		if (!spam) validateAnswers(form, wire.fields, dropped);
		const emails = [
			...new Set(
				texts.map((text) => text.trim().toLowerCase()).filter((text) => isEmailAddress(text)),
			),
		];
		const emailKeys = deps.emailKey
			? await Promise.all(
					emails.map((email) =>
						(deps.emailKey as NonNullable<FormsDeps["emailKey"]>)(project, email),
					),
				)
			: [];
		const submission: StoredSubmission = {
			id: wire.id,
			form: form.id,
			at: now,
			expires_at: now + (spam ? form.spam_retention_days : form.retention_days) * DAY_MS,
			spam,
			agent: wire.agent,
			distinct_id: wire.visitor.distinct_id ?? null,
			sealed: await box.seal(values, submissionBinding(project, form.id, wire.id)),
			fields: Object.keys(values),
			meta: {
				...(wire.page.url ? { page_url: wire.page.url } : {}),
				...(wire.page.referrer ? { referrer: wire.page.referrer } : {}),
				...(wire.visitor.country ? { country: wire.visitor.country } : {}),
				turnstile: wire.checks.turnstile,
				...(wire.checks.turnstile_errors?.length
					? { turnstile_errors: wire.checks.turnstile_errors }
					: {}),
				...(wire.checks.signed_agent ? { signed_agent: true } : {}),
				...(redacted.length > 0 ? { redacted } : {}),
				...(dropped.length > 0 ? { dropped } : {}),
			},
		};
		const taken = await store.take({
			submission,
			email_keys: emailKeys,
			limits: await limitsOf(project, wire, spam !== null),
			now,
			...(form.turnstile === "auto" &&
			wire.checks.turnstile === "passed" &&
			typeof form.turnstile_seen_at !== "number"
				? { turnstile_seen: true }
				: {}),
		});
		if (taken.status === "limited") {
			const seconds = Math.max(1, Math.ceil(taken.retry_after_ms / 1000));
			throw refused(429, "rate_limited", "too many submissions from here: try again later", {
				"retry-after": String(seconds),
			});
		}
		const answer: FormAnswer = {
			status: taken.status === "duplicate" ? "duplicate" : spam ? "spam" : "accepted",
			id: wire.id,
			...(spam ? { spam } : {}),
			record: taken.status === "taken" && !spam && !wire.agent,
			confirmation: Boolean(form.layout) && !wire.agent,
			redirect: form.redirect,
			form_name: form.name,
			fields: submission.fields,
		};
		// Told once, where it is new and no spam: a signed agent's too, marked; an unsigned agent's
		// is anyone's to send, so kept for a person to look at and told nowhere.
		const unsignedAgent = wire.agent && wire.checks.signed_agent !== true;
		if (taken.status === "taken" && !spam && !unsignedAgent && deps.internal) {
			try {
				await deps.internal(project, {
					event: FORM_SUBMISSION,
					uuid: wire.id,
					timestamp: new Date(now).toISOString(),
					// What people wrote waits sealed in the queue and its dead letters: opened as it is sent.
					properties: await sealFormValues(
						box,
						project,
						submissionProperties(form, submission, values),
					),
				});
			} catch (error) {
				// Kept: a person finds it in the forms API. Its destinations were not told.
				console.error(
					"form submission not told to its destinations",
					error instanceof Error ? error.name : "error",
				);
			}
		}
		return json(answer);
	} catch (error) {
		if (error instanceof ApiError) return error.response();
		throw error;
	}
}

/** What `$form_submission` carries: the values, which only form destinations hear. */
export function submissionProperties(
	form: Pick<StoredForm, "id" | "name">,
	submission: Pick<StoredSubmission, "id" | "at" | "agent" | "meta">,
	values: Record<string, string | string[]>,
): Record<string, unknown> {
	return {
		form_id: form.id,
		form_name: form.name,
		submission_id: submission.id,
		submitted_at: new Date(submission.at).toISOString(),
		agent: submission.agent,
		submitted_by: submission.agent
			? submission.meta.signed_agent
				? "an agent (signed)"
				: "an agent"
			: "a visitor",
		fields: values,
		fields_text: fieldsText(values),
		page_url: typeof submission.meta.page_url === "string" ? submission.meta.page_url : "",
	};
}

// ---------------------------------------------------------------------------
// Submissions, read: values opened.

/** A submission as the API answers it, its values opened. */
async function submissionJson(box: SecretBox, project: string, submission: StoredSubmission) {
	let values: Record<string, string | string[]> | null;
	try {
		values = await box.open<Record<string, string | string[]>>(
			submission.sealed,
			submissionBinding(project, submission.form, submission.id),
		);
	} catch {
		values = null;
	}
	return {
		id: submission.id,
		form: submission.form,
		submitted_at: new Date(submission.at).toISOString(),
		expires_at: new Date(submission.expires_at).toISOString(),
		spam: submission.spam,
		agent: submission.agent,
		distinct_id: submission.distinct_id,
		fields: submission.fields,
		// Null where it cannot be opened: sealed under a key this deployment no longer holds.
		values,
		meta: submission.meta,
	};
}

export const MAX_PAGE = 100;

function cursorOf(value: string | null): { at: number; id: string } | undefined {
	if (!value) return undefined;
	const [at, id] = value.split("_");
	if (!at || !id || !/^\d+$/u.test(at) || !UUID.test(id))
		throw invalid("invalid_value", "a cursor this API gave", "before");
	return { at: Number(at), id };
}

/** `GET /v0/forms/submissions`: newest first, a page at a time, the inbox unless `view` says. */
export async function listSubmissions(asked: FormsAsked, url: URL) {
	const deps = depsOf(asked);
	const box = boxOf(deps);
	const view = (url.searchParams.get("view") ?? "inbox") as SubmissionView;
	if (!["inbox", "spam", "all"].includes(view))
		throw invalid("invalid_choice", "one of `inbox`, `spam`, `all`", "view");
	const form = url.searchParams.get("form") ?? undefined;
	const limit = Number(url.searchParams.get("limit") ?? 50);
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE)
		throw invalid("invalid_value", `1 to ${MAX_PAGE}`, "limit");
	const rows = await deps.store(asked.project).listSubmissions({
		...(form ? { form } : {}),
		view,
		before: cursorOf(url.searchParams.get("before")),
		limit: limit + 1,
	});
	const page = rows.slice(0, limit);
	const last = page[page.length - 1];
	return {
		results: await Promise.all(page.map((row) => submissionJson(box, asked.project, row))),
		next: rows.length > limit && last ? `${last.at}_${last.id}` : null,
	};
}

export async function getSubmission(asked: FormsAsked, id: string) {
	const deps = depsOf(asked);
	const found = await deps.store(asked.project).getSubmission(id);
	if (!found) throw notFound(`there is no submission \`${id}\``);
	return submissionJson(boxOf(deps), asked.project, found);
}

/** `PATCH /v0/forms/submissions/{id}`: `{spam: false}` moves one to the inbox, `{spam: true}` to spam. */
export async function markSubmission(asked: FormsAsked, id: string, body: unknown) {
	const deps = depsOf(asked);
	const store = deps.store(asked.project);
	if (!isObject(body) || typeof body.spam !== "boolean" || Object.keys(body).length !== 1)
		throw invalid("invalid_input", '`{"spam": true}` or `{"spam": false}`', "spam");
	const found = await store.getSubmission(id);
	if (!found) throw notFound(`there is no submission \`${id}\``);
	const form = await store.getForm(found.form);
	const daysKept = body.spam
		? (form?.spam_retention_days ?? DEFAULT_SPAM_RETENTION_DAYS)
		: (form?.retention_days ?? DEFAULT_RETENTION_DAYS);
	const verdict: SpamVerdict | null = body.spam ? (found.spam ?? "content") : null;
	await store.markSpam(id, verdict, found.at + daysKept * DAY_MS);
	return getSubmission(asked, id);
}

export async function deleteSubmission(asked: FormsAsked, id: string) {
	const deleted = await depsOf(asked).store(asked.project).deleteSubmissions([id]);
	if (deleted === 0) throw notFound(`there is no submission \`${id}\``);
}

/** The most rows an export carries. */
export const MAX_EXPORT = 10_000;

const csvCell = (value: string): string => {
	// A cell a spreadsheet would run as a formula is quoted as text (OWASP's CSV injection).
	const safe = /^[=+\-@\t\r]/u.test(value) ? `'${value}` : value;
	return /[",\n\r]/u.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

/** `GET /v0/forms/export`: every submission a form kept, as CSV (`format=csv`, the default) or JSON. */
export async function exportSubmissions(asked: FormsAsked, url: URL): Promise<Response> {
	const deps = depsOf(asked);
	const box = boxOf(deps);
	const form = url.searchParams.get("form");
	if (!form) throw invalid("missing_field", "the form to export", "form");
	const view = (url.searchParams.get("view") ?? "inbox") as SubmissionView;
	if (!["inbox", "spam", "all"].includes(view))
		throw invalid("invalid_choice", "one of `inbox`, `spam`, `all`", "view");
	const format = url.searchParams.get("format") ?? "csv";
	if (format !== "csv" && format !== "json")
		throw invalid("invalid_choice", "`csv` or `json`", "format");
	const store = deps.store(asked.project);
	const rows: StoredSubmission[] = [];
	let before: { at: number; id: string } | undefined;
	while (rows.length < MAX_EXPORT) {
		const page = await store.listSubmissions({ form, view, before, limit: MAX_PAGE });
		rows.push(...page);
		const last = page[page.length - 1];
		if (page.length < MAX_PAGE || !last) break;
		before = { at: last.at, id: last.id };
	}
	const opened = await Promise.all(
		rows.slice(0, MAX_EXPORT).map((row) => submissionJson(box, asked.project, row)),
	);
	const headers = {
		"cache-control": "no-store",
		"content-disposition": `attachment; filename="${form}-submissions.${format}"`,
	};
	if (format === "json") return json({ results: opened }, 200, headers);
	const columns = [...new Set(opened.flatMap((row) => row.fields))];
	const lines = [
		["id", "submitted_at", "spam", "agent", ...columns].map(csvCell).join(","),
		...opened.map((row) =>
			[
				row.id,
				row.submitted_at,
				row.spam ?? "",
				String(row.agent),
				...columns.map((column) => {
					const value = row.values?.[column];
					return value === undefined ? "" : flat(value);
				}),
			]
				.map(csvCell)
				.join(","),
		),
	];
	return new Response(`${lines.join("\r\n")}\r\n`, {
		headers: { "content-type": "text/csv; charset=utf-8", ...headers },
	});
}

/** `POST /v0/forms/erase`: every submission holding an email address, deleted, for a person who asks. */
export async function eraseByEmail(asked: FormsAsked, body: unknown) {
	const deps = depsOf(asked);
	if (!isObject(body) || typeof body.email !== "string" || !isEmailAddress(body.email.trim()))
		throw invalid("invalid_value", "an email address", "email");
	if (!deps.emailKey)
		throw notConfigured(
			"erasing by address needs ENCRYPTION_KEY, which keys each address a submission holds",
		);
	const key = await deps.emailKey(asked.project, body.email.trim().toLowerCase());
	return { deleted_submissions: await deps.store(asked.project).eraseEmailKeys([key]) };
}

// ---------------------------------------------------------------------------
// Destinations: made here alone, as `$form_submission` is reserved.

/** A form's destination as asked: a webhook, a Slack, Discord or Teams channel's, or verified addresses. */
export type FormDestinationRequest =
	| { type: "webhook"; webhook_url: string }
	| { type: "slack"; webhook_url: string }
	| { type: "discord" | "teams"; webhook_url: string }
	| { type: "email"; email_addresses: string[] };

const SLACK_WEBHOOK =
	/^https:\/\/hooks\.slack\.com\/(?:services|triggers|workflows)\/[A-Za-z0-9/_-]+$/u;
const DISCORD_WEBHOOK = /^https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/\S+$/u;

/** A destination request's body, read. */
export function destinationRequestOf(body: unknown): FormDestinationRequest {
	if (!isObject(body)) throw invalid("invalid_input", "a destination is a JSON object");
	const type = body.type;
	if (type === "email") {
		const listed = body.email_addresses;
		if (!Array.isArray(listed) || listed.length === 0 || listed.length > 50)
			throw invalid("invalid_value", "1 to 50 verified addresses", "email_addresses");
		const addresses = listed.map((one, at) => {
			const address = typeof one === "string" ? one.trim().toLowerCase() : "";
			if (!isEmailAddress(address))
				throw invalid("invalid_value", "an email address", `email_addresses[${at}]`);
			return address;
		});
		return { type, email_addresses: [...new Set(addresses)] };
	}
	if (type !== "webhook" && type !== "slack" && type !== "discord" && type !== "teams")
		throw invalid(
			"invalid_choice",
			"one of `webhook`, `slack`, `discord`, `teams`, `email`",
			"type",
		);
	const url = typeof body.webhook_url === "string" ? body.webhook_url.trim() : "";
	if (!URL.canParse(url) || new URL(url).protocol !== "https:")
		throw invalid("invalid_value", "an https URL", "webhook_url");
	if (type === "slack" && !SLACK_WEBHOOK.test(url))
		throw invalid(
			"invalid_value",
			"a Slack incoming webhook: https://hooks.slack.com/services/…",
			"webhook_url",
		);
	if (type === "discord" && !DISCORD_WEBHOOK.test(url))
		throw invalid(
			"invalid_value",
			"a Discord channel's webhook: https://discord.com/api/webhooks/…",
			"webhook_url",
		);
	return { type, webhook_url: url };
}

/** A Hog expression's text as Slack shows it: `&`, `<` and `>` escaped, so no visitor's text links or mentions. */
const slackText = (expression: string) =>
	`{replaceAll(replaceAll(replaceAll(concat(${expression}), '&', '&amp;'), '<', '&lt;'), '>', '&gt;')}`;

/** The properties a form's destinations are filtered by: its id. */
const formFilter = (form: string) => [
	{ key: "form_id", value: form, operator: "exact", type: "event" },
];

/** A form's destination as a hog function's body: an internal destination hearing `$form_submission` for the form. */
export function destinationBody(
	form: Pick<StoredForm, "id" | "name">,
	request: FormDestinationRequest,
): Record<string, unknown> {
	const about = { name: form.name, properties: formFilter(form.id) };
	if (request.type === "email" || request.type === "discord" || request.type === "teams")
		return noticeFunction(FORM_SUBMISSION_NOTICE, request, about);
	const filters = {
		source: "internal-events",
		events: [{ id: FORM_SUBMISSION, type: "events" }],
		properties: about.properties,
	};
	const body =
		request.type === "slack"
			? {
					text: `*New submission to ${slackText("event.properties.form_name")}*\n${slackText("event.properties.fields_text")}\nSent by ${slackText("event.properties.submitted_by")} from ${slackText("event.properties.page_url")}`,
				}
			: {
					form_id: "{event.properties.form_id}",
					form_name: "{event.properties.form_name}",
					submission_id: "{event.properties.submission_id}",
					submitted_at: "{event.properties.submitted_at}",
					agent: "{event.properties.agent}",
					fields: "{event.properties.fields}",
					page_url: "{event.properties.page_url}",
				};
	return {
		type: "internal_destination",
		enabled: true,
		filters,
		name: `Form — ${form.name} (submission) → ${request.type === "slack" ? "Slack" : "Webhook"}`,
		description: `Sends each submission to the form "${form.name}".`,
		template_id: "template-webhook",
		inputs: {
			url: { value: request.webhook_url },
			method: { value: "POST" },
			body: { value: body },
			headers: { value: { "Content-Type": "application/json" } },
		},
	};
}

/** A hog function, as the forms routes read one. */
export type FormFunction = StoredHogFunction;

/** The reserved events a form's destination may name: what the forms API makes them hear. */
export const FORM_DESTINATION_EVENTS: readonly string[] = [FORM_SUBMISSION];

/** Whether a function is a form's destination: an internal destination hearing `$form_submission` for it. */
export function isFormDestination(fn: StoredHogFunction, form: string): boolean {
	const filters = fn.filters as { events?: unknown; properties?: unknown } | null;
	const events = Array.isArray(filters?.events) ? filters.events : [];
	const properties = Array.isArray(filters?.properties) ? filters.properties : [];
	return (
		fn.type === "internal_destination" &&
		!fn.deleted &&
		events.some((event) => isObject(event) && event.id === FORM_SUBMISSION) &&
		properties.some(
			(property) => isObject(property) && property.key === "form_id" && property.value === form,
		)
	);
}

/** The addresses a form's email destination sends to: its `to` and each of its `cc`. */
export function addressesOf(fn: StoredHogFunction): string[] {
	const inputs = fn.inputs as Record<string, { value?: unknown } | undefined> | null;
	const message = inputs?.email?.value;
	if (!isObject(message)) return [];
	const to = isObject(message.to) && typeof message.to.email === "string" ? [message.to.email] : [];
	const cc = typeof message.cc === "string" ? message.cc.split(",") : [];
	return [...to, ...cc].map((one) => one.trim().toLowerCase()).filter((one) => one !== "");
}

/** Every address an email destination would send to that is not verified; empty where all are. */
export async function unverified(
	store: FormStore,
	addresses: readonly string[],
): Promise<string[]> {
	const verified = new Set(
		(await store.listAddresses()).filter((one) => one.verified_at !== null).map((one) => one.email),
	);
	return addresses.filter((address) => !verified.has(address));
}

// ---------------------------------------------------------------------------
// Addresses: verified by a link emailed to them.

/** How long an address's confirmation link lasts. */
export const ADDRESS_LINK_MS = 24 * 3_600_000;

const addressJson = (one: FormAddress) => ({
	email: one.email,
	verified: one.verified_at !== null,
	verified_at: one.verified_at === null ? null : new Date(one.verified_at).toISOString(),
	created_at: new Date(one.created_at).toISOString(),
	created_by: one.created_by,
});

export async function listAddresses(asked: FormsAsked) {
	return {
		results: (await depsOf(asked).store(asked.project).listAddresses()).map(addressJson),
	};
}

const base64url = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/u, "");

/**
 * `POST /v0/forms/addresses`: emails the address a link that confirms it,
 * a day long; once followed, the address may be a form's email destination.
 * The link's page asks for a click before it confirms, so a mail scanner
 * opening it confirms nothing.
 */
export async function addAddress(
	asked: FormsAsked,
	body: unknown,
	origin: string,
	projectNamed: boolean,
) {
	const deps = depsOf(asked);
	if (!deps.email)
		throw notConfigured(
			"confirming an address needs the Email Service: the EMAIL binding and EMAIL_FROM",
		);
	if (!isObject(body) || typeof body.email !== "string" || !isEmailAddress(body.email.trim()))
		throw invalid("invalid_value", "an email address", "email");
	const email = body.email.trim().toLowerCase();
	const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
	const store = deps.store(asked.project);
	const address = await store.putAddress(
		email,
		{ hash: await sha256Hex(token), expires_at: asked.now + ADDRESS_LINK_MS },
		asked.now,
		asked.caller.id,
	);
	const link = `${origin}/v0/forms/addresses/verify?token=${token}${projectNamed ? `&project=${encodeURIComponent(asked.project)}` : ""}`;
	await deps.email.send({
		from: deps.email.from,
		to: [email],
		subject: "Confirm this address for form submissions",
		text: `Someone asked for this address to be sent the submissions of forms on a site measured by Plovent (project ${asked.project}).\n\nConfirm it within a day:\n${link}\n\nIf you did not expect this, ignore this email: nothing is sent to you until it is confirmed.`,
		headers: { "Auto-Submitted": "auto-generated" },
	});
	return addressJson(address);
}

export async function removeAddress(asked: FormsAsked, email: string) {
	if (!(await depsOf(asked).store(asked.project).removeAddress(email.trim().toLowerCase())))
		throw notFound(`there is no address \`${email}\``);
}

const page = (title: string, body: string, status = 200) =>
	new Response(
		`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">${body}</body>`,
		{
			status,
			headers: {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store",
				"content-security-policy":
					"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
				"referrer-policy": "no-referrer",
				"x-frame-options": "DENY",
			},
		},
	);

const TOKEN = /^[A-Za-z0-9_-]{43}$/u;

/** `GET /v0/forms/addresses/verify`: the link's page, a button that confirms; nothing confirmed by opening it. */
export function verifyPage(url: URL): Response {
	const token = url.searchParams.get("token") ?? "";
	if (!TOKEN.test(token))
		return invalid("invalid_value", "not a link this API gave", "token").response();
	const action = `/v0/forms/addresses/verify${url.searchParams.get("project") ? `?project=${encodeURIComponent(url.searchParams.get("project") as string)}` : ""}`;
	return page(
		"Confirm this address",
		`<h1>Confirm this address</h1><p>It will be sent the submissions of the forms its destinations name.</p><form method="post" action="${action.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"><input type="hidden" name="token" value="${token}"><button type="submit">Confirm</button></form>`,
	);
}

/** `POST /v0/forms/addresses/verify`: the link's token confirms its address, once. */
export async function verifyAddress(
	deps: FormsDeps | undefined,
	project: string,
	request: Request,
	now: number,
): Promise<Response> {
	const form = await request.formData().catch(() => null);
	const token = form?.get("token");
	if (typeof token !== "string" || !TOKEN.test(token))
		return invalid("invalid_value", "not a link this API gave", "token").response();
	if (!deps)
		return notConfigured(
			"forms need the FORMS Durable Object, which this deployment has not bound (API.md §5.65)",
		).response();
	const email = await deps.store(project).verifyAddress(await sha256Hex(token), now);
	if (!email)
		return page(
			"Link expired",
			"<p>This link has expired or was used already. Ask for a new one.</p>",
			410,
		);
	return page(
		"Address confirmed",
		"<p>Confirmed: this address may now be sent form submissions.</p>",
	);
}

/**
 * Each email address's keyed hash in a project, for erasure by address: an
 * HMAC under a key HKDF derives from `ENCRYPTION_KEY` and the project, never
 * the address's plain hash, which a list of hashed addresses would join.
 */
export function formEmailKeyer(
	rootKeyBase64: string,
): (project: string, email: string) => Promise<string> {
	const encoder = new TextEncoder();
	const root = (async () => {
		const raw = Uint8Array.from(atob(rootKeyBase64.trim()), (char) => char.charCodeAt(0));
		return crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
	})();
	const keys = new Map<string, Promise<CryptoKey>>();
	return async (project, email) => {
		let key = keys.get(project);
		if (!key) {
			key = root.then((base) =>
				crypto.subtle.deriveKey(
					{
						name: "HKDF",
						hash: "SHA-256",
						salt: encoder.encode("plovent forms email erasure"),
						info: encoder.encode(`v1\0${project}`),
					},
					base,
					{ name: "HMAC", hash: "SHA-256", length: 256 },
					false,
					["sign"],
				),
			);
			keys.set(project, key);
		}
		const signed = await crypto.subtle.sign(
			"HMAC",
			await key,
			encoder.encode(email.trim().toLowerCase()),
		);
		return [...new Uint8Array(signed)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	};
}
