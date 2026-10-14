/**
 * SipHash-1-3, keyed with zeros: the `siphasher` crate's `SipHasher13::new()`,
 * which PostHog's capture-logs hashes a metric series' identity with
 * (`compute_series_fingerprint`). In 32-bit halves, for speed in a Worker.
 */

/** v0 to v3, each as its high and low 32 bits. */
type State = Uint32Array;

function add(s: State, a: number, b: number): void {
	const lo = (s[a * 2 + 1] as number) + (s[b * 2 + 1] as number);
	s[a * 2] = ((s[a * 2] as number) + (s[b * 2] as number) + (lo > 0xffffffff ? 1 : 0)) >>> 0;
	s[a * 2 + 1] = lo >>> 0;
}

function xor(s: State, a: number, b: number): void {
	s[a * 2] = ((s[a * 2] as number) ^ (s[b * 2] as number)) >>> 0;
	s[a * 2 + 1] = ((s[a * 2 + 1] as number) ^ (s[b * 2 + 1] as number)) >>> 0;
}

function rotl(s: State, a: number, n: number): void {
	const hi = s[a * 2] as number;
	const lo = s[a * 2 + 1] as number;
	if (n === 32) {
		s[a * 2] = lo;
		s[a * 2 + 1] = hi;
		return;
	}
	s[a * 2] = ((hi << n) | (lo >>> (32 - n))) >>> 0;
	s[a * 2 + 1] = ((lo << n) | (hi >>> (32 - n))) >>> 0;
}

function round(s: State): void {
	add(s, 0, 1);
	rotl(s, 1, 13);
	xor(s, 1, 0);
	rotl(s, 0, 32);
	add(s, 2, 3);
	rotl(s, 3, 16);
	xor(s, 3, 2);
	add(s, 0, 3);
	rotl(s, 3, 21);
	xor(s, 3, 0);
	add(s, 2, 1);
	rotl(s, 1, 17);
	xor(s, 1, 2);
	rotl(s, 2, 32);
}

/** A message word, little-endian, mixed in with one compression round. */
function compress(s: State, hi: number, lo: number): void {
	s[6] = ((s[6] as number) ^ hi) >>> 0;
	s[7] = ((s[7] as number) ^ lo) >>> 0;
	round(s);
	s[0] = ((s[0] as number) ^ hi) >>> 0;
	s[1] = ((s[1] as number) ^ lo) >>> 0;
}

/** SipHash-1-3 of `bytes` with a zero key, as an unsigned 64-bit integer. */
export function sipHash13(bytes: Uint8Array): bigint {
	// "somepseudorandomlygeneratedbytes", xored with a zero key.
	const s: State = new Uint32Array([
		0x736f6d65, 0x70736575, 0x646f7261, 0x6e646f6d, 0x6c796765, 0x6e657261, 0x74656462, 0x79746573,
	]);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const whole = bytes.length - (bytes.length % 8);
	for (let at = 0; at < whole; at += 8) {
		compress(s, view.getUint32(at + 4, true), view.getUint32(at, true));
	}
	// The last word: the remaining bytes, and the length's low byte at the top.
	let lo = 0;
	let hi = (bytes.length & 0xff) << 24;
	for (let i = whole; i < bytes.length; i++) {
		const shift = (i - whole) * 8;
		if (shift < 32) lo |= (bytes[i] as number) << shift;
		else hi |= (bytes[i] as number) << (shift - 32);
	}
	compress(s, hi >>> 0, lo >>> 0);
	s[5] = ((s[5] as number) ^ 0xff) >>> 0;
	round(s);
	round(s);
	round(s);
	const outHi = ((s[0] as number) ^ (s[2] as number) ^ (s[4] as number) ^ (s[6] as number)) >>> 0;
	const outLo = ((s[1] as number) ^ (s[3] as number) ^ (s[5] as number) ^ (s[7] as number)) >>> 0;
	return (BigInt(outHi) << 32n) | BigInt(outLo);
}
