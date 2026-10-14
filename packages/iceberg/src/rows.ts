/**
 * Rows as a table of the Worker's own takes them: the Iceberg type each
 * value calls for, the table's columns as Parquet columns carrying their
 * field ids, and a batch of rows as one data file.
 *
 * Types are read from the values, as JSON gives them: a whole number is a
 * `long`, any other number a `double`, a boolean a `boolean`, text a
 * `string`, and an object or a list its JSON text — as PostHog's import
 * pipeline JSON-encodes nested values. A column's type is decided by the
 * rows that first have it; a later value it cannot hold is refused here,
 * never silently changed, since a table's column cannot change type. What
 * to do then — PostHog casts, promotes or turns the column to text within a
 * run — is the caller's to decide.
 */

import type { TableSchema } from "./metadata.ts";
import {
	type ParquetCodec,
	type ParquetColumn,
	type ParquetType,
	ParquetWriter,
} from "./parquet-writer.ts";

/** The Iceberg types rows are written in here. */
export type IcebergType = "string" | "long" | "double" | "boolean" | "timestamptz";

/** decimal(38, 10), as Iceberg's Java writes the type: the one decimal written here. */
export const ICEBERG_DECIMAL = "decimal(38, 10)";

const PARQUET: Record<string, ParquetType> = {
	string: "string",
	long: "int64",
	int: "int64",
	double: "double",
	float: "double",
	boolean: "bool",
	timestamptz: "timestamp_us",
	timestamp: "timestamp_us",
	date: "date",
};

/** A Parquet column's type for an Iceberg type; undefined for one not written here. */
function parquetType(type: string): ParquetType | undefined {
	if (/^decimal\(\s*38\s*,\s*10\s*\)$/.test(type)) return "decimal";
	return Object.hasOwn(PARQUET, type) ? PARQUET[type] : undefined;
}

/** The type a value calls for; null for a null, which calls for none. */
export function typeOf(value: unknown): IcebergType | null {
	if (value === null || value === undefined) return null;
	if (typeof value === "boolean") return "boolean";
	if (typeof value === "bigint") return "long";
	if (typeof value === "number") return Number.isInteger(value) ? "long" : "double";
	if (value instanceof Date) return "timestamptz";
	return "string";
}

/**
 * The columns a batch of rows has that `known` does not, each with the type
 * its values call for: a number column with any fraction in it a `double`,
 * and one of nothing but nulls a `string`. In the order the rows first name
 * them.
 */
export function newColumns(
	rows: Iterable<Record<string, unknown>>,
	known: ReadonlySet<string>,
): Array<{ name: string; type: IcebergType }> {
	const found = new Map<string, IcebergType | null>();
	for (const row of rows) {
		for (const [name, value] of Object.entries(row)) {
			if (known.has(name)) continue;
			const type = typeOf(value);
			const seen = found.get(name);
			if (seen === undefined || seen === null) found.set(name, type);
			else if (seen === "long" && type === "double") found.set(name, "double");
		}
	}
	return [...found].map(([name, type]) => ({ name, type: type ?? "string" }));
}

/** A table's columns as a data file's, each carrying its field id. Refuses a type no Parquet column here holds. */
export function parquetColumns(schema: TableSchema): ParquetColumn[] {
	return schema.fields.map((field) => {
		const type = typeof field.type === "string" ? parquetType(field.type) : undefined;
		if (!type)
			throw new Error(
				`iceberg: column ${field.name} is of type ${JSON.stringify(field.type)}, which is not written here`,
			);
		return { name: field.name, type, fieldId: field.id };
	});
}

/**
 * A row's values as a table's columns take them: an object or a list as
 * its JSON text, and a value a column cannot hold refused, naming it.
 */
function cells(
	row: Record<string, unknown>,
	columns: readonly ParquetColumn[],
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const column of columns) {
		const value = row[column.name];
		if (value === null || value === undefined) continue;
		if (column.type === "string") {
			out[column.name] =
				typeof value === "object" && !(value instanceof Date) ? JSON.stringify(value) : value;
			continue;
		}
		if (typeof value === "object" && !(value instanceof Date)) {
			throw new TypeError(
				`iceberg: column ${column.name} is a ${column.type} column; a row gives it ${JSON.stringify(value).slice(0, 80)}`,
			);
		}
		out[column.name] = value;
	}
	return out;
}

/** Rows as one Parquet data file of a table's columns, by field id. */
export function dataFile(
	rows: Iterable<Record<string, unknown>>,
	schema: TableSchema,
	codec: ParquetCodec = "zstd",
): { bytes: Uint8Array; records: number } {
	const columns = parquetColumns(schema);
	const writer = new ParquetWriter(columns, { codec });
	const parts: Uint8Array[] = [];
	let records = 0;
	let batch: Record<string, unknown>[] = [];
	const flush = () => {
		if (batch.length === 0) return;
		const out = writer.write(batch);
		if (out.length > 0) parts.push(out);
		batch = [];
	};
	for (const row of rows) {
		batch.push(cells(row, columns));
		records++;
		if (batch.length === 1000) flush();
	}
	flush();
	parts.push(writer.finish());
	const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const part of parts) {
		bytes.set(part, at);
		at += part.length;
	}
	return { bytes, records };
}
