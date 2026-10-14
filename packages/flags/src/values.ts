/**
 * Values as PostHog's property matching reads them
 * (`rust/feature-flags/src/properties/property_matching.rs`).
 */

/** A value as text: a string as it is, anything else as its JSON. */
export function text(value: unknown): string {
	return typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
}

/** Rust's `str::parse::<f64>`: no whitespace, no hex, `inf` and `nan` in any case. */
const RUST_FLOAT = /^[+-]?(?:(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|inf|infinity|nan)$/i;

/** Text as Rust reads a float from it, or null where Rust would refuse it. */
export function rustFloat(value: string): number | null {
	if (!RUST_FLOAT.test(value)) return null;
	const body = value.replace(/^[+-]/, "").toLowerCase();
	const sign = value.startsWith("-") ? -1 : 1;
	if (body === "inf" || body === "infinity") return sign * Number.POSITIVE_INFINITY;
	if (body === "nan") return Number.NaN;
	return Number(value);
}

/** A value as a number: a number as it is, anything else parsed from its text. */
export function number(value: unknown): number | null {
	return typeof value === "number" ? value : rustFloat(text(value));
}

/** Lowercase the ASCII letters only, as Rust's `to_ascii_lowercase` does. */
export const asciiLower = (value: string) => value.replace(/[A-Z]+/g, (s) => s.toLowerCase());

/** `true` or `false`, as a boolean or as text in any ASCII case; an array of them. */
export function truthyOrFalsy(value: unknown): boolean {
	if (typeof value === "boolean") return true;
	if (typeof value === "string") return /^(?:true|false)$/i.test(value);
	if (Array.isArray(value)) return value.every(truthyOrFalsy);
	return false;
}

export function truthy(value: unknown): boolean {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") return /^true$/i.test(value);
	if (Array.isArray(value)) return value.every(truthy);
	return false;
}
