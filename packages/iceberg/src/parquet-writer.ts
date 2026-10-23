/**
 * Parquet, written as it streams: nullable columns of strings, 64-bit
 * integers, doubles, booleans, UTC timestamps, days and decimal(38, 10)s,
 * each row group written out
 * as it fills, compressed with any codec PostHog's batch exports offer.
 * PostHog writes its exports' Parquet with pyarrow (`ParquetStreamTransformer`,
 * products/batch_exports/backend/temporal/pipeline/transformer.py at
 * `6e7cc9f`, MIT); this writes the file as pyarrow 25 lays out its own, and
 * pyarrow and DuckDB read it back (parquet-writer.test.ts).
 *
 * - Every column is OPTIONAL and top-level: a page's definition levels say
 *   which rows are null, RLE/bit-packed at bit width 1 behind their 4-byte
 *   length, as data page v1 has them; there are no repetition levels.
 * - Values are PLAIN, or dictionary-encoded where that pays. pyarrow
 *   dictionary-encodes every column but PostHog's four JSON ones, and falls
 *   back to PLAIN once a chunk's dictionary passes 1 MiB. Here a chunk keeps
 *   its dictionary only if its first page with values is smaller for it, so
 *   a column of ids, JSON or times is PLAIN from its start without being
 *   named; past 1 MiB it falls back as pyarrow's does. Booleans are always
 *   PLAIN, a bit each.
 * - A page holds `pageRows` rows (20,000) or about `pageBytes` of PLAIN
 *   values (1 MiB), whichever fills first: Arrow's and parquet-mr's limits.
 * - A row group holds `rowGroupRows` rows (100,000) or about `rowGroupBytes`
 *   of pages (16 MiB), whichever fills first. It is held until it is written,
 *   its pages compressed as each fills, and written out it is in memory twice
 *   for a moment: the byte limit is what keeps that inside a Worker's 128 MB.
 * - Each column chunk has statistics: its null count; and its min and max,
 *   as `min_value` and `max_value` and, for the types that sort signed, the
 *   deprecated `min` and `max` too, as Arrow writes them. A string's are by
 *   its UTF-8 bytes, and left out if either is over 4 KiB (Arrow's limit). A
 *   double's leave out NaN, and write a zero as -0 for the min and +0 for the
 *   max, as parquet.thrift asks. No page statistics, page index or bloom
 *   filters: Arrow writes none of the last two by default either.
 * - The codecs are parquet.thrift's: UNCOMPRESSED; GZIP, BROTLI and ZSTD by
 *   node:zlib, at pyarrow's default levels; SNAPPY, raw Snappy blocks, by
 *   `snappy.ts`; and LZ4_RAW, which pyarrow writes for "lz4", by `lz4.ts`.
 */

import * as zlib from "node:zlib";
import { lz4Compress } from "./lz4.ts";
import { snappyCompress } from "./snappy.ts";
import { BINARY, Compact, I32, STRUCT } from "./thrift.ts";

/**
 * A column's type. `date` is a day, INT32 annotated DATE; `decimal` is
 * decimal(38, 10), the decimals SQL's revenue views compute in (`DECIMAL` in
 * `@plovent/query`), a 16-byte FIXED_LEN_BYTE_ARRAY annotated DECIMAL, as
 * pyarrow writes a `decimal128(38, 10)` and Iceberg stores a `decimal(38, 10)`.
 */
export type ParquetType =
	| "string"
	| "int64"
	| "double"
	| "bool"
	| "timestamp_us"
	| "date"
	| "decimal";

/** `decimal`'s precision and scale: Iceberg's and pyarrow's decimal(38, 10). */
export const DECIMAL_PRECISION = 38;
export const DECIMAL_SCALE = 10;

/** A column of a Parquet file: every one OPTIONAL, so any value may be null. */
export interface ParquetColumn {
	name: string;
	type: ParquetType;
	/**
	 * Its Iceberg field id, written into the schema as `field_id`: how an
	 * Iceberg reader matches a data file's columns to its table's.
	 */
	fieldId?: number;
}

export type ParquetCodec = "uncompressed" | "gzip" | "brotli" | "zstd" | "snappy" | "lz4";

export interface ParquetWriterOptions {
	/** Every page's codec: none unless given, as PostHog writes an export that names none. */
	codec?: ParquetCodec;
	/** gzip's, brotli's or zstd's level: pyarrow's default for each otherwise, 9, 8 and 1. */
	level?: number;
	/** Rows a row group holds before it is written: 100,000. */
	rowGroupRows?: number;
	/** Bytes of pages a row group holds before it is written, about: 16 MiB. */
	rowGroupBytes?: number;
	/** Rows a page holds: 20,000. */
	pageRows?: number;
	/** Bytes of PLAIN values a page holds, about: 1 MiB. */
	pageBytes?: number;
	/** Whether to dictionary-encode a column chunk where that pays: unless false. */
	dictionary?: boolean;
	/** The footer's `created_by`: "Plovent". */
	createdBy?: string;
}

const MAGIC = new TextEncoder().encode("PAR1");
const utf8 = new TextEncoder();

// parquet.thrift's enums, the members used here.
const BOOLEAN = 0;
const INT32 = 1;
const INT64 = 2;
const DOUBLE = 5;
const BYTE_ARRAY = 6;
const FIXED_LEN_BYTE_ARRAY = 7;
const OPTIONAL = 1;
const UTF8 = 0;
const CONVERTED_DECIMAL = 5;
const CONVERTED_DATE = 6;
const TIMESTAMP_MICROS = 10;
const DATA_PAGE = 0;
const DICTIONARY_PAGE = 2;
const PLAIN = 0;
const RLE = 3;
const RLE_DICTIONARY = 8;
const CODECS: Record<ParquetCodec, number> = {
	uncompressed: 0,
	snappy: 1,
	gzip: 2,
	brotli: 4,
	zstd: 6,
	lz4: 7,
};

