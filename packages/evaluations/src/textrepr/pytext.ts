/**
 * Python's text built-ins as PostHog's text representation formatters
 * (products/ai_observability/backend/text_repr/formatters/ at 019dfc5109)
 * lean on them: slices counted in code points, `str.strip()`'s whitespace,
 * `float()` of a value, `format(x, ".2f")`, `str.join` and `str.upper`
 * refusing what is not text, `len()` and iteration of a str, list or dict,
 * and base64 of a text's UTF-8 bytes.
 *
 * Where Python raises, these throw the error Python would, so a formatter's
 * `except` clause catches here what it catches there: a value of the wrong
 * type is a `PyTypeError`, a value of the right type that cannot be read a
 * `PyValueError`, a method missing from a value a `PyAttributeError`.
 */

import { pythonLen, pythonSlice } from "../textsampling.ts";
import { pythonRepr } from "../python.ts";

/** Python's `ValueError`, and its `UnicodeError`s. */
export class PyValueError extends Error {
	override name = "ValueError";
}

/** Python's `TypeError`: an operation on a value of a type it does not take. */
export class PyTypeError extends Error {
	override name = "TypeError";
}

/** Python's `AttributeError`: a method a value of its type does not have. */
export class PyAttributeError extends Error {
	override name = "AttributeError";
}

/** Python's `SyntaxError`, which `ast.literal_eval` raises for what does not parse. */
export class PySyntaxError extends Error {
	override name = "SyntaxError";
}

/**
 * The name of a JSON value's type as Python's messages name it: a number
 * an `int` or a `float` as `python.ts` writes it.
 */
export function pyTypeName(value: unknown): string {
	if (value === null || value === undefined) return "NoneType";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number")
		return Number.isInteger(value) && Math.abs(value) < 1e16 ? "int" : "float";
	if (typeof value === "string") return "str";
	if (Array.isArray(value)) return "list";
	if (typeof value === "object") return "dict";
	return typeof value;
}

/** What `str.isspace()` takes as whitespace, and so what `str.strip()` strips. */
const PY_SPACE =
	"\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const NOT_SPACE = new RegExp(`[^${PY_SPACE}]`);
const EDGE_SPACE = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "g");

/** Whether `text.strip()` is empty: all of it whitespace as Python reads it. */
export const pyIsBlank = (text: string): boolean => !NOT_SPACE.test(text);

/**
 * Python's `text[start:end]`, counted in code points: a negative index
 * counts from the end, and both are held to the text.
 */
export function pySlice(text: string, start: number, end?: number): string {
	const length = pythonLen(text);
	const bound = (index: number) =>
		index < 0 ? Math.max(0, index + length) : Math.min(index, length);
	const from = bound(start);
	const to = end === undefined ? length : bound(end);
	if (from >= to) return "";
	const head = pythonSlice(text, to);
	return head.slice(pythonSlice(head, from).length);
}

/** A text's code points, as Python iterates a str. */
const codePoints = (text: string): string[] => Array.from(text);

/** Python's `len()` of a str, list or dict, the only values it is taken of here. */
export function pyLen(value: unknown): number {
	if (typeof value === "string") return pythonLen(value);
	if (Array.isArray(value)) return value.length;
	if (value !== null && typeof value === "object") return Object.keys(value).length;
	throw new PyTypeError(`object of type '${pyTypeName(value)}' has no len()`);
}

/** What a `for` loop takes from a value: a str's characters, a list's items, a dict's keys. */
export function pyIter(value: unknown): unknown[] {
	if (typeof value === "string") return codePoints(value);
	if (Array.isArray(value)) return value;
	if (value !== null && typeof value === "object") return Object.keys(value);
	throw new PyTypeError(`'${pyTypeName(value)}' object is not iterable`);
}

/** Python's `sep.join(parts)`, which takes text only. */
export function pyJoin(parts: readonly unknown[], separator: string): string {
	const index = parts.findIndex((part) => typeof part !== "string");
	if (index !== -1)
		throw new PyTypeError(
			`sequence item ${index}: expected str instance, ${pyTypeName(parts[index])} found`,
		);
	return parts.join(separator);
}

/** Python's `value.upper()`: text only, by Unicode's full case mapping, `ß` to `SS`. */
export function pyUpper(value: unknown): string {
	if (typeof value !== "string")
		throw new PyAttributeError(`'${pyTypeName(value)}' object has no attribute 'upper'`);
	return value.toUpperCase();
}

/**
 * Python's `value += suffix` with a str suffix: text grows by it, a list
 * by its characters, anything else refuses.
 */
