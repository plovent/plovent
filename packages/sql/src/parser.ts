/**
 * DataFusion's own SQL parser — `sqlparser-rs`, which R2 SQL parses with —
 * compiled to WebAssembly (`@guanmingchiu/sqlparser-ts`, Apache-2.0). So what
 * is accepted here is what R2 SQL will parse (API.md §6.3), and every node
 * says where in the text it came from, which is how a query is rewritten in
 * place (`compile.ts`).
 *
 * A Worker cannot compile WebAssembly from bytes: it is handed the module
 * compiled at upload, by importing the `.wasm` file. So the parser is given
 * its module — `useParser` — rather than finding it: the Worker passes the
 * import, a test the file's bytes. It is instantiated on the first query, so
 * ingest, which never parses SQL, never pays for it.
 */

import { initSync, parse_sql } from "@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm.js";

let source: WebAssembly.Module | BufferSource | null = null;
let ready = false;

/** Gives the parser its WebAssembly: the compiled module in a Worker, the file's bytes elsewhere. */
export function useParser(module: WebAssembly.Module | BufferSource): void {
	source = module;
}

/** Whether `useParser` has been called, so SQL can be answered here. */
export function hasParser(): boolean {
	return ready || source !== null;
}

/** Text the parser refused, and where, when it said. */
export class SqlSyntaxError extends Error {
	readonly line: number | undefined;
	readonly column: number | undefined;
	constructor(message: string, line?: number, column?: number) {
		super(message);
		this.name = "SqlSyntaxError";
		this.line = line;
		this.column = column;
	}
}

/** The statements in `sql`, as `sqlparser-rs` serializes them, in DataFusion's generic dialect. */
export function parseStatements(sql: string): unknown[] {
	if (!ready) {
		if (!source) throw new Error("no SQL parser here: call useParser with its WebAssembly first");
		initSync({ module: source });
		ready = true;
	}
	try {
		return parse_sql("generic", sql) as unknown[];
	} catch (error) {
		const message =
			error !== null && typeof error === "object" && "message" in error
				? String((error as { message: unknown }).message)
				: String(error);
		const at = /at Line: (\d+), Column: (\d+)/.exec(message);
		throw new SqlSyntaxError(
			message.replace(/^sql parser error: /, ""),
			at ? Number(at[1]) : undefined,
			at ? Number(at[2]) : undefined,
		);
	}
}
