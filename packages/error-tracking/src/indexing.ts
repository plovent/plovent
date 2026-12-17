/**
 * What reads a source map: the indexer, with the JavaScript parser it reads
 * scopes with, and the lookup of a frame in what it made. Loaded the first
 * time a set is read (resolver.ts), so a Worker that takes exceptions never
 * compiles it as it starts, and one whose sites send no source maps never
 * compiles it at all.
 */

export { decodeHermesMap, locateHermes } from "./hermesmap.ts";
export { buildSourceMapCache } from "./smcache.ts";
export { locate } from "./symbols.ts";
