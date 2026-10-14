/**
 * Exact decimal arithmetic, on integers.
 *
 * A token rate is 0.0000025 dollars and a call reports 1,048,576 tokens; in
 * binary floating point their product is 2.6214400000000004 dollars per
 * million, and the error compounds over the six components a cost is summed
 * from. PostHog multiplies and adds with `js-big-decimal` to avoid that, and
 * these are the three operations it uses: `multiply`, `add`, `subtract`.
 *
 * plovent's Worker carries no runtime dependencies, so this does the same
 * with `bigint`: a value is an integer and a scale, `digits / 10^scale`, and
 * every operation is exact. The result is a decimal string, which the caller
 * turns into a number exactly as PostHog does — so the number stored is the
 * same number PostHog stores, not a near one.
 *
 * A value that is not a decimal at all gives `"NaN"`, which propagates through
 * the operations, because PostHog's arithmetic produces a NaN there too and
 * its callers test for it before storing anything.
 */

/** `digits / 10^scale`, with `scale >= 0`. */
interface Decimal {
	digits: bigint;
	scale: number;
}

export const NAN = "NaN";

const PATTERN = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

/** A decimal, or null where the value is not one. */
function parse(value: number | string): Decimal | null {
	if (typeof value === "number") {
		// `String` gives exponent form for very small or very large values, which
		// the pattern below reads; a non-finite number spells "NaN" or
		// "Infinity", which it rejects.
		return parse(String(value));
	}

	const text = value.trim();
	const match = PATTERN.exec(text);
	if (!match) return null;

	const [, sign, whole = "", fraction = "", exponent] = match;
	if (whole === "" && fraction === "") return null;

	let digits = BigInt(`${whole}${fraction}` || "0");
	let scale = fraction.length - Number(exponent ?? 0);
	if (scale < 0) {
		digits *= 10n ** BigInt(-scale);
		scale = 0;
	}
	return { digits: sign === "-" ? -digits : digits, scale };
}

/** The same value at a scale of at least `scale`. */
function at(value: Decimal, scale: number): bigint {
	return value.digits * 10n ** BigInt(scale - value.scale);
}

function format(value: Decimal): string {
	const negative = value.digits < 0n;
	const digits = (negative ? -value.digits : value.digits).toString();
	if (value.scale === 0) return `${negative ? "-" : ""}${digits}`;

	const padded = digits.padStart(value.scale + 1, "0");
	const whole = padded.slice(0, padded.length - value.scale);
	// Trailing zeros are noise: a product's scale is the sum of its operands',
	// so a rate of 0.0000025 times 1048576 would end "2.6214400". The number is
	// the same either way; the shorter spelling is the one worth reading.
	const fraction = padded.slice(padded.length - value.scale).replace(/0+$/, "");
	const sign = negative && (whole !== "0" || fraction !== "") ? "-" : "";
	return fraction === "" ? `${sign}${whole}` : `${sign}${whole}.${fraction}`;
}

function combine(
	a: number | string,
	b: number | string,
	how: (left: bigint, right: bigint) => bigint,
): string {
	const left = parse(a);
	const right = parse(b);
	if (!left || !right) return NAN;
	const scale = Math.max(left.scale, right.scale);
	return format({ digits: how(at(left, scale), at(right, scale)), scale });
}

export function add(a: number | string, b: number | string): string {
	return combine(a, b, (left, right) => left + right);
}

export function subtract(a: number | string, b: number | string): string {
	return combine(a, b, (left, right) => left - right);
}

export function multiply(a: number | string, b: number | string): string {
	const left = parse(a);
	const right = parse(b);
	if (!left || !right) return NAN;
	return format({ digits: left.digits * right.digits, scale: left.scale + right.scale });
}

/**
 * The number a decimal string stands for — the nearest double, as
 * `parseFloat` gives it, which is what is stored.
 */
export function toNumber(value: string): number {
	return Number.parseFloat(value);
}