/** A chunk's dictionary, PLAIN, past which its pages are PLAIN too: Arrow's limit. */
const DICTIONARY_BYTES = 1 << 20;
/** A string's min or max longer than this is not written: Arrow's limit. */
const STATISTIC_BYTES = 4096;

/** A value as a column holds it, once taken from a row. */
type Value = string | number | bigint | boolean;

/**
 * A Parquet file, written as rows arrive. `write` takes rows and returns the
 * bytes that are ready — the magic first, then each row group as it fills —
 * and `finish` returns the rest: the last row group and the footer. Their
 * concatenation is the file.
 *
 * A row whose value a column cannot take (an integer column given "abc", a
 * timestamp column a date it cannot read) is refused whole with a TypeError;
 * the rows before it are kept, and anything they completed comes out of the
 * next call. Any other failure, mid-page, leaves no file worth finishing, and
 * every call after it throws.
 */
export class ParquetWriter {
	private readonly columns: Column[];
	private readonly codec: number;
	private readonly rowGroupRows: number;
	private readonly rowGroupBytes: number;
	private readonly createdBy: string;
	private readonly groups: RowGroup[] = [];
	/** Bytes ready to go out, not yet returned, and how many. */
	private pending: Uint8Array[] = [];
	private pendingBytes = 0;
	/** Where the next byte goes in the file. */
	private position = 0;
	private groupRows = 0;
	private rows = 0;
	private finished = false;
	/** What failed part way through a page, if anything did. */
	private failure: { cause: unknown } | undefined;

	constructor(columns: readonly ParquetColumn[], options: ParquetWriterOptions = {}) {
		if (columns.length === 0) throw new Error("parquet: a file needs at least one column");
		const names = new Set(columns.map((c) => c.name));
		if (names.size !== columns.length || names.has("")) {
			throw new Error("parquet: each column needs a name of its own");
		}
		const codec = options.codec ?? "uncompressed";
		const settings: Settings = {
			compress: compressor(codec, options.level),
			pageRows: limit("pageRows", options.pageRows, 20_000),
			pageBytes: limit("pageBytes", options.pageBytes, 1 << 20),
			dictionary: options.dictionary ?? true,
			levels: new Bytes(),
			indices: new Bytes(),
		};
		this.codec = CODECS[codec];
		this.rowGroupRows = limit("rowGroupRows", options.rowGroupRows, 100_000);
		this.rowGroupBytes = limit("rowGroupBytes", options.rowGroupBytes, 16 << 20);
		this.createdBy = options.createdBy ?? "plovent";
		this.columns = columns.map(({ name, type, fieldId }) => {
			const column = columnOf(name, type, settings);
			column.fieldId = fieldId;
			return column;
		});
	}

	/** Bytes returned so far. */
	get bytes(): number {
		return this.position - this.pendingBytes;
	}

	/**
	 * Rows keyed by column name; a missing or null value is null. Returns the
	 * bytes ready to go out — the magic first, then each row group as it
	 * fills — which may be none.
	 */
	write(rows: Iterable<Record<string, unknown>>): Uint8Array {
		this.open();
		const columns = this.columns;
		const values: Array<Value | null> = Array.from(columns, () => null);
		for (const row of rows) {
			// Every value taken before any is kept, so a row refused is refused whole.
			for (let i = 0; i < columns.length; i++) {
				const column = columns[i] as Column;
				const value = row[column.name];
				values[i] = value === null || value === undefined ? null : column.take(value);
			}
			try {
				for (let i = 0; i < columns.length; i++) {
					(columns[i] as Column).add(values[i] as Value | null);
				}
				this.rows++;
				this.groupRows++;
				if (this.groupRows >= this.rowGroupRows || this.buffered() >= this.rowGroupBytes) {
					this.group();
				}
			} catch (error) {
				this.failure = { cause: error };
				throw error;
			}
		}
		return this.drain();
	}

	/** Writes the last row group and the footer, and returns them: the rest of the file. */
	finish(): Uint8Array {
		this.open();
		try {
			if (this.groupRows > 0) this.group();
		} catch (error) {
			this.failure = { cause: error };
			throw error;
		}
		const footer = this.footer();
		const end = new Uint8Array(footer.length + 8);
		end.set(footer);
		new DataView(end.buffer).setUint32(footer.length, footer.length, true);
		end.set(MAGIC, footer.length + 4);
		this.push(end);
		this.finished = true;
		return this.drain();
	}

	private open(): void {
		if (this.failure) throw new Error("parquet: an earlier write failed", this.failure);
		if (this.finished) throw new Error("parquet: the file is finished");
		if (this.position === 0) this.push(MAGIC.slice());
	}

	private push(bytes: Uint8Array): void {
		this.pending.push(bytes);
		this.pendingBytes += bytes.length;
		this.position += bytes.length;
	}

	private drain(): Uint8Array {
		const out = new Uint8Array(this.pendingBytes);
		let at = 0;
		for (const part of this.pending) {
			out.set(part, at);
			at += part.length;
		}
		this.pending = [];
		this.pendingBytes = 0;
		return out;
	}

	private buffered(): number {
		let bytes = 0;
		for (const column of this.columns) bytes += column.buffered;
		return bytes;
	}

	/** The row group so far, its column chunks one after another. */
	private group(): void {
		const start = this.position;
		const chunks = this.columns.map((column) => {
			const chunk = column.chunk(this.position, this.groupRows);
			for (const part of chunk.parts) this.push(part);
			return chunk.meta;
		});
		this.groups.push({
			rows: this.groupRows,
			start,
			bytes: this.position - start,
			size: chunks.reduce((n, c) => n + c.size, 0),
			chunks,
		});
		this.groupRows = 0;
	}

