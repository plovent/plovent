/**
 * A minified source and its map made one index of minified positions, each
 * with its original file, line, column, name and enclosing function, as
 * symbolic 12.17.2's `SourceMapCacheWriter` makes it and `SourceMapCache`
 * looks it up (`symbolic-sourcemapcache`, `writer.rs` and `lookup.rs`; MIT,
 * Copyright (c) 2017 Sentry and individual contributors). cymbal resolves JavaScript frames through it.
 * Held in memory rather than serialized.
 */

import type { Context, ContextLine } from "./frames.ts";
import {
	type DecodedMap,
	decodeSourceMap,
	lookupToken,
	NONE,
	sameToken,
	tokenName,
} from "./sourcemap.ts";
import {
	ANONYMOUS,
	extractScopes,
	GLOBAL,
	type NameComponent,
	nameText,
	type Scope,
	scopeIndex,
	SourceLines,
} from "./scopes.ts";

/** The function a position is in: a name, one without a name, or none known. */
export type ScopeResult =
	| { kind: "named"; name: string }
	| { kind: "anonymous" }
	| { kind: "unknown" };

export interface CacheFile {
	name: string;
	/** The file's text, where the map carries it. */
	source: string | null;
}

export interface CachedLocation {
	/** 0-based, the original's. */
	line: number;
	column: number;
	file?: CacheFile;
	/** The map's own name for the token. */
	name?: string;
	scope: ScopeResult;
}

export interface SourceMapCache {
	count: number;
	minLine: Uint32Array;
	minCol: Uint32Array;
	fileIdx: Uint32Array;
	line: Uint32Array;
	column: Uint32Array;
	nameIdx: Uint32Array;
	/** An index into `scopes`, or `GLOBAL` or `ANONYMOUS` as unsigned. */
	scopeIdx: Uint32Array;
	names: string[];
	scopes: string[];
	files: CacheFile[];
	/** About how much memory it holds, for the cache it is kept in. */
	bytes: number;
}

const GLOBAL_SCOPE = GLOBAL >>> 0;
const ANONYMOUS_SCOPE = ANONYMOUS >>> 0;

/**
 * `NameResolver::try_map_token`, as js-source-scopes 0.7.3 has it (MIT,
 * Copyright (c) Sentry): an identifier's original name where the map names
 * the token at its start, else the token before it mapped to the same
 * place (0.7.2: TypeScript names the `function` keyword), else the token
 * at its end (0.7.3: terser names the `(` after a private method). cymbal
 * runs 0.7.1, which has only the first.
 *
 * Then, Plovent's own: the identifier the original source has where the
 * token at the identifier's start maps, from the map's `sourcesContent`.
 * Rolldown, Vite 8's bundler, writes maps with no `names` at all, so a
 * renamed declaration otherwise keeps its minified name, and an automatic
 * fingerprint over it changes from build to build.
 */
function mappedName(
	map: DecodedMap,
	lines: SourceLines,
	component: NameComponent,
	originals: OriginalSources,
): string | undefined {
	if (component.start === undefined) return undefined;
	return (
		nameAt(map, lines, component.start) ??
		(component.end === undefined ? undefined : nameAt(map, lines, component.end)) ??
		originalIdentifier(map, lines, component.start, originals)
	);
}

/** `NameResolver::lookup_name_at`: the map's name for the token at an offset, or the one before it. */
function nameAt(map: DecodedMap, lines: SourceLines, offset: number): string | undefined {
	const at = lines.position(offset);
	if (!at) return undefined;
	const token = lookupToken(map, at.line, at.column);
	if (token < 0) return undefined;
	const line = map.dstLine[token] as number;
	const column = map.dstCol[token] as number;
	if (line !== at.line || column < Math.max(0, at.column - 1)) return undefined;
	const named = tokenName(map, token);
	if (named !== undefined) return named;
	if (column === 0) return undefined;
	const before = lookupToken(map, line, column - 1);
	return before >= 0 && sameSource(map, before, token) ? tokenName(map, before) : undefined;
}

/** Whether two tokens map to the same place in the same original file. */
const sameSource = (map: DecodedMap, a: number, b: number) =>
	map.srcId[a] === map.srcId[b] &&
	map.srcLine[a] === map.srcLine[b] &&
	map.srcCol[a] === map.srcCol[b];

/** The original sources' lines, split once each as the names are resolved. */
class OriginalSources {
	private readonly split = new Map<number, string[] | null>();
	private readonly map: DecodedMap;
	constructor(map: DecodedMap) {
		this.map = map;
	}

	line(srcId: number, line: number): string | undefined {
		let lines = this.split.get(srcId);
		if (lines === undefined) {
			const text = this.map.sourcesContent[srcId];
			lines = typeof text === "string" ? rustLines(text) : null;
			this.split.set(srcId, lines);
		}
		return lines?.[line];
	}
}

/** An identifier, as ECMAScript's `IdentifierName`, at the start of the text. */
const IDENTIFIER = /^[\p{ID_Start}$_][\p{ID_Continue}$‌‍]*/u;

