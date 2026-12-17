/**
 * React Native's composed Hermes maps, as cymbal reads them
 * (`symbol_store/hermesmap.rs` at PostHog `91bf421`, MIT) through
 * rust-sourcemap 9.3.2's `hermes.rs` (BSD-3-Clause, Copyright (c) 2016 by
 * Armin Ronacher). Hermes prints a frame's bytecode offset as its column on
 * line 1, so a composed map has one minified line, its columns offsets.
 *
 * A map with Metro's scope metadata (`x_facebook_sources`) is read with it,
 * so an offset finds the original name of the function it is in, as
 * `metro-symbolicate` finds it; one with only Hermes's
 * `x_hermes_function_offsets` marker is read for locations alone; any other
 * is refused, as a JavaScript map is not a Hermes one.
 */

import { contextLine, type HermesFound } from "./frames.ts";
import { contextLines } from "./smcache.ts";
import {
	type DecodedMap,
	decodeChecked,
	decodeRegular,
	lookupToken,
	NONE,
	parseSourceMap,
	SourceMapError,
	u32,
	vlqSegment,
} from "./sourcemap.ts";

/** One source's function map: where each function starts, 1-based lines and 0-based columns. */
interface FunctionMap {
	names: string[];
	lines: number[];
	columns: number[];
	nameIds: number[];
}

export interface HermesMap {
	map: DecodedMap;
	/** Each source's function map, or none; null for a map read for locations alone. */
	functionMaps: (FunctionMap | null)[] | null;
	/** About how much memory it holds, for the cache it is kept in. */
	bytes: number;
	/** Each source's lines, split the first time a frame asks for its context. */
	lines?: Map<number, string[]>;
}

/** cymbal's `context_line_count`. */
const CONTEXT_LINES = 15;

/** `Error::IncompatibleSourceMap`, in its words. */
const INCOMPATIBLE = "encountered incompatible sourcemap format";

/**
 * A composed map's text read: `ParsedHermesMap::parse`. Throws a
 * `SourceMapError` in rust-sourcemap's words, which cymbal shows after
 * `Invalid map: `.
 */
export function decodeHermesMap(text: string): HermesMap {
	const raw = parseSourceMap(text);
	if (raw.sections !== undefined && raw.sections !== null) {
		// An index map decodes, its sections with it, and is then not a Hermes one.
		for (const section of raw.sections as { map?: Record<string, unknown> | null }[]) {
			if (section.map) decodeChecked(section.map);
		}
		throw new SourceMapError(INCOMPATIBLE);
	}
	if (raw.x_facebook_sources !== undefined && raw.x_facebook_sources !== null) {
		const functionMaps = (raw.x_facebook_sources as unknown[]).map(functionMapOf);
		const map = decodeRegular(raw);
		return { map, functionMaps, bytes: bytesOf(map, functionMaps) };
	}
	const map = decodeRegular(raw);
	// The CLI also takes Hermes's marker alone, which rust-sourcemap reads as a regular map.
	if (!Object.hasOwn(raw, "x_hermes_function_offsets")) throw new SourceMapError(INCOMPATIBLE);
	return { map, functionMaps: null, bytes: bytesOf(map, null) };
}

/**
 * One source's first scope map decoded, as `decode_hermes` reads it (and
 * `SourceMetadataMapConsumer` in Metro): each segment a column from the
 * line's start, and a name and a line each moved from the last; a segment
 * that does not read, or none, leaves the source with no function map.
 */
function functionMapOf(source: unknown): FunctionMap | null {
	if (!Array.isArray(source) || source.length === 0) return null;
	const { names, mappings } = source[0] as { names: string[]; mappings: string };
	const found: FunctionMap = { names, lines: [], columns: [], nameIds: [] };
	const nums: number[] = [];
	let line = 1;
	let nameId = 0;
	for (const lineMapping of mappings.split(";")) {
		if (lineMapping === "") continue;
		let column = 0;
		for (const mapping of lineMapping.split(",")) {
			if (mapping === "") continue;
			let n: number;
			try {
				n = vlqSegment(mapping, 0, mapping.length, nums);
			} catch (error) {
				if (error instanceof SourceMapError) return null;
				throw error;
			}
			column = u32(column + (nums[0] as number));
			nameId = u32(nameId + (n > 1 ? (nums[1] as number) : 0));
			line = u32(line + (n > 2 ? (nums[2] as number) : 0));
			found.lines.push(line);
			found.columns.push(column);
			found.nameIds.push(nameId);
		}
	}
	return found;
}

