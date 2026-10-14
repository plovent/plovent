/**
 * The streaming Parquet writer, read back by readers that are not this code:
 * DuckDB, as the query package's tests run it, and pyarrow — the library
 * PostHog's batch exports write their Parquet with — by
 * `scripts/pyarrow_parquet.py`, which also shows the page headers pyarrow
 * does not. Each is skipped where its tool is missing. The Snappy and LZ4
 * compressors are checked against pyarrow's codecs: the reference libraries.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lz4Compress } from "./lz4.ts";
import {
	type ParquetCodec,
	type ParquetColumn,
	ParquetWriter,
	type ParquetWriterOptions,
} from "./parquet-writer.ts";
import { snappyCompress } from "./snappy.ts";

function runs(command: string, args: string[]): boolean {
	try {
		execFileSync(command, args, { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const hasDuckDb = () => runs("duckdb", ["--version"]);
const hasUv = () => runs("uv", ["--version"]);

function duck(sql: string): Array<Record<string, unknown>> {
	const out = execFileSync("duckdb", ["-json", "-c", sql], {
		encoding: "utf8",
		maxBuffer: 1 << 28,
		stdio: ["ignore", "pipe", "pipe"],
	});
	return out.trim() === "" ? [] : (JSON.parse(out) as Array<Record<string, unknown>>);
}

const SCRIPT = new URL("../../../scripts/pyarrow_parquet.py", import.meta.url).pathname;

function pyarrow<T>(request: unknown): T {
	const out = execFileSync("uv", ["run", "--quiet", SCRIPT], {
		input: JSON.stringify(request),
		encoding: "utf8",
		maxBuffer: 1 << 28,
	});
	return JSON.parse(out) as T;
}

/** A file as `scripts/pyarrow_parquet.py` reads it. */
interface Read {
	footer_offset: number;
	num_rows: number;
	created_by: string;
	schema: Array<{ name: string; type: string; nullable: boolean }>;
	columns: Array<{
		name: string;
		physical_type: string;
		logical_type: string;
		converted_type: string;
		max_definition_level: number;
		max_repetition_level: number;
	}>;
	rows: Record<string, unknown[]>;
	row_groups: Array<{
		num_rows: number;
		file_offset: number;
		total_byte_size: number;
		total_compressed_size: number;
		columns: ReadChunk[];
	}>;
}

interface ReadChunk {
	path: string;
	compression: string;
	codec: string;
	encodings: string[];
	num_values: number;
	has_dictionary_page: boolean;
	null_count: number | null;
	min: unknown;
	max: unknown;
	data_page_offset: number;
	dictionary_page_offset: number | null;
	total_compressed_size: number;
	total_uncompressed_size: number;
	encoding_stats: Array<{ page: string; encoding: string; count: number }>;
	/**
	 * Each page where it is, its header's length, and what the header says:
	 * its type, rows and encoding, and its size uncompressed and not.
	 */
	pages: Array<{
		offset: number;
		header: number;
		type: string;
		values: number;
		encoding: string;
		size: number;
		compressed: number;
	}>;
}