	private footer(): Uint8Array {
		const columns = this.columns;
		return (
			new Compact()
				.i32(1, 2)
				.list(2, STRUCT, [undefined, ...columns], (w, column) =>
					w.element((e) => {
						if (column === undefined) e.binary(4, "schema").i32(5, columns.length);
						else column.schema(e);
					}),
				)
				.i64(3, this.rows)
				.list(4, STRUCT, this.groups, (w, group) =>
					w.element((g) =>
						g
							.list(1, STRUCT, group.chunks, (l, chunk) =>
								// The deprecated file_offset is 0: there is no ColumnMetaData
								// outside the footer for it to point to.
								l.element((c) => c.i64(2, 0).struct(3, (m) => metadata(m, chunk, this.codec))),
							)
							.i64(2, group.size)
							.i64(3, group.rows)
							.i64(5, group.start)
							.i64(6, group.bytes),
					),
				)
				.binary(6, this.createdBy)
				// Each column's min and max are in its type's order. Without this,
				// parquet.thrift leaves their meaning undefined.
				.list(7, STRUCT, columns, (w) => w.element((o) => o.struct(1, () => {})))
				.stop()
				.bytes()
		);
	}
}

interface Settings {
	compress: (body: Uint8Array) => Uint8Array;
	pageRows: number;
	pageBytes: number;
	dictionary: boolean;
	/** Scratch, for encoding a page's levels and its dictionary indices. */
	levels: Bytes;
	indices: Bytes;
}

interface RowGroup {
	rows: number;
	start: number;
	/** Its bytes in the file, and their size uncompressed with page headers. */
	bytes: number;
	size: number;
	chunks: ChunkMeta[];
}

/** What the footer says of a column chunk. */
interface ChunkMeta {
	physical: number;
	name: string;
	values: number;
	size: number;
	bytes: number;
	dataPage: number;
	dictionaryPage: number | undefined;
	nulls: number;
	signed: boolean;
	range: [min: Uint8Array, max: Uint8Array] | undefined;
	/** Data pages by encoding. */
	plainPages: number;
	dictionaryPages: number;
}

function metadata(m: Compact, chunk: ChunkMeta, codec: number): void {
	const dictionary = chunk.dictionaryPage;
	const pages: Array<[type: number, encoding: number, count: number]> = [];
	if (dictionary !== undefined) pages.push([DICTIONARY_PAGE, PLAIN, 1]);
	if (chunk.dictionaryPages > 0) pages.push([DATA_PAGE, RLE_DICTIONARY, chunk.dictionaryPages]);
	if (chunk.plainPages > 0) pages.push([DATA_PAGE, PLAIN, chunk.plainPages]);
	m.i32(1, chunk.physical)
		.list(2, I32, dictionary === undefined ? [PLAIN, RLE] : [PLAIN, RLE, RLE_DICTIONARY], (l, e) =>
			l.elementI32(e),
		)
		.list(3, BINARY, [chunk.name], (l, p) => l.elementBinary(p))
		.i32(4, codec)
		.i64(5, chunk.values)
		.i64(6, chunk.size)
		.i64(7, chunk.bytes)
		.i64(9, chunk.dataPage);
	if (dictionary !== undefined) m.i64(11, dictionary);
	m.struct(12, (s) => {
		const range = chunk.range;
		if (range && chunk.signed) s.binary(1, range[1]).binary(2, range[0]);
		s.i64(3, chunk.nulls);
		if (range) s.binary(5, range[1]).binary(6, range[0]).bool(7, true).bool(8, true);
	});
	// Page encoding stats: what tells a reader every data page is dictionary
	// encoded, and so that the dictionary alone can rule a row group out.
	m.list(13, STRUCT, pages, (l, [type, encoding, count]) =>
		l.element((e) => e.i32(1, type).i32(2, encoding).i32(3, count)),
	);
}

/**
 * A column, writing its chunk of the row group: the open page's definition
 * levels and PLAIN values, and its dictionary indices while the chunk has a
 * dictionary; the pages done, compressed, with their headers; and the
 * chunk's statistics.
 */
abstract class Column {
	abstract readonly physical: number;
	/** Whether the type sorts signed, so the deprecated min and max are written too. */
	readonly signed: boolean = true;
	readonly name: string;
	/** Its Iceberg field id, where it has one. */
	fieldId: number | undefined;
	protected readonly settings: Settings;

	// The open page. `count` is its values: its rows less its nulls.
	private levels = new Uint8Array(1024);
	private rows = 0;
	protected count = 0;
	protected readonly plain = new Bytes();
	private indices = new Uint32Array(1024);

	// The chunk. Its dictionary, while it has one: each value's index by its
	// key, and the values, PLAIN, as its dictionary page holds them.
	private dictionary: Map<unknown, number> | undefined;
	private readonly entries = new Bytes();
	/** The entries pages have used, and their bytes: what a fallback keeps. */
	private entryCount = 0;
	private entryBytes = 0;
	/** Whether a page has kept the dictionary: after that, only its size is checked. */
	private decided = false;
	private pages: Uint8Array[] = [];
	private pageBytes = 0;
	private pageSize = 0;
	private plainPages = 0;
	private dictionaryPages = 0;
	private nulls = 0;

	constructor(name: string, settings: Settings) {
		this.name = name;
		this.settings = settings;
		this.dictionary = this.dictionaryKind() ? new Map() : undefined;
	}

	/** A value from a row, as this column holds it; a TypeError if it holds no such thing. */
	abstract take(value: unknown): Value;
	/** The value onto the open page's PLAIN values, and into the chunk's statistics. */
	protected abstract append(value: Value): void;
	/** The chunk's min and max, PLAIN, if it has them; and forgets them. */
	protected abstract range(): [min: Uint8Array, max: Uint8Array] | undefined;
	/** The column's SchemaElement. */
	abstract schema(e: Compact): void;

	/** Its field id, field 9 of its SchemaElement, written between field 6 and field 10 as Thrift's ids ascend. */
	protected id(e: Compact): Compact {
		return this.fieldId === undefined ? e : e.i32(9, this.fieldId);
	}

