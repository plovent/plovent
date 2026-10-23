/**
 * The chunk ids a page reads from its bundle, and the comment Plovent finds
 * them by. The snippet is posthog-cli's (`cli/src/sourcemaps/constant.rs` in
 * PostHog's repository, MIT; ported through posthog-js's
 * `packages/plugin-utils`), with its globals renamed for Plovent's own browser
 * library: each chunk records its own stack in `_ploventChunkIds`, keyed by the
 * stack as posthog-cli keys `_posthogChunkIds`, and an entry pins the release
 * in `_ploventReleaseId`. The `//# chunkId=` comment and the id's derivation
 * are the CLI's, so Plovent resolves a frame through the symbol set uploaded
 * under its chunk id whichever tool injected it (API.md §5.22).
 */

import { createHash } from "node:crypto";

/**
 * The snippet each chunk starts with: it records the chunk's own stack, so the
 * browser library can tell which chunk a frame is in. With a release id it also
 * pins `_ploventReleaseId`, the first loaded chunk's winning. Ids are JSON
 * encoded, so a quote cannot break out of the string.
 */
export function createChunkIdSnippet(chunkId: string, releaseId?: string): string {
	const chunk = JSON.stringify(chunkId);
	if (releaseId === undefined) {
		return `!function(){try{var e="undefined"!=typeof window?window:"undefined"!=typeof global?global:"undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:{},n=(new e.Error).stack;n&&(e._ploventChunkIds=e._ploventChunkIds||{},e._ploventChunkIds[n]=${chunk})}catch(e){}}();`;
	}
	return `!function(){try{var e="undefined"!=typeof window?window:"undefined"!=typeof global?global:"undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:{};e._ploventReleaseId=e._ploventReleaseId||${JSON.stringify(releaseId)};var n=(new e.Error).stack;n&&(e._ploventChunkIds=e._ploventChunkIds||{},e._ploventChunkIds[n]=${chunk})}catch(e){}}();`;
}

/** The comment a chunk ends with, which posthog-cli and Plovent find the chunk id by. */
export function createChunkIdComment(chunkId: string): string {
	return `\n//# chunkId=${chunkId}`;
}

/** posthog-cli's namespace for chunk ids derived from a chunk's bytes (`CHUNK_ID_NAMESPACE`). */
const CHUNK_ID_NAMESPACE = "0e9b3c7a-5d1f-42a8-b6c4-e2d0f8a17593";

/**
 * A chunk's id from its own bytes, a UUIDv5: the same code keeps its id, and
 * so its symbol set, from one build to the next.
 */
export function createStableChunkId(code: string): string {
	const namespace = Buffer.from(CHUNK_ID_NAMESPACE.replaceAll("-", ""), "hex");
	const hash = createHash("sha1").update(namespace).update(code, "utf8").digest();
	// RFC 4122: the version in byte 6's high nibble, the variant in byte 8's top two bits.
	hash[6] = ((hash[6] as number) & 0x0f) | 0x50;
	hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
	const hex = Buffer.from(hash.subarray(0, 16)).toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// Bounded, and run on a window only: an unbounded pattern over a whole
// bundle is quadratic on hostile input.
const COMMENT = /^\/\/# chunkId=(\S{1,128})/u;
const MARKER = "//# chunkId=";
const WINDOW = 256;

/**
 * The chunk id a script already carries: a `//# chunkId=` comment at the start
 * of a line, as posthog-cli finds it. The snippet is not matched, since its
 * text can sit inside a string of bundled code.
 */
export function chunkIdOf(code: string): string | undefined {
	for (let at = code.indexOf(MARKER); at !== -1; at = code.indexOf(MARKER, at + MARKER.length)) {
		if (at !== 0 && code[at - 1] !== "\n") continue;
		const match = COMMENT.exec(code.slice(at, at + WINDOW));
		if (match) return match[1];
	}
	return undefined;
}
