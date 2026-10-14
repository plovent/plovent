/**
 * Synchronous gzip for the recorder: fflate's, once its part has loaded
 * (parts.ts), which the recorder asks for when the page is idle after
 * recording starts, so that it is off the path to the first snapshot. Until
 * then the browser's own gzip, which is asynchronous, compresses what the page
 * sends as it goes, and what must be gzipped synchronously, a beacon as the
 * page goes, is wrapped in gzip's container uncompressed (`storedGzip`), so
 * that `/s/` reads it as it reads any other.
 */

/** fflate's synchronous gzip, as its part exports it. */
export interface SyncGzip {
	gzipSync(data: Uint8Array): Uint8Array;
	strToU8(text: string): Uint8Array;
	strFromU8(data: Uint8Array, latin1?: boolean): string;
}

let current: SyncGzip | undefined;

/** Synchronous gzip from now on: the recorder's, once fflate's part has loaded. */
export const useSyncGzip = (gzip: SyncGzip | undefined): void => {
	current = gzip;
};

/** fflate's synchronous gzip, where its part has loaded. */
export const syncGzip = (): SyncGzip | undefined => current;

let crcTable: Uint32Array | undefined;

const crc32 = (data: Uint8Array): number => {
	if (!crcTable) {
		crcTable = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) {
				c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			}
			crcTable[n] = c >>> 0;
		}
	}
	let crc = 0xffffffff;
	for (const byte of data) {
		crc = (crcTable[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
};

/** The largest stored DEFLATE block. */
const STORED_BLOCK = 0xffff;

/**
 * `data` in gzip's container, uncompressed: DEFLATE's stored blocks, with
 * gzip's header, CRC-32 and length (RFC 1951 §3.2.4, RFC 1952), for a body
 * that must go now, before fflate has loaded.
 */
export const storedGzip = (data: Uint8Array): Uint8Array => {
	const blocks = Math.max(1, Math.ceil(data.length / STORED_BLOCK));
	const out = new Uint8Array(10 + blocks * 5 + data.length + 8);
	// ID1 ID2, CM = deflate, no flags, no mtime, no extra flags, unknown OS
	out.set([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]);
	let at = 10;
	for (let block = 0; block < blocks; block++) {
		const start = block * STORED_BLOCK;
		const length = Math.min(STORED_BLOCK, data.length - start);
		out[at++] = block === blocks - 1 ? 1 : 0; // BFINAL, BTYPE 00
		out[at++] = length & 0xff;
		out[at++] = length >>> 8;
		out[at++] = ~length & 0xff;
		out[at++] = (~length >>> 8) & 0xff;
		out.set(data.subarray(start, start + length), at);
		at += length;
	}
	const crc = crc32(data);
	const size = data.length >>> 0;
	out.set([crc & 0xff, (crc >>> 8) & 0xff, (crc >>> 16) & 0xff, crc >>> 24], at);
	out.set([size & 0xff, (size >>> 8) & 0xff, (size >>> 16) & 0xff, size >>> 24], at + 4);
	return out;
};

/** Bytes as a latin1 string, one character a byte: fflate's `strFromU8(data, true)`. */
export const latin1String = (data: Uint8Array): string => {
	let text = "";
	// in slices, as `String.fromCharCode` takes its arguments on the stack
	for (let at = 0; at < data.length; at += 0x8000) {
		text += String.fromCharCode.apply(null, data.subarray(at, at + 0x8000) as unknown as number[]);
	}
	return text;
};

/** A body gzipped now: by fflate where it has loaded, else stored. */
export const gzipNow = (text: string): Uint8Array => {
	const gzip = current;
	return gzip ? gzip.gzipSync(gzip.strToU8(text)) : storedGzip(new TextEncoder().encode(text));
};
