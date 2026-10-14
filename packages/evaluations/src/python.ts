/**
 * Python's text, where what a judge reads, or a message PostHog's tests
 * hold to, comes out of Python and JavaScript writes it otherwise:
 * `json.dumps` (`", "` and `": "` between items, everything past `~`
 * escaped), `repr()` and `str()` of a JSON value (`{'a': True}`), and a
 * float's `str()` (`1.0`, `1e-05`).
 *
 * A JSON value has no int and float here: JSON's `1` and `1.0` are one
 * number in JavaScript, so a whole number is written as an int unless the
 * caller says it is a float, as a pydantic float field makes it.
 */

const nonFinite = (x: number) => (Number.isNaN(x) ? "nan" : x > 0 ? "inf" : "-inf");

/** Python's `str()` of a float: its shortest round-tripping digits laid out as `repr` lays them out. */
export function pythonFloat(x: number): string {
	if (!Number.isFinite(x)) return nonFinite(x);
	if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
	const [mantissa = "", exponent = "0"] = Math.abs(x).toExponential().split("e");
	const digits = mantissa.replace(".", "");
	const point = Number(exponent) + 1;
	const sign = x < 0 ? "-" : "";
	if (point > -4 && point <= 16) {
		if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
		if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}.0`;
		return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
	}
	const power = point - 1;
	const body = digits.length > 1 ? `${digits.slice(0, 1)}.${digits.slice(1)}` : digits;
	return `${sign}${body}e${power < 0 ? "-" : "+"}${String(Math.abs(power)).padStart(2, "0")}`;
}

/** A JSON number as Python writes the int or float `json.loads` made of it. */
export const pythonNumber = (x: number): string =>
	Number.isInteger(x) && Math.abs(x) < 1e16 ? String(x) : pythonFloat(x);

/** What `str.isprintable()` refuses: Python's "Other" and "Separator" categories, but the space. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

/** Python's `repr()` of a str. */
export function pythonRepr(text: string): string {
	const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
	let body = "";
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if (char === quote || char === "\\") body += `\\${char}`;
		else if (char === "\n") body += "\\n";
		else if (char === "\r") body += "\\r";
		else if (char === "\t") body += "\\t";
		else if (char !== " " && UNPRINTABLE.test(char)) {
			if (code < 0x100) body += `\\x${code.toString(16).padStart(2, "0")}`;
			else if (code < 0x10000) body += `\\u${code.toString(16).padStart(4, "0")}`;
			else body += `\\U${code.toString(16).padStart(8, "0")}`;
		} else body += char;
	}
	return `${quote}${body}${quote}`;
}

/**
 * Python's `repr()` of a JSON value as `json.loads` makes it: `None`,
 * `True`, numbers as ints or floats, strings quoted, `[a, b]`, `{'k': v}` in
 * the order given.
 */
export function pythonValueRepr(value: unknown): string {
	if (value === null || value === undefined) return "None";
	if (value === true) return "True";
	if (value === false) return "False";
	if (typeof value === "number") return pythonNumber(value);
	if (typeof value === "string") return pythonRepr(value);
	if (Array.isArray(value)) return `[${value.map(pythonValueRepr).join(", ")}]`;
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		return `{${entries.map(([key, item]) => `${pythonRepr(key)}: ${pythonValueRepr(item)}`).join(", ")}}`;
	}
	// Not a JSON value: its type, rather than a guess at Python's.
	return typeof value === "bigint" ? value.toString() : `<${typeof value}>`;
}

/** Python's `str()` of a JSON value: a str as it is, anything else as `repr()`. */
export const pythonStr = (value: unknown): string =>
	typeof value === "string" ? value : pythonValueRepr(value);

/** `json.dumps`' escape of one character outside `' '..'~'`, as `ensure_ascii` writes it. */
function asciiEscape(char: string): string {
	switch (char) {
		case '"':
			return '\\"';
		case "\\":
			return "\\\\";
		case "\n":
			return "\\n";
		case "\r":
			return "\\r";
		case "\t":
			return "\\t";
		case "\b":
			return "\\b";
		case "\f":
			return "\\f";
		default: {
			let out = "";
			// One escape per UTF-16 unit: a character past U+FFFF is its surrogate pair.
			for (let at = 0; at < char.length; at++)
				out += `\\u${char.charCodeAt(at).toString(16).padStart(4, "0")}`;
			return out;
		}
	}
}

/** A str as `json.dumps` writes it: quoted, `"` and `\` escaped, and everything outside `' '..'~'` too. */
export function pythonJsonString(text: string): string {
	return `"${text.replace(/["\\]|[^ -~]/gu, asciiEscape)}"`;
}

export interface DumpsOptions {
	/** `indent=`: items a line each, indented this far a level. */
	indent?: number;
}

/**
 * Python's `json.dumps(value)`: `", "` and `": "` between items (`","`
 * with `indent`), floats as `repr` writes them, `NaN` and `Infinity` as
 * Python writes them, everything outside printable ASCII escaped.
 */
export function pythonJsonDumps(value: unknown, options: DumpsOptions = {}): string {
	const { indent } = options;
	const write = (item: unknown, depth: number): string => {
		if (item === null || item === undefined) return "null";
		if (item === true) return "true";
		if (item === false) return "false";
		if (typeof item === "number") {
			if (Number.isNaN(item)) return "NaN";
			if (!Number.isFinite(item)) return item > 0 ? "Infinity" : "-Infinity";
			return pythonNumber(item);
		}
		if (typeof item === "string") return pythonJsonString(item);
		const entries: string[] = Array.isArray(item)
			? item.map((element) => write(element, depth + 1))
			: Object.entries(item as Record<string, unknown>).map(
					([key, element]) => `${pythonJsonString(key)}: ${write(element, depth + 1)}`,
				);
		const [open, close] = Array.isArray(item) ? ["[", "]"] : ["{", "}"];
		if (entries.length === 0) return `${open}${close}`;
		if (indent === undefined) return `${open}${entries.join(", ")}${close}`;
		const inner = " ".repeat(indent * (depth + 1));
		const outer = " ".repeat(indent * depth);
		return `${open}\n${inner}${entries.join(`,\n${inner}`)}\n${outer}${close}`;
	};
	return write(value, 0);
}