export function pyAddText(value: unknown, suffix: string): unknown {
	if (typeof value === "string") return value + suffix;
	if (Array.isArray(value)) return [...value, ...codePoints(suffix)];
	throw new PyTypeError(`unsupported operand type(s) for +=: '${pyTypeName(value)}' and 'str'`);
}

/** A whole number with its thousands set off by commas, as `format(n, ",")` writes it. */
export const withCommas = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

const DECIMAL_DIGIT = /\p{Nd}/u;

/**
 * Text with each Unicode decimal digit read as its ASCII digit, as
 * `float()` reads `١٢` as `12`: each script's digits run zero to nine, so a
 * digit's value is its distance from where its run starts, modulo ten.
 */
function asciiDigits(text: string): string {
	return text.replace(/\p{Nd}/gu, (digit) => {
		const code = digit.codePointAt(0) ?? 0;
		let start = code;
		while (DECIMAL_DIGIT.test(String.fromCodePoint(start - 1))) start--;
		return String((code - start) % 10);
	});
}

/** `float()`'s grammar, once digits are ASCII: underscores only between digits. */
const FLOAT_TEXT =
	/^[+-]?(?:(?:\d(?:_?\d)*)(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/;
const SPECIAL_FLOAT = /^([+-]?)(inf|infinity|nan)$/i;

/**
 * Python's `float(value)` of a JSON value: a number as it is, a boolean as
 * one or zero, text as Python reads it (whitespace around it, underscores
 * between digits, any script's digits, `inf` and `nan`).
 */
export function pyFloat(value: unknown): number {
	if (typeof value === "number") return value;
	if (typeof value === "boolean") return value ? 1 : 0;
	if (typeof value !== "string")
		throw new PyTypeError(
			`float() argument must be a string or a real number, not '${pyTypeName(value)}'`,
		);
	const text = asciiDigits(value.replace(EDGE_SPACE, ""));
	const special = SPECIAL_FLOAT.exec(text);
	if (special) {
		if ((special[2] ?? "").toLowerCase() === "nan") return Number.NaN;
		return special[1] === "-" ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
	}
	if (!FLOAT_TEXT.test(text))
		throw new PyValueError(`could not convert string to float: ${pythonRepr(value)}`);
	return Number(text.replaceAll("_", ""));
}

/** A double's exact value: its integer mantissa and power of two. */
function exactParts(x: number): [bigint, number] {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, x);
	const high = view.getUint32(0);
	const low = view.getUint32(4);
	const biased = (high >>> 20) & 0x7ff;
	const fraction = (BigInt(high & 0xfffff) << 32n) | BigInt(low);
	if (biased === 0) return [fraction, -1074];
	return [fraction | (1n << 52n), biased - 1075];
}

/**
 * Python's `format(x, f".{digits}f")`: the double's exact value rounded to
 * `digits` places, a tie to the even digit, where `toFixed` would reason
 * about a decimal approximation of it.
 */
export function pyFixed(x: number, digits: number): string {
	if (Number.isNaN(x)) return "nan";
	if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
	const negative = x < 0 || Object.is(x, -0);
	const [mantissa, exponent] = exactParts(Math.abs(x));
	const scale = 10n ** BigInt(digits);
	let rounded: bigint;
	if (exponent >= 0) rounded = (mantissa << BigInt(exponent)) * scale;
	else {
		const numerator = mantissa * scale;
		const denominator = 1n << BigInt(-exponent);
		rounded = numerator / denominator;
		const twice = (numerator % denominator) * 2n;
		if (twice > denominator || (twice === denominator && rounded % 2n === 1n)) rounded += 1n;
	}
	const text = rounded.toString().padStart(digits + 1, "0");
	const sign = negative ? "-" : "";
	if (digits === 0) return `${sign}${text}`;
	return `${sign}${text.slice(0, -digits)}.${text.slice(-digits)}`;
}

/** A surrogate with no partner: what UTF-8 cannot encode. */
export const LONE_SURROGATE =
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Python's `base64.b64encode(text.encode()).decode()`: UTF-8 refuses a lone
 * surrogate, as Python's codec does, where `TextEncoder` would replace it.
 */
export function base64Utf8(text: string): string {
	const lone = LONE_SURROGATE.exec(text);
	if (lone)
		throw new PyValueError(
			`'utf-8' codec can't encode character ${pythonRepr(lone[0])} in position ${pythonLen(text.slice(0, lone.index))}: surrogates not allowed`,
		);
	const bytes = new TextEncoder().encode(text);
	let binary = "";
	for (let at = 0; at < bytes.length; at += 0x8000)
		binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
	return btoa(binary);
}
