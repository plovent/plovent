/** A symbol set's bytes, read back by plovent's own reader (`@plovent/error-tracking`). */

import { readSourceAndMap } from "@plovent/error-tracking";
import { describe, expect, it } from "vitest";
import { encodeSourceAndMap } from "./symbol-data.ts";

const SOURCE = "function a(){throw new Error(`é ${1}`)}\n//# chunkId=x";
const MAP = JSON.stringify({ version: 3, sources: ["a.ts"], names: [], mappings: "AAAA" });

describe("a source and its map as a symbol set", () => {
	it("reads back compressed, as posthog-cli writes it", () => {
		const bytes = encodeSourceAndMap(SOURCE, MAP);
		expect(new TextDecoder().decode(bytes.subarray(0, 22))).toBe("posthog_error_tracking");
		// Version 2, SourceAndMap, zstd.
		expect([...bytes.subarray(22, 31)]).toEqual([2, 0, 0, 0, 2, 0, 0, 0, 1]);
		expect(readSourceAndMap(bytes)).toEqual({ minifiedSource: SOURCE, sourcemap: MAP });
	});

	it("reads back uncompressed", () => {
		const bytes = encodeSourceAndMap(SOURCE, MAP, false);
		expect(bytes[30]).toBe(0);
		expect(readSourceAndMap(bytes)).toEqual({ minifiedSource: SOURCE, sourcemap: MAP });
	});

	it("is smaller compressed, for a real map's repetition", () => {
		const big = MAP.repeat(200);
		expect(encodeSourceAndMap(SOURCE, big).length).toBeLessThan(
			encodeSourceAndMap(SOURCE, big, false).length / 10,
		);
	});
});
