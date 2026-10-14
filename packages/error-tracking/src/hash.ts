/**
 * cymbal's hashes (`rust/cymbal` at PostHog `6e7cc9f`): SHA-512 fed pieces
 * one after another, with no separators, lengths or terminators, written as
 * lowercase hex. One digest over the pieces joined is the same digest.
 */

const encoder = new TextEncoder();

/** A piece of a hash: text as its UTF-8 bytes, or bytes as they are. */
export type Piece = string | Uint8Array;

/** A number as Rust's `u32::to_be_bytes` writes it: four bytes, most significant first. */
export function u32be(value: number): Uint8Array {
	const bytes = new Uint8Array(4);
	new DataView(bytes.buffer).setUint32(0, value >>> 0);
	return bytes;
}

/** The lowercase hex SHA-512 of the pieces, in order. */
export async function sha512Hex(pieces: readonly Piece[]): Promise<string> {
	const chunks = pieces.map((piece) => (typeof piece === "string" ? encoder.encode(piece) : piece));
	const joined = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
	let offset = 0;
	for (const chunk of chunks) {
		joined.set(chunk, offset);
		offset += chunk.length;
	}
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-512", joined));
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A text's length in UTF-8 bytes, which Rust's `str::len` counts. */
export const byteLength = (value: string): number => encoder.encode(value).length;
