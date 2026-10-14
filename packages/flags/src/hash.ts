/**
 * PostHog's flag hash, `sha1_60_v1`: SHA-1 of the prefix, identifier and salt
 * with no separator; the first 60 bits as a binary64, divided by 2⁶⁰−1 as a
 * binary64. `rust/feature-flags/src/flags/flag_matching_utils.rs`
 * (`calculate_hash`), and the harness's `corpus/hash_sha1_60_v1.json`.
 */

/** 2⁶⁰−1, which binary64 holds as 2⁶⁰ exactly: the division is one rounding. */
const SCALE = Number(0xfffffffffffffffn);

/** An identifier as it is hashed: its first 200 Unicode scalar values. */
export function truncated(identifier: string): string {
	// Fewer than 200 UTF-16 units is fewer than 200 scalar values.
	return identifier.length <= 200 ? identifier : Array.from(identifier).slice(0, 200).join("");
}

/** A number in [0, 1], the same for the same prefix, identifier and salt. */
export async function hash01(prefix: string, identifier: string, salt: string): Promise<number> {
	const input = new TextEncoder().encode(`${prefix}${truncated(identifier)}${salt}`);
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", input));
	let n = 0n;
	for (let i = 0; i < 8; i++) n = (n << 8n) | BigInt(digest[i] as number);
	// Number() of a BigInt rounds to nearest, ties to even, as Rust's `as f64` does.
	return Number(n >> 4n) / SCALE;
}

/** Whether a hash is inside a rollout: 100 takes everyone without hashing. */
export async function inRollout(percentage: number, hash: () => Promise<number>): Promise<boolean> {
	if (percentage === 100) return true;
	return (await hash()) <= percentage / 100;
}

/**
 * The variant a hash selects: the first whose running share exceeds it, the
 * shares added up left to right as binary64. When rounding leaves the hash
 * past the last boundary, the last variant (Rules v2's final variant fallback).
 */
export function selectVariant<V extends { weight: number }>(
	hash: number,
	variants: readonly V[],
): V {
	let boundary = 0;
	for (const variant of variants) {
		boundary += variant.weight / 100;
		if (hash < boundary) return variant;
	}
	return variants[variants.length - 1] as V;
}
