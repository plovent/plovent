/**
 * Python values read out of text, where PostHog's text representation
 * formatters parse text themselves
 * (products/ai_observability/backend/text_repr/formatters/ at 019dfc5109):
 * `json.loads` of a tool call's arguments, a tool's partial JSON and an
 * error, and `ast.literal_eval` of a span's state written as a Python
 * literal; and `json.dumps` and `str()` of what they make.
 *
 * `JSON.parse` loses what Python reads out of the same text: an int past a
 * double's reach, a float with nothing after its point (`1.0`), and keys in
 * their order where they look like numbers; and a Python literal can hold
 * a tuple, a set, bytes, a complex number or `...`. Those are wrapped here
 * (`PyInt`, `PyFloat`, `PyDict`, `PyTuple`, `PySet`, `PyBytes`,
 * `PyComplex`, `ELLIPSIS`); everything else is the plain JSON value
 * `python.ts` writes, a number an int where it is whole and short of 1e16.
 *
 * Each throws what Python raises: `JsonDecodeError` for JSON that does not
 * parse; `PySyntaxError` or `PyValueError` for a literal that does not;
 * `PyTypeError` for a dict key or set element that cannot be hashed, and
 * for what `json.dumps` cannot write. Two deliberate gaps: a `\N{name}`
 * escape, which needs Unicode's name table, is refused as unparsable; and a
 * comprehension, a lambda or an f-string is refused when it is read, where
 * Python parses the whole text first, so an unhashable dict key before one
 * raises Python's `TypeError` there and is refused here. No `repr()` writes
 * either.
 */

import { pythonFloat, pythonJsonString, pythonNumber, pythonStr } from "../python.ts";
import { pythonTruthy } from "../messages.ts";
import { LONE_SURROGATE, PySyntaxError, PyTypeError, PyValueError } from "./pytext.ts";

/** `json.loads`' error for text that is not JSON: a `ValueError`, as Python's is. */
export class JsonDecodeError extends PyValueError {
	override name = "JSONDecodeError";
}

/** An int a double cannot hold exactly. */
export class PyInt {
	readonly value: bigint;
	constructor(value: bigint) {
		this.value = value;
	}
}

/** A float JavaScript would write as an int: a whole one short of 1e16, or negative zero. */
export class PyFloat {
	readonly value: number;
	constructor(value: number) {
		this.value = value;
	}
}

export class PyTuple {
	readonly items: readonly unknown[];
	constructor(items: readonly unknown[]) {
		this.items = items;
	}
}

/** Bytes, each a character from 0 to 255. */
export class PyBytes {
	readonly bytes: string;
	constructor(bytes: string) {
		this.bytes = bytes;
	}
}

export class PyComplex {
	readonly real: number;
	readonly imag: number;
	constructor(real: number, imag: number) {
		this.real = real;
		this.imag = imag;
	}
}

/** Python's `...`. */
export class PyEllipsis {
	readonly repr = "Ellipsis";
}
export const ELLIPSIS = new PyEllipsis();

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
/** Python's `sys.get_int_max_str_digits()`: decimal text of a longer int is refused, either way. */
const INT_MAX_STR_DIGITS = 4300;

/** A Python int: a number where a double holds it exactly, else a `PyInt`. */
export const pyIntOf = (value: bigint): unknown =>
	value >= -MAX_SAFE && value <= MAX_SAFE ? Number(value) : new PyInt(value);

/** A Python float: a number, unless JavaScript would write it as an int. */
export const pyFloatOf = (value: number): unknown =>
	Number.isInteger(value) && Math.abs(value) < 1e16 ? new PyFloat(value) : value;

/** An int's decimal text, refused past Python's limit as `str(int)` refuses it. */
function intText(value: bigint): string {
	const text = value.toString();
	if (text.replace("-", "").length > INT_MAX_STR_DIGITS)
		throw new PyValueError(
			`Exceeds the limit (${INT_MAX_STR_DIGITS} digits) for integer string conversion; use sys.set_int_max_str_digits() to increase the limit`,
		);
	return text;
}

/** A JSON object as `JSON.parse` makes one: a plain object. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/** The name Python gives a value's type. */
function typeNameOf(value: unknown): string {
	if (value instanceof PyInt) return "int";
	if (value instanceof PyFloat) return "float";
	if (value instanceof PyTuple) return "tuple";
	if (value instanceof PySet) return "set";
	if (value instanceof PyBytes) return "bytes";
	if (value instanceof PyComplex) return "complex";
	if (value instanceof PyEllipsis) return "ellipsis";
	if (value instanceof PyDict) return "dict";
	if (value === null || value === undefined) return "NoneType";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number")
		return Number.isInteger(value) && Math.abs(value) < 1e16 ? "int" : "float";
	if (typeof value === "string") return "str";
	return Array.isArray(value) ? "list" : "dict";
}

