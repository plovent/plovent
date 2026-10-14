/**
 * The chunk ids against posthog-cli's own constants (`cli/src/sourcemaps/
 * constant.rs` in PostHog's repository at `e519ba6304`, MIT): the snippets
 * byte for byte but for the globals, which are plovent's own
 * (`_ploventChunkIds`, `_ploventReleaseId`) in the CLI's shape; the comment
 * the CLI and plovent's server find an id by; and the namespace a chunk's own
 * bytes are hashed in.
 */

import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import {
	chunkIdOf,
	createChunkIdComment,
	createChunkIdSnippet,
	createStableChunkId,
} from "./chunk-ids.ts";

const CODE_SNIPPET_TEMPLATE = String.raw`!function(){try{var e="undefined"!=typeof window?window:"undefined"!=typeof global?global:"undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:{},n=(new e.Error).stack;n&&(e._posthogChunkIds=e._posthogChunkIds||{},e._posthogChunkIds[n]="__POSTHOG_CHUNK_ID__")}catch(e){}}();`;
const CODE_SNIPPET_WITH_RELEASE_TEMPLATE = String.raw`!function(){try{var e="undefined"!=typeof window?window:"undefined"!=typeof global?global:"undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:{};e._posthogReleaseId=e._posthogReleaseId||__POSTHOG_RELEASE_ID__;var n=(new e.Error).stack;n&&(e._posthogChunkIds=e._posthogChunkIds||{},e._posthogChunkIds[n]="__POSTHOG_CHUNK_ID__")}catch(e){}}();`;
const CHUNKID_COMMENT_PREFIX = "\n//# chunkId=__POSTHOG_CHUNK_ID__";

/** The CLI's templates with plovent's globals, which the browser library reads. */
const plovent = (template: string) =>
	template
		.replaceAll("_posthogChunkIds", "_ploventChunkIds")
		.replaceAll("_posthogReleaseId", "_ploventReleaseId");

const CHUNK = "0e9b3c7a-0000-5000-8000-000000000001";
const RELEASE = "0192d0a8-0000-7000-8000-0000000000aa";

describe("posthog-cli's snippets, with plovent's globals", () => {
	it("is the CLI's snippet, the chunk id quoted as JSON", () => {
		expect(createChunkIdSnippet(CHUNK)).toBe(
			plovent(CODE_SNIPPET_TEMPLATE).replace('"__POSTHOG_CHUNK_ID__"', JSON.stringify(CHUNK)),
		);
	});

	it("is the CLI's snippet with a release, the release id a JSON string", () => {
		expect(createChunkIdSnippet(CHUNK, RELEASE)).toBe(
			plovent(CODE_SNIPPET_WITH_RELEASE_TEMPLATE)
				.replace('"__POSTHOG_CHUNK_ID__"', JSON.stringify(CHUNK))
				.replace("__POSTHOG_RELEASE_ID__", JSON.stringify(RELEASE)),
		);
	});

	it("cannot be broken out of by a quote in an id", () => {
		const snippet = createChunkIdSnippet('a"b');
		expect(snippet).toContain('="a\\"b"');
		expect(() => new Script(snippet)).not.toThrow();
	});

	it("is the CLI's comment", () => {
		expect(createChunkIdComment(CHUNK)).toBe(
			CHUNKID_COMMENT_PREFIX.replace("__POSTHOG_CHUNK_ID__", CHUNK),
		);
	});
});

describe("chunk ids from a chunk's bytes", () => {
	it("is a UUIDv5 in posthog-cli's namespace, as Python's uuid5 makes it", () => {
		// uuid.uuid5(UUID("0e9b3c7a-5d1f-42a8-b6c4-e2d0f8a17593"), …)
		expect(createStableChunkId("console.log(1)")).toBe("4a1b5a65-f39b-5f28-8210-8b96416fb1c2");
		expect(createStableChunkId("")).toBe("62802695-5536-57e0-aa8b-94f8f86120c2");
	});

	it("is the same for the same code, and differs for other code", () => {
		expect(createStableChunkId("a()")).toBe(createStableChunkId("a()"));
		expect(createStableChunkId("a()")).not.toBe(createStableChunkId("b()"));
	});
});

describe("finding a chunk id", () => {
	it("reads the comment at the start of a line, as the CLI does", () => {
		expect(chunkIdOf(`code()${createChunkIdComment(CHUNK)}`)).toBe(CHUNK);
		expect(chunkIdOf(`//# chunkId=${CHUNK}\ncode()`)).toBe(CHUNK);
	});

	it("does not take the marker inside a line, or the snippet, for one", () => {
		expect(chunkIdOf(`const doc = "//# chunkId=${CHUNK}";`)).toBeUndefined();
		expect(chunkIdOf(createChunkIdSnippet(CHUNK))).toBeUndefined();
		expect(chunkIdOf("no id here")).toBeUndefined();
	});

	it("reads at most 128 characters of an id", () => {
		const long = "x".repeat(200);
		expect(chunkIdOf(`a\n//# chunkId=${long}`)).toBe("x".repeat(128));
	});
});
