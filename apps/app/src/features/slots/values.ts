/**
 * A slot's form's values (API.md §5.67): as the form holds them, from a
 * variant's props or the schema's defaults; and as props, sent to be saved.
 * The server checks the props against the slot's schema itself (gate 1):
 * these say what the form can see before it is sent, a text past its
 * length, a required prop left empty, so a person is told at the field.
 */

import type { SlotField } from "../../lib/api.ts";

export type Values = Record<string, unknown>;

/** An image prop's value: an uploaded image, its size and its alt text. */
export interface ImageValue {
	id: string;
	w: number;
	h: number;
	alt: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A field's starting value: the variant's, else the schema's default, else empty. */
function startOf(field: SlotField, given: unknown): unknown {
	if (given !== undefined) {
		if (field.kind === "group" && isRecord(given)) return valuesOf(field.fields ?? [], given);
		return given;
	}
	if (field.default !== undefined) return field.default;
	switch (field.kind) {
		case "boolean":
			return false;
		case "list":
			return [];
		case "group":
			return valuesOf(field.fields ?? [], {});
		default:
			return undefined;
	}
}

/** The form's values, from a variant's props (none for a new one). */
export function valuesOf(fields: readonly SlotField[], props: Values | null): Values {
	const out: Values = {};
	for (const field of fields) {
		if (field.locked || field.kind === "unsupported") continue;
		const start = startOf(field, props?.[field.name]);
		if (start !== undefined) out[field.name] = start;
	}
	return out;
}

/** A field's value as a prop: an empty text left out, a number read, a group's and a list's own. */
function propOf(field: SlotField, value: unknown): unknown {
	switch (field.kind) {
		case "text":
		case "textarea":
		case "url":
			return typeof value === "string" && value !== ""
				? value
				: field.nullable && value === null
					? null
					: undefined;
		case "number":
		case "integer": {
			if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
			if (typeof value !== "string" || value.trim() === "") return undefined;
			const read = Number(value);
			return Number.isFinite(read) ? read : value;
		}
		case "group":
			return isRecord(value) ? propsOf(field.fields ?? [], value) : undefined;
		case "list":
			return Array.isArray(value) && field.item
				? value
						.map((one) => propOf(field.item as SlotField, one))
						.filter((one) => one !== undefined)
				: undefined;
		case "image":
			return isRecord(value) && typeof value.id === "string" ? value : undefined;
		default:
			return value;
	}
}

/** The props the form sends: each field's but the locked ones and those the editor does not draw. */
export function propsOf(fields: readonly SlotField[], values: Values): Values {
	const out: Values = {};
	for (const field of fields) {
		if (field.locked || field.kind === "unsupported") continue;
		const prop = propOf(field, values[field.name]);
		if (prop !== undefined) out[field.name] = prop;
	}
	return out;
}

/** What is wrong with a field's value that the form can see, or null. */
export function problemOf(field: SlotField, value: unknown): string | null {
	const empty =
		value === undefined ||
		value === null ||
		value === "" ||
		(Array.isArray(value) && value.length === 0);
	if (field.required && empty && !field.nullable) return "Required";
	if (empty) return null;
	if (
		typeof value === "string" &&
		(field.kind === "text" || field.kind === "textarea" || field.kind === "url")
	) {
		const length = [...value].length;
		if (field.max_length !== undefined && length > field.max_length) {
			return `${length - field.max_length} over the ${field.max_length}-character limit`;
		}
		if (field.min_length !== undefined && length < field.min_length) {
			return `At least ${field.min_length} characters`;
		}
	}
	if (field.kind === "number" || field.kind === "integer") {
		const read = typeof value === "number" ? value : Number(value);
		if (!Number.isFinite(read)) return "A number";
		if (field.kind === "integer" && !Number.isInteger(read)) return "A whole number";
		if (field.minimum !== undefined && read < field.minimum) return `At least ${field.minimum}`;
		if (field.maximum !== undefined && read > field.maximum) return `At most ${field.maximum}`;
	}
	if (
		field.kind === "image" &&
		isRecord(value) &&
		(typeof value.alt !== "string" || value.alt.trim() === "")
	) {
		return "Alt text is required";
	}
	if (field.kind === "list" && Array.isArray(value)) {
		if (field.max_items !== undefined && value.length > field.max_items)
			return `At most ${field.max_items}`;
		if (field.min_items !== undefined && value.length < field.min_items)
			return `At least ${field.min_items}`;
	}
	return null;
}

/** Every problem the form can see, by field path: none, and it may be sent. */
export function problemsOf(fields: readonly SlotField[], values: Values): Map<string, string> {
	const found = new Map<string, string>();
	for (const field of fields) {
		if (field.locked || field.kind === "unsupported") continue;
		const value = values[field.name];
		const problem = problemOf(field, value);
		if (problem) found.set(field.path, problem);
		if (field.kind === "group" && isRecord(value)) {
			for (const [path, inner] of problemsOf(field.fields ?? [], value)) found.set(path, inner);
		}
	}
	return found;
}

/** A text's count against its limit, as its counter says it: `12/60`. */
export const countOf = (field: SlotField, value: unknown): string | null =>
	field.max_length === undefined
		? null
		: `${typeof value === "string" ? [...value].length : 0}/${field.max_length}`;
