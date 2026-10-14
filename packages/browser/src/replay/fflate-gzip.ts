/**
 * fflate's synchronous gzip (MIT, (c) Arjun Barrett), a part of the recorder
 * of its own (parts.ts, sync-gzip.ts): loaded when the page is idle after a
 * recording starts, or before it starts on a browser without its own gzip.
 * Typed here, so that this package's published types name no package of
 * fflate's: its code is bundled into this one.
 */

import {
	gzipSync as fflateGzipSync,
	strFromU8 as fflateStrFromU8,
	strToU8 as fflateStrToU8,
} from "fflate";

export const gzipSync: (data: Uint8Array) => Uint8Array = fflateGzipSync;
export const strToU8: (text: string) => Uint8Array = fflateStrToU8;
export const strFromU8: (data: Uint8Array, latin1?: boolean) => string = fflateStrFromU8;
