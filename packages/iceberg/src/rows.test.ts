/**
 * Rows as a table of the Worker's own takes them: types from JSON values,
 * the table's columns by field id, and a batch as one data file, read back
 * by DuckDB.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { TableSchema } from "./metadata.ts";
import { dataFile, newColumns, parquetColumns, typeOf } from "./rows.ts";

const SCHEMA: TableSchema = {
	"schema-id": 0,
	type: "struct",
	fields: [
		{ id: 1, name: "id", required: true, type: "string" },
		{ id: 2, name: "amount", required: false, type: "long" },
		{ id: 3, name: "paid", required: false, type: "boolean" },
		{ id: 4, name: "metadata", required: false, type: "string" },
		{ id: 5, name: "rate", required: false, type: "double" },
		{ id: 6, name: "created", required: false, type: "timestamptz" },
	],
};

describe("types from values", () => {
	it("reads JSON's values as Iceberg's types", () => {
		expect(
			[1, 1.5, true, "x", { a: 1 }, [1], null, undefined, 2n, new Date(0)].map(typeOf),
		).toEqual([
			"long",
			"double",
			"boolean",
			"string",
			"string",
			"string",
			null,
			null,
			"long",
			"timestamptz",
		]);
	});

	it("finds the columns a batch adds, a fraction anywhere making a double, nulls only a string", () => {
		const rows = [
			{ id: "a", amount: 1, fee: 1, note: null },
			{ id: "b", fee: 2.5, note: null, card: { brand: "visa" } },
		];
		expect(newColumns(rows, new Set(["id", "amount"]))).toEqual([
			{ name: "fee", type: "double" },
			{ name: "note", type: "string" },
			{ name: "card", type: "string" },
		]);
	});

	it("gives each column its field id, and refuses a type it does not write", () => {
		expect(parquetColumns(SCHEMA).map((c) => [c.name, c.type, c.fieldId])).toEqual([
			["id", "string", 1],
			["amount", "int64", 2],
			["paid", "bool", 3],
			["metadata", "string", 4],
			["rate", "double", 5],
			["created", "timestamp_us", 6],
		]);
		expect(() =>
			parquetColumns({
				...SCHEMA,
				fields: [{ id: 1, name: "d", required: false, type: "decimal(9,2)" }],
			}),
		).toThrow(/decimal/);
	});
});

const hasDuckDb = (() => {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

describe.skipIf(!hasDuckDb)("a batch as one data file", () => {
	const dir = mkdtempSync(join(tmpdir(), "iceberg-rows-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it("writes every row, nested values as their JSON, missing ones null", () => {
		const { bytes, records } = dataFile(
			[
				{
					id: "ch_1",
					amount: 100,
					paid: true,
					metadata: { order: 7 },
					rate: 0.5,
					created: "2024-01-01T10:00:00Z",
				},
				{ id: "ch_2", extra: "ignored" },
			],
			SCHEMA,
		);
		expect(records).toBe(2);
		const path = join(dir, "rows.parquet");
		writeFileSync(path, bytes);
		const rows = JSON.parse(
			execFileSync(
				"duckdb",
				[
					"-json",
					"-c",
					`SET TimeZone = 'UTC'; SELECT id, amount, paid, metadata, rate, strftime(created, '%Y-%m-%dT%H:%M:%S') AS created FROM read_parquet('${path}') ORDER BY id`,
				],
				{ encoding: "utf8" },
			),
		);
		expect(rows).toEqual([
			{
				id: "ch_1",
				amount: 100,
				paid: true,
				metadata: '{"order":7}',
				rate: 0.5,
				created: "2024-01-01T10:00:00",
			},
			{ id: "ch_2", amount: null, paid: null, metadata: null, rate: null, created: null },
		]);
	});

	it("refuses a value its column cannot hold, naming the column", () => {
		expect(() => dataFile([{ id: "x", amount: { nested: true } }], SCHEMA)).toThrow(/amount/);
	});
});
