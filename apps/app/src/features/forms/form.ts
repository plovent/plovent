/**
 * A form as it is built and changed on the Forms page (API.md §5.65): its
 * blocks and what moves them, what is wrong with it, what the API is sent,
 * and the HTML to paste on the site. Read without a page, so tested without
 * one.
 */

import type { FormBlock, FormInput, FormLayout, FormSummary } from "../../lib/api.ts";

export type BlockType = FormBlock["type"];

/** What each block is called, in the order they are offered. */
export const BLOCKS: Record<BlockType, string> = {
	text: "Short answer",
	textarea: "Long answer",
	email: "Email",
	phone: "Phone",
	url: "Web address",
	number: "Number",
	date: "Date",
	select: "Dropdown",
	radio: "Choose one",
	checkboxes: "Choose several",
	checkbox: "Tick box",
	heading: "Heading",
	paragraph: "Text",
};
export const TYPES = Object.keys(BLOCKS) as BlockType[];

export const isWords = (type: BlockType): type is "heading" | "paragraph" =>
	type === "heading" || type === "paragraph";
export const hasChoices = (type: BlockType) =>
	type === "select" || type === "radio" || type === "checkboxes";
/** A group of ticks can't be asked for by HTML alone. */
export const mayRequire = (type: BlockType) => !isWords(type) && type !== "checkboxes";
export const hasPlaceholder = (type: BlockType) =>
	["text", "textarea", "email", "phone", "url", "number"].includes(type);

/** A block as it is built. */
export interface Block {
	/** Its own here, whatever it is called or wherever it stands. */
	key: number;
	type: BlockType;
	/** A question's label; a heading's or paragraph's words. */
	label: string;
	/** The field it is kept as; blank while it follows the label. */
	name: string;
	required: boolean;
	placeholder: string;
	help: string;
	/** Its choices, one a line. */
	choices: string;
}

/** What was built and typed. */
export interface Draft {
	name: string;
	/** Its address's last part; blank while it follows the name. */
	id: string;
	blocks: Block[];
	/** The words on its button. */
	button: string;
	/** What becomes of a field the page sends that no block asks for. */
	others: "drop" | "keep";
	/** Fields kept beside the blocks', as something else set them. */
	extras: string[];
	redirect: string;
	days: string;
	agents: FormSummary["agents"];
	turnstile: FormSummary["turnstile"];
}

/** What a block starts as: its label is there to be typed over. */
const LABELS: Partial<Record<BlockType, string>> = {
	text: "Your question",
	textarea: "Your question",
	select: "Pick one",
	radio: "Pick one",
	checkboxes: "Pick any",
	checkbox: "I agree",
	paragraph: "A few words about this form.",
};

export const blockOf = (key: number, type: BlockType): Block => ({
	key,
	type,
	label: LABELS[type] ?? BLOCKS[type],
	name: "",
	required: type === "email",
	placeholder: "",
	help: "",
	choices: hasChoices(type) ? "First choice\nSecond choice" : "",
});

export const nextKey = (blocks: readonly Block[]) =>
	Math.max(0, ...blocks.map((block) => block.key)) + 1;

/** A block put in at a gap: 0 is before the first. */
export const putIn = (blocks: readonly Block[], block: Block, gap: number): Block[] => [
	...blocks.slice(0, gap),
	block,
	...blocks.slice(gap),
];

/** A block moved to a gap, as the gaps stood before it was taken out. */
export function moved(blocks: readonly Block[], key: number, gap: number): Block[] {
	const from = blocks.findIndex((block) => block.key === key);
	const block = blocks[from];
	if (!block) return [...blocks];
	return putIn(
		blocks.filter((one) => one !== block),
		block,
		gap > from ? gap - 1 : gap,
	);
}

