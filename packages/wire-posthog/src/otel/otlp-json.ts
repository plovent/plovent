/**
 * OTLP/JSON as PostHog's capture-logs reads it, the parts every signal
 * shares: opentelemetry-proto 0.29's serde types (`with-serde`) after
 * `patch_otel_json` (`rust/capture-logs/src/service.rs` at `6e7cc9f`), one
 * JSON value or, when the body is not one, JSON Lines, each line a request
 * of its own (`parse_otel_message`, `parse_otel_metrics_message`).
 *
 * - Keys are lowerCamelCase and unknown keys are ignored. A missing field
 *   takes its default, but for a key-value pair's `key` and an array's or a
 *   key-value list's `values`, which serde requires; a `null` is no value
 *   only where the field is optional (a resource, a scope, a body, a
 *   value), and an error elsewhere.
 * - `{}` or `null` as a `value` or `body` is none sent (the patch); an
 *   `AnyValue` with no known key is an error; with several, the last in key
 *   order wins, as serde_json's map orders them.
 * - Trace and span ids are hex, either case; `bytesValue` is padded
 *   standard base64; `intValue` a number or a decimal string.
 *
 * A JSON number past 2^53 has been rounded by `JSON.parse` before it is
 * read, and a whole number written with a fraction (`5.0`) reads as one
 * without it, where serde refuses it as an integer; posthog-js sends 64-bit
 * integers as strings.
 */

import type { InstrumentationScope, LogKeyValue, LogValue } from "./logs-model.ts";

export class OtlpJsonError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OtlpJsonError";
	}
}

/** serde_json's recursion limit. */
const RECURSION_LIMIT = 128;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * A body as JSON: one value, read by `read`, else JSON Lines, each line read
 * and `merge`d into the first. Throws `OtlpJsonError` where neither reads.
 */
export function parseOtlpJson<T>(
	body: Uint8Array,
	read: (json: unknown) => T,
	empty: () => T,
	merge: (into: T, line: T) => void,
): T {
	let text: string | null = null;
	try {
		text = utf8.decode(body);
	} catch {
		// Not UTF-8: neither one value nor lines.
	}
	if (text !== null) {
		let one: unknown;
		let parsed = false;
		try {
			one = JSON.parse(text);
			parsed = true;
		} catch {
			// Not one value: lines, below.
		}
		if (parsed) return read(one);
	}
	if (text === null) throw new OtlpJsonError("invalid utf-8 sequence");
	const merged = empty();
	for (const raw of text.split("\n")) {
		const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
		if (line.trim() === "") continue;
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch (error) {
			throw new OtlpJsonError(error instanceof Error ? error.message : String(error));
		}
		merge(merged, read(value));
	}
	return merged;
}

/** A `Resource`'s attributes; its dropped count checked, as serde reads it. */
export function readResource(value: unknown): LogKeyValue[] {
	const raw = object(value, "Resource");
	if (raw.droppedAttributesCount !== undefined) {
		uint32(raw.droppedAttributesCount, "droppedAttributesCount");
	}
	return readAttributes(defaulted(raw.attributes, []), 0);
}

/** An `InstrumentationScope`: its name and version, its attributes checked. */
export function readScope(value: unknown): InstrumentationScope {
	const raw = object(value, "InstrumentationScope");
	if (raw.attributes !== undefined) readAttributes(raw.attributes, 0);
	if (raw.droppedAttributesCount !== undefined) {
		uint32(raw.droppedAttributesCount, "droppedAttributesCount");
	}
	return {
		name: str(defaulted(raw.name, ""), "name"),
		version: str(defaulted(raw.version, ""), "version"),
	};
}

export function readAttributes(value: unknown, depth: number): LogKeyValue[] {
	return list(value, "attributes").map((item) => readKeyValue(item, depth));
}

function readKeyValue(value: unknown, depth: number): LogKeyValue {
	const raw = object(value, "KeyValue");
	if (!("key" in raw)) throw new OtlpJsonError("missing field `key`");
	const out: LogKeyValue = { key: str(raw.key, "key") };
	// `null` and `{}` (the patch) are no value at all, as a pair sent without one.
	const read = raw.value === undefined ? null : readAnyValueField(raw.value, depth + 1);
	if (read !== null) out.value = read;
	return out;
}

/** A `value` or `body` field: `null` and `{}` are no value. */
export function readAnyValueField(value: unknown, depth: number): LogValue | null {
	if (value === null) return null;
	if (isEmptyObject(value)) return null;
	return readAnyValue(value, depth);
}

const KNOWN = [
	"arrayValue",
	"boolValue",
	"bytesValue",
	"doubleValue",
	"intValue",
	"kvlistValue",
	"stringValue",
] as const;

