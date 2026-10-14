/**
 * The streaming Parquet writer's days and decimal(38, 10)s, which a
 * materialized view's table holds (API.md §5.37): read back by DuckDB and by
 * pyarrow, as `parquet-writer.test.ts` reads the other types, each skipped
 * where its tool is missing. Their values exactly, their schema's types, their
 * chunks' statistics, and what each column refuses.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ParquetColumn, ParquetWriter, type ParquetWriterOptions } from "./parquet-writer.ts";
import { dataFile, parquetColumns } from "./rows.ts";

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
		stdio: ["ignore", "pipe", "pipe"],
	});
	return out.trim() === "" ? [] : (JSON.parse(out) as Array<Record<string, unknown>>);
}

const SCRIPT = new URL("../../../scripts/pyarrow_parquet.py", import.meta.url).pathname;

function pyarrow<T>(request: unknown): T {
	return JSON.parse(
		execFileSync("uv", ["run", "--quiet", SCRIPT], {
			input: JSON.stringify(request),
			encoding: "utf8",
			maxBuffer: 1 << 28,
		}),
	) as T;
}

const dir = mkdtempSync(join(tmpdir(), "parquet-types-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function written(
	name: string,
	columns: ParquetColumn[],
	rows: Array<Record<string, unknown>>,
	options: ParquetWriterOptions = {},
): string {
	const writer = new ParquetWriter(columns, options);
	const parts = [writer.write(rows), writer.finish()];
	const path = join(dir, name);
	writeFileSync(path, Buffer.concat(parts));
	return path;
}

const COLUMNS: ParquetColumn[] = [
	{ name: "d", type: "date" },
	{ name: "m", type: "decimal" },
];

// Each value given, and what the column holds for it, as text.
const DATES: Array<[unknown, string]> = [
	["2024-01-01", "2024-01-01"],
	["1970-01-01", "1970-01-01"],
	["1969-12-31", "1969-12-31"],
	["2000-02-29", "2000-02-29"],
	["0001-01-01", "0001-01-01"],
	["9999-12-31", "9999-12-31"],
	[" 2026-10-03 ", "2026-10-03"],
	[new Date(Date.UTC(2020, 5, 15, 23, 59, 59)), "2020-06-15"],
	[new Date(Date.UTC(1969, 11, 31, 12)), "1969-12-31"],
	[0, "1970-01-01"],
	[19_723, "2024-01-01"],
	[-1, "1969-12-31"],
];

const DECIMALS: Array<[unknown, string]> = [
	["0", "0.0000000000"],
	["1", "1.0000000000"],
	["-1", "-1.0000000000"],
	["123.4500000000", "123.4500000000"],
	["0.0000000001", "0.0000000001"],
	["-0.0000000001", "-0.0000000001"],
	// Past ten places, cut, as PostHog's divideDecimal cuts its revenue's.
	["2.99999999999999", "2.9999999999"],
	["-2.99999999999999", "-2.9999999999"],
	["0.00000000009", "0.0000000000"],
	// 28 digits before the point, the most decimal(38, 10) holds, and ten after.
	["9999999999999999999999999999.9999999999", "9999999999999999999999999999.9999999999"],
	["-9999999999999999999999999999.9999999999", "-9999999999999999999999999999.9999999999"],
	// Exactly, where a double would round it.
	["12345678901234567890.1234567890", "12345678901234567890.1234567890"],
	[1.5, "1.5000000000"],
	[-0.25, "-0.2500000000"],
	[1e21, "1000000000000000000000.0000000000"],
	[1.5e-7, "0.0000001500"],
	[42n, "42.0000000000"],
	["1e3", "1000.0000000000"],
	[".5", "0.5000000000"],
	["5.", "5.0000000000"],
	["+7.25", "7.2500000000"],
	["-0", "0.0000000000"],
];

const N = 600;
const ROWS: Array<Record<string, unknown>> = [];
const EXPECTED: { d: Array<string | null>; m: Array<string | null> } = { d: [], m: [] };
for (let k = 0; k < N; k++) {
	const date = DATES[k % DATES.length] as [unknown, string];
	const decimal = DECIMALS[k % DECIMALS.length] as [unknown, string];
	const nullDate = k % 7 === 3;
	const nullDecimal = k % 11 === 5 || (k >= 200 && k < 260);
	ROWS.push({ d: nullDate ? null : date[0], ...(nullDecimal ? {} : { m: decimal[0] }) });
	EXPECTED.d.push(nullDate ? null : date[1]);
	EXPECTED.m.push(nullDecimal ? null : decimal[1]);
}

const paths: Record<string, string> = {};
beforeAll(() => {
	paths.types = written("types.parquet", COLUMNS, ROWS, { rowGroupRows: 250, pageRows: 50 });
	paths.zstd = written("types-zstd.parquet", COLUMNS, ROWS, { codec: "zstd" });
	paths.plain = written("types-plain.parquet", COLUMNS, ROWS, { dictionary: false });
	paths.empty = written("empty.parquet", COLUMNS, []);
});

/** A decimal's text as DuckDB's `::VARCHAR` writes one: its ten places, `-` before a negative. */
const duckDecimal = (text: string | null) => text;