/** A real number's key for equality: 1, 1.0 and True alike, -0.0 as 0, NaN like nothing. */
let nanCount = 0;
function realKey(x: number): unknown {
	if (Number.isNaN(x)) return ["nan", nanCount++];
	if (Number.isInteger(x)) return ["n", BigInt(x).toString()];
	return ["f", String(x)];
}

/**
 * A hashable value's key, equal for values Python takes as equal (`1`,
 * `1.0`, `True` and `1+0j` are one dict key); what cannot be hashed is
 * refused, as Python refuses it.
 */
function keyOf(value: unknown, role: string, outer?: string): unknown {
	if (value === null || value === undefined) return ["N"];
	if (typeof value === "boolean") return ["n", value ? "1" : "0"];
	if (typeof value === "number") return realKey(value);
	if (typeof value === "string") return ["s", value];
	if (value instanceof PyInt) return ["n", value.value.toString()];
	if (value instanceof PyFloat) return realKey(value.value);
	if (value instanceof PyComplex)
		return value.imag === 0 ? realKey(value.real) : ["c", realKey(value.real), realKey(value.imag)];
	if (value instanceof PyBytes) return ["b", value.bytes];
	if (value instanceof PyEllipsis) return ["E"];
	if (value instanceof PyTuple)
		return ["t", ...value.items.map((item) => keyOf(item, role, outer ?? "tuple"))];
	const type = typeNameOf(value);
	throw new PyTypeError(`cannot use '${outer ?? type}' as a ${role} (unhashable type: '${type}')`);
}

const hashOf = (value: unknown, role: string): string => JSON.stringify(keyOf(value, role));

/** A dict in Python's order: a key equal to one held keeps its place and takes the new value. */
export class PyDict {
	readonly keys: unknown[] = [];
	readonly values: unknown[] = [];
	private readonly slots = new Map<string, number>();

	set(key: unknown, value: unknown): void {
		const slot = hashOf(key, "dict key");
		const at = this.slots.get(slot);
		if (at !== undefined) {
			this.values[at] = value;
			return;
		}
		this.slots.set(slot, this.keys.length);
		this.keys.push(key);
		this.values.push(value);
	}

	get size(): number {
		return this.keys.length;
	}

	items(): Array<[unknown, unknown]> {
		return this.keys.map((key, index) => [key, this.values[index]]);
	}
}

export class PySet {
	readonly items: unknown[] = [];
	private readonly slots = new Set<string>();

	add(item: unknown): void {
		const slot = hashOf(item, "set element");
		if (this.slots.has(slot)) return;
		this.slots.add(slot);
		this.items.push(item);
	}
}

/** Python's `isinstance(value, dict)`: a dict this module made, or a JSON object. */
export const isPyDict = (value: unknown): value is PyDict | Record<string, unknown> =>
	value instanceof PyDict || isPlainObject(value);

/** A dict's items, in its order. */
export function pyDictItems(value: PyDict | Record<string, unknown>): Array<[unknown, unknown]> {
	return value instanceof PyDict ? value.items() : Object.entries(value);
}

/** Python's truth of a value: an empty container, zero and None false. */
export function pyTruthy(value: unknown): boolean {
	if (value instanceof PyDict) return value.size > 0;
	if (value instanceof PyTuple || value instanceof PySet) return value.items.length > 0;
	if (value instanceof PyBytes) return value.bytes.length > 0;
	if (value instanceof PyFloat) return value.value !== 0;
	if (value instanceof PyComplex) return value.real !== 0 || value.imag !== 0;
	if (value instanceof PyInt || value instanceof PyEllipsis) return true;
	return pythonTruthy(value);
}

/** Python's `str()` of a value read here: a JSON value as `python.ts` writes it. */
export function pyStr(value: unknown): string {
	if (value instanceof PyInt) return intText(value.value);
	if (value instanceof PyFloat) return pythonFloat(value.value);
	return pythonStr(value);
}

/** A number as `json.dumps` writes it: `NaN` and `Infinity` as Python does. */
function numberJson(x: number): string {
	if (Number.isNaN(x)) return "NaN";
	if (!Number.isFinite(x)) return x > 0 ? "Infinity" : "-Infinity";
	return pythonNumber(x);
}

/** A dict key as `json.dumps` writes it: text, or a number, bool or None as text. */
function keyJson(key: unknown): string {
	if (typeof key === "string") return key;
	if (key instanceof PyFloat) return pythonFloat(key.value);
	if (typeof key === "number") return numberJson(key);
	if (key === true) return "true";
	if (key === false) return "false";
	if (key === null) return "null";
	if (key instanceof PyInt) return intText(key.value);
	throw new PyTypeError(`keys must be str, int, float, bool or None, not ${typeNameOf(key)}`);
}

/**
 * Python's `json.dumps(value)`, or with `indent`: `", "` and `": "` between
 * items (`","` with an indent), everything past ASCII escaped, a float as
 * `repr` writes it, a tuple as a list; what JSON has no form for refused,
 * in the order the encoder meets it.
 */
