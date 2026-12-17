/**
 * The package on a Node whose zlib has no zstd: Vite 8 runs on Node 20.19 and
 * 22.12, and zstd came with 22.15. It loads there all the same, and a symbol
 * set goes uncompressed, which Plovent's own reader (`@plovent/error-tracking`)
 * reads as it reads a compressed one.
 */

import { readHermesMap, readSourceAndMap } from "@plovent/error-tracking";
import { describe, expect, it, vi } from "vitest";

// zlib as such a Node has it: everything but zstd, which read off the module there is undefined
// (said so here, as a mock refuses a name it was not given).
vi.mock("node:zlib", async (original) => ({
	...(await original<typeof import("node:zlib")>()),
	zstdCompressSync: undefined,
}));

const SOURCE = "function a(){throw new Error(`é ${1}`)}\n//# chunkId=x";
const MAP = JSON.stringify({ version: 3, sources: ["a.ts"], names: [], mappings: "AAAA" });

describe("a Node without zstd", () => {
	it("loads the package and its command", async () => {
		const { run } = await import("./cli.ts");
		const index = await import("./index.ts");
		expect(typeof run).toBe("function");
		expect(index.COMPRESSES).toBe(false);
	});

	it("writes a symbol set uncompressed, which reads back the same", async () => {
		const { COMPRESSES, encodeSourceAndMap } = await import("./symbol-data.ts");
		expect(COMPRESSES).toBe(false);
		const bytes = encodeSourceAndMap(SOURCE, MAP);
		// Version 2, SourceAndMap, no compression.
		expect([...bytes.subarray(22, 31)]).toEqual([2, 0, 0, 0, 2, 0, 0, 0, 0]);
		expect(readSourceAndMap(bytes)).toEqual({ minifiedSource: SOURCE, sourcemap: MAP });
	});

	it("writes a Hermes map uncompressed, which reads back the same", async () => {
		const { encodeHermesMap } = await import("./symbol-data.ts");
		const map = JSON.stringify({ version: 3, mappings: "", x_hermes_function_offsets: {} });
		const bytes = encodeHermesMap(map);
		// Version 2, HermesMap, no compression.
		expect([...bytes.subarray(22, 31)]).toEqual([2, 0, 0, 0, 3, 0, 0, 0, 0]);
		expect(readHermesMap(bytes)).toBe(map);
	});
});
