/**
 * A chunk and its source map as one symbol set's bytes, the format posthog-cli
 * uploads and Plovent reads (`posthog-symbol-data`, which Plovent's
 * `@plovent/error-tracking` reads in `symboldata.ts`): `posthog_error_tracking`,
 * a little-endian version 2 and type 2 (`SourceAndMap`), a compression byte,
 * then the source and the map, each after its little-endian 64-bit length.
 * Compressed with zstd, as the CLI writes it.
 */

import { zstdCompressSync } from "node:zlib";

const MAGIC = new TextEncoder().encode("posthog_error_tracking");
const VERSION = 2;
const SOURCE_AND_MAP = 2;
const HEADER = MAGIC.length + 9;
const NONE = 0;
const ZSTD = 1;

/**
 * The most Plovent reads of a source and its map together, decoded, within a
 * Worker's memory (`MAX_SYMBOL_SET_BYTES`). A chunk past it is not uploaded.
 */
export const MAX_SOURCE_AND_MAP_BYTES = 16_000_000;

export function encodeSourceAndMap(source: string, map: string, compress = true): Uint8Array {
	const sourceBytes = new TextEncoder().encode(source);
	const mapBytes = new TextEncoder().encode(map);
	const payload = new Uint8Array(16 + sourceBytes.length + mapBytes.length);
	const view = new DataView(payload.buffer);
	view.setBigUint64(0, BigInt(sourceBytes.length), true);
	payload.set(sourceBytes, 8);
	view.setBigUint64(8 + sourceBytes.length, BigInt(mapBytes.length), true);
	payload.set(mapBytes, 16 + sourceBytes.length);
	const body = compress ? new Uint8Array(zstdCompressSync(payload)) : payload;
	const out = new Uint8Array(HEADER + body.length);
	const header = new DataView(out.buffer);
	out.set(MAGIC, 0);
	header.setUint32(MAGIC.length, VERSION, true);
	header.setUint32(MAGIC.length + 4, SOURCE_AND_MAP, true);
	out[HEADER - 1] = compress ? ZSTD : NONE;
	out.set(body, HEADER);
	return out;
}
