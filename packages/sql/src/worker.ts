/**
 * The parser, for a Worker: its WebAssembly as wrangler compiles it at upload
 * — a Worker may not compile WebAssembly from bytes. Only a Worker imports
 * this; tests hand the parser the file's bytes (`useParser`). A Worker's
 * tsconfig includes `wasm.d.ts`, which says what a `.wasm` import is.
 */

import parser from "@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm";
import { useParser } from "./parser.ts";

/** Gives the parser its module. Instantiated on the first query, not here. */
export function useWorkerParser(): void {
	useParser(parser);
}
