import { brotliCompressSync, zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { AI_LIMITS, decodeRequest } from "./decode.ts";
import { gunzipCapped, inflateCapped, readCapped } from "./limits.ts";
import { WireDecodeError } from "./types.ts";

async function caught(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	return null;
}

function statusOf(error: unknown): number | null {
	return error instanceof WireDecodeError ? error.status : null;
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
	const stream = new Response(bytes).body?.pipeThrough(new CompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe("readCapped", () => {
	// Buffering first and checking after would never return from this.
	it("stops reading an endless stream once it passes the limit", async () => {
		const chunk = new Uint8Array(64 * 1024);
		const endless = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(chunk);
			},
		});
		expect(statusOf(await caught(readCapped(endless, 1024 * 1024, "Body")))).toBe(413);
	});

	it("returns everything within the limit, in order", async () => {
		const stream = new Response(new Uint8Array([1, 2, 3, 4])).body as ReadableStream<Uint8Array>;
		expect([...(await readCapped(stream, 4, "Body"))]).toEqual([1, 2, 3, 4]);
	});
});

describe("gunzipCapped", () => {
	it("refuses a gzip bomb instead of inflating it", async () => {
		// 16 MB of zeros is about 16 KB of gzip.
		const bomb = await gzip(new Uint8Array(16 * 1024 * 1024));
		expect(bomb.length).toBeLessThan(100 * 1024);
		expect(statusOf(await caught(gunzipCapped(bomb, 4 * 1024 * 1024)))).toBe(413);
	});

	it("calls corrupt gzip a bad request, not a server error", async () => {
		const corrupt = new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 1, 2, 3]);
		expect(statusOf(await caught(gunzipCapped(corrupt, 1024)))).toBe(400);
	});
});

/**
 * A zstd frame of RLE blocks, each 128 KiB of one byte from four bytes of
 * body: 32,768 times its size, built by hand. With `corruptEnd`, the last
 * block is of the reserved type, which fails whatever reads that far.
 */
function zstdRleBomb(blocks: number, corruptEnd = false): Uint8Array {
	// The magic number, no content size, and a 128 KiB window.
	const header = [0x28, 0xb5, 0x2f, 0xfd, 0x00, (17 - 10) << 3];
	const out = new Uint8Array(header.length + blocks * 4 + (corruptEnd ? 3 : 0));
	out.set(header);
	for (let i = 0; i < blocks; i++) {
		// Last-block bit, block type 1 (RLE), and the size it repeats to.
		const last = !corruptEnd && i === blocks - 1 ? 1 : 0;
		const block = ((128 * 1024) << 3) | (1 << 1) | last;
		out.set([block & 0xff, (block >> 8) & 0xff, block >> 16, 0], header.length + i * 4);
	}
	// Last-block bit, and block type 3, which is reserved.
	if (corruptEnd) out.set([(3 << 1) | 1, 0, 0], header.length + blocks * 4);
	return out;
}

/** A zstd frame of one raw block, whose header asks for a window of 2^log bytes. */
function zstdFrameWithWindow(log: number, text: string): Uint8Array {
	const body = new TextEncoder().encode(text);
	const block = (body.length << 3) | 1;
	const header = [0x28, 0xb5, 0x2f, 0xfd, 0x00, (log - 10) << 3];
	return new Uint8Array([...header, block & 0xff, (block >> 8) & 0xff, block >> 16, ...body]);
}

