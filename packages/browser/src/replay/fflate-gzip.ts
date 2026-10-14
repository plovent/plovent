/**
 * fflate's synchronous gzip (MIT, (c) Arjun Barrett), a part of the recorder
 * of its own (parts.ts, sync-gzip.ts): loaded when the page is idle after a
 * recording starts, or before it starts on a browser without its own gzip.
 */

export { gzipSync, strFromU8, strToU8 } from "fflate";
