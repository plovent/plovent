/**
 * An OTLP `AnyValue` as text, the two ways PostHog's logs pipeline writes it
 * (`rust/capture-logs/src/log_record.rs` at `6e7cc9f`, and ClickHouse's
 * `JSONExtractString` in the logs table's Kafka view):
 *
 * - **serde_json's**, which capture-logs writes a log's body in when it is
 *   not a string, and every attribute value before the view reads it:
 *   compact, a double as `ryu` prints it (`1.0`, `1e21`), a non-finite one
 *   `null`, bytes as a base64 string, a key-value list's entries without a
 *   value left out and a repeated key's last value kept.
 * - **as stored**: what the view keeps of that text, which is what PostHog's
 *   API answers. A string is its contents and `null` is empty; anything
 *   else is ClickHouse's re-serialization of the JSON, compact, a whole
 *   double as an integer (`1`), a string escaping `/` as `\/`.
 *
 * PostHog collects a key-value list into a hash map, so its keys come out
 * in no set order; here they keep the order they were sent in.
 */

import type { LogKeyValue, LogValue } from "./logs-model.ts";

/** Standard base64, padded, as Rust's `BASE64_STANDARD` writes it. */
export function base64(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/**
 * A finite double as `ryu` writes it (`format64`), which serde_json uses:
 * the shortest digits that read back as the same double, in decimal from
 * 10^-5 to 10^16 with a `.0` where whole, else as `<digits>e<exponent>`.
 */
export function ryuDouble(x: number): string {
	if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
	const sign = x < 0 ? "-" : "";
	// `toExponential()` gives the shortest round-trip digits, as ryu does.
	const [mantissa, exp] = Math.abs(x).toExponential().split("e") as [string, string];
	const digits = mantissa.replace(".", "");
	const length = digits.length;
	const kk = Number(exp) + 1;
	const k = kk - length;
	let out: string;
	if (k >= 0 && kk <= 16) out = `${digits}${"0".repeat(k)}.0`;
	else if (kk > 0 && kk <= 16) out = `${digits.slice(0, kk)}.${digits.slice(kk)}`;
	else if (kk > -5 && kk <= 0) out = `0.${"0".repeat(-kk)}${digits}`;
	else if (length === 1) out = `${digits}e${kk - 1}`;
	else out = `${digits[0]}.${digits.slice(1)}e${kk - 1}`;
	return sign + out;
}

/**
 * A finite double as ClickHouse writes it (`writeFloatText`): a whole one
 * below 2^63 as an integer; else its shortest digits, as JavaScript writes
 * them, the exponent without its `+`.
 */
export function clickhouseDouble(x: number): string {
	if (Number.isInteger(x) && Math.abs(x) < 2 ** 63) {
		return Object.is(x, -0) ? "-0" : BigInt(x).toString();
	}
	return String(x).replace("e+", "e");
}

/** A string as ClickHouse's `writeJSONString` quotes it: `/` escaped, control characters as `\u00XX`. */
export function clickhouseString(s: string): string {
	let out = '"';
	for (const char of s) {
		const code = char.codePointAt(0) as number;
		switch (char) {
			case "\b":
				out += "\\b";
				break;
			case "\f":
				out += "\\f";
				break;
			case "\n":
				out += "\\n";
				break;
			case "\r":
				out += "\\r";
				break;
			case "\t":
				out += "\\t";
				break;
			case "\\":
				out += "\\\\";
				break;
			case "/":
				out += "\\/";
				break;
			case '"':
				out += '\\"';
				break;
			case " ":
				out += "\\u2028";
				break;
			case " ":
				out += "\\u2029";
				break;
			default:
				out += code <= 0x1f ? `\\u00${code.toString(16).toUpperCase().padStart(2, "0")}` : char;
		}
	}
	return `${out}"`;
}

/** A key-value list's entries as serde collects them: those without a value left out, a repeated key's last value kept. */
function entries(values: readonly LogKeyValue[]): Map<string, LogValue | null> {
	const map = new Map<string, LogValue | null>();
	for (const kv of values) {
		if (kv.value === undefined) continue;
		map.set(kv.key, kv.value);
	}
	return map;
}

type Writer = {
	string(s: string): string;
	double(x: number): string;
};

const SERDE: Writer = { string: (s) => JSON.stringify(s), double: ryuDouble };
const CLICKHOUSE: Writer = { string: clickhouseString, double: clickhouseDouble };

function write(value: LogValue | null, w: Writer): string {
	if (value === null) return "null";
	switch (value.kind) {
		case "string":
			return w.string(value.value);
		case "bool":
			return value.value ? "true" : "false";
		case "int":
			return value.value.toString();
		case "double":
			return Number.isFinite(value.value) ? w.double(value.value) : "null";
		case "bytes":
			return w.string(base64(value.value));
		case "array":
			return `[${value.values.map((one) => write(one, w)).join(",")}]`;
		case "kvlist": {
			const parts: string[] = [];
			for (const [key, one] of entries(value.values))
				parts.push(`${w.string(key)}:${write(one, w)}`);
			return `{${parts.join(",")}}`;
		}
	}
}

/** serde_json's text of an `AnyValue`: `any_value_to_json(v).to_string()`. */
export function serdeJson(value: LogValue | null): string {
	return write(value, SERDE);
}

/**
 * An attribute's value as PostHog stores it: a string's contents; nothing
 * for no value, an empty one or a non-finite double; else its JSON as
 * ClickHouse writes it back. A key-value pair sent without its value is
 * capture's empty string.
 */
export function storedValue(value: LogValue | null | undefined): string {
	if (value === undefined || value === null) return "";
	if (value.kind === "string") return value.value;
	if (value.kind === "bytes") return base64(value.value);
	if (value.kind === "double" && !Number.isFinite(value.value)) return "";
	return write(value, CLICKHOUSE);
}

/**
 * capture-logs' `extract_string_from_map`: the text serde wrote, a JSON
 * string's contents where it is one.
 */
export function serdeString(value: LogValue | null | undefined): string {
	// A pair without a value is written as the empty string.
	if (value === undefined) return "";
	if (value !== null && value.kind === "string") return value.value;
	return serdeJson(value);
}

/**
 * The text capture-logs keeps an attribute as before the view reads it:
 * serde's JSON of its value, `""` for a pair sent without one.
 */
export function serdeText(value: LogValue | null | undefined): string {
	return value === undefined ? '""' : serdeJson(value);
}
