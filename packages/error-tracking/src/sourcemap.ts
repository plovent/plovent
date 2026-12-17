/**
 * Source maps as cymbal decodes them: rust-sourcemap 9.3.2's decoder
 * (`decoder.rs`, `vlq.rs`, `types.rs`; BSD-3-Clause, Copyright (c) 2016 by
 * Armin Ronacher), which symbolic and js-source-scopes read maps with. A
 * regular map, an index map flattened as `SourceMapIndex::flatten` does, or a
 * data URL's; `)]}'` before the JSON is skipped. The tokens are kept as
 * columns of numbers, not objects: a large map has millions.
 *
 * A Hermes map (`x_facebook_sources`) decodes here as a regular one, as
 * symbolic reads it for a JavaScript frame; React Native's frames read its
 * scopes too, in `hermesmap.ts`. Not read here: range mappings, whose only
 * use is a token's source column between two tokens, which nothing here asks.
 */

/** Why a map did not decode: rust-sourcemap's `Error`, in its words. */
export class SourceMapError extends Error {
	override readonly name = "SourceMapError";
}

/** No source, no line, no name: rust-sourcemap's `!0`. */
export const NONE = 0xffff_ffff;

export interface DecodedMap {
	/** How many tokens: each column below has this many entries. */
	count: number;
	/** Sorted by the minified line, then column. */
	dstLine: Uint32Array;
	dstCol: Uint32Array;
	srcLine: Uint32Array;
	srcCol: Uint32Array;
	srcId: Uint32Array;
	nameId: Uint32Array;
	names: string[];
	/** The sources, `sourceRoot` before each as `set_source_root` puts it. */
	sources: string[];
	/** Each source's text, where the map has it; as long as `sources`. */
	sourcesContent: (string | null)[];
}

// ---------------------------------------------------------------------------
// VLQ, as `parse_vlq_segment_into` reads it.

const B64 = new Int8Array(128).fill(-1);
for (const [i, c] of Array.from(
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",
).entries()) {
	B64[c.charCodeAt(0)] = i;
}

/**
 * A segment's numbers into `out`, how many. A character that is not base64
 * reads as 31 with more to come, as rust-sourcemap's table has it.
 */
export function vlqSegment(mappings: string, from: number, to: number, out: number[]): number {
	let n = 0;
	let cur = 0;
	let shift = 0;
	for (let i = from; i < to; i++) {
		const code = mappings.charCodeAt(i);
		const enc = code < 128 ? (B64[code] as number) : -1;
		const val = enc & 0b11111;
		if (shift >= 64) throw new SourceMapError("vlq decode caused an overflow");
		cur += val * 2 ** shift;
		shift += 5;
		if (enc >= 0 && enc >> 5 === 0) {
			const negative = cur % 2 === 1;
			cur = Math.floor(cur / 2);
			out[n++] = negative ? -cur : cur;
			cur = 0;
			shift = 0;
		}
	}
	if (cur !== 0 || shift !== 0) throw new SourceMapError("leftover cur/shift in vlq decode");
	if (n === 0) throw new SourceMapError("vlq decode did not produce any values");
	return n;
}

/** `(a + b) as u32`: wrapped into 32 bits. */
export const u32 = (n: number) => n >>> 0;

const RANGE_CHARS = /^[A-Za-z0-9+/]*$/;

// ---------------------------------------------------------------------------
// The JSON, as serde reads `RawSourceMap`.

interface RawSection {
	offset: { line: number; column: number };
	url?: string | null;
	map?: Record<string, unknown> | null;
}

const describe = (value: unknown): string =>
	value === null
		? "null"
		: Array.isArray(value)
			? "sequence"
			: typeof value === "object"
				? "map"
				: typeof value === "string"
					? `string ${JSON.stringify(value)}`
					: typeof value === "boolean"
						? `boolean \`${value}\``
						: Number.isInteger(value)
							? `integer \`${value}\``
							: `floating point \`${value}\``;

const badType = (value: unknown, expected: string) =>
	new SourceMapError(`bad json: invalid type: ${describe(value)}, expected ${expected}`);

const isU32 = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= NONE;

function optionalString(raw: Record<string, unknown>, key: string): string | undefined {
	const value = raw[key];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw badType(value, "a string");
	return value;
}

