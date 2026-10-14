/**
 * A frame's minified position found in a source map cache, as cymbal's
 * JavaScript and Node frames read a `SourceLocation`: the original line and
 * column, the file, the function it was in, and the 15 lines either side
 * (`context_line_count`), which the event never carries.
 */

import { type Context, contextLine, type JsResolveError, type SourceLocation } from "./frames.ts";
import {
	type CacheFile,
	contextLines,
	lookupLocation,
	rustLines,
	type SourceMapCache,
} from "./smcache.ts";

/** cymbal's `context_line_count`. */
export const CONTEXT_LINES = 15;

const fileLines = new WeakMap<CacheFile, string[]>();

function contextOf(file: CacheFile, line: number): Context | undefined {
	if (file.source === null) return undefined;
	let lines = fileLines.get(file);
	if (!lines) {
		lines = rustLines(file.source);
		fileLines.set(file, lines);
	}
	return contextLines(lines, line, CONTEXT_LINES, contextLine);
}

/** A 0-based minified line and a column, as the frame sent it, looked up. */
export function locate(
	cache: SourceMapCache,
	line0: number,
	column: number,
): SourceLocation | JsResolveError {
	const found = lookupLocation(cache, line0, column);
	if (!found) return { kind: "token_not_found" };
	const context = found.file ? contextOf(found.file, found.line) : undefined;
	return {
		line: found.line,
		column: found.column,
		...(found.file ? { file: found.file.name } : {}),
		scope: found.scope,
		...(found.name === undefined ? {} : { tokenName: found.name }),
		...(context ? { context } : {}),
	};
}
