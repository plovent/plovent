/*
 * Plovent's own: the chunk ids a page's scripts record as they load, by the
 * stack each recorded, from `@plovent/vite` (`_ploventChunkIds`) and from
 * posthog-cli (`_posthogChunkIds`).
 */

import { chromeStackLineParser, createStackParser } from "../../src/errors/parsers/index.ts";

const stackParser = createStackParser("web:javascript", chromeStackLineParser);
const stackFor = (file: string) => `Error\n    at load (https://example.com/assets/${file}:1:2)`;

// The map is cached by the module, so each case reads it afresh.
const load = async () => {
	vi.resetModules();
	return import("../../src/errors/chunk-ids.ts");
};

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("getFilenameToChunkIdMap", () => {
	it("is nothing where no script recorded a chunk id", async () => {
		const { getFilenameToChunkIdMap } = await load();
		expect(getFilenameToChunkIdMap(stackParser)).toBeUndefined();
	});

	it("maps each file to the chunk id @plovent/vite recorded for it", async () => {
		vi.stubGlobal("_ploventChunkIds", {
			[stackFor("index-a1.js")]: "chunk-index",
			[stackFor("about-b2.js")]: "chunk-about",
		});
		const { getFilenameToChunkIdMap } = await load();
		expect(getFilenameToChunkIdMap(stackParser)).toEqual({
			"https://example.com/assets/index-a1.js": "chunk-index",
			"https://example.com/assets/about-b2.js": "chunk-about",
		});
	});

	it("reads posthog-cli's beside Plovent's, Plovent's winning for the same stack", async () => {
		vi.stubGlobal("_posthogChunkIds", {
			[stackFor("legacy-c3.js")]: "cli-legacy",
			[stackFor("index-a1.js")]: "cli-index",
		});
		vi.stubGlobal("_ploventChunkIds", { [stackFor("index-a1.js")]: "chunk-index" });
		const { getFilenameToChunkIdMap } = await load();
		expect(getFilenameToChunkIdMap(stackParser)).toEqual({
			"https://example.com/assets/legacy-c3.js": "cli-legacy",
			"https://example.com/assets/index-a1.js": "chunk-index",
		});
	});

	it("takes in a chunk loaded after the first read", async () => {
		const recorded: Record<string, string> = { [stackFor("index-a1.js")]: "chunk-index" };
		vi.stubGlobal("_ploventChunkIds", recorded);
		const { getFilenameToChunkIdMap } = await load();
		expect(getFilenameToChunkIdMap(stackParser)).toEqual({
			"https://example.com/assets/index-a1.js": "chunk-index",
		});
		recorded[stackFor("lazy-d4.js")] = "chunk-lazy";
		expect(getFilenameToChunkIdMap(stackParser)).toEqual({
			"https://example.com/assets/index-a1.js": "chunk-index",
			"https://example.com/assets/lazy-d4.js": "chunk-lazy",
		});
	});
});