function optionalStrings(raw: Record<string, unknown>, key: string): (string | null)[] | undefined {
	const value = raw[key];
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value)) throw badType(value, "a sequence");
	for (const item of value) {
		if (item !== null && typeof item !== "string") throw badType(item, "a string");
	}
	return value as (string | null)[];
}

/** The fields serde would refuse, refused; what it ignores, ignored. */
function checkRaw(raw: unknown): Record<string, unknown> {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw badType(raw, "struct RawSourceMap");
	}
	const map = raw as Record<string, unknown>;
	if (map.version !== undefined && map.version !== null && !isU32(map.version)) {
		throw badType(map.version, "u32");
	}
	optionalStrings(map, "sources");
	optionalString(map, "sourceRoot");
	optionalStrings(map, "sourcesContent");
	optionalString(map, "rangeMappings");
	optionalString(map, "mappings");
	for (const key of ["names", "sections", "ignoreList"]) {
		const value = map[key];
		if (value !== undefined && value !== null && !Array.isArray(value)) {
			throw badType(value, "a sequence");
		}
	}
	if (Array.isArray(map.ignoreList)) {
		for (const item of map.ignoreList) if (!isU32(item)) throw badType(item, "u32");
	}
	checkFacebook(map);
	if (Array.isArray(map.sections)) {
		for (const section of map.sections as unknown[]) {
			if (typeof section !== "object" || section === null || Array.isArray(section)) {
				throw badType(section, "struct RawSection");
			}
			const offset = (section as { offset?: unknown }).offset;
			if (offset === undefined) throw new SourceMapError("bad json: missing field `offset`");
			if (typeof offset !== "object" || offset === null || Array.isArray(offset)) {
				throw badType(offset, "struct RawSectionOffset");
			}
			for (const key of ["line", "column"] as const) {
				const n = (offset as Record<string, unknown>)[key];
				if (n === undefined) throw new SourceMapError(`bad json: missing field \`${key}\``);
				if (!isU32(n)) throw badType(n, "u32");
			}
			optionalString(section as Record<string, unknown>, "url");
			const inner = (section as { map?: unknown }).map;
			if (inner !== undefined && inner !== null) checkRaw(inner);
		}
	}
	return map;
}

/**
 * Metro's and Hermes's own fields, as serde reads them: `x_facebook_offsets`
 * (`Option<Vec<Option<u32>>>`), `x_metro_module_paths` (`Option<Vec<String>>`)
 * and `x_facebook_sources`, each source's list of scope maps, each its
 * `names` and `mappings`.
 */
function checkFacebook(map: Record<string, unknown>) {
	const offsets = map.x_facebook_offsets;
	if (offsets !== undefined && offsets !== null) {
		if (!Array.isArray(offsets)) throw badType(offsets, "a sequence");
		for (const item of offsets) if (item !== null && !isU32(item)) throw badType(item, "u32");
	}
	const paths = map.x_metro_module_paths;
	if (paths !== undefined && paths !== null) {
		if (!Array.isArray(paths)) throw badType(paths, "a sequence");
		for (const item of paths) if (typeof item !== "string") throw badType(item, "a string");
	}
	const sources = map.x_facebook_sources;
	if (sources === undefined || sources === null) return;
	if (!Array.isArray(sources)) throw badType(sources, "a sequence");
	for (const source of sources) {
		if (source === null) continue;
		if (!Array.isArray(source)) throw badType(source, "a sequence");
		for (const scope of source as unknown[]) {
			if (typeof scope !== "object" || scope === null || Array.isArray(scope)) {
				throw badType(scope, "struct FacebookScopeMapping");
			}
			const { names, mappings } = scope as { names?: unknown; mappings?: unknown };
			if (names === undefined) throw new SourceMapError("bad json: missing field `names`");
			if (!Array.isArray(names)) throw badType(names, "a sequence");
			for (const name of names) if (typeof name !== "string") throw badType(name, "a string");
			if (mappings === undefined) throw new SourceMapError("bad json: missing field `mappings`");
			if (typeof mappings !== "string") throw badType(mappings, "a string");
		}
	}
}