/** A field's label from its name: "first_name" is "First name". */
const labelOf = (field: string) => {
	const words = field.replace(/[_-]+/g, " ").trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The question a field's name suggests. */
function typeOf(field: string): BlockType {
	if (/message|comment|question|details/i.test(field)) return "textarea";
	if (/e-?mail/i.test(field)) return "email";
	if (/phone|^tel$/i.test(field)) return "phone";
	if (/website|^url$/i.test(field)) return "url";
	return "text";
}

const blocksOfFields = (fields: readonly string[]): Block[] =>
	fields.map((name, at) => ({
		...blockOf(at + 1, typeOf(name)),
		label: labelOf(name) || name,
		name,
	}));

const blocksOfLayout = (layout: FormLayout): Block[] =>
	layout.blocks.map((block, at) => {
		const start = blockOf(at + 1, block.type);
		if (!("name" in block)) return { ...start, label: block.text };
		return {
			...start,
			label: block.label,
			name: block.name,
			required: block.required,
			placeholder: block.placeholder ?? "",
			help: block.help ?? "",
			choices: (block.options ?? []).join("\n"),
		};
	});

export const EMPTY: Draft = {
	name: "",
	id: "",
	blocks: blocksOfFields(["name", "email", "message"]),
	button: "Send",
	others: "drop",
	extras: [],
	redirect: "",
	days: "90",
	agents: "signed",
	turnstile: "auto",
};

export function draftOf(form: FormSummary): Draft {
	const fields = form.fields ?? [];
	// Plovent's own names (`_…`) are no question, whoever listed them.
	const blocks = form.layout
		? blocksOfLayout(form.layout)
		: blocksOfFields(fields.filter((field) => !field.startsWith("_")));
	const asked = new Set(blocks.map((block) => block.name));
	return {
		name: form.name,
		id: form.id,
		blocks,
		button: form.layout?.button ?? "Send",
		others: form.fields === null ? "keep" : "drop",
		extras: fields.filter((field) => !asked.has(field)),
		redirect: form.redirect ?? "",
		days: String(form.retention_days),
		agents: form.agents,
		turnstile: form.turnstile,
	};
}

/** Ids the API keeps for its own paths under `/v0/forms`. */
const RESERVED = new Set(["submissions", "addresses", "export", "erase"]);

/** An address made of a name: "Contact us" is `contact-us`. */
export const idFrom = (name: string, join = "-") =>
	name
		.normalize("NFKD")
		.toLowerCase()
		.replace(/\p{M}/gu, "")
		.replace(/[^a-z0-9]+/g, " ")
		.trim()
		.slice(0, 64)
		.trim()
		.replaceAll(" ", join);

/** The address the form will have: as typed, else from its name. */
export const idOf = (draft: Draft) => draft.id.trim() || idFrom(draft.name);

/**
 * The field each block is kept as, in order; null for words. One that
 * follows its label is numbered where another question has its name.
 */
export function namesOf(blocks: readonly Block[]): (string | null)[] {
	const taken = new Set(blocks.map((block) => block.name.trim()).filter(Boolean));
	return blocks.map((block) => {
		if (isWords(block.type)) return null;
		const typed = block.name.trim();
		if (typed) return typed;
		const from = idFrom(block.label, "_") || block.type;
		let name = from;
		for (let n = 2; taken.has(name); n++) name = `${from}_${n}`;
		taken.add(name);
		return name;
	});
}

export const choicesOf = (block: Block): string[] =>
	hasChoices(block.type)
		? block.choices
				.split("\n")
				.map((choice) => choice.trim())
				.filter(Boolean)
		: [];

export interface Problems {
	id?: string;
	redirect?: string;
	days?: string;
	/** What is wrong with the form as a whole. */
	form?: string;
	/** What is wrong with a block, by its key. */
	blocks: Map<number, { at: "label" | "name" | "choices"; text: string }>;
}

function blockProblem(block: Block, name: string | null, names: readonly (string | null)[]) {
	const wrong = (at: "label" | "name" | "choices", text: string) => ({ at, text });
	if (block.label.trim() === "")
		return wrong("label", isWords(block.type) ? "Write something." : "Give it a label.");
	if (name === null) return null;
	if (name.startsWith("_")) return wrong("name", "Names that start with _ are Plovent's own.");
	if (name.length > 100) return wrong("name", "At most 100 characters.");
	if (names.filter((one) => one === name).length > 1)
		return wrong("name", "Another question has this name.");
	if (!hasChoices(block.type)) return null;
	const choices = choicesOf(block);
	if (choices.length === 0) return wrong("choices", "Give it at least one choice.");
	if (choices.length > 100) return wrong("choices", "At most 100 choices.");
	if (choices.some((choice) => choice.length > 500))
		return wrong("choices", "A choice is at most 500 characters.");
	if (new Set(choices).size < choices.length) return wrong("choices", "Two choices are the same.");
	return null;
}

/** What is wrong, in words for beside it; a name not typed yet is not said. */
export function problemsOf(draft: Draft, taken: readonly string[]): Problems {
	const problems: Problems = { blocks: new Map() };
	const id = idOf(draft);
	if (id !== "" && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id))
		problems.id = "Lower-case letters, digits, - and _, at most 64.";
	else if (RESERVED.has(id)) problems.id = "Plovent uses this one itself. Pick another.";
	else if (taken.includes(id)) problems.id = "Another form has this address.";
	else if (id === "" && draft.name.trim() !== "")
		problems.id = "Type one: none can be made from this name.";
	const names = namesOf(draft.blocks);
	draft.blocks.forEach((block, at) => {
		const problem = blockProblem(block, names[at] ?? null, names);
		if (problem) problems.blocks.set(block.key, problem);
	});
	const asked = names.filter((name) => name !== null).length;
	if (asked === 0 && (draft.others === "drop" || draft.blocks.length > 0))
		problems.form = "Add at least one question.";
	else if (asked + draft.extras.length > 50) problems.form = "A form keeps at most 50 fields.";
	else if (draft.blocks.length > 100) problems.form = "A form has at most 100 blocks.";
	const redirect = draft.redirect.trim();
	if (redirect !== "" && !/^\/(?![/\\])\S*$/u.test(redirect))
		problems.redirect = "A path on your site, such as /thanks.";
	const days = Number(draft.days);
	if (!Number.isInteger(days) || days < 1 || days > 730)
		problems.days = "A whole number of days, 1 to 730.";
	return problems;
}

