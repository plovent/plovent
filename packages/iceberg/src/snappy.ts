/**
 * Snappy, compressing only, in the raw block format Parquet's SNAPPY codec
 * means: the uncompressed length as a varint, then literals and copies — not
 * the framed stream format, which has chunk headers and checksums.
 *
 * A port of golang/snappy's encoder (`Encode`, `encodeBlock`, `emitLiteral`
 * and `emitCopy`, in encode.go and encode_other.go at 9ae09f5; BSD-3-Clause,
 * Copyright (c) 2011 The Snappy-Go Authors, its text in LICENSES/snappy-go),
 * which is the reference library's `CompressFragment`: input in blocks of
 * 64 KiB, each with a fresh hash table of where each 4-byte sequence was
 * last seen; a hit is a copy, extended as far as the bytes agree, and after
 * 32 misses the search steps faster through data that does not compress.
 */

/** Matches are looked for within a block, so every offset fits two bytes. */
const BLOCK = 1 << 16;
/** Bytes at a block's end not searched, so a 4-byte read never runs off it. */
const MARGIN = 15;
const TABLE_BITS = 14;

/** `input` as a Snappy block. */
export function snappyCompress(input: Uint8Array): Uint8Array {
	const out = new Uint8Array(32 + input.length + Math.floor(input.length / 6));
	let at = 0;
	let length = input.length;
	while (length >= 0x80) {
		out[at++] = (length & 0x7f) | 0x80;
		length = Math.floor(length / 128);
	}
	out[at++] = length;
	const table = new Int32Array(1 << TABLE_BITS);
	for (let start = 0; start < input.length; start += BLOCK) {
		const end = Math.min(start + BLOCK, input.length);
		at =
			end - start < MARGIN + 2
				? literal(input, start, end, out, at)
				: block(input, start, end, table, out, at);
	}
	// Exact, not a view of the worst case: pages are held until their row
	// group is written.
	return out.slice(0, at);
}

const load32 = (b: Uint8Array, i: number) =>
	(b[i] as number) |
	((b[i + 1] as number) << 8) |
	((b[i + 2] as number) << 16) |
	((b[i + 3] as number) << 24);

const hash = (u: number, shift: number) => Math.imul(u, 0x1e35a7bd) >>> shift;

/** One block, `input[start, end)`, onto `out` at `at`; where `out` ends now. */
function block(
	input: Uint8Array,
	start: number,
	end: number,
	table: Int32Array,
	out: Uint8Array,
	at: number,
): number {
	// The table is as big as the block needs, 2^8 to 2^14 entries; every
	// entry starts at the block's first byte, which a hit then checks.
	let shift = 32 - 8;
	for (let size = 1 << 8; size < 1 << TABLE_BITS && size < end - start; size *= 2) shift--;
	table.fill(start, 0, 1 << (32 - shift));
	const limit = end - MARGIN;
	let emitted = start;
	let s = start + 1;
	let next = hash(load32(input, s), shift);
	for (;;) {
		let skip = 32;
		let candidate = 0;
		let nextS = s;
		do {
			s = nextS;
			const step = skip >> 5;
			nextS = s + step;
			skip += step;
			if (nextS > limit) return literal(input, emitted, end, out, at);
			candidate = table[next] as number;
			table[next] = s;
			next = hash(load32(input, nextS), shift);
		} while (load32(input, s) !== load32(input, candidate));

		at = literal(input, emitted, s, out, at);
		// A copy, then as many more as follow straight on from it.
		for (;;) {
			const base = s;
			s += 4;
			for (let i = candidate + 4; s < end && input[i] === input[s]; i++) s++;
			at = copy(base - candidate, s - base, out, at);
			emitted = s;
			if (s >= limit) return literal(input, emitted, end, out, at);
			table[hash(load32(input, s - 1), shift)] = s - 1;
			const current = hash(load32(input, s), shift);
			candidate = table[current] as number;
			table[current] = s;
			if (load32(input, s) !== load32(input, candidate)) {
				next = hash(load32(input, s + 1), shift);
				s++;
				break;
			}
		}
	}
}

/** `input[start, end)` as one literal, if it is not empty. */
function literal(
	input: Uint8Array,
	start: number,
	end: number,
	out: Uint8Array,
	at: number,
): number {
	const n = end - start - 1;
	if (n < 0) return at;
	if (n < 60) out[at++] = n << 2;
	else if (n < 0x100) {
		out[at++] = 60 << 2;
		out[at++] = n;
	} else {
		out[at++] = 61 << 2;
		out[at++] = n & 0xff;
		out[at++] = n >> 8;
	}
	out.set(input.subarray(start, end), at);
	return at + end - start;
}

/**
 * A copy of `length` bytes from `offset` back. One element copies at most 64
 * bytes; the 1-byte-offset form takes 4 to 11 of them from under 2 KiB back.
 * A long copy goes out as 64s, and one 60 where a 64 would leave fewer than
 * 4 for the last.
 */
function copy(offset: number, length: number, out: Uint8Array, at: number): number {
	let left = length;
	while (left >= 68) {
		out[at++] = (63 << 2) | 2;
		out[at++] = offset & 0xff;
		out[at++] = offset >> 8;
		left -= 64;
	}
	if (left > 64) {
		out[at++] = (59 << 2) | 2;
		out[at++] = offset & 0xff;
		out[at++] = offset >> 8;
		left -= 60;
	}
	if (left >= 12 || offset >= 2048) {
		out[at++] = ((left - 1) << 2) | 2;
		out[at++] = offset & 0xff;
		out[at++] = offset >> 8;
		return at;
	}
	out[at++] = ((offset >> 8) << 5) | ((left - 4) << 2) | 1;
	out[at++] = offset & 0xff;
	return at;
}
