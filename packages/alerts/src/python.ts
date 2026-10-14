/**
 * Python's text, and its list indexing, where PostHog's messages and series
 * depend on them and JavaScript's differ: a float's `str()` keeps `.0` on a
 * whole number and turns to an exponent at 1e16 and below 1e-4 (`5.0`,
 * `1e-05`); a fixed or percent format rounds an exact tie to even, on the
 * double's exact value (`f"{0.125:.2f}"` is `0.12` where `toFixed` gives
 * `0.13`), and keeps the minus sign of a negative that rounds to zero; a
 * negative index counts from the end, and one out of range raises.
 */

/** A double as `mantissa × 2^exponent`, exactly, as `@plovent/query`'s `pythonRound` takes one apart. */
function decompose(x: number): { mantissa: bigint; exponent: number } {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, x);
	const bits = view.getBigUint64(0);
	const biased = Number((bits >> 52n) & 0x7ffn);
	const fraction = bits & ((1n << 52n) - 1n);
	if (biased === 0) return { mantissa: fraction, exponent: -1074 };
	return { mantissa: fraction | (1n << 52n), exponent: biased - 1075 };
}

/** The integer nearest `|x| × 10^digits`, an exact tie going to the even one, as CPython's `dtoa` rounds. */
function scaledHalfEven(x: number, digits: number): bigint {
	const { mantissa, exponent } = decompose(Math.abs(x));
	const scaled = mantissa * 10n ** BigInt(digits);
	if (exponent >= 0) return scaled << BigInt(exponent);
	const denominator = 1n << BigInt(-exponent);
	let q = scaled / denominator;
	const twice = 2n * (scaled - q * denominator);
	if (twice > denominator || (twice === denominator && q % 2n === 1n)) q += 1n;
	return q;
}

const nonFinite = (x: number) => (Number.isNaN(x) ? "nan" : x > 0 ? "inf" : "-inf");

const negative = (x: number) => x < 0 || Object.is(x, -0);

/** Python's `format(x, f".{digits}f")`. */
export function pythonFixed(x: number, digits: number): string {
	if (!Number.isFinite(x)) return nonFinite(x);
	const text = scaledHalfEven(x, digits)
		.toString()
		.padStart(digits + 1, "0");
	const sign = negative(x) ? "-" : "";
	if (digits === 0) return `${sign}${text}`;
	return `${sign}${text.slice(0, -digits)}.${text.slice(-digits)}`;
}

/** Python's `format(x, f".{digits}%")`: x times 100, as a double, then fixed and a percent sign (`inf%`). */
export function pythonPercent(x: number, digits: number): string {
	return `${pythonFixed(x * 100, digits)}%`;
}

/** Python's `str()` of a float, its shortest round-tripping digits laid out as `repr` lays them out. */
export function pythonFloat(x: number): string {
	if (!Number.isFinite(x)) return nonFinite(x);
	if (x === 0) return negative(x) ? "-0.0" : "0.0";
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

/** Python's `repr()` of a str, for the messages that quote a value (`{value!r}`). */
export function pythonRepr(text: string): string {
	const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
	let body = "";
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if (char === quote || char === "\\") body += `\\${char}`;
		else if (char === "\n") body += "\\n";
		else if (char === "\r") body += "\\r";
		else if (char === "\t") body += "\\t";
		else if (code < 0x20 || code === 0x7f) body += `\\x${code.toString(16).padStart(2, "0")}`;
		else body += char;
	}
	return `${quote}${body}${quote}`;
}

/** Python's `int(text, 10)`: whitespace around, a sign, underscores between digits; null where Python raises. */
export function pythonInt(text: string): number | null {
	const match = /^\s*([+-]?)(\d(?:_?\d)*)\s*$/.exec(text);
	if (!match) return null;
	const n = Number((match[2] ?? "").replaceAll("_", ""));
	return match[1] === "-" ? -n || 0 : n;
}

/** An instant as Python's `datetime.isoformat()` writes an aware UTC one, microseconds only when there are any. */
export function pythonIsoformat(ms: number): string {
	const at = new Date(ms).toISOString();
	const fraction = ms % 1000 === 0 ? "" : `.${at.slice(20, 23)}000`;
	return `${at.slice(0, 19)}${fraction}+00:00`;
}

/** Python's `items[index]`: a negative index counts from the end, and one out of range raises its `IndexError`. */
export function pyIndex<T>(items: readonly T[], index: number): T {
	const at = index < 0 ? items.length + index : index;
	if (at < 0 || at >= items.length) throw new RangeError("list index out of range");
	return items[at] as T;
}

/**
 * Python's `repr()` of a JSON value as Python's `json` reads it: `None`,
 * `True`, an int as an int, a float as `str()` writes it, a str quoted,
 * `[a, b]`, `{'k': v}` in the order given. A whole-valued float is an int
 * here: JSON's `1.0` and `1` are one number in JavaScript.
 */
export function pythonValueRepr(value: unknown): string {
	if (value === null || value === undefined) return "None";
	if (value === true) return "True";
	if (value === false) return "False";
	if (typeof value === "number")
		return Number.isInteger(value) ? String(value) : pythonFloat(value);
	if (typeof value === "string") return pythonRepr(value);
	if (Array.isArray(value)) return `[${value.map(pythonValueRepr).join(", ")}]`;
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		return `{${entries.map(([key, item]) => `${pythonRepr(key)}: ${pythonValueRepr(item)}`).join(", ")}}`;
	}
	// Not a JSON value: its type, rather than a guess at Python's.
	return typeof value === "bigint" ? value.toString() : `<${typeof value}>`;
}

/** Python's `str()` of a JSON value, which an f-string's `{value}` writes: a str as it is, anything else as `repr()`. */
export const pythonValueStr = (value: unknown): string =>
	typeof value === "string" ? value : pythonValueRepr(value);

/** Python's name for the type of a JSON value, as `type(value).__name__` gives it. */
export function pythonTypeName(value: unknown): string {
	if (value === null || value === undefined) return "NoneType";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
	if (typeof value === "string") return "str";
	if (Array.isArray(value)) return "list";
	return "dict";
}
