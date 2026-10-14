/**
 * The cursors of the library's lists — annotations, notebooks, recording
 * playlists — as API.md §3.7 has every list's: opaque, the last row's place
 * in the list's order, and good only for the parameters the first page was
 * asked with, `limit` aside.
 */

import { invalid } from "./errors.ts";

interface Keyset {
	/** Whose list. */
	k: string;
	/** The parameters' fingerprint. */
	q: string;
	/** Where the next page starts. */
	a: unknown;
}

/** FNV-1a of the parameters but `cursor` and `limit`, sorted: the same list asked twice is the same text. */
function fingerprintOf(params: URLSearchParams): string {
	const text = [...params]
		.filter(([name]) => name !== "cursor" && name !== "limit")
		.map(([name, value]) => `${name}=${value}`)
		.sort()
		.join("&");
	let hash = 0x811c9dc5;
	for (const byte of new TextEncoder().encode(text)) {
		hash ^= byte;
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, "0");
}

export function encodeKeyset(kind: string, params: URLSearchParams, after: unknown): string {
	const bytes = new TextEncoder().encode(
		JSON.stringify({ k: kind, q: fingerprintOf(params), a: after } satisfies Keyset),
	);
	let text = "";
	for (const byte of bytes) text += String.fromCharCode(byte);
	return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Where a page starts, from `cursor`; refused when it is not this list's, asked this way. */
export function decodeKeyset(text: string, kind: string, params: URLSearchParams): unknown {
	let keyset: Keyset;
	try {
		const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
		const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
		keyset = JSON.parse(new TextDecoder().decode(bytes)) as Keyset;
	} catch {
		throw invalid("invalid_value", "`cursor` is not one this API made", "cursor");
	}
	if (keyset?.k !== kind || keyset.q !== fingerprintOf(params) || keyset.a === undefined) {
		throw invalid(
			"invalid_value",
			"`cursor` belongs to another list: ask the next page with the same parameters as the first",
			"cursor",
		);
	}
	return keyset.a;
}
