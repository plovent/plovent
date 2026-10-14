/**
 * The Parquet writer, read back by a reader that is not this code: DuckDB,
 * as `packages/query/src/run.test.ts` uses it — skipped where it is not
 * installed. The live proof, that R2 SQL and Spark honour a delete built from
 * it, is in research/data-residency.md §6b.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stringColumnFile } from "./parquet.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function duck(sql: string): Array<Record<string, unknown>> {
	const out = execFileSync("duckdb", ["-json", "-c", sql], { encoding: "utf8" });
	return out.trim() === "" ? [] : (JSON.parse(out) as Array<Record<string, unknown>>);
}

function written(values: string[], name = "person_id", fieldId = 8): string {
	const path = join(mkdtempSync(join(tmpdir(), "parquet-")), "delete.parquet");
	writeFileSync(path, stringColumnFile({ name, field_id: fieldId, values }));
	return path;
}

describe.skipIf(!hasDuckDb())("an equality delete's Parquet, read by DuckDB", () => {
	it("holds the values, in order", () => {
		const values = ["0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6", "932979b4-65c3-4424-8467-0b66ec27bc22"];
		expect(duck(`SELECT person_id FROM read_parquet('${written(values)}')`)).toEqual(
			values.map((person_id) => ({ person_id })),
		);
	});

	it("declares the column as the table does: required UTF-8 bytes, with the table's field id", () => {
		const schema = duck(
			`SELECT name, type, repetition_type, converted_type, logical_type, field_id FROM parquet_schema('${written(["a"], "person_key", 4)}')`,
		);
		expect(schema[1]).toEqual({
			name: "person_key",
			type: "BYTE_ARRAY",
			repetition_type: "REQUIRED",
			converted_type: "UTF8",
			logical_type: "StringType()",
			field_id: 4,
		});
	});

	it("says how many rows it holds, in one row group, uncompressed", () => {
		const values = Array.from({ length: 40 }, (_, i) => `${i}`.padStart(16, "0"));
		const [meta] = duck(
			`SELECT row_group_num_rows AS rows, compression, num_values FROM parquet_metadata('${written(values)}')`,
		);
		expect(meta).toEqual({ rows: 40, compression: "UNCOMPRESSED", num_values: 40 });
	});
});

describe("refusals", () => {
	it("will not write a file that deletes nothing", () => {
		expect(() => stringColumnFile({ name: "person_id", field_id: 8, values: [] })).toThrow(
			/at least one/,
		);
	});
});