const dir = mkdtempSync(join(tmpdir(), "parquet-writer-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Rows written to a file in writes of `batch`, as a stream would bring them; its path. */
function written(
	name: string,
	columns: ParquetColumn[],
	rows: Array<Record<string, unknown>>,
	options: ParquetWriterOptions = {},
	batch = 777,
): string {
	const writer = new ParquetWriter(columns, options);
	const parts: Uint8Array[] = [];
	for (let i = 0; i < rows.length; i += batch) parts.push(writer.write(rows.slice(i, i + batch)));
	parts.push(writer.finish());
	const file = Buffer.concat(parts);
	if (file.length !== writer.bytes) {
		throw new Error(`${name}: ${file.length} bytes, said ${writer.bytes}`);
	}
	const path = join(dir, name);
	writeFileSync(path, file);
	return path;
}

/** A double as these tests compare it: -0 apart from 0, NaN and the infinities by name. */
const double = (v: number) => (Object.is(v, -0) ? "-0" : String(v));
/** A double as DuckDB writes one as text. */
const duckDouble = (v: unknown) =>
	v === null
		? null
		: double(
				v === "nan" ? Number.NaN : v === "inf" ? Infinity : v === "-inf" ? -Infinity : Number(v),
			);
/** A double as the pyarrow script answers one: a number, or the name of one JSON has none for. */
const arrowDouble = (v: unknown) => (typeof v === "number" ? double(v) : v);

const CODECS: ParquetCodec[] = ["uncompressed", "snappy", "gzip", "brotli", "zstd", "lz4"];
/** Each codec as parquet.thrift names it, in the footer. */
const THRIFT: Record<ParquetCodec, string> = {
	uncompressed: "UNCOMPRESSED",
	snappy: "SNAPPY",
	gzip: "GZIP",
	brotli: "BROTLI",
	zstd: "ZSTD",
	lz4: "LZ4_RAW",
};
/** Each codec as pyarrow names it: LZ4_RAW is its "LZ4". */
const ARROW: Record<ParquetCodec, string> = { ...THRIFT, lz4: "LZ4" };

// ---------------------------------------------------------------------------
// Every type, in 2,345 rows: three row groups (1,000, 1,000, 345), pages of
// 100 rows. Each column takes values of every kind it accepts, and is null
// somewhere else: the first row, the last, page edges, a whole page, a whole
// row group, runs and single rows. Each value is paired with what the column
// should hold for it, as the readers answer: integers and times (in
// microseconds) as text, doubles as `double` writes them.

const COLUMNS: ParquetColumn[] = [
	{ name: "s", type: "string" },
	{ name: "u", type: "string" },
	{ name: "i", type: "int64" },
	{ name: "n", type: "int64" },
	{ name: "d", type: "double" },
	{ name: "f", type: "double" },
	{ name: "b", type: "bool" },
	{ name: "t", type: "timestamp_us" },
	{ name: "ts", type: "timestamp_us" },
];
const N = 2345;
const OPTIONS: ParquetWriterOptions = { rowGroupRows: 1000, pageRows: 100 };

const TEXTS: Array<[unknown, string]> = [
	["", ""],
	["a", "a"],
	["ü", "ü"],
	["日本語", "日本語"],
	["😀", "😀"],
	["\u0000nul", "\u0000nul"],
	["tab\there\nline", "tab\there\nline"],
	// U+FFFD sorts before 😀 as UTF-8 bytes, after it as JavaScript's UTF-16.
	["\uFFFD", "\uFFFD"],
	["😀\uFFFD", "😀\uFFFD"],
	['{"$browser":"Chrome","$os":"Mac OS X"}', '{"$browser":"Chrome","$os":"Mac OS X"}'],
	["x".repeat(5000), "x".repeat(5000)],
	[{ $browser: "Chrome", n: [1, true, null] }, '{"$browser":"Chrome","n":[1,true,null]}'],
	[42, "42"],
	[true, "true"],
	[12345678901234567890n, "12345678901234567890"],
	["\ud800 lone", "\uFFFD lone"],
];

const INTEGERS: Array<[unknown, string]> = [
	[0, "0"],
	[-1, "-1"],
	[1, "1"],
	[Number.MAX_SAFE_INTEGER, "9007199254740991"],
	[-Number.MAX_SAFE_INTEGER, "-9007199254740991"],
	[2n ** 53n, "9007199254740992"],
	["9223372036854775807", "9223372036854775807"],
	[-(2n ** 63n), "-9223372036854775808"],
	["-42", "-42"],
	[2 ** 60, "1152921504606846976"],
	["+7", "7"],
	[-0, "0"],
];

const DOUBLES: Array<[unknown, string]> = [
	[0, "0"],
	[-0, "-0"],
	[1.5, "1.5"],
	[-2.25, "-2.25"],
	[Number.NaN, "NaN"],
	[Infinity, "Infinity"],
	[-Infinity, "-Infinity"],
	[1e308, "1e+308"],
	[-1e308, "-1e+308"],
	[5e-324, "5e-324"],
	[0.1, "0.1"],
	// 2^60, as JavaScript writes the double.
	[2n ** 60n, "1152921504606847000"],
	["3.25", "3.25"],
	["-0", "-0"],
	["NaN", "NaN"],
	["1e-7", "1e-7"],
];

const BOOLEANS: Array<[unknown, boolean]> = [
	[true, true],
	[false, false],
	[1, true],
	[0, false],
	["true", true],
	["false", false],
];

// The microseconds are Python's datetime's, for the same times.
const TIMES: Array<[unknown, string]> = [
	[1704067200123, "1704067200123000"],
	[1704067200123.456, "1704067200123456"],
	[-1, "-1000"],
	[0, "0"],
	["2024-01-01T00:00:00.123456Z", "1704067200123456"],
	["2024-01-01 00:00:00.123456", "1704067200123456"],
	["2024-01-01T05:30:00.5+05:30", "1704067200500000"],
	["2023-12-31T19:00:00-05:00", "1704067200000000"],
	["2024-02-29T23:59:59.9999999Z", "1709251199999999"],
	["1969-12-31T23:59:59.999999Z", "-1"],
	["0001-01-01T00:00:00Z", "-62135596800000000"],
	["9999-12-31T23:59:59.999999Z", "253402300799999999"],
	["2024-03-10", "1710028800000000"],
	["2024-06-01T12:00:00+00:00", "1717243200000000"],
	["2024-06-01T12:00:00.000001+0000", "1717243200000001"],
	["2024-06-01t12:00z", "1717243200000000"],
	["1900-03-01T00:00:00+01", "-2203894800000000"],
	["2000-02-29T00:00:00Z", "951782400000000"],
	[new Date(Date.UTC(2020, 0, 1)), "1577836800000000"],
	[1704067200123n, "1704067200123000"],
];

const NULLS: Record<string, (k: number) => boolean> = {
	s: (k) => k % 7 === 0 || (k >= 300 && k < 400),
	u: (k) => k % 2 === 1,
	i: (k) => k % 5 === 1 || (k >= 1000 && k < 1100),
	n: (k) => k < 8 || (k >= 990 && k < 1010),
	d: (k) => k % 3 === 2 || k === N - 1,
	f: () => false,
	b: (k) => k % 11 === 0 || k >= 2000,
	t: (k) => k % 13 === 4 || k % 100 === 0 || k % 100 === 99,
	ts: (k) => k === 0,
};

function value(column: string, k: number): [unknown, unknown] {
	const at = <T>(list: readonly T[]) => list[k % list.length] as T;
	switch (column) {
		case "s":
			return at(TEXTS);
		case "u": {
			// Unique, so PLAIN; and in the second row group a max too long to write.
			const text = k === 1500 ? "~".repeat(5000) : `${k}:${at(["é", "日本", "😀", "", "\u0000"])}`;
			return [text, text];
		}
		case "i":
			return at(INTEGERS);
		case "n":
			return [k * 1_000_003 - 2 ** 40, String(BigInt(k) * 1_000_003n - 2n ** 40n)];
		case "d":
			return at(DOUBLES);
		case "f":
			return [k / 7 - 100, double(k / 7 - 100)];
		case "b":
			return at(BOOLEANS);
		case "t":
			return at(TIMES);
		default: {
			const micros = 1_704_067_200_000_000 + k * 1001;
			const second = new Date(Math.floor(micros / 1000)).toISOString().slice(0, 19);
			return [`${second}.${String(micros % 1_000_000).padStart(6, "0")}Z`, String(micros)];
		}
	}
}

const ROWS: Array<Record<string, unknown>> = [];
const EXPECTED: Record<string, unknown[]> = Object.fromEntries(COLUMNS.map((c) => [c.name, []]));
for (let k = 0; k < N; k++) {
	const row: Record<string, unknown> = {};
	for (const { name } of COLUMNS) {
		const [input, held] = value(name, k);
		const nul = (NULLS[name] as (k: number) => boolean)(k);
		// A null is null, undefined, or no key at all.
		if (!nul) row[name] = input;
		else if (name === "s" || name === "b") row[name] = null;
		else if (name === "d") row[name] = undefined;
		(EXPECTED[name] as unknown[]).push(nul ? null : held);
	}
	ROWS.push(row);
}

const GROUPS = [
	[0, 1000],
	[1000, 2000],
	[2000, N],
] as const;
/** The columns whose chunks keep a dictionary: a few values, many times. */
const DICTIONARY = new Set(["s", "i", "d", "t"]);
const KIND: Record<string, "string" | "int" | "double" | "bool"> = {
	s: "string",
	u: "string",
	i: "int",
	n: "int",
	d: "double",
	f: "double",
	b: "bool",
	t: "int",
	ts: "int",
};

/** A chunk's statistics, from what it should hold: its null count, min and max. */
function statistics(column: string, [start, end]: readonly [number, number]) {
	const held = (EXPECTED[column] as unknown[]).slice(start, end);
	const values = held.filter((v) => v !== null);
	const nulls = held.length - values.length;
	const kind = KIND[column];
	if (kind === "bool") {
		if (values.length === 0) return { nulls, min: null, max: null };
		return { nulls, min: values.every(Boolean), max: values.some(Boolean) };
	}
	if (kind === "double") {
		const numbers = values.map(Number).filter((v) => !Number.isNaN(v));
		if (numbers.length === 0) return { nulls, min: null, max: null };
		const min = Math.min(...numbers);
		const max = Math.max(...numbers);
		return { nulls, min: double(min === 0 ? -0 : min), max: double(max === 0 ? 0 : max) };
	}
	// Integers and times as numbers; strings as their UTF-8 bytes, unsigned.
	const less =
		kind === "int"
			? (a: unknown, b: unknown) => BigInt(a as string) < BigInt(b as string)
			: (a: unknown, b: unknown) =>
					Buffer.compare(Buffer.from(a as string), Buffer.from(b as string)) < 0;
	let [min, max] = [values[0], values[0]];
	for (const v of values) {
		if (less(v, min)) min = v;
		if (less(max, v)) max = v;
	}
	if (min === undefined || max === undefined) return { nulls, min: null, max: null };
	if (
		kind === "string" &&
		Math.max(Buffer.byteLength(min as string), Buffer.byteLength(max as string)) > 4096
	) {
		return { nulls, min: null, max: null };
	}
	return { nulls, min, max };
}

/** The encodings of a chunk's data pages, as the dictionary should go. */
function dataPages(column: string, group: number): string[] {
	const pages = group === 2 ? 4 : 10;
	if (!DICTIONARY.has(column)) return Array<string>(pages).fill("PLAIN");
	// The second row group's first page of `i` is all null: PLAIN, nothing to
	// decide the dictionary on; the next page decides it.
	if (column === "i" && group === 1) return ["PLAIN", ...Array<string>(9).fill("RLE_DICTIONARY")];
	return Array<string>(pages).fill("RLE_DICTIONARY");
}

// Large values: a page's bytes and more in one value, Snappy's 64 KiB blocks
// many times over, long runs, four-byte characters.
function letters(length: number, seed: number): string {
	let state = seed;
	let text = "";
	for (let i = 0; i < length; i++) {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		text += String.fromCharCode(97 + ((state >>> 16) % 26));
	}
	return text;
}
const LARGE: Array<string | null> = [
	letters(1_600_000, 1),
	"abc".repeat(200_000),
	null,
	"😀".repeat(100_000),
	"",
	Array.from({ length: 70_000 }, (_, i) => String.fromCharCode((i * 7919) % 256)).join(""),
];
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// The dictionary's choices, in one row group of 40,000 rows: kept by a column
// of three values; never by one of unique values; kept and then given up by
// one whose values turn unique, its dictionary past 1 MiB; decided on its
// first page with values by one whose first is all null; kept through an
// all-null page by one whose second is; never by a column of nulls.
const DICTIONARY_ROWS = Array.from({ length: 40_000 }, (_, k) => ({
	low: ["pageview", "$autocapture", "$identify"][k % 3],
	unique: `0192f3a1-${k.toString(16).padStart(8, "0")}`,
	grows: k < 20_000 ? `event-${k % 10}` : String(k).padStart(200, "-"),
	late: k < 20_000 ? null : (k % 5) * 1000,
	early: k < 20_000 ? [0.5, -0, 2, Number.NaN][k % 4] : null,
	empty: null,
	flag: k % 3 === 0,
}));
const DICTIONARY_COLUMNS: ParquetColumn[] = [
	{ name: "low", type: "string" },
	{ name: "unique", type: "string" },
	{ name: "grows", type: "string" },
	{ name: "late", type: "int64" },
	{ name: "early", type: "double" },
	{ name: "empty", type: "timestamp_us" },
	{ name: "flag", type: "bool" },
];

const paths: Record<string, string> = {};
beforeAll(() => {
	for (const codec of CODECS) {
		paths[`types-${codec}`] = written(`types-${codec}.parquet`, COLUMNS, ROWS, {
			...OPTIONS,
			codec,
		});
		paths[`large-${codec}`] = written(
			`large-${codec}.parquet`,
			[
				{ name: "k", type: "int64" },
				{ name: "big", type: "string" },
			],
			LARGE.map((big, k) => ({ k, big })),
			{ codec },
			2,
		);
	}
	paths.dictionary = written("dictionary.parquet", DICTIONARY_COLUMNS, DICTIONARY_ROWS, {
		codec: "zstd",
	});
	paths.plain = written(
		"plain.parquet",
		[{ name: "low", type: "string" }],
		DICTIONARY_ROWS.slice(0, 1000),
		{ dictionary: false },
	);
	paths.empty = written("empty.parquet", COLUMNS, []);
	const writer = new ParquetWriter(COLUMNS, { codec: "snappy" });
	writeFileSync(join(dir, "finished.parquet"), writer.finish());
	paths.finished = join(dir, "finished.parquet");
	// Two rows a row group: a max of zero, a min of zero, NaN alone, NaN beside a value.
	paths.zeros = written(
		"zeros.parquet",
		[{ name: "z", type: "double" }],
		[-1, -0, 0, 1, Number.NaN, Number.NaN, Number.NaN, 5].map((z) => ({ z })),
		{ rowGroupRows: 2 },
	);
	paths.grouped = written(
		"grouped.parquet",
		[
			{ name: "k", type: "int64" },
			{ name: "text", type: "string" },
		],
		Array.from({ length: 3000 }, (_, k) => ({ k, text: `${k}`.repeat(60) })),
		{ rowGroupBytes: 64 * 1024 },
		500,
	);
}, 120_000);

describe("writing as a stream", () => {
	it("returns the magic first, each row group as it fills, and the footer at the end", () => {
		const writer = new ParquetWriter([{ name: "n", type: "int64" }], { rowGroupRows: 10 });
		const first = writer.write([{ n: 1 }, { n: 2 }]);
		expect(Buffer.from(first).toString()).toBe("PAR1");
		expect(writer.bytes).toBe(4);
		// Twelve rows more fill the first row group, and start the second.
		const second = writer.write(Array.from({ length: 12 }, (_, n) => ({ n })));
		expect(second.length).toBeGreaterThan(0);
		expect(writer.write([]).length).toBe(0);
		const end = writer.finish();
		const footer = new DataView(end.buffer, end.byteOffset).getUint32(end.length - 8, true);
		expect(Buffer.from(end.subarray(-4)).toString()).toBe("PAR1");
		// The end is the last row group, then the footer, its length and the magic.
		expect(end.length).toBeGreaterThan(footer + 8);
		expect(writer.bytes).toBe(first.length + second.length + end.length);
		expect(() => writer.write([{ n: 3 }])).toThrow(/finished/);
		expect(() => writer.finish()).toThrow(/finished/);
	});

	it("writes a file of no rows: the magic, the footer, and the magic", () => {
		const file = new ParquetWriter(COLUMNS).finish();
		expect(Buffer.from(file.subarray(0, 4)).toString()).toBe("PAR1");
		expect(Buffer.from(file.subarray(-4)).toString()).toBe("PAR1");
		const footer = new DataView(file.buffer).getUint32(file.length - 8, true);
		expect(file.length).toBe(4 + footer + 8);
	});

	it("refuses what it cannot write", () => {
		const one: ParquetColumn[] = [{ name: "a", type: "string" }];
		expect(() => new ParquetWriter([])).toThrow(/at least one column/);
		expect(
			() =>
				new ParquetWriter([
					{ name: "a", type: "string" },
					{ name: "a", type: "int64" },
				]),
		).toThrow(/a name of its own/);
		expect(() => new ParquetWriter([{ name: "", type: "string" }])).toThrow(/a name of its own/);
		expect(() => new ParquetWriter([{ name: "a", type: "uuid" as ParquetColumn["type"] }])).toThrow(
			/of type "uuid", not one written here/,
		);
		expect(() => new ParquetWriter(one, { codec: "lzo" as ParquetCodec })).toThrow(
			/no codec "lzo"/,
		);
		// A level the codec refuses, at once rather than at the first page.
		expect(() => new ParquetWriter(one, { codec: "gzip", level: 42 })).toThrow(/out of range/);
		expect(() => new ParquetWriter(one, { rowGroupRows: 0 })).toThrow(/positive integer/);
		expect(() => new ParquetWriter(one, { pageBytes: 1.5 })).toThrow(/positive integer/);
	});

	it.each([
		["int64", "abc"],
		["int64", 1.5],
		["int64", "9223372036854775808"],
		["int64", 2 ** 63],
		["int64", true],
		["int64", {}],
		["double", "abc"],
		["double", ""],
		["double", {}],
		["bool", "yes"],
		["bool", 2],
		["timestamp_us", "2024-13-01"],
		["timestamp_us", "2023-02-29"],
		["timestamp_us", "1900-02-29"],
		["timestamp_us", "2024-01-01T24:00:00Z"],
		["timestamp_us", "yesterday"],
		["timestamp_us", Number.NaN],
		["timestamp_us", new Date(Number.NaN)],
		["timestamp_us", true],
		["string", Symbol("s")],
	] as Array<[ParquetColumn["type"], unknown]>)("a column of %s refuses %s", (type, bad) => {
		const writer = new ParquetWriter([{ name: "c", type }]);
		expect(() => writer.write([{ c: bad }])).toThrow(
			new RegExp(`^parquet: column "c" holds [a-z0-9 -]+, and .* is not one$`),
		);
	});
});

describe.skipIf(!hasDuckDb())("the files, read by DuckDB", () => {
	const columns = (path: string) =>
		duck(
			`SELECT s, u, i::VARCHAR AS i, n::VARCHAR AS n, d::VARCHAR AS d, f::VARCHAR AS f, b, epoch_us(t)::VARCHAR AS t, epoch_us(ts)::VARCHAR AS ts
			FROM read_parquet('${path}', file_row_number = true) ORDER BY file_row_number`,
		);

	it.each(CODECS)("holds every value of every type, %s", (codec) => {
		const rows = columns(paths[`types-${codec}`] as string);
		expect(rows.length).toBe(N);
		for (const { name } of COLUMNS) {
			const held = rows.map((row) => (KIND[name] === "double" ? duckDouble(row[name]) : row[name]));
			expect(held, name).toEqual(EXPECTED[name]);
		}
	});

	it("declares each column OPTIONAL, of its type, a string UTF-8 and a time UTC microseconds", () => {
		const schema = duck(
			`SELECT name, type, repetition_type, converted_type, logical_type, duckdb_type FROM parquet_schema('${paths["types-zstd"]}')`,
		);
		expect(schema[0]).toMatchObject({ name: "schema", repetition_type: null });
		const timestamp = {
			type: "INT64",
			repetition_type: "OPTIONAL",
			converted_type: "TIMESTAMP_MICROS",
			logical_type:
				"TimestampType(isAdjustedToUTC=1, unit=TimeUnit(MILLIS=<null>, MICROS=MicroSeconds(), NANOS=<null>))",
			duckdb_type: "TIMESTAMP WITH TIME ZONE",
		};
		const string = {
			type: "BYTE_ARRAY",
			repetition_type: "OPTIONAL",
			converted_type: "UTF8",
			logical_type: "StringType()",
			duckdb_type: "VARCHAR",
		};
		const plain = (type: string, duckdb_type: string) => ({
			type,
			repetition_type: "OPTIONAL",
			converted_type: null,
			logical_type: null,
			duckdb_type,
		});
		expect(schema.slice(1)).toEqual([
			{ name: "s", ...string },
			{ name: "u", ...string },
			{ name: "i", ...plain("INT64", "BIGINT") },
			{ name: "n", ...plain("INT64", "BIGINT") },
			{ name: "d", ...plain("DOUBLE", "DOUBLE") },
			{ name: "f", ...plain("DOUBLE", "DOUBLE") },
			{ name: "b", ...plain("BOOLEAN", "BOOLEAN") },
			{ name: "t", ...timestamp },
			{ name: "ts", ...timestamp },
		]);
	});

	it.each(CODECS)(
		"says each chunk's codec, rows and nulls, and its ints' and strings' range, %s",
		(codec) => {
			const meta = duck(
				`SELECT row_group_id, row_group_num_rows, path_in_schema, compression, num_values, stats_null_count, stats_min_value, stats_max_value
			FROM parquet_metadata('${paths[`types-${codec}`]}') ORDER BY row_group_id, column_id`,
			);
			expect(meta.length).toBe(GROUPS.length * COLUMNS.length);
			GROUPS.forEach((range, g) => {
				COLUMNS.forEach(({ name }, c) => {
					const chunk = meta[g * COLUMNS.length + c] as Record<string, unknown>;
					const { nulls, min, max } = statistics(name, range);
					expect(chunk, `${name} in row group ${g}`).toMatchObject({
						row_group_id: g,
						row_group_num_rows: range[1] - range[0],
						path_in_schema: name,
						compression: THRIFT[codec],
						num_values: range[1] - range[0],
						stats_null_count: nulls,
					});
					if (KIND[name] === "string" || name === "i" || name === "n") {
						expect(
							[chunk.stats_min_value, chunk.stats_max_value],
							`${name} in row group ${g}`,
						).toEqual([min, max]);
					}
				});
			});
		},
	);

	it.each(CODECS)("holds values a page and more long, %s", (codec) => {
		const rows = duck(
			`SELECT k, strlen(big) AS bytes, sha256(big) AS sha FROM read_parquet('${paths[`large-${codec}`]}') ORDER BY k`,
		);
		expect(rows).toEqual(
			LARGE.map((big, k) => ({
				k,
				bytes: big === null ? null : Buffer.byteLength(big),
				sha: big === null ? null : sha256(big),
			})),
		);
	});

	it("reads a file of no rows as its columns and nothing else", () => {
		for (const path of [paths.empty, paths.finished]) {
			expect(duck(`SELECT count(*) AS n FROM read_parquet('${path}')`)).toEqual([{ n: 0 }]);
			expect(
				duck(
					`SELECT column_name, column_type FROM (DESCRIBE SELECT * FROM read_parquet('${path}'))`,
				),
			).toEqual([
				{ column_name: "s", column_type: "VARCHAR" },
				{ column_name: "u", column_type: "VARCHAR" },
				{ column_name: "i", column_type: "BIGINT" },
				{ column_name: "n", column_type: "BIGINT" },
				{ column_name: "d", column_type: "DOUBLE" },
				{ column_name: "f", column_type: "DOUBLE" },
				{ column_name: "b", column_type: "BOOLEAN" },
				{ column_name: "t", column_type: "TIMESTAMP WITH TIME ZONE" },
				{ column_name: "ts", column_type: "TIMESTAMP WITH TIME ZONE" },
			]);
		}
	});

	it("reads each dictionary choice back as the values it was given", () => {
		const rows = duck(
			`SELECT low, "unique", grows, late, early::VARCHAR AS early, empty, flag
			FROM read_parquet('${paths.dictionary}', file_row_number = true) ORDER BY file_row_number`,
		);
		expect(rows.length).toBe(DICTIONARY_ROWS.length);
		expect(rows.map((r) => ({ ...r, early: duckDouble(r.early) }))).toEqual(
			DICTIONARY_ROWS.map((r) => ({
				...r,
				early: r.early === null ? null : double(r.early as number),
			})),
		);
	});

	it("keeps a refused row out, and the rows around it", () => {
		const writer = new ParquetWriter(
			[
				{ name: "a", type: "string" },
				{ name: "n", type: "int64" },
				{ name: "z", type: "string" },
			],
			{ rowGroupRows: 2 },
		);
		const parts = [writer.write([{ a: "1", n: 1, z: "x" }])];
		// The second row fills a row group: its bytes come out of the next call.
		expect(() =>
			writer.write([
				{ a: "2", n: 2, z: "y" },
				{ a: "3", n: 3, z: "z" },
				{ a: "bad", n: "bad", z: "bad" },
			]),
		).toThrow(/column "n" holds 64-bit integers, and the string "bad" is not one/);
		parts.push(writer.write([{ a: "4", n: 4, z: "w" }]), writer.finish());
		const path = join(dir, "refused.parquet");
		writeFileSync(path, Buffer.concat(parts));
		expect(Buffer.concat(parts).length).toBe(writer.bytes);
		expect(duck(`SELECT a, n, z FROM read_parquet('${path}')`)).toEqual([
			{ a: "1", n: 1, z: "x" },
			{ a: "2", n: 2, z: "y" },
			{ a: "3", n: 3, z: "z" },
			{ a: "4", n: 4, z: "w" },
		]);
	});
});

describe.skipIf(!hasUv())("the files, read by pyarrow", () => {
	let files: Record<string, Read> = {};
	beforeAll(() => {
		const names = Object.keys(paths);
		const lz4 = join(dir, "pyarrow-lz4.parquet");
		pyarrow({ write: { path: lz4, compression: "lz4" } });
		const read = pyarrow<Read[]>({ read: [...names.map((name) => paths[name]), lz4] });
		files = Object.fromEntries([...names, "pyarrow-lz4"].map((name, i) => [name, read[i] as Read]));
	}, 120_000);

	const file = (name: string) => files[name] as Read;

	it.each(CODECS)("holds every value of every type, %s", (codec) => {
		const { rows, num_rows } = file(`types-${codec}`);
		expect(num_rows).toBe(N);
		for (const { name } of COLUMNS) {
			const held = (rows[name] as unknown[]).map((v) =>
				KIND[name] === "double" ? arrowDouble(v) : v,
			);
			expect(held, name).toEqual(EXPECTED[name]);
		}
	});

	it("reads each column as nullable, a string as `string` and a time as `timestamp[us, tz=UTC]`", () => {
		const { schema, columns, created_by } = file("types-gzip");
		expect(created_by).toBe("plovent");
		const types: Record<string, string> = {
			s: "string",
			u: "string",
			i: "int64",
			n: "int64",
			d: "double",
			f: "double",
			b: "bool",
			t: "timestamp[us, tz=UTC]",
			ts: "timestamp[us, tz=UTC]",
		};
		expect(schema).toEqual(
			COLUMNS.map(({ name }) => ({ name, type: types[name], nullable: true })),
		);
		for (const column of columns) {
			expect(column).toMatchObject({ max_definition_level: 1, max_repetition_level: 0 });
		}
		expect(columns.find((c) => c.name === "t")).toMatchObject({
			physical_type: "INT64",
			converted_type: "TIMESTAMP_MICROS",
			logical_type:
				"Timestamp(isAdjustedToUTC=true, timeUnit=microseconds, is_from_converted_type=false, force_set_converted_type=false)",
		});
		expect(columns.find((c) => c.name === "s")).toMatchObject({
			physical_type: "BYTE_ARRAY",
			converted_type: "UTF8",
			logical_type: "String",
		});
	});

	it.each(CODECS)("compresses every chunk with its codec, and says so, %s", (codec) => {
		for (const group of file(`types-${codec}`).row_groups) {
			for (const chunk of group.columns) {
				expect([chunk.codec, chunk.compression], chunk.path).toEqual([THRIFT[codec], ARROW[codec]]);
			}
		}
	});

	it("writes LZ4 as pyarrow does for 'lz4': LZ4_RAW", () => {
		const theirs = file("pyarrow-lz4").row_groups.flatMap((g) => g.columns.map((c) => c.codec));
		expect(new Set(theirs)).toEqual(new Set(["LZ4_RAW"]));
		const ours = file("types-lz4").row_groups.flatMap((g) => g.columns.map((c) => c.codec));
		expect(new Set(ours)).toEqual(new Set(theirs));
	});

	it("writes row groups of 1,000 rows and pages of 100, dictionary-encoding the columns that pay", () => {
		const { row_groups } = file("types-snappy");
		expect(row_groups.map((g) => g.num_rows)).toEqual([1000, 1000, 345]);
		row_groups.forEach((group, g) => {
			group.columns.forEach((chunk, c) => {
				const name = (COLUMNS[c] as ParquetColumn).name;
				const data = chunk.pages.filter((p) => p.type === "DATA_PAGE");
				const dictionary = chunk.pages.filter((p) => p.type === "DICTIONARY_PAGE");
				expect(
					data.map((p) => p.values),
					`${name} in row group ${g}`,
				).toEqual(g === 2 ? [100, 100, 100, 45] : Array(10).fill(100));
				expect(
					data.map((p) => p.encoding),
					`${name} in row group ${g}`,
				).toEqual(dataPages(name, g));
				expect([dictionary.length, chunk.has_dictionary_page]).toEqual(
					DICTIONARY.has(name) ? [1, true] : [0, false],
				);
				expect(chunk.encodings).toEqual(
					DICTIONARY.has(name) ? ["PLAIN", "RLE", "RLE_DICTIONARY"] : ["PLAIN", "RLE"],
				);
				expect(chunk.num_values).toBe(group.num_rows);
			});
		});
	});

	it("says what encodes each page, as the pages are", () => {
		for (const name of Object.keys(paths)) {
			for (const group of file(name).row_groups) {
				for (const chunk of group.columns) {
					const counted = new Map<string, number>();
					for (const page of chunk.pages) {
						const key = `${page.type} ${page.encoding}`;
						counted.set(key, (counted.get(key) ?? 0) + 1);
					}
					const stated = new Map(
						chunk.encoding_stats.map((s) => [`${s.page} ${s.encoding}`, s.count]),
					);
					expect(stated, `${name}: ${chunk.path}`).toEqual(counted);
				}
			}
		}
	});

	it("puts each page where the footer says, one after another, from the magic to the footer", () => {
		for (const name of Object.keys(paths)) {
			const { row_groups, footer_offset } = file(name);
			let at = 4;
			for (const group of row_groups) {
				expect(group.file_offset, name).toBe(at);
				for (const chunk of group.columns) {
					const [first] = chunk.pages;
					const data = chunk.pages.find((p) => p.type === "DATA_PAGE");
					const dictionary = chunk.pages.find((p) => p.type === "DICTIONARY_PAGE");
					expect(first?.offset, `${name}: ${chunk.path}`).toBe(at);
					expect(chunk.data_page_offset, `${name}: ${chunk.path}`).toBe(data?.offset);
					expect(chunk.dictionary_page_offset, `${name}: ${chunk.path}`).toBe(
						dictionary?.offset ?? null,
					);
					const sizes = chunk.pages.map((p) => [p.header + p.compressed, p.header + p.size]);
					expect([chunk.total_compressed_size, chunk.total_uncompressed_size]).toEqual([
						sizes.reduce((n, [compressed = 0]) => n + compressed, 0),
						sizes.reduce((n, [, size = 0]) => n + size, 0),
					]);
					at += chunk.total_compressed_size;
				}
				const chunks = group.columns;
				expect([group.total_compressed_size, group.total_byte_size], name).toEqual([
					chunks.reduce((n, c) => n + c.total_compressed_size, 0),
					chunks.reduce((n, c) => n + c.total_uncompressed_size, 0),
				]);
			}
			expect(footer_offset, name).toBe(at);
		}
	});

	it.each(CODECS)("writes each chunk's null count, min and max, %s", (codec) => {
		file(`types-${codec}`).row_groups.forEach((group, g) => {
			group.columns.forEach((chunk, c) => {
				const name = (COLUMNS[c] as ParquetColumn).name;
				const { nulls, min, max } = statistics(name, GROUPS[g] as readonly [number, number]);
				const range = [chunk.min, chunk.max].map((v) =>
					KIND[name] === "double" ? arrowDouble(v) : v,
				);
				expect(
					{ nulls: chunk.null_count, min: range[0], max: range[1] },
					`${name} in row group ${g}`,
				).toEqual({
					nulls,
					min,
					max,
				});
			});
		});
	});

	it.each(CODECS)("holds values a page and more long, %s", (codec) => {
		const { rows, row_groups } = file(`large-${codec}`);
		expect((rows.big as Array<string | null>).map((v) => v && sha256(v))).toEqual(
			LARGE.map((v) => v && sha256(v)),
		);
		// The first value fills a page by itself; the rest share the next.
		const pages = (row_groups[0] as { columns: ReadChunk[] }).columns[1]?.pages.map(
			(p) => p.values,
		);
		expect(pages?.[0]).toBe(1);
	});

	it("reads a file of no rows as its columns, and no row groups", () => {
		for (const name of ["empty", "finished"]) {
			const { num_rows, row_groups, schema } = file(name);
			expect([num_rows, row_groups.length]).toEqual([0, 0]);
			expect(schema.map((f) => f.type)).toEqual([
				"string",
				"string",
				"int64",
				"int64",
				"double",
				"double",
				"bool",
				"timestamp[us, tz=UTC]",
				"timestamp[us, tz=UTC]",
			]);
		}
	});

	it("keeps a dictionary where it pays, and gives one up past 1 MiB", () => {
		const { rows, row_groups } = file("dictionary");
		const [group] = row_groups;
		const pages = Object.fromEntries(
			(group?.columns ?? []).map((c) => [
				c.path,
				c.pages.map((p) => `${p.type} ${p.encoding} ${p.values}`),
			]),
		);
		expect(pages.low).toEqual([
			"DICTIONARY_PAGE PLAIN 3",
			"DATA_PAGE RLE_DICTIONARY 20000",
			"DATA_PAGE RLE_DICTIONARY 20000",
		]);
		expect(pages.unique).toEqual(["DATA_PAGE PLAIN 20000", "DATA_PAGE PLAIN 20000"]);
		// Ten values for 20,000 rows, then 200-byte values each its own: the
		// dictionary passes 1 MiB on the second page, which goes PLAIN without
		// adding to it, as does every page after.
		expect(pages.grows?.slice(0, 3)).toEqual([
			"DICTIONARY_PAGE PLAIN 10",
			"DATA_PAGE RLE_DICTIONARY 20000",
			"DATA_PAGE PLAIN 5141",
		]);
		expect(new Set(pages.grows?.slice(3).map((p) => p.split(" ").slice(0, 2).join(" ")))).toEqual(
			new Set(["DATA_PAGE PLAIN"]),
		);
		// The dictionary page holds the ten, PLAIN, and nothing of the page that gave it up.
		const grows = group?.columns.find((c) => c.path === "grows");
		expect(grows?.pages[0]?.size).toBe(10 * (4 + "event-0".length));
		expect(pages.late).toEqual([
			"DICTIONARY_PAGE PLAIN 5",
			"DATA_PAGE PLAIN 20000",
			"DATA_PAGE RLE_DICTIONARY 20000",
		]);
		expect(pages.early).toEqual([
			"DICTIONARY_PAGE PLAIN 4",
			"DATA_PAGE RLE_DICTIONARY 20000",
			"DATA_PAGE RLE_DICTIONARY 20000",
		]);
		expect(pages.empty).toEqual(["DATA_PAGE PLAIN 20000", "DATA_PAGE PLAIN 20000"]);
		expect(pages.flag).toEqual(["DATA_PAGE PLAIN 20000", "DATA_PAGE PLAIN 20000"]);
		const empty = group?.columns.find((c) => c.path === "empty");
		expect([empty?.null_count, empty?.min, empty?.max]).toEqual([40_000, null, null]);
		for (const { name } of DICTIONARY_COLUMNS) {
			const held = (rows[name] as unknown[]).map((v) =>
				name === "early" ? arrowDouble(v) : name === "late" && v !== null ? Number(v) : v,
			);
			expect(held, name).toEqual(
				DICTIONARY_ROWS.map((r) => {
					const v = r[name as keyof (typeof DICTIONARY_ROWS)[number]];
					return name === "early" && v !== null ? double(v as number) : v;
				}),
			);
		}
	});

	it("leaves NaN out of a double's range, and writes a zero as -0 for its min and +0 for its max", () => {
		const ranges = file("zeros").row_groups.map(({ columns: [z] }) =>
			[z?.min, z?.max].map(arrowDouble),
		);
		expect(ranges).toEqual([
			["-1", "0"],
			["-0", "1"],
			[null, null],
			["5", "5"],
		]);
	});

	it("writes no dictionary when told not to", () => {
		const [group] = file("plain").row_groups;
		expect(group?.columns[0]?.pages.map((p) => `${p.type} ${p.encoding}`)).toEqual([
			"DATA_PAGE PLAIN",
		]);
	});

	it("starts a row group once the last holds its bytes", () => {
		const { rows, row_groups } = file("grouped");
		expect(row_groups.length).toBeGreaterThan(4);
		expect(row_groups.reduce((n, g) => n + g.num_rows, 0)).toBe(3000);
		for (const group of row_groups.slice(0, -1)) {
			const bytes = group.total_compressed_size;
			// Full, but by no more than the row that filled it.
			expect(bytes).toBeGreaterThanOrEqual(64 * 1024 - 300);
			expect(bytes).toBeLessThan(64 * 1024 + 300);
		}
		expect(rows.k).toEqual(Array.from({ length: 3000 }, (_, k) => String(k)));
		expect(rows.text).toEqual(Array.from({ length: 3000 }, (_, k) => `${k}`.repeat(60)));
	});
});

describe.skipIf(!hasUv())("Snappy and LZ4, decompressed by pyarrow's codecs", () => {
	function random(length: number, seed: number): Uint8Array {
		let state = seed;
		return Uint8Array.from({ length }, () => {
			state = (Math.imul(state, 1103515245) + 12345) >>> 0;
			return state >>> 24;
		});
	}
	const inputs: Array<[string, Uint8Array]> = [];
	// Around each length a format writes differently: Snappy's literals of 60
	// and 256, LZ4's lengths of 15 and 15 + 255, its 13-byte minimum, the
	// 64 KiB of a Snappy block.
	const lengths = [0, 1, 4, 12, 13, 16, 17, 59, 60, 61, 62, 100, 255, 256, 257, 270, 280, 525];
	for (const n of [...lengths, 535, 1000, 65_535, 65_536, 65_537, 200_000, 1 << 20]) {
		inputs.push([`random ${n}`, random(n, n + 1)]);
		inputs.push([`zeros ${n}`, new Uint8Array(n)]);
		inputs.push([`text ${n}`, letterRuns(n)]);
	}
	// Random bytes with a repeat at each distance an offset is written
	// differently for: 2 KiB is Snappy's one-byte offset, 64 KiB both
	// formats' reach.
	const repeats = new Map<string, number>();
	for (const distance of [2047, 2048, 65_535, 65_536, 70_000]) {
		const length = Math.min(distance, 5000);
		const bytes = random(distance + length, distance);
		bytes.set(bytes.subarray(0, length), distance);
		inputs.push([`repeat at ${distance}`, bytes]);
		repeats.set(`repeat at ${distance}`, length);
	}

	/** Words and runs, as a page of text has them. */
	function letterRuns(n: number): Uint8Array {
		const words = [
			"event",
			"$pageview",
			"Chrome",
			'{"$os":',
			"Mac OS X",
			" ",
			"aaaaaaaaaaaaaaaaaaaaaa",
		];
		const out = new Uint8Array(n);
		let state = n + 7;
		for (let at = 0; at < n;) {
			state = (Math.imul(state, 1103515245) + 12345) >>> 0;
			const word = new TextEncoder().encode(words[(state >>> 16) % words.length] as string);
			out.set(word.subarray(0, n - at), at);
			at += word.length;
		}
		return out;
	}

	it.each([
		["snappy", snappyCompress],
		["lz4_raw", lz4Compress],
	] as const)(
		"%s: every input comes back as it went in, and text and runs come back smaller",
		(codec, compress) => {
			const request = inputs.map(([, input], i) => {
				const path = join(dir, `${codec}-${i}.bin`);
				writeFileSync(path, compress(input));
				return { codec, path, size: input.length };
			});
			const answers = pyarrow<Array<{ length?: number; sha256?: string; error?: string }>>({
				decompress: request,
			});
			inputs.forEach(([name, input], i) => {
				expect(answers[i], name).toEqual({
					length: input.length,
					sha256: createHash("sha256").update(input).digest("hex"),
				});
			});
			// Not literals only: words and runs shrink, and so does random data
			// by a repeat in it, at both forms of a short offset.
			for (const [name, input] of inputs) {
				if (input.length >= 1000 && /^(zeros|text)/.test(name)) {
					expect(compress(input).length, name).toBeLessThan(input.length / 3);
				}
				// After so many random bytes the search steps faster, as the
				// reference's does, so the match is found a little way in.
				if (name === "repeat at 2047" || name === "repeat at 2048") {
					const length = repeats.get(name) as number;
					expect(compress(input).length, name).toBeLessThan(input.length - length / 2);
				}
			}
		},
	);
});