/** Roughly what a map holds: its six columns of tokens, its text, and its function maps. */
function bytesOf(map: DecodedMap, functionMaps: (FunctionMap | null)[] | null): number {
	let bytes = map.count * 24;
	for (const text of [...map.names, ...map.sources]) bytes += text.length * 2;
	for (const text of map.sourcesContent) bytes += (text?.length ?? 0) * 2;
	for (const one of functionMaps ?? []) {
		if (!one) continue;
		bytes += one.lines.length * 24;
		for (const name of one.names) bytes += name.length * 2;
	}
	return bytes;
}

/** The token at or before a bytecode offset, on Hermes's one line: -1 for none. */
export const hermesToken = (hermes: HermesMap, offset: number): number =>
	lookupToken(hermes.map, 0, offset);

/**
 * The original name of the function a token is in: `get_scope_for_token`,
 * the last function to start at or before the token's original position
 * in its source's function map. None for a map read for locations alone.
 */
export function hermesScope(hermes: HermesMap, token: number): string | undefined {
	const srcId = hermes.map.srcId[token] as number;
	if (srcId === NONE || !hermes.functionMaps) return undefined;
	const functions = hermes.functionMaps[srcId];
	if (!functions) return undefined;
	const at = greatestLowerBound(
		functions,
		(hermes.map.srcLine[token] as number) + 1,
		hermes.map.srcCol[token] as number,
	);
	if (at < 0) return undefined;
	return functions.names[functions.nameIds[at] as number];
}

/**
 * `greatest_lower_bound` over a function map's starts by `(line, column)`:
 * Rust's `binary_search_by_key`, then back over equal starts to the first.
 * -1 for none at or before.
 */
function greatestLowerBound(functions: FunctionMap, line: number, column: number): number {
	const size0 = functions.lines.length;
	if (size0 === 0) return -1;
	const compare = (i: number) => {
		const l = functions.lines[i] as number;
		const c = functions.columns[i] as number;
		return l < line || (l === line && c < column) ? -1 : l === line && c === column ? 0 : 1;
	};
	// `<[T]>::binary_search_by` as Rust 1.82 and later run it: its result on a map whose starts
	// are out of order is Rust's own, not a search's in general.
	let size = size0;
	let base = 0;
	while (size > 1) {
		const half = size >>> 1;
		const mid = base + half;
		if (compare(mid) <= 0) base = mid;
		size -= half;
	}
	const last = compare(base);
	if (last !== 0) {
		const insert = base + (last < 0 ? 1 : 0);
		return insert - 1;
	}
	let idx = base;
	while (idx > 0 && compare(idx - 1) === 0) idx--;
	return idx;
}

/**
 * A source's text as rust-sourcemap's `SourceView` splits it: at `\r\n`,
 * `\n` or a lone `\r`, and an empty last line after a final break.
 */
export const sourceViewLines = (text: string): string[] => text.split(/\r\n|[\n\r]/u);

/**
 * A frame's bytecode offset looked up, as `RawHermesFrame::resolve_impl`
 * finds it once its map is loaded: the token at or before it on line 1, the
 * function it is in, and the 15 lines either side from the map's own copy of
 * the source.
 */
export function locateHermes(hermes: HermesMap, chunkId: string, offset: number): HermesFound {
	const token = hermesToken(hermes, offset);
	if (token < 0)
		return { kind: "failed", message: `No token for column ${offset} on chunk ${chunkId}` };
	const { map } = hermes;
	const srcId = map.srcId[token] as number;
	const srcLine = map.srcLine[token] as number;
	const file = srcId === NONE ? undefined : map.sources[srcId];
	const name = hermesScope(hermes, token);
	const text = srcId === NONE ? null : (map.sourcesContent[srcId] ?? null);
	let context: ReturnType<typeof contextLines>;
	if (text !== null) {
		hermes.lines ??= new Map();
		let lines = hermes.lines.get(srcId);
		if (!lines) {
			lines = sourceViewLines(text);
			hermes.lines.set(srcId, lines);
		}
		context = contextLines(lines, srcLine, CONTEXT_LINES, contextLine);
	}
	return {
		kind: "located",
		// `saturating_add(1)`: a token with no source keeps its none.
		line: Math.min(srcLine + 1, NONE),
		column: Math.min((map.srcCol[token] as number) + 1, NONE),
		...(file === undefined ? {} : { file }),
		...(name === undefined ? {} : { name }),
		...(context ? { context } : {}),
	};
}