/** The first thing in the way of saving, said beside the button; null for none. */
export function inTheWay(draft: Draft, problems: Problems): string | null {
	if (draft.name.trim() === "") return "Give the form a name.";
	const [key, block] = [...problems.blocks][0] ?? [];
	if (block) {
		const label = draft.blocks.find((one) => one.key === key)?.label.trim();
		return label ? `${label}: ${block.text}` : block.text;
	}
	if (problems.form) return problems.form;
	if (problems.id) return `Address: ${problems.id}`;
	if (problems.redirect) return `Page shown after sending: ${problems.redirect}`;
	return problems.days ? `Keep submissions for: ${problems.days}` : null;
}

export function layoutOf(draft: Pick<Draft, "blocks" | "button">): FormLayout {
	const names = namesOf(draft.blocks);
	return {
		blocks: draft.blocks.map((block, at): FormBlock => {
			const label = block.label.trim();
			if (isWords(block.type)) return { type: block.type, text: label };
			return {
				type: block.type,
				name: names[at] ?? "",
				label,
				required: mayRequire(block.type) && block.required,
				placeholder: (hasPlaceholder(block.type) && block.placeholder.trim()) || null,
				help: block.help.trim() || null,
				options: hasChoices(block.type) ? choicesOf(block) : null,
			};
		}),
		button: draft.button.trim() || "Send",
	};
}

/** What the API is sent; a new form's address beside it. */
export const inputOf = (draft: Draft): FormInput => ({
	name: draft.name.trim(),
	// Nothing built: a form whose page is written by hand stays one.
	layout: draft.blocks.length > 0 ? layoutOf(draft) : null,
	fields:
		draft.others === "keep"
			? null
			: [...namesOf(draft.blocks).filter((name) => name !== null), ...draft.extras],
	redirect: draft.redirect.trim() || null,
	retention_days: Number(draft.days),
	agents: draft.agents,
	turnstile: draft.turnstile,
});

const escape = (text: string) =>
	text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");

const INPUTS: Partial<Record<BlockType, string>> = {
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

/** The form as HTML to paste on a page of the site: its blocks, the honeypot and the button. */
export function markupOf(form: Pick<FormSummary, "action" | "fields" | "layout">): string {
	const layout =
		form.layout ??
		layoutOf({
			blocks: form.fields?.length ? blocksOfFields(form.fields) : EMPTY.blocks,
			button: "Send",
		});
	return [
		`<form method="post" action="${escape(form.action)}">`,
		...layout.blocks.flatMap((block) => htmlOf(block).map((line) => `  ${line}`)),
		"  <!-- Hidden from people. Bots fill it in, and are kept as spam. -->",
		'  <input name="_gotcha" tabindex="-1" autocomplete="off" style="display:none">',
		`  <button>${escape(layout.button)}</button>`,
		"</form>",
	].join("\n");
}