	/** Whether the column can be dictionary-encoded at all. */
	protected dictionaryKind(): boolean {
		return this.settings.dictionary;
	}

	/** The value's key in the dictionary: two values with one key are one entry. */
	protected key(value: Value): unknown {
		return value;
	}

	/**
	 * The chunk's bytes so far, about: its pages, the open page's values, and
	 * its dictionary once a page has kept it. Until then the dictionary is the
	 * open page's values over again, not bytes the file will hold.
	 */
	get buffered(): number {
		const dictionary = this.decided ? this.entries.length : 0;
		return this.pageBytes + this.plain.length + dictionary + (this.rows >> 3);
	}

	add(value: Value | null): void {
		if (this.rows === this.levels.length) this.levels = grown(this.levels);
		if (value === null) {
			this.levels[this.rows++] = 0;
			this.nulls++;
		} else {
			this.levels[this.rows++] = 1;
			const at = this.plain.length;
			this.append(value);
			if (this.dictionary !== undefined) {
				const key = this.key(value);
				let index = this.dictionary.get(key);
				if (index === undefined) {
					index = this.dictionary.size;
					this.dictionary.set(key, index);
					this.entries.append(this.plain.buffer, at, this.plain.length);
				}
				if (this.count === this.indices.length) this.indices = grown(this.indices);
				this.indices[this.count] = index;
			}
			this.count++;
		}
		if (this.rows >= this.settings.pageRows || this.plain.length >= this.settings.pageBytes) {
			this.page();
		}
	}

	/** The open page, done: encoded, compressed, and kept with its header. */
	private page(): void {
		if (this.rows === 0) return;
		const { levels, indices } = this.settings;
		let encoding = PLAIN;
		let values = this.plain.bytes();
		if (this.dictionary !== undefined && (this.count > 0 || this.decided)) {
			const width = Math.max(1, 32 - Math.clz32(this.dictionary.size - 1));
			indices.clear();
			indices.byte(width);
			hybrid(this.indices, this.count, width, indices);
			if (
				this.entries.length <= DICTIONARY_BYTES &&
				(this.decided || this.entries.length + indices.length < values.length)
			) {
				encoding = RLE_DICTIONARY;
				values = indices.bytes();
				this.decided = true;
				this.entryCount = this.dictionary.size;
				this.entryBytes = this.entries.length;
			} else {
				// PLAIN for the rest of the chunk, without this page's entries.
				this.dictionary = undefined;
				this.entries.length = this.entryBytes;
			}
		}
		levels.clear();
		hybrid(this.levels, this.rows, 1, levels);
		const size = 4 + levels.length + values.length;
		const body = new Uint8Array(size);
		new DataView(body.buffer).setUint32(0, levels.length, true);
		body.set(levels.bytes(), 4);
		body.set(values, 4 + levels.length);
		const compressed = this.settings.compress(body);
		const header = new Compact()
			.i32(1, DATA_PAGE)
			.i32(2, size)
			.i32(3, compressed.length)
			.struct(5, (h) => h.i32(1, this.rows).i32(2, encoding).i32(3, RLE).i32(4, RLE))
			.stop()
			.bytes();
		this.pages.push(header, compressed);
		this.pageBytes += header.length + compressed.length;
		this.pageSize += header.length + size;
		if (encoding === PLAIN) this.plainPages++;
		else this.dictionaryPages++;
		this.rows = 0;
		this.count = 0;
		this.plain.clear();
	}

	/** The chunk, done, at `start` in the file: its bytes in order, and what the footer says of it. */
	chunk(start: number, values: number): { parts: Uint8Array[]; meta: ChunkMeta } {
		this.page();
		const parts: Uint8Array[] = [];
		let bytes = this.pageBytes;
		let size = this.pageSize;
		if (this.entryCount > 0) {
			const body = this.entries.bytes();
			let compressed = this.settings.compress(body);
			if (compressed === body) compressed = body.slice();
			const header = new Compact()
				.i32(1, DICTIONARY_PAGE)
				.i32(2, body.length)
				.i32(3, compressed.length)
				.struct(7, (h) => h.i32(1, this.entryCount).i32(2, PLAIN))
				.stop()
				.bytes();
			parts.push(header, compressed);
			bytes += header.length + compressed.length;
			size += header.length + body.length;
		}
		for (const page of this.pages) parts.push(page);
		const meta: ChunkMeta = {
			physical: this.physical,
			name: this.name,
			values,
			size,
			bytes,
			dataPage: start + bytes - this.pageBytes,
			dictionaryPage: this.entryCount > 0 ? start : undefined,
			nulls: this.nulls,
			signed: this.signed,
			range: this.range(),
			plainPages: this.plainPages,
			dictionaryPages: this.dictionaryPages,
		};
		this.dictionary = this.dictionaryKind() ? new Map() : undefined;
		this.entries.clear();
		this.entryCount = 0;
		this.entryBytes = 0;
		this.decided = false;
		this.pages = [];
		this.pageBytes = 0;
		this.pageSize = 0;
		this.plainPages = 0;
		this.dictionaryPages = 0;
		this.nulls = 0;
		return { parts, meta };
	}

	protected refuse(holds: string, value: unknown): TypeError {
		const shown =
			typeof value === "string"
				? `the string ${JSON.stringify(value.length > 64 ? `${value.slice(0, 64)}…` : value)}`
				: typeof value === "object"
					? "an object"
					: `the ${typeof value} ${String(value)}`;
		return new TypeError(`parquet: column "${this.name}" holds ${holds}, and ${shown} is not one`);
	}
}

/**
 * UTF-8 text: BYTE_ARRAY, annotated STRING (and UTF8, its converted type).
 * Text is written as it is, and any other value as its JSON text — a JSON
 * column's object, say — but a bigint, which JSON has no form for, as its
 * digits. A lone surrogate is written as U+FFFD, as TextEncoder writes it.
 */