/** An `AnyValue` object, as the 0.29 visitor reads it: its known keys, the last in key order winning. */
function readAnyValue(value: unknown, depth: number): LogValue {
	if (depth > RECURSION_LIMIT) throw new OtlpJsonError("recursion limit exceeded");
	const raw = object(value, "AnyValue");
	let out: LogValue | null = null;
	for (const key of Object.keys(raw).sort()) {
		if (!(KNOWN as readonly string[]).includes(key)) continue;
		const field = raw[key];
		switch (key as (typeof KNOWN)[number]) {
			case "stringValue":
				out = { kind: "string", value: str(field, "stringValue") };
				break;
			case "boolValue":
				out = { kind: "bool", value: bool(field, "boolValue") };
				break;
			case "intValue":
				out = { kind: "int", value: i64(field, "intValue") };
				break;
			case "doubleValue":
				out = { kind: "double", value: f64(field, "doubleValue") };
				break;
			case "arrayValue": {
				const array = object(field, "ArrayValue");
				if (!("values" in array)) throw new OtlpJsonError("missing field `values`");
				out = {
					kind: "array",
					values: list(array.values, "values").map((item) => readAnyValue(item, depth + 1)),
				};
				break;
			}
			case "kvlistValue": {
				const kvlist = object(field, "KeyValueList");
				if (!("values" in kvlist)) throw new OtlpJsonError("missing field `values`");
				out = { kind: "kvlist", values: readAttributes(kvlist.values, depth + 1) };
				break;
			}
			case "bytesValue":
				out = { kind: "bytes", value: base64Bytes(field, "bytesValue") };
				break;
		}
	}
	if (out === null) throw new OtlpJsonError("Invalid data for Value, no known keys found");
	return out;
}

export function isEmptyObject(value: unknown): boolean {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.keys(value).length === 0
	);
}

/** Whether an optional message field is absent: missing or `null`. */
export function optional(value: unknown): boolean {
	return value === undefined || value === null;
}

/** A field serde fills when missing: present, it must hold its type (`null` included). */
export function defaulted<T>(value: unknown, fallback: T): unknown {
	return value === undefined ? fallback : value;
}

export function object(value: unknown, what: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw typeError(what, "a map");
	}
	return value as Record<string, unknown>;
}

export function list(value: unknown, what: string): unknown[] {
	if (!Array.isArray(value)) throw typeError(what, "a sequence");
	return value;
}

export function str(value: unknown, what: string): string {
	if (typeof value !== "string") throw typeError(what, "a string");
	return value;
}

export function bool(value: unknown, what: string): boolean {
	if (typeof value !== "boolean") throw typeError(what, "a boolean");
	return value;
}

/** An `f64`: any JSON number. */
export function f64(value: unknown, what: string): number {
	if (typeof value !== "number") throw typeError(what, "f64");
	return value;
}

/** An integer as serde reads one from a number, or from a decimal string where `strings`. */
function integer(value: unknown, what: string, strings: boolean): bigint {
	if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
	if (strings && typeof value === "string" && /^[+-]?\d+$/.test(value)) return BigInt(value);
	throw typeError(what, "an integer");
}

const U64_MAX = 0xffff_ffff_ffff_ffffn;

/** A `u64` from a number, or a decimal string: what the patch's coercions leave. */
export function u64(value: unknown, what: string): bigint {
	const parsed = integer(value, what, true);
	if (parsed < 0n || parsed > U64_MAX) throw typeError(what, "a u64");
	return parsed;
}

export function i64(value: unknown, what: string): bigint {
	const parsed = integer(value, what, true);
	if (parsed < -(2n ** 63n) || parsed >= 2n ** 63n) throw typeError(what, "an i64");
	return parsed;
}

/**
 * A `u64` that opentelemetry-proto reads with `deserialize_string_to_u64`:
 * a decimal string only, as Rust parses a `u64` (a `+` allowed, not a `-`).
 */
export function stringU64(value: unknown, what: string): bigint {
	if (typeof value !== "string") throw typeError(what, "a string");
	if (!/^\+?\d+$/.test(value)) throw new OtlpJsonError(`invalid digit found in string: ${what}`);
	const parsed = BigInt(value);
	if (parsed > U64_MAX) throw new OtlpJsonError(`number too large to fit in target type: ${what}`);
	return parsed;
}

/** A JSON number in range: serde reads a fixed-width integer from a number only. */
export function int32(value: unknown, what: string): number {
	if (typeof value !== "number" || !Number.isInteger(value)) throw typeError(what, "i32");
	if (value < -(2 ** 31) || value >= 2 ** 31) throw typeError(what, "i32");
	return value;
}

export function uint32(value: unknown, what: string): number {
	if (typeof value !== "number" || !Number.isInteger(value)) throw typeError(what, "u32");
	if (value < 0 || value >= 2 ** 32) throw typeError(what, "u32");
	return value;
}

/** The `hex` crate's decode: an even number of hex digits, either case; `""` is no bytes. */
export function hexBytes(value: unknown, what: string): Uint8Array {
	const hex = str(value, what);
	if (hex.length % 2 !== 0) throw new OtlpJsonError(`invalid ${what}: Odd number of digits`);
	if (!/^[0-9a-fA-F]*$/.test(hex)) throw new OtlpJsonError(`invalid ${what}: Invalid character`);
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}

/** Standard base64 with its padding, as the `base64` crate's `decode` takes it. */
function base64Bytes(value: unknown, what: string): Uint8Array {
	const text = str(value, what);
	if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
		throw typeError(what, "base64");
	}
	return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

export function typeError(what: string, expected: string): OtlpJsonError {
	return new OtlpJsonError(`invalid type for \`${what}\`: expected ${expected}`);
}
