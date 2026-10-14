/**
 * Reading untrusted bodies without trusting their size.
 *
 * A request body, and what a compressed body inflates to, are read chunk by
 * chunk and abandoned the moment they pass their ceiling. So a small request
 * cannot make a Worker hold or inflate more than that: a gzip "bomb" of a few
 * kilobytes that would expand to gigabytes is refused after the first few
 * megabytes, and a brotli or zstd one the same way. It matters because a
 * Worker has 128 MB, and a parsed JSON body takes several times its own size.
 *
 * Refusals are 413. posthog-node and the SDKs built on its core answer one by
 * halving their batch and trying again, where a 400 would make them drop the
 * events. posthog-python drops the batch either way, so the ceilings are set
 * above what it sends (see `DecodeLimits`).
 */

// Node's types for `node:zlib`, in every package that compiles this file. A
// Worker has the module under Node compatibility, on by default from the
// 2026-08-04 compatibility date.
/// <reference types="node" />

import { constants, createBrotliDecompress, createZstdDecompress } from "node:zlib";
import { WireDecodeError } from "./types.ts";

/** Reads `stream` to the end, or throws 413 once it passes `limit` bytes. */
export async function readCapped(
	stream: ReadableStream<Uint8Array>,
	limit: number,
	what: string,
): Promise<Uint8Array> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > limit) {
			await reader.cancel().catch(() => {});
			throw new WireDecodeError(`${what} is larger than ${limit} bytes`, 413);
		}
		chunks.push(value);
	}
	return concat(chunks, total);
}

/** A request's body, refused early when its declared length is already too much. */
export async function readBody(request: Request, limit: number): Promise<Uint8Array> {
	const declared = Number(request.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > limit) {
		throw new WireDecodeError(`Request body is larger than ${limit} bytes`, 413);
	}
	if (!request.body) return new Uint8Array(0);
	return readCapped(request.body, limit, "Request body");
}

/** Inflates gzip, refusing once the output passes `limit` bytes. */
export function gunzipCapped(bytes: Uint8Array, limit: number): Promise<Uint8Array> {
	return inflateCapped(bytes, "gzip", limit);
}

/**
 * What a Worker can inflate: gzip and deflate with `DecompressionStream`,
 * brotli and zstd, which it does not take, with `node:zlib`.
 */
export type InflateFormat = "gzip" | "deflate" | "deflate-raw" | "br" | "zstd";

/** Inflates `format`, refusing once the output passes `limit` bytes. */
export async function inflateCapped(
	bytes: Uint8Array,
	format: InflateFormat,
	limit: number,
): Promise<Uint8Array> {
	if (format === "br" || format === "zstd") return inflateWithNode(bytes, format, limit);
	const stream = new Response(bytes).body?.pipeThrough(new DecompressionStream(format));
	if (!stream) throw new WireDecodeError(`Could not read ${format} payload`, 400);
	try {
		return await readCapped(stream, limit, "Decompressed payload");
	} catch (error) {
		if (error instanceof WireDecodeError) throw error;
		throw new WireDecodeError(`Could not decompress ${format} payload`, 400);
	}
}

/**
 * The largest window a zstd frame may ask for: 16 MiB, where zstd allows
 * 128. The decoder sets the window aside when it reads the frame's header,
 * before it writes anything, so the ceiling on the output cannot stop a frame
 * of a few bytes asking for more memory than a Worker has. PostHog's SDKs ask
 * for 8 MiB at most: posthog-go 8, posthog-python and posthog-rs 2.
 */
const ZSTD_WINDOW_LOG_MAX = 24;

/**
 * Brotli and zstd through `node:zlib`, read a chunk at a time as `readCapped`
 * reads a stream, and abandoned the same way: leaving the loop destroys the
 * decoder, so a bomb is refused without inflating the rest of it.
 *
 * Pulled rather than taken as `data` events, which workerd's brotli decoder
 * would deliver one call deeper each, from inside the call that made them,
 * until a big body overflowed the stack. Pulled, the decoder pauses whenever
 * its buffer is full, and each read starts from the top.
 */
async function inflateWithNode(
	bytes: Uint8Array,
	format: "br" | "zstd",
	limit: number,
): Promise<Uint8Array> {
	const decoder =
		format === "br"
			? createBrotliDecompress()
			: createZstdDecompress({
					params: { [constants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG_MAX },
				});
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		decoder.end(bytes);
		for await (const chunk of decoder as AsyncIterable<Uint8Array>) {
			total += chunk.byteLength;
			if (total > limit) break;
			chunks.push(chunk);
		}
	} catch {
		throw new WireDecodeError(`Could not decompress ${format} payload`, 400);
	}
	if (total > limit) {
		throw new WireDecodeError(`Decompressed payload is larger than ${limit} bytes`, 413);
	}
	return concat(chunks, total);
}

function concat(chunks: readonly Uint8Array[], total: number): Uint8Array {
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}