class StringColumn extends Column {
	readonly physical = BYTE_ARRAY;
	override readonly signed = false;
	/**
	 * The min and max so far, their first 4 KiB and a byte: one that long is
	 * too long to write, and a value that agrees with all of it is as well, so
	 * no comparison it cannot settle changes whether the chunk has a range.
	 */
	private min: Uint8Array | undefined;
	private max: Uint8Array | undefined;

	take(value: unknown): string {
		if (typeof value === "string") return value;
		if (typeof value === "bigint") return String(value);
		const json: unknown = JSON.stringify(value);
		if (typeof json !== "string") throw this.refuse("text", value);
		return json;
	}

	protected append(value: Value): void {
		const text = value as string;
		const plain = this.plain;
		plain.reserve(4 + text.length * 3);
		const at = plain.length + 4;
		const { written } = utf8.encodeInto(text, plain.buffer.subarray(at));
		plain.view.setUint32(at - 4, written, true);
		plain.length = at + written;
		const end = at + Math.min(written, STATISTIC_BYTES + 1);
		if (this.min === undefined || compare(plain.buffer, at, end, this.min) < 0) {
			this.min = plain.buffer.slice(at, end);
		}
		if (this.max === undefined || compare(plain.buffer, at, end, this.max) > 0) {
			this.max = plain.buffer.slice(at, end);
		}
	}

	protected range(): [Uint8Array, Uint8Array] | undefined {
		const { min, max } = this;
		this.min = undefined;
		this.max = undefined;
		if (min === undefined || max === undefined) return undefined;
		return Math.max(min.length, max.length) > STATISTIC_BYTES ? undefined : [min, max];
	}

	schema(e: Compact): void {
		this.id(e.i32(1, BYTE_ARRAY).i32(3, OPTIONAL).binary(4, this.name).i32(6, UTF8))
			// LogicalType is a union: STRING, field 1, an empty struct.
			.struct(10, (l) => l.struct(1, () => {}));
	}
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/**
 * 64-bit integers: INT64. A value is a number that is an integer, a bigint,
 * or a string of decimal digits; each kept as a number while it is a safe
 * integer, a bigint past that, so that one value is one dictionary key.
 */
class Int64Column extends Column {
	readonly physical = INT64;
	protected holds = "64-bit integers";
	private min: number | bigint | undefined;
	private max: number | bigint | undefined;

	take(value: unknown): number | bigint {
		if (typeof value === "number" && Number.isSafeInteger(value)) return value + 0;
		const big =
			typeof value === "bigint"
				? value
				: typeof value === "number" && Number.isInteger(value)
					? BigInt(value)
					: typeof value === "string" && /^[+-]?\d+$/.test(value)
						? BigInt(value)
						: undefined;
		if (big === undefined) throw this.refuse(this.holds, value);
		return this.int64(big, value);
	}

	/** A bigint as a value of the column, if INT64 holds it. */
	protected int64(big: bigint, value: unknown): number | bigint {
		if (big < INT64_MIN || big > INT64_MAX) throw this.refuse(this.holds, value);
		return big >= -Number.MAX_SAFE_INTEGER && big <= Number.MAX_SAFE_INTEGER ? Number(big) : big;
	}

	protected append(value: Value): void {
		const v = value as number | bigint;
		this.plain.reserve(8);
		int64Into(this.plain.view, this.plain.length, v);
		this.plain.length += 8;
		if (this.min === undefined || v < this.min) this.min = v;
		if (this.max === undefined || v > this.max) this.max = v;
	}

	protected range(): [Uint8Array, Uint8Array] | undefined {
		const { min, max } = this;
		this.min = undefined;
		this.max = undefined;
		if (min === undefined || max === undefined) return undefined;
		const bytes = new Uint8Array(16);
		const view = new DataView(bytes.buffer);
		int64Into(view, 0, min);
		int64Into(view, 8, max);
		return [bytes.subarray(0, 8), bytes.subarray(8)];
	}

	schema(e: Compact): void {
		this.id(e.i32(1, INT64).i32(3, OPTIONAL).binary(4, this.name));
	}
}

/**
 * UTC times to the microsecond: INT64, annotated TIMESTAMP(isAdjustedToUTC,
 * MICROS) (and TIMESTAMP_MICROS, its converted type), which pyarrow reads as
 * `timestamp[us, tz=UTC]`. A value is milliseconds since the epoch, as a
 * number (a fraction kept to the microsecond) or a bigint; a Date; or an ISO
 * 8601 string, its fraction of a second kept to the microsecond and cut
 * there. A string without an offset is UTC, as ClickHouse and Python write
 * PostHog's times.
 */
class TimestampColumn extends Int64Column {
	protected override holds = "timestamps";

	override take(value: unknown): number | bigint {
		if (typeof value === "number" && Number.isFinite(value)) return this.millis(value, value);
		if (typeof value === "bigint") return this.int64(value * 1000n, value);
		if (value instanceof Date && !Number.isNaN(value.getTime())) {
			return this.millis(value.getTime(), value);
		}
		if (typeof value === "string") {
			const micros = isoMicros(value);
			if (micros !== undefined) return this.int64(micros, value);
		}
		throw this.refuse(this.holds, value);
	}

	private millis(ms: number, value: unknown): number | bigint {
		const micros = Number.isInteger(ms) ? ms * 1000 : Math.round(ms * 1000);
		if (Number.isSafeInteger(micros)) return micros + 0;
		return this.int64(Number.isInteger(ms) ? BigInt(ms) * 1000n : BigInt(micros), value);
	}

	override schema(e: Compact): void {
		this.id(e.i32(1, INT64).i32(3, OPTIONAL).binary(4, this.name).i32(6, TIMESTAMP_MICROS))
			// LogicalType's TIMESTAMP, field 8: adjusted to UTC; its unit a union,
			// MICROS being field 2, an empty struct.
			.struct(10, (l) =>
				l.struct(8, (t) => t.bool(1, true).struct(2, (u) => u.struct(2, () => {}))),
			);
	}
}

/** Doubles: DOUBLE. A value is a number, a bigint, or a string of one. */
class DoubleColumn extends Column {
	readonly physical = DOUBLE;
	private min: number | undefined;
	private max: number | undefined;