describe("days and decimal(38, 10)s, written", () => {
	it("refuses what each column cannot hold, naming it", () => {
		const refused: Array<[ParquetColumn["type"], unknown]> = [
			["date", "2024-02-30"],
			["date", "2023-02-29"],
			["date", "2024-13-01"],
			["date", "2024-01-01T00:00:00Z"],
			["date", "yesterday"],
			["date", 1.5],
			["date", 2 ** 31],
			["date", new Date(Number.NaN)],
			["date", true],
			["decimal", "abc"],
			["decimal", ""],
			["decimal", "-"],
			["decimal", "1.2.3"],
			["decimal", "10000000000000000000000000000"],
			["decimal", "-10000000000000000000000000000"],
			["decimal", Number.NaN],
			["decimal", Infinity],
			["decimal", "1e400"],
			["decimal", true],
			["decimal", {}],
		];
		for (const [type, bad] of refused) {
			const writer = new ParquetWriter([{ name: "c", type }]);
			expect(() => writer.write([{ c: bad }]), `${type} ${String(bad)}`).toThrow(
				/^parquet: column "c" holds (dates|decimal\(38, 10\)s), and .* is not one$/,
			);
		}
	});

	it("are columns of an Iceberg table's types: date and decimal(38, 10), and no other decimal", () => {
		expect(
			parquetColumns({
				"schema-id": 0,
				type: "struct",
				fields: [
					{ id: 1, name: "d", required: false, type: "date" },
					{ id: 2, name: "m", required: false, type: "decimal(38, 10)" },
					{ id: 3, name: "n", required: false, type: "decimal(38,10)" },
				],
			}),
		).toEqual([
			{ name: "d", type: "date", fieldId: 1 },
			{ name: "m", type: "decimal", fieldId: 2 },
			{ name: "n", type: "decimal", fieldId: 3 },
		]);
		expect(() =>
			parquetColumns({
				"schema-id": 0,
				type: "struct",
				fields: [{ id: 1, name: "m", required: false, type: "decimal(10, 2)" }],
			}),
		).toThrow(/decimal\(10, 2\)/);
	});
});

describe.skipIf(!hasDuckDb())("read by DuckDB", () => {
	it.each(["types", "zstd", "plain"])("holds every value exactly, %s", (name) => {
		const rows = duck(
			`SELECT d::VARCHAR AS d, m::VARCHAR AS m FROM read_parquet('${paths[name]}', file_row_number = true) ORDER BY file_row_number`,
		);
		expect(rows.map((row) => row.d)).toEqual(EXPECTED.d);
		expect(rows.map((row) => row.m)).toEqual(EXPECTED.m.map(duckDecimal));
	});

	it("declares a day DATE and a decimal DECIMAL(38,10), each OPTIONAL", () => {
		const schema = duck(
			`SELECT name, type, type_length, repetition_type, converted_type, scale, precision, logical_type, duckdb_type FROM parquet_schema('${paths.types}')`,
		);
		expect(schema.slice(1)).toEqual([
			{
				name: "d",
				type: "INT32",
				type_length: null,
				repetition_type: "OPTIONAL",
				converted_type: "DATE",
				scale: null,
				precision: null,
				logical_type: "DateType()",
				duckdb_type: "DATE",
			},
			{
				name: "m",
				type: "FIXED_LEN_BYTE_ARRAY",
				type_length: "16",
				repetition_type: "OPTIONAL",
				converted_type: "DECIMAL",
				scale: 10,
				precision: 38,
				logical_type: "DecimalType(scale=10, precision=38)",
				duckdb_type: "DECIMAL(38,10)",
			},
		]);
	});

	it("says each chunk's range, signed, and its nulls", () => {
		const meta = duck(
			`SELECT row_group_id, path_in_schema, stats_null_count, stats_min_value, stats_max_value FROM parquet_metadata('${paths.types}') ORDER BY row_group_id, column_id`,
		);
		const groups = [
			[0, 250],
			[250, 500],
			[500, N],
		] as const;
		const order = (column: "d" | "m") => (a: string, b: string) => {
			if (column === "d") return a < b ? -1 : a > b ? 1 : 0;
			const scaled = (text: string) => BigInt(text.replace(".", ""));
			const [x, y] = [scaled(a), scaled(b)];
			return x < y ? -1 : x > y ? 1 : 0;
		};
		groups.forEach(([start, end], g) => {
			for (const [c, column] of (["d", "m"] as const).entries()) {
				const held = EXPECTED[column].slice(start, end);
				const values = held.filter((v): v is string => v !== null).sort(order(column));
				expect(meta[g * 2 + c], `${column} in row group ${g}`).toMatchObject({
					path_in_schema: column,
					stats_null_count: held.length - values.length,
					stats_min_value: values[0],
					stats_max_value: values.at(-1),
				});
			}
		});
	});

	it("reads a file of no rows as its columns", () => {
		expect(
			duck(
				`SELECT column_name, column_type FROM (DESCRIBE SELECT * FROM read_parquet('${paths.empty}'))`,
			),
		).toEqual([
			{ column_name: "d", column_type: "DATE" },
			{ column_name: "m", column_type: "DECIMAL(38,10)" },
		]);
	});

	it("writes them as an Iceberg table's data file, by field id", () => {
		const { bytes, records } = dataFile(
			[
				{ d: "2026-10-03", m: "0.1" },
				{ d: null, m: null },
			],
			{
				"schema-id": 0,
				type: "struct",
				fields: [
					{ id: 1, name: "d", required: false, type: "date" },
					{ id: 2, name: "m", required: false, type: "decimal(38, 10)" },
				],
			},
		);
		expect(records).toBe(2);
		const path = join(dir, "data-file.parquet");
		writeFileSync(path, bytes);
		expect(duck(`SELECT d::VARCHAR AS d, m::VARCHAR AS m FROM read_parquet('${path}')`)).toEqual([
			{ d: "2026-10-03", m: "0.1000000000" },
			{ d: null, m: null },
		]);
		expect(
			duck(`SELECT name, field_id FROM parquet_schema('${path}') WHERE name <> 'schema'`),
		).toEqual([
			{ name: "d", field_id: 1 },
			{ name: "m", field_id: 2 },
		]);
	});
});