// PostHog's decompress_* tests in rust/capture/src/v1/util.rs, at commit
// 32e0679b710122a757add9471be29002d32b993c.
describe("inflateCapped, for brotli and zstd", () => {
	const json = new TextEncoder().encode(JSON.stringify({ hello: "world".repeat(1000) }));
	const compress = { br: brotliCompressSync, zstd: zstdCompressSync };

	it.each(["br", "zstd"] as const)("decompress_%s_valid", async (format) => {
		const inflated = await inflateCapped(compress[format](json), format, 1024 * 1024);
		expect(new TextDecoder().decode(inflated)).toBe(new TextDecoder().decode(json));
	});

	it.each(["br", "zstd"] as const)("decompress_%s_exceeds_limit: a bomb is 413", async (format) => {
		// 16 MB of zeros is 27 bytes of brotli and about 500 of zstd.
		const bomb = compress[format](new Uint8Array(16 * 1024 * 1024));
		expect(bomb.length).toBeLessThan(1024);
		expect(statusOf(await caught(inflateCapped(bomb, format, 4 * 1024 * 1024)))).toBe(413);
	});

	// 32 MiB from 1 KiB, with a corrupt last block: read to its end the bomb
	// is a bad request, so a 413 means the decoder stopped at the ceiling.
	it("stops inflating a bomb at the ceiling rather than at its end", async () => {
		const bomb = zstdRleBomb(256, true);
		expect(statusOf(await caught(inflateCapped(bomb, "zstd", 64 * 1024 * 1024)))).toBe(400);
		expect(statusOf(await caught(inflateCapped(bomb, "zstd", 10 * 1024 * 1024)))).toBe(413);
		const whole = await inflateCapped(zstdRleBomb(256), "zstd", 64 * 1024 * 1024);
		expect(whole.length).toBe(32 * 1024 * 1024);
	});

	it.each(["br", "zstd"] as const)("decompress_invalid_%s_data: a bad request", async (format) => {
		const garbage = new TextEncoder().encode(`this is not ${format}`);
		expect(statusOf(await caught(inflateCapped(garbage, format, 4096)))).toBe(400);
	});

	it.each(["br", "zstd"] as const)("calls a truncated %s body a bad request", async (format) => {
		const whole = compress[format](json);
		const cut = whole.subarray(0, whole.length >> 1);
		expect(statusOf(await caught(inflateCapped(cut, format, 1024 * 1024)))).toBe(400);
	});

	// Not PostHog's, whose decoder allows 128 MiB.
	it("refuses a zstd frame that asks for a window over 16 MiB, before inflating it", async () => {
		const huge = zstdFrameWithWindow(27, "hello");
		expect(statusOf(await caught(inflateCapped(huge, "zstd", 1024)))).toBe(400);
		const fits = zstdFrameWithWindow(24, "hello");
		expect(new TextDecoder().decode(await inflateCapped(fits, "zstd", 1024))).toBe("hello");
	});
});

describe("decodeRequest's ceilings", () => {
	const url = "https://ingest.example.com/batch/";

	it("refuses a body that declares itself too large before reading it", async () => {
		const request = new Request(url, {
			method: "POST",
			body: "{}",
			headers: { "content-length": String(64 * 1024 * 1024) },
		});
		expect(statusOf(await caught(decodeRequest(request)))).toBe(413);
	});

	it("refuses an uncompressed payload over the decoded ceiling", async () => {
		const big = JSON.stringify({
			api_key: "phc_x",
			batch: [{ event: "e", pad: "x".repeat(8_500_000) }],
		});
		const request = new Request(url, { method: "POST", body: big });
		expect(statusOf(await caught(decodeRequest(request)))).toBe(413);
	});

	it("refuses a gzipped payload that inflates past the ceiling", async () => {
		const json = JSON.stringify({
			api_key: "phc_x",
			batch: [{ event: "e", pad: "x".repeat(8_500_000) }],
		});
		const body = await gzip(new TextEncoder().encode(json));
		const request = new Request(url, { method: "POST", body });
		expect(statusOf(await caught(decodeRequest(request)))).toBe(413);
	});
});

// posthog-python drops a batch refused with 413 rather than splitting it
// (consumer.py): its batches must fit. It sends once a batch passes 5 MiB, so
// the event that passes decides how far over: 900 KiB for analytics, 8 MiB
// for AI (MAX_MSG_SIZE, AI_MAX_MSG_SIZE, BATCH_SIZE_LIMIT).
describe("posthog-python's largest batches", () => {
	const url = "https://ingest.example.com/batch/";
	const batch = (last: number) =>
		JSON.stringify({
			api_key: "phc_x",
			batch: [
				...Array.from({ length: 40 }, () => ({ event: "e", pad: "x".repeat(128 * 1024) })),
				{ event: "last", pad: "x".repeat(last) },
			],
		});

	it("fit the analytics ceiling: 5 MiB and a 900 KiB event", async () => {
		const request = new Request(url, { method: "POST", body: batch(900 * 1024) });
		expect((await decodeRequest(request)).events).toHaveLength(41);
	});

	it("fit the AI ceiling: 5 MiB and an 8 MiB event", async () => {
		const request = new Request(url, { method: "POST", body: batch(8 * 1024 * 1024) });
		expect((await decodeRequest(request, AI_LIMITS)).events).toHaveLength(41);
	});

	it("but not the analytics one", async () => {
		const request = new Request(url, { method: "POST", body: batch(8 * 1024 * 1024) });
		expect(statusOf(await caught(decodeRequest(request)))).toBe(413);
	});

	it("and the AI ceiling still holds", async () => {
		const request = new Request(url, { method: "POST", body: batch(10 * 1024 * 1024) });
		expect(statusOf(await caught(decodeRequest(request, AI_LIMITS)))).toBe(413);
	});
});