	take(value: unknown): number {
		if (typeof value === "number") return value;
		if (typeof value === "bigint") return Number(value);
		if (typeof value === "string" && value.trim() !== "") {
			const n = Number(value);
			if (!Number.isNaN(n) || value.trim() === "NaN") return n;
		}
		throw this.refuse("doubles", value);
	}

	/** -0 apart from 0, which a Map's keys are not. */
	protected override key(value: Value): unknown {
		return Object.is(value, -0) ? "-0" : value;
	}

	protected append(value: Value): void {
		const v = value as number;
		this.plain.reserve(8);
		this.plain.view.setFloat64(this.plain.length, v, true);
		this.plain.length += 8;
		if (Number.isNaN(v)) return;
		if (this.min === undefined || v < this.min) this.min = v;
		if (this.max === undefined || v > this.max) this.max = v;
	}

	protected range(): [Uint8Array, Uint8Array] | undefined {
		const { min, max } = this;
		this.min = undefined;
		this.max = undefined;
		if (min === undefined || max === undefined) return undefined;
		const bytes = new Uint8Array(16);
		const view = new DataView(bytes.buffer);
		view.setFloat64(0, min === 0 ? -0 : min, true);
		view.setFloat64(8, max === 0 ? 0 : max, true);
		return [bytes.subarray(0, 8), bytes.subarray(8)];
	}

	schema(e: Compact): void {
		this.id(e.i32(1, DOUBLE).i32(3, OPTIONAL).binary(4, this.name));
	}
}

/**
 * Booleans: BOOLEAN, PLAIN, a bit each — smaller than any dictionary's
 * indices could be. A value is a boolean, 0 or 1, or "true" or "false".
 */
class BoolColumn extends Column {
	readonly physical = BOOLEAN;
	private seen = 0;

	take(value: unknown): boolean {
		if (typeof value === "boolean") return value;
		if (value === 0 || value === 1 || value === "true" || value === "false") {
			return value === 1 || value === "true";
		}
		throw this.refuse("booleans", value);
	}

	protected override dictionaryKind(): boolean {
		return false;
	}

	protected append(value: Value): void {
		const bit = this.count & 7;
		if (bit === 0) this.plain.byte(0);
		if (value === true) {
			const buffer = this.plain.buffer;
			buffer[this.plain.length - 1] = (buffer[this.plain.length - 1] as number) | (1 << bit);
		}
		this.seen |= value === true ? 2 : 1;
	}

	protected range(): [Uint8Array, Uint8Array] | undefined {
		const seen = this.seen;
		this.seen = 0;
		if (seen === 0) return undefined;
		return [Uint8Array.of(seen & 1 ? 0 : 1), Uint8Array.of(seen & 2 ? 1 : 0)];
	}

	schema(e: Compact): void {
		this.id(e.i32(1, BOOLEAN).i32(3, OPTIONAL).binary(4, this.name));
	}
}

const DATE_MIN = -(2 ** 31);
const DATE_MAX = 2 ** 31 - 1;

/**
 * Days: INT32, annotated DATE (and DATE, its converted type), days since
 * 1970-01-01, which pyarrow reads as `date32[day]`. A value is a date,
 * `YYYY-MM-DD`; a Date, its day in UTC; or a whole number of days.
 */
class DateColumn extends Column {
	readonly physical = INT32;
	private min: number | undefined;
	private max: number | undefined;

	take(value: unknown): number {
		if (typeof value === "number" && Number.isInteger(value)) {
			if (value >= DATE_MIN && value <= DATE_MAX) return value + 0;
		} else if (value instanceof Date && !Number.isNaN(value.getTime())) {
			return Math.floor(value.getTime() / 86_400_000);
		} else if (typeof value === "string") {
			const match = /^([+-]?\d{4,6})-(\d{2})-(\d{2})$/.exec(value.trim());
			if (match) {
				const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
				if (month >= 1 && month <= 12 && day >= 1 && day <= daysIn(year, month)) {
					return epochDays(year, month, day);
				}
			}
		}
		throw this.refuse("dates", value);
	}

	protected append(value: Value): void {
		const v = value as number;
		this.plain.reserve(4);
		this.plain.view.setInt32(this.plain.length, v, true);
		this.plain.length += 4;
		if (this.min === undefined || v < this.min) this.min = v;
		if (this.max === undefined || v > this.max) this.max = v;
	}

	protected range(): [Uint8Array, Uint8Array] | undefined {
		const { min, max } = this;
		this.min = undefined;
		this.max = undefined;
		if (min === undefined || max === undefined) return undefined;
		const bytes = new Uint8Array(8);
		const view = new DataView(bytes.buffer);
		view.setInt32(0, min, true);
		view.setInt32(4, max, true);
		return [bytes.subarray(0, 4), bytes.subarray(4)];
	}

	schema(e: Compact): void {
		this.id(e.i32(1, INT32).i32(3, OPTIONAL).binary(4, this.name).i32(6, CONVERTED_DATE))
			// LogicalType's DATE, field 6, an empty struct.
			.struct(10, (l) => l.struct(6, () => {}));
	}
}

/** decimal(38, 10)'s bytes: 16, the fewest that hold 38 digits, as Iceberg and pyarrow size them. */
const DECIMAL_BYTES = 16;
const DECIMAL_LIMIT = 10n ** BigInt(DECIMAL_PRECISION);
const DECIMAL_TEXT = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;

/**
 * decimal(38, 10)s: FIXED_LEN_BYTE_ARRAY of 16 bytes, the unscaled value in
 * big-endian two's complement, annotated DECIMAL(38, 10), which pyarrow reads
 * as `decimal128(38, 10)`. A value is the text of a number — exactly as
 * written, so no digit is lost to a double — a number, or a bigint. Past ten
 * places it is cut, as PostHog's `divideDecimal` cuts its revenue's; more than
 * 28 digits before the point is refused, as decimal(38, 10) cannot hold it.
 */
class DecimalColumn extends Column {
	readonly physical = FIXED_LEN_BYTE_ARRAY;
	private min: bigint | undefined;
	private max: bigint | undefined;