/** Words that are never a binding's name, which a token mapped to a keyword would otherwise read. */
const RESERVED = new Set(
	(
		"await break case catch class const continue debugger default delete do else enum export " +
		"extends false finally for function if implements import in instanceof interface let new " +
		"null package private protected public return static super switch this throw true try " +
		"typeof var void while with yield"
	).split(" "),
);

/**
 * The identifier the original source has where the token exactly at a
 * minified identifier maps: none where no token starts there, the map
 * carries no text for its file, or no identifier is there.
 */
function originalIdentifier(
	map: DecodedMap,
	lines: SourceLines,
	offset: number,
	originals: OriginalSources,
): string | undefined {
	const at = lines.position(offset);
	if (!at) return undefined;
	const token = lookupToken(map, at.line, at.column);
	if (token < 0 || map.dstLine[token] !== at.line || map.dstCol[token] !== at.column) {
		return undefined;
	}
	const srcId = map.srcId[token] as number;
	if (srcId === NONE) return undefined;
	const text = originals.line(srcId, map.srcLine[token] as number);
	if (text === undefined) return undefined;
	const found = IDENTIFIER.exec(text.slice(map.srcCol[token] as number))?.[0];
	return found === undefined || RESERVED.has(found) ? undefined : found;
}

/**
 * `try_resolve_closing_name`: the name of the token exactly at a scope's last
 * character, if the token past it is another; Flutter's maps name a function
 * there.
 */
function closingName(map: DecodedMap, lines: SourceLines, end: number): string | undefined {
	const at = lines.position(end - 1);
	if (!at) return undefined;
	const token = lookupToken(map, at.line, at.column);
	if (token < 0) return undefined;
	if (map.dstLine[token] !== at.line || map.dstCol[token] !== at.column) return undefined;
	const past = lines.position(end);
	const tokenPast = past ? lookupToken(map, past.line, past.column) : -1;
	if (tokenPast >= 0 && sameToken(map, tokenPast, token)) return undefined;
	return tokenName(map, token);
}

/**
 * Each scope of a minified source with its minified name and its original
 * one: js-source-scopes' `resolve_original_scopes`, as its tests read the
 * resolver, through the names this cache gives.
 */
export function originalScopeNames(
	minified: string,
	mapText: string,
): Array<{ range: [number, number]; minified: string | null; original: string | null }> {
	const map = decodeSourceMap(mapText);
	const lines = new SourceLines(minified);
	const originals = new OriginalSources(map);
	return (extractScopes(minified) ?? []).map((scope) => ({
		range: [scope.start, scope.end],
		minified: scope.name ? nameText(scope.name) : null,
		original: scope.name
			? scope.name
					.map((component) => mappedName(map, lines, component, originals) ?? component.text)
					.join("")
			: null,
	}));
}

/**
 * The most minified source whose functions are named. Its syntax tree takes
 * about 30 times its size in memory, which a Worker's 128 MB bounds; past
 * this, frames resolve to their files, lines and columns without the names
 * of the functions they were in.
 */
export const MAX_SCOPED_SOURCE = 2_500_000;

/** The scopes of the minified source, named through the map: the writer's first half. */
function namedScopes(source: string, found: readonly Scope[], map: DecodedMap) {
	const lines = new SourceLines(source);
	const originals = new OriginalSources(map);
	const scopes = found.map((scope) => {
		const original = scope.name ? nameText(scope.name) : undefined;
		const resolvedText = scope.name
			?.map((component) => mappedName(map, lines, component, originals) ?? component.text)
			.join("");
		const resolved = resolvedText === "" ? undefined : resolvedText;
		const atEnd = original === resolved ? closingName(map, lines, scope.end) : undefined;
		const name = atEnd ?? resolved;
		return { start: scope.start, end: scope.end, ...(name === undefined ? {} : { name }) };
	});
	const { names, ranges } = scopeIndex(scopes);
	// The index by minified position; an offset at the end of the source has none.
	const at: Array<{ line: number; column: number; scope: number }> = [];
	for (const range of ranges) {
		const position = lines.position(range.offset);
		if (position) at.push({ ...position, scope: range.scope });
	}
	return { names, at };
}

/** The last entry at or before a position, or -1: Rust's `binary_search`, as the writer and lookup use it. */
function lastAtOrBefore(
	count: number,
	lineOf: (i: number) => number,
	colOf: (i: number) => number,
	line: number,
	col: number,
): number {
	let lo = 0;
	let hi = count;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const l = lineOf(mid);
		if (l < line || (l === line && colOf(mid) <= col)) lo = mid + 1;
		else hi = mid;
	}
	return lo - 1;
}

/**
 * A minified source and its map as one index: `SourceMapCacheWriter::new`.
 * Throws where the map does not decode or the source's functions do not nest.
 */
