/**
 * Symbol set bytes as `posthog-symbol-data` 0.5.0 reads and writes them:
 * version 2 zstd, as posthog-cli uploads (`symbol-set-zstd.bin`, made with
 * the zstd tool from js-source-scopes' `simple` fixture), version 2
 * uncompressed, as written here, and version 1; refused in its words.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readSourceAndMap, SymbolDataError, writeSourceAndMap } from "./symboldata.ts";

const bytes = (name: string) =>
	new Uint8Array(readFileSync(new URL(`./fixtures/sourcemaps/${name}`, import.meta.url).pathname));
const text = (name: string) => new TextDecoder().decode(bytes(name));

const SIMPLE = {
	minifiedSource: text("js-source-scopes/simple/minified.js"),
	sourcemap: text("js-source-scopes/simple/minified.js.map"),
};

describe("symbol set bytes", () => {
	it("reads posthog-cli's: version 2, zstd", () => {
		expect(readSourceAndMap(bytes("symbol-set-zstd.bin"))).toEqual(SIMPLE);
	});

	it("writes version 2 uncompressed, and reads it back", () => {
		const written = writeSourceAndMap(SIMPLE);
		expect(new TextDecoder().decode(written.subarray(0, 22))).toBe("posthog_error_tracking");
		expect(Array.from(written.subarray(22, 31))).toEqual([2, 0, 0, 0, 2, 0, 0, 0, 0]);
		expect(readSourceAndMap(written)).toEqual(SIMPLE);
	});

	it("reads version 1, which has no compression byte", () => {
		const v2 = writeSourceAndMap(SIMPLE);
		const v1 = new Uint8Array(v2.length - 1);
		v1.set(v2.subarray(0, 30));
		v1[22] = 1;
		v1.set(v2.subarray(31), 30);
		expect(readSourceAndMap(v1)).toEqual(SIMPLE);
	});

	it("refuses what PostHog's reader refuses, in its words", () => {
		const good = writeSourceAndMap(SIMPLE);
		const refused = (data: Uint8Array) => () => readSourceAndMap(data);
		expect(refused(good.subarray(0, 10))).toThrow(
			new SymbolDataError("Data too short, expected 26, got 10"),
		);
		const badMagic = good.slice();
		badMagic[0] = 0;
		expect(refused(badMagic)).toThrow(new SymbolDataError("Invalid magic"));
		const badVersion = good.slice();
		badVersion[22] = 9;
		expect(refused(badVersion)).toThrow(new SymbolDataError("Wrong version: 9, expected 2"));
		const badType = good.slice();
		badType[26] = 3;
		expect(refused(badType)).toThrow(
			new SymbolDataError("Invalid data type: 3 expected SourceAndMap"),
		);
		const badCompression = good.slice();
		badCompression[30] = 7;
		expect(refused(badCompression)).toThrow(new SymbolDataError("Unknown compression type: 7"));
		const extra = new Uint8Array(good.length + 1);
		extra.set(good);
		expect(refused(extra)).toThrow(
			new SymbolDataError(
				`Data too long, expected ${good.length - 31 + 1}, got ${good.length - 31}`,
			),
		);
		expect(() => readSourceAndMap(good, 10)).toThrow(SymbolDataError);
		expect(() => readSourceAndMap(bytes("symbol-set-zstd.bin"), 10)).toThrow(
			/^Data too long, expected 26, got/,
		);
	});
});