/**
 * `strip_junk_header`: a first line of `)`, `]`, `}` and `'`, which some
 * servers put before JSON, skipped; a `\r` there must be followed by `\n`.
 */
function stripJunkHeader(text: string): string {
	if (text.length === 0 || !")]}'".includes(text[0] as string)) return text;
	let needNewline = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i] as string;
		if (needNewline && c !== "\n") throw new SourceMapError("expected newline");
		if (")]}'".includes(c)) continue;
		if (c === "\r") needNewline = true;
		else if (c === "\n") return text.slice(i);
	}
	return "";
}

// ---------------------------------------------------------------------------
// Decoding.

/** A map's text decoded: `decode_slice`, an index map flattened. */
export function decodeSourceMap(text: string): DecodedMap {
	return decodeChecked(parseSourceMap(text));
}

/** A map's text read as serde reads `RawSourceMap`, before it is decoded. */
export function parseSourceMap(text: string): Record<string, unknown> {
	let raw: unknown;
	try {
		raw = JSON.parse(stripJunkHeader(text));
	} catch (error) {
		if (error instanceof SourceMapError) throw error;
		throw new SourceMapError(`bad json: ${(error as Error).message}`);
	}
	return checkRaw(raw);
}

/** A map read by `parseSourceMap` decoded: an index map flattened. */
export function decodeChecked(raw: Record<string, unknown>): DecodedMap {
	return raw.sections !== undefined && raw.sections !== null ? flatten(raw) : decodeRegular(raw);
}

function namesOf(raw: Record<string, unknown>): string[] {
	const names = Array.isArray(raw.names) ? (raw.names as unknown[]) : [];
	// serde_json's: a string, a number as JSON writes it, and anything else empty.
	return names.map((name) =>
		typeof name === "string" ? name : typeof name === "number" ? JSON.stringify(name) : "",
	);
}

/** `prefix_source`: a source not already absolute put under `sourceRoot`. */
function prefixed(root: string | undefined, source: string): string {
	if (root === undefined || root === "") return source;
	const base = root.endsWith("/") ? root.slice(0, -1) : root;
	const absolute =
		source !== "" &&
		(source.startsWith("/") || source.startsWith("http:") || source.startsWith("https:"));
	return absolute ? source : `${base}/${source}`;
}

class Columns {
	count = 0;
	dstLine: Uint32Array;
	dstCol: Uint32Array;
	srcLine: Uint32Array;
	srcCol: Uint32Array;
	srcId: Uint32Array;
	nameId: Uint32Array;

	/** Room for `size` tokens, so a large map's columns are allocated once. */
	constructor(size = 1024) {
		const room = Math.max(16, size);
		this.dstLine = new Uint32Array(room);
		this.dstCol = new Uint32Array(room);
		this.srcLine = new Uint32Array(room);
		this.srcCol = new Uint32Array(room);
		this.srcId = new Uint32Array(room);
		this.nameId = new Uint32Array(room);
	}

	push(
		dstLine: number,
		dstCol: number,
		srcLine: number,
		srcCol: number,
		srcId: number,
		nameId: number,
	) {
		if (this.count === this.dstLine.length) this.grow();
		const i = this.count++;
		this.dstLine[i] = dstLine;
		this.dstCol[i] = dstCol;
		this.srcLine[i] = srcLine;
		this.srcCol[i] = srcCol;
		this.srcId[i] = srcId;
		this.nameId[i] = nameId;
	}

	private grow() {
		const size = this.dstLine.length * 2;
		const bigger = (from: Uint32Array) => {
			const to = new Uint32Array(size);
			to.set(from);
			return to;
		};
		this.dstLine = bigger(this.dstLine);
		this.dstCol = bigger(this.dstCol);
		this.srcLine = bigger(this.srcLine);
		this.srcCol = bigger(this.srcCol);
		this.srcId = bigger(this.srcId);
		this.nameId = bigger(this.nameId);
	}

