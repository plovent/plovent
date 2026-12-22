/**
 * A form's layout (API.md §5.65): the blocks it is built of on the Forms
 * page, in order, and its button's words. It says how the form is drawn, in
 * the HTML the site pastes; what a submission keeps is `fields`, which every
 * question of the layout must be among. `required` and the choices are the
 * page's to hold a person to: a submission is not refused for them.
 */

import { ApiError } from "./errors.ts";

/** Questions a person answers, by the control each is drawn with. */
export const QUESTIONS = [
	"text",
	"email",
	"phone",
	"url",
	"number",
	"date",
	"textarea",
	"select",
	"radio",
	"checkboxes",
	"checkbox",
] as const;
/** Words between them. */
export const WORDS = ["heading", "paragraph"] as const;
/** The questions answered from a list. */
const CHOSEN: ReadonlySet<string> = new Set(["select", "radio", "checkboxes"]);

export const MAX_BLOCKS = 100;
export const MAX_OPTIONS = 100;
const MAX_LABEL = 500;
const MAX_WORDS = 2_000;

export interface FormQuestion {
	type: (typeof QUESTIONS)[number];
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
	type: (typeof WORDS)[number];
	text: string;
}

export interface FormLayout {
	blocks: (FormQuestion | FormWords)[];
	/** The words on its button. */
	button: string;
}

const refuse = (detail: string, attr: string) =>
	new ApiError(400, { type: "validation_error", code: "invalid_value", detail, attr });

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function words(value: unknown, max: number, attr: string): string {
	if (typeof value !== "string" || value.trim() === "" || value.length > max)
		throw refuse(`text, 1 to ${max} characters`, attr);
	return value.trim();
}

const orNull = (value: unknown, attr: string) =>
	value === undefined || value === null || value === "" ? null : words(value, MAX_LABEL, attr);

function only(block: Record<string, unknown>, keys: readonly string[], attr: string) {
	for (const key of Object.keys(block))
		if (!keys.includes(key))
			throw new ApiError(400, {
				type: "validation_error",
				code: "unknown_field",
				detail: `it has no \`${key}\``,
				attr: `${attr}.${key}`,
			});
}

/** The names a layout's questions are kept as, in order. */
export const layoutNames = (layout: FormLayout): string[] =>
	layout.blocks.flatMap((block) => ("name" in block ? [block.name] : []));

/** A layout from a request; `nameOk` says what a field may be called. */
export function layoutFrom(value: unknown, nameOk: (name: string) => boolean): FormLayout {
	if (!isObject(value)) throw refuse("an object of `blocks` and `button`, or null", "layout");
	only(value, ["blocks", "button"], "layout");
	if (!Array.isArray(value.blocks) || value.blocks.length > MAX_BLOCKS)
		throw refuse(`a list of at most ${MAX_BLOCKS} blocks`, "layout.blocks");
	const seen = new Set<string>();
	const blocks = value.blocks.map((block: unknown, at): FormQuestion | FormWords => {
		const attr = `layout.blocks[${at}]`;
		if (!isObject(block)) throw refuse("a block is an object", attr);
		const type = [...WORDS, ...QUESTIONS].find((one) => one === block.type);
		if (!type)
			throw refuse(
				`one of ${[...QUESTIONS, ...WORDS].map((one) => `\`${one}\``).join(", ")}`,
				`${attr}.type`,
			);
		if (type === "heading" || type === "paragraph") {
			only(block, ["type", "text"], attr);
			return { type, text: words(block.text, MAX_WORDS, `${attr}.text`) };
		}
		only(block, ["type", "name", "label", "required", "placeholder", "help", "options"], attr);
		const { name } = block;
		if (typeof name !== "string" || !nameOk(name) || name.startsWith("_"))
			throw refuse(
				"a field's name, 1 to 100 printable characters, not starting with `_`",
				`${attr}.name`,
			);
		if (seen.has(name)) throw refuse(`\`${name}\` is another question's name`, `${attr}.name`);
		seen.add(name);
		const required = block.required ?? false;
		if (typeof required !== "boolean") throw refuse("true or false", `${attr}.required`);
		let options: string[] | null = null;
		if (CHOSEN.has(type)) {
			const given = block.options;
			if (!Array.isArray(given) || given.length === 0 || given.length > MAX_OPTIONS)
				throw refuse(`a list of 1 to ${MAX_OPTIONS} choices`, `${attr}.options`);
			options = given.map((one, i) => words(one, MAX_LABEL, `${attr}.options[${i}]`));
			if (new Set(options).size < options.length)
				throw refuse("each choice once", `${attr}.options`);
		} else if (block.options !== undefined && block.options !== null)
			throw refuse(`a \`${type}\` has no choices`, `${attr}.options`);
		return {
			type,
			name,
			label: words(block.label, MAX_LABEL, `${attr}.label`),
			required,
			placeholder: orNull(block.placeholder, `${attr}.placeholder`),
			help: orNull(block.help, `${attr}.help`),
			options,
		};
	});
	return { blocks, button: words(value.button ?? "Send", 100, "layout.button") };
}