	take(value: unknown): bigint {
		let text: string | undefined;
		if (typeof value === "bigint") text = value.toString();
		else if (typeof value === "number" && Number.isFinite(value)) text = String(value);
		else if (typeof value === "string") text = value.trim();
		const match = text === undefined ? null : DECIMAL_TEXT.exec(text);
		if (match && (match[2] || match[3])) {
			const [, sign, whole = "", fraction = "", exponent = "0"] = match;
			const shift = Number(exponent);
			if (Number.isSafeInteger(shift) && Math.abs(shift) <= 400) {
				// The digits, and where the point falls among them once the exponent moves it.
				const digits = `${whole}${fraction}`;
				const point = whole.length + shift;
				const kept = point + DECIMAL_SCALE;
				const scaled =
					kept <= 0
						? "0"
						: kept >= digits.length
							? digits.padEnd(kept, "0")
							: digits.slice(0, kept);
				const unscaled = BigInt(scaled || "0") * (sign === "-" ? -1n : 1n);
				if (unscaled < DECIMAL_LIMIT && unscaled > -DECIMAL_LIMIT) return unscaled;
			}
		}
		throw this.refuse(`decimal(${DECIMAL_PRECISION}, ${DECIMAL_SCALE})s`, value);
	}

	protected append(value: Value): void {
		const v = value as bigint;
		this.plain.reserve(DECIMAL_BYTES);
		decimalInto(this.plain.buffer, this.plain.length, v);
		this.plain.length += DECIMAL_BYTES;
		if (this.min === undefined || v < this.min) this.min = v;
		if (this.max === undefined || v > this.max) this.max = v;
	}

	protected range(): [Uint8Array, Uint8Array] | undefined {
		const { min, max } = this;
		this.min = undefined;
		this.max = undefined;
		if (min === undefined || max === undefined) return undefined;
		const bytes = new Uint8Array(DECIMAL_BYTES * 2);
		decimalInto(bytes, 0, min);
		decimalInto(bytes, DECIMAL_BYTES, max);
		return [bytes.subarray(0, DECIMAL_BYTES), bytes.subarray(DECIMAL_BYTES)];
	}

	schema(e: Compact): void {
		this.id(
			e
				.i32(1, FIXED_LEN_BYTE_ARRAY)
				.i32(2, DECIMAL_BYTES)
				.i32(3, OPTIONAL)
				.binary(4, this.name)
				.i32(6, CONVERTED_DECIMAL)
				.i32(7, DECIMAL_SCALE)
				.i32(8, DECIMAL_PRECISION),
		)
			// LogicalType's DECIMAL, field 5: its scale, then its precision.
			.struct(10, (l) => l.struct(5, (d) => d.i32(1, DECIMAL_SCALE).i32(2, DECIMAL_PRECISION)));
	}
}

/** A decimal's unscaled value at `at`: 16 bytes, big-endian two's complement. */
function decimalInto(out: Uint8Array, at: number, value: bigint): void {
	let v = BigInt.asUintN(DECIMAL_BYTES * 8, value);
	for (let i = DECIMAL_BYTES - 1; i >= 0; i--) {
		out[at + i] = Number(v & 0xffn);
		v >>= 8n;
	}
}

/** A column of a type, to fill. */
function columnOf(name: string, type: ParquetType, settings: Settings): Column {
	switch (type) {
		case "string":
			return new StringColumn(name, settings);
		case "int64":
			return new Int64Column(name, settings);
		case "timestamp_us":
			return new TimestampColumn(name, settings);
		case "double":
			return new DoubleColumn(name, settings);
		case "bool":
			return new BoolColumn(name, settings);
		case "date":
			return new DateColumn(name, settings);
		case "decimal":
			return new DecimalColumn(name, settings);
		default:
			throw new Error(
				`parquet: column "${name}" is of type ${JSON.stringify(type)}, not one written here`,
			);
	}
}

/** A growing byte buffer. */
class Bytes {
	buffer = new Uint8Array(1024);
	view = new DataView(this.buffer.buffer);
	length = 0;

	/** Room for `n` more bytes. */
	reserve(n: number): void {
		if (this.length + n <= this.buffer.length) return;
		let size = this.buffer.length * 2;
		while (size < this.length + n) size *= 2;
		const next = new Uint8Array(size);
		next.set(this.buffer.subarray(0, this.length));
		this.buffer = next;
		this.view = new DataView(next.buffer);
	}

	byte(b: number): void {
		this.reserve(1);
		this.buffer[this.length++] = b;
	}

	varint(value: number): void {
		let v = value;
		while (v >= 0x80) {
			this.byte((v & 0x7f) | 0x80);
			v = Math.floor(v / 128);
		}
		this.byte(v);
	}

	append(from: Uint8Array, start: number, end: number): void {
		this.reserve(end - start);
		this.buffer.set(from.subarray(start, end), this.length);
		this.length += end - start;
	}

	bytes(): Uint8Array {
		return this.buffer.subarray(0, this.length);
	}

