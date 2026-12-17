/**
 * The bytes of a symbol set as PostHog stores them, and posthog-cli uploads
 * them: `posthog-symbol-data` 0.5.0 (`rust/common/symbol_data` at PostHog
 * `6e7cc9f`, MIT). `posthog_error_tracking`, a little-endian version and
 * type, then for version 2 a compression byte (none, or zstd, which the CLI
 * writes); the JavaScript payload is the minified source and its map, each
 * after its little-endian 64-bit length, and React Native's (`HermesMap`, at
 * PostHog `91bf421`) its composed Hermes map alone, as UTF-8. Written here
 * uncompressed: PostHog reads that too.
 */

import { Decompress } from "fzstd";

const MAGIC = new TextEncoder().encode("posthog_error_tracking");
const VERSION = 2;
const V1_HEADER = MAGIC.length + 8;
const V2_HEADER = MAGIC.length + 9;
/** `SymbolDataType::SourceAndMap`. */
const SOURCE_AND_MAP = 2;
/** `SymbolDataType::HermesMap`. */
const HERMES_MAP = 3;

/**
 * The most a source and its map may add up to, decoded, for a Worker's 128
 * MB to hold them, their map's tokens and the index made from them. PostHog
 * fetches up to 25 MB of each.
 */
export const MAX_SYMBOL_SET_BYTES = 16_000_000;

/** Why the bytes did not read: `posthog-symbol-data`'s `Error`, in its words. */
export class SymbolDataError extends Error {
	override readonly name = "SymbolDataError";
}

export interface SourceAndMap {
	minifiedSource: string;
	sourcemap: string;
}

const tooShort = (expected: number, got: number) =>
	new SymbolDataError(`Data too short, expected ${expected}, got ${got}`);

function assertLength(expected: number, actual: number) {
	if (expected > actual) throw tooShort(expected, actual);
}

const u32le = (data: Uint8Array, at: number) =>
	new DataView(data.buffer, data.byteOffset + at, 4).getUint32(0, true);