	/**
	 * Sorted by minified position, as `SourceMap::new` sorts them; tokens at
	 * the same position keep their order.
	 */
	sorted(): Omit<DecodedMap, "names" | "sources" | "sourcesContent"> {
		const n = this.count;
		const cut = (a: Uint32Array) => a.subarray(0, n);
		let inOrder = true;
		for (let i = 1; i < n && inOrder; i++) {
			const line = this.dstLine[i] as number;
			const previous = this.dstLine[i - 1] as number;
			inOrder =
				line > previous ||
				(line === previous && (this.dstCol[i] as number) >= (this.dstCol[i - 1] as number));
		}
		if (inOrder) {
			return {
				count: n,
				dstLine: cut(this.dstLine),
				dstCol: cut(this.dstCol),
				srcLine: cut(this.srcLine),
				srcCol: cut(this.srcCol),
				srcId: cut(this.srcId),
				nameId: cut(this.nameId),
			};
		}
		const line = this.dstLine;
		const col = this.dstCol;
		const order = Array.from({ length: n }, (_, i) => i).sort(
			(a, b) =>
				(line[a] as number) - (line[b] as number) ||
				(col[a] as number) - (col[b] as number) ||
				a - b,
		);
		const pick = (a: Uint32Array) => Uint32Array.from(order, (i) => a[i] as number);
		return {
			count: n,
			dstLine: pick(this.dstLine),
			dstCol: pick(this.dstCol),
			srcLine: pick(this.srcLine),
			srcCol: pick(this.srcCol),
			srcId: pick(this.srcId),
			nameId: pick(this.nameId),
		};
	}
}

/** `decode_regular`. */
export function decodeRegular(raw: Record<string, unknown>): DecodedMap {
	const names = namesOf(raw);
	const rawSources = (raw.sources as (string | null)[] | undefined) ?? [];
	const mappings = (raw.mappings as string | undefined) ?? "";
	const rangeMappings = ((raw.rangeMappings as string | undefined) ?? "").split(";");
	// At most one token a segment: `,` and `;` counted, as rust-sourcemap sizes its vector.
	let separators = 0;
	for (let i = 0; i < mappings.length; i++) {
		const c = mappings.charCodeAt(i);
		if (c === 44 || c === 59) separators++;
	}
	const columns = new Columns(separators + 10);
	const nums: number[] = [];

	let runningSrcId = 0;
	let runningSrcLine = 0;
	let runningSrcCol = 0;
	let runningNameId = 0;
	let dstLine = 0;
	let lineStart = 0;
	while (lineStart <= mappings.length) {
		let lineEnd = mappings.indexOf(";", lineStart);
		if (lineEnd === -1) lineEnd = mappings.length;
		if (lineEnd > lineStart) {
			const rmi = rangeMappings[dstLine] ?? "";
			if (!RANGE_CHARS.test(rmi)) {
				const bad = Array.from(rmi).find((c) => !RANGE_CHARS.test(c)) as string;
				throw new SourceMapError(`invalid base64 character: ${bad}`);
			}
			let dstCol = 0;
			let segStart = lineStart;
			while (segStart <= lineEnd) {
				let segEnd = mappings.indexOf(",", segStart);
				if (segEnd === -1 || segEnd > lineEnd) segEnd = lineEnd;
				if (segEnd > segStart) {
					const n = vlqSegment(mappings, segStart, segEnd, nums);
					if (n !== 1 && n !== 4 && n !== 5) {
						throw new SourceMapError(`got ${n} segments, expected 4 or 5`);
					}
					dstCol = u32(dstCol + (nums[0] as number));
					let srcId = NONE;
					let srcLine = NONE;
					let srcCol = NONE;
					let nameId = NONE;
					if (n > 1) {
						runningSrcId = u32(runningSrcId + (nums[1] as number));
						if (runningSrcId >= rawSources.length) {
							throw new SourceMapError(`bad reference to source #${runningSrcId}`);
						}
						runningSrcLine = u32(runningSrcLine + (nums[2] as number));
						runningSrcCol = u32(runningSrcCol + (nums[3] as number));
						srcId = runningSrcId;
						srcLine = runningSrcLine;
						srcCol = runningSrcCol;
						if (n > 4) {
							runningNameId = u32(runningNameId + (nums[4] as number));
							if (runningNameId >= names.length) {
								throw new SourceMapError(`bad reference to name #${runningNameId}`);
							}
							nameId = runningNameId;
						}
					}
					columns.push(dstLine, dstCol, srcLine, srcCol, srcId, nameId);
				}
				segStart = segEnd + 1;
			}
		}
		dstLine++;
		lineStart = lineEnd + 1;
	}

	const root = raw.sourceRoot as string | undefined;
	const sources = rawSources.map((source) => prefixed(root, source ?? ""));
	const content = (raw.sourcesContent as (string | null)[] | undefined) ?? [];
	return {
		...columns.sorted(),
		names,
		sources,
		sourcesContent: sources.map((_, i) => content[i] ?? null),
	};
}

