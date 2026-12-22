/**
 * A form as it is made and changed on the Forms page (API.md §5.65): what
 * was typed, what is wrong with it, what the API is sent, and the HTML to
 * paste on the site. Read without a page, so tested without one.
 */

import type { FormInput, FormSummary } from "../../lib/api.ts";

/** What was typed. */
export interface Draft {
	name: string;
	/** Its address's last part; blank while it follows the name. */
	id: string;
	/** The fields it takes, by comma or line. */
	fields: string;
	redirect: string;
	days: string;
	agents: FormSummary["agents"];
	turnstile: FormSummary["turnstile"];
}

export const EMPTY: Draft = {
	name: "",
	id: "",
	fields: "name, email, message",
	redirect: "",
	days: "90",
	agents: "signed",
	turnstile: "auto",
};

export const draftOf = (form: FormSummary): Draft => ({
	name: form.name,
	id: form.id,
	fields: (form.fields ?? []).join(", "),
	redirect: form.redirect ?? "",
	days: String(form.retention_days),
	agents: form.agents,
	turnstile: form.turnstile,
});

/** Ids the API keeps for its own paths under `/v0/forms`. */
const RESERVED = new Set(["submissions", "addresses", "export", "erase"]);

/** An address made of a name: "Contact us" is `contact-us`. */
export const idFrom = (name: string) =>
	name
		.normalize("NFKD")
		.toLowerCase()
		.replace(/\p{M}/gu, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+/, "")
		.slice(0, 64)
		.replace(/-+$/, "");

/** The address the form will have: as typed, else from its name. */
export const idOf = (draft: Draft) => draft.id.trim() || idFrom(draft.name);

/** The fields typed, each once; none for every field a page sends. */
export const fieldsOf = (draft: Draft): string[] => [
	...new Set(
		draft.fields
			.split(/[,\n]/)
			.map((field) => field.trim())
			.filter(Boolean),
	),
];

/** What is wrong, by field, in words for beside it; a name not typed yet is not said. */
export function problemsOf(
	draft: Draft,
	taken: readonly string[],
): Partial<Record<"id" | "fields" | "redirect" | "days", string>> {
	const problems: ReturnType<typeof problemsOf> = {};
	const id = idOf(draft);
	if (id !== "" && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id))
		problems.id = "Lower-case letters, digits, - and _, at most 64.";
	else if (RESERVED.has(id)) problems.id = "Plovent uses this one itself. Pick another.";
	else if (taken.includes(id)) problems.id = "Another form has this address.";
	else if (id === "" && draft.name.trim() !== "")
		problems.id = "Type one: none can be made from this name.";
	const fields = fieldsOf(draft);
	if (fields.length > 50) problems.fields = "At most 50 fields.";
	else if (fields.some((field) => field.length > 100))
		problems.fields = "A field's name is at most 100 characters.";
	else if (fields.some((field) => field.startsWith("_")))
		problems.fields = "Names that start with _ are Plovent's own and never kept.";
	const redirect = draft.redirect.trim();
	if (redirect !== "" && !/^\/(?![/\\])\S*$/u.test(redirect))
		problems.redirect = "A path on your site, such as /thanks.";
	const days = Number(draft.days);
	if (!Number.isInteger(days) || days < 1 || days > 730)
		problems.days = "A whole number of days, 1 to 730.";
	return problems;
}

/** What the API is sent; a new form's address beside it. */
export const inputOf = (draft: Draft): FormInput => {
	const fields = fieldsOf(draft);
	return {
		name: draft.name.trim(),
		fields: fields.length > 0 ? fields : null,
		redirect: draft.redirect.trim() || null,
		retention_days: Number(draft.days),
		agents: draft.agents,
		turnstile: draft.turnstile,
	};
};

const escape = (text: string) =>
	text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");

/** A field's label from its name: "first_name" is "First name". */
const labelOf = (field: string) => {
	const words = field.replace(/[_-]+/g, " ").trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The control a field's name suggests, for the person to change. */
function controlOf(field: string): string {
	const name = `name="${escape(field)}"`;
	if (/message|comment|question|details/i.test(field)) return `<textarea ${name}></textarea>`;
	if (/e-?mail/i.test(field)) return `<input ${name} type="email" autocomplete="email" required>`;
	if (/phone|^tel$/i.test(field)) return `<input ${name} type="tel" autocomplete="tel">`;
	if (/website|^url$/i.test(field)) return `<input ${name} type="url">`;
	return `<input ${name}>`;
}

/** The form as HTML to paste on a page of the site: its fields, the honeypot and the button. */
export function markupOf(form: Pick<FormSummary, "action" | "fields">): string {
	const fields = form.fields?.length ? form.fields : ["name", "email", "message"];
	return [
		`<form method="post" action="${escape(form.action)}">`,
		...fields.map((field) => `  <label>${escape(labelOf(field))} ${controlOf(field)}</label>`),
		"  <!-- Hidden from people. Bots fill it in, and are kept as spam. -->",
		'  <input name="_gotcha" tabindex="-1" autocomplete="off" style="display:none">',
		"  <button>Send</button>",
		"</form>",
	].join("\n");
}
