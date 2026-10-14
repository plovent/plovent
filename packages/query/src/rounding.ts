/**
 * Rounding as PostHog's two languages round, which neither SQL engine here
 * does: Basin SQL's and DuckDB's `round` take halves away from zero.
 */

/** A double as `mantissa × 2^exponent`, exactly. */
function decompose(x: number): { mantissa: bigint; exponent: number } {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, x);
	const bits = view.getBigUint64(0);
	const sign = bits >> 63n === 1n ? -1n : 1n;
	const biased = Number((bits >> 52n) & 0x7ffn);
	const fraction = bits & ((1n << 52n) - 1n);
	if (biased === 0) return { mantissa: sign * fraction, exponent: -1074 };
	return { mantissa: sign * (fraction | (1n << 52n)), exponent: biased - 1075 };
}

/**
 * Python's `round(x, digits)`: the decimal of that many places nearest x's
 * exact binary value, an exact tie going to the even neighbour, as CPython
 * rounds through `_Py_dg_dtoa`. So `round(0.125, 2)` is 0.12, and
 * `round(2.675, 2)` 2.67, its double being just below.
 */
export function pythonRound(x: number, digits = 0): number {
	if (!Number.isFinite(x)) return x;
	const { mantissa, exponent } = decompose(x);
	let scaled = mantissa * 10n ** BigInt(digits);
	let q: bigint;
	if (exponent >= 0) {
		q = scaled << BigInt(exponent);
	} else {
		const negative = scaled < 0n;
		if (negative) scaled = -scaled;
		const denominator = 1n << BigInt(-exponent);
		q = scaled / denominator;
		const twice = 2n * (scaled - q * denominator);
		if (twice > denominator || (twice === denominator && q % 2n === 1n)) q += 1n;
		if (negative) q = -q;
	}
	return Number(`${q}e-${digits}`);
}

/**
 * ClickHouse's `round(x, digits)` of a `Float64`, as SQL: `x × 10^digits`
 * rounded half to even — its `nearbyint` — then divided back. Unlike
 * Python's, the product is rounded, as a double, before its tie is seen.
 * Exact for the values here: below 2^52, a double's fraction is exact.
 */
export function clickhouseRoundSql(x: string, digits: number): string {
	const scale = 10 ** digits;
	const s = `(${x}) * ${scale}`;
	const even = `CASE WHEN (${s}) - floor(${s}) = 0.5 THEN floor(${s}) + abs(CAST(floor(${s}) AS BIGINT) % 2) ELSE round(${s}) END`;
	return digits === 0 ? `(${even})` : `((${even}) / ${scale})`;
}
