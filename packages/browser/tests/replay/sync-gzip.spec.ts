/**
 * The recorder's synchronous gzip (src/replay/sync-gzip.ts): fflate's once
 * its part has loaded; before then, a body that must go at once goes in gzip's
 * container uncompressed, which any gunzip reads, as `/s/` does.
 */

import * as fflate from "fflate";
import { gunzipSync } from "node:zlib";
import {
	gzipNow,
	latin1String,
	storedGzip,
	syncGzip,
	useSyncGzip,
} from "../../src/replay/sync-gzip.ts";

const bytes = (length: number) => Uint8Array.from({ length }, (_, at) => (at * 31 + 7) & 0xff);

afterEach(() => {
	useSyncGzip(undefined);
});

describe("stored gzip", () => {
	it.each([0, 1, 1000, 0xffff, 0x10000, 200_000])(
		"is gzip any gunzip reads back, %i bytes",
		(length) => {
			const data = bytes(length);
			const stored = storedGzip(data);
			expect(Buffer.from(gunzipSync(stored))).toEqual(Buffer.from(data));
			expect(fflate.gunzipSync(stored)).toEqual(data);
			// uncompressed: the data, and gzip's and DEFLATE's headers and trailer
			expect(stored.length).toBe(10 + Math.max(1, Math.ceil(length / 0xffff)) * 5 + length + 8);
		},
	);
});

describe("a body gzipped now", () => {
	it("is stored until fflate has loaded, then fflate's", () => {
		const text = JSON.stringify([{ event: "$snapshot", data: "x".repeat(5000) }]);
		expect(syncGzip()).toBeUndefined();
		const stored = gzipNow(text);
		expect(gunzipSync(stored).toString()).toBe(text);
		expect(stored.length).toBeGreaterThan(text.length);

		useSyncGzip(fflate);
		const gzipped = gzipNow(text);
		expect(gunzipSync(gzipped).toString()).toBe(text);
		expect(gzipped.length).toBeLessThan(text.length / 10);
	});
});

describe("latin1", () => {
	it("is fflate's strFromU8 with latin1, past the slice it reads at a time", () => {
		const data = bytes(0x8000 * 2 + 17);
		expect(latin1String(data)).toBe(fflate.strFromU8(data, true));
		expect(latin1String(new Uint8Array())).toBe("");
	});
});