	clear(): void {
		this.length = 0;
	}
}

function grown<T extends Uint8Array | Uint32Array>(array: T): T {
	const next = new (array.constructor as new (length: number) => T)(array.length * 2);
	next.set(array);
	return next;
}

/**
 * `values[0, count)` in the RLE/bit-packed hybrid at `width` bits: eight or
 * more of one value in a row as an RLE run, the rest bit-packed eight at a
 * time, at most 63 eights to a run (a run's header one byte), as Arrow writes
 * them. The last bit-packed run is padded to its eight with zeros, which a
 * reader knows to ignore from the page's count of values.
 */
function hybrid(values: Uint8Array | Uint32Array, count: number, width: number, out: Bytes): void {
	const size = (width + 7) >> 3;
	let i = 0;
	while (i < count) {
		const value = values[i] as number;
		let run = 1;
		while (i + run < count && values[i + run] === value) run++;
		if (run >= 8) {
			out.varint(run * 2);
			for (let b = 0; b < size; b++) out.byte((value >>> (8 * b)) & 0xff);
			i += run;
			continue;
		}
		const start = i;
		let groups = 0;
		do {
			i += 8;
			groups++;
		} while (i < count && groups < 63 && !repeats(values, i, count));
		out.varint(groups * 2 + 1);
		pack(values, start, Math.min(i, count), groups * 8, width, out);
	}
}

/** Whether `values[i, i + 8)` are one value. */
function repeats(values: Uint8Array | Uint32Array, i: number, count: number): boolean {
	if (i + 8 > count) return false;
	for (let k = 1; k < 8; k++) if (values[i + k] !== values[i]) return false;
	return true;
}

/** `values[start, end)`, then zeros to make `total`, `width` bits each, low bits first. */
function pack(
	values: Uint8Array | Uint32Array,
	start: number,
	end: number,
	total: number,
	width: number,
	out: Bytes,
): void {
	out.reserve((total * width) >> 3);
	const buffer = out.buffer;
	let at = out.length;
	let byte = 0;
	let used = 0;
	for (let k = 0; k < total; k++) {
		let v = start + k < end ? (values[start + k] as number) : 0;
		let left = width;
		while (left > 0) {
			const take = Math.min(8 - used, left);
			byte |= (v & ((1 << take) - 1)) << used;
			v >>>= take;
			used += take;
			left -= take;
			if (used === 8) {
				buffer[at++] = byte;
				byte = 0;
				used = 0;
			}
		}
	}
	out.length = at;
}

/** UTF-8 bytes against bytes, as unsigned bytes compare: Parquet's order for strings. */
function compare(a: Uint8Array, start: number, end: number, b: Uint8Array): number {
	const n = Math.min(end - start, b.length);
	for (let i = 0; i < n; i++) {
		const d = (a[start + i] as number) - (b[i] as number);
		if (d !== 0) return d;
	}
	return end - start - b.length;
}

function int64Into(view: DataView, at: number, value: number | bigint): void {
	if (typeof value === "bigint") view.setBigInt64(at, value, true);
	else {
		const high = Math.floor(value / 0x1_0000_0000);
		view.setUint32(at, value - high * 0x1_0000_0000, true);
		view.setInt32(at + 4, high, true);
	}
}

const ISO =
	/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

/** An ISO 8601 date or time as microseconds since the epoch, if it is one. */
function isoMicros(text: string): bigint | undefined {
	const match = ISO.exec(text.trim());
	if (!match) return undefined;
	const [, y, mo, d, h = "0", mi = "0", s = "0", fraction = "", zone = "Z"] = match;
	const [year, month, day, hour, minute, second] = [y, mo, d, h, mi, s].map(Number) as [
		number,
		number,
		number,
		number,
		number,
		number,
	];
	if (month < 1 || month > 12 || day < 1 || day > daysIn(year, month)) return undefined;
	if (hour > 23 || minute > 59 || second > 59) return undefined;
	let offset = 0;
	if (zone.toUpperCase() !== "Z") {
		const digits = zone.slice(1).replace(":", "");
		const hours = Number(digits.slice(0, 2));
		const minutes = Number(digits.slice(2) || "0");
		if (hours > 23 || minutes > 59) return undefined;
		offset = (zone.startsWith("-") ? -1 : 1) * (hours * 3600 + minutes * 60);
	}
	const seconds = epochDays(year, month, day) * 86400 + hour * 3600 + minute * 60 + second - offset;
	return BigInt(seconds) * 1_000_000n + BigInt(fraction.padEnd(6, "0").slice(0, 6));
}

function daysIn(year: number, month: number): number {
	if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
	return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** Days from 1970-01-01 to a date of the proleptic Gregorian calendar (Hinnant's `days_from_civil`). */
function epochDays(year: number, month: number, day: number): number {
	const y = month <= 2 ? year - 1 : year;
	const era = Math.floor(y / 400);
	const yoe = y - era * 400;
	const doy = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
	return era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468;
}

/** A size option: a positive integer, or the default. */
function limit(option: string, value: number | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new RangeError(`parquet: ${option} must be a positive integer, not ${value}`);
	}
	return value;
}

/**
 * The codec, tried once here, so that a level it refuses fails now rather
 * than part way through a page.
 */
function compressor(
	codec: ParquetCodec,
	level: number | undefined,
): (body: Uint8Array) => Uint8Array {
	const compress = codecOf(codec, level);
	compress(MAGIC);
	return compress;
}

function codecOf(codec: ParquetCodec, level: number | undefined): (body: Uint8Array) => Uint8Array {
	switch (codec) {
		case "uncompressed":
			return (body) => body;
		case "snappy":
			return snappyCompress;
		case "lz4":
			return lz4Compress;
		case "gzip":
			return (body) => zlib.gzipSync(body, { level: level ?? 9 });
		case "brotli":
			// Brotli's own default quality, 11, is a hundred times slower.
			return (body) =>
				zlib.brotliCompressSync(body, {
					params: {
						[zlib.constants.BROTLI_PARAM_QUALITY]: level ?? 8,
						[zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length,
					},
				});
		case "zstd":
			if (typeof zlib.zstdCompressSync !== "function") {
				throw new Error("parquet: this runtime's node:zlib has no zstd");
			}
			return (body) =>
				zlib.zstdCompressSync(body, {
					params: { [zlib.constants.ZSTD_c_compressionLevel]: level ?? 1 },
				});
		default:
			throw new Error(`parquet: no codec ${JSON.stringify(codec)}`);
	}
}