/** `SourceMapIndex::flatten`: each section's map, its tokens moved by its offset. */
function flatten(raw: Record<string, unknown>): DecodedMap {
	const sections = (raw.sections as RawSection[])
		.map((section, i) => ({ section, i }))
		.sort(
			(a, b) =>
				a.section.offset.line - b.section.offset.line ||
				a.section.offset.column - b.section.offset.column ||
				a.i - b.i,
		)
		.map(({ section }) => section);
	const sources: string[] = [];
	const sourceIds = new Map<string, number>();
	const contents: (string | null)[] = [];
	const names: string[] = [];
	const nameIds = new Map<string, number>();
	const columns = new Columns();
	for (const section of sections) {
		if (!section.map) {
			throw new SourceMapError(
				`cannot flatten the indexed sourcemap: Section has an unresolved sourcemap: ${section.url ?? "<unknown url>"}`,
			);
		}
		const map = decodeChecked(section.map);
		const srcIds = map.sources.map((source, i) => {
			let id = sourceIds.get(source);
			if (id === undefined) {
				id = sources.length;
				sourceIds.set(source, id);
				sources.push(source);
				contents.push(null);
			}
			const content = map.sourcesContent[i];
			if (content !== null && content !== undefined) contents[id] = content;
			return id;
		});
		const ids = map.names.map((name) => {
			let id = nameIds.get(name);
			if (id === undefined) {
				id = names.length;
				nameIds.set(name, id);
				names.push(name);
			}
			return id;
		});
		const { line: offLine, column: offCol } = section.offset;
		for (let i = 0; i < map.count; i++) {
			const line = map.dstLine[i] as number;
			const srcId = map.srcId[i] as number;
			const nameId = map.nameId[i] as number;
			columns.push(
				u32(line + offLine),
				line === 0 ? u32((map.dstCol[i] as number) + offCol) : (map.dstCol[i] as number),
				map.srcLine[i] as number,
				map.srcCol[i] as number,
				srcId === NONE ? NONE : (srcIds[srcId] ?? NONE),
				nameId === NONE ? NONE : (ids[nameId] ?? NONE),
			);
		}
	}
	return { ...columns.sorted(), names, sources, sourcesContent: contents };
}

// ---------------------------------------------------------------------------
// Lookups.

/**
 * The token at or before a minified position, the first of those at it:
 * `lookup_token`'s greatest lower bound, which may lie on an earlier line.
 * -1 for none.
 */
export function lookupToken(map: DecodedMap, line: number, col: number): number {
	let lo = 0;
	let hi = map.count;
	// The first token after the position.
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const l = map.dstLine[mid] as number;
		if (l < line || (l === line && (map.dstCol[mid] as number) <= col)) lo = mid + 1;
		else hi = mid;
	}
	let idx = lo - 1;
	if (idx < 0) return -1;
	if (map.dstLine[idx] === line && map.dstCol[idx] === col) {
		while (idx > 0 && map.dstLine[idx - 1] === line && map.dstCol[idx - 1] === col) idx--;
	}
	return idx;
}

/** Whether two tokens are equal as rust-sourcemap compares them: every field. */
export function sameToken(map: DecodedMap, a: number, b: number): boolean {
	return (
		map.dstLine[a] === map.dstLine[b] &&
		map.dstCol[a] === map.dstCol[b] &&
		map.srcLine[a] === map.srcLine[b] &&
		map.srcCol[a] === map.srcCol[b] &&
		map.srcId[a] === map.srcId[b] &&
		map.nameId[a] === map.nameId[b]
	);
}

/** A token's name, or none. */
export function tokenName(map: DecodedMap, token: number): string | undefined {
	const id = map.nameId[token] as number;
	return id === NONE ? undefined : map.names[id];
}