function u64le(data: Uint8Array, at: number): number {
	const view = new DataView(data.buffer, data.byteOffset + at, 8);
	return view.getUint32(0, true) + view.getUint32(4, true) * 2 ** 32;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

function utf8(data: Uint8Array): string {
	try {
		return strictUtf8.decode(data);
	} catch (error) {
		throw new SymbolDataError(`Invalid utf8, got error: ${(error as Error).message}`);
	}
}

/** zstd decompressed, refused past `limit` bytes. */
function unzstd(payload: Uint8Array, limit: number): Uint8Array {
	const chunks: Uint8Array[] = [];
	let total = 0;
	const stream = new Decompress((chunk) => {
		total += chunk.length;
		if (total > limit) {
			throw new SymbolDataError(`Data too long, expected ${limit}, got ${total}`);
		}
		chunks.push(chunk);
	});
	try {
		stream.push(payload, true);
	} catch (error) {
		if (error instanceof SymbolDataError) throw error;
		throw new SymbolDataError(`Compression error: ${(error as Error).message}`);
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.length;
	}
	return out;
}

/** `SourceAndMap::from_bytes`. */
function sourceAndMap(data: Uint8Array): SourceAndMap {
	assertLength(8, data.length);
	const sourceLength = u64le(data, 0);
	assertLength(sourceLength + 8, data.length);
	const minifiedSource = utf8(data.subarray(8, 8 + sourceLength));
	assertLength(8 + sourceLength + 8, data.length);
	const mapLength = u64le(data, 8 + sourceLength);
	assertLength(mapLength + 8 + sourceLength + 8, data.length);
	const sourcemap = utf8(data.subarray(16 + sourceLength, 16 + sourceLength + mapLength));
	if (16 + sourceLength + mapLength !== data.length) {
		throw new SymbolDataError(
			`Data too long, expected ${data.length}, got ${16 + sourceLength + mapLength}`,
		);
	}
	return { minifiedSource, sourcemap };
}

/**
 * A symbol set's payload of one type, decompressed: `read_symbol_data`'s
 * header, for its `type`, named `name` where it is another. More than
 * `limit` bytes, and the payload's own `overhead` of lengths, are refused.
 */
function readPayload(
	data: Uint8Array,
	type: number,
	name: string,
	limit: number,
	overhead: number,
): Uint8Array {
	assertLength(MAGIC.length + 4, data.length);
	for (let i = 0; i < MAGIC.length; i++) {
		if (data[i] !== MAGIC[i]) throw new SymbolDataError("Invalid magic");
	}
	const version = u32le(data, MAGIC.length);
	let payload: Uint8Array;
	if (version === 1) {
		assertLength(V1_HEADER, data.length);
		checkType(data, type, name);
		payload = data.subarray(V1_HEADER);
	} else if (version === VERSION) {
		assertLength(V2_HEADER, data.length);
		checkType(data, type, name);
		const compression = data[V2_HEADER - 1] as number;
		if (compression === 0) payload = data.subarray(V2_HEADER);
		else if (compression === 1) payload = unzstd(data.subarray(V2_HEADER), limit + overhead);
		else throw new SymbolDataError(`Unknown compression type: ${compression}`);
	} else {
		throw new SymbolDataError(`Wrong version: ${version}, expected ${VERSION}`);
	}
	if (payload.length > limit + overhead) {
		throw new SymbolDataError(`Data too long, expected ${limit + overhead}, got ${payload.length}`);
	}
	return payload;
}

/**
 * A JavaScript symbol set's bytes read: `read_symbol_data::<SourceAndMap>`.
 * More than `limit` bytes of source and map together are refused.
 */
export function readSourceAndMap(data: Uint8Array, limit = MAX_SYMBOL_SET_BYTES): SourceAndMap {
	return sourceAndMap(readPayload(data, SOURCE_AND_MAP, "SourceAndMap", limit, 16));
}

/**
 * A React Native symbol set's bytes read: `read_symbol_data::<HermesMap>`,
 * the composed Hermes map's text. More than `limit` bytes are refused.
 */
export function readHermesMap(data: Uint8Array, limit = MAX_SYMBOL_SET_BYTES): string {
	return utf8(readPayload(data, HERMES_MAP, "HermesMap", limit, 0));
}

/** The symbol set type's number in a set's bytes, where they are long enough to say. */
export function symbolDataType(data: Uint8Array): number | undefined {
	if (data.length < MAGIC.length + 8) return undefined;
	for (let i = 0; i < MAGIC.length; i++) if (data[i] !== MAGIC[i]) return undefined;
	return u32le(data, MAGIC.length + 4);
}

function checkType(data: Uint8Array, type: number, name: string) {
	const found = u32le(data, MAGIC.length + 4);
	if (found !== type) {
		throw new SymbolDataError(`Invalid data type: ${found} expected ${name}`);
	}
}

/** A composed Hermes map as a version 2 symbol set, uncompressed. */
export function writeHermesMap(sourcemap: string): Uint8Array {
	const map = new TextEncoder().encode(sourcemap);
	const out = new Uint8Array(V2_HEADER + map.length);
	const view = new DataView(out.buffer);
	out.set(MAGIC, 0);
	view.setUint32(MAGIC.length, VERSION, true);
	view.setUint32(MAGIC.length + 4, HERMES_MAP, true);
	out[V2_HEADER - 1] = 0;
	out.set(map, V2_HEADER);
	return out;
}

/** A source and its map as a version 2 symbol set, uncompressed: `write_symbol_data_uncompressed`. */
export function writeSourceAndMap({ minifiedSource, sourcemap }: SourceAndMap): Uint8Array {
	const source = new TextEncoder().encode(minifiedSource);
	const map = new TextEncoder().encode(sourcemap);
	const out = new Uint8Array(V2_HEADER + 16 + source.length + map.length);
	const view = new DataView(out.buffer);
	out.set(MAGIC, 0);
	view.setUint32(MAGIC.length, VERSION, true);
	view.setUint32(MAGIC.length + 4, SOURCE_AND_MAP, true);
	out[V2_HEADER - 1] = 0;
	let at = V2_HEADER;
	view.setBigUint64(at, BigInt(source.length), true);
	out.set(source, at + 8);
	at += 8 + source.length;
	view.setBigUint64(at, BigInt(map.length), true);
	out.set(map, at + 8);
	return out;
}
