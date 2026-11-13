/**
 * A chunk and its source map as one symbol set's bytes, the format posthog-cli
 * uploads and Plovent reads (`posthog-symbol-data`, which Plovent's
 * `@plovent/error-tracking` reads in `symboldata.ts`): `posthog_error_tracking`,
 * a little-endian version 2 and type 2 (`SourceAndMap`), a compression byte,
 * then the source and the map, each after its little-endian 64-bit length.
 * Compressed with zstd, as the CLI writes it, where this Node has zstd; as
 * they are where it has none, which the format has too and Plovent reads the
 * same.
 */

import * as zlib from "node:zlib";

/**
 * Node's zstd, in zlib from 22.15 on. Vite 8 also runs on Node 20.19 and
 * 22.12, which have none, so it is read off the module: imported by name, a
 * Node without it would fail as the plugin loads, source maps or none.
 */
const zstd = (zlib as { zstdCompressSync?: (data: Uint8Array) => Uint8Array }).zstdCompressSync;

/** Whether this Node compresses a symbol set: without zstd it is uploaded as it is, larger. */
export const COMPRESSES = typeof zstd === "function";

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
	const body = compress && zstd ? new Uint8Array(zstd(payload)) : payload;
	const out = new Uint8Array(HEADER + body.length);
	const header = new DataView(out.buffer);
	out.set(MAGIC, 0);
	header.setUint32(MAGIC.length, VERSION, true);
	header.setUint32(MAGIC.length + 4, SOURCE_AND_MAP, true);
	out[HEADER - 1] = body === payload ? NONE : ZSTD;
	out.set(body, HEADER);
	return out;
}