interface Read {
	num_rows: number;
	schema: Array<{ name: string; type: string; nullable: boolean }>;
	columns: Array<{
		name: string;
		physical_type: string;
		logical_type: string;
		converted_type: string;
	}>;
	rows: Record<string, unknown[]>;
	row_groups: Array<{
		columns: Array<{
			path: string;
			null_count: number | null;
			min: unknown;
			max: unknown;
			encodings: string[];
		}>;
	}>;
}

describe.skipIf(!hasUv())("read by pyarrow", () => {
	let read: Read[] = [];
	beforeAll(() => {
		read = pyarrow<Read[]>({ read: [paths.types, paths.zstd, paths.plain] });
	}, 120_000);

	it("reads a day as date32 and a decimal as decimal128(38, 10), each nullable", () => {
		const [file] = read as [Read];
		expect(file.schema).toEqual([
			{ name: "d", type: "date32[day]", nullable: true },
			{ name: "m", type: "decimal128(38, 10)", nullable: true },
		]);
		// Optional and top-level: one definition level, no repetition.
		const levels = { max_definition_level: 1, max_repetition_level: 0 };
		expect(file.columns).toEqual([
			{
				name: "d",
				physical_type: "INT32",
				logical_type: "Date",
				converted_type: "DATE",
				...levels,
			},
			{
				name: "m",
				physical_type: "FIXED_LEN_BYTE_ARRAY",
				logical_type: "Decimal(precision=38, scale=10)",
				converted_type: "DECIMAL",
				...levels,
			},
		]);
	});

	it("holds every value exactly, in every layout", () => {
		for (const file of read) {
			expect(file.num_rows).toBe(N);
			expect(file.rows.d).toEqual(EXPECTED.d);
			expect(file.rows.m).toEqual(EXPECTED.m);
		}
	});

	it("dictionary-encodes a column of few values, and writes it plain when asked", () => {
		const [types, , plain] = read as [Read, Read, Read];
		for (const column of types.row_groups[0]?.columns ?? []) {
			expect(column.encodings, column.path).toContain("RLE_DICTIONARY");
		}
		for (const column of plain.row_groups[0]?.columns ?? []) {
			expect(column.encodings, column.path).not.toContain("RLE_DICTIONARY");
		}
	});

	it("says a chunk's range as pyarrow reads its statistics: a day as its number, a decimal's bytes as hex", () => {
		const [file] = read as [Read];
		const first = file.row_groups[0]?.columns ?? [];
		const days = EXPECTED.d
			.slice(0, 250)
			.filter((v): v is string => v !== null)
			.map((v) => Math.floor(Date.parse(`${v}T00:00:00Z`) / 86_400_000));
		expect(first[0]).toMatchObject({
			min: String(Math.min(...days)),
			max: String(Math.max(...days)),
		});
		// 16 bytes, big-endian two's complement, of the unscaled value.
		const hex = (text: string) =>
			BigInt.asUintN(128, BigInt(text.replace(".", "")))
				.toString(16)
				.padStart(32, "0");
		const scaled = EXPECTED.m
			.slice(0, 250)
			.filter((v): v is string => v !== null)
			.map((v) => BigInt(v.replace(".", "")));
		const least = scaled.reduce((a, b) => (b < a ? b : a));
		const most = scaled.reduce((a, b) => (b > a ? b : a));
		const asText = (v: bigint) =>
			`${v < 0n ? "-" : ""}${(v < 0n ? -v : v)
				.toString()
				.padStart(11, "0")
				.replace(/(\d{10})$/, ".$1")}`;
		expect(first[1]).toMatchObject({ min: hex(asText(least)), max: hex(asText(most)) });
	});
});