export function pyJsonDumps(value: unknown, indent?: number): string {
	/** A list or dict being written: its items, how far along, and what each wrote. */
	interface Open {
		dict: boolean;
		items: Array<readonly [unknown, unknown]>;
		next: number;
		parts: string[];
		depth: number;
		/** What goes before it in the container holding it: its key, for a dict's value. */
		lead: string;
	}
	/** A scalar's JSON, or a container opened for writing. */
	const start = (item: unknown, depth: number, lead: string): string | Open => {
		if (item === null || item === undefined) return `${lead}null`;
		if (item === true) return `${lead}true`;
		if (item === false) return `${lead}false`;
		if (typeof item === "number") return lead + numberJson(item);
		if (typeof item === "string") return lead + pythonJsonString(item);
		if (item instanceof PyInt) return lead + intText(item.value);
		if (item instanceof PyFloat) return lead + pythonFloat(item.value);
		if (Array.isArray(item) || item instanceof PyTuple) {
			const items: readonly unknown[] = Array.isArray(item) ? item : item.items;
			return {
				dict: false,
				items: items.map((element) => [null, element]),
				next: 0,
				parts: [],
				depth,
				lead,
			};
		}
		if (isPyDict(item))
			return { dict: true, items: pyDictItems(item), next: 0, parts: [], depth, lead };
		throw new PyTypeError(`Object of type ${typeNameOf(item)} is not JSON serializable`);
	};
	const close = (open: Open): string => {
		const [first, last] = open.dict ? ["{", "}"] : ["[", "]"];
		if (open.parts.length === 0) return `${open.lead}${first}${last}`;
		if (indent === undefined) return `${open.lead}${first}${open.parts.join(", ")}${last}`;
		const inner = " ".repeat(indent * (open.depth + 1));
		const outer = " ".repeat(indent * open.depth);
		return `${open.lead}${first}\n${inner}${open.parts.join(`,\n${inner}`)}\n${outer}${last}`;
	};
	// Written without recursion, as Python's encoder writes any depth `json.loads` reads.
	const root = start(value, 0, "");
	if (typeof root === "string") return root;
	const stack: Open[] = [root];
	for (;;) {
		const top = stack[stack.length - 1] as Open;
		if (top.next < top.items.length) {
			const [key, item] = top.items[top.next++] as readonly [unknown, unknown];
			// A key is written, or refused, before its value, as Python's encoder takes them.
			const lead = top.dict ? `${pythonJsonString(keyJson(key))}: ` : "";
			const child = start(item, top.depth + 1, lead);
			if (typeof child === "string") top.parts.push(child);
			else stack.push(child);
			continue;
		}
		stack.pop();
		const written = close(top);
		const parent = stack[stack.length - 1];
		if (parent === undefined) return written;
		parent.parts.push(written);
	}
}

// ---------------------------------------------------------------------------
// json.loads