export function buildSourceMapCache(source: string, mapText: string): SourceMapCache {
	// The syntax tree first, gone before the map is decoded: the two never in memory at once.
	const found = source.length > MAX_SCOPED_SOURCE ? [] : (extractScopes(source) ?? []);
	const map = decodeSourceMap(mapText);
	const { names: scopeNames, at } = namedScopes(source, found, map);
	const scopeOf = (line: number, column: number): number => {
		if (at.length === 0) return GLOBAL;
		const i = lastAtOrBefore(
			at.length,
			(k) => (at[k] as { line: number }).line,
			(k) => (at[k] as { column: number }).column,
			line,
			column,
		);
		// `Err(0) => 0`: before the first entry is the first entry's.
		return (at[Math.max(0, i)] as { scope: number }).scope;
	};

	const files: CacheFile[] = map.sources.map((name, i) => ({
		name,
		source: map.sourcesContent[i] ?? null,
	}));

	// The map's own columns become the cache's, compacted in place: only the scope's is new.
	const n = map.count;
	const minLine = map.dstLine;
	const minCol = map.dstCol;
	const fileIdx = map.srcId;
	const line = map.srcLine;
	const column = map.srcCol;
	const nameIdx = map.nameId;
	const scopeIdx = new Uint32Array(n);
	const names = map.names;
	let count = 0;
	for (let t = 0; t < n; t++) {
		const scope = scopeOf(map.dstLine[t] as number, map.dstCol[t] as number) >>> 0;
		const srcId = map.srcId[t] as number;
		const file = srcId < files.length ? srcId : NONE;
		const srcLine = map.srcLine[t] as number;
		const srcCol = map.srcCol[t] as number;
		const nameId = map.nameId[t] as number;
		// A location the same as the one before adds nothing.
		if (
			count > 0 &&
			fileIdx[count - 1] === file &&
			line[count - 1] === srcLine &&
			column[count - 1] === srcCol &&
			names[nameIdx[count - 1] as number] === names[nameId] &&
			scopeIdx[count - 1] === scope
		) {
			continue;
		}
		minLine[count] = map.dstLine[t] as number;
		minCol[count] = map.dstCol[t] as number;
		fileIdx[count] = file;
		line[count] = srcLine;
		column[count] = srcCol;
		nameIdx[count] = nameId;
		scopeIdx[count] = scope;
		count++;
	}
	const sourceBytes = files.reduce(
		(total, f) => total + (f.source?.length ?? 0) + f.name.length,
		0,
	);
	return {
		count,
		minLine: minLine.subarray(0, count),
		minCol: minCol.subarray(0, count),
		fileIdx: fileIdx.subarray(0, count),
		line: line.subarray(0, count),
		column: column.subarray(0, count),
		nameIdx: nameIdx.subarray(0, count),
		scopeIdx: scopeIdx.subarray(0, count),
		names,
		scopes: scopeNames,
		files,
		bytes: n * 28 + 2 * sourceBytes + names.reduce((total, name) => total + 2 * name.length, 0),
	};
}

/**
 * The original location of a minified position: `SourceMapCache::lookup`,
 * the mapping at or before it on its own line; none on a line without one,
 * or where the mapping maps nowhere.
 */
export function lookupLocation(
	cache: SourceMapCache,
	line: number,
	column: number,
): CachedLocation | undefined {
	const i = lastAtOrBefore(
		cache.count,
		(k) => cache.minLine[k] as number,
		(k) => cache.minCol[k] as number,
		line,
		column,
	);
	if (i < 0 || (cache.minLine[i] as number) < line) return undefined;
	const file = cache.fileIdx[i] as number;
	const srcLine = cache.line[i] as number;
	const srcCol = cache.column[i] as number;
	if (file === NONE && srcLine === NONE && srcCol === NONE) return undefined;
	const nameId = cache.nameIdx[i] as number;
	const scope = cache.scopeIdx[i] as number;
	const fileOf = cache.files[file];
	const name = nameId === NONE ? undefined : cache.names[nameId];
	return {
		line: srcLine,
		column: srcCol,
		...(fileOf ? { file: fileOf } : {}),
		...(name === undefined ? {} : { name }),
		scope:
			scope === GLOBAL_SCOPE
				? { kind: "unknown" }
				: scope === ANONYMOUS_SCOPE
					? { kind: "anonymous" }
					: cache.scopes[scope] === undefined
						? { kind: "unknown" }
						: { kind: "named", name: cache.scopes[scope] as string },
	};
}

/** Rust's `str::lines`: split at `\n`, a `\r` before it dropped, no empty last line. */
export function rustLines(text: string): string[] {
	if (text === "") return [];
	const lines = text.split("\n");
	if (text.endsWith("\n")) lines.pop();
	return lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

/**
 * The lines around a 0-based line, numbered from 1: cymbal's
 * `get_context_lines`, which takes one more line before than it says.
 */
export function contextLines(
	lines: readonly string[],
	line: number,
	contextLen: number,
	contextLine: (number: number, line: string) => ContextLine,
): Context | undefined {
	const start = Math.max(0, Math.max(0, line - contextLen) - 1);
	if (line >= lines.length) return undefined;
	return {
		before: lines.slice(start, line).map((text, i) => contextLine(start + i + 1, text)),
		line: contextLine(line + 1, lines[line] as string),
		after: lines
			.slice(line + 1, line + 1 + contextLen)
			.map((text, i) => contextLine(line + i + 2, text)),
	};
}
