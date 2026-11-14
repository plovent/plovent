/**
 * MD5 of text, in lower case hex, synchronously (RFC 1321). Not for anything
 * secret: the global holdout's buckets (`globalholdout.ts`) are drawn by it
 * because Basin SQL documents `md5`, which DuckDB and DataFusion answer
 * alike, so a holdout's report puts each person in the cohort evaluation
 * put them in, read again in SQL. Workers' `crypto.subtle` has MD5 but
 * Node's and the browsers' do not, and evaluation runs in all three.
 */

const S = [
	7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14,
	20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6,
	10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

/** `floor(abs(sin(i + 1)) × 2³²)`, each round's constant. */
const K = Array.from(
	{ length: 64 },
	(_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0,
);

const rotl = (x: number, n: number) => (x << n) | (x >>> (32 - n));

export function md5Hex(text: string): string {
	const data = new TextEncoder().encode(text);
	// The message, a 1 bit, zeros, and its length in bits as 64 bits little-endian.
	const blocks = Math.ceil((data.length + 9) / 64);
	const padded = new Uint8Array(blocks * 64);
	padded.set(data);
	padded[data.length] = 0x80;
	const view = new DataView(padded.buffer);
	const bits = data.length * 8;
	view.setUint32(padded.length - 8, bits >>> 0, true);
	view.setUint32(padded.length - 4, Math.floor(bits / 0x1_0000_0000), true);
	let a0 = 0x67452301;
	let b0 = 0xefcdab89;
	let c0 = 0x98badcfe;
	let d0 = 0x10325476;
	const m = new Uint32Array(16);
	for (let block = 0; block < blocks; block++) {
		for (let i = 0; i < 16; i++) m[i] = view.getUint32(block * 64 + i * 4, true);
		let a = a0;
		let b = b0;
		let c = c0;
		let d = d0;
		for (let i = 0; i < 64; i++) {
			let f: number;
			let g: number;
			if (i < 16) {
				f = (b & c) | (~b & d);
				g = i;
			} else if (i < 32) {
				f = (d & b) | (~d & c);
				g = (5 * i + 1) % 16;
			} else if (i < 48) {
				f = b ^ c ^ d;
				g = (3 * i + 5) % 16;
			} else {
				f = c ^ (b | ~d);
				g = (7 * i) % 16;
			}
			const sum = (a + f + (K[i] as number) + (m[g] as number)) | 0;
			a = d;
			d = c;
			c = b;
			b = (b + rotl(sum, S[i] as number)) | 0;
		}
		a0 = (a0 + a) | 0;
		b0 = (b0 + b) | 0;
		c0 = (c0 + c) | 0;
		d0 = (d0 + d) | 0;
	}
	const out = new DataView(new ArrayBuffer(16));
	out.setUint32(0, a0, true);
	out.setUint32(4, b0, true);
	out.setUint32(8, c0, true);
	out.setUint32(12, d0, true);
	let hex = "";
	for (let i = 0; i < 16; i++) hex += out.getUint8(i).toString(16).padStart(2, "0");
	return hex;
}
