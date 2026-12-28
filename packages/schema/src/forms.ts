/** Form layouts and the plain HTML used by the dashboard and landing pages. */
export const FORM_SECTION = "$form";
export const DEFAULT_SUCCESS_MESSAGE = "Thanks, we got it";
export const MAX_SUCCESS_MESSAGE = 200;

export interface FormQuestion {
	type:
		| "text"
		| "email"
		| "phone"
		| "url"
		| "number"
		| "date"
		| "textarea"
		| "select"
		| "radio"
		| "checkboxes"
		| "checkbox";
	/** The field it is kept as. */
	name: string;
	label: string;
	required: boolean;
	placeholder: string | null;
	help: string | null;
	/** What is chosen from; null for a question that is written. */
	options: string[] | null;
}

export interface FormWords {
	type: "heading" | "paragraph";
	text: string;
}

export interface FormLayout {
	blocks: FormBlock[];
	/** The words on its button. */
	button: string;
}

export type FormBlock = FormQuestion | FormWords;

const escape = (text: string) =>
	text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");

const INPUTS: Partial<Record<FormBlock["type"], string>> = {
	email: ' type="email" autocomplete="email"',
	phone: ' type="tel" autocomplete="tel"',
	url: ' type="url"',
	number: ' type="number"',
	date: ' type="date"',
};

/** A block as HTML, by lines. */
function htmlOf(block: FormBlock): string[] {
	if (!("name" in block)) {
		const tag = block.type === "heading" ? "h2" : "p";
		return [`<${tag}>${escape(block.text)}</${tag}>`];
	}
	const label = escape(block.label);
	const required = block.required ? " required" : "";
	const name = `name="${escape(block.name)}"`;
	const help = block.help ? ` <small>${escape(block.help)}</small>` : "";
	const hint = block.placeholder ? ` placeholder="${escape(block.placeholder)}"` : "";
	const options = block.options ?? [];
	if (block.type === "checkbox")
		return [
			`<label><input type="checkbox" ${name} value="yes"${required}> ${label}${help}</label>`,
		];
	if (block.type === "radio" || block.type === "checkboxes") {
		const type = block.type === "radio" ? "radio" : "checkbox";
		return [
			"<fieldset>",
			`  <legend>${label}${help}</legend>`,
			...options.map(
				(option) =>
					`  <label><input type="${type}" ${name} value="${escape(option)}"${required}> ${escape(option)}</label>`,
			),
			"</fieldset>",
		];
	}
	if (block.type === "select")
		return [
			`<label>${label}`,
			`  <select ${name}${required}>`,
			'    <option value="">Choose one</option>',
			...options.map((option) => `    <option>${escape(option)}</option>`),
			`  </select>${help}`,
			"</label>",
		];
	const control =
		block.type === "textarea"
			? `<textarea ${name}${hint}${required}></textarea>`
			: `<input ${name}${INPUTS[block.type] ?? ""}${hint}${required}>`;
	return [`<label>${label} ${control}${help}</label>`];
}

/** The controls and button shared by the live form and the test in the editor. */
export function formControls(layout: FormLayout, honeypot = true): string {
	return [
		...layout.blocks.flatMap((block) => htmlOf(block)),
		...(honeypot
			? [
					"<!-- Hidden from people. Bots fill it in, and are kept as spam. -->",
					'<input name="_gotcha" tabindex="-1" autocomplete="off" hidden>',
				]
			: []),
		`<button type="submit">${escape(layout.button)}</button>`,
	]
		.map((line) => `  ${line}`)
		.join("\n");
}

export function formMarkup(layout: FormLayout, action: string, siteKey?: string): string {
	const widget = siteKey
		? `  <div class="cf-turnstile" data-sitekey="${escape(siteKey)}"></div>\n`
		: "";
	const loader = siteKey
		? '\n<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>'
		: "";
	return `<form method="post" action="${escape(action)}">\n${widget}${formControls(layout)}\n</form>${loader}`;
}
