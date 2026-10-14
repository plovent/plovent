/**
 * LZ4, compressing only, in the block format Parquet's LZ4_RAW codec means:
 * sequences of literals and a match, with no frame and no size before them —
 * the page header holds the sizes. (Parquet's older LZ4 codec is ambiguous,
 * Hadoop's framing or none depending on the writer, and deprecated for it;
 * pyarrow writes LZ4_RAW when asked for "lz4".)
 *
 * A port of the reference library's fast path (lz4 1.10.0's
 * `LZ4_compress_generic`, in lib/lz4.c, for one block with no dictionary, at
 * acceleration 1; BSD-2-Clause, Copyright (c) 2011-2020 Yann Collet, its text
 * in LICENSES/lz4): a hash table of where each 4-byte sequence was last
 * seen — 16K entries of 4 bytes hashed, where lz4 on a 64-bit machine hashes
 * 5 into 4K; a hit within 64 KiB is a match, extended back over the literals
 * before it and forward as far as the bytes agree, and the search steps
 * faster the longer it goes without one. The format's end rules hold: no
 * match starts in the last 12 bytes, and the last 5 are literals.
 */

const MIN_MATCH = 4;
const LAST_LITERALS = 5;
const MATCH_FREE = 12;
const MAX_DISTANCE = 0xffff;
const HASH_BITS = 14;
const SKIP_TRIGGER = 6;

const load32 = (b: Uint8Array, i: number) =>
	(b[i] as number) |
	((b[i + 1] as number) << 8) |
	((b[i + 2] as number) << 16) |
	((b[i + 3] as number) << 24);

const hash = (u: number) => Math.imul(u, 2654435761) >>> (32 - HASH_BITS);

/** `input` as an LZ4 block. */
export function lz4Compress(input: Uint8Array): Uint8Array {
	const n = input.length;
	const out = new Uint8Array(n + Math.floor(n / 255) + 16);
	let op = 0;
	let anchor = 0;
	if (n > MATCH_FREE) {
		// Entries start at 0, the first byte, which a hit then checks.
		const table = new Int32Array(1 << HASH_BITS);
		const searchEnd = n - MATCH_FREE + 1;
		const matchEnd = n - LAST_LITERALS;
		let ip = 1;
		let forward = hash(load32(input, ip));
		search: for (;;) {
			let match = 0;
			let forwardIp = ip;
			let step = 1;
			let misses = 1 << SKIP_TRIGGER;
			do {
				const h = forward;
				ip = forwardIp;
				forwardIp += step;
				step = misses++ >> SKIP_TRIGGER;
				if (forwardIp > searchEnd) break search;
				match = table[h] as number;
				forward = hash(load32(input, forwardIp));
				table[h] = ip;
			} while (match + MAX_DISTANCE < ip || load32(input, match) !== load32(input, ip));
			while (ip > anchor && match > 0 && input[ip - 1] === input[match - 1]) {
				ip--;
				match--;
			}
			let token = op++;
			op = length(ip - anchor, out, token, 4, op);
			out.set(input.subarray(anchor, ip), op);
			op += ip - anchor;
			// The match, and as many more as follow straight on from it, each
			// with no literals before it.
			for (;;) {
				const offset = ip - match;
				out[op++] = offset & 0xff;
				out[op++] = offset >> 8;
				let end = ip + MIN_MATCH;
				for (let m = match + MIN_MATCH; end < matchEnd && input[end] === input[m]; m++) end++;
				op = length(end - ip - MIN_MATCH, out, token, 0, op);
				ip = end;
				anchor = ip;
				if (ip >= searchEnd) break search;
				table[hash(load32(input, ip - 2))] = ip - 2;
				const h = hash(load32(input, ip));
				match = table[h] as number;
				table[h] = ip;
				if (match + MAX_DISTANCE < ip || load32(input, match) !== load32(input, ip)) break;
				token = op++;
				out[token] = 0;
			}
			forward = hash(load32(input, ++ip));
		}
	}
	op = length(n - anchor, out, op, 4, op + 1);
	out.set(input.subarray(anchor), op);
	// Exact, not a view of the worst case: pages are held until their row
	// group is written.
	return out.slice(0, op + n - anchor);
}

/**
 * A length into the token's nibble at `shift`, 15 meaning more follows: then
 * bytes of 255, and one under 255 to end it. Where `out` ends now.
 */
function length(value: number, out: Uint8Array, token: number, shift: number, op: number): number {
	if (value < 15) {
		out[token] = (out[token] as number) | (value << shift);
		return op;
	}
	out[token] = (out[token] as number) | (15 << shift);
	let left = value - 15;
	for (; left >= 255; left -= 255) out[op++] = 255;
	out[op++] = left;
	return op;
}