const JSON_SPACE = new Set([" ", "\t", "\n", "\r"]);
const JSON_NUMBER = /-?(?:0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?/y;
const JSON_ESCAPES: Readonly<Record<string, string>> = {
	'"': '"',
	"\\": "\\",
	"/": "/",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
};

type JsonOpen = { list: unknown[] } | { dict: PyDict; key: string };

/**
 * Python's `json.loads(text)`: JSON with `NaN`, `Infinity` and
 * `-Infinity` besides, ints of any length short of Python's limit, a float
 * kept a float, an object's keys in order, a repeated key's last value in
 * its first place. Read without recursion, as Python reads it at any depth.
 */
export function pyJsonLoads(text: string): unknown {
	if (text.startsWith("\uFEFF"))
		throw new JsonDecodeError("Unexpected UTF-8 BOM (decode using utf-8-sig)");
	let at = 0;
	const fail = (message: string) => new JsonDecodeError(`${message}: char ${at}`);
	const skipSpace = () => {
		while (JSON_SPACE.has(text[at] ?? "")) at++;
	};
	const readString = (): string => {
		at++;
		let out = "";
		let from = at;
		for (;;) {
			const code = text.charCodeAt(at);
			// A quote, a backslash, a control character Python's strict decoder refuses, or the end.
			if (code !== 0x22 && code !== 0x5c && code >= 0x20) {
				at++;
				continue;
			}
			out += text.slice(from, at);
			if (code === 0x22) {
				at++;
				return out;
			}
			if (Number.isNaN(code)) throw fail("Unterminated string starting at");
			if (code !== 0x5c) throw fail("Invalid control character at");
			const escape = text[at + 1] ?? "";
			if (escape === "u") {
				const hex = text.slice(at + 2, at + 6);
				if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw fail("Invalid \\uXXXX escape");
				out += String.fromCharCode(Number.parseInt(hex, 16));
				at += 6;
			} else {
				const decoded = JSON_ESCAPES[escape];
				if (decoded === undefined) throw fail("Invalid \\escape");
				out += decoded;
				at += 2;
			}
			from = at;
		}
	};
	const readKey = (): string => {
		if (text[at] !== '"') throw fail("Expecting property name enclosed in double quotes");
		const key = readString();
		skipSpace();
		if (text[at] !== ":") throw fail("Expecting ':' delimiter");
		at++;
		skipSpace();
		return key;
	};
	const readScalar = (): unknown => {
		const char = text[at];
		if (char === '"') return readString();
		for (const [word, value] of [
			["null", null],
			["true", true],
			["false", false],
			["NaN", Number.NaN],
			["Infinity", Number.POSITIVE_INFINITY],
			["-Infinity", Number.NEGATIVE_INFINITY],
		] as const) {
			if (text.startsWith(word, at)) {
				at += word.length;
				return value;
			}
		}
		JSON_NUMBER.lastIndex = at;
		const number = JSON_NUMBER.exec(text);
		if (!number) throw fail("Expecting value");
		at += number[0].length;
		if (number[1] !== undefined || number[2] !== undefined) return pyFloatOf(Number(number[0]));
		if (number[0].replace("-", "").length > INT_MAX_STR_DIGITS)
			throw new PyValueError(
				`Exceeds the limit (${INT_MAX_STR_DIGITS} digits) for integer string conversion: value has ${number[0].replace("-", "").length} digits; use sys.set_int_max_str_digits() to increase the limit`,
			);
		return pyIntOf(BigInt(number[0]));
	};

	const stack: JsonOpen[] = [];
	skipSpace();
	for (;;) {
		let value: unknown;
		const char = text[at];
		if (char === "[") {
			at++;
			skipSpace();
			if (text[at] !== "]") {
				stack.push({ list: [] });
				continue;
			}
			at++;
			value = [];
		} else if (char === "{") {
			at++;
			skipSpace();
			if (text[at] !== "}") {
				stack.push({ dict: new PyDict(), key: readKey() });
				continue;
			}
			at++;
			value = new PyDict();
		} else value = readScalar();
		// Hand the value to what holds it, closing each container it completes.
		for (;;) {
			const top = stack[stack.length - 1];
			if (top === undefined) {
				skipSpace();
				if (at !== text.length) throw fail("Extra data");
				return value;
			}
			if ("list" in top) top.list.push(value);
			else top.dict.set(top.key, value);
			skipSpace();
			const next = text[at];
			if (next === ",") {
				at++;
				skipSpace();
				if ("list" in top) {
					if (text[at] === "]") throw fail("Illegal trailing comma before end of array");
				} else {
					if (text[at] === "}") throw fail("Illegal trailing comma before end of object");
					top.key = readKey();
				}
				break;
			}
			if (next === ("list" in top ? "]" : "}")) {
				at++;
				stack.pop();
				value = "list" in top ? top.list : top.dict;
				continue;
			}
			throw fail("Expecting ',' delimiter");
		}
	}
}

// ---------------------------------------------------------------------------
// ast.literal_eval

type Token =
	| { kind: "num"; value: unknown }
	| { kind: "str"; value: string; bytes: boolean }
	| { kind: "name"; text: string }
	| { kind: "op"; text: string }
	| { kind: "newline" }
	| { kind: "end" };

/**
 * Python's keywords that this reader does not parse: none of them can
 * stand in a literal. The operators among them (`and`, `or`, `not`, `in`,
 * `is`, `if … else`) are parsed, as the expressions they make are valid
 * Python that `literal_eval` refuses only when it reaches them.
 */
const KEYWORDS = new Set([
	"as",
	"assert",
	"async",
	"await",
	"break",
	"class",
	"continue",
	"def",
	"del",
	"elif",
	"except",
	"finally",
	"for",
	"from",
	"global",
	"import",
	"lambda",
	"nonlocal",
	"pass",
	"raise",
	"return",
	"try",
	"while",
	"with",
	"yield",
]);
const KEYWORD_OPERATORS = new Set(["and", "or", "not", "in", "is", "if", "else"]);
/** Operators Python's tokenizer reads as one, longest first. */
const LONG_OPERATORS = [
	"...",
	"**=",
	"//=",
	">>=",
	"<<=",
	"**",
	"//",
	"<<",
	">>",
	"==",
	"!=",
	"<=",
	">=",
	":=",
	"->",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"&=",
	"|=",
	"^=",
	"@=",
];
/** Binary operators past `+` and `-`: what they make is never a literal. */
const BINARY_OPERATORS = new Set([
	"*",
	"/",
	"//",
	"%",
	"@",
	"**",
	"<<",
	">>",
	"&",
	"|",
	"^",
	"<",
	">",
	"==",
	"!=",
	"<=",
	">=",
	"and",
	"or",
	"in",
	"is",
]);
const STRING_PREFIXES = new Set(["", "r", "u", "b", "br", "rb", "f", "fr", "rf", "t", "tr", "rt"]);
/** How deep brackets nest before Python's tokenizer gives up: "too many nested parentheses". */
const MAX_NESTING = 200;
const NAME = /[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*/y;
const NAME_CHAR = /[A-Za-z0-9_\u0080-\uFFFF]/;
const DIGITS = /\d(?:_?\d)*/y;
const RADIX_INT = [/0[xX](?:_?[0-9a-fA-F])+/y, /0[oO](?:_?[0-7])+/y, /0[bB](?:_?[01])+/y];
const CLOSER_OF: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
	"\\": "\\",
	"'": "'",
	'"': '"',
	a: "\x07",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\v",
};

const syntaxError = (message: string) => new PySyntaxError(message);

/** One escape of a string literal at `at` (its backslash): what it stands for, and its length. */
function readEscape(text: string, at: number, bytes: boolean): [string, number] {
	const next = text[at + 1] ?? "";
	if (next === "\n") return ["", 2];
	const simple = SIMPLE_ESCAPES[next];
	if (simple !== undefined) return [simple, 2];
	if (next >= "0" && next <= "7") {
		const octal = /^[0-7]{1,3}/.exec(text.slice(at + 1, at + 4))?.[0] ?? next;
		const code = Number.parseInt(octal, 8);
		return [String.fromCharCode(bytes ? code & 0xff : code), 1 + octal.length];
	}
	const hexOf = (count: number): number => {
		const hex = text.slice(at + 2, at + 2 + count);
		if (!new RegExp(`^[0-9a-fA-F]{${count}}$`).test(hex))
			throw syntaxError(`truncated \\${next} escape`);
		return Number.parseInt(hex, 16);
	};
	if (next === "x") return [String.fromCharCode(hexOf(2)), 4];
	if (!bytes && next === "u") return [String.fromCharCode(hexOf(4)), 6];
	if (!bytes && next === "U") {
		const code = hexOf(8);
		if (code > 0x10ffff) throw syntaxError("illegal Unicode character");
		return [String.fromCodePoint(code), 10];
	}
	// A named character needs Unicode's name table: refused, where Python would read it.
	if (!bytes && next === "N") throw syntaxError("\\N{...} escapes are not read here");
	return [`\\${next}`, 2];
}

/** A string literal from its opening quote at `at`: its value, and where it ends. */
function readString(text: string, at: number, prefix: string): [Token, number] {
	const raw = prefix.includes("r");
	const bytes = prefix.includes("b");
	const quote = text[at] ?? "";
	const triple = text.startsWith(quote.repeat(3), at);
	const closing = triple ? quote.repeat(3) : quote;
	let index = at + closing.length;
	let out = "";
	for (;;) {
		const char = text[index];
		if (char === undefined) throw syntaxError("unterminated string literal");
		if (text.startsWith(closing, index))
			return [{ kind: "str", value: out, bytes }, index + closing.length];
		if (char === "\n" && !triple) throw syntaxError("unterminated string literal");
		if (bytes && char > "\u007f")
			throw syntaxError("bytes can only contain ASCII literal characters");
		if (char !== "\\") {
			out += char;
			index++;
			continue;
		}
		const next = text[index + 1];
		if (next === undefined) throw syntaxError("unterminated string literal");
		if (bytes && next > "\u007f")
			throw syntaxError("bytes can only contain ASCII literal characters");
		if (raw) {
			out += char + next;
			index += 2;
			continue;
		}
		const [decoded, length] = readEscape(text, index, bytes);
		out += decoded;
		index += length;
	}
}

/** A number literal at `at`: its value, and where it ends. */
function readNumber(text: string, at: number): [Token, number] {
	const after = (end: number): number => {
		if (NAME_CHAR.test(text[end] ?? "")) throw syntaxError("invalid decimal literal");
		return end;
	};
	for (const radix of RADIX_INT) {
		radix.lastIndex = at;
		const match = radix.exec(text)?.[0];
		if (match)
			return [
				{ kind: "num", value: pyIntOf(BigInt(match.replaceAll("_", ""))) },
				after(at + match.length),
			];
	}
	const digits = (from: number): number => {
		DIGITS.lastIndex = from;
		return DIGITS.exec(text)?.[0].length ?? 0;
	};
	let end = at + digits(at);
	let isFloat = false;
	if (text[end] === ".") {
		isFloat = true;
		end += 1 + digits(end + 1);
	}
	if (text[end] === "e" || text[end] === "E") {
		let exponent = end + 1;
		if (text[exponent] === "+" || text[exponent] === "-") exponent++;
		const length = digits(exponent);
		if (length > 0) {
			isFloat = true;
			end = exponent + length;
		}
	}
	const imaginary = text[end] === "j" || text[end] === "J";
	const literal = text.slice(at, end).replaceAll("_", "");
	end = after(imaginary ? end + 1 : end);
	if (imaginary) return [{ kind: "num", value: new PyComplex(0, Number(literal)) }, end];
	if (isFloat) return [{ kind: "num", value: pyFloatOf(Number(literal)) }, end];
	if (literal.length > 1 && literal.startsWith("0") && /[1-9]/.test(literal))
		throw syntaxError("leading zeros in decimal integer literals are not permitted");
	if (literal.length > INT_MAX_STR_DIGITS)
		throw syntaxError(
			`Exceeds the limit (${INT_MAX_STR_DIGITS} digits) for integer string conversion`,
		);
	return [{ kind: "num", value: pyIntOf(BigInt(literal)) }, end];
}

/**
 * Python's tokens for an expression, as `compile(…, "eval")` reads them:
 * lines joined inside brackets and after a backslash, blank lines and
 * comments skipped, a line indented past the first refused.
 */
function tokenize(text: string): Token[] {
	const tokens: Token[] = [];
	const open: string[] = [];
	let at = 0;
	let lineStart = true;
	let lineHasTokens = false;
	while (at < text.length) {
		if (lineStart && open.length === 0) {
			let column = 0;
			for (; at < text.length; at++) {
				const char = text[at];
				if (char === " ") column++;
				else if (char === "\t") column = (Math.floor(column / 8) + 1) * 8;
				else if (char === "\f") column = 0;
				else break;
			}
			const char = text[at];
			if (char === undefined) {
				if (column > 0) throw syntaxError("unexpected indent");
				break;
			}
			if (char === "\n") {
				at++;
				continue;
			}
			if (char === "#") {
				while (at < text.length && text[at] !== "\n") at++;
				continue;
			}
			if (column > 0) throw syntaxError("unexpected indent");
			lineStart = false;
		}
		const char = text[at] ?? "";
		if (char === " " || char === "\t" || char === "\f") {
			at++;
			continue;
		}
		if (char === "#") {
			while (at < text.length && text[at] !== "\n") at++;
			continue;
		}
		if (char === "\\") {
			if (text[at + 1] !== "\n")
				throw syntaxError("unexpected character after line continuation character");
			at += 2;
			if (at >= text.length) throw syntaxError("unexpected EOF while parsing");
			continue;
		}
		if (char === "\n") {
			at++;
			if (open.length === 0) {
				if (lineHasTokens) tokens.push({ kind: "newline" });
				lineHasTokens = false;
				lineStart = true;
			}
			continue;
		}
		lineHasTokens = true;
		const isDigit = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9";
		if (isDigit(char) || (char === "." && isDigit(text[at + 1]))) {
			const [token, end] = readNumber(text, at);
			tokens.push(token);
			at = end;
			continue;
		}
		if (char === "'" || char === '"') {
			const [token, end] = readString(text, at, "");
			tokens.push(token);
			at = end;
			continue;
		}
		NAME.lastIndex = at;
		const name = NAME.exec(text)?.[0];
		if (name !== undefined) {
			const quote = text[at + name.length];
			if ((quote === "'" || quote === '"') && name.length <= 2 && /^[A-Za-z]+$/.test(name)) {
				const prefix = name.toLowerCase();
				if (!STRING_PREFIXES.has(prefix)) throw syntaxError("invalid string prefix");
				// An f-string or a t-string is a JoinedStr or a TemplateStr: never a literal.
				if (prefix.includes("f") || prefix.includes("t"))
					throw new PyValueError("malformed node or string: an f-string or t-string");
				const [token, end] = readString(text, at + name.length, prefix);
				tokens.push(token);
				at = end;
				continue;
			}
			if (KEYWORDS.has(name)) throw syntaxError(`invalid syntax: ${name}`);
			tokens.push(
				KEYWORD_OPERATORS.has(name) ? { kind: "op", text: name } : { kind: "name", text: name },
			);
			at += name.length;
			continue;
		}
		const long = LONG_OPERATORS.find((operator) => text.startsWith(operator, at));
		if (long !== undefined) {
			tokens.push({ kind: "op", text: long });
			at += long.length;
			continue;
		}
		const closer = CLOSER_OF[char];
		if (closer !== undefined) {
			if (open.length >= MAX_NESTING) throw syntaxError("too many nested parentheses");
			open.push(closer);
		} else if (char === ")" || char === "]" || char === "}") {
			if (open.pop() !== char) throw syntaxError(`unmatched '${char}'`);
		}
		tokens.push({ kind: "op", text: char });
		at++;
	}
	if (open.length > 0) throw syntaxError("'(' was never closed");
	if (lineHasTokens) tokens.push({ kind: "newline" });
	tokens.push({ kind: "end" });
	return tokens;
}

/** An expression as Python's parser builds it, as far as `literal_eval` tells its nodes apart. */
type LiteralNode =
	| { kind: "const"; value: unknown; numeric: boolean }
	| { kind: "unary"; sign: string; operand: LiteralNode }
	| { kind: "binop"; op: string; left: LiteralNode; right: LiteralNode }
	| { kind: "tuple" | "list" | "set"; items: LiteralNode[] }
	| { kind: "dict"; keys: LiteralNode[]; values: LiteralNode[] }
	| { kind: "name"; id: string }
	| { kind: "call"; func: LiteralNode; args: number }
	| { kind: "other" };

/** What may follow an expression: a bracket, a separator, or a ternary's `else`. */
const FOLLOWS = new Set([",", ")", "]", "}", ":", "else"]);

class LiteralParser {
	private at = 0;
	private readonly tokens: Token[];

	constructor(tokens: Token[]) {
		this.tokens = tokens;
	}

	private peek(): Token {
		return this.tokens[this.at] ?? { kind: "end" };
	}

	private isOp(text: string): boolean {
		const token = this.peek();
		return token.kind === "op" && token.text === text;
	}

	private expect(text: string): void {
		if (!this.isOp(text)) throw syntaxError("invalid syntax");
		this.at++;
	}

	/** The whole input: an expression, or a tuple of them without brackets, then nothing. */
	parse(): LiteralNode {
		const node = this.testList();
		while (this.peek().kind === "newline") this.at++;
		if (this.peek().kind !== "end") throw syntaxError("invalid syntax");
		return node;
	}

	/** Expressions separated by commas: one alone is itself, more (or one and a comma) a tuple. */
	private testList(): LiteralNode {
		const first = this.expression();
		if (!this.isOp(",")) return first;
		const items = [first];
		while (this.isOp(",")) {
			this.at++;
			// A trailing comma: what comes next closes the tuple.
			const next = this.peek();
			if (next.kind === "newline" || next.kind === "end") break;
			if (next.kind === "op" && (next.text === ")" || next.text === "]" || next.text === "}"))
				break;
			items.push(this.expression());
		}
		return { kind: "tuple", items };
	}

	/**
	 * An expression: a sum, or any operators past it, which make what is no
	 * literal (`1 * 2`, `a < b`, `x if y else z`) but parse as Python's do.
	 */
	private expression(): LiteralNode {
		let node = this.sum();
		for (;;) {
			const next = this.peek();
			if (next.kind !== "op") break;
			if (BINARY_OPERATORS.has(next.text) || next.text === "not") {
				this.at++;
				if (next.text === "not") this.expect("in");
				else if (next.text === "is" && this.isOp("not")) this.at++;
				this.sum();
				node = { kind: "other" };
			} else if (next.text === "if") {
				this.at++;
				this.expression();
				this.expect("else");
				this.expression();
				node = { kind: "other" };
			} else break;
		}
		const next = this.peek();
		if (
			next.kind === "op" ? !FOLLOWS.has(next.text) : next.kind !== "newline" && next.kind !== "end"
		)
			throw syntaxError("invalid syntax");
		return node;
	}

	private sum(): LiteralNode {
		let left = this.unary(0);
		while (this.isOp("+") || this.isOp("-")) {
			const op = (this.tokens[this.at++] as { text: string }).text;
			left = { kind: "binop", op, left, right: this.unary(0) };
		}
		return left;
	}

	private unary(depth: number): LiteralNode {
		if (depth > 1000) throw syntaxError("too complex");
		if (this.isOp("+") || this.isOp("-")) {
			const sign = (this.tokens[this.at++] as { text: string }).text;
			return { kind: "unary", sign, operand: this.unary(depth + 1) };
		}
		// `~x` and `not x` parse, and are never literals.
		if (this.isOp("~") || this.isOp("not")) {
			this.at++;
			this.unary(depth + 1);
			return { kind: "other" };
		}
		return this.primary();
	}

	private primary(): LiteralNode {
		let node = this.atom();
		for (;;) {
			if (this.isOp("(")) {
				this.at++;
				let args = 0;
				while (!this.isOp(")")) {
					const token = this.peek();
					const after = this.tokens[this.at + 1];
					if (token.kind === "name" && after?.kind === "op" && after.text === "=") this.at += 2;
					this.expression();
					args++;
					if (!this.isOp(",")) break;
					this.at++;
				}
				this.expect(")");
				node = { kind: "call", func: node, args };
			} else if (this.isOp("[")) {
				this.at++;
				this.testList();
				this.expect("]");
				node = { kind: "other" };
			} else if (this.isOp(".")) {
				this.at++;
				if (this.peek().kind !== "name") throw syntaxError("invalid syntax");
				this.at++;
				node = { kind: "other" };
			} else return node;
		}
	}

	private atom(): LiteralNode {
		const token = this.peek();
		if (token.kind === "num") {
			this.at++;
			return { kind: "const", value: token.value, numeric: true };
		}
		if (token.kind === "str") {
			// Adjacent literals are one: all text, or all bytes.
			let value = "";
			for (;;) {
				const next = this.peek();
				if (next.kind !== "str") break;
				if (next.bytes !== token.bytes) throw syntaxError("cannot mix bytes and nonbytes literals");
				value += next.value;
				this.at++;
			}
			return { kind: "const", value: token.bytes ? new PyBytes(value) : value, numeric: false };
		}
		if (token.kind === "name") {
			this.at++;
			if (token.text === "True") return { kind: "const", value: true, numeric: false };
			if (token.text === "False") return { kind: "const", value: false, numeric: false };
			if (token.text === "None") return { kind: "const", value: null, numeric: false };
			return { kind: "name", id: token.text };
		}
		if (token.kind !== "op") throw syntaxError("invalid syntax");
		this.at++;
		switch (token.text) {
			case "...":
				return { kind: "const", value: ELLIPSIS, numeric: false };
			case "(": {
				if (this.isOp(")")) {
					this.at++;
					return { kind: "tuple", items: [] };
				}
				const inner = this.testList();
				this.expect(")");
				return inner;
			}
			case "[": {
				const items: LiteralNode[] = [];
				while (!this.isOp("]")) {
					items.push(this.expression());
					if (!this.isOp(",")) break;
					this.at++;
				}
				this.expect("]");
				return { kind: "list", items };
			}
			case "{": {
				if (this.isOp("}")) {
					this.at++;
					return { kind: "dict", keys: [], values: [] };
				}
				const first = this.expression();
				if (this.isOp(":")) {
					this.at++;
					const keys = [first];
					const values = [this.expression()];
					while (this.isOp(",")) {
						this.at++;
						if (this.isOp("}")) break;
						keys.push(this.expression());
						this.expect(":");
						values.push(this.expression());
					}
					this.expect("}");
					return { kind: "dict", keys, values };
				}
				const items = [first];
				while (this.isOp(",")) {
					this.at++;
					if (this.isOp("}")) break;
					items.push(this.expression());
				}
				this.expect("}");
				return { kind: "set", items };
			}
			default:
				throw syntaxError("invalid syntax");
		}
	}
}

const malformed = () => new PyValueError("malformed node or string");

/** A number literal's value: an int, float or complex constant, never a bool. */
function convertNumber(node: LiteralNode): unknown {
	if (node.kind === "const" && node.numeric) return node.value;
	throw malformed();
}

function negated(value: unknown): unknown {
	if (value instanceof PyInt) return pyIntOf(-value.value);
	if (value instanceof PyFloat) return new PyFloat(-value.value);
	if (value instanceof PyComplex) return new PyComplex(-value.real, -value.imag);
	return -(value as number);
}

/** `_convert_signed_num`: a number, or one sign on one. */
function convertSignedNumber(node: LiteralNode): unknown {
	if (node.kind === "unary") {
		const operand = convertNumber(node.operand);
		return node.sign === "-" ? negated(operand) : operand;
	}
	return convertNumber(node);
}

/** A real number's value as a double, for complex arithmetic. */
const realOf = (value: unknown): number =>
	value instanceof PyInt
		? Number(value.value)
		: value instanceof PyFloat
			? value.value
			: (value as number);

/**
 * `ast.literal_eval`'s `_convert`, in its order: a dict's key, then its
 * value, then the key hashed; a set's elements each converted and hashed
 * in turn; a node that is no literal refused when it is reached.
 */
function convert(node: LiteralNode): unknown {
	switch (node.kind) {
		case "const":
			return node.value;
		case "tuple":
			return new PyTuple(node.items.map(convert));
		case "list":
			return node.items.map(convert);
		case "set": {
			const set = new PySet();
			for (const item of node.items) set.add(convert(item));
			return set;
		}
		case "dict": {
			const dict = new PyDict();
			node.keys.forEach((keyNode, index) => {
				const key = convert(keyNode);
				const value = convert(node.values[index] as LiteralNode);
				dict.set(key, value);
			});
			return dict;
		}
		case "call":
			if (node.func.kind === "name" && node.func.id === "set" && node.args === 0)
				return new PySet();
			throw malformed();
		case "binop": {
			const left = convertSignedNumber(node.left);
			const right = convertNumber(node.right);
			if (!(left instanceof PyComplex) && right instanceof PyComplex) {
				const real = realOf(left);
				return node.op === "+"
					? new PyComplex(real + right.real, right.imag)
					: new PyComplex(real - right.real, -right.imag);
			}
			throw malformed();
		}
		default:
			return convertSignedNumber(node);
	}
}

/**
 * Python's `ast.literal_eval(text)`: the text, its leading spaces and tabs
 * stripped, parsed as an expression, its newlines as Python reads them; its
 * value where it is a literal (numbers, text, bytes, `True`, `False`,
 * `None`, `...`, tuples, lists, sets, `set()`, dicts, a sign on a number, a
 * real plus or minus an imaginary).
 */
export function pyLiteralEval(source: string): unknown {
	const text = source.replace(/^[ \t]+/, "");
	if (text.includes("\0")) throw syntaxError("source code string cannot contain null bytes");
	// Python's parser reads the text as UTF-8, which has no form for half a pair.
	if (LONE_SURROGATE.test(text)) throw new PyValueError("surrogates not allowed");
	const tokens = tokenize(text.replace(/\r\n?/g, "\n"));
	return convert(new LiteralParser(tokens).parse());
}
