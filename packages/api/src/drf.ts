/**
 * Django REST framework's field checks and messages, as PostHog's
 * serializers make them (DRF 3.17.2, the version in PostHog's `uv.lock` at
 * `6e7cc9f`): what annotations, notebooks and recording playlists read their
 * fields with, so a refusal says what PostHog's would. A length is counted
 * as Python counts it, in code points, so sixteen rockets are sixteen
 * characters, not thirty-two.
 */

import type { LibraryRefusal } from "@plovent/library";
import { ApiError, invalid } from "./errors.ts";

/** A write the library object refused, as the API answers it: a 400 is a field's, the rest the request's. */
export function refusalError(refusal: LibraryRefusal): ApiError {
	return new ApiError(refusal.status, {
		type: refusal.status === 400 ? "validation_error" : "invalid_request",
		code: refusal.code,
		detail: refusal.detail,
		...(refusal.attr === undefined ? {} : { attr: refusal.attr }),
		...(refusal.extra === undefined ? {} : { extra: refusal.extra }),
	});
}

export const DRF = {
	required: "This field is required.",
	null: "This field may not be null.",
	blank: "This field may not be blank.",
	string: "Not a valid string.",
	boolean: "Must be a valid boolean.",
	integer: "A valid integer is required.",
	nullCharacters: "Null characters are not allowed.",
	choice: (value: unknown) => `"${String(value)}" is not a valid choice.`,
	maxLength: (n: number) => `Ensure this field has no more than ${n} characters.`,
	notObject: (value: unknown) =>
		`Invalid data. Expected a dictionary, but got ${pythonType(value)}.`,
	pkType: (value: unknown) => `Incorrect type. Expected pk value, received ${pythonType(value)}.`,
};

/** A JSON value's type as Python names it in DRF's messages. */
export function pythonType(value: unknown): string {
	if (value === null) return "NoneType";
	if (Array.isArray(value)) return "list";
	if (typeof value === "string") return "str";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
	return "dict";
}

/** Python's `str.isspace()`: what `strip()` takes off either end. */
const PY_SPACE =
	"\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_STRIP = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "g");

/** Python's `str.strip()`. */
export const pyStrip = (text: string): string => text.replace(PY_STRIP, "");

/** A string's length as Python counts it: code points. */
export const codePoints = (text: string): number => [...text].length;

export interface CharOptions {
	max?: number;
	allowNull?: boolean;
	allowBlank?: boolean;
	/** DRF's `trim_whitespace`, on unless said. */
	trim?: boolean;
}

/**
 * DRF's `CharField`: a string — a number is refused here, where DRF would
 * make it one — trimmed unless said, blank and null only where allowed,
 * and no longer than its most.
 */
export function charField(value: unknown, attr: string, options: CharOptions = {}): string | null {
	if (value === null) {
		if (options.allowNull) return null;
		throw invalid("null", DRF.null, attr);
	}
	if (typeof value !== "string") throw invalid("invalid", DRF.string, attr);
	if (value.includes("\u0000"))
		throw invalid("null_characters_not_allowed", DRF.nullCharacters, attr);
	const text = options.trim === false ? value : pyStrip(value);
	if (text === "") {
		if (options.allowBlank) return "";
		throw invalid("blank", DRF.blank, attr);
	}
	if (options.max !== undefined && codePoints(text) > options.max)
		throw invalid("max_length", DRF.maxLength(options.max), attr);
	return text;
}

/** DRF's `ChoiceField`. */
export function choiceField<T extends string>(
	value: unknown,
	choices: readonly T[],
	attr: string,
): T {
	if (typeof value !== "string" || !(choices as readonly string[]).includes(value))
		throw invalid("invalid_choice", DRF.choice(value), attr);
	return value as T;
}

/** DRF's `BooleanField`, of JSON: `true` or `false`, and null only where allowed. */
export function booleanField(value: unknown, attr: string, allowNull = false): boolean | null {
	if (value === null) {
		if (allowNull) return null;
		throw invalid("null", DRF.null, attr);
	}
	if (typeof value !== "boolean") throw invalid("invalid", DRF.boolean, attr);
	return value;
}

/** DRF's `IntegerField`, of JSON: a whole number, and null only where allowed. */
export function integerField(value: unknown, attr: string, allowNull = false): number | null {
	if (value === null) {
		if (allowNull) return null;
		throw invalid("null", DRF.null, attr);
	}
	if (typeof value !== "number" || !Number.isSafeInteger(value))
		throw invalid("invalid", DRF.integer, attr);
	return value;
}

/** A body that must be a JSON object, DRF's `non_field_errors` otherwise. */
export function objectBody(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw invalid("invalid", DRF.notObject(value));
	return value as Record<string, unknown>;
}

/** Refuses a field the object does not take, as this API refuses every unknown field (API.md §3.3). */
export function onlyFields(
	body: Record<string, unknown>,
	allowed: readonly string[],
	what: string,
	why: Record<string, string> = {},
): void {
	for (const key of Object.keys(body)) {
		if (allowed.includes(key)) continue;
		throw invalid("unknown_field", why[key] ?? `${what} does not take \`${key}\``, key);
	}
}

/**
 * Django's `smart_split_re`: a run of anything but whitespace and quotes
 * around one or more quoted phrases, or a run of anything but whitespace;
 * Python's `\s` being its whitespace.
 */
const PLAIN = `[^${PY_SPACE}'"]`;
const SMART_SPLIT = new RegExp(
	`(?:${PLAIN}*(?:(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*')${PLAIN}*)+)|[^${PY_SPACE}]+`,
	"g",
);

/** Django's `unescape_string_literal`. */
function unescapeStringLiteral(text: string): string {
	const quote = text[0] as string;
	return text.slice(1, -1).replaceAll(`\\${quote}`, quote).replaceAll("\\\\", "\\");
}

/**
 * DRF's `search_smart_split` (`rest_framework/filters.py`): terms split on
 * whitespace by Django's `smart_split`, a quoted phrase kept whole, an
 * unquoted term split on commas too.
 */
export function searchSmartSplit(text: string): string[] {
	const terms: string[] = [];
	for (const [found] of text.matchAll(SMART_SPLIT)) {
		const term = found.replace(/^,+|,+$/g, "");
		if ((term.startsWith('"') || term.startsWith("'")) && term[0] === term.at(-1)) {
			terms.push(unescapeStringLiteral(term));
			continue;
		}
		for (const sub of term.split(",")) if (sub) terms.push(pyStrip(sub));
	}
	return terms;
}
